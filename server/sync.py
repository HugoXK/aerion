"""Local-first device sync: append-only operations with field-level merges.

Aerion keeps one SQLite database per workspace. This module adds an append-only
operation log next to the ledger so two copies of the same workspace can be
replayed into each other without a server:

* every local save records only the fields that changed;
* a bundle is a plain JSON file of operations since a cursor;
* merging is idempotent (operation ids), last-writer-wins per field with the
  device id as the tie-break, and the losing value is kept as a conflict;
* deletions are tombstones, so a stale bundle cannot resurrect a removed leg;
* flights with the same natural identity are folded onto one entity instead of
  failing the archive's duplicate-key rule.

This is a local workflow boundary, not a hosted replication protocol. Clocks are
wall clocks and there is no server authority; see docs/THREAT_MODEL.md.
"""
import datetime as dt
import hashlib
import json
import re
import secrets
import time
import uuid

from schema_data import SCHEMA
from schema_runtime import SCHEMA_VERSION, flight_key

FORMAT = "aerion-sync-v1"
MAX_OPS = 1000
MAX_FIELDS = len(SCHEMA["flight"]["fields"])
MAX_VALUE = 4096
MAX_BUNDLE_CHARS = 5 * 1024 * 1024
DEVICE = re.compile(r"^dev_[a-f0-9]{32}$")
EPOCH = re.compile(r"^ep_[a-f0-9]{32}$")
OP_ID = re.compile(r"^op_[a-f0-9]{32}$")
PEER_ID = re.compile(r"^peer_[a-f0-9]{32}$")
META_FIELDS = frozenset({"id", "revision", "updatedAt", "createdAt", "mergeLog"})
CONTENT_FIELDS = tuple(key for key in SCHEMA["flight"]["fields"] if key not in META_FIELDS)
FIELD_SET = frozenset(CONTENT_FIELDS)

SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS sync_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sync_ops(
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  op_id TEXT NOT NULL UNIQUE,
  device_id TEXT NOT NULL,
  at TEXT NOT NULL,
  kind TEXT NOT NULL,
  flight_id TEXT NOT NULL,
  flight_key TEXT NOT NULL,
  fields TEXT NOT NULL DEFAULT '{}',
  complete INTEGER NOT NULL DEFAULT 0,
  created TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS sync_ops_seq ON sync_ops(seq);
CREATE TABLE IF NOT EXISTS sync_entities(
  flight_id TEXT PRIMARY KEY,
  flight_key TEXT NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0,
  at TEXT NOT NULL,
  device_id TEXT NOT NULL,
  created TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS sync_entities_key ON sync_entities(flight_key);
CREATE TABLE IF NOT EXISTS sync_fields(
  flight_id TEXT NOT NULL,
  field TEXT NOT NULL,
  value TEXT NOT NULL,
  at TEXT NOT NULL,
  device_id TEXT NOT NULL,
  PRIMARY KEY(flight_id, field)
);
CREATE TABLE IF NOT EXISTS sync_conflicts(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  flight_id TEXT NOT NULL,
  flight_key TEXT NOT NULL,
  field TEXT NOT NULL,
  local_value TEXT,
  remote_value TEXT,
  winner TEXT NOT NULL,
  device_id TEXT NOT NULL,
  resolved TEXT
);
CREATE TABLE IF NOT EXISTS sync_peers(
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  digest TEXT NOT NULL UNIQUE,
  created TEXT NOT NULL,
  last_seen TEXT,
  revoked INTEGER NOT NULL DEFAULT 0
);
"""


class SyncError(Exception):
    def __init__(self, message, status=400):
        super().__init__(message)
        self.status = status


def _iso(value=None):
    """Normalise every timestamp to UTC ISO-8601 so text ordering is time order."""
    if value is None:
        value = dt.datetime.now(dt.timezone.utc)
    if isinstance(value, (int, float)):
        value = dt.datetime.fromtimestamp(value, dt.timezone.utc)
    if isinstance(value, str):
        text = value.strip()
        if not text or len(text) > 64:
            raise SyncError("Sync timestamp must be a short ISO-8601 string")
        try:
            value = dt.datetime.fromisoformat(text.replace("Z", "+00:00"))
        except ValueError as error:
            raise SyncError("Sync timestamp must be ISO-8601") from error
    if not isinstance(value, dt.datetime):
        raise SyncError("Sync timestamp must be ISO-8601")
    if value.tzinfo is None:
        value = value.replace(tzinfo=dt.timezone.utc)
    return value.astimezone(dt.timezone.utc).isoformat()


def _text(value, name, maximum=200):
    if not isinstance(value, str) or not value.strip() or len(value) > maximum:
        raise SyncError("Sync %s is invalid" % name)
    if any(ord(char) < 32 for char in value):
        raise SyncError("Sync %s contains control characters" % name)
    return value


def _value_json(value):
    try:
        text = json.dumps(value, ensure_ascii=False, separators=(",", ":"), sort_keys=True)
    except (TypeError, ValueError) as error:
        raise SyncError("Sync field value is not JSON") from error
    if len(text.encode("utf-8")) > MAX_VALUE:
        raise SyncError("Sync field value is too large")
    return text


def _field_diff(before, after):
    fields = {}
    for key in CONTENT_FIELDS:
        left, right = before.get(key), after.get(key)
        if json.dumps(left, sort_keys=True) != json.dumps(right, sort_keys=True):
            fields[key] = right
    return fields


class SyncStore:
    """Owns the sync tables of one workspace database.

    The caller holds the workspace lock and transaction; this class never
    commits on its own, so a rejected merge leaves no partial operation.
    """

    def __init__(self, db, clock=None):
        self.db = db
        self.clock = clock or time.time
        self.db.executescript(SCHEMA_SQL)
        self.device_id = self._meta("device_id") or self._seed("device_id", "dev_" + uuid.uuid4().hex)
        self.epoch = self._meta("epoch") or self._seed("epoch", "ep_" + uuid.uuid4().hex)

    # ---------------------------------------------------------------- meta
    def _now(self):
        return _iso(self.clock())

    def _meta(self, key):
        row = self.db.execute("SELECT value FROM sync_meta WHERE key=?", (key,)).fetchone()
        return row[0] if row else None

    def _set_meta(self, key, value):
        self.db.execute("INSERT INTO sync_meta(key,value) VALUES(?,?) "
                        "ON CONFLICT(key) DO UPDATE SET value=excluded.value", (key, value))

    def _seed(self, key, value):
        self._set_meta(key, value)
        return value

    def _pristine(self):
        ops = self.db.execute("SELECT COUNT(*) FROM sync_ops").fetchone()[0]
        entities = self.db.execute("SELECT COUNT(*) FROM sync_entities").fetchone()[0]
        return int(ops) == 0 and int(entities) == 0

    # ------------------------------------------------------------ recording
    def bootstrap(self, state):
        """Give a pre-sync archive a first operation per existing flight."""
        if self._meta("bootstrapped") == "1":
            return 0
        version = self.db.execute("SELECT COALESCE(MAX(version),0) FROM schema_version").fetchone()[0]
        if int(version) < SCHEMA_VERSION:
            # Wait for migrate(): bootstrapping a pre-migration archive would
            # record old field names that the migration then renames.
            return 0
        written = 0
        for flight in state.get("flights") or []:
            if not isinstance(flight, dict) or not flight.get("id"):
                continue
            at = _iso(flight.get("updatedAt") or flight.get("createdAt") or self._now())
            fields = {key: flight.get(key) for key in CONTENT_FIELDS if key in flight}
            self._append_local(flight["id"], flight_key(flight), "upsert", fields, at, complete=True)
            written += 1
        self._set_meta("bootstrapped", "1")
        return written

    def record(self, before, after, at=None):
        """Append the field-level difference between two saved states."""
        stamp = _iso(at or self._now())
        old = {flight["id"]: flight for flight in before.get("flights") or [] if flight.get("id")}
        new = {flight["id"]: flight for flight in after.get("flights") or [] if flight.get("id")}
        written = 0
        for ident in old.keys() - new.keys():
            self._append_local(ident, flight_key(old[ident]), "delete", {}, stamp, complete=False)
            written += 1
        for ident in new.keys() - old.keys():
            self._append_local(ident, flight_key(new[ident]), "upsert",
                               {key: new[ident].get(key) for key in CONTENT_FIELDS if key in new[ident]},
                               stamp, complete=True)
            written += 1
        for ident in old.keys() & new.keys():
            fields = _field_diff(old[ident], new[ident])
            if not fields:
                continue
            self._append_local(ident, flight_key(new[ident]), "upsert", fields, stamp, complete=False)
            written += 1
        return written

    def _append_local(self, flight_id, key, kind, fields, at, complete):
        ident = "op_" + uuid.uuid4().hex
        self._insert_op(ident, self.device_id, at, kind, flight_id, key, fields, complete)
        if kind == "delete":
            self._touch_entity(flight_id, key, deleted=True, at=at, device=self.device_id)
            return
        for field, value in fields.items():
            self.db.execute(
                "INSERT INTO sync_fields(flight_id,field,value,at,device_id) VALUES(?,?,?,?,?) "
                "ON CONFLICT(flight_id,field) DO UPDATE SET value=excluded.value,"
                " at=excluded.at, device_id=excluded.device_id",
                (flight_id, field, _value_json(value), at, self.device_id))
        self._touch_entity(flight_id, key, deleted=False, at=at, device=self.device_id)

    def _insert_op(self, ident, device, at, kind, flight_id, key, fields, complete):
        self.db.execute(
            "INSERT INTO sync_ops(op_id,device_id,at,kind,flight_id,flight_key,fields,complete,created) "
            "VALUES(?,?,?,?,?,?,?,?,?)",
            (ident, device, at, kind, flight_id, key, json.dumps(fields, ensure_ascii=False),
             1 if complete else 0, self._now()))

    def _touch_entity(self, flight_id, key, deleted, at, device):
        row = self.db.execute("SELECT created FROM sync_entities WHERE flight_id=?", (flight_id,)).fetchone()
        if row is None:
            self.db.execute(
                "INSERT INTO sync_entities(flight_id,flight_key,deleted,at,device_id,created) "
                "VALUES(?,?,?,?,?,?)",
                (flight_id, key, 1 if deleted else 0, at, device, self._now()))
        else:
            self.db.execute(
                "UPDATE sync_entities SET flight_key=?, deleted=?, at=?, device_id=? WHERE flight_id=?",
                (key, 1 if deleted else 0, at, device, flight_id))

    # --------------------------------------------------------------- export
    def bundle(self, since=0):
        try:
            since = max(0, int(since))
        except (TypeError, ValueError) as error:
            raise SyncError("Sync cursor must be an integer") from error
        rows = self.db.execute(
            "SELECT * FROM sync_ops WHERE seq>? ORDER BY seq ASC LIMIT ?",
            (since, MAX_OPS + 1)).fetchall()
        more = len(rows) > MAX_OPS
        rows = rows[:MAX_OPS]
        cursor = rows[-1]["seq"] if rows else since
        return {
            "format": FORMAT,
            "epoch": self.epoch,
            "deviceId": self.device_id,
            "since": since,
            "cursor": cursor,
            "more": more,
            "exported": self._now(),
            "ops": [{
                "opId": row["op_id"],
                "deviceId": row["device_id"],
                "at": row["at"],
                "kind": row["kind"],
                "flightId": row["flight_id"],
                "flightKey": row["flight_key"],
                "fields": json.loads(row["fields"]),
                "complete": bool(row["complete"]),
            } for row in rows],
        }

    # ---------------------------------------------------------------- merge
    def merge(self, bundle):
        if not isinstance(bundle, dict):
            raise SyncError("Sync bundle must be a JSON object")
        if bundle.get("format") != FORMAT:
            raise SyncError("Unsupported sync bundle format")
        epoch = _text(bundle.get("epoch"), "epoch", 64)
        if not EPOCH.match(epoch):
            raise SyncError("Sync epoch is invalid")
        ops = bundle.get("ops")
        if not isinstance(ops, list):
            raise SyncError("Sync bundle ops must be an array")
        if len(ops) > MAX_OPS:
            raise SyncError("Sync bundle has too many operations; export a smaller range")
        if len(json.dumps(bundle, ensure_ascii=False)) > MAX_BUNDLE_CHARS:
            raise SyncError("Sync bundle is too large")
        if epoch != self.epoch:
            if not self._pristine():
                raise SyncError("Sync bundle belongs to a different workspace epoch", 409)
            self.epoch = self._seed("epoch", epoch)
        stats = {"applied": 0, "skipped": 0, "conflicts": 0}
        touched = set()
        self._conflict_count = 0
        for raw in ops:
            op = self._validate_op(raw)
            inserted = self.db.execute(
                "INSERT OR IGNORE INTO sync_ops(op_id,device_id,at,kind,flight_id,flight_key,"
                "fields,complete,created) VALUES(?,?,?,?,?,?,?,?,?)",
                (op["opId"], op["deviceId"], op["at"], op["kind"], op["flightId"],
                 op["flightKey"], json.dumps(op["fields"], ensure_ascii=False),
                 1 if op["complete"] else 0, self._now()))
            if inserted.rowcount == 0:
                stats["skipped"] += 1
                continue
            stats["applied"] += 1
            target = self._target(op)
            if op["kind"] == "delete":
                ident = self._merge_delete(target, op)
            else:
                ident = self._merge_upsert(target, op)
            touched.add(ident)
        self._prune_conflicts()
        stats["conflicts"] = self._conflict_count
        return {"stats": stats, "touched": touched}

    def _validate_op(self, raw):
        if not isinstance(raw, dict):
            raise SyncError("Sync operation must be an object")
        ident = _text(raw.get("opId"), "operation id", 64)
        if not OP_ID.match(ident):
            raise SyncError("Sync operation id is invalid")
        device = _text(raw.get("deviceId"), "device id", 64)
        if not DEVICE.match(device):
            raise SyncError("Sync device id is invalid")
        at = _iso(raw.get("at"))
        kind = raw.get("kind")
        if kind not in ("upsert", "delete"):
            raise SyncError("Sync operation kind must be upsert or delete")
        flight_id = _text(raw.get("flightId"), "flight id", 100)
        key = _text(raw.get("flightKey"), "flight key", 200)
        fields = raw.get("fields", {})
        if not isinstance(fields, dict) or len(fields) > MAX_FIELDS:
            raise SyncError("Sync operation fields are invalid")
        if kind == "delete" and fields:
            raise SyncError("A delete operation cannot carry fields")
        clean = {}
        for field, value in fields.items():
            if field not in FIELD_SET:
                raise SyncError("Sync operation carries an unknown flight field")
            _value_json(value)
            clean[field] = value
        complete = bool(raw.get("complete"))
        return {"opId": ident, "deviceId": device, "at": at, "kind": kind,
                "flightId": flight_id, "flightKey": key, "fields": clean,
                "complete": complete}

    def _target(self, op):
        row = self.db.execute("SELECT * FROM sync_entities WHERE flight_id=?",
                              (op["flightId"],)).fetchone()
        if row is not None:
            return row
        alt = self.db.execute(
            "SELECT * FROM sync_entities WHERE flight_key=? "
            "ORDER BY deleted ASC, at DESC LIMIT 1", (op["flightKey"],)).fetchone()
        return alt

    @staticmethod
    def _newer(at, device, other_at, other_device):
        return (at, device) > (other_at, other_device)

    def _adopt_id(self, entity, op):
        """Converge two offline-created copies on the smaller deterministic id."""
        if entity is None or op["flightId"] == entity["flight_id"]:
            return entity
        if op["flightId"] > entity["flight_id"]:
            return entity
        clash = self.db.execute("SELECT 1 FROM sync_entities WHERE flight_id=?",
                                (op["flightId"],)).fetchone()
        if clash is not None:
            return entity
        old = entity["flight_id"]
        self.db.execute("UPDATE sync_entities SET flight_id=? WHERE flight_id=?", (op["flightId"], old))
        self.db.execute("UPDATE sync_fields SET flight_id=? WHERE flight_id=?", (op["flightId"], old))
        self.db.execute("UPDATE sync_ops SET flight_id=? WHERE flight_id=?", (op["flightId"], old))
        return self.db.execute("SELECT * FROM sync_entities WHERE flight_id=?",
                               (op["flightId"],)).fetchone()

    def _merge_upsert(self, entity, op):
        entity = self._adopt_id(entity, op)
        if entity is None:
            self._touch_entity(op["flightId"], op["flightKey"], False, op["at"], op["deviceId"])
            entity = self.db.execute("SELECT * FROM sync_entities WHERE flight_id=?",
                                     (op["flightId"],)).fetchone()
            ident = entity["flight_id"]
        else:
            ident = entity["flight_id"]
            if entity["deleted"]:
                if not self._newer(op["at"], op["deviceId"], entity["at"], entity["device_id"]):
                    self._conflict(ident, entity["flight_key"], "__record__",
                                   "deleted", "present", "local", op["deviceId"])
                    return ident
                if op["complete"]:
                    self.db.execute("DELETE FROM sync_fields WHERE flight_id=?", (ident,))
                self.db.execute(
                    "UPDATE sync_entities SET deleted=0, at=?, device_id=? WHERE flight_id=?",
                    (op["at"], op["deviceId"], ident))
                self._conflict(ident, entity["flight_key"], "__record__",
                               "deleted", "present", "remote", op["deviceId"])
        for field, value in op["fields"].items():
            existing = self.db.execute(
                "SELECT value,at,device_id FROM sync_fields WHERE flight_id=? AND field=?",
                (ident, field)).fetchone()
            value_text = _value_json(value)
            if existing is None:
                self.db.execute(
                    "INSERT INTO sync_fields(flight_id,field,value,at,device_id) VALUES(?,?,?,?,?)",
                    (ident, field, value_text, op["at"], op["deviceId"]))
                continue
            if existing["value"] == value_text:
                if self._newer(op["at"], op["deviceId"], existing["at"], existing["device_id"]):
                    self.db.execute(
                        "UPDATE sync_fields SET at=?, device_id=? WHERE flight_id=? AND field=?",
                        (op["at"], op["deviceId"], ident, field))
                continue
            if self._newer(op["at"], op["deviceId"], existing["at"], existing["device_id"]):
                self._conflict(ident, op["flightKey"], field, json.loads(existing["value"]),
                               value, "remote", op["deviceId"])
                self.db.execute(
                    "UPDATE sync_fields SET value=?, at=?, device_id=? WHERE flight_id=? AND field=?",
                    (value_text, op["at"], op["deviceId"], ident, field))
            else:
                self._conflict(ident, op["flightKey"], field, json.loads(existing["value"]),
                               value, "local", op["deviceId"])
        self._refresh_key(ident)
        return ident

    def _merge_delete(self, entity, op):
        entity = self._adopt_id(entity, op)
        ident = op["flightId"] if entity is None else entity["flight_id"]
        if entity is None:
            self._touch_entity(ident, op["flightKey"], True, op["at"], op["deviceId"])
            return ident
        latest = self.db.execute(
            "SELECT at,device_id FROM sync_fields WHERE flight_id=? "
            "ORDER BY at DESC, device_id DESC LIMIT 1", (ident,)).fetchone()
        latest_at, latest_device = entity["at"], entity["device_id"]
        if latest is not None and self._newer(latest["at"], latest["device_id"], latest_at, latest_device):
            latest_at, latest_device = latest["at"], latest["device_id"]
        if self._newer(op["at"], op["deviceId"], latest_at, latest_device):
            self.db.execute(
                "UPDATE sync_entities SET deleted=1, at=?, device_id=? WHERE flight_id=?",
                (op["at"], op["deviceId"], ident))
            if not entity["deleted"]:
                self._conflict(ident, entity["flight_key"], "__record__",
                               "present", "deleted", "remote", op["deviceId"])
        else:
            self._conflict(ident, entity["flight_key"], "__record__",
                           "present", "deleted", "local", op["deviceId"])
        return ident

    def _refresh_key(self, ident):
        rows = self.db.execute("SELECT field,value FROM sync_fields WHERE flight_id=?",
                               (ident,)).fetchall()
        values = {row["field"]: json.loads(row["value"]) for row in rows}
        if not values:
            return
        key = flight_key(values)
        self.db.execute("UPDATE sync_entities SET flight_key=? WHERE flight_id=?", (key, ident))

    # ----------------------------------------------------------- conflicts
    def _conflict(self, flight_id, key, field, local, remote, winner, device):
        self._conflict_count = getattr(self, "_conflict_count", 0) + 1
        self.db.execute(
            "INSERT INTO sync_conflicts(at,flight_id,flight_key,field,local_value,"
            "remote_value,winner,device_id) VALUES(?,?,?,?,?,?,?,?)",
            (self._now(), flight_id, key, field,
             json.dumps(local, ensure_ascii=False), json.dumps(remote, ensure_ascii=False),
             winner, device))

    def _prune_conflicts(self):
        self.db.execute(
            "DELETE FROM sync_conflicts WHERE id NOT IN "
            "(SELECT id FROM sync_conflicts ORDER BY id DESC LIMIT 200)")

    def conflicts(self, limit=50):
        rows = self.db.execute(
            "SELECT * FROM sync_conflicts ORDER BY id DESC LIMIT ?",
            (max(1, min(200, int(limit))),)).fetchall()
        return [{
            "id": row["id"],
            "at": row["at"],
            "flightId": row["flight_id"],
            "flightKey": row["flight_key"],
            "field": row["field"],
            "local": json.loads(row["local_value"]) if row["local_value"] is not None else None,
            "remote": json.loads(row["remote_value"]) if row["remote_value"] is not None else None,
            "winner": row["winner"],
            "deviceId": row["device_id"],
            "resolved": row["resolved"],
        } for row in rows]

    def get_conflict(self, ident):
        try:
            value = int(ident)
        except (TypeError, ValueError) as error:
            raise SyncError("Sync conflict not found", 404) from error
        row = self.db.execute("SELECT * FROM sync_conflicts WHERE id=?", (value,)).fetchone()
        if row is None:
            raise SyncError("Sync conflict not found", 404)
        return row

    def resolve(self, ident, action):
        row = self.get_conflict(ident)
        if action not in ("keep", "restore"):
            raise SyncError("action must be keep or restore")
        if row["resolved"]:
            raise SyncError("Sync conflict was already resolved", 409)
        if action == "keep":
            return {"id": row["id"], "resolved": "kept", "restored": None}
        if row["field"] == "__record__":
            raise SyncError("A whole-record conflict cannot be restored automatically", 409)
        losing = row["local_value"] if row["winner"] == "remote" else row["remote_value"]
        return {"id": row["id"], "resolved": "restored", "restored": json.loads(losing),
                "flightId": row["flight_id"], "field": row["field"]}

    def mark_resolved(self, ident, status):
        self.db.execute("UPDATE sync_conflicts SET resolved=? WHERE id=?", (status, int(ident)))

    # ------------------------------------------------------------ materialise
    def materialize(self, current, touched):
        """Rebuild only the flights an incoming bundle changed."""
        existing = {flight["id"]: flight for flight in current.get("flights") or []
                    if flight.get("id")}
        order = [flight["id"] for flight in current.get("flights") or [] if flight.get("id")]
        changed = False
        live = {row["flight_id"] for row in self.db.execute(
            "SELECT flight_id FROM sync_entities WHERE deleted=0")}
        for ident in list(order):
            if ident not in live:
                del existing[ident]
                order.remove(ident)
                changed = True
        for ident in sorted(touched):
            row = self.db.execute("SELECT * FROM sync_entities WHERE flight_id=?", (ident,)).fetchone()
            if row is None or row["deleted"]:
                if ident in existing:
                    del existing[ident]
                    order.remove(ident)
                    changed = True
                continue
            fields = self.db.execute(
                "SELECT field,value,at FROM sync_fields WHERE flight_id=?", (ident,)).fetchall()
            values = {item["field"]: json.loads(item["value"]) for item in fields}
            values["id"] = ident
            previous = existing.get(ident)
            if previous is None:
                values["revision"] = 1
                values["createdAt"] = row["created"]
                values["mergeLog"] = []
                order.append(ident)
            else:
                values["revision"] = int(previous.get("revision") or 1) + 1
                if previous.get("createdAt"):
                    values["createdAt"] = previous["createdAt"]
                values["mergeLog"] = list(previous.get("mergeLog") or [])
            stamp = max((item["at"] for item in fields), default=row["at"])
            values["updatedAt"] = stamp
            changed_fields = sorted(
                field for field in CONTENT_FIELDS
                if json.dumps((previous or {}).get(field), sort_keys=True)
                != json.dumps(values.get(field), sort_keys=True))
            if previous is not None and not changed_fields:
                # The merge only lost conflicts; keep the ledger identical.
                continue
            values["mergeLog"] = values["mergeLog"] + [{
                "at": self._now(), "kind": "reconcile", "changed": changed_fields[:30]}]
            existing[ident] = values
            changed = True
        if not changed:
            return current
        flights = [existing[ident] for ident in order if ident in existing]
        seen = set()
        for flight in flights:
            key = flight_key(flight)
            if key in seen:
                raise SyncError("Sync would create duplicate flight identity %s" % key, 409)
            seen.add(key)
        # Drafts, assertions, artefacts, change sets, memory, entity facts and
        # settings are not synced yet (they have no operation log of their own),
        # so they are carried over untouched: a merge must never drop a
        # collection the local archive still holds.
        return {"version": SCHEMA_VERSION, "flights": flights,
                "missions": current.get("missions") or [], "wishes": current.get("wishes") or [],
                "audit": current.get("audit") or [],
                "drafts": current.get("drafts") or [], "assertions": current.get("assertions") or [],
                "artifacts": current.get("artifacts") or [], "changeSets": current.get("changeSets") or [],
                "memory": current.get("memory") or [], "entityFacts": current.get("entityFacts") or [],
                "settings": current.get("settings") or {}}

    # --------------------------------------------------------------- status
    def status(self, conflict_limit=20):
        cursor = self.db.execute("SELECT COALESCE(MAX(seq),0) FROM sync_ops").fetchone()[0]
        ops = self.db.execute("SELECT COUNT(*) FROM sync_ops").fetchone()[0]
        live = self.db.execute("SELECT COUNT(*) FROM sync_entities WHERE deleted=0").fetchone()[0]
        conflicts = self.conflicts(conflict_limit)
        return {
            "format": FORMAT,
            "deviceId": self.device_id,
            "epoch": self.epoch,
            "cursor": int(cursor),
            "ops": int(ops),
            "flights": int(live),
            "conflicts": conflicts,
            "peers": self.peers(),
        }

    # ---------------------------------------------------------------- peers
    def peers(self):
        rows = self.db.execute(
            "SELECT id,label,created,last_seen,revoked FROM sync_peers ORDER BY created DESC").fetchall()
        return [{"id": row["id"], "label": row["label"], "created": row["created"],
                 "lastSeen": row["last_seen"], "revoked": bool(row["revoked"])} for row in rows]

    def create_peer(self, label, clock=None):
        text = (label or "").strip() or "同步设备"
        if len(text) > 60 or any(ord(char) < 32 for char in text):
            raise SyncError("Peer label is invalid")
        ident = "peer_" + uuid.uuid4().hex
        token = "aer1p_" + uuid.uuid4().hex + "." + secrets.token_urlsafe(32)
        digest = hashlib.sha256(token.encode()).hexdigest()
        created = _iso(clock or self._now())
        self.db.execute(
            "INSERT INTO sync_peers(id,label,digest,created,revoked) VALUES(?,?,?,?,0)",
            (ident, text, digest, created))
        return {"id": ident, "label": text, "created": created, "token": token}

    def authenticate_peer(self, token):
        if not isinstance(token, str) or not token.startswith("aer1p_") or len(token) > 200:
            return None
        digest = hashlib.sha256(token.encode()).hexdigest()
        row = self.db.execute(
            "SELECT id,label,created FROM sync_peers WHERE digest=? AND revoked=0",
            (digest,)).fetchone()
        if row is None:
            return None
        self.db.execute("UPDATE sync_peers SET last_seen=? WHERE id=?", (self._now(), row["id"]))
        return {"id": row["id"], "label": row["label"], "created": row["created"]}

    def revoke_peer(self, ident):
        if not isinstance(ident, str) or not PEER_ID.match(ident):
            raise SyncError("Sync peer id is invalid")
        updated = self.db.execute(
            "UPDATE sync_peers SET revoked=1 WHERE id=? AND revoked=0", (ident,))
        if updated.rowcount == 0:
            raise SyncError("Sync peer not found", 404)
        return {"id": ident, "revoked": True}
