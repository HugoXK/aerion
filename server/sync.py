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
MAX_VALUE = 4096
MAX_BUNDLE_CHARS = 5 * 1024 * 1024
DEVICE = re.compile(r"^dev_[a-f0-9]{32}$")
EPOCH = re.compile(r"^ep_[a-f0-9]{32}$")
OP_ID = re.compile(r"^op_[a-f0-9]{32}$")
PEER_ID = re.compile(r"^peer_[a-f0-9]{32}$")

# Collections replicated by the operation log. Flights keep the original table
# names so an existing database upgrades in place; drafts, assertions,
# artifacts and change sets use the generic entity/field tables and the same
# operation log.
SCHEMA_KEYS = {
    "flights": "flight",
    "drafts": "draft",
    "assertions": "assertion",
    "artifacts": "artifact",
    "changeSets": "changeSet",
}
COLLECTIONS = tuple(SCHEMA_KEYS)
SYNCED_COLLECTIONS = tuple(key for key in COLLECTIONS if key != "flights")
# Artifacts arrive before anything that cites them, and legs before a proposal
# that compares against their revision.
COLLECTION_ORDER = ("artifacts", "flights", "drafts", "assertions", "changeSets")
META_FIELDS = frozenset({"id", "revision", "updatedAt", "createdAt", "mergeLog"})
# Only a flight derives its revision, timestamps and merge log; the other
# collections carry theirs as ordinary synced fields so a draft keeps its
# timestamps on the second device.
COLLECTION_META = {
    "flights": META_FIELDS,
    "drafts": frozenset({"id"}),
    "assertions": frozenset({"id"}),
    "artifacts": frozenset({"id"}),
    "changeSets": frozenset({"id"}),
}
COLLECTION_FIELDS = {
    collection: tuple(
        key for key in SCHEMA[SCHEMA_KEYS[collection]]["fields"]
        if key not in COLLECTION_META[collection]
    )
    for collection in COLLECTIONS
}
FIELD_SETS = {collection: frozenset(fields) for collection, fields in COLLECTION_FIELDS.items()}
MAX_FIELDS = {collection: len(fields) for collection, fields in COLLECTION_FIELDS.items()}
# A flight field stays at the original 4 KiB bound; structured collections can
# legitimately hold a longer array (a change set may carry many items).
MAX_VALUE_BY_COLLECTION = {
    "flights": MAX_VALUE,
    "drafts": 64 * 1024,
    "assertions": 16 * 1024,
    "artifacts": MAX_VALUE,
    "changeSets": 512 * 1024,
}
CONTENT_FIELDS = COLLECTION_FIELDS["flights"]
FIELD_SET = FIELD_SETS["flights"]

SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS sync_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sync_ops(
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  op_id TEXT NOT NULL UNIQUE,
  device_id TEXT NOT NULL,
  at TEXT NOT NULL,
  kind TEXT NOT NULL,
  collection TEXT NOT NULL DEFAULT 'flights',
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
CREATE TABLE IF NOT EXISTS sync_items(
  collection TEXT NOT NULL,
  item_id TEXT NOT NULL,
  item_key TEXT NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0,
  at TEXT NOT NULL,
  device_id TEXT NOT NULL,
  created TEXT NOT NULL,
  PRIMARY KEY(collection, item_id)
);
CREATE INDEX IF NOT EXISTS sync_items_key ON sync_items(collection, item_key);
CREATE TABLE IF NOT EXISTS sync_item_fields(
  collection TEXT NOT NULL,
  item_id TEXT NOT NULL,
  field TEXT NOT NULL,
  value TEXT NOT NULL,
  at TEXT NOT NULL,
  device_id TEXT NOT NULL,
  PRIMARY KEY(collection, item_id, field)
);
CREATE TABLE IF NOT EXISTS sync_conflicts(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  collection TEXT NOT NULL DEFAULT 'flights',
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


def _value_json(value, collection="flights"):
    try:
        text = json.dumps(value, ensure_ascii=False, separators=(",", ":"), sort_keys=True)
    except (TypeError, ValueError) as error:
        raise SyncError("Sync field value is not JSON") from error
    if len(text.encode("utf-8")) > MAX_VALUE_BY_COLLECTION.get(collection, MAX_VALUE):
        raise SyncError("Sync field value is too large")
    return text


def _field_diff(before, after, collection="flights"):
    fields = {}
    for key in COLLECTION_FIELDS[collection]:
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
        self._ensure_columns()
        self.device_id = self._meta("device_id") or self._seed("device_id", "dev_" + uuid.uuid4().hex)
        self.epoch = self._meta("epoch") or self._seed("epoch", "ep_" + uuid.uuid4().hex)

    def _ensure_columns(self):
        """Additive upgrade for databases created before collections synced."""
        for table in ("sync_ops", "sync_conflicts"):
            columns = {row[1] for row in self.db.execute("PRAGMA table_info(%s)" % table)}
            if "collection" not in columns:
                self.db.execute(
                    "ALTER TABLE %s ADD COLUMN collection TEXT NOT NULL DEFAULT 'flights'" % table)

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
    @staticmethod
    def _bootstrapped_key(collection):
        return "bootstrapped" if collection == "flights" else "bootstrapped:" + collection

    def bootstrap(self, state):
        """Give a pre-sync archive a first operation per existing row."""
        version = self.db.execute("SELECT COALESCE(MAX(version),0) FROM schema_version").fetchone()[0]
        if int(version) < SCHEMA_VERSION:
            # Wait for migrate(): bootstrapping a pre-migration archive would
            # record old field names that the migration then renames.
            return 0
        written = 0
        for collection in COLLECTION_ORDER:
            key = self._bootstrapped_key(collection)
            if self._meta(key) == "1":
                continue
            for row in state.get(collection) or []:
                if not isinstance(row, dict) or not row.get("id"):
                    continue
                at = _iso(row.get("updatedAt") or row.get("createdAt") or self._now())
                fields = {field: row.get(field) for field in COLLECTION_FIELDS[collection]
                          if field in row}
                item_key = flight_key(row) if collection == "flights" else row["id"]
                self._append_local(row["id"], item_key, "upsert", fields, at, complete=True,
                                   collection=collection)
                written += 1
            self._set_meta(key, "1")
        return written

    def record(self, before, after, at=None):
        """Append the field-level difference between two saved states."""
        stamp = _iso(at or self._now())
        written = 0
        for collection in COLLECTION_ORDER:
            old = {row["id"]: row for row in before.get(collection) or []
                   if isinstance(row, dict) and row.get("id")}
            new = {row["id"]: row for row in after.get(collection) or []
                   if isinstance(row, dict) and row.get("id")}
            for ident in sorted(old.keys() - new.keys()):
                key = flight_key(old[ident]) if collection == "flights" else ident
                self._append_local(ident, key, "delete", {}, stamp, complete=False,
                                   collection=collection)
                written += 1
            for ident in sorted(new.keys() - old.keys()):
                key = flight_key(new[ident]) if collection == "flights" else ident
                fields = {field: new[ident].get(field)
                          for field in COLLECTION_FIELDS[collection] if field in new[ident]}
                self._append_local(ident, key, "upsert", fields, stamp, complete=True,
                                   collection=collection)
                written += 1
            for ident in sorted(old.keys() & new.keys()):
                fields = _field_diff(old[ident], new[ident], collection)
                if not fields:
                    continue
                key = flight_key(new[ident]) if collection == "flights" else ident
                self._append_local(ident, key, "upsert", fields, stamp, complete=False,
                                   collection=collection)
                written += 1
        return written

    def _append_local(self, item_id, key, kind, fields, at, complete, collection="flights"):
        ident = "op_" + uuid.uuid4().hex
        self._insert_op(ident, self.device_id, at, kind, collection, item_id, key, fields, complete)
        if kind == "delete":
            self._touch_entity(collection, item_id, key, deleted=True, at=at,
                               device=self.device_id)
            return
        for field, value in fields.items():
            value_text = _value_json(value, collection)
            if collection == "flights":
                self.db.execute(
                    "INSERT INTO sync_fields(flight_id,field,value,at,device_id) VALUES(?,?,?,?,?) "
                    "ON CONFLICT(flight_id,field) DO UPDATE SET value=excluded.value,"
                    " at=excluded.at, device_id=excluded.device_id",
                    (item_id, field, value_text, at, self.device_id))
            else:
                self.db.execute(
                    "INSERT INTO sync_item_fields(collection,item_id,field,value,at,device_id) "
                    "VALUES(?,?,?,?,?,?) ON CONFLICT(collection,item_id,field) DO UPDATE SET "
                    "value=excluded.value, at=excluded.at, device_id=excluded.device_id",
                    (collection, item_id, field, value_text, at, self.device_id))
        self._touch_entity(collection, item_id, key, deleted=False, at=at, device=self.device_id)

    def _insert_op(self, ident, device, at, kind, collection, item_id, key, fields, complete):
        self.db.execute(
            "INSERT INTO sync_ops(op_id,device_id,at,kind,collection,flight_id,flight_key,"
            "fields,complete,created) VALUES(?,?,?,?,?,?,?,?,?,?)",
            (ident, device, at, kind, collection, item_id, key,
             json.dumps(fields, ensure_ascii=False), 1 if complete else 0, self._now()))

    def _touch_entity(self, collection, item_id, key, deleted, at, device):
        if collection == "flights":
            row = self.db.execute("SELECT created FROM sync_entities WHERE flight_id=?",
                                  (item_id,)).fetchone()
            if row is None:
                self.db.execute(
                    "INSERT INTO sync_entities(flight_id,flight_key,deleted,at,device_id,created) "
                    "VALUES(?,?,?,?,?,?)",
                    (item_id, key, 1 if deleted else 0, at, device, self._now()))
            else:
                self.db.execute(
                    "UPDATE sync_entities SET flight_key=?, deleted=?, at=?, device_id=? "
                    "WHERE flight_id=?",
                    (key, 1 if deleted else 0, at, device, item_id))
            return
        row = self.db.execute(
            "SELECT created FROM sync_items WHERE collection=? AND item_id=?",
            (collection, item_id)).fetchone()
        if row is None:
            self.db.execute(
                "INSERT INTO sync_items(collection,item_id,item_key,deleted,at,device_id,created) "
                "VALUES(?,?,?,?,?,?,?)",
                (collection, item_id, key, 1 if deleted else 0, at, device, self._now()))
        else:
            self.db.execute(
                "UPDATE sync_items SET item_key=?, deleted=?, at=?, device_id=? "
                "WHERE collection=? AND item_id=?",
                (key, 1 if deleted else 0, at, device, collection, item_id))

    # --------------------------------------------------------------- export
    def _collection_counts(self):
        counts = {}
        for collection in SYNCED_COLLECTIONS:
            row = self.db.execute(
                "SELECT COUNT(*) FROM sync_items WHERE collection=? AND deleted=0",
                (collection,)).fetchone()
            counts[collection] = int(row[0])
        return counts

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
        ops = []
        for row in rows:
            collection = row["collection"]
            op = {
                "opId": row["op_id"],
                "deviceId": row["device_id"],
                "at": row["at"],
                "kind": row["kind"],
                "collection": collection,
                "fields": json.loads(row["fields"]),
                "complete": bool(row["complete"]),
            }
            if collection == "flights":
                op["flightId"] = row["flight_id"]
                op["flightKey"] = row["flight_key"]
            else:
                op["itemId"] = row["flight_id"]
                op["itemKey"] = row["flight_key"]
            ops.append(op)
        return {
            "format": FORMAT,
            "epoch": self.epoch,
            "deviceId": self.device_id,
            "since": since,
            "cursor": cursor,
            "more": more,
            "exported": self._now(),
            "collections": self._collection_counts(),
            "ops": ops,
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
        parsed = [self._validate_op(raw) for raw in ops]
        order_index = {name: index for index, name in enumerate(COLLECTION_ORDER)}
        ordered = sorted(enumerate(parsed), key=lambda pair: (
            order_index.get(pair[1]["collection"], len(COLLECTION_ORDER)), pair[0]))
        stats = {"applied": 0, "skipped": 0, "conflicts": 0}
        touched = {collection: set() for collection in COLLECTIONS}
        self._conflict_count = 0
        applied_change_sets = set()
        for _, op in ordered:
            inserted = self.db.execute(
                "INSERT OR IGNORE INTO sync_ops(op_id,device_id,at,kind,collection,flight_id,"
                "flight_key,fields,complete,created) VALUES(?,?,?,?,?,?,?,?,?,?)",
                (op["opId"], op["deviceId"], op["at"], op["kind"], op["collection"],
                 op["flightId"], op["flightKey"], json.dumps(op["fields"], ensure_ascii=False),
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
            touched[op["collection"]].add(ident)
            if op["collection"] == "changeSets" and op["kind"] == "upsert":
                applied_change_sets.add(ident)
        if any(touched[collection] for collection in SYNCED_COLLECTIONS):
            self._sync_references()
        if applied_change_sets:
            self._sync_proposal_bases(applied_change_sets, touched)
        self._prune_conflicts()
        stats["conflicts"] = self._conflict_count
        return {"stats": stats,
                "touched": {collection: ids for collection, ids in touched.items() if ids}}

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
        collection = raw.get("collection", "flights")
        if collection not in COLLECTIONS:
            raise SyncError("Sync operation collection is invalid")
        if collection == "flights":
            flight_id = _text(raw.get("flightId"), "flight id", 100)
            key = _text(raw.get("flightKey"), "flight key", 200)
        else:
            flight_id = _text(raw.get("itemId", raw.get("flightId")), "item id", 100)
            key = _text(raw.get("itemKey", raw.get("flightKey", flight_id)), "item key", 200)
        fields = raw.get("fields", {})
        if not isinstance(fields, dict) or len(fields) > MAX_FIELDS[collection]:
            raise SyncError("Sync operation fields are invalid")
        if kind == "delete" and fields:
            raise SyncError("A delete operation cannot carry fields")
        clean = {}
        for field, value in fields.items():
            if field not in FIELD_SETS[collection]:
                name = "flight" if collection == "flights" else collection
                raise SyncError("Sync operation carries an unknown %s field" % name)
            _value_json(value, collection)
            clean[field] = value
        complete = bool(raw.get("complete"))
        return {"opId": ident, "deviceId": device, "at": at, "kind": kind,
                "collection": collection, "flightId": flight_id, "flightKey": key,
                "fields": clean, "complete": complete}

    def _entity_row(self, collection, ident):
        if collection == "flights":
            return self.db.execute("SELECT * FROM sync_entities WHERE flight_id=?",
                                   (ident,)).fetchone()
        return self.db.execute(
            "SELECT item_id AS flight_id, item_key AS flight_key, deleted, at, device_id, created "
            "FROM sync_items WHERE collection=? AND item_id=?", (collection, ident)).fetchone()

    def _target(self, op):
        collection = op["collection"]
        row = self._entity_row(collection, op["flightId"])
        if row is not None:
            return row
        if collection == "flights":
            return self.db.execute(
                "SELECT * FROM sync_entities WHERE flight_key=? "
                "ORDER BY deleted ASC, at DESC LIMIT 1", (op["flightKey"],)).fetchone()
        return self.db.execute(
            "SELECT item_id AS flight_id, item_key AS flight_key, deleted, at, device_id, created "
            "FROM sync_items WHERE collection=? AND item_key=? "
            "ORDER BY deleted ASC, at DESC LIMIT 1", (collection, op["flightKey"])).fetchone()

    @staticmethod
    def _newer(at, device, other_at, other_device):
        return (at, device) > (other_at, other_device)

    def _adopt_id(self, entity, op):
        """Converge two offline-created flight copies on the smaller deterministic id."""
        if entity is None or op["collection"] != "flights":
            return entity
        if op["flightId"] == entity["flight_id"]:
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

    def _field_row(self, collection, ident, field):
        if collection == "flights":
            return self.db.execute(
                "SELECT value,at,device_id FROM sync_fields WHERE flight_id=? AND field=?",
                (ident, field)).fetchone()
        return self.db.execute(
            "SELECT value,at,device_id FROM sync_item_fields "
            "WHERE collection=? AND item_id=? AND field=?",
            (collection, ident, field)).fetchone()

    def _insert_field(self, collection, ident, field, value_text, at, device):
        if collection == "flights":
            self.db.execute(
                "INSERT INTO sync_fields(flight_id,field,value,at,device_id) VALUES(?,?,?,?,?)",
                (ident, field, value_text, at, device))
        else:
            self.db.execute(
                "INSERT INTO sync_item_fields(collection,item_id,field,value,at,device_id) "
                "VALUES(?,?,?,?,?,?)",
                (collection, ident, field, value_text, at, device))

    def _update_field(self, collection, ident, field, value_text, at, device):
        if collection == "flights":
            self.db.execute(
                "UPDATE sync_fields SET value=?, at=?, device_id=? WHERE flight_id=? AND field=?",
                (value_text, at, device, ident, field))
        else:
            self.db.execute(
                "UPDATE sync_item_fields SET value=?, at=?, device_id=? "
                "WHERE collection=? AND item_id=? AND field=?",
                (value_text, at, device, collection, ident, field))

    def _delete_fields(self, collection, ident):
        if collection == "flights":
            self.db.execute("DELETE FROM sync_fields WHERE flight_id=?", (ident,))
        else:
            self.db.execute(
                "DELETE FROM sync_item_fields WHERE collection=? AND item_id=?", (collection, ident))

    def _latest_field(self, collection, ident):
        if collection == "flights":
            return self.db.execute(
                "SELECT at,device_id FROM sync_fields WHERE flight_id=? "
                "ORDER BY at DESC, device_id DESC LIMIT 1", (ident,)).fetchone()
        return self.db.execute(
            "SELECT at,device_id FROM sync_item_fields WHERE collection=? AND item_id=? "
            "ORDER BY at DESC, device_id DESC LIMIT 1", (collection, ident)).fetchone()

    def _set_deleted(self, collection, ident, deleted, at, device):
        if collection == "flights":
            self.db.execute(
                "UPDATE sync_entities SET deleted=?, at=?, device_id=? WHERE flight_id=?",
                (1 if deleted else 0, at, device, ident))
        else:
            self.db.execute(
                "UPDATE sync_items SET deleted=?, at=?, device_id=? "
                "WHERE collection=? AND item_id=?",
                (1 if deleted else 0, at, device, collection, ident))

    def _merge_upsert(self, entity, op):
        collection = op["collection"]
        entity = self._adopt_id(entity, op)
        if entity is None:
            self._touch_entity(collection, op["flightId"], op["flightKey"], False,
                               op["at"], op["deviceId"])
            entity = self._entity_row(collection, op["flightId"])
            ident = entity["flight_id"]
        else:
            ident = entity["flight_id"]
            if entity["deleted"]:
                if not self._newer(op["at"], op["deviceId"], entity["at"], entity["device_id"]):
                    self._conflict(collection, ident, entity["flight_key"], "__record__",
                                   "deleted", "present", "local", op["deviceId"])
                    return ident
                if op["complete"]:
                    self._delete_fields(collection, ident)
                self._set_deleted(collection, ident, False, op["at"], op["deviceId"])
                self._conflict(collection, ident, entity["flight_key"], "__record__",
                               "deleted", "present", "remote", op["deviceId"])
        for field, value in op["fields"].items():
            existing = self._field_row(collection, ident, field)
            value_text = _value_json(value, collection)
            if existing is None:
                self._insert_field(collection, ident, field, value_text, op["at"], op["deviceId"])
                continue
            if existing["value"] == value_text:
                if self._newer(op["at"], op["deviceId"], existing["at"], existing["device_id"]):
                    self._update_field(collection, ident, field, value_text, op["at"], op["deviceId"])
                continue
            if self._newer(op["at"], op["deviceId"], existing["at"], existing["device_id"]):
                self._conflict(collection, ident, op["flightKey"], field,
                               json.loads(existing["value"]), value, "remote", op["deviceId"])
                self._update_field(collection, ident, field, value_text, op["at"], op["deviceId"])
            else:
                self._conflict(collection, ident, op["flightKey"], field,
                               json.loads(existing["value"]), value, "local", op["deviceId"])
        self._refresh_key(collection, ident)
        return ident

    def _merge_delete(self, entity, op):
        collection = op["collection"]
        entity = self._adopt_id(entity, op)
        ident = op["flightId"] if entity is None else entity["flight_id"]
        if entity is None:
            self._touch_entity(collection, ident, op["flightKey"], True,
                               op["at"], op["deviceId"])
            return ident
        latest = self._latest_field(collection, ident)
        latest_at, latest_device = entity["at"], entity["device_id"]
        if latest is not None and self._newer(latest["at"], latest["device_id"],
                                              latest_at, latest_device):
            latest_at, latest_device = latest["at"], latest["device_id"]
        if self._newer(op["at"], op["deviceId"], latest_at, latest_device):
            self._set_deleted(collection, ident, True, op["at"], op["deviceId"])
            if not entity["deleted"]:
                self._conflict(collection, ident, entity["flight_key"], "__record__",
                               "present", "deleted", "remote", op["deviceId"])
        else:
            self._conflict(collection, ident, entity["flight_key"], "__record__",
                           "present", "deleted", "local", op["deviceId"])
        return ident

    def _refresh_key(self, collection, ident):
        if collection != "flights":
            return
        rows = self.db.execute("SELECT field,value FROM sync_fields WHERE flight_id=?",
                               (ident,)).fetchall()
        values = {row["field"]: json.loads(row["value"]) for row in rows}
        if not values:
            return
        key = flight_key(values)
        self.db.execute("UPDATE sync_entities SET flight_key=? WHERE flight_id=?", (key, ident))

    # -------------------------------------------------------- collections
    def _current_archive(self):
        try:
            row = self.db.execute("SELECT body FROM state WHERE id=1").fetchone()
        except Exception:
            return {}
        if row is None:
            return {}
        try:
            data = json.loads(row["body"])
        except (TypeError, ValueError):
            return {}
        return data if isinstance(data, dict) else {}

    def _live_records(self, collection):
        rows = self.db.execute(
            "SELECT item_id,item_key,at,device_id,created FROM sync_items "
            "WHERE collection=? AND deleted=0", (collection,)).fetchall()
        records = []
        for row in rows:
            fields = self.db.execute(
                "SELECT field,value FROM sync_item_fields WHERE collection=? AND item_id=?",
                (collection, row["item_id"])).fetchall()
            record = {"id": row["item_id"]}
            for item in fields:
                if item["field"] in FIELD_SETS[collection]:
                    record[item["field"]] = json.loads(item["value"])
            records.append((record, row))
        return records

    def _item_record(self, collection, ident):
        row = self.db.execute(
            "SELECT item_id,deleted FROM sync_items WHERE collection=? AND item_id=?",
            (collection, ident)).fetchone()
        if row is None or row["deleted"]:
            return None
        fields = self.db.execute(
            "SELECT field,value FROM sync_item_fields WHERE collection=? AND item_id=?",
            (collection, ident)).fetchall()
        record = {"id": row["item_id"]}
        for item in fields:
            if item["field"] in FIELD_SETS[collection]:
                record[item["field"]] = json.loads(item["value"])
        return record

    def _reference_records(self):
        """Return the rows that can enter the archive and every dangling cite."""
        valid = {}
        missing = []
        artifacts = self._live_records("artifacts")
        artifact_ids = {record["id"] for record, _ in artifacts}
        valid["artifacts"] = sorted((record for record, _ in artifacts),
                                    key=lambda item: item["id"])

        drafts = []
        for record, row in self._live_records("drafts"):
            gaps = []
            for ident in record.get("artifactIds") or []:
                if ident not in artifact_ids:
                    gaps.append("artifactIds:%s" % ident)
            for index, span in enumerate(record.get("provenance") or []):
                if isinstance(span, dict):
                    target = span.get("artifactId")
                    if target and target not in artifact_ids:
                        gaps.append("provenance[%d].artifactId:%s" % (index, target))
            if gaps:
                for label in gaps:
                    missing.append(("drafts", record["id"], row["item_key"], label,
                                    row["device_id"]))
            else:
                drafts.append(record)
        valid["drafts"] = sorted(drafts, key=lambda item: item["id"])
        draft_ids = {record["id"] for record in drafts}

        assertions = []
        for record, row in self._live_records("assertions"):
            evidence = record.get("evidenceIds") or []
            gaps = ["evidenceIds:%s" % ident for ident in evidence if ident not in artifact_ids]
            if not evidence:
                gaps.append("evidenceIds:(empty)")
            if gaps:
                for label in gaps:
                    missing.append(("assertions", record["id"], row["item_key"], label,
                                    row["device_id"]))
            else:
                assertions.append(record)
        valid["assertions"] = sorted(assertions, key=lambda item: item["id"])

        change_sets = []
        for record, row in self._live_records("changeSets"):
            gaps = []
            for index, entry in enumerate(record.get("items") or []):
                if not isinstance(entry, dict):
                    continue
                for ident in entry.get("evidenceIds") or []:
                    if ident not in artifact_ids:
                        gaps.append("items[%d].evidenceIds:%s" % (index, ident))
                draft_id = entry.get("draftId")
                if draft_id and draft_id not in draft_ids:
                    gaps.append("items[%d].draftId:%s" % (index, draft_id))
            if gaps:
                for label in gaps:
                    missing.append(("changeSets", record["id"], row["item_key"], label,
                                    row["device_id"]))
            else:
                change_sets.append(record)
        valid["changeSets"] = sorted(change_sets, key=lambda item: item["id"])
        return valid, missing

    def _sync_references(self):
        _, missing = self._reference_records()
        current = set()
        for collection, item_id, item_key, label, device in missing:
            current.add((collection, item_id, label))
            text = json.dumps(label, ensure_ascii=False)
            existing = self.db.execute(
                "SELECT 1 FROM sync_conflicts WHERE collection=? AND flight_id=? "
                "AND field='__reference__' AND local_value=? AND resolved IS NULL",
                (collection, item_id, text)).fetchone()
            if existing is None:
                self._conflict(collection, item_id, item_key, "__reference__",
                               label, None, "local", device)
        rows = self.db.execute(
            "SELECT id,collection,flight_id,local_value FROM sync_conflicts "
            "WHERE field='__reference__' AND resolved IS NULL").fetchall()
        for row in rows:
            try:
                label = json.loads(row["local_value"])
            except (TypeError, ValueError):
                label = row["local_value"]
            if (row["collection"], row["flight_id"], label) not in current:
                self.db.execute("UPDATE sync_conflicts SET resolved='kept' WHERE id=?",
                                (row["id"],))

    def _sync_proposal_bases(self, applied_change_sets, touched):
        state = self._current_archive()
        previous = {row["id"]: row for row in state.get("flights") or []
                    if isinstance(row, dict) and row.get("id")}
        touched_flights = touched.get("flights") or set()
        revisions = {}
        rows = self.db.execute("SELECT flight_id FROM sync_entities WHERE deleted=0").fetchall()
        for row in rows:
            ident = row["flight_id"]
            prev = previous.get(ident)
            if prev is None:
                revisions[ident] = 1
                continue
            revision = int(prev.get("revision") or 1)
            if ident in touched_flights:
                fields = self.db.execute(
                    "SELECT field,value FROM sync_fields WHERE flight_id=?", (ident,)).fetchall()
                values = {item["field"]: json.loads(item["value"]) for item in fields}
                changed = any(
                    json.dumps((prev or {}).get(field), sort_keys=True)
                    != json.dumps(values.get(field), sort_keys=True)
                    for field in CONTENT_FIELDS)
                if changed:
                    revision += 1
            revisions[ident] = revision
        for set_id in sorted(applied_change_sets):
            record = self._item_record("changeSets", set_id)
            if record is None:
                continue
            if record.get("status") not in ("proposed", "approved", "conflicted"):
                continue
            current_keys = set()
            for entry in record.get("items") or []:
                if not isinstance(entry, dict):
                    continue
                if entry.get("status", "proposed") != "proposed":
                    continue
                leg_id = entry.get("legId")
                if not leg_id:
                    continue
                base = entry.get("base")
                if base is None:
                    continue
                local_revision = revisions.get(leg_id)
                if local_revision == base:
                    continue
                local_payload = {"legId": leg_id, "revision": local_revision}
                remote_payload = {"legId": leg_id, "base": base}
                current_keys.add((leg_id, local_revision, base))
                local_text = json.dumps(local_payload, ensure_ascii=False, sort_keys=True)
                remote_text = json.dumps(remote_payload, ensure_ascii=False, sort_keys=True)
                existing = self.db.execute(
                    "SELECT 1 FROM sync_conflicts WHERE collection='changeSets' "
                    "AND flight_id=? AND field='__base__' AND local_value=? "
                    "AND remote_value=? AND resolved IS NULL",
                    (set_id, local_text, remote_text)).fetchone()
                if existing is None:
                    self._conflict("changeSets", set_id, set_id, "__base__",
                                   local_payload, remote_payload, "local", self.device_id)
            rows = self.db.execute(
                "SELECT id,local_value,remote_value FROM sync_conflicts "
                "WHERE collection='changeSets' AND flight_id=? AND field='__base__' "
                "AND resolved IS NULL", (set_id,)).fetchall()
            for row in rows:
                try:
                    local_payload = json.loads(row["local_value"])
                    remote_payload = json.loads(row["remote_value"])
                    key = (local_payload.get("legId"), local_payload.get("revision"),
                           remote_payload.get("base"))
                except (TypeError, ValueError, AttributeError):
                    continue
                if key not in current_keys:
                    self.db.execute("UPDATE sync_conflicts SET resolved='kept' WHERE id=?",
                                    (row["id"],))

    # ----------------------------------------------------------- conflicts
    def _conflict(self, collection, flight_id, key, field, local, remote, winner, device):
        self._conflict_count = getattr(self, "_conflict_count", 0) + 1
        self.db.execute(
            "INSERT INTO sync_conflicts(at,collection,flight_id,flight_key,field,local_value,"
            "remote_value,winner,device_id) VALUES(?,?,?,?,?,?,?,?,?)",
            (self._now(), collection, flight_id, key, field,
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
            "collection": row["collection"],
            "flightId": row["flight_id"],
            "flightKey": row["flight_key"],
            "field": row["field"],
            "local": json.loads(row["local_value"]) if row["local_value"] is not None else None,
            "remote": json.loads(row["remote_value"]) if row["remote_value"] is not None else None,
            "winner": row["winner"],
            "deviceId": row["device_id"],
            "resolved": row["resolved"],
            "restorable": (row["collection"] == "flights"
                           and row["field"] not in ("__record__", "__reference__", "__base__")),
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
        if row["field"] in ("__reference__", "__base__") or row["collection"] != "flights":
            raise SyncError("Only flight field conflicts can be restored automatically", 409)
        losing = row["local_value"] if row["winner"] == "remote" else row["remote_value"]
        return {"id": row["id"], "resolved": "restored", "restored": json.loads(losing),
                "flightId": row["flight_id"], "field": row["field"]}

    def mark_resolved(self, ident, status):
        self.db.execute("UPDATE sync_conflicts SET resolved=? WHERE id=?", (status, int(ident)))

    # ------------------------------------------------------------ materialise
    def materialize(self, current, touched):
        """Rebuild the flights and collections an incoming bundle changed."""
        if isinstance(touched, dict):
            touched_map = touched
        else:
            touched_map = {"flights": set(touched or ())}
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
        for ident in sorted(touched_map.get("flights") or ()):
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
        flight_changed = changed
        collections = {collection: current.get(collection) or []
                       for collection in SYNCED_COLLECTIONS}
        if any(touched_map.get(collection) for collection in SYNCED_COLLECTIONS):
            valid, _ = self._reference_records()
            for collection in SYNCED_COLLECTIONS:
                rows = valid.get(collection) or []
                if json.dumps(rows, sort_keys=True) != json.dumps(
                        collections[collection], sort_keys=True):
                    collections[collection] = rows
                    changed = True
        if not changed:
            return current
        flights = [existing[ident] for ident in order if ident in existing]
        if flight_changed:
            seen = set()
            for flight in flights:
                key = flight_key(flight)
                if key in seen:
                    raise SyncError("Sync would create duplicate flight identity %s" % key, 409)
                seen.add(key)
        # Missions, wishes, audit, memory and entity facts still have no
        # operation log of their own, so they are carried over untouched: a
        # merge must never drop a collection the local archive still holds.
        return {"version": SCHEMA_VERSION, "flights": flights,
                "missions": current.get("missions") or [], "wishes": current.get("wishes") or [],
                "audit": current.get("audit") or [],
                "drafts": collections["drafts"],
                "assertions": collections["assertions"],
                "artifacts": collections["artifacts"],
                "changeSets": collections["changeSets"],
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
            "collections": self._collection_counts(),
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
