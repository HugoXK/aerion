"""Request metrics for the operator: counts and latency buckets, in memory.

Nothing here is a traveller's data. A route label is `/api` followed by at most
three words of the node's own route tree, so a workspace id, a member id, a
name or any other string a caller made up ends the label instead of entering
it; a status class is one of 2xx/3xx/4xx/5xx, and a duration lands in one of
seventeen fixed buckets. The table of labels therefore cannot grow past the
routes the node has, however many requests it serves and however long it runs,
and the counters of a running process are lost when it stops. `metrics_history`
keeps what this module counted, one harvested interval at a time, in a ring
that is bounded on disk; nothing here writes a file.

A percentile is the upper bound of the bucket that contains it, so it is never
smaller than the true value; the last bucket is open, and its upper bound is
the largest duration observed. A node that has answered nothing reports no
rate and no percentile rather than a zero.

`record` adds to the counters since the process started and to the interval
since the last harvest, so a harvest takes the interval and resets it without
touching what `snapshot` answers.

Python standard library only.
"""

import math
import threading
import time

# Upper bounds in milliseconds; the bucket after the last bound is open.
BUCKET_MS = (5, 10, 25, 50, 100, 150, 200, 250, 300, 400, 500, 750, 1000, 1500, 2500, 5000)
CLASSES = ("2xx", "3xx", "4xx", "5xx", "other")
MAX_SEGMENTS = 3        # words after `/api` in a label
OTHER = "other"
STATIC = "static"
PROBES = ("/healthz", "/readyz")
RESERVED = (OTHER, STATIC)

# The node's own routes, as a tree of words, read from the route literals and
# the path comparisons in server/service.py and server/github_auth.py. A path
# that is not in this tree is counted under the longest prefix that is, so a
# route added later is counted under its parent until it is added here.
ROUTES = {
    "admin": {"audit": {}, "metrics": {"acceptance": {}, "history": {}}, "overview": {}, "provider-cost": {},
              "reports": {}, "workspaces": {}},
    "agent": {"history": {"delete": {}}},
    "audit": {"export": {}},
    "auth": {"github": {"callback": {}, "start": {}}},
    "backup": {},
    "billing": {"budget": {}, "invoices": {}, "key": {"revoke": {}}, "plans": {}, "provider": {"events": {}},
                "statements": {}, "status": {}, "subscription": {"cancel": {}}},
    "flights": {"lookup": {}, "review": {}, "search": {}},
    "capture": {"extract": {}, "preview": {}},
    "circle": {"blocks": {}, "follows": {"import": {}, "request": {}}, "identity": {}, "moderation": {},
               "passport": {"publish": {}, "revoke": {}, "rotate": {}},
               "passports": {"delist": {}, "import": {}}, "reports": {},
               "shares": {"import": {}}, "status": {}, "trips": {}, "twins": {}},
    "coverage": {},
    "domain": {},
    "entities": {},
    "identity": {},
    "import": {"artefacts": {}},
    "intelligence": {"aircraft": {}, "airline": {}, "airport": {}, "atlas": {}},
    "next": {"session-check": {}},
    "observations": {"coverage": {}, "metrics": {}, "months": {}},
    "plan": {},
    "previous": {},
    "profile": {"publish": {}, "snapshot": {}},
    "research": {"draft": {}},
    "reports": {},
    "restore": {},
    "sentinel": {"notifications": {}, "push": {"key": {}, "subscriptions": {}}, "settings": {}, "watches": {}},
    "session": {"accept": {}, "claim": {}, "identity": {"github": {}}, "leave": {}, "logout": {}, "reenter": {},
                "rotate": {}, "switch": {}},
    "state": {},
    "sync": {"changes": {}, "conflicts": {}, "merge": {}, "peers": {}, "status": {}},
    "temporal": {},
    "tools": {"enable": {}, "revoke": {}},
    "uploads": {},
    "workspaces": {"import": {}},
}


def _labels(node, prefix, depth):
    for word, child in node.items():
        label = prefix + "/" + word
        yield label
        if depth < MAX_SEGMENTS:
            yield from _labels(child, label, depth + 1)


# Every label this module can produce: the routes, the two probes and the two
# words that stand for everything else. Nothing else is ever stored.
ROUTE_LABELS = frozenset(("/api",) + tuple(_labels(ROUTES, "/api", 1)))
KNOWN_LABELS = frozenset(RESERVED + PROBES + tuple(ROUTE_LABELS))


def route_label(path):
    """The label a request is counted under: a route the node has, never an id.

    `/api/admin/workspaces/ws_…/suspend` is counted as `/api/admin/workspaces`:
    the walk follows the route tree and stops at the first segment that is not
    a word of the route it is on. Everything that is not an API route or a probe
    is `static`.
    """
    parts = [part for part in str(path or "").split("/") if part]
    if not parts:
        return STATIC
    if len(parts) == 1 and "/" + parts[0] in PROBES:
        return "/" + parts[0]
    if parts[0] != "api":
        return STATIC
    label, node = "/api", ROUTES
    for part in parts[1:1 + MAX_SEGMENTS]:
        if part not in node:
            break
        node = node[part]
        label += "/" + part
    return label


def status_class(status):
    try:
        code = int(status)
    except (TypeError, ValueError):
        return "other"
    return "%dxx" % (code // 100) if 100 <= code <= 599 else "other"


def _count(value):
    return isinstance(value, int) and not isinstance(value, bool) and value >= 0


def valid_group(group):
    """Whether a stored group is one this module could have produced.

    The check is arithmetic as well as structural: the status classes and the
    latency buckets must both add up to the request count, so a line that was
    truncated or edited is refused instead of entering a window as a smaller
    number than the node measured.
    """
    if not isinstance(group, dict) or sorted(group) != ["buckets", "classes", "maxMs", "requests", "totalMs"]:
        return False
    if not _count(group["requests"]):
        return False
    classes = group["classes"]
    if not isinstance(classes, dict) or sorted(classes) != sorted(CLASSES):
        return False
    if not all(_count(value) for value in classes.values()):
        return False
    buckets = group["buckets"]
    if not isinstance(buckets, list) or len(buckets) != len(BUCKET_MS) + 1 or not all(_count(v) for v in buckets):
        return False
    for name in ("totalMs", "maxMs"):
        value = group[name]
        if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or value < 0:
            return False
    return sum(classes.values()) == group["requests"] and sum(buckets) == group["requests"]


class _Route:
    __slots__ = ("requests", "classes", "total_ms", "max_ms", "buckets")

    def __init__(self):
        self.requests = 0
        self.classes = dict.fromkeys(CLASSES, 0)
        self.total_ms = 0.0
        self.max_ms = 0.0
        self.buckets = [0] * (len(BUCKET_MS) + 1)

    def add(self, klass, duration):
        self.requests += 1
        self.classes[klass] += 1
        self.total_ms += duration
        if duration > self.max_ms:
            self.max_ms = duration
        index = 0
        while index < len(BUCKET_MS) and duration > BUCKET_MS[index]:
            index += 1
        self.buckets[index] += 1

    def merge(self, other):
        self.requests += other.requests
        for klass, count in other.classes.items():
            self.classes[klass] += count
        self.total_ms += other.total_ms
        self.max_ms = max(self.max_ms, other.max_ms)
        for index, count in enumerate(other.buckets):
            self.buckets[index] += count

    def percentile(self, fraction):
        if not self.requests:
            return None
        target = max(1, math.ceil(fraction * self.requests))
        seen = 0
        for index, count in enumerate(self.buckets):
            seen += count
            if seen >= target:
                return BUCKET_MS[index] if index < len(BUCKET_MS) else round(self.max_ms, 1)
        return round(self.max_ms, 1)

    def row(self, label):
        return {
            "route": label,
            "requests": self.requests,
            "byStatusClass": dict(self.classes),
            "errors": self.classes["5xx"],
            "p50Ms": self.percentile(0.50),
            "p95Ms": self.percentile(0.95),
            "maxMs": round(self.max_ms, 1) if self.requests else None,
            "meanMs": round(self.total_ms / self.requests, 1) if self.requests else None,
        }

    def interval(self):
        """The group as plain data for the history file: counts, never a label."""
        return {
            "requests": self.requests,
            "classes": dict(self.classes),
            "totalMs": round(self.total_ms, 3),
            "maxMs": round(self.max_ms, 3),
            "buckets": list(self.buckets),
        }

    @classmethod
    def from_interval(cls, group):
        """A group read back from the history file; `valid_group` has checked it."""
        route = cls()
        route.requests = group["requests"]
        route.classes = dict(group["classes"])
        route.total_ms = float(group["totalMs"])
        route.max_ms = float(group["maxMs"])
        route.buckets = list(group["buckets"])
        return route


def _group(rows):
    """Several route rows as one: the same fields, the same bucket arithmetic."""
    merged = _Route()
    for row in rows:
        merged.merge(row)
    return merged


def merge_intervals(groups):
    """Several stored groups as one, with this module's bucket arithmetic."""
    merged = _Route()
    for group in groups:
        merged.merge(_Route.from_interval(group))
    return merged


def summarize(route):
    """One merged group as the operator's fields: no route name, and a rate
    only when it has a denominator."""
    row = route.row(None)
    row.pop("route")
    row["errorRate"] = round(row["errors"] / row["requests"], 5) if row["requests"] else None
    return row


class Metrics:
    """Counters since the process started, and the interval since the last
    harvest. Thread-safe; a fixed set of labels."""

    def __init__(self, clock=time.monotonic):
        self._clock = clock
        self._started = clock()
        self._lock = threading.Lock()
        self._routes = {}
        self._overflow = 0
        # The interval is aggregate-only: two groups, no label table, so what
        # is harvested is bounded whatever the node served.
        self._interval_api = _Route()
        self._interval_total = _Route()

    def record(self, label, status, duration_ms):
        """One answered request. A label this module cannot produce is `other`."""
        try:
            duration = max(0.0, float(duration_ms))
        except (TypeError, ValueError):
            duration = 0.0
        klass = status_class(status)
        with self._lock:
            if not (isinstance(label, str) and label in KNOWN_LABELS):
                # Counted, never stored: the table holds the node's own labels
                # and nothing a caller of this method passed in.
                self._overflow += 1
                label = OTHER
            route = self._routes.get(label)
            if route is None:
                route = self._routes[label] = _Route()
            route.add(klass, duration)
            self._interval_total.add(klass, duration)
            if label.startswith("/api"):
                self._interval_api.add(klass, duration)

    def pending(self):
        """The interval since the last harvest, read without resetting it."""
        with self._lock:
            return {"api": self._interval_api.interval(), "total": self._interval_total.interval()}

    def harvest(self):
        """The interval since the last harvest, and a reset. Nothing is lost:
        one request is in exactly one of the two intervals."""
        with self._lock:
            api, self._interval_api = self._interval_api, _Route()
            total, self._interval_total = self._interval_total, _Route()
        return {"api": api.interval(), "total": total.interval()}

    def snapshot(self):
        """Everything the operator route answers, and nothing else."""
        with self._lock:
            routes = dict(self._routes)
            overflow = self._overflow
            uptime = self._clock() - self._started
        everything = _group(routes.values())
        api = _group([row for label, row in routes.items() if label.startswith("/api")])
        static = _group([row for label, row in routes.items() if label == STATIC])

        rows = [route.row(label) for label, route in routes.items()]
        rows.sort(key=lambda row: (-row["requests"], row["route"]))
        return {
            "uptimeSeconds": round(uptime, 3),
            "bucketsMs": list(BUCKET_MS),
            "requests": summarize(everything),
            "api": summarize(api),
            "static": summarize(static),
            "routes": rows,
            "labels": len(routes),
            "overflow": overflow,
        }
