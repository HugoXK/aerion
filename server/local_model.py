"""Loopback-only Mission DSL drafting and flight recognition through an OpenAI-compatible endpoint.

Author: HugoXK. Python standard library only.

The mission compiler assist turns the user's free text
into a Mission DSL draft that the deterministic validator must accept. It never
receives the captured ledger, never returns evidence, and has no tool access.
Every failure falls back to the deterministic compiler, so the product still
works with no model configured. Flight recognition uses the same transport
for explicitly submitted text and files. See capture_model for validation.
"""
import json
import os
import re
import socket
import http.client
import urllib.error
import urllib.request
from urllib.parse import urlsplit, urlunsplit

DRAFT_KEYS = frozenset((
    "category", "origins", "destination", "maxKm", "targetVariant",
    "targetAirline", "cabin", "target", "text", "unknowns", "confidence",
))
CATEGORIES = frozenset(("aircraft", "airline", "airport", "route", "fleet"))
CABINS = frozenset(("F", "J", "W", "Y"))
LOOPBACK = frozenset(("127.0.0.1", "::1"))

SYSTEM_PROMPT = (
    "You convert a user's aviation research request into a Mission DSL draft. "
    "Return ONLY a JSON object, with no prose and no markdown. The object may "
    "contain only these keys: category (one of aircraft, airline, airport, "
    "route, fleet), origins (array of 3-letter IATA codes), destination "
    "(array of 3-letter IATA codes), maxKm (integer 100-20000), targetVariant "
    "(ICAO aircraft designator or empty string), targetAirline (2-3 letter "
    "airline code or empty string), cabin (F, J, W or Y, or empty string), "
    "target (integer 1-1000), text (one short sentence), unknowns (array of "
    "short strings), confidence (number 0-1). Never invent an airport, airline "
    "or aircraft code. If a value is not stated, leave it empty and add the "
    "missing field to unknowns. Do not produce evidence, schedules, prices, "
    "tool calls, claims or a narrative."
)


class LocalModelError(Exception):
    def __init__(self, code, message, retryable=False):
        super().__init__(message)
        self.code = code
        self.retryable = retryable


class LocalModelConfigError(LocalModelError):
    def __init__(self, message):
        super().__init__("config", message)


def _normalize_endpoint(raw):
    try:
        parts = urlsplit(str(raw or "").strip())
        host = parts.hostname
        port = parts.port or 80
    except ValueError:
        raise LocalModelConfigError("A local model endpoint is not a valid URL")
    if parts.scheme != "http":
        raise LocalModelConfigError("A local model endpoint must use http on loopback")
    if parts.username or parts.password:
        raise LocalModelConfigError("A local model endpoint must not contain credentials")
    if parts.query or parts.fragment:
        raise LocalModelConfigError("A local model endpoint must not contain a query or fragment")
    if host == "localhost":
        host = "127.0.0.1"
    if host not in LOOPBACK:
        raise LocalModelConfigError("A local model endpoint must be loopback (127.0.0.1 or ::1)")
    if not 1 <= port <= 65535:
        raise LocalModelConfigError("A local model endpoint has an invalid port")
    path = parts.path.rstrip("/") or "/v1/chat/completions"
    if path == "/v1":
        path = "/v1/chat/completions"
    elif path != "/v1/chat/completions":
        raise LocalModelConfigError(
            "A local model endpoint must be /v1/chat/completions or /v1")
    netloc = host if host in ("127.0.0.1",) else "[%s]" % host
    netloc = "%s:%d" % (netloc, port)
    return urlunsplit(("http", netloc, path, "", "")), netloc


def _compact(value, maximum):
    return value.strip()[:maximum] if isinstance(value, str) else ""


def _code(value, low, high, label):
    code = _compact(value, 16).upper()
    if not re.fullmatch(r"[A-Z0-9]{%d,%d}" % (low, high), code):
        raise LocalModelError("invalid_draft", "%s is not a valid code" % label)
    return code


def _codes(value, label):
    if value in (None, "", []):
        return []
    if not isinstance(value, list):
        raise LocalModelError("invalid_draft", "%s must be an array" % label)
    if len(value) > 5:
        raise LocalModelError("invalid_draft", "%s accepts at most 5 codes" % label)
    codes = []
    for item in value:
        code = _code(item, 3, 3, label)
        if code not in codes:
            codes.append(code)
    return codes


def _integer(value, low, high, label):
    if isinstance(value, bool) or not isinstance(value, int):
        raise LocalModelError("invalid_draft", "%s must be an integer" % label)
    if value < low or value > high:
        raise LocalModelError("invalid_draft", "%s is outside %d-%d" % (label, low, high))
    return value


def normalize_draft(value):
    """Validate a model draft against the allow-list. Reject unknown keys."""
    if not isinstance(value, dict):
        raise LocalModelError("invalid_draft", "The model draft must be a JSON object")
    unknown = set(value) - DRAFT_KEYS
    if unknown:
        raise LocalModelError("invalid_draft",
                              "The model draft contains unsupported key(s): %s"
                              % ", ".join(sorted(unknown)))
    draft = {}
    if value.get("category") not in (None, ""):
        if value["category"] not in CATEGORIES:
            raise LocalModelError("invalid_draft", "category is not supported")
        draft["category"] = value["category"]
    origins = _codes(value.get("origins"), "origins")
    destination = _codes(value.get("destination"), "destination")
    if origins:
        draft["origins"] = origins
    if destination:
        draft["destination"] = destination
    if value.get("maxKm") not in (None, ""):
        draft["maxKm"] = _integer(value["maxKm"], 100, 20000, "maxKm")
    if value.get("targetVariant") not in (None, ""):
        draft["targetVariant"] = _code(value["targetVariant"], 3, 4, "targetVariant")
    if value.get("targetAirline") not in (None, ""):
        draft["targetAirline"] = _code(value["targetAirline"], 2, 3, "targetAirline")
    if value.get("cabin") not in (None, ""):
        cabin = _compact(value["cabin"], 1).upper()
        if cabin not in CABINS:
            raise LocalModelError("invalid_draft", "cabin must be F, J, W or Y")
        draft["cabin"] = cabin
    if value.get("target") not in (None, ""):
        draft["target"] = _integer(value["target"], 1, 1000, "target")
    if value.get("text") not in (None, ""):
        text = _compact(value["text"], 500)
        if not text:
            raise LocalModelError("invalid_draft", "text must not be blank")
        draft["text"] = text
    raw_unknowns = value.get("unknowns")
    if raw_unknowns not in (None, ""):
        if not isinstance(raw_unknowns, list) or len(raw_unknowns) > 10:
            raise LocalModelError("invalid_draft", "unknowns must be an array of at most 10 items")
        unknowns = []
        for item in raw_unknowns:
            text = _compact(item, 160)
            if not text:
                raise LocalModelError("invalid_draft", "unknowns must contain non-empty strings")
            if text not in unknowns:
                unknowns.append(text)
        draft["unknowns"] = unknowns
    if value.get("confidence") not in (None, ""):
        confidence = value["confidence"]
        if isinstance(confidence, bool) or not isinstance(confidence, (int, float)):
            raise LocalModelError("invalid_draft", "confidence must be a number")
        if not 0 <= confidence <= 1:
            raise LocalModelError("invalid_draft", "confidence must be between 0 and 1")
        draft["confidence"] = float(confidence)
    return draft


def brief_fields(brief):
    """Only user-authored fields may leave the process. Never the ledger."""
    keys = ("title", "origins", "destination", "maxKm", "targetVariant",
            "targetAirline", "cabin", "notes", "category", "text")
    payload = {}
    for key in keys:
        value = brief.get(key)
        if value not in (None, "", []):
            payload[key] = value
    return json.dumps(payload, ensure_ascii=False, sort_keys=True)


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise LocalModelError("redirect", "A local model endpoint must not redirect")


class LocalModel:
    def __init__(self, url="", model="", timeout=5.0, max_response_bytes=65536,
                 opener=None):
        self.configured = bool(str(url or "").strip())
        self.config_error = None
        self.endpoint = None
        self.netloc = ""
        if self.configured:
            try:
                self.endpoint, self.netloc = _normalize_endpoint(url)
            except LocalModelConfigError as error:
                self.config_error = str(error)
        self.model_name = _compact(model, 80) or "local-model"
        self.timeout = min(10.0, max(0.1, float(timeout)))
        self.max_response_bytes = int(max_response_bytes)
        self.opener = opener or urllib.request.build_opener(
            urllib.request.ProxyHandler({}), _NoRedirect())

    @classmethod
    def from_env(cls, env=None):
        source = os.environ if env is None else env
        raw_timeout = source.get("AERION_LOCAL_MODEL_TIMEOUT", "5")
        try:
            timeout = float(raw_timeout)
        except (TypeError, ValueError):
            timeout = 5.0
        return cls(
            url=source.get("AERION_LOCAL_MODEL_URL", ""),
            model=source.get("AERION_LOCAL_MODEL_NAME", ""),
            timeout=timeout,
        )

    @property
    def enabled(self):
        return self.endpoint is not None

    def status(self):
        return {
            "enabled": self.enabled,
            "configured": self.configured,
            "model": self.model_name if self.enabled else None,
            "endpoint": self.netloc if self.enabled else None,
            "reason": self.config_error,
        }

    def complete(self, prompt, content, budget, key=None, timeout=None, schema=None):
        payload = {
            "model": self.model_name,
            "messages": [
                {"role": "system", "content": prompt},
                {"role": "user", "content": content},
            ],
            "temperature": 0,
            "max_tokens": budget,
            "stream": False,
        }
        if schema:
            payload["response_format"] = {"type": "json_schema", "json_schema": schema}
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        headers = {"Content-Type": "application/json", "Accept": "application/json"}
        if key:
            headers["Authorization"] = "Bearer " + key
        request = urllib.request.Request(
            self.endpoint, data=body, method="POST", headers=headers)
        try:
            with self.opener.open(request, timeout=timeout or self.timeout) as response:
                if response.status != 200:
                    raise LocalModelError("http", "The local model returned HTTP %s" % response.status)
                content_type = response.headers.get("Content-Type", "")
                if "json" not in content_type.lower():
                    raise LocalModelError("invalid_response", "The local model did not return JSON")
                data = response.read(self.max_response_bytes + 1)
        except LocalModelError:
            raise
        except urllib.error.HTTPError as error:
            if error.code in (401, 403):
                raise LocalModelError("unauthorized",
                                      "The local model rejected the configured key")
            raise LocalModelError("http", "The local model returned HTTP %s" % error.code)
        except (socket.timeout, TimeoutError):
            raise LocalModelError("timeout", "The local model timed out", retryable=True)
        except (http.client.RemoteDisconnected, ConnectionResetError):
            raise LocalModelError("unreachable", "The local model closed the connection")
        except urllib.error.URLError as error:
            reason = getattr(error, "reason", error)
            if isinstance(reason, (socket.timeout, TimeoutError)):
                raise LocalModelError("timeout", "The local model timed out", retryable=True)
            raise LocalModelError("unreachable", "The local model is unreachable")
        except (http.client.HTTPException, OSError):
            raise LocalModelError("unreachable", "The model response was interrupted")
        if len(data) > self.max_response_bytes:
            raise LocalModelError("too_large", "The local model response exceeds the byte budget")
        try:
            envelope = json.loads(data.decode("utf-8"))
        except (UnicodeDecodeError, ValueError):
            raise LocalModelError("invalid_response", "The local model response is not valid JSON")
        if not isinstance(envelope, dict):
            raise LocalModelError("invalid_response", "The local model response is not an object")
        try:
            content = envelope["choices"][0]["message"]["content"]
        except (KeyError, IndexError, TypeError):
            raise LocalModelError("invalid_response", "The local model response has no message")
        if isinstance(content, dict):
            draft = content
        elif isinstance(content, str):
            if len(content.encode("utf-8")) > 16384:
                raise LocalModelError("too_large", "The model draft exceeds the content budget")
            try:
                draft = json.loads(content)
            except ValueError:
                raise LocalModelError("invalid_response", "The model content is not valid JSON")
        else:
            raise LocalModelError("invalid_response", "The model content is not JSON")
        return draft

    def draft(self, brief, key=None):
        if not self.enabled:
            raise LocalModelError("disabled",
                                  self.config_error or "No local model endpoint is configured")
        draft = normalize_draft(self.complete(SYSTEM_PROMPT, brief_fields(brief), 400, key=key))
        return {"fields": draft,
                "unknowns": draft.get("unknowns", []),
                "model": self.model_name,
                "endpoint": self.netloc}
