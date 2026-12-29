"""A bounded history of the node's request metrics, and the verdict on its targets.

`metrics.py` counts since the process started and keeps nothing. This module
keeps what it counted, one harvested interval at a time, in a ring that is
bounded by a count and by a byte cap and that survives a restart, so an
operator can ask about a window instead of about "since the last restart".

What is stored is the node's own arithmetic and nothing else: a request count,
five status classes, seventeen latency buckets, a total and a maximum, for the
API group and for the whole node, under one stamp — the moment the interval was
harvested. No route label, no workspace id, no member id, no path, no stamp of
any request. A line that is not exactly that shape, or whose classes and
buckets do not add up to its count, is skipped when the file is read; a file
that cannot be read or written leaves the ring in memory and says so, and the
node keeps serving.

A window is answered from the ring alone, so the answer names the span it
covers: `from`, `to`, the intervals it merged, whether the ring reached back to
the start of the window, and how stale the newest interval is. The verdict
compares the API group with the two targets the node can measure itself
(`docs/PRODUCT.md` §8, `docs/SLO.md`): p95 latency and the 5xx rate. It is
`met` only when both hold over at least the configured minimum sample; `unmet`
names the target that failed with the measured value and its denominator;
`unknown` when the window holds no request or too few — never a zero, and never
a rate without a denominator.

Python standard library only.
"""

import datetime as dt
import json
import math
import os
import threading
import time

import metrics as counters

FORMAT = 1
FILE_NAME = "metrics-history.jsonl"
GROUPS = ("api", "total")

DEFAULT_INTERVAL = 300.0
DEFAULT_MAX_INTERVALS = 2016          # seven days of five-minute intervals
DEFAULT_MAX_BYTES = 2 * 1024 * 1024
MIN_MAX_BYTES = 64 * 1024
DEFAULT_MIN_SAMPLES = 100

# The two targets of docs/PRODUCT.md §8 that the node can measure itself. The
# third, restore success, belongs to the backup check and is not redefined here.
TARGET_P95_MS = 300
TARGET_ERROR_RATE = 0.01

MAX_WINDOW = 10 * 365 * 24 * 3600
# A file larger than the cap is read from its tail, at most this many caps deep,
# so a hand-grown file cannot be loaded whole.
READ_FACTOR = 4


def _whole(environment, name, default, minimum):
    raw = (environment.get(name) or "").strip()
    if not raw:
        return default
    try:
        value = int(raw)
    except ValueError:
        raise SystemExit("%s must be a whole number" % name)
    if value < minimum:
        raise SystemExit("%s must be at least %d" % (name, minimum))
    return value


def _seconds(environment, name, default, minimum):
    raw = (environment.get(name) or "").strip()
    if not raw:
        return default
    try:
        value = float(raw)
    except ValueError:
        raise SystemExit("%s must be a number of seconds" % name)
    if not math.isfinite(value) or value < minimum:
        raise SystemExit("%s must be at least %g seconds" % (name, minimum))
    return value


def _iso(epoch):
    return dt.datetime.fromtimestamp(epoch, dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _valid_interval(data):
    """Whether a stored line is one this module wrote."""
    if not isinstance(data, dict) or sorted(data) != ["api", "t", "total", "v"]:
        return False
    version = data["v"]
    if isinstance(version, bool) or version != FORMAT:
        return False
    stamp = data["t"]
    if not (isinstance(stamp, int) and not isinstance(stamp, bool) and stamp > 0):
        return False
    return all(counters.valid_group(data[key]) for key in GROUPS)


def parse_window(raw, resolution):
    """The window an operator asked for, or the reason it cannot be answered.

    A window shorter than the interval this node harvests is refused rather
    than answered from a coarser span than the caller asked about.
    """
    text = (raw or "").strip()
    if not text:
        return None, None
    try:
        seconds = int(text)
    except ValueError:
        return None, "window must be a whole number of seconds"
    if seconds > MAX_WINDOW:
        return None, "window must not be longer than %d seconds" % MAX_WINDOW
    if seconds < resolution:
        return None, "window must be at least %g seconds, the interval this node harvests" % resolution
    return seconds, None


def judge(summary, min_samples=DEFAULT_MIN_SAMPLES):
    """The verdict on one window's API group.

    `met` needs both targets over at least `min_samples` requests; `unmet`
    names every target that failed with its measured value and the denominator
    it was measured over; anything else is `unknown` and says why. A rate is
    never reported without the count it came from.
    """
    requests = summary["requests"]
    if not requests:
        return {"state": "unknown", "reason": "no_requests", "failed": [],
                "denominator": 0, "minSamples": min_samples}
    if requests < min_samples:
        return {"state": "unknown", "reason": "insufficient_samples", "failed": [],
                "denominator": requests, "minSamples": min_samples}
    failed = []
    if summary["p95Ms"] > TARGET_P95_MS:
        failed.append({"target": "p95Ms", "limit": TARGET_P95_MS, "measured": summary["p95Ms"],
                       "denominator": requests})
    if summary["errorRate"] >= TARGET_ERROR_RATE:
        failed.append({"target": "errorRate", "limit": TARGET_ERROR_RATE, "measured": summary["errorRate"],
                       "denominator": requests})
    return {"state": "unmet" if failed else "met",
            "reason": "target_not_met" if failed else None,
            "failed": failed, "denominator": requests, "minSamples": min_samples}


class MetricsHistory:
    """A bounded ring of harvested intervals, in memory and mirrored on disk.

    The ring is the record; the file is a mirror of it. Every append trims the
    ring to both bounds and then rewrites the file, so the file never exceeds
    the configured count or byte cap — at the cost of one rewrite of at most
    `max_bytes` per interval. A write that fails leaves the ring in memory and
    reports `persisted: false` with a reason code; it never raises into the
    node's request path.
    """

    def __init__(self, path=None, interval=DEFAULT_INTERVAL, max_intervals=DEFAULT_MAX_INTERVALS,
                 max_bytes=DEFAULT_MAX_BYTES, min_samples=DEFAULT_MIN_SAMPLES, clock=time.time):
        if max_intervals < 1:
            raise ValueError("max_intervals must be at least 1")
        if max_bytes < MIN_MAX_BYTES:
            raise ValueError("max_bytes must be at least %d" % MIN_MAX_BYTES)
        if not (interval > 0):
            raise ValueError("interval must be positive")
        if min_samples < 1:
            raise ValueError("min_samples must be at least 1")
        self.path = path
        self.interval = float(interval)
        self.max_intervals = int(max_intervals)
        self.max_bytes = int(max_bytes)
        self.min_samples = int(min_samples)
        self._clock = clock
        self._lock = threading.Lock()
        self._ring = []                 # (interval, serialised line), oldest first
        self._bytes = 0
        self.dropped = 0
        self.skipped = 0
        self.persisted = path is not None
        self.reason = None if path is not None else "no_path"
        self._load()

    @classmethod
    def from_env(cls, database, environment=None):
        """The history this node's environment asks for.

        A value the node cannot use is a refusal before the database is
        opened, not a half-configured node.
        """
        env = os.environ if environment is None else environment
        interval = _seconds(env, "AERION_METRICS_INTERVAL", DEFAULT_INTERVAL, 1.0)
        max_intervals = _whole(env, "AERION_METRICS_HISTORY_INTERVALS", DEFAULT_MAX_INTERVALS, 1)
        max_bytes = _whole(env, "AERION_METRICS_HISTORY_BYTES", DEFAULT_MAX_BYTES, MIN_MAX_BYTES)
        min_samples = _whole(env, "AERION_SLO_MIN_SAMPLES", DEFAULT_MIN_SAMPLES, 1)
        path = (env.get("AERION_METRICS_HISTORY_FILE") or "").strip()
        if not path:
            if not database or database == ":memory:":
                path = None
            else:
                path = os.path.join(os.path.dirname(os.path.abspath(database)), FILE_NAME)
        if (env.get("AERION_METRICS_HISTORY") or "").strip().lower() in ("0", "off", "false", "no"):
            path = None
        return cls(path=path, interval=interval, max_intervals=max_intervals,
                   max_bytes=max_bytes, min_samples=min_samples)

    # -- the ring -----------------------------------------------------------

    def _append_locked(self, data):
        line = json.dumps(data, separators=(",", ":"), sort_keys=True)
        self._ring.append((data, line))
        self._bytes += len(line) + 1

    def _trim_locked(self):
        # The ring may empty itself: a single line larger than the byte cap is
        # dropped rather than kept above the cap.
        while self._ring and (len(self._ring) > self.max_intervals or self._bytes > self.max_bytes):
            _, line = self._ring.pop(0)
            self._bytes -= len(line) + 1
            self.dropped += 1

    def _write_locked(self):
        if self.path is None:
            return
        payload = "".join(line + "\n" for _, line in self._ring)
        scratch = "%s.tmp-%s" % (self.path, os.urandom(6).hex())
        try:
            directory = os.path.dirname(self.path)
            if directory:
                os.makedirs(directory, exist_ok=True)
            # 0600 from its first byte, complete before it has its final name.
            with os.fdopen(os.open(scratch, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600),
                           "w", encoding="utf-8") as out:
                out.write(payload)
                out.flush()
                os.fsync(out.fileno())
            os.replace(scratch, self.path)
        except OSError:
            self.persisted = False
            self.reason = "write_failed"
            try:
                os.unlink(scratch)
            except OSError:
                pass
            return
        self.persisted = True
        self.reason = None

    def _load(self):
        if self.path is None:
            return
        try:
            with open(self.path, "rb") as handle:
                handle.seek(0, os.SEEK_END)
                size = handle.tell()
                handle.seek(max(0, size - READ_FACTOR * self.max_bytes))
                raw = handle.read()
        except FileNotFoundError:
            return
        except OSError:
            self.persisted = False
            self.reason = "unreadable"
            return
        lines = raw.decode("utf-8", "replace").split("\n")
        if size > len(raw):
            lines.pop(0)                # the tail began inside a line
        for line in lines:
            text = line.strip()
            if not text:
                continue
            try:
                data = json.loads(text)
            except ValueError:
                self.skipped += 1
                continue
            if not _valid_interval(data):
                self.skipped += 1
                continue
            self._append_locked(data)
        self._trim_locked()
        # Any difference from the file's own size means a line was skipped, a
        # line was trimmed or the file was written by something else: rewrite
        # it so what is on disk is exactly the ring.
        if self._bytes != size:
            self._write_locked()

    # -- writing ------------------------------------------------------------

    def append(self, groups, at=None):
        """One harvested interval. Bounded by count and by bytes; best effort on disk."""
        if not isinstance(groups, dict) or sorted(groups) != sorted(GROUPS):
            raise ValueError("an interval must carry the api group and the whole node's group")
        moment = int(self._clock() if at is None else at)
        data = {"v": FORMAT, "t": moment, "api": groups["api"], "total": groups["total"]}
        if not _valid_interval(data):
            raise ValueError("an interval that is not the node's own arithmetic is refused")
        with self._lock:
            self._append_locked(data)
            if len(self._ring) > 1 and self._ring[-2][0]["t"] > moment:
                self._ring.sort(key=lambda item: item[0]["t"])
            self._trim_locked()
            self._write_locked()
        return data

    # -- reading ------------------------------------------------------------

    def default_window(self):
        """The window an operator gets without asking for one: the whole ring."""
        return int(min(MAX_WINDOW, self.max_intervals * self.interval))

    def state(self):
        with self._lock:
            return self._state_locked()

    def _state_locked(self):
        return {
            "persisted": self.persisted,
            "reason": self.reason,
            "intervals": len(self._ring),
            "bytes": self._bytes,
            "maxIntervals": self.max_intervals,
            "maxBytes": self.max_bytes,
            "intervalSeconds": self.interval,
            "dropped": self.dropped,
            "skipped": self.skipped,
        }

    def report(self, seconds):
        """One window, its coverage, its two groups and the verdict.

        The window is the intervals the ring holds inside it, so the answer
        always names the span it actually covers instead of the span that was
        asked for.
        """
        now = self._clock()
        cutoff = now - seconds
        with self._lock:
            selected = [data for data, _ in self._ring if data["t"] > cutoff]
            state = self._state_locked()
        api = counters.summarize(counters.merge_intervals([data["api"] for data in selected]))
        total = counters.summarize(counters.merge_intervals([data["total"] for data in selected]))
        if selected:
            first = min(data["t"] for data in selected)
            last = max(data["t"] for data in selected)
            start = first - self.interval
            covered = round(max(0.0, min(float(seconds), now - start)), 3)
            complete = start <= cutoff
            stale = round(max(0.0, now - last), 3)
        else:
            first = last = None
            covered, complete, stale = 0.0, False, None
        return {
            "generatedAt": _iso(now),
            "window": {
                "requestedSeconds": seconds,
                "resolutionSeconds": self.interval,
                "from": _iso(first - self.interval) if first is not None else None,
                "to": _iso(last) if last is not None else None,
                "intervals": len(selected),
                "coveredSeconds": covered,
                "complete": complete,
                "staleSeconds": stale,
            },
            "api": api,
            "total": total,
            "targets": {"p95Ms": TARGET_P95_MS, "errorRate": TARGET_ERROR_RATE,
                        "minSamples": self.min_samples},
            "verdict": judge(api, self.min_samples),
            "history": state,
        }
