"""Operator credentials: a digest at rest, a scope set, an expiry and a record.

The operator's routes (``/api/admin/*``) are opened with a credential the node
never stores. A token file line or the environment variable is read, hashed and
compared; what the node writes is the digest, the label the credential carries,
the moments of its life and nothing else. This module is the part of that which
is not the token file itself:

* ``digest`` — the one way a secret becomes something the node may store;
* ``SCOPES`` and ``scope_for`` — the fixed vocabulary of what a credential may
  reach and the route-to-scope mapping, so a credential can be limited to part
  of the operator's own surface;
* ``CredentialStore`` — the additive control-database table that remembers a
  digest, its label, when it was created, when it expires and when it was
  revoked, and asks the node to write one audit row for creation, rotation,
  revocation and expiry.

Nothing here is a traveller's data, no secret is written anywhere and nothing
leaves the node.

Author: HugoXK. Python standard library only.
"""

import datetime as dt
import hashlib

# What a credential may reach. A credential whose line names no scope holds all
# of them, which is what a node did before scopes existed.
SCOPES = ("overview", "metrics", "workspaces.read", "workspaces.write", "audit",
          "reports.read", "reports.write")
ALL = frozenset(SCOPES)

SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS operator_credentials(
  digest TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  source TEXT NOT NULL,
  created TEXT NOT NULL,
  expires TEXT,
  expired_at TEXT,
  revoked TEXT,
  revoked_reason TEXT);
CREATE INDEX IF NOT EXISTS operator_credentials_label ON operator_credentials(label);
"""


def digest(secret):
    """The digest the node stores for a secret. The secret itself never is stored."""
    if isinstance(secret, str):
        secret = secret.encode("utf-8")
    return hashlib.sha256(secret).hexdigest()


def parse_scopes(raw):
    """A scope set from a token-file field: a comma list of the fixed vocabulary."""
    values = [value.strip() for value in str(raw).split(",") if value.strip()]
    if not values:
        raise ValueError("an operator scope set must name at least one scope")
    unknown = sorted({value for value in values if value not in ALL})
    if unknown:
        raise ValueError("unknown operator scope: %s" % ", ".join(unknown))
    return frozenset(values)


def scope_text(scopes):
    """A scope set as the text a record carries."""
    return ",".join(sorted(scopes))


def scope_for(path, method):
    """The scope one operator request needs, or ``None`` when the node serves no such route.

    A path the node does not serve needs no scope: it is answered 404 whatever
    the credential holds, so a limited credential learns nothing about it.
    """
    parts = [part for part in str(path or "").strip("/").split("/") if part]
    if len(parts) < 3 or parts[0] != "api" or parts[1] != "admin":
        return None
    head, tail = parts[2], parts[3:]
    if head == "overview":
        return "overview" if not tail and method == "GET" else None
    if head == "audit":
        return "audit" if not tail and method == "GET" else None
    if head == "provider-cost":
        return "metrics" if not tail and method == "GET" else None
    if head == "metrics":
        return "metrics" if method == "GET" and tail in ([], ["history"], ["acceptance"]) else None
    if head == "workspaces":
        if method == "GET" and len(tail) <= 1:
            return "workspaces.read"
        if method == "POST" and len(tail) == 2 and tail[1] in ("suspend", "resume", "delete"):
            return "workspaces.write"
        return None
    if head == "reports":
        if method == "GET" and len(tail) <= 1:
            return "reports.read"
        if method == "POST" and len(tail) == 2 and tail[1] == "resolve":
            return "reports.write"
        return None
    return None


class CredentialStore:
    """The control database's record of the operator's credentials.

    The table is additive: it is created when the store is opened, no existing
    table is touched and an older build never reads it, so an old control
    database gains it and keeps every row it had.
    """

    def __init__(self, db, lock, record=None, ttl_days=None, clock=None):
        self.db = db
        self.lock = lock
        self.ttl_days = ttl_days
        self._record = record
        self._clock = clock or (lambda: dt.datetime.now(dt.timezone.utc))
        with self.lock:
            self.db.executescript(SCHEMA_SQL)

    def _stamp(self, moment):
        # Seconds and an explicit offset, so two stamps compare as text.
        return moment.replace(microsecond=0).isoformat()

    def sync(self, source, entries):
        """Bring the table in line with the source the node has just read.

        ``entries`` is that source as ``(label, digest, scopes)`` — a digest,
        never a secret. A credential the source no longer holds is revoked, a
        digest the table has not seen is created, a label whose secret changed
        is recorded as a rotation, and a credential that passed its deadline is
        recorded as expired. Nothing is written when nothing changed, and the
        rows the node should record are returned.
        """
        moment = self._clock()
        now = self._stamp(moment)
        events = []
        with self.lock:
            rows = {row["digest"]: dict(row) for row in
                    self.db.execute("SELECT * FROM operator_credentials").fetchall()}
            configured = {value: (label, scopes) for label, value, scopes in entries}
            labels = {label for label, _, _ in entries}
            revoked_now = set()
            for value in sorted(rows):
                row = rows[value]
                if row["revoked"] is not None or value in configured:
                    continue
                # A credential the source no longer holds is revoked, and stays
                # revoked: adding its line again does not bring it back.
                reason = "rotated" if row["label"] in labels else "removed"
                self.db.execute("UPDATE operator_credentials SET revoked=?,revoked_reason=? WHERE digest=?",
                                (now, reason, value))
                revoked_now.add(value)
                events.append(("operator.credential.revoked",
                               {"operator": row["label"], "source": row["source"], "reason": reason},
                               row["label"]))
            for label, value, scopes in entries:
                row = rows.get(value)
                if row is None:
                    expires = self._stamp(moment + dt.timedelta(days=self.ttl_days)) if self.ttl_days else None
                    self.db.execute(
                        "INSERT INTO operator_credentials(digest,label,source,created,expires) "
                        "VALUES(?,?,?,?,?)", (value, label, source, now, expires))
                    detail = {"operator": label, "source": source, "scopes": scope_text(scopes)}
                    if expires:
                        detail["expires"] = expires
                    if any(other["revoked"] is None and other["label"] == label for other in rows.values()):
                        # The label already had a live secret: this one replaces it.
                        events.append(("operator.credential.rotated",
                                       {"operator": label, "source": source}, label))
                    events.append(("operator.credential.created", detail, label))
                elif row["revoked"] is None and row["label"] != label:
                    # The same secret under another label: the row follows the
                    # source, so a later revocation names the label in force.
                    self.db.execute("UPDATE operator_credentials SET label=? WHERE digest=?", (label, value))
            for value in sorted(rows):
                row = rows[value]
                if (row["revoked"] is not None or value in revoked_now or row["expired_at"] is not None
                        or not row["expires"] or row["expires"] > now):
                    continue
                self.db.execute("UPDATE operator_credentials SET expired_at=? WHERE digest=?", (now, value))
                events.append(("operator.credential.expired",
                               {"operator": row["label"], "source": row["source"], "expires": row["expires"]},
                               row["label"]))
        if self._record is not None:
            for action, detail, label in events:
                self._record(action, detail, label)
        return tuple(events)

    def lookup(self, value):
        """What the table says about a digest: ``None``, or its label and state.

        A digest the table has never seen is ``None``: the record must never be
        the reason an existing deployment is locked out. A digest it knows is
        ``ok``, ``expired`` or ``revoked``, and a revocation outranks an expiry
        because a revoked secret stays revoked.
        """
        with self.lock:
            row = self.db.execute("SELECT label,expires,revoked FROM operator_credentials WHERE digest=?",
                                  (value,)).fetchone()
        if row is None:
            return None
        if row["revoked"] is not None:
            return {"label": row["label"], "state": "revoked"}
        if row["expires"] and row["expires"] <= self._stamp(self._clock()):
            return {"label": row["label"], "state": "expired"}
        return {"label": row["label"], "state": "ok"}
