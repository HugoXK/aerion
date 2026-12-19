"""Structured, privacy-bounded operational logs.

Every line is JSON. Only an allow-list of scalar fields is emitted, so a
caller cannot accidentally write a ledger row, a note, a token or a research
brief into the log. Telemetry is off by default: nothing leaves the process.
"""

import json
import sys
import time

ALLOWED = frozenset({
    "event", "status", "stage", "route", "method", "code", "durationMs", "requestId",
    "schema", "migrations", "port", "host", "version",
    "operator", "failedAttempts", "threshold", "source",
})
MAX_VALUE = 80


def _clean(fields):
    clean = {}
    for key, value in fields.items():
        if key not in ALLOWED:
            continue
        if isinstance(value, bool):
            clean[key] = value
        elif isinstance(value, (int, float)):
            clean[key] = value
        elif isinstance(value, str):
            clean[key] = value[:MAX_VALUE]
        else:
            clean[key] = str(value)[:MAX_VALUE]
    return clean


def emit(event, stream=None, clock=time.time, **fields):
    record = {"ts": round(clock(), 3), **_clean(dict(fields, event=event))}
    (stream or sys.stdout).write(json.dumps(record, ensure_ascii=False, sort_keys=True) + "\n")
    (stream or sys.stdout).flush()
    return record
