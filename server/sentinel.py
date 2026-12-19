"""Sentinel watches, notification policy and self-hosted Web Push.

Author: HugoXK. Python 3 standard library only.

A watch is a durable specification of something to observe: an aircraft type
or a carrier in the pinned observation pack, or a real offer revalidated by the
offer gateway. The change detector is deterministic and every finding carries a
stable de-duplication key, so a repeated identical result never notifies twice.

Product defaults approved by the Owner (issue #78, 2026-12-19) are named
configuration in `DEFAULTS`; a workspace may edit the values and a watch may
override them. Web Push is the only notification channel: the node generates
its own VAPID key pair and encrypts each payload (RFC 8291, aes128gcm) with the
subscription's key, then posts it directly to the browser's push endpoint. No
third-party notification service and no mail provider are involved.
"""
import base64
import copy
import datetime as dt
import hashlib
import hmac
import ipaddress
import json
import math
import os
import re
import secrets
import socket
import sqlite3
import threading
import time
import urllib.error
import urllib.request
import uuid
from urllib.parse import urlsplit

import net_guard
from offer_gateway import OfferGateway
from research_runtime import retry_delay


DEFAULTS = {
    "quietHours": {"enabled": True, "start": "22:00", "end": "08:00"},
    "digest": {"enabled": False, "time": "09:00"},
    "minimumIntervalSeconds": 3600,
    "defaultIntervalSeconds": 21600,
    "budget": {"notifications": 3, "windowSeconds": 86400,
               "digestCounts": 1, "reset": "local_midnight"},
    "cooldownSeconds": 21600,
    "ttlSeconds": 86400,
    "pushCleanup": {"onInvalidEndpoint": "immediate", "noSuccessfulDeliveryDays": 90},
}

WATCH_TYPES = ("aircraft_type", "new_carrier", "offer")
MODES = ("immediate", "digest", "ignore")
MAX_PUSH_PLAINTEXT = 3993
PUSH_RECORD_SIZE = 4096
PUSH_TTL_SECONDS = 300
PUSH_SUBJECT_DEFAULT = "https://localhost"
MAX_RUNS_PER_TICK = 8
LEASE_SECONDS = 120
MAX_PUSH_SEND_ATTEMPTS_PER_TICK = 200
PUSH_SEND_BUDGET_SECONDS = 25.0
MAX_WATCHES = 100
MAX_SUBSCRIPTIONS = 50
MAX_NOTIFICATIONS_PER_WATCH = 200

_AIRPORT = re.compile(r"^[A-Z0-9]{3}$")
_CARRIER = re.compile(r"^[A-Z0-9]{2,3}$")
_TARGET = re.compile(r"^[A-Z0-9]{2,8}$")
_MONTH = re.compile(r"^\d{4}-(0[1-9]|1[0-2])$")
_CABIN = re.compile(r"^[A-Z0-9]$")
_HHMM = re.compile(r"^([01]\d|2[0-3]):[0-5]\d$")

SENTINEL_SCHEMA = """
CREATE TABLE IF NOT EXISTS sentinel_settings(
  id INTEGER PRIMARY KEY CHECK(id=1), body TEXT NOT NULL, updated REAL NOT NULL);
CREATE TABLE IF NOT EXISTS watch_specs(
  id TEXT PRIMARY KEY, type TEXT NOT NULL, name TEXT NOT NULL DEFAULT '',
  filter TEXT NOT NULL, mode TEXT NOT NULL DEFAULT 'immediate',
  frequency_seconds INTEGER NOT NULL, policy TEXT NOT NULL DEFAULT '{}',
  scope TEXT NOT NULL DEFAULT '["local","local"]', enabled INTEGER NOT NULL DEFAULT 1,
  created_at REAL NOT NULL, updated_at REAL NOT NULL, next_run_at REAL, lease REAL,
  fence INTEGER NOT NULL DEFAULT 0, failure_count INTEGER NOT NULL DEFAULT 0,
  last_error TEXT, last_run_at REAL, last_status TEXT, state TEXT NOT NULL DEFAULT '{}');
CREATE INDEX IF NOT EXISTS watch_specs_due ON watch_specs(enabled, next_run_at);
CREATE TABLE IF NOT EXISTS watch_runs(
  id TEXT PRIMARY KEY, watch_id TEXT NOT NULL, started REAL NOT NULL, finished REAL,
  status TEXT NOT NULL, outcome TEXT, summary TEXT NOT NULL DEFAULT '{}', error TEXT);
CREATE INDEX IF NOT EXISTS watch_runs_watch ON watch_runs(watch_id, started);
CREATE TABLE IF NOT EXISTS watch_events(
  id INTEGER PRIMARY KEY AUTOINCREMENT, watch_id TEXT NOT NULL, run_id TEXT,
  at REAL NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL DEFAULT '{}');
CREATE INDEX IF NOT EXISTS watch_events_watch ON watch_events(watch_id, id);
CREATE TABLE IF NOT EXISTS sentinel_notifications(
  id TEXT PRIMARY KEY, watch_id TEXT NOT NULL, kind TEXT NOT NULL,
  dedup_key TEXT NOT NULL UNIQUE, title TEXT NOT NULL, body TEXT NOT NULL,
  data TEXT NOT NULL DEFAULT '{}', state TEXT NOT NULL, created REAL NOT NULL,
  deliver_at REAL NOT NULL, expires_at REAL NOT NULL, delivered_at REAL,
  attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT, batch_id TEXT);
CREATE INDEX IF NOT EXISTS sentinel_notifications_due
  ON sentinel_notifications(state, deliver_at);
CREATE INDEX IF NOT EXISTS sentinel_notifications_watch
  ON sentinel_notifications(watch_id, created);
CREATE TABLE IF NOT EXISTS sentinel_push_subscriptions(
  id TEXT PRIMARY KEY, endpoint TEXT NOT NULL UNIQUE, p256dh TEXT NOT NULL,
  auth TEXT NOT NULL, user_agent TEXT NOT NULL DEFAULT '', created REAL NOT NULL,
  last_success_at REAL, last_failure_at REAL, failure_count INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS sentinel_vapid(
  id INTEGER PRIMARY KEY CHECK(id=1), public_key TEXT NOT NULL, private_key TEXT NOT NULL,
  subject TEXT NOT NULL, created REAL NOT NULL);
"""


class SentinelError(ValueError):
    def __init__(self, message, status=400, code="sentinel_error"):
        super().__init__(message)
        self.status = status
        self.code = code


def validate_vapid_subject(raw):
    """The VAPID `sub` claim: one https or mailto link, at most 200 characters."""
    text = str(raw or "").strip()
    if not text:
        return PUSH_SUBJECT_DEFAULT
    usable = (len(text) <= 200 and not any(ord(ch) < 33 or ord(ch) == 127 for ch in text))
    parts = urlsplit(text)
    if parts.fragment or parts.username or parts.password:
        usable = False
    elif parts.scheme == "https":
        usable = usable and bool(parts.netloc)
    elif parts.scheme == "mailto":
        usable = usable and not parts.netloc and "@" in parts.path
    else:
        usable = False
    if not usable:
        raise SentinelError("AERION_VAPID_SUBJECT must be one https or mailto link of at most "
                            "200 characters, without credentials or a fragment")
    return text


def ensure_schema(db):
    """Additive migration: create the watch and push tables when absent."""
    db.executescript(SENTINEL_SCHEMA)


def _iso(epoch):
    if epoch is None:
        return None
    return dt.datetime.fromtimestamp(float(epoch), dt.timezone.utc).isoformat().replace("+00:00", "Z")


def _int(value, name, low, high):
    if isinstance(value, bool) or not isinstance(value, int):
        raise SentinelError("%s must be a whole number" % name)
    if value < low or value > high:
        raise SentinelError("%s must be between %d and %d" % (name, low, high))
    return value


def _bool(value, name):
    if not isinstance(value, bool):
        raise SentinelError("%s must be true or false" % name)
    return value


def _hhmm(value, name):
    if not isinstance(value, str) or not _HHMM.match(value):
        raise SentinelError("%s must be HH:MM (24-hour clock)" % name)
    return value


# ---------------------------------------------------------------------------
# P-256, ECDSA (ES256) and RFC 8291 / RFC 8188 Web Push encryption
# ---------------------------------------------------------------------------

_P = 0xffffffff00000001000000000000000000000000ffffffffffffffffffffffff
_A = _P - 3
_B = 0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604b
_G = (0x6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296,
      0x4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5)
_N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551


def b64u_encode(data):
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def b64u_decode(text):
    if not isinstance(text, str):
        raise ValueError("base64url text is required")
    raw = text.strip()
    if not raw or len(raw) > 4096:
        raise ValueError("base64url text is empty or too long")
    return base64.urlsafe_b64decode(raw + "=" * (-len(raw) % 4))


def _point_add(first, second):
    if first is None:
        return second
    if second is None:
        return first
    x1, y1 = first
    x2, y2 = second
    if x1 == x2:
        if (y1 + y2) % _P == 0:
            return None
        lam = (3 * x1 * x1 + _A) * pow(2 * y1, -1, _P) % _P
    else:
        lam = (y2 - y1) * pow((x2 - x1) % _P, -1, _P) % _P
    x3 = (lam * lam - x1 - x2) % _P
    y3 = (lam * (x1 - x3) - y1) % _P
    return (x3, y3)


def _scalar_mult(scalar, point):
    result = None
    addend = point
    scalar = int(scalar) % _N
    while scalar:
        if scalar & 1:
            result = _point_add(result, addend)
        addend = _point_add(addend, addend)
        scalar >>= 1
    return result


def _signing_scalar(value):
    if isinstance(value, str):
        value = b64u_decode(value)
    if isinstance(value, (bytes, bytearray)):
        raw = bytes(value)
        if len(raw) != 32:
            raise ValueError("VAPID private key must be 32 bytes")
        return int.from_bytes(raw, "big")
    if isinstance(value, int):
        return value
    raise ValueError("VAPID private key must be bytes, base64url text or an integer")


def _public_key_bytes(value):
    if isinstance(value, str):
        return b64u_decode(value)
    if isinstance(value, (bytes, bytearray)):
        return bytes(value)
    raise ValueError("VAPID public key must be bytes or base64url text")


def point_bytes(point):
    if point is None:
        raise ValueError("the point at infinity has no encoding")
    return b"\x04" + point[0].to_bytes(32, "big") + point[1].to_bytes(32, "big")


def point_from_bytes(data):
    if not isinstance(data, (bytes, bytearray)) or len(data) != 65 or data[0] != 4:
        raise ValueError("public key must be an uncompressed P-256 point")
    x = int.from_bytes(data[1:33], "big")
    y = int.from_bytes(data[33:], "big")
    if not (0 <= x < _P and 0 <= y < _P):
        raise ValueError("public key coordinates are out of range")
    if (y * y - (x * x * x + _A * x + _B)) % _P != 0:
        raise ValueError("public key is not on P-256")
    return (x, y)


def generate_key_pair():
    """Return (private scalar, 65-byte uncompressed public key)."""
    private = secrets.randbelow(_N - 1) + 1
    return private, point_bytes(_scalar_mult(private, _G))


def ecdsa_sign(private, digest, nonce=None):
    """ES256 signature as raw r||s (64 bytes)."""
    z = int.from_bytes(digest, "big")
    while True:
        k = nonce if nonce is not None else secrets.randbelow(_N - 1) + 1
        point = _scalar_mult(k, _G)
        r = point[0] % _N
        if r == 0:
            if nonce is not None:
                raise ValueError("nonce produced r = 0")
            continue
        s = (pow(k, -1, _N) * (z + r * int(private))) % _N
        if s == 0:
            if nonce is not None:
                raise ValueError("nonce produced s = 0")
            continue
        return r, s


def ecdsa_verify(public, digest, r, s):
    if not (1 <= r < _N and 1 <= s < _N):
        return False
    z = int.from_bytes(digest, "big")
    w = pow(s, -1, _N)
    point = _point_add(_scalar_mult((z * w) % _N, _G),
                       _scalar_mult((r * w) % _N, point_from_bytes(public)))
    return point is not None and point[0] % _N == r


def vapid_authorization(private, public, endpoint, subject, now, ttl=12 * 3600):
    """RFC 8292 `Authorization: vapid t=..., k=...` header for one push."""
    parts = urlsplit(str(endpoint or ""))
    audience = (parts.scheme or "https") + "://" + (parts.netloc or "")
    header = {"typ": "JWT", "alg": "ES256"}
    claims = {"aud": audience, "exp": int(now) + int(ttl), "sub": subject}
    signing = (b64u_encode(json.dumps(header, separators=(",", ":")).encode("utf-8")) + "." +
               b64u_encode(json.dumps(claims, separators=(",", ":")).encode("utf-8")))
    digest = hashlib.sha256(signing.encode("ascii")).digest()
    r, s = ecdsa_sign(private, digest)
    signature = r.to_bytes(32, "big") + s.to_bytes(32, "big")
    token = signing + "." + b64u_encode(signature)
    return "vapid t=%s, k=%s" % (token, b64u_encode(public))


def _gmul(a, b):
    product = 0
    for _ in range(8):
        if b & 1:
            product ^= a
        high = a & 0x80
        a = (a << 1) & 0xff
        if high:
            a ^= 0x1b
        b >>= 1
    return product


def _ginv(a):
    if a == 0:
        return 0
    result, base, exponent = 1, a, 254
    while exponent:
        if exponent & 1:
            result = _gmul(result, base)
        base = _gmul(base, base)
        exponent >>= 1
    return result


def _make_sbox():
    sbox = [0] * 256
    for a in range(256):
        x = _ginv(a)
        value = (x ^ ((x << 1) | (x >> 7)) ^ ((x << 2) | (x >> 6)) ^
                 ((x << 3) | (x >> 5)) ^ ((x << 4) | (x >> 4)) ^ 0x63)
        sbox[a] = value & 0xff
    return sbox


_SBOX = _make_sbox()
_RCON = (0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40, 0x80, 0x1b, 0x36)


def _aes_expand_key(key):
    if len(key) != 16:
        raise ValueError("AES-128 needs a 16-byte key")
    words = [list(key[index:index + 4]) for index in range(0, 16, 4)]
    for index in range(4, 44):
        temp = list(words[index - 1])
        if index % 4 == 0:
            temp = temp[1:] + temp[:1]
            temp = [_SBOX[value] for value in temp]
            temp[0] ^= _RCON[index // 4 - 1]
        words.append([words[index - 4][column] ^ temp[column] for column in range(4)])
    return [bytes(value for word in words[4 * r:4 * r + 4] for value in word) for r in range(11)]


def _aes_block(round_keys, block):
    columns = [list(block[index:index + 4]) for index in range(0, 16, 4)]

    def add_key(round_key):
        for column in range(4):
            for row in range(4):
                columns[column][row] ^= round_key[4 * column + row]

    add_key(round_keys[0])
    for round_number in range(1, 11):
        for column in range(4):
            for row in range(4):
                columns[column][row] = _SBOX[columns[column][row]]
        shifted = [[columns[(column + row) % 4][row] for row in range(4)] for column in range(4)]
        columns = shifted
        if round_number != 10:
            for column in range(4):
                a0, a1, a2, a3 = columns[column]
                total = a0 ^ a1 ^ a2 ^ a3
                columns[column] = [
                    a0 ^ total ^ _gmul(a0 ^ a1, 2),
                    a1 ^ total ^ _gmul(a1 ^ a2, 2),
                    a2 ^ total ^ _gmul(a2 ^ a3, 2),
                    a3 ^ total ^ _gmul(a3 ^ a0, 2),
                ]
        add_key(round_keys[round_number])
    return bytes(value for column in columns for value in column)


def _gf128_mul(x, y):
    z = 0
    v = y
    for bit in range(128):
        if (x >> (127 - bit)) & 1:
            z ^= v
        if v & 1:
            v = (v >> 1) ^ (0xe1 << 120)
        else:
            v >>= 1
    return z


def _ghash(h, aad, ciphertext):
    y = 0

    def feed(data):
        nonlocal y
        for offset in range(0, len(data), 16):
            block = data[offset:offset + 16].ljust(16, b"\x00")
            y = _gf128_mul(y ^ int.from_bytes(block, "big"), h)

    feed(aad)
    feed(ciphertext)
    lengths = ((len(aad) * 8).to_bytes(8, "big") + (len(ciphertext) * 8).to_bytes(8, "big"))
    y = _gf128_mul(y ^ int.from_bytes(lengths, "big"), h)
    return y.to_bytes(16, "big")


def aes_gcm_encrypt(key, nonce, plaintext, aad=b""):
    if len(nonce) != 12:
        raise ValueError("AES-GCM here uses a 12-byte nonce")
    round_keys = _aes_expand_key(key)
    h = int.from_bytes(_aes_block(round_keys, b"\x00" * 16), "big")
    j0 = nonce + b"\x00\x00\x00\x01"
    counter = 2
    ciphertext = bytearray()
    for offset in range(0, len(plaintext), 16):
        block = plaintext[offset:offset + 16]
        stream = _aes_block(round_keys, nonce + counter.to_bytes(4, "big"))
        counter = (counter + 1) & 0xffffffff
        ciphertext.extend(bytes(a ^ b for a, b in zip(block, stream)))
    tag_mask = _ghash(h, aad, bytes(ciphertext))
    pad = _aes_block(round_keys, j0)
    tag = bytes(a ^ b for a, b in zip(pad, tag_mask))
    return bytes(ciphertext) + tag


def _hkdf_extract(salt, ikm):
    return hmac.new(salt, ikm, hashlib.sha256).digest()


def _hkdf_expand(prk, info, length=32):
    output, block, counter = b"", b"", 1
    while len(output) < length:
        block = hmac.new(prk, block + info + bytes([counter]), hashlib.sha256).digest()
        output += block
        counter += 1
    return output[:length]


def encrypt_web_push(ua_public, auth, plaintext, as_private=None, as_public=None, salt=None):
    """RFC 8291 / RFC 8188 encryption for one aes128gcm push record.

    The sender key pair and salt are injectable so the RFC 8291 test vector is
    checked byte for byte; production callers leave them unset.
    """
    if isinstance(plaintext, str):
        plaintext = plaintext.encode("utf-8")
    if len(plaintext) > MAX_PUSH_PLAINTEXT:
        raise ValueError("push payload is larger than %d bytes" % MAX_PUSH_PLAINTEXT)
    if not isinstance(ua_public, (bytes, bytearray)) or len(ua_public) != 65:
        raise ValueError("subscription key must be a 65-byte P-256 point")
    ua_public = bytes(ua_public)
    ua_point = point_from_bytes(ua_public)
    if not isinstance(auth, (bytes, bytearray)) or len(auth) != 16:
        raise ValueError("subscription auth secret must be 16 bytes")
    if as_private is None or as_public is None:
        as_private, as_public = generate_key_pair()
    else:
        as_public = bytes(as_public)
        if len(as_public) != 65 or _scalar_mult(as_private, _G) != point_from_bytes(as_public):
            raise ValueError("sender key pair does not match")
    shared = _scalar_mult(as_private, ua_point)
    if shared is None:
        raise ValueError("the ECDH result is the point at infinity")
    ecdh_secret = shared[0].to_bytes(32, "big")
    prk_key = _hkdf_extract(bytes(auth), ecdh_secret)
    ikm = _hkdf_expand(prk_key, b"WebPush: info\x00" + ua_public + as_public, 32)
    if salt is None:
        salt = secrets.token_bytes(16)
    if len(salt) != 16:
        raise ValueError("salt must be 16 bytes")
    prk = _hkdf_extract(salt, ikm)
    cek = _hkdf_expand(prk, b"Content-Encoding: aes128gcm\x00", 16)
    nonce = _hkdf_expand(prk, b"Content-Encoding: nonce\x00", 12)
    header = (salt + PUSH_RECORD_SIZE.to_bytes(4, "big") +
              bytes([len(as_public)]) + as_public)
    return header + aes_gcm_encrypt(cek, nonce, plaintext + b"\x02")


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise net_guard.UnsafeURLError("redirects are disabled for push egress")


class PushError(Exception):
    def __init__(self, message, kind="failed", status=None):
        super().__init__(message)
        self.kind = kind
        self.status = status


class WebPushSender:
    """Direct HTTPS POST to a browser push endpoint with VAPID and encryption."""

    def __init__(self, clock=time.time, timeout=10.0, max_bytes=65536,
                 resolver=None, opener=None):
        self.clock = clock
        self.timeout = float(timeout)
        self.max_bytes = int(max_bytes)
        self.resolver = resolver
        self._opener = opener if opener is not None else urllib.request.build_opener(
            urllib.request.ProxyHandler({}), _NoRedirect())

    def send(self, subscription, payload, vapid_private, vapid_public, subject, now=None):
        subscription = dict(subscription)
        endpoint = str(subscription.get("endpoint") or "")
        resolver = self.resolver or socket.getaddrinfo
        try:
            target = net_guard.validate_https_url(endpoint, resolver)
        except net_guard.UnsafeURLError as error:
            raise PushError(str(error), kind="invalid_endpoint") from None
        try:
            ua_public = b64u_decode(subscription.get("p256dh") or "")
            auth = b64u_decode(subscription.get("auth") or "")
            private_scalar = _signing_scalar(vapid_private)
            public_bytes = _public_key_bytes(vapid_public)
            point_from_bytes(public_bytes)
            body = encrypt_web_push(ua_public, auth, payload)
        except (TypeError, ValueError) as error:
            raise PushError(str(error), kind="invalid_endpoint") from None
        stamp = float(self.clock() if now is None else now)
        headers = {
            "Authorization": vapid_authorization(private_scalar, public_bytes, target, subject, stamp),
            "TTL": str(PUSH_TTL_SECONDS),
            "Content-Encoding": "aes128gcm",
            "Content-Type": "application/octet-stream",
            "Urgency": "normal",
        }
        request = urllib.request.Request(target, data=body, headers=headers, method="POST")
        try:
            with self._opener.open(request, timeout=self.timeout) as response:
                status = int(getattr(response, "status", None) or response.getcode() or 0)
                response.read(self.max_bytes)
        except urllib.error.HTTPError as error:
            status = int(error.code)
            if status in (404, 410):
                raise PushError("the push service rejected the subscription", kind="invalid_endpoint",
                                status=status) from None
            raise PushError("the push service answered %d" % status, kind="failed", status=status) from None
        except net_guard.UnsafeURLError as error:
            raise PushError(str(error), kind="invalid_endpoint") from None
        except (urllib.error.URLError, OSError, TimeoutError) as error:
            reason = getattr(error, "reason", error)
            raise PushError("the push service did not answer: %s" % str(reason)[:160], kind="failed") from None
        if not (200 <= status < 300):
            raise PushError("the push service answered %d" % status, kind="failed", status=status)
        return {"ok": True, "status": status}


# ---------------------------------------------------------------------------
# Endpoint and subscription shape checks
# ---------------------------------------------------------------------------

def validate_push_endpoint(endpoint):
    text = str(endpoint or "").strip()
    if not text or len(text) > 2048:
        raise SentinelError("push endpoint is empty or too long")
    try:
        parts = urlsplit(text)
        host = net_guard._url_host(text)
    except (ValueError, net_guard.UnsafeURLError) as error:
        raise SentinelError("push endpoint is not a safe HTTPS URL: %s" % error) from None
    if parts.username or parts.password:
        raise SentinelError("push endpoint must not carry credentials")
    try:
        address = ipaddress.ip_address(host)
    except ValueError:
        pass
    else:
        if not net_guard.is_public_ip(str(address)):
            raise SentinelError("push endpoint must not be a private address")
    return text


def validate_subscription(raw):
    if not isinstance(raw, dict):
        raise SentinelError("a push subscription must be an object")
    nested = raw.get("subscription")
    if nested is not None:
        raw = nested
    if not isinstance(raw, dict):
        raise SentinelError("a push subscription must be an object")
    endpoint = validate_push_endpoint(raw.get("endpoint"))
    keys = raw.get("keys")
    if not isinstance(keys, dict):
        raise SentinelError("a push subscription needs its keys")
    try:
        p256dh = b64u_decode(keys.get("p256dh") or "")
        point_from_bytes(p256dh)
        auth = b64u_decode(keys.get("auth") or "")
    except ValueError as error:
        raise SentinelError("push subscription key is invalid: %s" % error) from None
    if len(auth) != 16:
        raise SentinelError("push subscription auth secret must be 16 bytes")
    return {"endpoint": endpoint, "p256dh": b64u_encode(p256dh), "auth": b64u_encode(auth)}


# ---------------------------------------------------------------------------
# Time and policy helpers
# ---------------------------------------------------------------------------

def _local(epoch, timezone):
    return dt.datetime.fromtimestamp(float(epoch), timezone)


def _parse_hhmm(text):
    if not isinstance(text, str) or not _HHMM.match(text):
        raise SentinelError("time must be HH:MM")
    hour, minute = text.split(":")
    return int(hour), int(minute)


def in_quiet_hours(epoch, quiet, timezone):
    if not quiet or not quiet.get("enabled", False):
        return False
    start_h, start_m = _parse_hhmm(quiet.get("start", "22:00"))
    end_h, end_m = _parse_hhmm(quiet.get("end", "08:00"))
    start = start_h * 60 + start_m
    end = end_h * 60 + end_m
    if start == end:
        return False
    local = _local(epoch, timezone)
    minutes = local.hour * 60 + local.minute
    if start < end:
        return start <= minutes < end
    return minutes >= start or minutes < end


def next_quiet_end(epoch, quiet, timezone):
    end_h, end_m = _parse_hhmm(quiet.get("end", "08:00"))
    local = _local(epoch, timezone)
    candidate = dt.datetime(local.year, local.month, local.day, end_h, end_m, tzinfo=timezone)
    if candidate.timestamp() <= float(epoch) + 1e-6:
        candidate += dt.timedelta(days=1)
    for _ in range(4):
        if not in_quiet_hours(candidate.timestamp(), quiet, timezone):
            break
        candidate += dt.timedelta(days=1)
    return candidate.timestamp()


def next_digest_time(epoch, time_text, timezone):
    hour, minute = _parse_hhmm(time_text)
    local = _local(epoch, timezone)
    candidate = dt.datetime(local.year, local.month, local.day, hour, minute, tzinfo=timezone)
    if candidate.timestamp() < float(epoch) - 1e-6:
        candidate += dt.timedelta(days=1)
    return candidate.timestamp()


def local_midnight(epoch, timezone):
    local = _local(epoch, timezone)
    return dt.datetime(local.year, local.month, local.day, tzinfo=timezone).timestamp()


def next_local_midnight(epoch, timezone):
    local = _local(epoch, timezone)
    tomorrow = local.date() + dt.timedelta(days=1)
    return dt.datetime(tomorrow.year, tomorrow.month, tomorrow.day, tzinfo=timezone).timestamp()


def next_delivery_time(base, mode, policy, timezone):
    if mode == "digest":
        digest = policy.get("digest") or {}
        candidate = next_digest_time(base, digest.get("time", "09:00"), timezone)
    else:
        candidate = float(base)
    quiet = policy.get("quietHours") or {}
    if quiet.get("enabled", False) and in_quiet_hours(candidate, quiet, timezone):
        candidate = next_quiet_end(candidate, quiet, timezone)
    return candidate


def _validate_quiet_hours(value, base):
    if not isinstance(value, dict):
        raise SentinelError("quietHours must be an object")
    unknown = sorted(set(value) - {"enabled", "start", "end"})
    if unknown:
        raise SentinelError("quietHours carries unknown fields: %s" % ", ".join(unknown))
    merged = dict(base)
    if "enabled" in value:
        merged["enabled"] = _bool(value["enabled"], "quietHours.enabled")
    if "start" in value:
        merged["start"] = _hhmm(value["start"], "quietHours.start")
    if "end" in value:
        merged["end"] = _hhmm(value["end"], "quietHours.end")
    if merged.get("start") == merged.get("end"):
        raise SentinelError("quietHours.start and quietHours.end must differ")
    return {"enabled": bool(merged.get("enabled", False)),
            "start": merged.get("start", "22:00"), "end": merged.get("end", "08:00")}


def _validate_digest(value, base):
    if not isinstance(value, dict):
        raise SentinelError("digest must be an object")
    unknown = sorted(set(value) - {"enabled", "time"})
    if unknown:
        raise SentinelError("digest carries unknown fields: %s" % ", ".join(unknown))
    merged = dict(base)
    if "enabled" in value:
        merged["enabled"] = _bool(value["enabled"], "digest.enabled")
    if "time" in value:
        merged["time"] = _hhmm(value["time"], "digest.time")
    return {"enabled": bool(merged.get("enabled", False)), "time": merged.get("time", "09:00")}


def _validate_budget(value, base):
    if not isinstance(value, dict):
        raise SentinelError("budget must be an object")
    unknown = sorted(set(value) - {"notifications", "windowSeconds", "digestCounts", "reset"})
    if unknown:
        raise SentinelError("budget carries unknown fields: %s" % ", ".join(unknown))
    merged = dict(base)
    if "notifications" in value:
        merged["notifications"] = _int(value["notifications"], "budget.notifications", 1, 50)
    if "windowSeconds" in value:
        merged["windowSeconds"] = _int(value["windowSeconds"], "budget.windowSeconds", 3600, 604800)
    if "digestCounts" in value:
        if value["digestCounts"] != 1:
            raise SentinelError("budget.digestCounts is fixed at 1")
        merged["digestCounts"] = 1
    if "reset" in value:
        if value["reset"] != "local_midnight":
            raise SentinelError("budget.reset is fixed at local_midnight")
        merged["reset"] = "local_midnight"
    return {"notifications": int(merged.get("notifications", 3)),
            "windowSeconds": int(merged.get("windowSeconds", 86400)),
            "digestCounts": 1, "reset": "local_midnight"}


# ---------------------------------------------------------------------------
# Sentinel service
# ---------------------------------------------------------------------------

class SentinelService:
    def __init__(self, db, lock=None, clock=time.time, timezone=None,
                 observation_provider=None, registry_provider=None,
                 vapid_subject=None, sender=None, resolver=None, opener=None, log=None):
        self.db = db
        self.lock = lock or threading.RLock()
        self.clock = clock
        self.timezone = timezone or dt.datetime.now().astimezone().tzinfo
        self.observation_provider = observation_provider
        self.registry_provider = registry_provider
        self.vapid_subject = validate_vapid_subject(
            vapid_subject if vapid_subject is not None else os.environ.get("AERION_VAPID_SUBJECT", ""))
        self.sender = sender or WebPushSender(clock=clock, resolver=resolver, opener=opener)
        self.log = log or (lambda event, **fields: None)
        self.max_runs_per_tick = MAX_RUNS_PER_TICK
        self.max_push_send_attempts_per_tick = MAX_PUSH_SEND_ATTEMPTS_PER_TICK
        self.push_send_budget_seconds = PUSH_SEND_BUDGET_SECONDS
        self._tick_lock = threading.Lock()
        ensure_schema(self.db)

    # -- settings -----------------------------------------------------------
    def settings(self):
        row = self.db.execute("SELECT body FROM sentinel_settings WHERE id=1").fetchone()
        if row is None:
            body = copy.deepcopy(DEFAULTS)
            with self.lock:
                self.db.execute("INSERT OR IGNORE INTO sentinel_settings(id, body, updated) VALUES(1, ?, ?)",
                                (json.dumps(body), time.time()))
            return body
        try:
            stored = json.loads(row["body"])
        except (TypeError, ValueError):
            stored = {}
        merged = copy.deepcopy(DEFAULTS)
        for key, value in stored.items():
            if key in ("quietHours", "digest", "budget") and isinstance(value, dict):
                merged[key].update(value)
            elif key in merged:
                merged[key] = value
        return merged

    def update_settings(self, body):
        if not isinstance(body, dict) or not body:
            raise SentinelError("provide at least one setting")
        allowed = {"quietHours", "digest", "minimumIntervalSeconds",
                   "defaultIntervalSeconds", "budget", "cooldownSeconds", "ttlSeconds"}
        unknown = sorted(set(body) - allowed)
        if unknown:
            raise SentinelError("unknown settings: %s" % ", ".join(unknown))
        current = self.settings()
        merged = copy.deepcopy(current)
        if "quietHours" in body:
            merged["quietHours"] = _validate_quiet_hours(body["quietHours"], current["quietHours"])
        if "digest" in body:
            merged["digest"] = _validate_digest(body["digest"], current["digest"])
        if "budget" in body:
            merged["budget"] = _validate_budget(body["budget"], current["budget"])
        if "minimumIntervalSeconds" in body:
            merged["minimumIntervalSeconds"] = _int(body["minimumIntervalSeconds"],
                                                     "minimumIntervalSeconds", 3600, 86400)
        if "defaultIntervalSeconds" in body:
            merged["defaultIntervalSeconds"] = _int(body["defaultIntervalSeconds"],
                                                    "defaultIntervalSeconds", 3600, 604800)
        if "cooldownSeconds" in body:
            merged["cooldownSeconds"] = _int(body["cooldownSeconds"], "cooldownSeconds", 0, 604800)
        if "ttlSeconds" in body:
            merged["ttlSeconds"] = _int(body["ttlSeconds"], "ttlSeconds", 60, 2592000)
        if merged["defaultIntervalSeconds"] < merged["minimumIntervalSeconds"]:
            raise SentinelError("defaultIntervalSeconds cannot be below minimumIntervalSeconds")
        with self.lock:
            self.db.execute("INSERT INTO sentinel_settings(id, body, updated) VALUES(1, ?, ?) "
                            "ON CONFLICT(id) DO UPDATE SET body=excluded.body, updated=excluded.updated",
                            (json.dumps(merged), float(self.clock())))
        return merged

    # -- watch validation ---------------------------------------------------
    def _validate_filter(self, watch_type, raw):
        if not isinstance(raw, dict):
            raise SentinelError("filter must be an object")
        if watch_type in ("aircraft_type", "new_carrier"):
            allowed = {"origin", "destination", "airport", "month", "target"}
            unknown = sorted(set(raw) - allowed)
            if unknown:
                raise SentinelError("filter carries unknown fields: %s" % ", ".join(unknown))
            out = {}
            if watch_type == "aircraft_type":
                target = raw.get("target")
                if not isinstance(target, str) or not _TARGET.match(target.strip().upper()):
                    raise SentinelError("an aircraft_type watch needs a target variant or type code")
                out["target"] = target.strip().upper()
            elif raw.get("target") is not None:
                raise SentinelError("a new_carrier watch takes no target")
            airport = raw.get("airport")
            origin, destination = raw.get("origin"), raw.get("destination")
            if airport is not None:
                if origin is not None or destination is not None:
                    raise SentinelError("a watch takes either airport or origin/destination, not both")
                code = str(airport).strip().upper()
                if not _AIRPORT.match(code):
                    raise SentinelError("airport must be a 3-character code")
                out["airport"] = code
            else:
                if origin is None and destination is None:
                    raise SentinelError("a watch needs airport or origin/destination")
                for name, value in (("origin", origin), ("destination", destination)):
                    if value is None:
                        continue
                    code = str(value).strip().upper()
                    if not _AIRPORT.match(code):
                        raise SentinelError("%s must be a 3-character airport code" % name)
                    out[name] = code
            if raw.get("month") is not None:
                month = str(raw["month"]).strip()
                if not _MONTH.match(month):
                    raise SentinelError("month must be YYYY-MM")
                out["month"] = month
            return out
        if watch_type == "offer":
            allowed = {"origin", "destination", "dateFrom", "dateTo", "cabin"}
            unknown = sorted(set(raw) - allowed)
            if unknown:
                raise SentinelError("filter carries unknown fields: %s" % ", ".join(unknown))
            out = {}
            for name in ("origin", "destination"):
                value = raw.get(name)
                code = str(value or "").strip().upper()
                if not _AIRPORT.match(code):
                    raise SentinelError("an offer watch needs origin and destination airport codes")
                out[name] = code
            for name in ("dateFrom", "dateTo"):
                value = raw.get(name)
                try:
                    parsed = dt.date.fromisoformat(str(value))
                except (TypeError, ValueError):
                    raise SentinelError("%s must be a date (YYYY-MM-DD)" % name) from None
                out[name] = parsed.isoformat()
            if out["dateFrom"] > out["dateTo"]:
                raise SentinelError("dateFrom cannot be after dateTo")
            if raw.get("cabin") is not None:
                cabin = str(raw["cabin"]).strip().upper()
                if not _CABIN.match(cabin):
                    raise SentinelError("cabin must be one character")
                out["cabin"] = cabin
            return out
        raise SentinelError("watch type must be one of: %s" % ", ".join(WATCH_TYPES))

    def _parse_end(self, value, timezone):
        if value is None:
            return None
        text = str(value).strip()
        try:
            moment = dt.datetime.fromisoformat(text.replace("Z", "+00:00"))
        except ValueError:
            try:
                day = dt.date.fromisoformat(text)
            except ValueError:
                raise SentinelError("endAt must be an ISO date or date-time") from None
            tomorrow = day + dt.timedelta(days=1)
            moment = dt.datetime(tomorrow.year, tomorrow.month, tomorrow.day, tzinfo=timezone)
            return moment.timestamp()
        if moment.tzinfo is None:
            moment = moment.replace(tzinfo=timezone)
        return moment.timestamp()

    def _policy_overrides(self, body, settings):
        overrides = {}
        for key in ("quietHours", "digest", "budget"):
            if key in body:
                if key == "quietHours":
                    overrides[key] = _validate_quiet_hours(body[key], settings[key])
                elif key == "digest":
                    overrides[key] = _validate_digest(body[key], settings[key])
                else:
                    overrides[key] = _validate_budget(body[key], settings[key])
        if "cooldownSeconds" in body:
            overrides["cooldownSeconds"] = _int(body["cooldownSeconds"], "cooldownSeconds", 0, 604800)
        if "ttlSeconds" in body:
            overrides["ttlSeconds"] = _int(body["ttlSeconds"], "ttlSeconds", 60, 2592000)
        if "endAt" in body:
            overrides["endAt"] = body["endAt"]
        return overrides

    def _check_digest_override(self, mode, overrides, settings):
        digest = overrides.get("digest") or dict(settings["digest"])
        if mode == "digest":
            if "digest" in overrides and not overrides["digest"].get("enabled", False):
                raise SentinelError("a digest watch needs digest.enabled true")
            digest["enabled"] = True
            overrides["digest"] = digest
        return overrides

    def effective_policy(self, row, settings=None):
        settings = settings or self.settings()
        policy = copy.deepcopy(settings)
        try:
            overrides = json.loads(row["policy"] or "{}")
        except (TypeError, ValueError, KeyError, IndexError):
            overrides = {}
        for key in ("quietHours", "digest", "budget"):
            if isinstance(overrides.get(key), dict):
                policy[key].update(overrides[key])
        for key in ("cooldownSeconds", "ttlSeconds"):
            if key in overrides:
                policy[key] = overrides[key]
        return policy

    # -- watch CRUD ---------------------------------------------------------
    def _scope(self, scope):
        if isinstance(scope, (list, tuple)) and len(scope) == 2 and all(isinstance(x, str) and x for x in scope):
            return [scope[0], scope[1]]
        return ["local", "local"]

    def create_watch(self, body, scope=("local", "local"), now=None):
        epoch = float(self.clock() if now is None else now)
        if not isinstance(body, dict):
            raise SentinelError("a watch must be an object")
        allowed = {"type", "name", "filter", "mode", "frequencySeconds", "quietHours", "digest",
                   "budget", "cooldownSeconds", "ttlSeconds", "endAt", "enabled"}
        unknown = sorted(set(body) - allowed)
        if unknown:
            raise SentinelError("unknown watch fields: %s" % ", ".join(unknown))
        settings = self.settings()
        watch_type = body.get("type")
        if watch_type not in WATCH_TYPES:
            raise SentinelError("watch type must be one of: %s" % ", ".join(WATCH_TYPES))
        filter_body = self._validate_filter(watch_type, body.get("filter"))
        mode = body.get("mode", "immediate")
        if mode not in MODES:
            raise SentinelError("mode must be one of: %s" % ", ".join(MODES))
        frequency = body.get("frequencySeconds", settings["defaultIntervalSeconds"])
        frequency = _int(frequency, "frequencySeconds", settings["minimumIntervalSeconds"], 604800)
        overrides = self._policy_overrides(body, settings)
        overrides = self._check_digest_override(mode, overrides, settings)
        if overrides.get("endAt") is not None:
            self._parse_end(overrides["endAt"], self.timezone)
        name = str(body.get("name") or "").strip()
        if len(name) > 120:
            raise SentinelError("name is at most 120 characters")
        enabled = _bool(body.get("enabled", True), "enabled")
        watch_id = "w_" + uuid.uuid4().hex[:16]
        stamp = _iso(epoch)
        with self.lock:
            count = self.db.execute("SELECT COUNT(*) AS n FROM watch_specs").fetchone()["n"]
            if count >= MAX_WATCHES:
                raise SentinelError("this workspace already has the maximum number of watches", 409)
            self.db.execute(
                "INSERT INTO watch_specs(id, type, name, filter, mode, frequency_seconds, policy, "
                "scope, enabled, created_at, updated_at, next_run_at, state) "
                "VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (watch_id, watch_type, name, json.dumps(filter_body), mode, frequency,
                 json.dumps(overrides), json.dumps(self._scope(scope)), 1 if enabled else 0,
                 epoch, epoch, epoch if enabled else None, "{}"))
            self._event_locked(watch_id, None, "watch.created", epoch,
                               {"type": watch_type, "mode": mode, "frequencySeconds": frequency})
        return self.get_watch(watch_id)

    def update_watch(self, watch_id, body, now=None):
        epoch = float(self.clock() if now is None else now)
        if not isinstance(body, dict) or not body:
            raise SentinelError("provide at least one field to update")
        allowed = {"name", "mode", "frequencySeconds", "filter", "enabled", "quietHours",
                   "digest", "budget", "cooldownSeconds", "ttlSeconds", "endAt"}
        unknown = sorted(set(body) - allowed)
        if unknown:
            raise SentinelError("unknown or immutable watch fields: %s" % ", ".join(unknown))
        with self.lock:
            row = self.db.execute("SELECT * FROM watch_specs WHERE id=?", (watch_id,)).fetchone()
            if row is None:
                raise SentinelError("Watch not found", 404, "watch_not_found")
            settings = self.settings()
            watch_type = row["type"]
            mode = body.get("mode", row["mode"])
            if mode not in MODES:
                raise SentinelError("mode must be one of: %s" % ", ".join(MODES))
            filter_body = (self._validate_filter(watch_type, body["filter"])
                           if "filter" in body else json.loads(row["filter"] or "{}"))
            frequency = int(row["frequency_seconds"])
            if "frequencySeconds" in body:
                frequency = _int(body["frequencySeconds"], "frequencySeconds",
                                 settings["minimumIntervalSeconds"], 604800)
            else:
                frequency = max(frequency, settings["minimumIntervalSeconds"])
            overrides = json.loads(row["policy"] or "{}")
            for key in ("quietHours", "digest", "budget"):
                if key in body:
                    if key == "quietHours":
                        overrides[key] = _validate_quiet_hours(body[key], settings[key])
                    elif key == "digest":
                        overrides[key] = _validate_digest(body[key], settings[key])
                    else:
                        overrides[key] = _validate_budget(body[key], settings[key])
            if "cooldownSeconds" in body:
                overrides["cooldownSeconds"] = _int(body["cooldownSeconds"], "cooldownSeconds", 0, 604800)
            if "ttlSeconds" in body:
                overrides["ttlSeconds"] = _int(body["ttlSeconds"], "ttlSeconds", 60, 2592000)
            if "endAt" in body:
                if body["endAt"] is None:
                    overrides.pop("endAt", None)
                else:
                    self._parse_end(body["endAt"], self.timezone)
                    overrides["endAt"] = body["endAt"]
            overrides = self._check_digest_override(mode, overrides, settings)
            name = row["name"]
            if "name" in body:
                name = str(body["name"] or "").strip()
                if len(name) > 120:
                    raise SentinelError("name is at most 120 characters")
            enabled = bool(row["enabled"])
            if "enabled" in body:
                enabled = _bool(body["enabled"], "enabled")
            next_run = row["next_run_at"]
            state = json.loads(row["state"] or "{}")
            if "filter" in body:
                state = {}
            if enabled and not bool(row["enabled"]):
                next_run = epoch
            elif not enabled:
                next_run = None
            self.db.execute(
                "UPDATE watch_specs SET name=?, filter=?, mode=?, frequency_seconds=?, policy=?, "
                "enabled=?, updated_at=?, next_run_at=?, state=? WHERE id=?",
                (name, json.dumps(filter_body), mode, frequency, json.dumps(overrides),
                 1 if enabled else 0, epoch, next_run, json.dumps(state), watch_id))
            self._event_locked(watch_id, None, "watch.updated", epoch,
                               {"mode": mode, "frequencySeconds": frequency, "enabled": enabled})
        return self.get_watch(watch_id)

    def delete_watch(self, watch_id, now=None):
        epoch = float(self.clock() if now is None else now)
        with self.lock:
            row = self.db.execute("SELECT id FROM watch_specs WHERE id=?", (watch_id,)).fetchone()
            if row is None:
                raise SentinelError("Watch not found", 404, "watch_not_found")
            self.db.execute("DELETE FROM sentinel_notifications WHERE watch_id=?", (watch_id,))
            self.db.execute("DELETE FROM watch_runs WHERE watch_id=?", (watch_id,))
            self.db.execute("DELETE FROM watch_events WHERE watch_id=?", (watch_id,))
            self.db.execute("DELETE FROM watch_specs WHERE id=?", (watch_id,))
        return {"removed": True, "id": watch_id, "at": _iso(epoch)}

    def _serialize_watch(self, row, settings=None):
        settings = settings or self.settings()
        overrides = json.loads(row["policy"] or "{}")
        try:
            state = json.loads(row["state"] or "{}")
        except (TypeError, ValueError):
            state = {}
        result = {
            "id": row["id"], "type": row["type"], "name": row["name"],
            "filter": json.loads(row["filter"] or "{}"),
            "mode": row["mode"], "frequencySeconds": int(row["frequency_seconds"]),
            "policy": self.effective_policy(row, settings),
            "enabled": bool(row["enabled"]),
            "created": _iso(row["created_at"]), "updated": _iso(row["updated_at"]),
            "nextRunAt": _iso(row["next_run_at"]), "lastRunAt": _iso(row["last_run_at"]),
            "lastStatus": row["last_status"], "lastError": row["last_error"],
            "failureCount": int(row["failure_count"] or 0), "state": state,
        }
        if "endAt" in overrides:
            result["endAt"] = overrides["endAt"]
        return result

    def get_watch(self, watch_id, include_history=False):
        row = self.db.execute("SELECT * FROM watch_specs WHERE id=?", (watch_id,)).fetchone()
        if row is None:
            raise SentinelError("Watch not found", 404, "watch_not_found")
        result = self._serialize_watch(row)
        if include_history:
            runs = self.db.execute("SELECT * FROM watch_runs WHERE watch_id=? ORDER BY started DESC, id DESC LIMIT 20",
                                   (watch_id,)).fetchall()
            events = self.db.execute("SELECT * FROM watch_events WHERE watch_id=? ORDER BY id DESC LIMIT 50",
                                     (watch_id,)).fetchall()
            result["runs"] = [{"id": item["id"], "started": _iso(item["started"]),
                               "finished": _iso(item["finished"]), "status": item["status"],
                               "outcome": item["outcome"], "error": item["error"],
                               "summary": json.loads(item["summary"] or "{}")} for item in runs]
            result["events"] = [{"at": _iso(item["at"]), "kind": item["kind"],
                                 "payload": json.loads(item["payload"] or "{}")} for item in events]
        return result

    def list_watches(self):
        settings = self.settings()
        rows = self.db.execute("SELECT * FROM watch_specs ORDER BY created_at, id").fetchall()
        return [self._serialize_watch(row, settings) for row in rows]

    # -- notifications ------------------------------------------------------
    def _serialize_notification(self, row):
        try:
            data = json.loads(row["data"] or "{}")
        except (TypeError, ValueError):
            data = {}
        return {
            "id": row["id"], "watchId": row["watch_id"], "kind": row["kind"],
            "dedupKey": row["dedup_key"], "title": row["title"], "body": row["body"],
            "data": data, "state": row["state"], "created": _iso(row["created"]),
            "deliverAt": _iso(row["deliver_at"]), "expiresAt": _iso(row["expires_at"]),
            "deliveredAt": _iso(row["delivered_at"]), "attempts": int(row["attempts"] or 0),
            "lastError": row["last_error"],
        }

    def list_notifications(self, state=None, watch_id=None, limit=100):
        if state is not None and state not in ("pending", "delivered", "expired", "dropped"):
            raise SentinelError("state must be pending, delivered, expired or dropped")
        try:
            limit = max(1, min(int(limit), 200))
        except (TypeError, ValueError):
            raise SentinelError("limit must be a whole number") from None
        clauses, params = [], []
        if state:
            clauses.append("state=?")
            params.append(state)
        if watch_id:
            clauses.append("watch_id=?")
            params.append(watch_id)
        where = (" WHERE " + " AND ".join(clauses)) if clauses else ""
        rows = self.db.execute(
            "SELECT * FROM sentinel_notifications" + where +
            " ORDER BY created DESC, id DESC LIMIT ?", tuple(params) + (limit,)).fetchall()
        return [self._serialize_notification(row) for row in rows]

    # -- push subscriptions and VAPID --------------------------------------
    def ensure_vapid(self):
        row = self.db.execute("SELECT * FROM sentinel_vapid WHERE id=1").fetchone()
        if row is not None:
            return {"publicKey": row["public_key"], "privateKey": row["private_key"],
                    "subject": row["subject"], "created": row["created"]}
        private, public = generate_key_pair()
        epoch = float(self.clock())
        with self.lock:
            self.db.execute("INSERT OR IGNORE INTO sentinel_vapid(id, public_key, private_key, subject, created) "
                            "VALUES(1, ?, ?, ?, ?)",
                            (b64u_encode(public), b64u_encode(private.to_bytes(32, "big")),
                             self.vapid_subject, epoch))
        row = self.db.execute("SELECT * FROM sentinel_vapid WHERE id=1").fetchone()
        return {"publicKey": row["public_key"], "privateKey": row["private_key"],
                "subject": row["subject"], "created": row["created"]}

    def vapid_key(self):
        key = self.ensure_vapid()
        return {"publicKey": key["publicKey"], "subject": key["subject"],
                "algorithm": "ES256", "created": _iso(key["created"])}

    def _serialize_subscription(self, row):
        return {"id": row["id"], "created": _iso(row["created"]),
                "lastSuccessAt": _iso(row["last_success_at"]),
                "lastFailureAt": _iso(row["last_failure_at"]),
                "failureCount": int(row["failure_count"] or 0)}

    def list_subscriptions(self):
        rows = self.db.execute("SELECT * FROM sentinel_push_subscriptions ORDER BY created, id").fetchall()
        return [self._serialize_subscription(row) for row in rows]

    def register_subscription(self, raw, user_agent="", now=None):
        epoch = float(self.clock() if now is None else now)
        clean = validate_subscription(raw)
        agent = str(user_agent or "")[:200]
        with self.lock:
            existing = self.db.execute("SELECT * FROM sentinel_push_subscriptions WHERE endpoint=?",
                                       (clean["endpoint"],)).fetchone()
            if existing is not None:
                self.db.execute("UPDATE sentinel_push_subscriptions SET p256dh=?, auth=?, user_agent=? WHERE id=?",
                                (clean["p256dh"], clean["auth"], agent, existing["id"]))
                row = self.db.execute("SELECT * FROM sentinel_push_subscriptions WHERE id=?",
                                      (existing["id"],)).fetchone()
                return self._serialize_subscription(row)
            count = self.db.execute("SELECT COUNT(*) AS n FROM sentinel_push_subscriptions").fetchone()["n"]
            if count >= MAX_SUBSCRIPTIONS:
                raise SentinelError("this workspace already has the maximum number of push subscriptions", 409)
            identifier = "ps_" + uuid.uuid4().hex[:16]
            self.db.execute(
                "INSERT INTO sentinel_push_subscriptions(id, endpoint, p256dh, auth, user_agent, created) "
                "VALUES(?,?,?,?,?,?)",
                (identifier, clean["endpoint"], clean["p256dh"], clean["auth"], agent, epoch))
            row = self.db.execute("SELECT * FROM sentinel_push_subscriptions WHERE id=?",
                                  (identifier,)).fetchone()
            return self._serialize_subscription(row)

    def remove_subscription(self, subscription_id, now=None):
        with self.lock:
            row = self.db.execute("SELECT id FROM sentinel_push_subscriptions WHERE id=?",
                                  (subscription_id,)).fetchone()
            if row is None:
                raise SentinelError("Push subscription not found", 404, "subscription_not_found")
            self.db.execute("DELETE FROM sentinel_push_subscriptions WHERE id=?", (subscription_id,))
        return {"removed": True, "id": subscription_id}

    def _active_subscriptions(self):
        return self.db.execute("SELECT * FROM sentinel_push_subscriptions ORDER BY created, id").fetchall()

    def _cleanup_subscriptions(self, epoch):
        cleanup = self.settings().get("pushCleanup") or DEFAULTS["pushCleanup"]
        days = int(cleanup.get("noSuccessfulDeliveryDays", 90))
        cutoff = epoch - days * 86400
        stale = self.db.execute(
            "SELECT id FROM sentinel_push_subscriptions WHERE COALESCE(last_success_at, created)<?",
            (cutoff,)).fetchall()
        for row in stale:
            self.db.execute("DELETE FROM sentinel_push_subscriptions WHERE id=?", (row["id"],))
            self.log("sentinel.push.removed", reason="no_successful_delivery", subscription=row["id"])

    # -- delivery bookkeeping ----------------------------------------------
    def _budget_used(self, watch_id, epoch):
        midnight = local_midnight(epoch, self.timezone)
        row = self.db.execute(
            "SELECT COUNT(DISTINCT batch_id) AS n FROM sentinel_notifications "
            "WHERE watch_id=? AND state='delivered' AND delivered_at>=? AND delivered_at<=?",
            (watch_id, midnight, epoch)).fetchone()
        return int(row["n"] or 0)

    def _last_delivered(self, watch_id):
        row = self.db.execute(
            "SELECT MAX(delivered_at) AS last FROM sentinel_notifications "
            "WHERE watch_id=? AND state='delivered'", (watch_id,)).fetchone()
        return row["last"]

    def _creation_delivery(self, watch_id, mode, policy, epoch, expires_at):
        base = epoch
        last = self._last_delivered(watch_id)
        cooldown = float(policy.get("cooldownSeconds", 0))
        if last is not None and epoch < float(last) + cooldown:
            base = float(last) + cooldown
        used = self._budget_used(watch_id, epoch)
        budget = policy.get("budget") or {}
        if used >= int(budget.get("notifications", 3)):
            base = max(base, next_local_midnight(epoch, self.timezone))
        return next_delivery_time(base, mode, policy, self.timezone)

    # -- events and run records --------------------------------------------
    def _event_locked(self, watch_id, run_id, kind, epoch, payload=None):
        self.db.execute("INSERT INTO watch_events(watch_id, run_id, at, kind, payload) VALUES(?,?,?,?,?)",
                        (watch_id, run_id, epoch, kind, json.dumps(payload or {}, ensure_ascii=False)))

    def _record_run_locked(self, watch_id, run_id, started, finished, status, outcome, summary, error):
        self.db.execute(
            "INSERT INTO watch_runs(id, watch_id, started, finished, status, outcome, summary, error) "
            "VALUES(?,?,?,?,?,?,?,?)",
            (run_id, watch_id, started, finished, status, outcome,
             json.dumps(summary or {}, ensure_ascii=False), error))
        self.db.execute(
            "DELETE FROM watch_runs WHERE watch_id=? AND id NOT IN "
            "(SELECT id FROM watch_runs WHERE watch_id=? ORDER BY started DESC, id DESC LIMIT 100)",
            (watch_id, watch_id))
        self.db.execute(
            "DELETE FROM watch_events WHERE watch_id=? AND id NOT IN "
            "(SELECT id FROM watch_events WHERE watch_id=? ORDER BY id DESC LIMIT 200)",
            (watch_id, watch_id))

    # -- change detection ---------------------------------------------------
    def _observation_evaluation(self, row, watch_type, filter_body, state, epoch):
        provider = self.observation_provider
        if provider is None:
            return [], state, "unavailable", {"reason": "no observation provider is configured"}
        try:
            evidence = provider(row["id"], watch_type, filter_body)
        except Exception as error:
            raise SentinelError("observation provider failed: %s" % str(error)[:160], 503, "provider_failed")
        if not isinstance(evidence, dict) or not evidence.get("available"):
            return [], state, "unavailable", {"reason": (evidence or {}).get("reason", "observation pack is unavailable")}
        rows = evidence.get("rows") or []
        month = evidence.get("month")
        source = evidence.get("dataset") or {}
        label = self._filter_label(filter_body)
        findings = []
        if watch_type == "aircraft_type":
            target = filter_body["target"]
            matches = [item for item in rows
                       if target in ((item.get("variantId") or "").upper(), (item.get("typeCode") or "").upper())]
            if matches:
                carriers = sorted({item.get("carrier") for item in matches if item.get("carrier")})
                types = sorted({item.get("variantId") or item.get("typeCode") for item in matches
                                if item.get("variantId") or item.get("typeCode")})
                findings.append({
                    "kind": "aircraft_type",
                    "identity": {"target": target},
                    "title": "关注命中：观测到机型 %s" % target,
                    "body": "%s 在 %s 观测到机型 %s（%d 条观测行，承运人 %s）" % (
                        label, month or "Unknown", target, len(matches), "、".join(carriers) or "Unknown"),
                    "data": {"kind": "aircraft_type", "target": target, "month": month,
                             "route": label, "carriers": carriers, "types": types,
                             "rows": len(matches), "dataset": source},
                    "expiresAt": None,
                })
            new_state = {"initialized": True, "month": month, "matched": bool(matches)}
            outcome = "matched" if matches else "unmatched"
            return findings, new_state, outcome, {"month": month, "rows": len(rows), "matched": len(matches)}
        # new_carrier
        carriers = sorted({item.get("carrier") for item in rows if item.get("carrier")})
        known = set(state.get("knownCarriers") or [])
        if not state.get("initialized"):
            new_state = {"initialized": True, "month": month, "knownCarriers": carriers}
            return [], new_state, "baseline", {"month": month, "carriers": len(carriers), "new": []}
        added = [code for code in carriers if code not in known]
        new_state = {"initialized": True, "month": month,
                     "knownCarriers": sorted(known | set(carriers))}
        for carrier in added:
            findings.append({
                "kind": "new_carrier",
                "identity": {"carrier": carrier},
                "title": "关注命中：新增承运人 %s" % carrier,
                "body": "%s 在 %s 观测到新承运人 %s" % (label, month or "Unknown", carrier),
                "data": {"kind": "new_carrier", "carrier": carrier, "month": month,
                         "route": label, "dataset": source},
                "expiresAt": None,
            })
        return findings, new_state, ("changed" if added else "unchanged"), {
            "month": month, "carriers": len(carriers), "new": added}

    def _filter_label(self, filter_body):
        if filter_body.get("airport"):
            return "机场 %s" % filter_body["airport"]
        if filter_body.get("origin") and filter_body.get("destination"):
            return "%s→%s" % (filter_body["origin"], filter_body["destination"])
        if filter_body.get("origin"):
            return "从 %s 出发" % filter_body["origin"]
        if filter_body.get("destination"):
            return "抵达 %s" % filter_body["destination"]
        return "航线"

    def _offer_evaluation(self, row, filter_body, scope, state, epoch):
        registry = self.registry_provider() if callable(self.registry_provider) else self.registry_provider
        if registry is None:
            return [], state, "not_configured", {"reason": "no offer provider configured"}
        gateway = OfferGateway(registry, clock=lambda: epoch)
        status = gateway.status()
        if not status.get("configured"):
            return [], state, "not_configured", {"reason": status.get("reason") or "no offer provider configured"}
        goal = {key: filter_body[key] for key in ("origin", "destination", "dateFrom", "dateTo")
                if key in filter_body}
        if "cabin" in filter_body:
            goal["cabin"] = filter_body["cabin"]
        result = gateway.search_and_revalidate(goal, workspace=scope[0], traveller=scope[1])
        if result.get("status") != "ok":
            return [], state, "unavailable", {
                "reason": result.get("reason") or result.get("status") or "offer search failed",
                "status": result.get("status")}
        findings = []
        checked = 0
        for quote in result.get("offers") or []:
            checked += 1
            if quote.get("status") != "ok" or quote.get("available") is not True:
                continue
            valid_until = quote.get("validUntil")
            try:
                expires = dt.datetime.fromisoformat(str(valid_until).replace("Z", "+00:00"))
            except (TypeError, ValueError):
                continue
            if expires.tzinfo is None:
                expires = expires.replace(tzinfo=dt.timezone.utc)
            expires_epoch = expires.timestamp()
            if expires_epoch <= epoch:
                continue
            offer_id = quote.get("offerId")
            amount = quote.get("amount")
            currency = quote.get("currency")
            if not offer_id or amount is None or not currency or not quote.get("source") or not quote.get("retrievedAt"):
                continue
            label = self._filter_label(filter_body)
            findings.append({
                "kind": "offer",
                "identity": {"offerId": offer_id, "amount": amount, "currency": currency},
                "title": "关注命中：可用报价",
                "body": "%s %s–%s 报价 %s %s，来源 %s，检索于 %s，有效至 %s" % (
                    label, filter_body["dateFrom"], filter_body["dateTo"], amount, currency,
                    quote.get("source"), quote.get("retrievedAt"), valid_until),
                "data": {"kind": "offer", "goal": goal, "scope": list(scope), "offer": quote,
                         "expiresAt": valid_until, "source": quote.get("source"),
                         "retrievedAt": quote.get("retrievedAt")},
                "expiresAt": expires_epoch,
            })
        new_state = {"lastChecked": _iso(epoch), "offers": [item["identity"]["offerId"] for item in findings]}
        return findings, new_state, ("matched" if findings else "empty"), {
            "checked": checked, "valid": len(findings),
            "provider": result.get("provider")}

    def _dedup_key(self, watch_id, finding):
        payload = json.dumps([watch_id, finding["kind"], finding["identity"]],
                             sort_keys=True, separators=(",", ":"))
        return hashlib.sha256(payload.encode("utf-8")).hexdigest()

    # -- one watch run ------------------------------------------------------
    def _acquire(self, watch_id, epoch):
        row = self.db.execute("SELECT * FROM watch_specs WHERE id=?", (watch_id,)).fetchone()
        if row is None:
            raise SentinelError("Watch not found", 404, "watch_not_found")
        fence = int(row["fence"] or 0) + 1
        cursor = self.db.execute(
            "UPDATE watch_specs SET lease=?, fence=?, updated_at=? WHERE id=? AND fence=? "
            "AND (lease IS NULL OR lease<?)",
            (epoch, fence, epoch, watch_id, row["fence"], epoch - LEASE_SECONDS))
        if cursor.rowcount != 1:
            raise SentinelError("Watch is already running", 409, "watch_busy")
        return self.db.execute("SELECT * FROM watch_specs WHERE id=?", (watch_id,)).fetchone()

    def _evaluate(self, row, epoch, manual=False):
        watch_id = row["id"]
        settings = self.settings()
        policy = self.effective_policy(row, settings)
        overrides = json.loads(row["policy"] or "{}")
        filter_body = json.loads(row["filter"] or "{}")
        state = json.loads(row["state"] or "{}")
        scope = json.loads(row["scope"] or '["local","local"]')
        mode = row["mode"]
        watch_type = row["type"]
        frequency = int(row["frequency_seconds"])
        run_id = "run_" + uuid.uuid4().hex[:16]
        started_iso = _iso(epoch)
        out = {"runId": run_id, "watchId": watch_id, "at": _iso(epoch), "notifications": []}
        if overrides.get("endAt") is not None:
            end_epoch = self._parse_end(overrides["endAt"], self.timezone)
            if end_epoch is not None and not manual and epoch >= end_epoch:
                self.db.execute("UPDATE watch_specs SET enabled=0, next_run_at=NULL, lease=NULL, "
                                "last_status='ended', updated_at=? WHERE id=? AND fence=?",
                                (epoch, watch_id, row["fence"]))
                self._event_locked(watch_id, run_id, "watch.ended", epoch, {"at": overrides["endAt"]})
                self._record_run_locked(watch_id, run_id, epoch, epoch, "ok", "ended",
                                        {"reason": "end condition reached"}, None)
                return dict(out, outcome="ended")
        try:
            if watch_type in ("aircraft_type", "new_carrier"):
                findings, new_state, outcome, summary = self._observation_evaluation(
                    row, watch_type, filter_body, state, epoch)
            else:
                findings, new_state, outcome, summary = self._offer_evaluation(
                    row, filter_body, scope, state, epoch)
        except SentinelError as error:
            failures = int(row["failure_count"] or 0) + 1
            delay = min(frequency, retry_delay(failures))
            next_run = None if manual else epoch + delay
            self.db.execute(
                "UPDATE watch_specs SET failure_count=?, last_error=?, last_run_at=?, last_status=?, "
                "next_run_at=COALESCE(?, next_run_at), lease=NULL, updated_at=? WHERE id=? AND fence=?",
                (failures, str(error)[:300], epoch, "failed", next_run, epoch, watch_id, row["fence"]))
            self._record_run_locked(watch_id, run_id, epoch, epoch, "failed", "error",
                                    {"backoffSeconds": delay}, str(error)[:300])
            self._event_locked(watch_id, run_id, "run.failed", epoch,
                               {"error": str(error)[:300], "retryInSeconds": delay})
            return dict(out, outcome="failed", error=str(error), backoffSeconds=delay)
        except Exception as error:
            failures = int(row["failure_count"] or 0) + 1
            delay = min(frequency, retry_delay(failures))
            next_run = None if manual else epoch + delay
            self.db.execute(
                "UPDATE watch_specs SET failure_count=?, last_error=?, last_run_at=?, last_status=?, "
                "next_run_at=COALESCE(?, next_run_at), lease=NULL, updated_at=? WHERE id=? AND fence=?",
                (failures, type(error).__name__, epoch, "failed", next_run, epoch, watch_id, row["fence"]))
            self._record_run_locked(watch_id, run_id, epoch, epoch, "failed", "error",
                                    {"backoffSeconds": delay}, type(error).__name__)
            self._event_locked(watch_id, run_id, "run.failed", epoch,
                               {"error": type(error).__name__, "retryInSeconds": delay})
            return dict(out, outcome="failed", error=type(error).__name__, backoffSeconds=delay)

        created = []
        suppressed = 0
        ttl = float(policy.get("ttlSeconds", 86400))
        for finding in findings:
            dedup_key = self._dedup_key(watch_id, finding)
            existing = self.db.execute("SELECT id, state FROM sentinel_notifications WHERE dedup_key=?",
                                       (dedup_key,)).fetchone()
            if existing is not None:
                suppressed += 1
                continue
            if mode == "ignore":
                suppressed += 1
                continue
            expires_at = epoch + ttl
            if finding.get("expiresAt") is not None:
                expires_at = min(expires_at, float(finding["expiresAt"]))
            deliver_at = self._creation_delivery(watch_id, mode, policy, epoch, expires_at)
            notification_id = "n_" + uuid.uuid4().hex[:16]
            self.db.execute(
                "INSERT INTO sentinel_notifications(id, watch_id, kind, dedup_key, title, body, data, "
                "state, created, deliver_at, expires_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
                (notification_id, watch_id, finding["kind"], dedup_key, finding["title"], finding["body"],
                 json.dumps(finding["data"], ensure_ascii=False), "pending", epoch, deliver_at, expires_at))
            created.append({"id": notification_id, "kind": finding["kind"], "deliverAt": _iso(deliver_at),
                            "expiresAt": _iso(expires_at)})
            self._event_locked(watch_id, run_id, "notification.queued", epoch,
                               {"notificationId": notification_id, "kind": finding["kind"],
                                "deliverAt": _iso(deliver_at)})
        if mode == "ignore" and findings:
            outcome = "ignored"
        elif created:
            outcome = "changed"
        elif findings:
            outcome = "unchanged"
        if not created and not findings:
            outcome = outcome or "empty"
        # Trim per-watch notification history so the table stays bounded.
        self.db.execute(
            "DELETE FROM sentinel_notifications WHERE watch_id=? AND state IN ('delivered','expired','dropped') "
            "AND id NOT IN (SELECT id FROM sentinel_notifications WHERE watch_id=? ORDER BY created DESC, id DESC LIMIT ?)",
            (watch_id, watch_id, MAX_NOTIFICATIONS_PER_WATCH))
        next_run = None if manual else epoch + frequency
        failures = int(row["failure_count"] or 0)
        status = "ok" if outcome not in ("failed", "error") else "failed"
        self.db.execute(
            "UPDATE watch_specs SET state=?, last_run_at=?, last_status=?, failure_count=?, last_error=NULL, "
            "next_run_at=COALESCE(?, next_run_at), lease=NULL, updated_at=? WHERE id=? AND fence=?",
            (json.dumps(new_state, ensure_ascii=False), epoch, status, 0, next_run, epoch,
             watch_id, row["fence"]))
        run_summary = dict(summary or {}, created=len(created), suppressed=suppressed)
        self._record_run_locked(watch_id, run_id, epoch, epoch, "ok", outcome, run_summary, None)
        self._event_locked(watch_id, run_id, "run.completed", epoch,
                           {"outcome": outcome, "findings": len(findings), "created": len(created),
                            "suppressed": suppressed})
        out.update(outcome=outcome, notifications=created, findings=len(findings),
                   suppressed=suppressed, summary=summary)
        return out

    def run_watch(self, watch_id, now=None, manual=True):
        epoch = float(self.clock() if now is None else now)
        with self.lock:
            row = self._acquire(watch_id, epoch)
            return self._evaluate(row, epoch, manual=manual)

    # -- scheduler tick -----------------------------------------------------
    def _end_due_watches(self, epoch):
        ended = False
        rows = self.db.execute("SELECT id, policy FROM watch_specs WHERE enabled=1").fetchall()
        for row in rows:
            try:
                overrides = json.loads(row["policy"] or "{}")
            except (TypeError, ValueError):
                continue
            if overrides.get("endAt") is None:
                continue
            try:
                end_epoch = self._parse_end(overrides["endAt"], self.timezone)
            except SentinelError:
                continue
            if end_epoch is None or epoch < end_epoch:
                continue
            cursor = self.db.execute(
                "UPDATE watch_specs SET enabled=0, next_run_at=NULL, lease=NULL, last_status='ended', "
                "updated_at=? WHERE id=? AND enabled=1 AND (lease IS NULL OR lease<?)",
                (epoch, row["id"], epoch - LEASE_SECONDS))
            if cursor.rowcount:
                self._event_locked(row["id"], None, "watch.ended", epoch, {"at": overrides["endAt"]})
                ended = True
        return ended

    def tick(self, now=None):
        epoch = float(self.clock() if now is None else now)
        changed = False
        with self._tick_lock:
            with self.lock:
                # Expire held notifications whose TTL (or offer validity) has passed.
                self.db.execute("UPDATE sentinel_notifications SET state='expired', last_error='ttl_expired' "
                                "WHERE state='pending' AND expires_at<=?", (epoch,))
                self._cleanup_subscriptions(epoch)
                if self._end_due_watches(epoch):
                    changed = True
                due = self.db.execute(
                    "SELECT * FROM watch_specs WHERE enabled=1 AND (next_run_at IS NULL OR next_run_at<=?) "
                    "AND (lease IS NULL OR lease<?) ORDER BY COALESCE(next_run_at,0), created_at LIMIT ?",
                    (epoch, epoch - LEASE_SECONDS, self.max_runs_per_tick)).fetchall()
                for candidate in due:
                    try:
                        row = self._acquire(candidate["id"], epoch)
                    except SentinelError:
                        continue
                    self._evaluate(row, epoch, manual=False)
                    changed = True
            # Push delivery performs network I/O outside the workspace lock, bounded
            # by an internal time budget and attempt cap per tick.
            deadline = time.monotonic() + float(self.push_send_budget_seconds)
            attempts_used = 0
            while attempts_used < int(self.max_push_send_attempts_per_tick):
                if time.monotonic() >= deadline:
                    break
                with self.lock:
                    job = self._claim_delivery_job(epoch)
                if job is None:
                    break
                remaining = int(self.max_push_send_attempts_per_tick) - attempts_used
                result = self._perform_delivery(job, epoch, deadline, remaining)
                attempts_used += result["attempts"]
                with self.lock:
                    if self._apply_delivery_result(job, result, epoch):
                        changed = True
        return changed


    def _revalidate_offer(self, data, epoch):
        offer = data.get("offer")
        scope = data.get("scope") or ["local", "local"]
        if not isinstance(offer, dict):
            return False, "notification carries no offer quote"
        registry = self.registry_provider() if callable(self.registry_provider) else self.registry_provider
        if registry is None:
            return False, "offer provider is not configured at delivery"
        gateway = OfferGateway(registry, clock=lambda: epoch)
        if not gateway.status().get("configured"):
            return False, "offer provider is not configured at delivery"
        quote = gateway.reprice(offer, workspace=scope[0], traveller=scope[1])
        if quote.get("status") != "ok" or quote.get("available") is not True:
            return False, quote.get("reason") or "offer is no longer available"
        try:
            expires = dt.datetime.fromisoformat(str(quote.get("validUntil")).replace("Z", "+00:00"))
            if expires.tzinfo is None:
                expires = expires.replace(tzinfo=dt.timezone.utc)
        except ValueError:
            return False, "revalidated offer has no readable expiry"
        if expires.timestamp() <= epoch:
            return False, "the offer is past its expiry"
        if (quote.get("amount") != offer.get("amount") or quote.get("currency") != offer.get("currency")):
            return False, "the offer price changed; a new notification is required"
        return True, None

    def _notification_payload(self, batch):
        if len(batch) == 1:
            row = batch[0]
            return {"id": row["id"], "title": row["title"], "body": row["body"],
                    "tag": row["dedup_key"], "watchId": row["watch_id"], "kind": row["kind"],
                    "count": 1, "url": "/#/settings"}
        lines = [row["body"] for row in batch[:5]]
        suffix = " 等 %d 项" % len(batch) if len(batch) > 5 else ""
        return {"id": batch[0]["id"], "title": "Aerion 关注摘要（%d 项）" % len(batch),
                "body": "；".join(lines) + suffix, "tag": "digest-" + batch[0]["dedup_key"],
                "watchId": batch[0]["watch_id"], "kind": "digest", "count": len(batch),
                "url": "/#/settings"}

    def _claim_delivery_job(self, epoch):
        """Under self.lock: choose and claim the next due delivery batch.

        Quiet hours, cooldown, budget and TTL are applied here; no network I/O
        runs while the workspace lock is held.
        """
        rows = self.db.execute(
            "SELECT * FROM sentinel_notifications WHERE state='pending' ORDER BY deliver_at, created LIMIT 200"
        ).fetchall()
        if not rows:
            return None
        for row in rows:
            if float(row["expires_at"]) <= epoch:
                self.db.execute("UPDATE sentinel_notifications SET state='expired', last_error='ttl_expired' "
                                "WHERE id=? AND state='pending'", (row["id"],))
        due = [row for row in rows
               if float(row["expires_at"]) > epoch and float(row["deliver_at"]) <= epoch]
        if not due:
            return None
        watches = {}
        for row in due:
            watches.setdefault(row["watch_id"], []).append(row)
        settings = self.settings()
        claim_until = epoch + LEASE_SECONDS
        for watch_id, items in watches.items():
            watch = self.db.execute("SELECT * FROM watch_specs WHERE id=?", (watch_id,)).fetchone()
            if watch is None:
                for row in items:
                    self.db.execute("UPDATE sentinel_notifications SET state='dropped', "
                                    "last_error='watch removed' WHERE id=? AND state='pending'", (row["id"],))
                continue
            mode = watch["mode"]
            policy = self.effective_policy(watch, settings)
            if mode == "digest":
                batch = items
            else:
                # Immediate changes that share one deferred delivery time (for
                # example several changes found during cooldown or quiet hours)
                # coalesce into the next notification.
                earliest = float(items[0]["deliver_at"])
                batch = [row for row in items if float(row["deliver_at"]) == earliest]
            quiet = policy.get("quietHours") or {}
            if quiet.get("enabled", False) and in_quiet_hours(epoch, quiet, self.timezone):
                target = next_quiet_end(epoch, quiet, self.timezone)
                for row in batch:
                    self.db.execute("UPDATE sentinel_notifications SET deliver_at=?, last_error=? "
                                    "WHERE id=? AND state='pending'", (target, "quiet hours", row["id"]))
                continue
            base = epoch
            last = self._last_delivered(watch_id)
            cooldown = float(policy.get("cooldownSeconds", 0))
            if last is not None and epoch < float(last) + cooldown:
                base = float(last) + cooldown
            budget = policy.get("budget") or {}
            if self._budget_used(watch_id, epoch) >= int(budget.get("notifications", 3)):
                base = max(base, next_local_midnight(epoch, self.timezone))
            if base > epoch:
                target = next_delivery_time(base, mode, policy, self.timezone)
                for row in batch:
                    self.db.execute("UPDATE sentinel_notifications SET deliver_at=?, last_error=? "
                                    "WHERE id=? AND state='pending'", (target, "cooldown or budget", row["id"]))
                continue
            for row in batch:
                self.db.execute("UPDATE sentinel_notifications SET deliver_at=? WHERE id=? AND state='pending'",
                                (claim_until, row["id"]))
            subscriptions = [dict(sub) for sub in self._active_subscriptions()]
            vapid = None
            if subscriptions:
                key = self.ensure_vapid()
                vapid = {"privateKey": key["privateKey"], "publicKey": key["publicKey"],
                         "subject": key["subject"]}
            return {"watch_id": watch_id, "mode": mode, "rows": [dict(row) for row in batch],
                    "subscriptions": subscriptions, "vapid": vapid}
        return None

    def _perform_delivery(self, job, epoch, deadline, max_attempts):
        """Revalidate and send one claimed batch outside the workspace lock."""
        valid_batch = []
        dropped = []
        for row in job["rows"]:
            data = json.loads(row["data"] or "{}")
            if row["kind"] == "offer":
                ok, reason = self._revalidate_offer(data, epoch)
                if not ok:
                    dropped.append({"id": row["id"], "reason": str(reason)[:240]})
                    continue
            valid_batch.append(row)
        result = {"dropped": dropped, "valid": valid_batch, "attempts": 0,
                  "successes": [], "invalid": [], "failed": [], "errors": [],
                  "outcome": "none"}
        if not valid_batch:
            result["outcome"] = "dropped"
            return result
        if not job["subscriptions"]:
            result["outcome"] = "no_subscription"
            return result
        payload = self._notification_payload(valid_batch)
        payload_bytes = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        for subscription in job["subscriptions"]:
            if result["attempts"] >= max_attempts or time.monotonic() >= deadline:
                break
            result["attempts"] += 1
            try:
                self.sender.send(subscription, payload_bytes, job["vapid"]["privateKey"],
                                 job["vapid"]["publicKey"], job["vapid"]["subject"], now=epoch)
                result["successes"].append(subscription["id"])
            except PushError as error:
                if error.kind == "invalid_endpoint":
                    result["invalid"].append(subscription["id"])
                else:
                    result["failed"].append(subscription["id"])
                    result["errors"].append(str(error))
            except Exception as error:
                result["failed"].append(subscription["id"])
                result["errors"].append(type(error).__name__)
        if result["successes"]:
            result["outcome"] = "delivered"
        elif result["attempts"]:
            result["outcome"] = "retry"
        else:
            result["outcome"] = "deferred"
        return result

    def _apply_delivery_result(self, job, result, epoch):
        """Under self.lock: persist the outcome of one delivery batch."""
        changed = False
        for subscription_id in result["successes"]:
            self.db.execute("UPDATE sentinel_push_subscriptions SET last_success_at=?, failure_count=0 WHERE id=?",
                            (epoch, subscription_id))
        for subscription_id in result["invalid"]:
            self.db.execute("DELETE FROM sentinel_push_subscriptions WHERE id=?", (subscription_id,))
            self.log("sentinel.push.removed", reason="invalid_endpoint", subscription=subscription_id)
        for subscription_id in result["failed"]:
            self.db.execute("UPDATE sentinel_push_subscriptions SET last_failure_at=?, "
                            "failure_count=failure_count+1 WHERE id=?", (epoch, subscription_id))
        for item in result["dropped"]:
            cursor = self.db.execute("UPDATE sentinel_notifications SET state='dropped', last_error=? "
                                     "WHERE id=? AND state='pending'", (item["reason"], item["id"]))
            if cursor.rowcount:
                self._event_locked(job["watch_id"], None, "notification.dropped", epoch,
                                   {"notificationId": item["id"], "reason": item["reason"]})
        outcome = result["outcome"]
        if outcome == "delivered":
            batch_id = str(uuid.uuid4())
            delivered_count = 0
            for row in result["valid"]:
                cursor = self.db.execute(
                    "UPDATE sentinel_notifications SET state='delivered', delivered_at=?, batch_id=?, "
                    "attempts=attempts+1, last_error=NULL WHERE id=? AND state='pending'",
                    (epoch, batch_id, row["id"]))
                delivered_count += cursor.rowcount
            if delivered_count:
                changed = True
                self._event_locked(job["watch_id"], None, "notification.delivered", epoch,
                                   {"count": delivered_count, "batchId": batch_id,
                                    "digest": job["mode"] == "digest"})
        elif outcome == "no_subscription":
            for row in result["valid"]:
                attempts = int(row["attempts"] or 0) + 1
                self.db.execute(
                    "UPDATE sentinel_notifications SET attempts=?, deliver_at=?, last_error=? "
                    "WHERE id=? AND state='pending'",
                    (attempts, epoch + retry_delay(min(attempts, 4)), "no push subscription", row["id"]))
        elif outcome == "retry":
            first_error = (result["errors"] or ["no push subscription accepted the message"])[0][:200]
            for row in result["valid"]:
                attempts = int(row["attempts"] or 0) + 1
                self.db.execute(
                    "UPDATE sentinel_notifications SET attempts=?, deliver_at=?, last_error=? "
                    "WHERE id=? AND state='pending'",
                    (attempts, epoch + retry_delay(min(attempts, 4)), first_error, row["id"]))
        elif outcome == "deferred":
            for row in result["valid"]:
                self.db.execute("UPDATE sentinel_notifications SET deliver_at=? WHERE id=? AND state='pending'",
                                (epoch, row["id"]))
        return changed
