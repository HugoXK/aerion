"""Aviation tool registry: one contract, capability discovery, budgets, evidence.

Author: HugoXK. Python standard library only.

Aerion declares twelve aviation tools and ships no provider. A tool is a
contract — input schema, output schema, what it needs from a provider, a cost
model, a rate limit, a cache policy and an error taxonomy — and a provider
implements it. Until a traveller enables a provider, every tool answers
`not_configured` and the caller abstains (ADR-0015 §4). Nothing here guesses a
flight, an aircraft, a fare or a source.

Four rules shape the module:

1. The tool's input schema is the contract for what may leave the machine
   (ADR-0015 §5). An unknown field is refused, not forwarded, and an adapter
   only ever sees the validated request — so it cannot send a note, a passenger
   name or a booking reference it was never given.
2. Egress happens here and nowhere else: allow-list before DNS, no redirect, no
   proxy, bounded timeout, capped response (`net_guard`).
3. Everything that comes back is evidence. A result carries an archive artefact
   and an archive evidence record, and `to_assertion` refuses to build an
   assertion without one — the rule `schema_runtime` enforces on save.
4. `call` always answers. A tool name that is not in the contract and a request
   that does not match the schema are answers from the taxonomy, never an
   exception that takes the node down.

Consent, budgets, the cache and the trace live in memory and die with the
process: after a restart every provider is disabled again, which fails closed.
"""

import datetime as dt
import hashlib
import json
import re
import socket
import threading
import time
import urllib.error
import urllib.request
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

import net_guard
import schema_runtime
from provider_spend import (
    PROVIDER_PRICE_UNKNOWN,
    PROVIDER_QUOTA_EXHAUSTED,
    PROVIDER_SPEND_INVALID_CONFIG,
    PROVIDER_SPEND_UNAVAILABLE,
    PROVIDER_SPEND_UNCONFIGURED,
)
from research_runtime import retry_delay

CONTRACT_VERSION = 1

NOT_CONFIGURED = "not_configured"
NOT_ENABLED = "not_enabled"
UNSUPPORTED = "unsupported"
UNKNOWN_TOOL = "unknown_tool"
INVALID_INPUT = "invalid_input"
INVALID_OUTPUT = "invalid_output"
BUDGET_EXCEEDED = "budget_exceeded"
RATE_LIMITED = "rate_limited"
PROVIDER_UNAVAILABLE = "provider_unavailable"
TIMEOUT = "timeout"
EGRESS_REFUSED = "egress_refused"
RESPONSE_TOO_LARGE = "response_too_large"

# What a caller may do about each answer. `abstain` means the honest outcome is
# to leave the field Unknown; `retryable` means a later attempt may succeed.
ERROR_TAXONOMY = {
    NOT_CONFIGURED: {"retryable": False, "abstain": True, "summary": "no provider implements this tool"},
    NOT_ENABLED: {"retryable": False, "abstain": True, "summary": "the traveller has not enabled this provider for this tool"},
    UNSUPPORTED: {"retryable": False, "abstain": True, "summary": "the provider does not cover what the call needs"},
    UNKNOWN_TOOL: {"retryable": False, "abstain": True, "summary": "the tool is not in the contract"},
    INVALID_INPUT: {"retryable": False, "abstain": True, "summary": "the request does not match the input schema"},
    INVALID_OUTPUT: {"retryable": False, "abstain": True, "summary": "the provider answer does not match the output schema"},
    BUDGET_EXCEEDED: {"retryable": False, "abstain": True, "summary": "the task or traveller budget is spent"},
    RATE_LIMITED: {"retryable": True, "abstain": True, "summary": "the tool's rate limit is reached"},
    PROVIDER_UNAVAILABLE: {"retryable": True, "abstain": True, "summary": "the provider did not answer"},
    TIMEOUT: {"retryable": True, "abstain": True, "summary": "the provider did not answer in time"},
    EGRESS_REFUSED: {"retryable": False, "abstain": True, "summary": "the endpoint is not on the provider's allow-list"},
    RESPONSE_TOO_LARGE: {"retryable": False, "abstain": True, "summary": "the answer is larger than the cap"},
    PROVIDER_SPEND_UNCONFIGURED: {"retryable": False, "abstain": True,
                                  "summary": "the node provider-spend quota and price table are not configured"},
    PROVIDER_SPEND_INVALID_CONFIG: {"retryable": False, "abstain": True,
                                    "summary": "the node provider-spend configuration is invalid"},
    PROVIDER_PRICE_UNKNOWN: {"retryable": False, "abstain": True,
                             "summary": "no price entry exists for this provider tool; the cost is unknown"},
    PROVIDER_QUOTA_EXHAUSTED: {"retryable": False, "abstain": True,
                               "summary": "the monthly provider-spend quota would be exceeded"},
    PROVIDER_SPEND_UNAVAILABLE: {"retryable": False, "abstain": True,
                                 "summary": "provider spend could not be checked or recorded"},
}

# A parameter whose name looks like a credential never reaches the archive, even
# when an adapter puts one in a query string.
_SECRET_PARAM = re.compile(r"(^|[_-])(key|token|secret|password|passwd|signature|sig|auth|credential|access)s?$", re.I)


class ToolError(Exception):
    """One answer from the taxonomy. A provider never raises anything else."""

    def __init__(self, code, message, details=None, retryable=None):
        super().__init__(message)
        self.code = code
        self.details = details or {}
        rule = ERROR_TAXONOMY.get(code, {})
        self.retryable = rule.get("retryable", False) if retryable is None else bool(retryable)

    def as_dict(self):
        rule = ERROR_TAXONOMY.get(self.code, {})
        return {"code": self.code, "message": str(self), "retryable": self.retryable,
                "abstain": rule.get("abstain", True), "details": self.details}


class EvidenceRequired(ToolError):
    """A result without an evidence record cannot become an assertion."""

    def __init__(self, tool):
        super().__init__("evidence_required", "A result from %s carries no evidence record and cannot be committed" % tool,
                         {"tool": tool})


def _field(kind, required=False, **rules):
    rule = {"type": kind, "required": bool(required)}
    rule.update(rules)
    return rule


# The shapes follow the archive's own fields, so a value that passes the contract
# is a value the archive can hold: a carrier is 2-3 characters, an airport 3-4,
# an aircraft type 2-4, a flight number 2-10. A code is normalised to upper case
# exactly as `schema_runtime` does.
def _flight_number(required=False):
    return _field("code", required, min=2, max=10)


def _airport(required=False):
    return _field("code", required, min=3, max=4)


def _carrier(required=False):
    return _field("code", required, min=2, max=3)


def _aircraft(required=False):
    return _field("code", required, min=2, max=4)


def _registration(required=False):
    return _field("string", required, max=20)


def _iso(moment):
    return dt.datetime.fromtimestamp(float(moment), dt.timezone.utc).isoformat()


def _canonical(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def _digest(value):
    return hashlib.sha256(value if isinstance(value, bytes) else _canonical(value).encode("utf-8")).hexdigest()


def _redact_url(url):
    """The URL as the archive may keep it: no fragment, no credential-shaped value."""
    parts = urlsplit(str(url))
    query = [(name, "REDACTED" if _SECRET_PARAM.search(name) else value)
             for name, value in parse_qsl(parts.query, keep_blank_values=True)]
    return urlunsplit((parts.scheme, parts.netloc, parts.path or "/", urlencode(query), ""))


def _check_scalar(rule, value, where, code):
    kind = rule["type"]
    if kind == "string":
        if not isinstance(value, str):
            raise ToolError(code, "%s must be a string" % where)
        if len(value) > rule.get("max", 200):
            raise ToolError(code, "%s is longer than %d characters" % (where, rule.get("max", 200)))
        return value
    if kind == "code":
        if not isinstance(value, str):
            raise ToolError(code, "%s must be a code" % where)
        text = value.upper()
        low, high = rule.get("min", 2), rule.get("max", 4)
        if not re.fullmatch(r"^[A-Z0-9]{%d,%d}$" % (low, high), text):
            raise ToolError(code, "%s must be %d-%d letters or digits" % (where, low, high))
        return text
    if kind == "date":
        try:
            dt.date.fromisoformat(value)
        except (TypeError, ValueError):
            raise ToolError(code, "%s must be an ISO date" % where) from None
        return value
    if kind == "datetime":
        text = value if isinstance(value, str) else ""
        try:
            dt.datetime.fromisoformat(text.replace("Z", "+00:00"))
        except ValueError:
            raise ToolError(code, "%s must be an ISO datetime" % where) from None
        return text
    if kind == "int":
        if isinstance(value, bool) or not isinstance(value, int):
            raise ToolError(code, "%s must be an integer" % where)
        if "min" in rule and value < rule["min"]:
            raise ToolError(code, "%s is below %d" % (where, rule["min"]))
        if "max" in rule and value > rule["max"]:
            raise ToolError(code, "%s is above %d" % (where, rule["max"]))
        return value
    if kind == "number":
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            raise ToolError(code, "%s must be a number" % where)
        return float(value)
    if kind == "boolean":
        if not isinstance(value, bool):
            raise ToolError(code, "%s must be true or false" % where)
        return value
    if kind == "enum":
        if value not in rule.get("values", ()):
            raise ToolError(code, "%s must be one of %s" % (where, ", ".join(rule.get("values", ()))))
        return value
    raise ToolError(code, "%s has an unsupported type %s" % (where, kind))


def validate(schema, value, where, code):
    """Validate against the mini-schema. An unknown field is an error, never a
    forwarded one: the schema is the contract for what may leave the machine."""
    if not isinstance(value, dict):
        raise ToolError(code, "%s must be an object" % where)
    unknown = sorted(set(value) - set(schema))
    if unknown:
        raise ToolError(code, "%s carries fields outside the contract: %s" % (where, ", ".join(unknown)),
                        {"fields": unknown})
    result = {}
    for name, rule in schema.items():
        if name not in value:
            if rule.get("required"):
                raise ToolError(code, "%s.%s is required" % (where, name))
            continue
        item = value[name]
        path = "%s.%s" % (where, name)
        if rule["type"] == "array":
            if not isinstance(item, list):
                raise ToolError(code, "%s must be an array" % path)
            if len(item) > rule.get("max", 100):
                raise ToolError(code, "%s holds more than %d items" % (path, rule.get("max", 100)))
            item_rule = rule.get("item", {"type": "string"})
            result[name] = [validate(item_rule.get("fields", {}), row, "%s[%d]" % (path, index), code)
                            if item_rule["type"] == "object" else _check_scalar(item_rule, row, "%s[%d]" % (path, index), code)
                            for index, row in enumerate(item)]
        elif rule["type"] == "object":
            result[name] = validate(rule.get("fields", {}), item, path, code)
        else:
            result[name] = _check_scalar(rule, item, path, code)
    return result


FLIGHT_REF = {
    "flightNumber": _flight_number(True),
    "date": _field("date", True),
}
OCCURRENCE = {
    "flightNumber": _flight_number(True),
    "date": _field("date", True),
    "origin": _airport(),
    "destination": _airport(),
    "marketingCarrier": _carrier(),
    "operatingCarrier": _carrier(),
    "scheduledDeparture": _field("datetime"),
    "scheduledArrival": _field("datetime"),
    "status": _field("enum", values=("scheduled", "departed", "arrived", "cancelled", "diverted", "unknown")),
}
OCCURRENCE_ITEM = {"type": "object", "fields": OCCURRENCE}
CABIN = _field("enum", values=("F", "J", "W", "Y"))

# The contract. A tool states what it needs; a provider states what it covers;
# the registry refuses a call the provider cannot answer.
#
# `needs.regions` is the coverage a tool requires (`*` means the tool is useful
# anywhere). `needs.historyDepthDays` is the depth a request needs when it names
# no date; a request that names one needs the depth that reaches it.
TOOL_SPECS = {
    "search_flight_candidates": {
        "title": "Search flight candidates",
        "summary": "Find flights that could match a remembered date, route or number.",
        "input": {"dateFrom": _field("date", True), "dateTo": _field("date", True), "origin": _airport(),
                  "destination": _airport(), "carrier": _carrier(), "flightNumber": _flight_number()},
        "output": {"candidates": _field("array", True, max=50, item=OCCURRENCE_ITEM)},
        "needs": {"regions": ["*"], "historyDepthDays": 365,
                  "fields": ["flightNumber", "date", "origin", "destination", "marketingCarrier"]},
        "cost": {"unit": "call", "units": 1}, "rateLimit": {"perMinute": 30},
        "cache": {"ttlSeconds": 86400, "retention": "device"},
    },
    "get_flight_occurrence": {
        "title": "Get one flight occurrence",
        "summary": "The scheduled and operated facts of one flight on one date.",
        "input": dict(FLIGHT_REF, origin=_airport()),
        "output": {"occurrence": _field("object", True, fields=OCCURRENCE)},
        "needs": {"regions": ["*"], "historyDepthDays": 365,
                  "fields": ["flightNumber", "date", "origin", "destination", "operatingCarrier", "status"]},
        "cost": {"unit": "call", "units": 1}, "rateLimit": {"perMinute": 30},
        "cache": {"ttlSeconds": 86400, "retention": "device"},
    },
    "resolve_codeshare": {
        "title": "Resolve a codeshare",
        "summary": "Which carrier actually operated a marketed flight.",
        "input": dict(FLIGHT_REF, marketingCarrier=_carrier(True)),
        "output": {"operatingCarrier": _carrier(True), "operatingFlightNumber": _flight_number(),
                   "basis": _field("string", True, max=300)},
        "needs": {"regions": ["*"], "historyDepthDays": 365, "fields": ["operatingCarrier"]},
        "cost": {"unit": "call", "units": 1}, "rateLimit": {"perMinute": 30},
        "cache": {"ttlSeconds": 604800, "retention": "device"},
    },
    "get_actual_aircraft": {
        "title": "Get the actual aircraft",
        "summary": "The aircraft type that operated a flight, not the one that was planned.",
        "input": dict(FLIGHT_REF, origin=_airport()),
        "output": {"aircraftType": _aircraft(True), "registration": _registration(),
                   "basis": _field("string", True, max=300)},
        "needs": {"regions": ["*"], "historyDepthDays": 365, "fields": ["aircraftType"]},
        "cost": {"unit": "call", "units": 2}, "rateLimit": {"perMinute": 20},
        "cache": {"ttlSeconds": 604800, "retention": "device"},
    },
    "get_aircraft_registration": {
        "title": "Get a registration",
        "summary": "The registration observed on a flight, with the moment it was observed.",
        "input": dict(FLIGHT_REF),
        "output": {"registration": _registration(True), "aircraftType": _aircraft(),
                   "observedAt": _field("datetime", True)},
        "needs": {"regions": ["*"], "historyDepthDays": 365, "fields": ["registration"]},
        "cost": {"unit": "call", "units": 2}, "rateLimit": {"perMinute": 20},
        "cache": {"ttlSeconds": 604800, "retention": "device"},
    },
    "get_aircraft_history": {
        "title": "Get an aircraft's history",
        "summary": "Which airlines an airframe has served, and when.",
        "input": {"registration": _registration(True)},
        "output": {"history": _field("array", True, max=50, item={"type": "object", "fields": {
            "from": _field("date", True), "to": _field("date"), "airline": _carrier(True),
            "aircraftType": _aircraft()}})},
        "needs": {"regions": ["*"], "historyDepthDays": 3650, "fields": ["registration", "airline"]},
        "cost": {"unit": "call", "units": 3}, "rateLimit": {"perMinute": 10},
        "cache": {"ttlSeconds": 2592000, "retention": "device"},
    },
    "get_flight_track": {
        "title": "Get a flown track",
        "summary": "The track a flight actually flew. A provider that cannot answer says so.",
        "input": dict(FLIGHT_REF),
        "output": {"available": _field("boolean", True), "points": _field("int", min=0, max=100000),
                   "distanceKm": _field("int", min=0, max=50000)},
        "needs": {"regions": ["*"], "historyDepthDays": 90, "fields": ["track"]},
        "cost": {"unit": "call", "units": 3}, "rateLimit": {"perMinute": 10},
        "cache": {"ttlSeconds": 86400, "retention": "session"},
    },
    "search_route_network": {
        "title": "Search a route network",
        "summary": "Which routes a carrier or an aircraft type flies from a place.",
        "input": {"origin": _airport(True), "destination": _airport(), "carrier": _carrier(),
                  "aircraftType": _aircraft()},
        "output": {"routes": _field("array", True, max=200, item={"type": "object", "fields": {
            "origin": _airport(True), "destination": _airport(True), "carrier": _carrier(True),
            "aircraftType": _aircraft()}})},
        "needs": {"regions": ["*"], "historyDepthDays": 0, "fields": ["origin", "destination", "carrier"]},
        "cost": {"unit": "call", "units": 2}, "rateLimit": {"perMinute": 20},
        "cache": {"ttlSeconds": 604800, "retention": "device"},
    },
    "search_flight_offers": {
        "title": "Search real offers",
        "summary": "Offers a licensed seller actually sells, with a price and a validity.",
        "input": {"origin": _airport(True), "destination": _airport(True),
                  "dateFrom": _field("date", True), "dateTo": _field("date", True), "cabin": CABIN},
        "output": {"offers": _field("array", True, max=50, item={"type": "object", "fields": {
            "offerId": _field("string", True, max=100), "amount": _field("number", True),
            "currency": _field("string", True, max=3), "validUntil": _field("datetime", True),
            "cabin": CABIN}})},
        "needs": {"regions": ["*"], "historyDepthDays": 0, "fields": ["offer", "price", "validity"]},
        "cost": {"unit": "call", "units": 5}, "rateLimit": {"perMinute": 10},
        "cache": {"ttlSeconds": 900, "retention": "session"},
    },
    "reprice_offer": {
        "title": "Re-price an offer",
        "summary": "Ask again whether an offer is still real, at the price it quoted.",
        "input": {"offerId": _field("string", True, max=100)},
        "output": {"offerId": _field("string", True, max=100), "amount": _field("number", True),
                   "currency": _field("string", True, max=3), "validUntil": _field("datetime", True),
                   "stillAvailable": _field("boolean", True)},
        "needs": {"regions": ["*"], "historyDepthDays": 0, "fields": ["offer", "price", "validity"]},
        "cost": {"unit": "call", "units": 2}, "rateLimit": {"perMinute": 10},
        "cache": {"ttlSeconds": 0, "retention": "session"},
    },
    "get_cabin_product": {
        "title": "Get cabin products",
        "summary": "The cabin products an airline installs, by aircraft type where known.",
        "input": {"airline": _carrier(True), "aircraftType": _aircraft(), "cabin": CABIN},
        "output": {"products": _field("array", True, max=50, item={"type": "object", "fields": {
            "airline": _carrier(True), "name": _field("string", True, max=100),
            "seat": _field("string", max=100), "layoutVersion": _field("string", max=50),
            "aircraftType": _aircraft()}})},
        "needs": {"regions": ["*"], "historyDepthDays": 0, "fields": ["cabinProduct"]},
        "cost": {"unit": "call", "units": 2}, "rateLimit": {"perMinute": 20},
        "cache": {"ttlSeconds": 2592000, "retention": "device"},
    },
    "search_aviation_evidence": {
        "title": "Search aviation evidence",
        "summary": "Sources that speak to a claim, each with a URL and the moment it was read.",
        "input": {"claim": _field("string", True, max=300), "entity": _field("string", max=100)},
        "output": {"sources": _field("array", True, max=20, item={"type": "object", "fields": {
            "url": _field("string", True, max=2000), "title": _field("string", max=300),
            "excerpt": _field("string", max=500), "retrievedAt": _field("datetime", True)}})},
        "needs": {"regions": ["*"], "historyDepthDays": 0, "fields": ["url", "excerpt"]},
        "cost": {"unit": "call", "units": 2}, "rateLimit": {"perMinute": 10},
        "cache": {"ttlSeconds": 86400, "retention": "session"},
    },
}

for _tool_id, _spec in TOOL_SPECS.items():
    _spec["id"] = _tool_id
    _spec["errors"] = tuple(ERROR_TAXONOMY)
    _spec["sentFields"] = sorted(_spec["input"])


class Provider:
    """What an adapter must implement. The product ships none of these.

    `tools()` is read once, at registration: a consent record names tools, and a
    capability that changed afterwards would make the record lie. A provider
    reports a change through `health()`. `coverage()` and `health()` are called
    on discovery and on every call, so they must be cheap and must not raise —
    the registry treats an exception as "not covered" and "down".

    `covers(request)` is required from a provider whose coverage is not `*`: it
    answers whether this request is inside the coverage the provider declared.
    `claim(tool, data)` is optional and returns the human sentence the evidence
    record carries; without it the record carries a machine summary.
    """

    id = ""
    allowed_hosts = ()

    def tools(self):
        return tuple(TOOL_SPECS)

    def coverage(self):
        """{"regions": [...], "historyDepthDays": int, "fields": [...]}"""
        raise NotImplementedError

    def health(self):
        """{"status": "ok" | "degraded" | "down", "detail": str}"""
        raise NotImplementedError

    def request(self, tool, payload):
        """{"url": str, "headers": {str: str}, "body": bytes | None} — nothing else.

        A credential belongs in a header. The registry stores no header, and it
        redacts credential-shaped query parameters from everything it keeps.
        """
        raise NotImplementedError

    def parse(self, tool, raw):
        """Map the vendor's answer onto the tool's output contract."""
        raise NotImplementedError


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise net_guard.UnsafeURLError("redirects are disabled for provider egress")


class Egress:
    """The only outbound path a tool may take.

    The allow-list is compared before DNS, redirects and proxies are disabled,
    the timeout is bounded and the answer is capped — the pattern of ADR-0012
    §4 applied per provider (ADR-0015 §3). The opener and the resolver are
    injectable so the guard is tested without a network.
    """

    def __init__(self, timeout=10.0, max_bytes=1048576, resolver=socket.getaddrinfo, opener=None):
        self.timeout = float(timeout)
        self.max_bytes = int(max_bytes)
        self.resolver = resolver
        self._opener = opener if opener is not None else urllib.request.build_opener(
            urllib.request.ProxyHandler({}), _NoRedirect())

    def fetch(self, url, allowed_hosts, headers=None, body=None):
        try:
            target = net_guard.validate_allowed_url(url, allowed_hosts, self.resolver)
        except net_guard.UnsafeURLError as error:
            raise ToolError(EGRESS_REFUSED, str(error), {"stage": "egress"}) from None
        request = urllib.request.Request(target, data=body, method="POST" if body is not None else "GET")
        for name, value in (headers or {}).items():
            request.add_header(name, value)
        try:
            with self._opener.open(request, timeout=self.timeout) as response:
                payload = response.read(self.max_bytes + 1)
        except net_guard.UnsafeURLError as error:
            raise ToolError(EGRESS_REFUSED, str(error), {"stage": "egress"}) from None
        except urllib.error.HTTPError as error:
            status = int(error.code)
            if status == 429:
                raise ToolError(RATE_LIMITED, "the provider rate-limited the call",
                                {"stage": "egress", "httpStatus": status}) from None
            raise ToolError(PROVIDER_UNAVAILABLE, "the provider answered %s" % status,
                            {"stage": "egress", "httpStatus": status}, retryable=status >= 500) from None
        except (urllib.error.URLError, socket.timeout, TimeoutError, OSError) as error:
            reason = getattr(error, "reason", error)
            timed_out = isinstance(reason, (socket.timeout, TimeoutError))
            raise ToolError(TIMEOUT if timed_out else PROVIDER_UNAVAILABLE,
                            "the provider did not answer: %s" % str(reason)[:200], {"stage": "egress"}) from None
        if len(payload) > self.max_bytes:
            raise ToolError(RESPONSE_TOO_LARGE, "the answer is larger than %d bytes" % self.max_bytes,
                            {"stage": "egress"})
        return payload


def _check_plan(plan):
    """An adapter answers with a URL, string headers and bytes — nothing else."""
    if not isinstance(plan, dict) or not isinstance(plan.get("url"), str) or not plan["url"].strip():
        raise ToolError(PROVIDER_UNAVAILABLE, "the provider adapter returned no request URL",
                        {"stage": "request"}, retryable=False)
    headers = plan.get("headers") or {}
    if not isinstance(headers, dict) or not all(isinstance(name, str) and isinstance(value, str)
                                                for name, value in headers.items()):
        raise ToolError(PROVIDER_UNAVAILABLE, "the provider adapter returned malformed headers",
                        {"stage": "request"}, retryable=False)
    body = plan.get("body")
    if body is not None and not isinstance(body, (bytes, bytearray)):
        raise ToolError(PROVIDER_UNAVAILABLE, "the provider adapter returned a body that is not bytes",
                        {"stage": "request"}, retryable=False)
    return {"url": plan["url"], "headers": dict(headers), "body": bytes(body) if body is not None else None}


def _check_budget(budget, task):
    """The budget a call may spend. A budget the registry does not understand is
    refused, never ignored: a limit that is silently dropped is a limit that
    does not exist."""
    if budget is None:
        return {}
    if not isinstance(budget, dict):
        raise ToolError(INVALID_INPUT, "a budget must be an object", {"stage": "budget"})
    unknown = sorted(set(budget) - {"task", "traveller"})
    if unknown:
        raise ToolError(INVALID_INPUT, "a budget may only name the task and traveller scopes: %s" % ", ".join(unknown),
                        {"stage": "budget", "scopes": unknown})
    if "task" in budget and task is None:
        raise ToolError(INVALID_INPUT, "a task budget needs a task id", {"stage": "budget"})
    checked = {}
    for scope, limit in budget.items():
        if not isinstance(limit, dict) or not limit:
            raise ToolError(INVALID_INPUT, "the %s budget needs maxCalls or maxUnits" % scope,
                            {"stage": "budget", "scope": scope})
        extra = sorted(set(limit) - {"maxCalls", "maxUnits"})
        if extra:
            raise ToolError(INVALID_INPUT, "the %s budget carries unknown limits: %s" % (scope, ", ".join(extra)),
                            {"stage": "budget", "scope": scope, "limits": extra})
        for name, value in limit.items():
            if isinstance(value, bool) or not isinstance(value, int) or value < 0:
                raise ToolError(INVALID_INPUT, "the %s budget %s must be a whole number that is not negative"
                                % (scope, name), {"stage": "budget", "scope": scope, "limit": name})
        checked[scope] = dict(limit)
    return checked


class AviationToolRegistry:
    """The registry. It holds the contract, the consents, the budgets and the cache.

    A cache entry and a budget are both keyed by workspace and traveller: one
    traveller's result is never served to another, and one traveller's spend can
    never come out of another's budget.
    """

    def __init__(self, clock=time.monotonic, now=time.time, egress=None, trace_limit=500,
                 spend_gate=None):
        self._specs = {tool: dict(spec) for tool, spec in TOOL_SPECS.items()}
        self._providers = {}
        self._hosts = {}
        self._tools = {}
        self._consents = {}
        self._cache = {}
        self._budgets = {}
        self._limiters = {}
        self._trace = []
        self._trace_limit = int(trace_limit)
        self._lock = threading.RLock()
        self.clock = clock
        self.now = now
        self.egress = egress if egress is not None else Egress()
        self._spend_gate = spend_gate

    def set_spend_gate(self, spend_gate):
        """Attach the node's pre-egress provider-spend gate (operator config)."""
        self._spend_gate = spend_gate
        return self

    # ---- the contract -----------------------------------------------------
    def specs(self):
        with self._lock:
            return [self.spec(tool) for tool in sorted(self._specs)]

    def spec(self, tool):
        with self._lock:
            if not isinstance(tool, str) or tool not in self._specs:
                raise ToolError(UNKNOWN_TOOL, "%s is not in the contract" % tool, {"tool": tool})
            # A copy: a caller may read the contract and must not be able to
            # change what the registry enforces.
            return json.loads(_canonical(self._specs[tool]))

    def sent_fields(self, tool):
        """Exactly what a call may send. The traveller sees this before enabling."""
        return list(self.spec(tool)["sentFields"])

    # ---- providers --------------------------------------------------------
    def register(self, provider):
        """Register an adapter. The product registers none; tests register a fixture."""
        provider_id = str(getattr(provider, "id", "") or "").strip()
        if not provider_id:
            raise ValueError("a provider needs an id")
        hosts = tuple(str(host or "").strip().rstrip(".").lower() for host in (getattr(provider, "allowed_hosts", ()) or ()))
        if not hosts or not all(hosts):
            raise ValueError("a provider needs an allow-list of hosts")
        tools = tuple(provider.tools() or ())
        if not tools:
            raise ValueError("a provider must implement at least one tool")
        unknown = sorted(set(tools) - set(TOOL_SPECS))
        if unknown:
            raise ValueError("a provider may only implement tools in the contract: %s" % ", ".join(unknown))
        with self._lock:
            if provider_id in self._providers:
                raise ValueError("%s is already registered" % provider_id)
            self._providers[provider_id] = provider
            self._hosts[provider_id] = hosts
            # The offer is read once: a consent record names tools, and a
            # capability that changed after consent would make the record lie.
            self._tools[provider_id] = tuple(sorted(set(tools)))
        return provider_id

    def providers(self):
        with self._lock:
            return sorted(self._providers)

    def _candidates(self, tool):
        """Every provider that implements a tool, by id."""
        with self._lock:
            return [provider_id for provider_id in sorted(self._providers) if tool in self._tools[provider_id]]

    def _provider_for(self, tool, workspace=None, traveller=None):
        """The provider that answers a tool: the first one this traveller enabled
        for it, else the first one that implements it.

        Without a workspace the choice is the first by id, which is what
        discovery shows before anyone has consented. There is no fallback when
        the chosen provider does not cover the request: the answer is
        `unsupported`, and discovery names the other providers that implement
        the tool.
        """
        with self._lock:
            candidates = [provider_id for provider_id in sorted(self._providers) if tool in self._tools[provider_id]]
            if not candidates:
                return None, None, ()
            chosen = candidates[0]
            if workspace is not None:
                consents = self._consents.get((workspace, traveller), {}) or {}
                for provider_id in candidates:
                    record = consents.get(provider_id)
                    if record and tool in record["tools"]:
                        chosen = provider_id
                        break
            return chosen, self._providers[chosen], self._hosts[chosen]

    # ---- consent ----------------------------------------------------------
    def enable(self, workspace, traveller, provider_id, tools=None):
        """A traveller enables one provider, optionally for a subset of its tools.

        Off by default, per person and per provider (ADR-0015 §4). The record
        names the tools the traveller agreed to; a call to any other tool of that
        provider is refused.
        """
        with self._lock:
            if not isinstance(provider_id, str) or provider_id not in self._providers:
                raise ToolError(NOT_CONFIGURED, "%s is not a configured provider" % provider_id,
                                {"provider": provider_id})
            offered = self._tools[provider_id]
            if tools is None:
                chosen = offered
            elif isinstance(tools, (list, tuple, set, frozenset)) and all(isinstance(item, str) for item in tools):
                chosen = tuple(tools)
            else:
                raise ToolError(INVALID_INPUT, "tools must be a list of tool ids", {"provider": provider_id})
            if not chosen:
                raise ToolError(INVALID_INPUT, "choose at least one tool, or revoke the provider",
                                {"provider": provider_id})
            outside = sorted(set(chosen) - set(offered))
            if outside:
                raise ToolError(INVALID_INPUT, "%s does not implement %s" % (provider_id, ", ".join(outside)),
                                {"provider": provider_id, "tools": outside})
            record = {"enabledAt": _iso(self.now()), "tools": sorted(set(chosen))}
            self._consents.setdefault((workspace, traveller), {})[provider_id] = record
            return dict(record)

    def revoke(self, workspace, traveller, provider_id):
        """Revocation stops calls and deletes that provider's cached results."""
        with self._lock:
            if not isinstance(provider_id, str) or provider_id not in self._providers:
                raise ToolError(NOT_CONFIGURED, "%s is not a configured provider" % provider_id,
                                {"provider": provider_id})
            consents = self._consents.get((workspace, traveller), {})
            removed = consents.pop(provider_id, None)
            if not consents:
                self._consents.pop((workspace, traveller), None)
            for key in [key for key in self._cache if key[:3] == (workspace, traveller, provider_id)]:
                self._cache.pop(key, None)
            return removed is not None

    def enabled(self, workspace, traveller):
        with self._lock:
            return sorted(self._consents.get((workspace, traveller), {}))

    def _consent(self, workspace, traveller, provider_id, tool):
        with self._lock:
            record = (self._consents.get((workspace, traveller), {}) or {}).get(provider_id)
        return record if record and tool in record["tools"] else None

    # ---- discovery --------------------------------------------------------
    def describe(self, workspace=None, traveller=None):
        with self._lock:
            enabled = set(self._consents.get((workspace, traveller), {})) if workspace is not None else set()
            registered = [(provider_id, self._providers[provider_id], self._hosts[provider_id])
                          for provider_id in sorted(self._providers)]
        providers = []
        for provider_id, provider, hosts in registered:
            providers.append({"id": provider_id, "allowedHosts": sorted(hosts),
                              "coverage": self._safe(provider.coverage, {}),
                              "health": self._safe(provider.health, {"status": "down", "detail": "the provider did not report its health"}),
                              "enabled": provider_id in enabled})
        tools = []
        for spec in self.specs():
            provider_id, _, _ = self._provider_for(spec["id"], workspace, traveller)
            consented = self._consent(workspace, traveller, provider_id, spec["id"]) if provider_id else None
            tools.append({"id": spec["id"], "title": spec["title"], "summary": spec["summary"],
                          "input": spec["input"], "output": spec["output"], "needs": spec["needs"],
                          "cost": spec["cost"], "rateLimit": spec["rateLimit"], "cache": spec["cache"],
                          "errors": list(ERROR_TAXONOMY), "sentFields": spec["sentFields"],
                          "provider": provider_id, "providers": self._candidates(spec["id"]),
                          "state": NOT_CONFIGURED if provider_id is None else
                          (NOT_ENABLED if not consented else "ready")})
        return {"version": CONTRACT_VERSION, "configured": bool(registered),
                "providers": providers, "tools": tools}

    # ---- budgets ----------------------------------------------------------
    def _budget_key(self, workspace, traveller, scope, name):
        return (workspace, traveller, scope, name)

    def _reserve(self, key, limit, units):
        used = self._budgets.setdefault(key, {"calls": 0, "units": 0})
        max_calls = limit.get("maxCalls")
        max_units = limit.get("maxUnits")
        if (max_calls is not None and used["calls"] + 1 > int(max_calls)) or \
                (max_units is not None and used["units"] + units > int(max_units)):
            raise ToolError(BUDGET_EXCEEDED, "the %s budget is spent" % key[2],
                            {"scope": key[2], "name": key[3], "used": dict(used), "limit": dict(limit)})
        used["calls"] += 1
        used["units"] += units

    def _refund(self, key, units):
        used = self._budgets.get(key)
        if used:
            used["calls"] = max(0, used["calls"] - 1)
            used["units"] = max(0, used["units"] - units)

    def budget_used(self, workspace, traveller, task=None):
        with self._lock:
            result = {"traveller": dict(self._budgets.get(self._budget_key(workspace, traveller, "traveller", "*"),
                                                          {"calls": 0, "units": 0}))}
            if task is not None:
                result["task"] = dict(self._budgets.get(self._budget_key(workspace, traveller, "task", task),
                                                        {"calls": 0, "units": 0}))
            return result

    # ---- the call ---------------------------------------------------------
    def call(self, tool, payload, workspace, traveller, task=None, budget=None, run_id=None):
        """One tool call. Every refusal is an answer from the taxonomy; nothing raises.

        A cached answer costs nothing and is returned before any budget or rate
        limit is touched. A call that leaves the machine is charged even when the
        provider fails; a call refused before egress is refunded. When a
        provider-spend gate is attached (#81), the quota and price table are
        checked and the call is recorded before any egress.
        """
        try:
            spec = self.spec(tool)
        except ToolError as error:
            return self._abstain(tool, error.code, dict(error.details, tool=tool), message=str(error))
        provider_id, provider, hosts = self._provider_for(tool, workspace, traveller)
        if provider is None:
            return self._abstain(tool, NOT_CONFIGURED, {"tool": tool})
        try:
            request = validate(spec["input"], payload or {}, tool, INVALID_INPUT)
            limits = _check_budget(budget, task)
        except ToolError as error:
            return self._abstain(tool, error.code, dict(error.details, tool=tool, provider=provider_id),
                                 message=str(error))
        if not self._consent(workspace, traveller, provider_id, tool):
            return self._abstain(tool, NOT_ENABLED, {"tool": tool, "provider": provider_id})
        missing = self._uncovered(spec, provider, request)
        if missing:
            return self._abstain(tool, UNSUPPORTED, {"tool": tool, "provider": provider_id, "missing": missing})
        cache_key = (workspace, traveller, provider_id, tool, _digest(request))
        charged = []
        units = int(spec["cost"]["units"])
        with self._lock:
            cached = self._cache.get(cache_key)
            if cached and cached["expires"] > self.clock():
                result = json.loads(cached["payload"])
                result["cached"] = True
                result["trace"]["cached"] = True
                self._record(tool, provider_id, request, result["trace"], None, self.clock())
                return result
            limiter = self._limiters.get((provider_id, tool))
            if limiter is None:
                limiter = net_guard.RateLimiter(limit=spec["rateLimit"]["perMinute"], window=60.0, clock=self.clock)
                self._limiters[(provider_id, tool)] = limiter
            if not limiter.allow(tool):
                return self._abstain(tool, RATE_LIMITED, {"tool": tool, "provider": provider_id,
                                                         "retryAfterSeconds": 60})
            try:
                if limits.get("task"):
                    key = self._budget_key(workspace, traveller, "task", task)
                    self._reserve(key, limits["task"], units)
                    charged.append(key)
                if limits.get("traveller"):
                    key = self._budget_key(workspace, traveller, "traveller", "*")
                    self._reserve(key, limits["traveller"], units)
                    charged.append(key)
            except ToolError as error:
                for key in charged:
                    self._refund(key, units)
                return self._abstain(tool, error.code, dict(error.details, tool=tool, provider=provider_id),
                                     message=str(error))
        decision = None
        if self._spend_gate is not None:
            try:
                decision = self._spend_gate.before_call(
                    tool=tool, provider=provider_id, workspace=workspace, traveller=traveller,
                    task=task, run_id=run_id, units=units)
            except Exception:
                decision = None
            if not isinstance(decision, dict) or not decision.get("allowed"):
                with self._lock:
                    for key in charged:
                        self._refund(key, units)
                code = (decision or {}).get("code") if isinstance(decision, dict) else None
                message = (decision or {}).get("message") if isinstance(decision, dict) else None
                return self._abstain(tool, code or PROVIDER_SPEND_UNAVAILABLE,
                                     {"tool": tool, "provider": provider_id, "stage": "billing"},
                                     message=message)
        started = self.clock()
        stage = "request"
        failure = None
        try:
            plan = _check_plan(provider.request(tool, request))
            stage = "egress"
            raw = self.egress.fetch(plan["url"], hosts, headers=plan["headers"], body=plan["body"])
            stage = "parse"
            parsed = provider.parse(tool, raw)
            stage = "output"
            data = validate(spec["output"], parsed, tool, INVALID_OUTPUT)
        except ToolError as error:
            error.details.setdefault("stage", stage)
            failure = error
        except Exception as error:  # an adapter bug is an answer, never a stack trace
            failure = ToolError(INVALID_OUTPUT if stage in ("parse", "output") else PROVIDER_UNAVAILABLE,
                                "the provider adapter failed at the %s stage: %s" % (stage, type(error).__name__),
                                {"stage": stage}, retryable=False)
        if failure is not None:
            pre_egress = failure.details.get("stage") == "request" or failure.code == EGRESS_REFUSED
            if pre_egress:
                with self._lock:
                    for key in charged:
                        self._refund(key, units)
            if decision is not None:
                self._spend_gate.settle(decision, egressed=not pre_egress)
            with self._lock:
                self._record(tool, provider_id, request, None, failure, started)
            return self._abstain(tool, failure.code, dict(failure.details, provider=provider_id),
                                 message=str(failure), retryable=failure.retryable)
        retrieved = self.now()
        safe_url = _redact_url(plan["url"])
        result = {
            "status": "ok", "tool": tool, "provider": provider_id, "contractVersion": CONTRACT_VERSION,
            "data": data, "sentFields": sorted(request), "cached": False,
            "artifact": {"id": "art_%s" % _digest([tool, provider_id, request, retrieved])[:24],
                         "kind": "link", "origin": safe_url[:500], "receivedAt": _iso(retrieved),
                         "contentSha256": _digest(raw), "bytes": len(raw),
                         "retention": spec["cache"]["retention"]},
            "evidence": {"claim": self._claim(provider, tool, provider_id, data)[:500],
                         "url": safe_url[:2000], "at": _iso(retrieved),
                         "status": "pending", "source": provider_id[:200]},
            "trace": {"requestHash": _digest(request), "contentSha256": _digest(raw),
                      "retrievedAt": _iso(retrieved), "durationMs": self._duration(started),
                      "cost": dict(spec["cost"]), "cached": False},
        }
        with self._lock:
            self._record(tool, provider_id, request, result["trace"], None, started)
            ttl = int(spec["cache"]["ttlSeconds"])
            if ttl > 0:
                self._cache[cache_key] = {"expires": self.clock() + ttl, "payload": _canonical(result)}
        return result

    # ---- committing -------------------------------------------------------
    def to_assertion(self, result, subject, field, value, verdict="source_verified", assertion_id=None,
                     evidence_id=None):
        """Turn a result into an archive assertion.

        A result without an evidence record cannot be committed: the archive's
        own rule (`assertion_without_evidence`) is enforced here, before the
        caller writes anything. The artefact must be added to the archive by the
        caller; its id is what the assertion cites.
        """
        tool = str((result or {}).get("tool") or "unknown")
        evidence = (result or {}).get("evidence")
        if not isinstance(evidence, dict) or not evidence.get("url"):
            raise EvidenceRequired(tool)
        for name, raw in (("subject", subject), ("field", field), ("value", value)):
            if not str(raw if raw is not None else "").strip():
                raise ToolError(INVALID_INPUT, "an assertion needs a %s" % name, {"tool": tool})
        normalized = schema_runtime.normalize_evidence(evidence)
        artifact = result.get("artifact") or {}
        ident = evidence_id or artifact.get("id")
        if not ident:
            raise EvidenceRequired(tool)
        trace = result.get("trace") or {}
        digest = trace.get("contentSha256")
        if verdict == "source_verified" and not digest:
            raise ToolError(INVALID_INPUT, "a source_verified assertion needs the content digest of the answer",
                            {"tool": tool})
        assertion = {"id": assertion_id or "asr_%s" % _digest([tool, subject, field, value])[:24],
                     "subject": str(subject).strip()[:100], "field": str(field).strip()[:50],
                     "value": str(value).strip()[:500], "verdict": verdict, "evidenceIds": [ident]}
        retrieved = trace.get("retrievedAt") or normalized.get("at")
        if retrieved:
            assertion["retrievedAt"] = retrieved
        if digest:
            assertion["contentSha256"] = digest
        return {"artifact": artifact, "evidence": normalized, "assertion": assertion}

    def commit(self, archive, result, subject, field, value, verdict="source_verified", airports=None,
               now=None, assertion_id=None):
        """Add one result to an archive, or refuse.

        The artefact and the assertion are written; the evidence record is
        returned, not stored, because the archive keeps evidence inside the
        mission that made the claim. The gate is the archive's own normaliser:
        an assertion that cites an artefact the archive does not hold, a
        duplicate id or a verified verdict without a digest is refused here
        exactly as it would be on save.
        """
        trio = self.to_assertion(result, subject, field, value, verdict, assertion_id=assertion_id)
        candidate = dict(archive or {})
        candidate["artifacts"] = list(candidate.get("artifacts") or []) + [trio["artifact"]]
        candidate["assertions"] = list(candidate.get("assertions") or []) + [trio["assertion"]]
        normalized = schema_runtime.normalize_archive(candidate, airports=airports, now=now)
        return {"archive": normalized, "artifact": trio["artifact"], "evidence": trio["evidence"],
                "assertion": trio["assertion"]}

    # ---- internals --------------------------------------------------------
    def _uncovered(self, spec, provider, request):
        coverage = self._safe(provider.coverage, {}) or {}
        needs = spec["needs"]
        regions = set(coverage.get("regions") or ())
        missing = []
        if "*" not in needs.get("regions", ["*"]) and not set(needs["regions"]) <= regions:
            missing.append("regions")
        # A provider that covers part of the world must be able to say whether it
        # covers this request; without that answer the registry refuses.
        if "*" not in regions and not self._covers(provider, request):
            missing.append("requestCoverage")
        if int(coverage.get("historyDepthDays") or 0) < self._required_depth(needs, request):
            missing.append("historyDepthDays")
        if not set(needs.get("fields") or ()) <= set(coverage.get("fields") or ()):
            missing.append("fields")
        return missing

    def _covers(self, provider, request):
        checker = getattr(provider, "covers", None)
        if checker is None:
            return False
        try:
            return bool(checker(request))
        except Exception:
            return False

    def _required_depth(self, needs, request):
        depth = int(needs.get("historyDepthDays") or 0)
        dates = [request[name] for name in ("date", "dateFrom") if request.get(name)]
        if not dates:
            return depth
        try:
            earliest = min(dt.date.fromisoformat(value) for value in dates)
        except (TypeError, ValueError):
            return depth
        today = dt.datetime.fromtimestamp(self.now(), dt.timezone.utc).date()
        return max(0, (today - earliest).days)

    def _claim(self, provider, tool, provider_id, data):
        describe = getattr(provider, "claim", None)
        if describe is not None:
            try:
                text = str(describe(tool, data) or "").strip()
            except Exception:
                text = ""
            if text:
                return text
        return "%s answered by %s: %s" % (tool, provider_id, _canonical(data)[:300])

    @staticmethod
    def _safe(function, fallback):
        try:
            value = function()
        except Exception:
            return fallback
        return value if value is not None else fallback

    def _duration(self, started):
        return max(0, int((self.clock() - started) * 1000))

    def _record(self, tool, provider_id, request, trace, error, started):
        entry = {"tool": tool, "provider": provider_id, "requestHash": _digest(request),
                 "durationMs": self._duration(started), "cached": bool(trace.get("cached")) if trace else False,
                 "ok": error is None, "error": error.code if error else None}
        if trace:
            entry.update({"contentSha256": trace["contentSha256"], "cost": trace["cost"]})
        self._trace.append(entry)
        if len(self._trace) > self._trace_limit:
            del self._trace[:len(self._trace) - self._trace_limit]

    def trace(self):
        with self._lock:
            return list(self._trace)

    def _abstain(self, tool, code, details, message=None, retryable=None):
        rule = ERROR_TAXONOMY.get(code, {})
        error = ToolError(code, message or rule.get("summary", code), details, retryable)
        return {"status": code, "tool": tool, "provider": details.get("provider"), "data": None,
                "evidence": None, "artifact": None, "cached": False,
                "error": error.as_dict(), "abstain": True}


def backoff_seconds(attempts):
    """Bounded backoff after a retryable answer, from the research runtime."""
    return retry_delay(attempts)
