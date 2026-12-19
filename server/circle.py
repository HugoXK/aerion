"""Local-first Circle: passports, follows, blocks, reports and shared logbooks.

The Circle is a file-exchange protocol that lives entirely inside one
workspace database. A passport is a public document sealed with a content-consistency hash
(handle, avatar, month-level aggregates and the existing public snapshot). A
follow is a two-sided handshake of two hash-sealed documents, so an unreviewed
request grants nothing. A shared logbook is a hash-sealed allow-list of
explicitly chosen flights and never a view onto the ledger: importing one
only writes to the Circle tables, never to `state`.

There is no server, no account, no direct message and no global ranking. The
content-consistency hash protects a document from silent edits; it is not a
proof of human identity, because the local node has no asymmetric key store.
Trust is the out-of-band exchange itself. See docs/THREAT_MODEL.md.
"""
import datetime as dt
import hashlib
import json
import re
import time
import uuid

from schema_runtime import flight_key, is_confirmed

PASSPORT_FORMAT = "aerion-passport-v3"
PASSPORT_VERSION = 3
FOLLOW_FORMAT = "aerion-follow-v1"
LOGBOOK_FORMAT = "aerion-logbook-v1"
PASSPORT_ID = re.compile(r"^pp_[a-f0-9]{32}$")
HANDLE = re.compile(r"^[a-z][a-z0-9_-]{2,23}$")
MONTH = re.compile(r"^\d{4}-\d{2}$")
HEX64 = re.compile(r"^[0-9a-f]{64}$")
INITIALS = re.compile(r"^[A-Z0-9]{1,2}$")
ISO_DATE = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$")
AIRPORT = re.compile(r"^[A-Z0-9]{3}$")
DATE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
CODE = re.compile(r"^[A-Z0-9]{1,10}$")

MAX_DOCUMENT = 512 * 1024
MAX_HANDLE = 24
MAX_DISPLAY = 60
MAX_MONTHS = 120
MAX_PEOPLE = 200
MAX_FLIGHTS = 200
MAX_TRIP_TITLE = 120
MAX_TRIP_BODY = 4000
MAX_REPORT_DETAIL = 500
MAX_REPORTS = 500
MAX_SHARES = 500
MAX_FOLLOWS = 500

AVATAR_TONES = ("signal", "ink", "sky", "sand", "jade", "rose")
REPORT_REASONS = ("spam", "harassment", "impersonation", "privacy", "other")
RESERVED = frozenset({
    "aerion", "admin", "abuse", "api", "circle", "help", "moderation",
    "official", "root", "security", "settings", "support", "system",
})

# Explicit allow-list for a shared leg. Private fields (registration, seat,
# note) and the free-form risk surface are never copied, even when a share
# document is edited by hand.
SHARE_FIELDS = ("date", "from", "to", "marketingCarrier", "operatingCarrier",
                "flightNumber", "aircraftActual", "status")
# The wire shape of a shared leg stays v3: a peer reads a status and nothing
# else, so an inbound document is validated against the traveller's own
# statement. The local gate is the passenger experience (is_confirmed).
FLOWN = ("flown", "diverted")

SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS circle_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS circle_passports(
  passport_id TEXT PRIMARY KEY,
  handle TEXT NOT NULL,
  document TEXT NOT NULL,
  imported INTEGER NOT NULL DEFAULT 1,
  revoked INTEGER NOT NULL DEFAULT 0,
  created TEXT NOT NULL,
  updated TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS circle_follows(
  peer_id TEXT NOT NULL,
  direction TEXT NOT NULL CHECK(direction IN ('in','out')),
  state TEXT NOT NULL CHECK(state IN ('pending','accepted','revoked')),
  request TEXT,
  accept TEXT,
  created TEXT NOT NULL,
  updated TEXT NOT NULL,
  PRIMARY KEY(peer_id, direction)
);
CREATE TABLE IF NOT EXISTS circle_blocks(
  peer_id TEXT PRIMARY KEY,
  handle TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  created TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS circle_reports(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  peer_id TEXT NOT NULL,
  handle TEXT NOT NULL,
  reason TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  evidence TEXT NOT NULL DEFAULT '',
  created TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  resolved TEXT
);
CREATE TABLE IF NOT EXISTS circle_trips(
  id TEXT PRIMARY KEY,
  flight_id TEXT NOT NULL UNIQUE,
  flight_key TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  created TEXT NOT NULL,
  updated TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS circle_shares(
  share_id TEXT PRIMARY KEY,
  direction TEXT NOT NULL CHECK(direction IN ('in','out')),
  peer_id TEXT NOT NULL DEFAULT '',
  audience TEXT NOT NULL DEFAULT '[]',
  document TEXT NOT NULL,
  created TEXT NOT NULL,
  revoked INTEGER NOT NULL DEFAULT 0
);
"""

PASSPORT_KEYS = ("format", "passportVersion", "passportId", "handle",
                 "displayName", "avatar", "months", "snapshot",
                 "publishedAt", "revokedAt")
FOLLOW_KEYS = ("format", "kind", "fromPassport", "to", "at", "nonce", "request")
LOGBOOK_KEYS = ("format", "shareId", "fromPassport", "to", "flights",
                "created", "revokedAt")
AVATAR_KEYS = ("initials", "tone")
MONTH_KEYS = ("month", "flights", "km")
TRIP_KEYS = ("title", "body")
PEER_KEYS = ("passportId", "handle")


class CircleError(Exception):
    def __init__(self, message, status=400):
        super().__init__(message)
        self.status = status


def _iso(value=None):
    if value is None:
        value = dt.datetime.now(dt.timezone.utc)
    if isinstance(value, (int, float)):
        value = dt.datetime.fromtimestamp(value, dt.timezone.utc)
    if isinstance(value, str):
        text = value.strip()
        if not text or len(text) > 64:
            raise CircleError("Circle timestamp must be a short ISO-8601 string")
        try:
            value = dt.datetime.fromisoformat(text.replace("Z", "+00:00"))
        except ValueError as error:
            raise CircleError("Circle timestamp must be ISO-8601") from error
    if not isinstance(value, dt.datetime):
        raise CircleError("Circle timestamp must be ISO-8601")
    if value.tzinfo is None:
        value = value.replace(tzinfo=dt.timezone.utc)
    return value.astimezone(dt.timezone.utc).isoformat()


def _text(value, name, maximum=200, minimum=1):
    if not isinstance(value, str):
        raise CircleError("Circle %s must be text" % name)
    value = value.strip()
    if len(value) < minimum or len(value) > maximum:
        raise CircleError("Circle %s length is invalid" % name)
    if any(ord(char) < 32 and char not in "\n\t" for char in value):
        raise CircleError("Circle %s contains control characters" % name)
    return value


def _single(value, name, maximum=200):
    text = _text(value, name, maximum)
    if any(char in "\r\n\t" for char in text):
        raise CircleError("Circle %s must be a single line" % name)
    return text


def _document(value, name):
    if not isinstance(value, dict):
        raise CircleError("Circle %s must be a JSON object" % name)
    try:
        size = len(json.dumps(value, ensure_ascii=False).encode("utf-8"))
    except (TypeError, ValueError) as error:
        raise CircleError("Circle %s is not JSON" % name) from error
    if size > MAX_DOCUMENT:
        raise CircleError("Circle %s is too large" % name, 413)
    return value


def _exact(value, keys, name):
    if set(value) != set(keys):
        raise CircleError("Circle %s must exactly match its allow-list" % name)
    return value


def _sign(canonical):
    payload = json.dumps(canonical, ensure_ascii=False, separators=(",", ":"))
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


def _initials(name, handle):
    words = [re.sub(r"[^A-Za-z0-9]", "", word) for word in str(name or handle).split()]
    words = [word for word in words if word]
    if not words:
        return handle[:2].upper() or "AE"
    if len(words) > 1:
        return (words[0][0] + words[1][0]).upper()
    return words[0][:2].upper()


def _avatar(initials, tone):
    if not isinstance(initials, str) or not INITIALS.match(initials):
        raise CircleError("Circle avatar initials are invalid")
    if tone not in AVATAR_TONES:
        raise CircleError("Circle avatar tone is invalid")
    return {"initials": initials, "tone": tone}


def _months(value):
    if not isinstance(value, list) or len(value) > MAX_MONTHS:
        raise CircleError("Circle passport months are invalid")
    clean, seen = [], set()
    for entry in value:
        if not isinstance(entry, dict):
            raise CircleError("Circle passport month must be an object")
        _exact(entry, MONTH_KEYS, "passport month")
        month = entry.get("month")
        if not isinstance(month, str) or not MONTH.match(month):
            raise CircleError("Circle passport month is invalid")
        if not 1 <= int(month[5:]) <= 12:
            raise CircleError("Circle passport month is invalid")
        if month in seen:
            raise CircleError("Circle passport months must be unique")
        seen.add(month)
        flights, km = entry.get("flights"), entry.get("km")
        if (not isinstance(flights, int) or isinstance(flights, bool) or flights < 0
                or not isinstance(km, int) or isinstance(km, bool) or km < 0
                or km > 100000000):
            raise CircleError("Circle passport month values are invalid")
        clean.append({"month": month, "flights": flights, "km": km})
    return clean


def _peer(value):
    _exact(value, PEER_KEYS, "passport reference")
    ident = value.get("passportId")
    if not isinstance(ident, str) or not PASSPORT_ID.match(ident):
        raise CircleError("Circle passport reference is invalid")
    handle = _single(value.get("handle"), "handle", MAX_HANDLE)
    if not HANDLE.match(handle):
        raise CircleError("Circle handle is invalid")
    return {"passportId": ident, "handle": handle}


class CircleStore:
    """Owns the Circle tables of one workspace database.

    The caller holds the workspace lock. Documents carry a plain SHA-256
    content-consistency hash; this proves integrity and revocation, not human
    identity.
    """

    def __init__(self, db, validate_snapshot=None, clock=None):
        self.db = db
        self.clock = clock or time.time
        self.validate_snapshot = validate_snapshot
        self.db.executescript(SCHEMA_SQL)
        self.passport_id = self._meta("passport_id") or self._seed(
            "passport_id", "pp_" + uuid.uuid4().hex)

    # ---------------------------------------------------------------- meta
    def _now(self):
        return _iso(self.clock())

    def _meta(self, key):
        row = self.db.execute("SELECT value FROM circle_meta WHERE key=?", (key,)).fetchone()
        return row[0] if row else None

    def _set_meta(self, key, value):
        self.db.execute("INSERT INTO circle_meta(key,value) VALUES(?,?) "
                        "ON CONFLICT(key) DO UPDATE SET value=excluded.value", (key, value))

    def _seed(self, key, value):
        self._set_meta(key, value)
        return value

    def _handle(self):
        return self._meta("handle") or ""

    def _display(self):
        return self._meta("display_name") or self._handle()

    def _tone(self):
        return self._meta("avatar_tone") or "signal"

    def _initials(self):
        return self._meta("initials") or _initials(self._display(), self._handle() or "ae")

    # ------------------------------------------------------------ identity
    def identity(self):
        document = self._own_document()
        return {
            "passportId": self.passport_id,
            "handle": self._handle(),
            "displayName": self._display(),
            "avatar": {"initials": self._initials(), "tone": self._tone()},
            "published": document is not None,
            "publishedAt": document.get("publishedAt") if document else None,
            "revokedAt": document.get("revokedAt") if document else None,
            "signature": document.get("signature") if document else None,
            "months": document.get("months") if document else [],
        }

    def set_identity(self, handle, display_name, tone):
        handle = _single(handle, "handle", MAX_HANDLE).lower()
        if not HANDLE.match(handle):
            raise CircleError("Handle must be 3-24 characters: a letter, then letters, digits, - or _")
        if handle in RESERVED:
            raise CircleError("That handle is reserved")
        display_name = _single(display_name or handle, "display name", MAX_DISPLAY)
        if tone not in AVATAR_TONES:
            raise CircleError("Avatar tone is invalid")
        self._set_meta("handle", handle)
        self._set_meta("display_name", display_name)
        self._set_meta("avatar_tone", tone)
        self._set_meta("initials", _initials(display_name, handle))
        return self.identity()

    # ------------------------------------------------------------ passport
    def _passport_canonical(self, document):
        canonical = {}
        for key in PASSPORT_KEYS:
            if key == "signature":
                continue
            canonical[key] = document.get(key)
        return canonical

    def _sign_passport(self, document):
        return _sign(self._passport_canonical(document))

    def _validate_snapshot(self, snapshot):
        if self.validate_snapshot is None:
            raise CircleError("Passport snapshot validation is unavailable")
        try:
            self.validate_snapshot(snapshot)
        except CircleError:
            raise
        except Exception as error:
            raise CircleError("Passport snapshot is invalid: %s" % error)
        if snapshot.get("revokedAt"):
            raise CircleError("A revoked public snapshot cannot be embedded in a passport", 410)

    def _validate_passport(self, value, allow_revoked=False):
        document = _document(value, "passport")
        _exact(document, tuple(PASSPORT_KEYS) + ("signature",), "passport")
        if document.get("format") != PASSPORT_FORMAT:
            raise CircleError("Unsupported passport format")
        if document.get("passportVersion") != PASSPORT_VERSION:
            raise CircleError("Unsupported passport version")
        ident = document.get("passportId")
        if not isinstance(ident, str) or not PASSPORT_ID.match(ident):
            raise CircleError("Passport id is invalid")
        handle = _single(document.get("handle"), "handle", MAX_HANDLE)
        if not HANDLE.match(handle) or handle in RESERVED:
            raise CircleError("Passport handle is invalid")
        display = _single(document.get("displayName"), "display name", MAX_DISPLAY)
        avatar = document.get("avatar")
        if not isinstance(avatar, dict):
            raise CircleError("Passport avatar is invalid")
        _exact(avatar, AVATAR_KEYS, "passport avatar")
        avatar = _avatar(avatar.get("initials"), avatar.get("tone"))
        months = _months(document.get("months"))
        snapshot = document.get("snapshot")
        if not isinstance(snapshot, dict):
            raise CircleError("Passport snapshot is missing")
        self._validate_snapshot(snapshot)
        published = _iso(document.get("publishedAt"))
        revoked = document.get("revokedAt")
        if revoked is not None:
            if not allow_revoked:
                raise CircleError("Passport has been revoked", 410)
            revoked = _iso(revoked)
        signature = document.get("signature")
        if not isinstance(signature, str) or not HEX64.match(signature):
            raise CircleError("Passport consistency hash is missing")
        if self._sign_passport(document) != signature:
            raise CircleError("Passport consistency hash does not match its content")
        return {
            "format": PASSPORT_FORMAT,
            "passportVersion": PASSPORT_VERSION,
            "passportId": ident,
            "handle": handle,
            "displayName": display,
            "avatar": avatar,
            "months": months,
            "snapshot": snapshot,
            "publishedAt": published,
            "revokedAt": revoked,
            "signature": signature,
        }

    def _seal_passport(self, snapshot, months, published_at=None, revoked_at=None):
        document = {
            "format": PASSPORT_FORMAT,
            "passportVersion": PASSPORT_VERSION,
            "passportId": self.passport_id,
            "handle": self._handle(),
            "displayName": self._display(),
            "avatar": {"initials": self._initials(), "tone": self._tone()},
            "months": months,
            "snapshot": snapshot,
            "publishedAt": published_at or self._now(),
            "revokedAt": revoked_at,
        }
        document["signature"] = self._sign_passport(document)
        return document

    def _own_document(self):
        row = self.db.execute("SELECT document FROM circle_passports "
                              "WHERE passport_id=? AND imported=0", (self.passport_id,)).fetchone()
        return json.loads(row[0]) if row else None

    def _store_document(self, document, imported):
        stamp = self._now()
        if imported:
            existing = self.db.execute("SELECT 1 FROM circle_passports WHERE passport_id=?",
                                       (document["passportId"],)).fetchone()
            if existing is None:
                total = self.db.execute(
                    "SELECT COUNT(*) FROM circle_passports WHERE imported=1").fetchone()[0]
                if int(total) >= MAX_PEOPLE:
                    raise CircleError("This workspace has reached the passport limit", 409)
        self.db.execute(
            "INSERT INTO circle_passports(passport_id,handle,document,imported,revoked,created,updated) "
            "VALUES(?,?,?,?,?,?,?) ON CONFLICT(passport_id) DO UPDATE SET "
            "handle=excluded.handle, document=excluded.document, revoked=excluded.revoked, "
            "updated=excluded.updated",
            (document["passportId"], document["handle"], json.dumps(document, ensure_ascii=False),
             1 if imported else 0, 1 if document.get("revokedAt") else 0, stamp, stamp))

    def publish(self, snapshot, months):
        if not self._handle():
            raise CircleError("Set a handle before publishing a passport")
        self._validate_snapshot(snapshot)
        months = _months(months)
        document = self._seal_passport(snapshot, months)
        self._store_document(document, imported=False)
        return {"passport": document, "identity": self.identity()}

    def revoke_passport(self):
        document = self._own_document()
        if document is None:
            raise CircleError("Passport has not been published", 404)
        if document.get("revokedAt"):
            return {"passport": document, "identity": self.identity()}
        revoked = dict(document)
        revoked["revokedAt"] = self._now()
        revoked["signature"] = self._sign_passport(revoked)
        self._store_document(revoked, imported=False)
        self.db.execute("UPDATE circle_follows SET state='revoked', updated=? "
                        "WHERE state IN ('pending','accepted')", (self._now(),))
        self._revoke_outgoing_shares()
        return {"passport": revoked, "identity": self.identity()}

    def passport_document(self):
        document = self._own_document()
        if document is None:
            raise CircleError("Passport has not been published", 404)
        return document

    def _peer_summary(self, row):
        document = json.loads(row["document"])
        block = self.db.execute("SELECT 1 FROM circle_blocks WHERE peer_id=?",
                                (row["passport_id"],)).fetchone()
        follows = {item["direction"]: item["state"] for item in self.db.execute(
            "SELECT direction,state FROM circle_follows WHERE peer_id=?",
            (row["passport_id"],)).fetchall()}
        return {
            "passportId": row["passport_id"],
            "handle": document.get("handle"),
            "displayName": document.get("displayName"),
            "avatar": document.get("avatar"),
            "publishedAt": document.get("publishedAt"),
            "revokedAt": document.get("revokedAt"),
            "importedAt": row["created"],
            "blocked": block is not None,
            "follow": {"in": follows.get("in"), "out": follows.get("out")},
        }

    def passports(self):
        rows = self.db.execute("SELECT * FROM circle_passports WHERE imported=1 "
                               "ORDER BY handle COLLATE NOCASE").fetchall()
        return [self._peer_summary(row) for row in rows]

    def _peer_row(self, peer_id):
        if not isinstance(peer_id, str) or not PASSPORT_ID.match(peer_id):
            raise CircleError("Passport not found", 404)
        row = self.db.execute("SELECT * FROM circle_passports WHERE passport_id=? AND imported=1",
                              (peer_id,)).fetchone()
        if row is None:
            raise CircleError("Import that passport before using it", 404)
        return row

    def _require_own_passport(self):
        document = self._own_document()
        if document is None:
            raise CircleError("Publish your passport before using Circle", 409)
        if document.get("revokedAt"):
            raise CircleError("Your passport is revoked; publish it again first", 410)
        return document

    def _blocked(self, peer_id):
        return self.db.execute("SELECT 1 FROM circle_blocks WHERE peer_id=?",
                               (peer_id,)).fetchone() is not None

    def import_passport(self, value):
        document = self._validate_passport(value, allow_revoked=True)
        if document["passportId"] == self.passport_id:
            raise CircleError("That is your own passport")
        if self._blocked(document["passportId"]):
            raise CircleError("This passport is blocked on this device", 403)
        existing = self.db.execute("SELECT 1 FROM circle_passports WHERE passport_id=?",
                                   (document["passportId"],)).fetchone()
        if document["revokedAt"]:
            if existing:
                self._store_document(document, imported=True)
                self.db.execute("UPDATE circle_follows SET state='revoked', updated=? "
                                "WHERE peer_id=?", (self._now(), document["passportId"]))
                self._hide_shares_from(document["passportId"])
            raise CircleError("That passport has been revoked", 410)
        self._store_document(document, imported=True)
        row = self.db.execute("SELECT * FROM circle_passports WHERE passport_id=?",
                              (document["passportId"],)).fetchone()
        return {"imported": True, "passport": self._peer_summary(row)}

    # -------------------------------------------------------------- follows
    def _follow_row(self, peer_id, direction):
        return self.db.execute("SELECT * FROM circle_follows WHERE peer_id=? AND direction=?",
                               (peer_id, direction)).fetchone()

    def _follow_document(self, kind, peer_id, request_nonce=None):
        own = self._require_own_passport()
        peer = self._peer_row(peer_id)
        if self._blocked(peer_id):
            raise CircleError("This passport is blocked on this device", 403)
        peer_doc = json.loads(peer["document"])
        if peer_doc.get("revokedAt"):
            raise CircleError("That passport has been revoked", 410)
        document = {
            "format": FOLLOW_FORMAT,
            "kind": kind,
            "fromPassport": own,
            "to": {"passportId": peer_id, "handle": peer_doc["handle"]},
            "at": self._now(),
            "nonce": "flw_" + uuid.uuid4().hex,
            "request": request_nonce,
        }
        document["signature"] = _sign(document)
        return document

    def _validate_follow(self, value):
        document = _document(value, "follow document")
        _exact(document, tuple(FOLLOW_KEYS) + ("signature",), "follow document")
        if document.get("format") != FOLLOW_FORMAT:
            raise CircleError("Unsupported follow document")
        kind = document.get("kind")
        if kind not in ("request", "accept"):
            raise CircleError("Follow document kind must be request or accept")
        sender = self._validate_passport(document.get("fromPassport"))
        target = _peer(document.get("to"))
        at = _iso(document.get("at"))
        nonce = _single(document.get("nonce"), "follow nonce", 64)
        if not re.match(r"^flw_[a-f0-9]{32}$", nonce):
            raise CircleError("Follow document nonce is invalid")
        request = document.get("request")
        if kind == "request":
            if request is not None:
                raise CircleError("A follow request cannot name a previous request")
        elif not isinstance(request, str) or not re.match(r"^flw_[a-f0-9]{32}$", request):
            raise CircleError("A follow acceptance must reference a request")
        signature = document.get("signature")
        if not isinstance(signature, str) or not HEX64.match(signature):
            raise CircleError("Follow document consistency hash is missing")
        canonical = {key: document.get(key) for key in FOLLOW_KEYS}
        if _sign(canonical) != signature:
            raise CircleError("Follow document consistency hash does not match its content")
        return dict(document, fromPassport=sender, to=target, at=at, nonce=nonce,
                    request=request, signature=signature)

    def _store_follow(self, peer_id, direction, state, request=None, accept=None):
        stamp = self._now()
        existing = self._follow_row(peer_id, direction)
        if existing is None:
            total = self.db.execute("SELECT COUNT(*) FROM circle_follows").fetchone()[0]
            if int(total) >= MAX_FOLLOWS:
                raise CircleError("This workspace has reached the follow limit", 409)
            self.db.execute(
                "INSERT INTO circle_follows(peer_id,direction,state,request,accept,created,updated) "
                "VALUES(?,?,?,?,?,?,?)",
                (peer_id, direction, state,
                 json.dumps(request, ensure_ascii=False) if request else None,
                 json.dumps(accept, ensure_ascii=False) if accept else None,
                 stamp, stamp))
        else:
            self.db.execute(
                "UPDATE circle_follows SET state=?, request=COALESCE(?,request), "
                "accept=COALESCE(?,accept), updated=? WHERE peer_id=? AND direction=?",
                (state, json.dumps(request, ensure_ascii=False) if request else None,
                 json.dumps(accept, ensure_ascii=False) if accept else None, stamp,
                 peer_id, direction))

    def request_follow(self, peer_id):
        self._require_own_passport()
        if self._blocked(peer_id):
            raise CircleError("This passport is blocked on this device", 403)
        existing = self._follow_row(peer_id, "out")
        if existing and existing["state"] == "accepted":
            raise CircleError("You already follow this passport", 409)
        document = self._follow_document("request", peer_id)
        self._store_follow(peer_id, "out", "pending", request=document)
        return document

    def accept_follow(self, peer_id):
        self._require_own_passport()
        incoming = self._follow_row(peer_id, "in")
        if incoming is None:
            raise CircleError("No follow request from that passport", 404)
        if incoming["state"] == "accepted":
            raise CircleError("That follow request is already accepted", 409)
        if incoming["state"] == "revoked":
            raise CircleError("That follow request was revoked", 410)
        request = json.loads(incoming["request"])
        document = self._follow_document("accept", peer_id, request_nonce=request["nonce"])
        self._store_follow(peer_id, "in", "accepted", accept=document)
        return document

    def import_follow(self, value):
        document = self._validate_follow(value)
        sender = document["fromPassport"]
        target = document["to"]
        if target["passportId"] != self.passport_id:
            raise CircleError("That follow document is addressed to another passport", 403)
        if sender["passportId"] == self.passport_id:
            raise CircleError("That follow document is from your own passport")
        if self._blocked(sender["passportId"]):
            raise CircleError("This passport is blocked on this device", 403)
        if document["kind"] == "request":
            self._require_own_passport()
            self._store_document(sender, imported=True)
            existing = self._follow_row(sender["passportId"], "in")
            if existing and existing["state"] == "accepted":
                return {"kind": "request", "state": "accepted", "peer": self._peer_summary(
                    self._peer_row(sender["passportId"]))}
            self._store_follow(sender["passportId"], "in", "pending", request=document)
            return {"kind": "request", "state": "pending", "peer": self._peer_summary(
                self._peer_row(sender["passportId"]))}
        # An acceptance names the accepter in fromPassport and this node as to.
        outgoing = self._follow_row(sender["passportId"], "out")
        if outgoing is None or outgoing["state"] == "revoked":
            raise CircleError("No follow request is waiting for that passport", 409)
        request = json.loads(outgoing["request"])
        if request["nonce"] != document["request"]:
            raise CircleError("The acceptance does not match the follow request", 409)
        self._store_document(sender, imported=True)
        self._store_follow(sender["passportId"], "out", "accepted", accept=document)
        return {"kind": "accept", "state": "accepted", "peer": self._peer_summary(
            self._peer_row(sender["passportId"]))}

    def follows(self):
        rows = self.db.execute(
            "SELECT * FROM circle_follows ORDER BY updated DESC, peer_id").fetchall()
        out = []
        for row in rows:
            peer = self.db.execute("SELECT * FROM circle_passports WHERE passport_id=?",
                                   (row["peer_id"],)).fetchone()
            document = json.loads(peer["document"]) if peer else {}
            out.append({
                "peerId": row["peer_id"],
                "handle": document.get("handle") or row["peer_id"],
                "displayName": document.get("displayName"),
                "avatar": document.get("avatar"),
                "direction": row["direction"],
                "state": row["state"],
                "created": row["created"],
                "updated": row["updated"],
            })
        return out

    def revoke_follow(self, peer_id, direction=None):
        if direction not in (None, "in", "out"):
            raise CircleError("Follow direction must be in or out")
        rows = self.db.execute("SELECT direction FROM circle_follows WHERE peer_id=?",
                               (peer_id,)).fetchall()
        if not rows:
            raise CircleError("Follow not found", 404)
        if direction is None:
            self.db.execute("DELETE FROM circle_follows WHERE peer_id=?", (peer_id,))
        else:
            self.db.execute("DELETE FROM circle_follows WHERE peer_id=? AND direction=?",
                            (peer_id, direction))
        return {"peerId": peer_id, "revoked": direction or "both"}

    def _accepted_peer_ids(self):
        rows = self.db.execute(
            "SELECT DISTINCT peer_id FROM circle_follows WHERE state='accepted' "
            "AND peer_id NOT IN (SELECT peer_id FROM circle_blocks)").fetchall()
        return [row[0] for row in rows if self.db.execute(
            "SELECT 1 FROM circle_passports WHERE passport_id=? AND revoked=0",
            (row[0],)).fetchone() is not None]

    def _is_accepted(self, peer_id):
        row = self.db.execute(
            "SELECT 1 FROM circle_follows WHERE peer_id=? AND state='accepted'",
            (peer_id,)).fetchone()
        return row is not None

    # --------------------------------------------------------------- blocks
    def blocks(self):
        rows = self.db.execute("SELECT * FROM circle_blocks ORDER BY created DESC").fetchall()
        return [{"peerId": row["peer_id"], "handle": row["handle"],
                 "reason": row["reason"], "created": row["created"]} for row in rows]

    def block(self, peer_id, reason=""):
        row = self._peer_row(peer_id)
        document = json.loads(row["document"])
        reason = _text(reason or "", "block reason", 200, minimum=0)
        total = self.db.execute("SELECT COUNT(*) FROM circle_blocks").fetchone()[0]
        existing = self.db.execute("SELECT 1 FROM circle_blocks WHERE peer_id=?",
                                   (peer_id,)).fetchone()
        if existing is None and int(total) >= MAX_PEOPLE:
            raise CircleError("This workspace has reached the block limit", 409)
        self.db.execute(
            "INSERT INTO circle_blocks(peer_id,handle,reason,created) VALUES(?,?,?,?) "
            "ON CONFLICT(peer_id) DO UPDATE SET reason=excluded.reason",
            (peer_id, document["handle"], reason, self._now()))
        self.db.execute("DELETE FROM circle_follows WHERE peer_id=?", (peer_id,))
        self._hide_shares_from(peer_id)
        return {"peerId": peer_id, "handle": document["handle"], "blocked": True}

    def unblock(self, peer_id):
        cursor = self.db.execute("DELETE FROM circle_blocks WHERE peer_id=?", (peer_id,))
        if cursor.rowcount == 0:
            raise CircleError("Block not found", 404)
        return {"peerId": peer_id, "blocked": False}

    def _revoke_outgoing_shares(self, peer_id=None):
        rows = self.db.execute("SELECT share_id,audience,document FROM circle_shares "
                               "WHERE direction='out' AND revoked=0").fetchall()
        stamp = self._now()
        for row in rows:
            if peer_id is not None:
                audience = json.loads(row["audience"])
                if not any(peer.get("passportId") == peer_id for peer in audience):
                    continue
            document = json.loads(row["document"])
            if not document.get("revokedAt"):
                document["revokedAt"] = stamp
                document["signature"] = _sign({key: document.get(key) for key in LOGBOOK_KEYS})
            self.db.execute("UPDATE circle_shares SET revoked=1, document=? WHERE share_id=?",
                            (json.dumps(document, ensure_ascii=False), row["share_id"]))

    def _hide_shares_from(self, peer_id):
        rows = self.db.execute("SELECT share_id,document FROM circle_shares "
                               "WHERE direction='in' AND peer_id=? AND revoked=0",
                               (peer_id,)).fetchall()
        stamp = self._now()
        for row in rows:
            document = json.loads(row["document"])
            if not document.get("revokedAt"):
                document["revokedAt"] = stamp
                document["signature"] = _sign({key: document.get(key) for key in LOGBOOK_KEYS})
            self.db.execute("UPDATE circle_shares SET revoked=1, document=? WHERE share_id=?",
                            (json.dumps(document, ensure_ascii=False), row["share_id"]))
        self._revoke_outgoing_shares(peer_id)

    # -------------------------------------------------------------- reports
    def _report_row(self, row):
        return {"id": row["id"], "peerId": row["peer_id"], "handle": row["handle"],
                "reason": row["reason"], "detail": row["detail"],
                "evidence": row["evidence"], "created": row["created"],
                "status": row["status"], "resolved": row["resolved"]}

    def report(self, peer_id, reason, detail="", evidence=""):
        row = self._peer_row(peer_id)
        document = json.loads(row["document"])
        if reason not in REPORT_REASONS:
            raise CircleError("Report reason is invalid")
        detail = _text(detail or "", "report detail", MAX_REPORT_DETAIL, minimum=0)
        evidence = _single(evidence or "passport", "report evidence", 60)
        stamp = self._now()
        self.db.execute(
            "INSERT INTO circle_reports(peer_id,handle,reason,detail,evidence,created) "
            "VALUES(?,?,?,?,?,?)",
            (peer_id, document["handle"], reason, detail, evidence, stamp))
        self.db.execute("DELETE FROM circle_reports WHERE id NOT IN "
                        "(SELECT id FROM circle_reports ORDER BY id DESC LIMIT ?)",
                        (MAX_REPORTS,))
        ident = self.db.execute("SELECT last_insert_rowid()").fetchone()[0]
        return self._report_row(self.db.execute("SELECT * FROM circle_reports WHERE id=?",
                                                (ident,)).fetchone())

    def moderation(self):
        rows = self.db.execute("SELECT * FROM circle_reports ORDER BY id DESC").fetchall()
        open_count = self.db.execute("SELECT COUNT(*) FROM circle_reports "
                                     "WHERE status='open'").fetchone()[0]
        return {"reports": [self._report_row(row) for row in rows],
                "open": int(open_count), "reasons": list(REPORT_REASONS)}

    def resolve_report(self, ident, action):
        if action not in ("dismiss", "remove"):
            raise CircleError("Moderation action must be dismiss or remove")
        try:
            value = int(ident)
        except (TypeError, ValueError) as error:
            raise CircleError("Report not found", 404) from error
        row = self.db.execute("SELECT * FROM circle_reports WHERE id=?", (value,)).fetchone()
        if row is None:
            raise CircleError("Report not found", 404)
        if row["status"] != "open":
            raise CircleError("Report is already resolved", 409)
        stamp = self._now()
        status = "removed" if action == "remove" else "dismissed"
        self.db.execute("UPDATE circle_reports SET status=?, resolved=? WHERE id=?",
                        (status, stamp, value))
        if action == "remove":
            try:
                self.block(row["peer_id"], "moderation:remove")
            except CircleError:
                pass
        return self._report_row(self.db.execute("SELECT * FROM circle_reports WHERE id=?",
                                                (value,)).fetchone())

    # ---------------------------------------------------------------- trips
    def _trip_row(self, row):
        return {"id": row["id"], "flightId": row["flight_id"],
                "flightKey": row["flight_key"], "title": row["title"],
                "body": row["body"], "created": row["created"],
                "updated": row["updated"]}

    def trips(self):
        rows = self.db.execute("SELECT * FROM circle_trips ORDER BY updated DESC").fetchall()
        return [self._trip_row(row) for row in rows]

    def save_trip(self, flight_id, title, body, state):
        flight_id = _single(flight_id, "flight id", 100)
        flights = {flight.get("id"): flight for flight in state.get("flights") or []
                   if isinstance(flight, dict)}
        flight = flights.get(flight_id)
        if flight is None:
            raise CircleError("Flight not found in this workspace", 404)
        if not is_confirmed(flight):
            raise CircleError("Only a leg with a confirmed passenger experience can carry a trip report")
        title = _single(title, "trip title", MAX_TRIP_TITLE)
        body = _text(body, "trip body", MAX_TRIP_BODY)
        stamp = self._now()
        existing = self.db.execute("SELECT * FROM circle_trips WHERE flight_id=?",
                                   (flight_id,)).fetchone()
        if existing:
            self.db.execute("UPDATE circle_trips SET title=?, body=?, flight_key=?, updated=? "
                            "WHERE flight_id=?",
                            (title, body, flight_key(flight), stamp, flight_id))
            ident = existing["id"]
        else:
            ident = "trip_" + uuid.uuid4().hex
            self.db.execute(
                "INSERT INTO circle_trips(id,flight_id,flight_key,title,body,created,updated) "
                "VALUES(?,?,?,?,?,?,?)",
                (ident, flight_id, flight_key(flight), title, body, stamp, stamp))
        return self._trip_row(self.db.execute("SELECT * FROM circle_trips WHERE id=?",
                                              (ident,)).fetchone())

    def delete_trip(self, ident):
        cursor = self.db.execute("DELETE FROM circle_trips WHERE id=?", (ident,))
        if cursor.rowcount == 0:
            raise CircleError("Trip report not found", 404)
        return {"id": ident, "deleted": True}

    def _trip_for(self, flight_id):
        row = self.db.execute("SELECT * FROM circle_trips WHERE flight_id=?",
                              (flight_id,)).fetchone()
        return self._trip_row(row) if row else None

    # --------------------------------------------------------------- shares
    def _public_flight(self, flight, trip):
        if not is_confirmed(flight):
            raise CircleError("Only a leg with a confirmed passenger experience can be shared")
        out = {}
        for key in SHARE_FIELDS:
            value = flight.get(key)
            if value in (None, ""):
                continue
            out[key] = value
        out["flightKey"] = flight_key(flight)
        if trip:
            out["trip"] = {"title": trip["title"], "body": trip["body"]}
        return out

    def _validate_shared_flight(self, value):
        flight = _document(value, "shared flight")
        allowed = set(SHARE_FIELDS) | {"flightKey", "trip"}
        if set(flight) - allowed:
            raise CircleError("Shared flight carries a field outside the allow-list")
        if flight.get("status") not in FLOWN:
            raise CircleError("Shared flight status is invalid")
        date = _single(flight.get("date"), "shared date", 10)
        if not DATE.match(date):
            raise CircleError("Shared flight date is invalid")
        try:
            parsed = dt.date.fromisoformat(date)
        except ValueError as error:
            raise CircleError("Shared flight date is not a calendar date") from error
        if not 1900 <= parsed.year <= 2100:
            raise CircleError("Shared flight date is outside the supported range")
        for key in ("from", "to"):
            code = _single(flight.get(key), "shared airport", 3)
            if not AIRPORT.match(code):
                raise CircleError("Shared flight airport is invalid")
        for key in ("marketingCarrier", "operatingCarrier", "flightNumber", "aircraftActual"):
            if key in flight:
                code = _single(flight.get(key), "shared code", 10)
                if not CODE.match(code):
                    raise CircleError("Shared flight code is invalid")
        computed = flight_key(flight)
        if flight.get("flightKey") != computed:
            raise CircleError("Shared flight identity does not match its content")
        trip = flight.get("trip")
        if trip is not None:
            if not isinstance(trip, dict):
                raise CircleError("Shared trip report is invalid")
            _exact(trip, TRIP_KEYS, "shared trip report")
            trip = {"title": _single(trip.get("title"), "shared trip title", MAX_TRIP_TITLE),
                    "body": _text(trip.get("body"), "shared trip body", MAX_TRIP_BODY)}
        return dict(flight, trip=trip)

    def share(self, flight_ids, state):
        own = self._require_own_passport()
        if not isinstance(flight_ids, list) or not flight_ids or len(flight_ids) > MAX_FLIGHTS:
            raise CircleError("Choose between 1 and %d flights to share" % MAX_FLIGHTS)
        identifiers = []
        for ident in flight_ids:
            ident = _single(ident, "flight id", 100)
            if ident in identifiers:
                raise CircleError("A shared flight cannot be listed twice")
            identifiers.append(ident)
        audience_ids = self._accepted_peer_ids()
        if not audience_ids:
            raise CircleError("A shared logbook needs at least one accepted follow", 409)
        flights = {flight.get("id"): flight for flight in state.get("flights") or []
                   if isinstance(flight, dict)}
        shared = []
        for ident in identifiers:
            flight = flights.get(ident)
            if flight is None:
                raise CircleError("Flight not found in this workspace", 404)
            shared.append(self._public_flight(flight, self._trip_for(ident)))
        audience = []
        for peer_id in audience_ids:
            row = self.peer_row(peer_id)
            document = json.loads(row["document"])
            audience.append({"passportId": peer_id, "handle": document["handle"]})
        document = {
            "format": LOGBOOK_FORMAT,
            "shareId": "shr_" + uuid.uuid4().hex,
            "fromPassport": own,
            "to": audience,
            "flights": shared,
            "created": self._now(),
            "revokedAt": None,
        }
        document["signature"] = _sign(document)
        self.db.execute(
            "INSERT INTO circle_shares(share_id,direction,peer_id,audience,document,created,revoked) "
            "VALUES(?,?,?,?,?,?,0)",
            (document["shareId"], "out", "", json.dumps(audience, ensure_ascii=False),
             json.dumps(document, ensure_ascii=False), document["created"]))
        self.db.execute("DELETE FROM circle_shares WHERE share_id NOT IN "
                        "(SELECT share_id FROM circle_shares ORDER BY created DESC LIMIT ?)",
                        (MAX_SHARES,))
        return document

    def peer_row(self, peer_id):
        return self._peer_row(peer_id)

    def _validate_share(self, value):
        document = _document(value, "shared logbook")
        _exact(document, LOGBOOK_KEYS + ("signature",), "shared logbook")
        if document.get("format") != LOGBOOK_FORMAT:
            raise CircleError("Unsupported shared logbook format")
        sender = self._validate_passport(document.get("fromPassport"))
        audience = document.get("to")
        if not isinstance(audience, list) or not audience or len(audience) > MAX_PEOPLE:
            raise CircleError("Shared logbook audience is invalid")
        peers, seen = [], set()
        for entry in audience:
            peer = _peer(entry)
            if peer["passportId"] in seen:
                raise CircleError("Shared logbook audience contains a duplicate")
            seen.add(peer["passportId"])
            peers.append(peer)
        share_id = document.get("shareId")
        if not isinstance(share_id, str) or not re.match(r"^shr_[a-f0-9]{32}$", share_id):
            raise CircleError("Shared logbook id is invalid")
        flights = document.get("flights")
        if not isinstance(flights, list) or not flights or len(flights) > MAX_FLIGHTS:
            raise CircleError("Shared logbook flights are invalid")
        clean_flights, keys = [], set()
        for entry in flights:
            flight = self._validate_shared_flight(entry)
            if flight["flightKey"] in keys:
                raise CircleError("Shared logbook contains the same flight twice")
            keys.add(flight["flightKey"])
            clean_flights.append(flight)
        created = _iso(document.get("created"))
        revoked = document.get("revokedAt")
        if revoked is not None:
            revoked = _iso(revoked)
        signature = document.get("signature")
        if not isinstance(signature, str) or not HEX64.match(signature):
            raise CircleError("Shared logbook consistency hash is missing")
        canonical = {key: document.get(key) for key in LOGBOOK_KEYS}
        if _sign(canonical) != signature:
            raise CircleError("Shared logbook consistency hash does not match its content")
        return dict(document, fromPassport=sender, to=peers, flights=clean_flights,
                    created=created, revokedAt=revoked, signature=signature)

    def import_share(self, value):
        document = self._validate_share(value)
        sender = document["fromPassport"]
        share_id = document["shareId"]
        if document["revokedAt"]:
            raise CircleError("That shared logbook has been revoked", 410)
        existing = self.db.execute("SELECT revoked,document FROM circle_shares WHERE share_id=?",
                                   (share_id,)).fetchone()
        if existing:
            stored = json.loads(existing["document"])
            if existing["revoked"]:
                raise CircleError("That shared logbook has been revoked", 410)
            if stored.get("signature") == document["signature"]:
                return {"imported": False, "shareId": share_id,
                        "flights": len(document["flights"])}
            raise CircleError("That shared logbook id was already used", 409)
        if sender["passportId"] == self.passport_id:
            raise CircleError("That shared logbook is from your own passport")
        if self._blocked(sender["passportId"]):
            raise CircleError("This passport is blocked on this device", 403)
        if not any(peer["passportId"] == self.passport_id for peer in document["to"]):
            raise CircleError("That shared logbook is addressed to another passport", 403)
        if not self._is_accepted(sender["passportId"]):
            raise CircleError("A shared logbook needs an accepted follow", 403)
        self._store_document(sender, imported=True)
        self.db.execute(
            "INSERT INTO circle_shares(share_id,direction,peer_id,audience,document,created,revoked) "
            "VALUES(?,?,?,?,?,?,?)",
            (share_id, "in", sender["passportId"], json.dumps(document["to"], ensure_ascii=False),
             json.dumps(document, ensure_ascii=False), document["created"],
             1 if document["revokedAt"] else 0))
        self.db.execute("DELETE FROM circle_shares WHERE share_id NOT IN "
                        "(SELECT share_id FROM circle_shares ORDER BY created DESC LIMIT ?)",
                        (MAX_SHARES,))
        return {"imported": True, "shareId": share_id, "flights": len(document["flights"])}

    def revoke_share(self, share_id):
        row = self.db.execute("SELECT * FROM circle_shares WHERE share_id=? AND direction='out'",
                              (share_id,)).fetchone()
        if row is None:
            raise CircleError("Outgoing shared logbook not found", 404)
        document = json.loads(row["document"])
        if document.get("revokedAt"):
            return document
        document["revokedAt"] = self._now()
        document["signature"] = _sign({key: document.get(key) for key in LOGBOOK_KEYS})
        self.db.execute("UPDATE circle_shares SET revoked=1, document=? WHERE share_id=?",
                        (json.dumps(document, ensure_ascii=False), share_id))
        return document

    def _share_summary(self, row):
        document = json.loads(row["document"])
        sender = document["fromPassport"]
        return {
            "shareId": row["share_id"],
            "direction": row["direction"],
            "handle": sender["handle"],
            "passportId": sender["passportId"],
            "audience": [peer["handle"] for peer in document["to"]],
            "flights": len(document["flights"]),
            "created": row["created"],
            "revokedAt": document.get("revokedAt"),
        }

    def shares(self):
        rows = self.db.execute("SELECT * FROM circle_shares ORDER BY created DESC LIMIT ?",
                               (MAX_SHARES,)).fetchall()
        return [self._share_summary(row) for row in rows]

    def twins(self, state):
        mine = {}
        for flight in state.get("flights") or []:
            if isinstance(flight, dict) and is_confirmed(flight) and flight.get("id"):
                mine[flight_key(flight)] = flight
        if not mine:
            return []
        rows = self.db.execute(
            "SELECT * FROM circle_shares WHERE direction='in' AND revoked=0 "
            "ORDER BY created DESC LIMIT ?", (MAX_SHARES,)).fetchall()
        found = {}
        for row in rows:
            if self._blocked(row["peer_id"]):
                continue
            passport = self.db.execute("SELECT * FROM circle_passports WHERE passport_id=?",
                                       (row["peer_id"],)).fetchone()
            if passport is None or passport["revoked"] or not self._is_accepted(row["peer_id"]):
                continue
            document = json.loads(row["document"])
            sender = document["fromPassport"]
            for flight in document["flights"]:
                key = flight.get("flightKey")
                if key not in mine:
                    continue
                ident = (row["peer_id"], key)
                if ident in found:
                    continue
                found[ident] = {
                    "flightKey": key,
                    "date": flight["date"],
                    "from": flight["from"],
                    "to": flight["to"],
                    "marketingCarrier": flight.get("marketingCarrier"),
                    "flightNumber": flight.get("flightNumber"),
                    "aircraftActual": flight.get("aircraftActual"),
                    "handle": sender["handle"],
                    "displayName": sender.get("displayName"),
                    "avatar": sender.get("avatar"),
                    "passportId": row["peer_id"],
                    "trip": flight.get("trip"),
                }
        return sorted(found.values(), key=lambda item: (item["date"], item["handle"]))

    # --------------------------------------------------------------- status
    def status(self, state, local_months=None):
        follows = self.follows()
        identity = self.identity()
        stale = bool(identity["published"] and local_months is not None
                     and local_months != identity["months"])
        counts = {
            "passports": len(self.passports()),
            "accepted": len({row["peerId"] for row in follows if row["state"] == "accepted"}),
            "pending": len({row["peerId"] for row in follows if row["state"] == "pending"}),
            "blocks": len(self.blocks()),
            "trips": len(self.trips()),
            "shares": len(self.shares()),
            "twins": len(self.twins(state)),
        }
        open_reports = self.db.execute("SELECT COUNT(*) FROM circle_reports "
                                       "WHERE status='open'").fetchone()[0]
        counts["openReports"] = int(open_reports)
        return {
            "identity": identity,
            "monthsStale": stale,
            "counts": counts,
            "follows": follows,
            "passports": self.passports(),
            "blocks": self.blocks(),
            "shares": self.shares(),
            "trips": self.trips(),
            "twins": self.twins(state),
        }
