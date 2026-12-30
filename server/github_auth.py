"""GitHub sign-in for the Aerion identity layer.

Author: HugoXK. Python standard library only.

Aerion is an OAuth *web application* here: the node keeps a client secret,
exchanges the authorization code on the server and never hands a token to the
browser. Three things make the flow safe to run from a public origin:

* a single-use ``state`` bound to the browser by an HttpOnly cookie, so an
  authorization code minted for somebody else cannot be replayed here;
* PKCE (S256), so an intercepted code is useless without the verifier;
* a two-host allow-list, so the only egress this module can perform is
  ``github.com`` (code exchange) and ``api.github.com`` (profile read).

The access token lives in memory for one callback. It is never stored, logged,
audited or returned. The identity that is kept is the immutable numeric
account id; the login is display-only, because GitHub lets a user rename it.
"""
import base64
import hashlib
import http.client
import ipaddress
import json
import os
import re
import secrets
import socket
import threading
import time
import urllib.error
import urllib.request
from collections import OrderedDict
from urllib.parse import urlencode, urlsplit

from net_guard import is_public_ip, validate_allowed_url

PROVIDER = "github"
START_PATH = "/api/auth/github/start"
CALLBACK_PATH = "/api/auth/github/callback"
# The browser nonce cookie of a pending sign-in is named for the state it
# belongs to, so two tabs of one browser each keep their own nonce.
NONCE_COOKIE = "aerion_oauth_"
AUTHORIZE_URL = "https://github.com/login/oauth/authorize"
TOKEN_URL = "https://github.com/login/oauth/access_token"
USER_URL = "https://api.github.com/user"
ALLOWED_HOSTS = frozenset({"github.com", "api.github.com"})
SCOPE = "read:user"
STATE_TTL = 600.0
MAX_PENDING = 256
MAX_PENDING_PER_CLIENT = 8
TIMEOUT = 5.0
MAX_RESPONSE_BYTES = 65536
USER_AGENT = "Aerion (+https://github.com/HugoXK/aerion)"
API_VERSION = "2022-11-28"

CLIENT_ID = re.compile(r"^[A-Za-z0-9._-]{8,64}$")
CLIENT_SECRET = re.compile(r"^[!-~]{16,128}$")
LOGIN = re.compile(r"^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$")
CODE = re.compile(r"^[A-Za-z0-9._-]{8,128}$")
STATE = re.compile(r"^[A-Za-z0-9_-]{16,64}$")
NONCE = re.compile(r"^[A-Za-z0-9_-]{16,64}$")
CONTROL = re.compile(r"[\x00-\x1f\x7f]")


class GitHubError(Exception):
    """A typed failure. The message never contains a token, code or secret."""

    def __init__(self, code, message, status=502):
        super().__init__(message)
        self.code = code
        self.status = status


def challenge_for(verifier):
    """The PKCE S256 challenge: base64url(SHA-256(verifier)) without padding."""
    digest = hashlib.sha256(verifier.encode("ascii")).digest()
    return base64.urlsafe_b64encode(digest).rstrip(b"=").decode("ascii")


def nonce_cookie_name(state):
    """The name of the nonce cookie that belongs to one pending state.

    The name is a digest of the state, so a callback can clear the cookie of
    the attempt it answered without echoing the state a caller sent into a
    header.
    """
    return NONCE_COOKIE + hashlib.sha256(str(state).encode("utf-8")).hexdigest()[:32]


def normalize_public_origin(raw):
    """Return ``https://host[:port]`` or None when unset; raise on anything else.

    The origin is the address a browser uses to reach this node. It must be an
    https origin with no path, query, fragment or credentials, and it may not
    name loopback or a private address: a public origin that is not public is
    a configuration mistake, not a deployment.
    """
    text = str(raw or "").strip()
    if not text:
        return None
    if len(text) > 255 or CONTROL.search(text) or any(ch.isspace() for ch in text):
        raise ValueError("AERION_PUBLIC_ORIGIN must be a short https origin")
    parts = urlsplit(text)
    if parts.scheme != "https":
        raise ValueError("AERION_PUBLIC_ORIGIN must start with https://")
    if parts.username or parts.password:
        raise ValueError("AERION_PUBLIC_ORIGIN must not carry credentials")
    if parts.path not in ("", "/") or parts.query or parts.fragment:
        raise ValueError("AERION_PUBLIC_ORIGIN must be an origin without a path, query or fragment")
    try:
        port = parts.port
    except ValueError:
        raise ValueError("AERION_PUBLIC_ORIGIN has an invalid port") from None
    host = (parts.hostname or "").rstrip(".").lower()
    if not host:
        raise ValueError("AERION_PUBLIC_ORIGIN needs a host")
    if host == "localhost" or host.endswith(".localhost") or host.endswith(".local") \
            or host.endswith(".internal") or host.endswith(".home.arpa"):
        raise ValueError("AERION_PUBLIC_ORIGIN must be a public name, not a loopback or private name")
    try:
        address = ipaddress.ip_address(host)
    except ValueError:
        pass
    else:
        if not is_public_ip(str(address)):
            raise ValueError("AERION_PUBLIC_ORIGIN must be a public address")
    shown = "[%s]" % host if ":" in host else host
    return "https://" + shown if port in (None, 443) else "https://%s:%d" % (shown, port)


class StateStore:
    """Pending authorization requests: single-use, short-lived and bounded.

    The store is in memory, so a node that uses it must be one process; a node
    with a control database passes ``oauth_state.DurableStateStore`` instead,
    which keeps the same records there so a second process and a restart can
    complete what this one issued. The state is not a bearer credential on its
    own: the caller also has to present the nonce that was set as an HttpOnly
    cookie in the same browser.

    Two bounds keep one client from filling the store: a client may hold only
    ``owner_capacity`` requests at a time, and when the total reaches
    ``capacity`` the oldest request loses its place instead of the newest
    being refused.
    """

    def __init__(self, clock=None, ttl=STATE_TTL, capacity=MAX_PENDING, owner_capacity=MAX_PENDING_PER_CLIENT):
        self.clock = clock or time.monotonic
        self.ttl = float(ttl)
        self.capacity = int(capacity)
        self.owner_capacity = int(owner_capacity)
        self._lock = threading.Lock()
        self._records = OrderedDict()

    def _expire(self, now):
        for key in [key for key, record in self._records.items() if now - record["issued"] > self.ttl]:
            self._records.pop(key, None)

    def issue(self, owner=None, **fields):
        now = self.clock()
        record = dict(fields, owner=owner, nonce=secrets.token_urlsafe(24),
                      verifier=secrets.token_urlsafe(48), issued=now)
        record["challenge"] = challenge_for(record["verifier"])
        state = secrets.token_urlsafe(24)
        with self._lock:
            self._expire(now)
            if owner is not None:
                mine = sum(1 for item in self._records.values() if item.get("owner") == owner)
                if mine >= self.owner_capacity:
                    raise GitHubError("too_many_pending",
                                      "Too many sign-in attempts are pending; try again shortly", 429)
            while len(self._records) >= self.capacity:
                self._records.popitem(last=False)
            self._records[state] = record
        return state, record

    def consume(self, state, nonce):
        """Return the record once; None when unknown, expired or not this browser's."""
        with self._lock:
            record = self._records.pop(str(state or ""), None)
        if record is None or self.clock() - record["issued"] > self.ttl:
            return None
        if not isinstance(nonce, str) or not secrets.compare_digest(record["nonce"], nonce):
            return None
        return record

    def discard(self, state):
        """Drop a pending request the provider aborted, without checking the nonce."""
        with self._lock:
            return self._records.pop(str(state or ""), None) is not None

    def pending(self):
        with self._lock:
            return len(self._records)


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise GitHubError("redirect", "GitHub must not redirect")


class GitHubAuth:
    """The OAuth client: configuration, the authorize URL and the two calls."""

    def __init__(self, client_id="", client_secret="", public_origin=None, loopback_origin=None,
                 opener=None, resolver=None, clock=None, state_ttl=STATE_TTL, state_capacity=MAX_PENDING):
        self.client_id = str(client_id or "").strip()
        self.client_secret = str(client_secret or "")
        self.public_origin = normalize_public_origin(public_origin)
        self.loopback_origin = str(loopback_origin or "") or None
        self.resolver = resolver or socket.getaddrinfo
        self.opener = opener or urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirect())
        self.states = StateStore(clock=clock, ttl=state_ttl, capacity=state_capacity)
        self.reason = None
        if bool(self.client_id) != bool(self.client_secret):
            self.reason = "AERION_GITHUB_CLIENT_ID and AERION_GITHUB_CLIENT_SECRET must be set together"
        elif self.client_id and not CLIENT_ID.match(self.client_id):
            self.reason = "AERION_GITHUB_CLIENT_ID is not a valid client id"
        elif self.client_secret and not CLIENT_SECRET.match(self.client_secret):
            self.reason = "AERION_GITHUB_CLIENT_SECRET is not a valid client secret"
        elif self.client_id and self.redirect_uri is None:
            self.reason = "No callback origin is available for GitHub sign-in"

    @classmethod
    def from_env(cls, env=None, loopback_origin=None, **kwargs):
        source = os.environ if env is None else env
        return cls(source.get("AERION_GITHUB_CLIENT_ID", ""),
                   source.get("AERION_GITHUB_CLIENT_SECRET", ""),
                   public_origin=source.get("AERION_PUBLIC_ORIGIN", ""),
                   loopback_origin=loopback_origin, **kwargs)

    def use_state_store(self, store):
        """Keep the pending sign-in state somewhere other than this process.

        A node with a control database passes ``oauth_state.DurableStateStore``,
        so a second process and a restart can complete what this one issued.
        """
        self.states = store
        return self

    @property
    def redirect_uri(self):
        origin = self.public_origin or self.loopback_origin
        return None if origin is None else origin + CALLBACK_PATH

    @property
    def public_netloc(self):
        return None if self.public_origin is None else self.public_origin[len("https://"):]

    @property
    def configured(self):
        return self.reason is None and bool(self.client_id) and self.redirect_uri is not None

    def status(self):
        """What the browser may know. The client secret is never part of it."""
        return {"configured": self.configured, "clientId": self.client_id or None,
                "startPath": START_PATH, "callbackPath": CALLBACK_PATH,
                "scope": SCOPE, "reason": self.reason}

    def authorize_url(self, state, challenge):
        query = urlencode({
            "client_id": self.client_id,
            "redirect_uri": self.redirect_uri,
            "scope": SCOPE,
            "state": state,
            "code_challenge": challenge,
            "code_challenge_method": "S256",
        })
        return AUTHORIZE_URL + "?" + query

    def exchange(self, code, verifier):
        """Trade the authorization code for an access token. The caller discards it."""
        if not self.configured:
            raise GitHubError("unconfigured", "GitHub sign-in is not configured", 404)
        if not CODE.match(str(code or "")):
            raise GitHubError("invalid_request", "The authorization code is not valid", 400)
        body = urlencode({
            "client_id": self.client_id,
            "client_secret": self.client_secret,
            "code": code,
            "redirect_uri": self.redirect_uri,
            "code_verifier": str(verifier or ""),
        }).encode("ascii")
        payload = self._json(TOKEN_URL, data=body, headers={
            "Accept": "application/json",
            "Content-Type": "application/x-www-form-urlencoded",
        })
        if not isinstance(payload, dict):
            raise GitHubError("token_exchange", "GitHub did not return a token object")
        if payload.get("error"):
            raise GitHubError("token_exchange", "GitHub rejected the authorization code")
        token = payload.get("access_token")
        if not isinstance(token, str) or not token or len(token) > 255 \
                or CONTROL.search(token) or any(ch.isspace() for ch in token):
            raise GitHubError("token_exchange", "GitHub did not return a usable access token")
        kind = payload.get("token_type")
        if kind is not None and (not isinstance(kind, str) or kind.lower() != "bearer"):
            raise GitHubError("token_exchange", "GitHub returned an unsupported token type")
        return token

    def profile(self, token):
        """Read the account behind a fresh token: the immutable id and the login."""
        if not self.configured:
            raise GitHubError("unconfigured", "GitHub sign-in is not configured", 404)
        payload = self._json(USER_URL, headers={
            "Accept": "application/vnd.github+json",
            "Authorization": "Bearer " + str(token or ""),
            "X-GitHub-Api-Version": API_VERSION,
        })
        if not isinstance(payload, dict):
            raise GitHubError("profile", "GitHub did not return a profile object")
        ident = payload.get("id")
        login = payload.get("login")
        if isinstance(ident, bool) or not isinstance(ident, int) or not 0 < ident < 10 ** 20:
            raise GitHubError("profile", "GitHub returned an account without a numeric id")
        if not isinstance(login, str) or not LOGIN.match(login):
            raise GitHubError("profile", "GitHub returned an account without a valid login")
        return {"subject": str(ident), "login": login}

    def _json(self, url, data=None, headers=None):
        validate_allowed_url(url, ALLOWED_HOSTS, self.resolver)
        request = urllib.request.Request(
            url, data=data, method="POST" if data is not None else "GET",
            headers={"User-Agent": USER_AGENT, **(headers or {})})
        try:
            with self.opener.open(request, timeout=TIMEOUT) as response:
                if response.status != 200:
                    raise GitHubError("http", "GitHub returned HTTP %s" % response.status)
                raw = response.read(MAX_RESPONSE_BYTES + 1)
        except GitHubError:
            raise
        except urllib.error.HTTPError as error:
            raise GitHubError("http", "GitHub returned HTTP %s" % error.code) from None
        except (socket.timeout, TimeoutError):
            raise GitHubError("timeout", "GitHub timed out") from None
        except (http.client.RemoteDisconnected, ConnectionResetError):
            raise GitHubError("unreachable", "GitHub closed the connection") from None
        except urllib.error.URLError as error:
            reason = getattr(error, "reason", error)
            if isinstance(reason, (socket.timeout, TimeoutError)):
                raise GitHubError("timeout", "GitHub timed out") from None
            raise GitHubError("unreachable", "GitHub is unreachable") from None
        except OSError:
            raise GitHubError("unreachable", "GitHub is unreachable") from None
        if len(raw) > MAX_RESPONSE_BYTES:
            raise GitHubError("too_large", "The GitHub response exceeds the byte budget")
        try:
            return json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, ValueError):
            raise GitHubError("invalid_response", "The GitHub response is not valid JSON") from None
