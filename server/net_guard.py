"""SSRF guard for user-supplied source URLs.

Aerion does not fetch evidence URLs at request time, but a URL is still a
network capability: a future fetcher, a preview or a link checker must not be
able to reach loopback, link-local metadata endpoints or private networks.
Validation therefore happens on write and resolves the host up front. Every
redirect hop must pass the same check; a mixed public/private DNS answer is
rejected outright to make rebinding fail closed.
"""

import ipaddress
import math
import socket
import time
from collections import deque
from urllib.parse import urljoin, urlsplit

MAX_URL_LENGTH = 2000
MAX_REDIRECTS = 5
HTTPS_PORT = 443


class UnsafeURLError(ValueError):
    pass


def is_public_ip(value):
    try:
        address = ipaddress.ip_address(value)
    except ValueError:
        return False
    return not (address.is_private or address.is_loopback or address.is_link_local
                or address.is_multicast or address.is_reserved or address.is_unspecified
                or getattr(address, "is_site_local", False))


def resolve_public(host, port=HTTPS_PORT, resolver=socket.getaddrinfo):
    try:
        infos = resolver(host, port, type=socket.SOCK_STREAM)
    except OSError as error:
        raise UnsafeURLError("source host does not resolve") from error
    addresses = sorted({info[4][0] for info in infos if info and info[4]})
    if not addresses:
        raise UnsafeURLError("source host does not resolve")
    unsafe = [address for address in addresses if not is_public_ip(address)]
    if unsafe:
        raise UnsafeURLError("source host resolves to a non-public address")
    return addresses


def _url_host(text):
    """Shape checks that need no DNS. Returns the normalised host."""
    if not text or len(text) > MAX_URL_LENGTH:
        raise UnsafeURLError("source URL is empty or too long")
    parsed = urlsplit(text)
    if parsed.scheme != "https":
        raise UnsafeURLError("source URL must use HTTPS")
    if parsed.username or parsed.password:
        raise UnsafeURLError("source URL must not carry credentials")
    host = (parsed.hostname or "").rstrip(".").lower()
    if not host:
        raise UnsafeURLError("source URL needs a host")
    try:
        port = parsed.port
    except ValueError:
        raise UnsafeURLError("source URL has an invalid port") from None
    if port not in (None, HTTPS_PORT):
        raise UnsafeURLError("source URL must use the default HTTPS port")
    if host == "localhost" or host.endswith(".localhost") or host.endswith(".local") \
            or host.endswith(".internal") or host.endswith(".home.arpa"):
        raise UnsafeURLError("source host is private")
    return host


def _resolve_host(host, resolver):
    try:
        address = ipaddress.ip_address(host)
    except ValueError:
        resolve_public(host, HTTPS_PORT, resolver)
    else:
        if not is_public_ip(str(address)):
            raise UnsafeURLError("source host is private")


def validate_https_url(url, resolver=socket.getaddrinfo):
    text = str(url or "").strip()
    _resolve_host(_url_host(text), resolver)
    return text


def validate_allowed_url(url, allowed_hosts, resolver=socket.getaddrinfo):
    """Validate a first-party endpoint URL against a fixed host allow-list.

    The allow-list is compared before any DNS lookup, so a URL outside it
    never reaches the resolver. The match is exact: one trailing dot and the
    letter case are ignored, and neither a suffix nor a wildcard is accepted,
    so ``api.github.com.evil.example`` is not ``api.github.com``. Every other
    rule of ``validate_https_url`` still applies.
    """
    text = str(url or "").strip()
    host = _url_host(text)
    allowed = {str(name or "").strip().rstrip(".").lower() for name in allowed_hosts or ()}
    if host not in allowed:
        raise UnsafeURLError("source host is not on the allow-list")
    _resolve_host(host, resolver)
    return text


def validate_redirect_chain(urls, resolver=socket.getaddrinfo):
    """Validate every hop as if a fetcher followed it, resolving each host."""
    if not urls:
        raise UnsafeURLError("no source URL to resolve")
    if len(urls) > MAX_REDIRECTS:
        raise UnsafeURLError("too many redirects")
    current = None
    seen = []
    for hop in urls:
        current = urljoin(current, hop) if current else hop
        seen.append(validate_https_url(current, resolver))
    return seen


class RateLimiter:
    """Small fixed-window limiter for the local API.

    The service is single-user, so this is a runaway-loop and accidental
    hammering guard, not a multi-tenant quota. It is deliberately in-memory:
    restarting the workspace clears the window.
    """

    def __init__(self, limit=240, window=60.0, clock=time.monotonic):
        self.limit = limit
        self.window = window
        self.clock = clock
        self._hits = {}

    def allow(self, key):
        current = self.clock()
        hits = self._hits.setdefault(key, deque())
        while hits and hits[0] <= current - self.window:
            hits.popleft()
        if len(hits) >= self.limit:
            return False
        hits.append(current)
        return True

    def retry_after(self, key):
        """Whole seconds until the oldest hit of a full window has slid out.

        Zero while the key still has room, so a caller can tell "nothing to
        wait for" from "wait"; never below one once the window is full. The
        window is the node's own, so this drops what has expired exactly as
        `allow` does and reads what is left.
        """
        current = self.clock()
        hits = self._hits.get(key)
        if not hits:
            return 0
        while hits and hits[0] <= current - self.window:
            hits.popleft()
        if len(hits) < self.limit:
            return 0
        return max(1, int(math.ceil(hits[0] + self.window - current)))

