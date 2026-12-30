"""Rate limits that survive a restart, count per workspace and say when to retry.

The node's original limiters (`net_guard.RateLimiter`) count in the memory of
one process: a restart forgets a spent window, two processes that open the
same database each start with a full budget, and a refusal says nothing about
when the caller may try again. This module counts in the control database
instead, so a window outlives the process that spent it.

Two dimensions are counted. The **address** dimension keys on a SHA-256 digest
of the client address and never on the address itself. The **workspace**
dimension keys on the workspace id the node made. A request is counted against
exactly one route class, and every `/api/` request is counted against the
node-wide per-address budget the node has always had as well.

A budget of `0` requests is not enforced: nothing is counted and nothing is
written. That is how a new dimension stays permissive until an operator — or
the maintainer — decides a number.

Nothing here is a traveller's data. A row holds a dimension, a budget class, a
key and a timestamp; a refusal names the dimension and the class and nothing
else — no path, no token, no secret and no address.

The connection must be in autocommit mode (`isolation_level=None`), the way
the control database's own connection is: a spend opens and closes its own
transaction. A node without a control database keeps its counters in the
process, which is a known limit and not a hidden one.

Python standard library only.
"""

import collections
import contextlib
import hashlib
import math
import os
import sqlite3
import threading
import time

# The two things a budget can be counted against.
DIMENSIONS = ("ip", "workspace")

# Every budget this module knows, with the default that ships. `0` requests
# means "not enforced". The four budgets the node already had keep their
# numbers; every budget this change adds is permissive until a number is
# decided for it.
DEFAULT_LIMITS = {
    # The node-wide per-address budget every `/api/` path inherits.
    ("ip", "all"): (240, 60.0),
    ("ip", "auth"): (20, 60.0),
    ("ip", "operator"): (60, 60.0),
    ("ip", "read"): (0, 60.0),
    ("ip", "write"): (0, 60.0),
    ("ip", "report"): (0, 60.0),
    ("ip", "sync_merge"): (0, 60.0),
    ("ip", "sync_peer"): (0, 60.0),
    ("workspace", "read"): (0, 60.0),
    ("workspace", "write"): (0, 60.0),
    ("workspace", "report"): (0, 60.0),
    ("workspace", "sync_merge"): (0, 60.0),
    ("workspace", "sync_peer"): (0, 60.0),
}

# Expired rows of keys nobody touches again are swept at most this often, so a
# spend does not pay for the whole table's housekeeping.
SWEEP_INTERVAL = 60.0

SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS rate_limit_hits(
  dimension TEXT NOT NULL,
  budget TEXT NOT NULL,
  subject TEXT NOT NULL,
  at REAL NOT NULL);
CREATE INDEX IF NOT EXISTS rate_limit_hits_key ON rate_limit_hits(dimension,budget,subject,at);
"""


class RateLimitConfigError(ValueError):
    """A configured budget the node cannot use. The node refuses to start."""


class RateLimitError(Exception):
    """A refusal that says what was limited and when to try again.

    The message, the body and the header name the dimension and the budget
    class and nothing else: no path, no token, no secret and no client
    address. `retry_after` is whole seconds, never below one.
    """

    status = 429
    code = "rate_limited"

    def __init__(self, message, dimension, budget, retry_after):
        super().__init__(message)
        self.dimension = dimension
        self.budget = budget
        self.retry_after = max(1, int(retry_after))

    def body(self):
        return {"error": str(self), "code": self.code, "dimension": self.dimension,
                "budget": self.budget, "retryAfter": self.retry_after}

    def headers(self):
        return {"Retry-After": str(self.retry_after)}


def env_name(dimension, budget):
    """The variable that configures one budget."""
    return "AERION_RATE_LIMIT_%s_%s" % (str(dimension).upper(), str(budget).upper())


def parse_limit(text, name="AERION_RATE_LIMIT"):
    """`requests/seconds` -> (requests, seconds). A value the node cannot use is refused."""
    parts = str(text).split("/")
    if len(parts) != 2:
        raise RateLimitConfigError("%s must be <requests>/<seconds>" % name)
    try:
        requests = int(parts[0].strip())
        seconds = float(parts[1].strip())
    except ValueError:
        raise RateLimitConfigError("%s must be <requests>/<seconds>" % name) from None
    if requests < 0:
        raise RateLimitConfigError("%s must not be negative" % name)
    if not seconds > 0:
        raise RateLimitConfigError("%s must have a window above zero seconds" % name)
    return requests, seconds


def limits_from_env(environ=None):
    """Every configured budget, keyed by (dimension, budget)."""
    environ = os.environ if environ is None else environ
    values = {}
    for dimension, budget in DEFAULT_LIMITS:
        name = env_name(dimension, budget)
        raw = environ.get(name)
        if raw is None or not str(raw).strip():
            continue
        values[(dimension, budget)] = parse_limit(str(raw).strip(), name)
    return values


def address_key(address):
    """The counter key of a client address: a digest, never the address."""
    return hashlib.sha256(("aerion-rate-limit:" + str(address or "")).encode("utf-8")).hexdigest()


def subject_key(dimension, subject):
    """What a budget of one dimension is counted against."""
    if dimension == "ip":
        return address_key(subject)
    return str(subject or "")


def classify(path, method, authorization=""):
    """The budget class a request's path belongs to.

    The class is a fixed vocabulary of the node's own route classes. A caller
    cannot choose it: it is read from the path, the method and whether the
    request offered a pairing token. Where a route is charged is the service's
    business: a path the node does not serve is charged the node-wide budget
    and nothing else.
    """
    path = str(path or "")
    if path.startswith("/api/auth/github/"):
        return "auth"
    if path == "/api/admin" or path.startswith("/api/admin/"):
        return "operator"
    if path == "/api/reports":
        return "report"
    if path == "/api/sync/merge":
        return "sync_merge"
    if path.startswith("/api/sync/") and (str(authorization or "").startswith("Bearer aer1p_")
                                          or path.startswith("/api/sync/peers")):
        return "sync_peer"
    return "read" if str(method or "GET").upper() == "GET" else "write"


def _retry_after(oldest, window, now):
    """Whole seconds until the oldest hit of a full window has slid out."""
    if oldest is None:
        return max(1, int(math.ceil(window)))
    return max(1, int(math.ceil(float(oldest) + window - now)))


class RateLimits:
    """Two dimensions of sliding-window budgets, counted in the control database.

    `db` is the control database's connection, in autocommit mode, and `lock`
    the lock its writers share; both are `None` on a node without the identity
    layer, where the counters stay in the process.
    """

    def __init__(self, db=None, lock=None, clock=None, limits=None, environ=None):
        self.db = db
        self.lock = lock or threading.RLock()
        self.clock = clock or time.time
        self.limits = dict(DEFAULT_LIMITS)
        self.limits.update(limits_from_env(environ))
        if limits:
            self.limits.update(limits)
        self._memory = {}
        self._swept_at = None
        if self.db is not None:
            with self.lock:
                self.db.executescript(SCHEMA_SQL)

    # ------------------------------------------------------------- budgets
    def budget(self, dimension, budget):
        """(requests, seconds) of one budget; (0, 0.0) when it is not one this node has."""
        return self.limits.get((dimension, budget), (0, 0.0))

    def enforced(self):
        """Every budget this node actually counts, in a stable order."""
        return sorted(key for key, (requests, window) in self.limits.items() if requests > 0 and window > 0)

    def _longest_window(self):
        windows = [window for requests, window in self.limits.values() if requests > 0 and window > 0]
        return max(windows) if windows else 60.0

    # --------------------------------------------------------------- spend
    def spend(self, dimension, budget, subject):
        """Count one request against a budget.

        Returns None when the request may proceed, and raises `RateLimitError`
        when the budget is spent. A budget that is not enforced counts nothing
        and writes nothing.
        """
        requests, window = self.budget(dimension, budget)
        if requests <= 0 or window <= 0:
            return
        key = (dimension, budget, subject_key(dimension, subject))
        now = self.clock()
        retry = self._spend_stored(key, requests, window, now) if self.db is not None \
            else self._spend_memory(key, requests, window, now)
        if retry is not None:
            raise RateLimitError("Too many requests", dimension, budget, retry)

    def _spend_stored(self, key, requests, window, now):
        dimension, budget, subject = key
        cutoff = now - window
        with self.lock:
            self.db.execute("BEGIN IMMEDIATE")
            try:
                # The key's own expired rows go first, so the count below is
                # the window and nothing older.
                self.db.execute(
                    "DELETE FROM rate_limit_hits WHERE dimension=? AND budget=? AND subject=? AND at<=?",
                    (dimension, budget, subject, cutoff))
                row = self.db.execute(
                    "SELECT COUNT(*), MIN(at) FROM rate_limit_hits "
                    "WHERE dimension=? AND budget=? AND subject=? AND at>?",
                    (dimension, budget, subject, cutoff)).fetchone()
                if int(row[0]) >= requests:
                    # Nothing is written for a refusal: a caller who keeps
                    # trying cannot push the window further away.
                    self.db.execute("ROLLBACK")
                    return _retry_after(row[1], window, now)
                self.db.execute(
                    "INSERT INTO rate_limit_hits(dimension,budget,subject,at) VALUES(?,?,?,?)",
                    (dimension, budget, subject, now))
                self.db.execute("COMMIT")
            except BaseException:
                with contextlib.suppress(sqlite3.Error):
                    self.db.execute("ROLLBACK")
                raise
        self._sweep(now)
        return None

    def _spend_memory(self, key, requests, window, now):
        cutoff = now - window
        with self.lock:
            hits = self._memory.setdefault(key, collections.deque())
            while hits and hits[0] <= cutoff:
                hits.popleft()
            if len(hits) >= requests:
                return _retry_after(hits[0], window, now)
            hits.append(now)
        self._sweep(now)
        return None

    # --------------------------------------------------------------- sweep
    def _sweep(self, now):
        """Drop what no window can still use. At most once per sweep interval.

        The only index leads with the key, so this scans the table rather than
        seeking: it holds at most one row per request a budget allowed inside
        the longest window, and the scan runs once a minute. A second index on
        `at` would make every spend write a third page instead of two.
        """
        if self._swept_at is not None and now - self._swept_at < SWEEP_INTERVAL:
            return
        self._swept_at = now
        cutoff = now - self._longest_window()
        with self.lock:
            if self.db is not None:
                self.db.execute("DELETE FROM rate_limit_hits WHERE at<=?", (cutoff,))
                return
            for key in list(self._memory):
                hits = self._memory[key]
                while hits and hits[0] <= cutoff:
                    hits.popleft()
                if not hits:
                    del self._memory[key]
