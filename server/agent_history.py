"""Persistent, owner-only event history for the agent boundary.

Author: HugoXK. Python standard library only.

The history stores what the agent did and why: every allow-list decision, every
tool call, approval requests, decisions and refusals, failure reasons and the
bounded output of a configured local model. It never stores the raw ledger: a
payload is reduced to the keys its event kind allows and to bounded text, lists
and nesting before it is written. Rows belong to one tenant (``local`` on a
personal node), are read only through this store, are never exported, synced or
published, and are kept until the owner deletes them.
"""
import json
import math
import time

LOCAL_TENANT = "local"

MAX_TEXT = 500
MAX_ITEMS = 20
MAX_DEPTH = 3
MAX_PAYLOAD_BYTES = 16384

# Payload keys each event kind may carry. A key that is not listed here is
# dropped before the row is written, so a caller cannot store a ledger by accident.
EVENT_KINDS = {
    "allowlist.decision": frozenset(("tool", "kind", "allowed", "reason")),
    "tool.call": frozenset(("tool", "kind", "decision", "ok", "durationMs", "outcome",
                            "reused", "error", "idempotencyKey")),
    "approval.requested": frozenset(("approvalId", "action", "kind", "contentHash")),
    "approval.decided": frozenset(("approvalId", "action", "approved", "note")),
    "approval.consumed": frozenset(("approvalId", "action", "contentHash", "idempotencyKey")),
    "approval.refused": frozenset(("approvalId", "action", "reason", "contentHash")),
    "failure": frozenset(("code", "message", "stage", "retryable", "tool")),
    "model.output": frozenset(("model", "endpoint", "output", "ok", "reason", "durationMs", "steps",
                                "briefChars", "toolCount")),
}

AGENT_HISTORY_SCHEMA = (
    "CREATE TABLE IF NOT EXISTS agent_events("
    "id INTEGER PRIMARY KEY AUTOINCREMENT,tenant TEXT NOT NULL,run_id TEXT NOT NULL,"
    "kind TEXT NOT NULL,payload TEXT NOT NULL,created TEXT NOT NULL)",
    "CREATE INDEX IF NOT EXISTS agent_events_run ON agent_events(tenant,run_id,id)",
    "CREATE TABLE IF NOT EXISTS agent_approvals("
    "id TEXT PRIMARY KEY,tenant TEXT NOT NULL,run_id TEXT NOT NULL,action TEXT NOT NULL,"
    "kind TEXT NOT NULL,content_hash TEXT NOT NULL,decided INTEGER NOT NULL DEFAULT 0,"
    "approved INTEGER NOT NULL DEFAULT 0,note TEXT NOT NULL DEFAULT '',"
    "created TEXT NOT NULL,decided_at TEXT,used_at TEXT,used_key TEXT NOT NULL DEFAULT '')",
    "CREATE INDEX IF NOT EXISTS agent_approvals_run ON agent_approvals(tenant,run_id,action)",
)


class HistoryError(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def _text(value, limit=MAX_TEXT):
    text = str(value)
    return "".join(ch if ch >= " " else " " for ch in text)[:limit]


def run_key(run_id):
    """The bounded form a run id is stored and matched under."""
    return _text(run_id, 80)


def _bound(value, depth=0, text_limit=MAX_TEXT, max_items=MAX_ITEMS):
    """Reduce any value to bounded JSON: finite numbers, short text, short lists."""
    if value is None or isinstance(value, (bool, int)):
        return value
    if isinstance(value, float):
        return value if math.isfinite(value) else None
    if isinstance(value, str):
        return _text(value, text_limit)
    if isinstance(value, dict):
        if depth >= MAX_DEPTH:
            return {"truncated": True}
        keys = sorted(value, key=str)
        clean = {_text(key, 80): _bound(value[key], depth + 1, text_limit, max_items)
                 for key in keys[:max_items]}
        if len(keys) > max_items:
            clean["truncated"] = True
        return clean
    if isinstance(value, (list, tuple)):
        if depth >= MAX_DEPTH:
            return {"items": [], "truncated": True}
        items = [_bound(item, depth + 1, text_limit, max_items) for item in value[:max_items]]
        if len(value) > max_items:
            return {"items": items, "truncated": True}
        return items
    return _text(value, text_limit)


def sanitize(kind, payload):
    """Return the JSON text stored for ``payload`` of ``kind``.

    Unknown kinds and non-mapping payloads are refused. A payload that is still
    too large after the normal bounds is bounded a second time with tighter
    limits; one that is still too large is refused rather than stored whole.
    """
    allowed = EVENT_KINDS.get(kind)
    if allowed is None:
        raise HistoryError("unknown_kind", "event kind %s is not recorded" % kind)
    if not isinstance(payload, dict):
        raise HistoryError("invalid_payload", "an event payload must be a mapping")
    clean = {key: _bound(payload[key]) for key in sorted(allowed) if key in payload}
    body = json.dumps(clean, ensure_ascii=False, sort_keys=True)
    if len(body.encode("utf-8")) > MAX_PAYLOAD_BYTES:
        clean = {key: _bound(payload[key], text_limit=200, max_items=5)
                 for key in sorted(allowed) if key in payload}
        body = json.dumps(clean, ensure_ascii=False, sort_keys=True)
        if len(body.encode("utf-8")) > MAX_PAYLOAD_BYTES:
            raise HistoryError("payload_too_large", "the event payload exceeds %d bytes" % MAX_PAYLOAD_BYTES)
    return body


def _rows(cursor):
    names = [column[0] for column in cursor.description]
    return [dict(zip(names, row)) for row in cursor.fetchall()]


def _stamp():
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


class AgentHistory:
    """Tenant-scoped event history backed by the node's SQLite database.

    ``db`` and ``lock`` are the node's connection and its re-entrant lock, the
    same ones every other additive table uses. Reads and deletes always filter
    on the tenant, so one tenant can never see or remove another's rows.
    """

    def __init__(self, db, lock, tenant=LOCAL_TENANT, clock=None):
        self.db = db
        self.lock = lock
        self.tenant = _text(tenant, 80)
        self.clock = clock or _stamp

    def ensure_schema(self):
        with self.lock:
            for statement in AGENT_HISTORY_SCHEMA:
                self.db.execute(statement)

    def record(self, run_id, kind, payload):
        """Write one event and return the stored row as a mapping."""
        with self.lock:
            return self.record_locked(run_id, kind, payload)

    def record_locked(self, run_id, kind, payload):
        """Write one event while the caller already holds the lock (and maybe a transaction)."""
        body = sanitize(kind, payload)
        run_id = run_key(run_id)
        stamp = self.clock()
        cursor = self.db.execute(
            "INSERT INTO agent_events(tenant,run_id,kind,payload,created) VALUES(?,?,?,?,?)",
            (self.tenant, run_id, kind, body, stamp))
        return {"id": cursor.lastrowid, "runId": run_id, "kind": kind,
                "payload": json.loads(body), "created": stamp}

    def events(self, run_id, limit=200, offset=0):
        """Return one page of a run's events, oldest first."""
        limit = max(1, min(int(limit), 1000))
        offset = max(0, int(offset))
        with self.lock:
            cursor = self.db.execute(
                "SELECT id,run_id,kind,payload,created FROM agent_events "
                "WHERE tenant=? AND run_id=? ORDER BY id LIMIT ? OFFSET ?",
                (self.tenant, run_key(run_id), limit, offset))
            rows = _rows(cursor)
        for row in rows:
            row["runId"] = row.pop("run_id")
            row["payload"] = json.loads(row["payload"])
        return rows

    def count(self, run_id):
        with self.lock:
            row = self.db.execute("SELECT COUNT(*) AS n FROM agent_events WHERE tenant=? AND run_id=?",
                                  (self.tenant, run_key(run_id))).fetchone()
        return int(row[0])

    def delete(self, run_id):
        """Delete one run's events and approval records; return the rows removed."""
        with self.lock:
            return self.delete_locked(run_id)

    def delete_locked(self, run_id):
        """Delete one run's rows while the caller holds the lock; the caller commits."""
        run_id = run_key(run_id)
        events = self.db.execute("DELETE FROM agent_events WHERE tenant=? AND run_id=?",
                                 (self.tenant, run_id)).rowcount
        approvals = self.db.execute("DELETE FROM agent_approvals WHERE tenant=? AND run_id=?",
                                    (self.tenant, run_id)).rowcount
        return {"events": max(0, events), "approvals": max(0, approvals)}

    def delete_all(self):
        """Delete every event and approval record of this tenant (owner action)."""
        with self.lock:
            return self.delete_all_locked()

    def delete_all_locked(self):
        """Delete this tenant's rows while the caller holds the lock; the caller commits."""
        events = self.db.execute("DELETE FROM agent_events WHERE tenant=?", (self.tenant,)).rowcount
        approvals = self.db.execute("DELETE FROM agent_approvals WHERE tenant=?", (self.tenant,)).rowcount
        return {"events": max(0, events), "approvals": max(0, approvals)}
