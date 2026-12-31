"""Aerion local identity, workspace registry and session store.

The local node keeps one SQLite database per workspace and a small control
database for workspaces, members, sessions, invites and identity audit events.
A workspace session is therefore bound to exactly one database file: a token
issued for one logbook can never resolve another one, which makes the negative
cross-tenant case a property of the resolver rather than a query filter.

This module is a workflow boundary, not a defence against the operating-system
account that owns the files. Hosted isolation (Postgres row-level security,
OIDC, passkeys) stays planned; see docs/ARCHITECTURE.md and docs/THREAT_MODEL.md.

A member may also bind an external identity (today: a GitHub account) to their
membership. A session minted by such an identity is marked ``github`` and may
switch only to workspaces where the same identity is bound; an email is not an
identity. On a hosted node (a public origin is configured) the loopback
conveniences are refused and a local session cannot switch at all.

The operator of a node can suspend a workspace. Suspension ends every session
of that workspace and stops the node serving it; it deletes nothing. The rule
is enforced where a session or a token is resolved — never by a query filter —
so every path that could mint a session or hand out a workspace's data refuses
a suspended workspace. The operator's own routes (``/api/admin/*``) are the
only way in, and they carry metadata only: names, counts, sizes and timestamps.
"""
import datetime as dt
import hashlib
import json
import re
import secrets
import sqlite3
import threading
import time
import uuid
from pathlib import Path

import audit as audit_policy
from oplog import emit

ROLES = ("owner", "editor", "viewer")
RANK = {"viewer": 1, "editor": 2, "owner": 3}
SESSION_TTL = 7 * 24 * 60 * 60
INVITE_TTL = 24 * 60 * 60
NAME_MAX = 80
EMAIL = re.compile(r"^[^@\s]{1,64}@[^@\s]{1,190}\.[^@\s]{2,24}$")
CONTROL_CHARS = re.compile(r"[\x00-\x1f\x7f]")
WORKSPACE_ID = re.compile(r"^ws_[a-f0-9]{32}$")
MEMBER_ID = re.compile(r"^mem_[a-f0-9]{32}$")
PROVIDERS = ("github",)
# The address a sign-up stores for an account that proved an identity: the
# provider's own noreply domain, so nothing is read from the profile and
# nothing is invented. A provider without an entry cannot be used to sign up.
NOREPLY_DOMAIN = {"github": "users.noreply.github.com"}
SUBJECT = re.compile(r"^[0-9]{1,20}$")
LOGIN = re.compile(r"^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$")


class Exported:
    """What an export hands back: the file it wrote and the uploads it left out.

    ``unexported_orphan_uploads`` is the number of uploads stored for the
    workspace that the archive no longer names. The export did not carry them
    and they are removed with the workspace, so the deletion response states
    how many there were instead of dropping them silently (signed off by Chief
    acting for Owner, 2026-12-30). ``exported_uploads`` is the number the export
    carries. ``unexported_integrity_failed_uploads`` is the number of named
    uploads whose bytes on disk did not hash to what the row or the record
    says; they too are left out and removed with the workspace (# proposed default, pending Owner sign-off (HugoXK/aerion#336, issuecomment-8210537058)).
    An export that returns a bare path keeps the response as it was: such an
    export accounts for no uploads.
    """

    __slots__ = ("path", "unexported_orphan_uploads", "exported_uploads",
                 "unexported_integrity_failed_uploads")

    def __init__(self, path, unexported_orphan_uploads, exported_uploads=0,
                 unexported_integrity_failed_uploads=0):
        self.path = str(path)
        self.unexported_orphan_uploads = unexported_orphan_uploads
        self.exported_uploads = exported_uploads
        self.unexported_integrity_failed_uploads = unexported_integrity_failed_uploads


def _exported(outcome):
    """Split what an export returned into its path and the uploads it left out."""
    if isinstance(outcome, Exported):
        return (outcome.path, outcome.unexported_orphan_uploads, outcome.exported_uploads,
                outcome.unexported_integrity_failed_uploads)
    return outcome, None, None, None


class TenancyError(Exception):
    def __init__(self, message, status=400, details=None):
        super().__init__(message)
        self.status = status
        self.details = details or {}


def _digest(secret):
    return hashlib.sha256(secret.encode("utf-8")).hexdigest()


def _stamp(epoch=None):
    return dt.datetime.fromtimestamp(float(epoch if epoch is not None else time.time()),
                                     dt.timezone.utc).isoformat()


def _iso(epoch):
    return None if epoch is None else _stamp(epoch)


def mint(prefix, ident):
    """Return a one-time token and the digest stored at rest.

    The dot separates the opaque identifier from the secret: both halves may
    contain URL-safe base64 dashes and underscores, so only a character outside
    that alphabet is an unambiguous delimiter.
    """
    secret = secrets.token_urlsafe(32)
    return "aer1%s_%s.%s" % (prefix, ident, secret), _digest(secret)


def split_token(token, prefix):
    if not isinstance(token, str):
        return None
    head = "aer1%s_" % prefix
    if not token.startswith(head):
        return None
    rest = token[len(head):]
    if "." not in rest:
        return None
    ident, secret = rest.rsplit(".", 1)
    if not ident or not secret or len(secret) > 128:
        return None
    return ident, secret


def clean_text(value, label, maximum=NAME_MAX, required=True):
    if value is None:
        value = ""
    if not isinstance(value, str):
        raise TenancyError("%s must be text" % label)
    value = value.strip()
    if required and not value:
        raise TenancyError("%s is required" % label)
    if len(value) > maximum:
        raise TenancyError("%s must be at most %d characters" % (label, maximum))
    if CONTROL_CHARS.search(value):
        raise TenancyError("%s contains control characters" % label)
    return value


def clean_email(value):
    value = clean_text(value, "Email", 255).casefold()
    if not EMAIL.match(value):
        raise TenancyError("Provide a valid email address")
    return value


def clean_role(value):
    if value not in ROLES:
        raise TenancyError("Role must be owner, editor or viewer")
    return value


def require(principal, minimum):
    """Enforce the role matrix at one place; callers map the error to 403."""
    role = (principal or {}).get("role")
    if role not in RANK:
        raise TenancyError("Authentication required", 401)
    if RANK[role] < RANK[minimum]:
        raise TenancyError("Your role (%s) cannot perform this action" % role, 403)
    return principal


def suspended_error():
    """The one refusal a suspended workspace answers with, on every path."""
    return TenancyError("This workspace is suspended by the operator of this node", 403,
                        {"code": "workspace_suspended"})


class ProviderSpendLedger:
    """Node-level carry-over of provider spend from deleted workspaces.

    The control database is not removed with a tenant, so rows copied here
    before a workspace database is unlinked keep the node-wide monthly quota
    and the operator report from resetting when a workspace is deleted.
    """

    def __init__(self, db, lock):
        self.db = db
        self.lock = lock

    def provider_spend_minor(self, month, currency):
        with self.lock:
            row = self.db.execute(
                "SELECT COALESCE(SUM(cost_minor),0) FROM provider_spend_ledger "
                "WHERE month=? AND currency=? AND outcome='called' AND cost_status='known'",
                (month, currency)).fetchone()
        return int(row[0])


class Registry:
    """Control database plus a lazily opened workspace database per id."""

    def __init__(self, control_path, workspace_dir=None, exports_dir=None,
                 factory=None, clock=None, hosted=False, signup="invite", max_workspaces=5, max_tenants=0,
                 policy=None):
        self.control_path = str(control_path)
        self.clock = clock or time.time
        self.factory = factory
        self.hosted = bool(hosted)
        # What an audit row may carry, and how long a row may stay: the node's
        # own policy, or the one the environment asks for.
        self.audit_policy = policy or audit_policy.from_env()
        self._audit_writes = 0
        # Sign-up is a deliberate switch: a node that never opened itself must
        # keep refusing accounts it was not told about.
        self.signup_mode = "open" if str(signup).strip().lower() == "open" else "invite"
        self.max_workspaces = max(0, int(max_workspaces))
        self.max_tenants = max(0, int(max_tenants))
        self.lock = threading.RLock()
        self.instances = {}
        self.cache = {}
        parent = Path(self.control_path).parent
        parent.mkdir(parents=True, exist_ok=True)
        self.workspace_dir = Path(workspace_dir) if workspace_dir else parent / "workspaces"
        self.exports_dir = Path(exports_dir) if exports_dir else parent / "exports"
        self.workspace_dir.mkdir(parents=True, exist_ok=True)
        self.exports_dir.mkdir(parents=True, exist_ok=True)
        self.db = sqlite3.connect(self.control_path, check_same_thread=False, isolation_level=None)
        self.db.row_factory = sqlite3.Row
        self.db.executescript("""
        PRAGMA journal_mode=WAL;
        PRAGMA foreign_keys=ON;
        CREATE TABLE IF NOT EXISTS workspaces(
          id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'personal',
          path TEXT NOT NULL UNIQUE, created TEXT NOT NULL,
          suspended_at TEXT, suspended_reason TEXT,
          deleted_at TEXT, deleted_reason TEXT, export_path TEXT);
        CREATE TABLE IF NOT EXISTS members(
          id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, email TEXT NOT NULL,
          name TEXT NOT NULL, role TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active',
          created TEXT NOT NULL, last_seen TEXT NOT NULL,
          UNIQUE(workspace_id,email));
        CREATE INDEX IF NOT EXISTS members_workspace ON members(workspace_id,status);
        CREATE TABLE IF NOT EXISTS sessions(
          id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, member_id TEXT NOT NULL,
          secret_hash TEXT NOT NULL, created TEXT NOT NULL, expires REAL NOT NULL,
          last_used REAL NOT NULL, revoked TEXT, rotated_from TEXT);
        CREATE INDEX IF NOT EXISTS sessions_member ON sessions(member_id);
        CREATE INDEX IF NOT EXISTS sessions_expiry ON sessions(expires);
        CREATE TABLE IF NOT EXISTS invites(
          id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, email TEXT NOT NULL,
          name TEXT NOT NULL, role TEXT NOT NULL, secret_hash TEXT NOT NULL,
          created TEXT NOT NULL, expires REAL NOT NULL, used TEXT, revoked TEXT,
          created_by TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS invites_workspace ON invites(workspace_id,expires);
        CREATE TABLE IF NOT EXISTS audit(
          id INTEGER PRIMARY KEY AUTOINCREMENT, workspace_id TEXT, member_id TEXT,
          action TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '{}', created TEXT NOT NULL,
          actor_kind TEXT, actor_id TEXT, target_kind TEXT, target_id TEXT,
          outcome TEXT, request_id TEXT);
        CREATE INDEX IF NOT EXISTS audit_workspace ON audit(workspace_id,id);
        CREATE TABLE IF NOT EXISTS identities(
          id TEXT PRIMARY KEY, provider TEXT NOT NULL, subject TEXT NOT NULL,
          member_id TEXT NOT NULL, workspace_id TEXT NOT NULL, login TEXT NOT NULL,
          created TEXT NOT NULL, last_used TEXT,
          UNIQUE(provider,subject,member_id), UNIQUE(member_id,provider));
        CREATE INDEX IF NOT EXISTS identities_subject ON identities(provider,subject);
        CREATE TABLE IF NOT EXISTS provider_spend_ledger(
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          at TEXT NOT NULL, month TEXT NOT NULL, workspace TEXT,
          traveller TEXT, run_id TEXT, task_key TEXT,
          provider TEXT NOT NULL, tool TEXT NOT NULL, units INTEGER NOT NULL,
          price_lookup TEXT NOT NULL, outcome TEXT NOT NULL, cost_status TEXT NOT NULL,
          cost_minor INTEGER, currency TEXT, reason TEXT,
          source_workspace TEXT NOT NULL, source_id INTEGER,
          UNIQUE(source_workspace, source_id));
        CREATE INDEX IF NOT EXISTS provider_spend_ledger_month
          ON provider_spend_ledger(month,outcome,currency);
        """)
        self.provider_spend_ledger = ProviderSpendLedger(self.db, self.lock)
        # Additive migration: a one-time invite must be revocable before it is
        # accepted. Older control databases predate the column.
        columns = {row["name"] for row in self.db.execute("PRAGMA table_info(invites)")}
        if "revoked" not in columns:
            self.db.execute("ALTER TABLE invites ADD COLUMN revoked TEXT")
        # Additive migration: a session records how it was minted, so an
        # identity-backed session can be told apart from a loopback one.
        columns = {row["name"] for row in self.db.execute("PRAGMA table_info(sessions)")}
        if "auth" not in columns:
            self.db.execute("ALTER TABLE sessions ADD COLUMN auth TEXT NOT NULL DEFAULT 'local'")
        if "identity_id" not in columns:
            self.db.execute("ALTER TABLE sessions ADD COLUMN identity_id TEXT")
        if "auth_subject" not in columns:
            self.db.execute("ALTER TABLE sessions ADD COLUMN auth_subject TEXT")
        # Additive migration: an operator can suspend a workspace without
        # deleting it. Older control databases predate both columns.
        columns = {row["name"] for row in self.db.execute("PRAGMA table_info(workspaces)")}
        if "suspended_at" not in columns:
            self.db.execute("ALTER TABLE workspaces ADD COLUMN suspended_at TEXT")
        if "suspended_reason" not in columns:
            self.db.execute("ALTER TABLE workspaces ADD COLUMN suspended_reason TEXT")
        # Additive migration: an audit row names who acted, what was acted on,
        # how it ended and which request it belonged to. Older control
        # databases predate every one of these columns; a row written before
        # them carries no outcome, which a reader shows as unknown.
        columns = {row["name"] for row in self.db.execute("PRAGMA table_info(audit)")}
        for name in ("actor_kind", "actor_id", "target_kind", "target_id", "outcome", "request_id"):
            if name not in columns:
                self.db.execute("ALTER TABLE audit ADD COLUMN %s TEXT" % name)
        try:
            Path(self.control_path).chmod(0o600)
        except OSError:
            pass

    # ---------------------------------------------------------------- helpers
    def _now(self):
        return float(self.clock())

    def _tx(self):
        return _Transaction(self.db, self.lock)

    @staticmethod
    def _row(row):
        return dict(row) if row is not None else None

    def _audit(self, workspace_id, member_id, action, detail=None, *, actor=None, target=None,
               outcome="ok", request_id=None):
        """One row in the control database's audit table, inside the caller's transaction.

        The detail is the caller's own small object of identifiers and is stored
        as it always was. The additive columns are cleaned by `audit.columns`;
        an actor that is not given is the member the row already names, and a
        request id that is not given is the one of the request being served.
        """
        if actor is None and member_id:
            actor = ("member", member_id)
        fields = audit_policy.columns(actor=actor, target=target, outcome=outcome, request_id=request_id)
        self.db.execute(
            "INSERT INTO audit(workspace_id,member_id,action,detail,created,actor_kind,actor_id,"
            "target_kind,target_id,outcome,request_id) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
            (workspace_id, member_id, action,
             json.dumps(detail or {}, ensure_ascii=False, sort_keys=True), _stamp(self._now()),
             fields["actor_kind"], fields["actor_id"], fields["target_kind"], fields["target_id"],
             fields["outcome"], fields["request_id"]))
        self._after_audit(workspace_id, fields["outcome"])

    def _after_audit(self, workspace_id, outcome):
        """Bound what a refused caller and a long-lived node can leave behind."""
        if outcome in ("denied", "failed"):
            self._cap_refusals(workspace_id)
        self._audit_writes += 1
        if self._audit_writes % audit_policy.PRUNE_EVERY == 0:
            self.audit_policy.prune(self.db)

    def _cap_refusals(self, workspace_id):
        """Keep the newest refusals of one scope; a refusal cannot grow the table."""
        if workspace_id is None:
            total = self.db.execute("SELECT COUNT(*) FROM audit WHERE outcome IN ('denied','failed') "
                                    "AND workspace_id IS NULL").fetchone()[0]
            scope, params = "workspace_id IS NULL", ()
        else:
            total = self.db.execute("SELECT COUNT(*) FROM audit WHERE outcome IN ('denied','failed') "
                                    "AND workspace_id=?", (workspace_id,)).fetchone()[0]
            scope, params = "workspace_id=?", (workspace_id,)
        excess = total - audit_policy.MAX_DENIED_ROWS
        if excess > 0:
            self.db.execute(
                "DELETE FROM audit WHERE id IN (SELECT id FROM audit WHERE outcome IN ('denied','failed') "
                "AND %s ORDER BY id LIMIT ?)" % scope, params + (excess,))

    def record_outcome(self, workspace_id, member_id, action, outcome, detail=None, *, actor=None,
                       target=None):
        """Write one row that is not an `ok` row, in a transaction of its own.

        The refused transaction has already rolled back when this runs, so the
        row survives it. A row that cannot be written never replaces the
        refusal the caller is about to receive.
        """
        try:
            with self.lock, self._tx():
                self._audit(workspace_id, member_id, action, detail, actor=actor, target=target,
                            outcome=outcome)
        except sqlite3.Error as error:
            emit("audit.write_failed", code=type(error).__name__)

    def record_denial(self, workspace_id, member_id, action, detail=None, *, actor=None, target=None):
        """One row for an action the node refused."""
        self.record_outcome(workspace_id, member_id, action, "denied", detail, actor=actor, target=target)

    def record_failure(self, workspace_id, member_id, action, detail=None, *, actor=None, target=None):
        """One row for an action that was attempted and did not complete."""
        self.record_outcome(workspace_id, member_id, action, "failed", detail, actor=actor, target=target)

    def _operator_outcome(self, workspace_id, attempt, operator, error, detail=None):
        """One row for an operator action that did not happen.

        The row is named for the attempt and for how it ended —
        ``workspace.suspend.refused`` or ``workspace.delete.failed`` — so a
        reader never mistakes it for the action that happened. The workspace
        column names a workspace only when the node's own lookup finds one it
        serves, which is the same lookup that answered the caller: an id the
        node does not know, or one it has deleted, stays out of that column so
        a caller-supplied string cannot become a workspace. What was attempted
        is still named by the row's target.
        """
        outcome, code = audit_policy.outcome_for(error)
        body = dict(detail or {})
        if code:
            body["code"] = code
        if operator:
            body["operator"] = operator
        with self.lock:
            known = bool(workspace_id) and self.db.execute(
                "SELECT 1 FROM workspaces WHERE id=? AND deleted_at IS NULL",
                (workspace_id,)).fetchone() is not None
        self.record_outcome(workspace_id if known else None, None,
                            "%s.%s" % (attempt, "refused" if outcome == "denied" else "failed"),
                            outcome, body,
                            actor=("operator", operator) if operator else None,
                            target=("workspace", workspace_id))

    # The registry shares one sqlite connection across request threads, so a
    # statement that runs without the lock can interleave with a locked write
    # on that connection and read an in-flight state. These two lookups are
    # the base of every route-facing read (describe, workspace_path,
    # _principal, and the locked flows), so they take the reentrant lock
    # themselves; callers already holding it re-enter harmlessly.
    def _workspace(self, workspace_id):
        with self.lock:
            row = self.db.execute("SELECT * FROM workspaces WHERE id=? AND deleted_at IS NULL",
                                  (workspace_id,)).fetchone()
        if row is None:
            raise TenancyError("Workspace not found", 404)
        return dict(row)

    def _member(self, workspace_id, member_id):
        with self.lock:
            row = self.db.execute("SELECT * FROM members WHERE id=? AND workspace_id=? AND status='active'",
                                  (member_id, workspace_id)).fetchone()
        if row is None:
            raise TenancyError("Member not found", 404)
        return dict(row)

    def _owner_count(self, workspace_id=None):
        with self.lock:
            sql = ("SELECT COUNT(*) FROM members m JOIN workspaces w ON w.id=m.workspace_id "
                   "WHERE m.role='owner' AND m.status='active' AND w.deleted_at IS NULL")
            args = ()
            if workspace_id:
                sql += " AND m.workspace_id=?"
                args = (workspace_id,)
            return int(self.db.execute(sql, args).fetchone()[0])

    def _active_workspace_count(self):
        return int(self.db.execute("SELECT COUNT(*) FROM workspaces WHERE deleted_at IS NULL").fetchone()[0])

    @property
    def signup_open(self):
        return self.signup_mode == "open"

    def has_owner(self):
        return self._owner_count() > 0

    def active_workspaces(self):
        rows = self.db.execute("SELECT id,name,kind,path,created FROM workspaces "
                               "WHERE deleted_at IS NULL ORDER BY created,id").fetchall()
        return [dict(row) for row in rows]

    def live_workspaces(self):
        """The workspaces the node serves: not deleted and not suspended.

        Serving paths use this list — the background worker, the published
        profile and passport, and pairing-token resolution — so a suspended
        workspace stops being served without a single deletion.
        """
        # Reads take the registry lock too: the registry shares one sqlite
        # connection across request threads, and an unlocked statement can
        # interleave with a locked write on that same connection.
        with self.lock:
            rows = self.db.execute("SELECT id,name,kind,path,created FROM workspaces "
                                   "WHERE deleted_at IS NULL AND suspended_at IS NULL "
                                   "ORDER BY created,id").fetchall()
        return [dict(row) for row in rows]

    @staticmethod
    def _refuse_suspended(workspace):
        if workspace.get("suspended_at"):
            raise suspended_error()
        return workspace

    def _live(self, workspace_id):
        """A workspace that may be entered: it exists and is not suspended."""
        return self._refuse_suspended(self._workspace(workspace_id))

    def _refuse_suspended_if_known(self, workspace_id):
        """Refuse a suspended target once the caller is known to belong to it.

        The answer must not depend on whether a workspace the caller is not a
        member of happens to exist, so the membership is resolved first and
        this runs after it, before anything is written.
        """
        row = self.db.execute("SELECT suspended_at FROM workspaces WHERE id=? AND deleted_at IS NULL",
                              (workspace_id,)).fetchone()
        if row is not None:
            self._refuse_suspended(dict(row))

    def _suspended_binding(self, provider, subject, workspace_id=None):
        """Whether an identity is bound only in a suspended workspace."""
        sql = ("SELECT 1 FROM identities i "
               "JOIN members m ON m.id=i.member_id AND m.workspace_id=i.workspace_id "
               "JOIN workspaces w ON w.id=i.workspace_id "
               "WHERE i.provider=? AND i.subject=? AND m.status='active' AND w.deleted_at IS NULL "
               "AND w.suspended_at IS NOT NULL")
        args = [provider, subject]
        if workspace_id:
            sql += " AND i.workspace_id=?"
            args.append(workspace_id)
        return self.db.execute(sql + " LIMIT 1", args).fetchone() is not None

    def _suspended_owner(self, email, workspace_id=None):
        """Whether an address owns a membership in a suspended workspace."""
        sql = ("SELECT 1 FROM members m JOIN workspaces w ON w.id=m.workspace_id "
               "WHERE m.email=? AND m.status='active' AND m.role='owner' AND w.deleted_at IS NULL "
               "AND w.suspended_at IS NOT NULL")
        args = [email]
        if workspace_id:
            sql += " AND m.workspace_id=?"
            args.append(workspace_id)
        return self.db.execute(sql + " LIMIT 1", args).fetchone() is not None

    def _identity_workspace_count(self, provider, subject):
        """Workspaces an identity is bound to, suspended ones included.

        A limit counts what exists: only the operator can suspend, so a tenant
        must not gain room because one of their workspaces was suspended.
        """
        return int(self.db.execute(
            "SELECT COUNT(*) FROM identities i "
            "JOIN members m ON m.id=i.member_id AND m.workspace_id=i.workspace_id "
            "JOIN workspaces w ON w.id=i.workspace_id "
            "WHERE i.provider=? AND i.subject=? AND m.status='active' AND w.deleted_at IS NULL",
            (provider, subject)).fetchone()[0])

    def _account_workspace_count(self, actor):
        """Workspaces the actor counts against the per-account limit.

        Suspended workspaces count: only the operator can suspend, so a tenant
        must not gain room because one of their workspaces was suspended. A
        hosted node keeps its rule that an email is not an identity, so an
        unlinked session there counts the one workspace it is in.
        """
        identity = self._session_identity(actor)
        if identity is not None:
            return self._identity_workspace_count(identity["provider"], identity["subject"])
        if self.hosted:
            return 1
        return int(self.db.execute(
            "SELECT COUNT(*) FROM members m JOIN workspaces w ON w.id=m.workspace_id "
            "WHERE m.email=? AND m.status='active' AND w.deleted_at IS NULL",
            (actor["member"]["email"],)).fetchone()[0])

    # ------------------------------------------------------------- bootstrap
    def adopt(self, path, name="私人航空档案", kind="personal"):
        """Adopt the legacy single-user database as the first workspace."""
        path = str(Path(path))
        with self.lock:
            row = self.db.execute("SELECT * FROM workspaces WHERE path=?", (path,)).fetchone()
            if row is not None:
                return self.describe(row["id"])
            ident = "ws_" + uuid.uuid4().hex
            stamp = _stamp(self._now())
            with self._tx():
                self.db.execute("INSERT INTO workspaces(id,name,kind,path,created) VALUES(?,?,?,?,?)",
                                (ident, name, kind, path, stamp))
                self._audit(ident, None, "workspace.adopted", {"name": name})
            return self._workspace(ident)

    def default_workspace(self):
        row = self.db.execute("SELECT * FROM workspaces WHERE deleted_at IS NULL ORDER BY created,id LIMIT 1").fetchone()
        if row is None:
            raise TenancyError("This node has no workspace", 409)
        return dict(row)

    def claim(self, name, email, workspace_name=None, bootstrap=False):
        """Create the first owner. Only valid while the node has no owner.

        On a hosted node the caller must have verified the operator's bootstrap
        token first and say so with ``bootstrap=True``.
        """
        name = clean_text(name, "Name", 60)
        email = clean_email(email)
        if workspace_name is not None:
            workspace_name = clean_text(workspace_name, "Workspace name")
        if self.hosted and not bootstrap:
            # Behind a proxy the client address no longer identifies the
            # operator, so the loopback convenience must not exist there.
            raise TenancyError("A hosted node does not allow claiming the first owner on loopback", 403,
                               {"code": "hosted_node"})
        with self.lock:
            with self._tx():
                claimed = self.db.execute(
                    "SELECT 1 FROM members WHERE status='active' AND role='owner' LIMIT 1").fetchone()
                if claimed is not None:
                    raise TenancyError("This node already has an owner. Ask for an invite instead.", 409)
                workspace = self.default_workspace()
                if workspace_name:
                    self.db.execute("UPDATE workspaces SET name=? WHERE id=?", (workspace_name, workspace["id"]))
                    workspace["name"] = workspace_name
                member_id = "mem_" + uuid.uuid4().hex
                stamp = _stamp(self._now())
                self.db.execute("INSERT INTO members(id,workspace_id,email,name,role,status,created,last_seen) "
                                "VALUES(?,?,?,?,?,?,?,?)",
                                (member_id, workspace["id"], email, name, "owner", "active", stamp, stamp))
                self._audit(workspace["id"], member_id, "member.claimed", {"role": "owner"})
                token, session = self._issue(workspace["id"], member_id, self._now(), SESSION_TTL)
                self._audit(workspace["id"], member_id, "session.created", {"session": session["id"]})
            return self._principal(session, token)

    # --------------------------------------------------------------- sessions
    def _issue(self, workspace_id, member_id, epoch, ttl, rotated_from=None, auth="local", identity_id=None,
               auth_subject=None):
        ident = "ses_" + uuid.uuid4().hex
        token, digest = mint("s", ident)
        stamp = _stamp(epoch)
        self.db.execute("INSERT INTO sessions(id,workspace_id,member_id,secret_hash,created,expires,"
                        "last_used,rotated_from,auth,identity_id,auth_subject) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
                        (ident, workspace_id, member_id, digest, stamp, epoch + float(ttl), epoch,
                         rotated_from, auth, identity_id, auth_subject))
        return token, {"id": ident, "workspaceId": workspace_id, "memberId": member_id,
                       "created": stamp, "expiresAt": _stamp(epoch + float(ttl)),
                       "auth": auth, "identityId": identity_id, "authSubject": auth_subject}

    def _principal(self, session, token):
        # Issuance paths also build principals outside their write transaction.
        with self.lock:
            workspace = self._workspace(session["workspaceId"])
            member = self._member(workspace["id"], session["memberId"])
        return {
            "token": token,
            "session": {"id": session["id"], "created": session["created"],
                        "expiresAt": session["expiresAt"], "auth": session.get("auth", "local"),
                        "identityId": session.get("identityId"), "authSubject": session.get("authSubject")},
            "workspace": {"id": workspace["id"], "name": workspace["name"], "kind": workspace["kind"]},
            "member": {"id": member["id"], "name": member["name"], "email": member["email"],
                       "role": member["role"]},
            "role": member["role"],
            "auth": session.get("auth", "local"),
        }

    def authenticate(self, token):
        parsed = split_token(token, "s")
        if parsed is None:
            raise TenancyError("Authentication required", 401)
        ident, secret = parsed
        with self.lock:
            row = self.db.execute("SELECT * FROM sessions WHERE id=?", (ident,)).fetchone()
            if row is None or row["revoked"] is not None:
                raise TenancyError("Session is invalid or revoked", 401)
            if not secrets.compare_digest(row["secret_hash"], _digest(secret)):
                raise TenancyError("Session is invalid or revoked", 401)
            epoch = self._now()
            if float(row["expires"]) <= epoch:
                raise TenancyError("Session expired", 401)
            member = self.db.execute("SELECT * FROM members WHERE id=? AND workspace_id=? AND status='active'",
                                     (row["member_id"], row["workspace_id"])).fetchone()
            if member is None:
                raise TenancyError("Session is invalid or revoked", 401)
            # A suspended workspace is refused here, on the one path every
            # session takes, so no route can read or write it by forgetting.
            workspace = self.db.execute("SELECT suspended_at FROM workspaces "
                                        "WHERE id=? AND deleted_at IS NULL",
                                        (row["workspace_id"],)).fetchone()
            if workspace is None:
                raise TenancyError("Session is invalid or revoked", 401)
            self._refuse_suspended(dict(workspace))
            if epoch - float(row["last_used"]) > 300:
                self.db.execute("UPDATE sessions SET last_used=? WHERE id=?", (epoch, ident))
                self.db.execute("UPDATE members SET last_seen=? WHERE id=?",
                                (_stamp(epoch), member["id"]))
            self.db.execute("DELETE FROM sessions WHERE expires<? AND revoked IS NOT NULL",
                            (epoch - 30 * 24 * 60 * 60,))
            session = {"id": row["id"], "workspaceId": row["workspace_id"],
                       "memberId": row["member_id"], "created": row["created"],
                       "expiresAt": _iso(row["expires"]), "auth": row["auth"],
                       "identityId": row["identity_id"], "authSubject": row["auth_subject"]}
            # Keep the shared SQLite connection and role lookup serialized
            # through the last read of the authenticated session.
            principal = self._principal(session, token)
        # The request that holds this session is the actor of every row it writes
        # from here on, in this thread and until the request ends.
        audit_policy.set_actor("member", row["member_id"])
        return principal

    def rotate(self, token):
        principal = self.authenticate(token)
        with self.lock, self._tx():
            epoch = self._now()
            self.db.execute("UPDATE sessions SET revoked=? WHERE id=?",
                            (_stamp(epoch), principal["session"]["id"]))
            new_token, session = self._issue(principal["workspace"]["id"], principal["member"]["id"],
                                             epoch, SESSION_TTL, rotated_from=principal["session"]["id"],
                                             auth=principal["auth"],
                                             identity_id=principal["session"].get("identityId"),
                                             auth_subject=principal["session"].get("authSubject"))
            self._audit(principal["workspace"]["id"], principal["member"]["id"], "session.rotated",
                        {"from": principal["session"]["id"], "to": session["id"]})
        return self._principal(session, new_token)

    def logout(self, token):
        parsed = split_token(token, "s")
        if parsed is None:
            return False
        ident, secret = parsed
        with self.lock:
            row = self.db.execute("SELECT * FROM sessions WHERE id=?", (ident,)).fetchone()
            if row is None or row["revoked"] is not None:
                return False
            if not secrets.compare_digest(row["secret_hash"], _digest(secret)):
                return False
            self.db.execute("UPDATE sessions SET revoked=? WHERE id=?", (_stamp(self._now()), ident))
            self._audit(row["workspace_id"], row["member_id"], "session.logged_out", {"session": ident})
        return True

    def _session_identity(self, principal):
        """The identity a session proved, or None for a local session.

        The session carries the provider and the immutable subject it proved,
        not a pointer to one binding row: a workspace that is deleted later
        must not turn an identity session into an email-based local one.
        """
        provider = (principal or {}).get("auth")
        if provider not in PROVIDERS:
            return None
        subject = (principal.get("session") or {}).get("authSubject")
        if not subject:
            raise TenancyError("The linked account is no longer available; sign in again", 401,
                               {"code": "identity_unavailable"})
        return {"provider": provider, "subject": subject}

    def _membership_for(self, principal, workspace_id):
        """The actor's active membership in another workspace.

        An identity-backed session is matched by its binding and never by
        email. A local session is matched by email only on a node that is not
        hosted, where the operating-system account is the real boundary.
        """
        identity = self._session_identity(principal)
        if identity is not None:
            row = self.db.execute(
                "SELECT m.* FROM identities i JOIN members m ON m.id=i.member_id AND m.workspace_id=i.workspace_id "
                "JOIN workspaces w ON w.id=m.workspace_id AND w.deleted_at IS NULL "
                "WHERE i.provider=? AND i.subject=? AND i.workspace_id=? AND m.status='active'",
                (identity["provider"], identity["subject"], workspace_id)).fetchone()
            if row is None:
                raise TenancyError("Link the same %s account in that workspace before switching" % identity["provider"],
                                   403, {"code": "identity_not_linked"})
            return dict(row)
        if self.hosted:
            raise TenancyError("A hosted node switches workspaces by identity; link this account first",
                               403, {"code": "identity_required"})
        row = self.db.execute(
            "SELECT m.* FROM members m JOIN workspaces w ON w.id=m.workspace_id AND w.deleted_at IS NULL "
            "WHERE m.workspace_id=? AND m.status='active' AND m.email=?",
            (workspace_id, principal["member"]["email"])).fetchone()
        if row is None:
            raise TenancyError("You are not a member of that workspace", 403)
        return dict(row)

    def switch(self, token, workspace_id):
        principal = self.authenticate(token)
        if not isinstance(workspace_id, str) or not WORKSPACE_ID.match(workspace_id):
            raise TenancyError("Invalid workspace id")
        with self.lock, self._tx():
            # Membership is resolved first, so a caller who is not a member of
            # the target never learns whether it exists; the suspended target
            # is then refused before the current session is revoked.
            membership = self._membership_for(principal, workspace_id)
            self._refuse_suspended_if_known(workspace_id)
            identity = self._session_identity(principal)
            binding = None
            if identity is not None:
                # The new session lives in this workspace, so it points at this
                # workspace's binding: revoking that binding later must not
                # reach a session that belongs to another one.
                row = self.db.execute(
                    "SELECT id FROM identities WHERE provider=? AND subject=? AND workspace_id=? AND member_id=?",
                    (identity["provider"], identity["subject"], workspace_id, membership["id"])).fetchone()
                binding = row["id"] if row is not None else None
            epoch = self._now()
            self.db.execute("UPDATE sessions SET revoked=? WHERE id=?",
                            (_stamp(epoch), principal["session"]["id"]))
            new_token, session = self._issue(workspace_id, membership["id"], epoch, SESSION_TTL,
                                             rotated_from=principal["session"]["id"], auth=principal["auth"],
                                             identity_id=binding,
                                             auth_subject=principal["session"].get("authSubject"))
            self.db.execute("UPDATE members SET last_seen=? WHERE id=?", (_stamp(epoch), membership["id"]))
            self._audit(workspace_id, membership["id"], "session.switched",
                        {"from": principal["workspace"]["id"]})
        return self._principal(session, new_token)

    def workspaces_for(self, principal):
        with self.lock:
            identity = self._session_identity(principal)
            if identity is not None:
                rows = self.db.execute(
                    "SELECT w.id,w.name,w.kind,m.role,m.created FROM identities i "
                    "JOIN members m ON m.id=i.member_id AND m.workspace_id=i.workspace_id "
                    "JOIN workspaces w ON w.id=i.workspace_id "
                    "WHERE i.provider=? AND i.subject=? AND m.status='active' AND w.deleted_at IS NULL "
                    "AND w.suspended_at IS NULL "
                    "ORDER BY w.created,w.id", (identity["provider"], identity["subject"])).fetchall()
                return [dict(row) for row in rows]
            if self.hosted:
                # An email is not an identity: a hosted node never lists other
                # workspaces by it, and a local session cannot switch to one.
                workspace = self._live(principal["workspace"]["id"])
                return [{"id": workspace["id"], "name": workspace["name"], "kind": workspace["kind"],
                         "role": principal["role"], "created": workspace["created"]}]
            rows = self.db.execute(
                "SELECT w.id,w.name,w.kind,m.role,m.created FROM members m JOIN workspaces w ON w.id=m.workspace_id "
                "WHERE m.email=? AND m.status='active' AND w.deleted_at IS NULL AND w.suspended_at IS NULL "
                "ORDER BY w.created,w.id",
                (principal["member"]["email"],)).fetchall()
            return [dict(row) for row in rows]

    # -------------------------------------------------------------- identities
    def _clean_identity(self, provider, subject, login):
        if provider not in PROVIDERS:
            raise TenancyError("Unsupported identity provider")
        subject = clean_text(subject, "Identity subject", 64)
        if not SUBJECT.match(subject):
            raise TenancyError("Identity subject is not valid")
        login = clean_text(login, "Identity login", 39)
        if not LOGIN.match(login):
            raise TenancyError("Identity login is not valid")
        return subject, login

    def link_identity(self, workspace_id, member_id, provider, subject, login, revoke_session=None):
        """Bind an external identity to one member and mint an identity session.

        The caller has already proved both halves: the member by an
        authenticated request that opened the flow, and the account by
        completing the provider's authorization. The session that opened the
        flow is replaced by the identity session.
        """
        subject, login = self._clean_identity(provider, subject, login)
        if not isinstance(revoke_session, str) or not revoke_session.startswith("ses_"):
            raise TenancyError("Linking needs the session that started it", 401, {"code": "link_session_expired"})
        with self.lock, self._tx():
            self._live(workspace_id)
            self._member(workspace_id, member_id)
            # The flow may have been opened minutes ago: the session that
            # started it must still be the member's live session.
            opener = self.db.execute(
                "SELECT * FROM sessions WHERE id=? AND member_id=? AND workspace_id=? AND revoked IS NULL "
                "AND expires>?", (revoke_session, member_id, workspace_id, self._now())).fetchone()
            if opener is None:
                raise TenancyError("The session that started linking has ended; start again", 401,
                                   {"code": "link_session_expired"})
            existing = self.db.execute("SELECT * FROM identities WHERE member_id=? AND provider=?",
                                       (member_id, provider)).fetchone()
            if existing is not None and existing["subject"] != subject:
                raise TenancyError("This member already has a different %s account linked" % provider, 409,
                                   {"code": "identity_already_linked"})
            clash = self.db.execute(
                "SELECT 1 FROM identities WHERE provider=? AND subject=? AND workspace_id=? AND member_id<>?",
                (provider, subject, workspace_id, member_id)).fetchone()
            if clash is not None:
                raise TenancyError("That %s account is already linked to another member of this workspace" % provider,
                                   409, {"code": "identity_in_use"})
            epoch = self._now()
            stamp = _stamp(epoch)
            if existing is None:
                ident = "idn_" + uuid.uuid4().hex
                self.db.execute("INSERT INTO identities(id,provider,subject,member_id,workspace_id,login,created,last_used) "
                                "VALUES(?,?,?,?,?,?,?,?)",
                                (ident, provider, subject, member_id, workspace_id, login, stamp, stamp))
                self._audit(workspace_id, member_id, "identity.linked", {"provider": provider, "login": login})
                created = True
            else:
                ident = existing["id"]
                self.db.execute("UPDATE identities SET login=?,last_used=? WHERE id=?", (login, stamp, ident))
                created = False
            if revoke_session:
                self.db.execute("UPDATE sessions SET revoked=? WHERE id=? AND member_id=? AND revoked IS NULL",
                                (stamp, revoke_session, member_id))
            token, session = self._issue(workspace_id, member_id, epoch, SESSION_TTL,
                                         rotated_from=revoke_session, auth=provider, identity_id=ident,
                                         auth_subject=subject)
            self.db.execute("UPDATE members SET last_seen=? WHERE id=?", (stamp, member_id))
            self._audit(workspace_id, member_id, "session.created", {"session": session["id"], "auth": provider})
        return {"principal": self._principal(session, token), "created": created}

    def _identity_row(self, provider, subject, workspace_id=None):
        sql = ("SELECT i.* FROM identities i "
               "JOIN members m ON m.id=i.member_id AND m.workspace_id=i.workspace_id "
               "JOIN workspaces w ON w.id=i.workspace_id "
               "WHERE i.provider=? AND i.subject=? AND m.status='active' AND w.deleted_at IS NULL "
               "AND w.suspended_at IS NULL")
        args = [provider, subject]
        if workspace_id:
            sql += " AND i.workspace_id=?"
            args.append(workspace_id)
        sql += " ORDER BY i.last_used DESC, i.created DESC, i.id LIMIT 1"
        return self.db.execute(sql, args).fetchone()

    def _identity_session(self, row, provider):
        epoch = self._now()
        stamp = _stamp(epoch)
        self.db.execute("UPDATE identities SET last_used=? WHERE id=?", (stamp, row["id"]))
        token, session = self._issue(row["workspace_id"], row["member_id"], epoch, SESSION_TTL,
                                     auth=provider, identity_id=row["id"], auth_subject=row["subject"])
        self.db.execute("UPDATE members SET last_seen=? WHERE id=?", (stamp, row["member_id"]))
        self._audit(row["workspace_id"], row["member_id"], "session.created",
                    {"session": session["id"], "auth": provider})
        return self._principal(session, token)

    def sign_in(self, provider, subject, workspace_id=None):
        """Mint a session for the member an identity is already bound to.

        Sign-in never creates a member and never binds by email: an account
        that is not linked to a member gets nothing.
        """
        if provider not in PROVIDERS:
            raise TenancyError("Unsupported identity provider")
        subject = clean_text(subject, "Identity subject", 64)
        if workspace_id is not None and (not isinstance(workspace_id, str)
                                         or not WORKSPACE_ID.match(workspace_id)):
            raise TenancyError("Invalid workspace id")
        with self.lock, self._tx():
            row = self._identity_row(provider, subject, workspace_id)
            if row is None:
                if self._suspended_binding(provider, subject, workspace_id):
                    raise suspended_error()
                raise TenancyError("No member is linked to that %s account" % provider, 403,
                                   {"code": "identity_unbound"})
            return self._identity_session(row, provider)

    def sign_up(self, provider, subject, login):
        """Sign an identity in, opening a personal workspace when it has none.

        Sign-up binds by the proved identity and nothing else. The member's
        address is the account's own noreply address, derived from the
        immutable subject and the login the provider returned; no address is
        read from the provider and none is guessed. A node that has no owner
        yet refuses sign-ups, so the first workspace can never be taken by
        whoever reaches a fresh node first.
        """
        if provider not in PROVIDERS:
            raise TenancyError("Unsupported identity provider")
        subject, login = self._clean_identity(provider, subject, login)
        domain = NOREPLY_DOMAIN.get(provider)
        if domain is None:
            raise TenancyError("Sign-up has no address rule for %s" % provider, 403, {"code": "signup_closed"})
        with self.lock, self._tx():
            row = self._identity_row(provider, subject)
            if row is not None:
                return {"principal": self._identity_session(row, provider), "created": False}
            if self._suspended_binding(provider, subject):
                # The account is bound, in a workspace the operator suspended:
                # say so to the account holder instead of pretending it is unbound.
                raise suspended_error()
            if self.signup_mode != "open":
                raise TenancyError("No member is linked to that %s account" % provider, 403,
                                   {"code": "identity_unbound"})
            if not self.has_owner():
                raise TenancyError("This node has not been claimed by its operator yet", 403,
                                   {"code": "node_unclaimed"})
            bound = self._identity_workspace_count(provider, subject)
            if self.max_workspaces and bound >= self.max_workspaces:
                raise TenancyError("This account already has the maximum number of workspaces", 403,
                                   {"code": "workspace_limit"})
            if self.max_tenants and self._active_workspace_count() >= self.max_tenants:
                raise TenancyError("This node has reached its workspace limit", 403, {"code": "node_full"})
            epoch = self._now()
            stamp = _stamp(epoch)
            workspace_id = "ws_" + uuid.uuid4().hex
            path = Path(self.workspace_dir) / (workspace_id + ".db")
            name = "%s 的飞行档案" % login
            self.db.execute("INSERT INTO workspaces(id,name,kind,path,created) VALUES(?,?,?,?,?)",
                            (workspace_id, name, "personal", str(path), stamp))
            member_id = "mem_" + uuid.uuid4().hex
            email = clean_email("%s+%s@%s" % (subject, login.lower(), domain))
            self.db.execute("INSERT INTO members(id,workspace_id,email,name,role,status,created,last_seen) "
                            "VALUES(?,?,?,?,?,?,?,?)",
                            (member_id, workspace_id, email, login, "owner", "active", stamp, stamp))
            identity_id = "idn_" + uuid.uuid4().hex
            self.db.execute("INSERT INTO identities(id,provider,subject,member_id,workspace_id,login,created,last_used) "
                            "VALUES(?,?,?,?,?,?,?,?)",
                            (identity_id, provider, subject, member_id, workspace_id, login, stamp, stamp))
            self._audit(workspace_id, member_id, "workspace.created", {"name": name, "via": "signup"})
            self._audit(workspace_id, member_id, "member.claimed", {"role": "owner", "via": "signup"})
            self._audit(workspace_id, member_id, "identity.linked",
                        {"provider": provider, "login": login, "via": "signup"})
            token, session = self._issue(workspace_id, member_id, epoch, SESSION_TTL,
                                         auth=provider, identity_id=identity_id, auth_subject=subject)
            self._audit(workspace_id, member_id, "session.created", {"session": session["id"], "auth": provider})
            self.open(workspace_id)
            return {"principal": self._principal(session, token), "created": True}

    def unlink_identity(self, actor, provider):
        """Remove the actor's own binding. Other identity sessions end with it."""
        if provider not in PROVIDERS:
            raise TenancyError("Unsupported identity provider")
        workspace_id, member_id = actor["workspace"]["id"], actor["member"]["id"]
        with self.lock, self._tx():
            member = self._member(workspace_id, member_id)
            row = self.db.execute("SELECT * FROM identities WHERE member_id=? AND provider=?",
                                  (member_id, provider)).fetchone()
            if row is None:
                raise TenancyError("No %s account is linked" % provider, 404, {"code": "identity_not_found"})
            if self.hosted and member["role"] == "owner" and self._owner_count(workspace_id) <= 1:
                raise TenancyError("The last owner of a hosted workspace keeps the linked account", 409,
                                   {"code": "last_owner_identity"})
            stamp = _stamp(self._now())
            self.db.execute("DELETE FROM identities WHERE id=?", (row["id"],))
            self.db.execute("UPDATE sessions SET revoked=? WHERE member_id=? AND identity_id=? AND id<>? "
                            "AND revoked IS NULL",
                            (stamp, member_id, row["id"], actor["session"]["id"]))
            self.db.execute("UPDATE sessions SET auth='local',identity_id=NULL,auth_subject=NULL WHERE id=?",
                            (actor["session"]["id"],))
            self._audit(workspace_id, member_id, "identity.unlinked",
                        {"provider": provider, "login": row["login"]})
        return {"unlinked": provider}

    def identities_of(self, member_id):
        with self.lock:
            rows = self.db.execute("SELECT provider,subject,login,created,last_used FROM identities "
                                   "WHERE member_id=? ORDER BY created,id", (member_id,)).fetchall()
        return [{"provider": row["provider"], "subject": row["subject"], "login": row["login"],
                 "created": row["created"], "lastUsed": row["last_used"]} for row in rows]

    def _drop_identities(self, workspace_id, member_id, via):
        """Delete bindings so a removed member or workspace leaves nothing behind."""
        if member_id is None:
            rows = self.db.execute("SELECT member_id,provider,login FROM identities WHERE workspace_id=?",
                                   (workspace_id,)).fetchall()
        else:
            rows = self.db.execute("SELECT member_id,provider,login FROM identities WHERE member_id=? AND workspace_id=?",
                                   (member_id, workspace_id)).fetchall()
        if not rows:
            return
        if member_id is None:
            self.db.execute("DELETE FROM identities WHERE workspace_id=?", (workspace_id,))
        else:
            self.db.execute("DELETE FROM identities WHERE member_id=? AND workspace_id=?", (member_id, workspace_id))
        for row in rows:
            self._audit(workspace_id, row["member_id"], "identity.unlinked",
                        {"provider": row["provider"], "login": row["login"], "via": via})

    # ---------------------------------------------------------------- invites
    def invite(self, actor, workspace_id, email, name, role="viewer", ttl=INVITE_TTL):
        role = clean_role(role)
        email = clean_email(email)
        name = clean_text(name, "Name", 60)
        with self.lock, self._tx():
            # A suspended workspace hands out no invites: the owner's session
            # is already refused, and this covers a direct call.
            self._live(workspace_id)
            actor_member = self._member(workspace_id, actor["member"]["id"])
            if RANK[actor_member["role"]] < RANK["owner"]:
                raise TenancyError("Only an owner can invite members", 403)
            if self.db.execute("SELECT 1 FROM members WHERE workspace_id=? AND email=? AND status='active'",
                               (workspace_id, email)).fetchone():
                raise TenancyError("That email is already a member", 409)
            ident = "inv_" + uuid.uuid4().hex
            token, digest = mint("i", ident)
            epoch = self._now()
            self.db.execute("INSERT INTO invites(id,workspace_id,email,name,role,secret_hash,created,expires,created_by) "
                            "VALUES(?,?,?,?,?,?,?,?,?)",
                            (ident, workspace_id, email, name, role, digest, _stamp(epoch),
                             epoch + float(ttl), actor_member["id"]))
            self._audit(workspace_id, actor_member["id"], "invite.created",
                        {"invite": ident, "role": role, "expiresAt": _stamp(epoch + float(ttl))})
        return {"token": token, "id": ident, "expiresAt": _stamp(epoch + float(ttl)),
                "role": role, "email": email}

    def reenter(self, email, workspace_id=None):
        """Loopback owner re-entry after an explicit logout.

        This is a local convenience, not authentication: the operating-system
        account remains the real boundary. It only ever issues a session for an
        existing active owner membership and never creates a member.
        """
        email = clean_email(email)
        if self.hosted:
            raise TenancyError("A hosted node does not allow owner re-entry by email", 403,
                               {"code": "hosted_node"})
        with self.lock, self._tx():
            rows = self.db.execute(
                "SELECT m.id,m.workspace_id,m.role,w.name FROM members m JOIN workspaces w ON w.id=m.workspace_id "
                "WHERE m.email=? AND m.status='active' AND m.role='owner' AND w.deleted_at IS NULL "
                "AND w.suspended_at IS NULL ORDER BY w.created,w.id", (email,)).fetchall()
            if workspace_id:
                rows = [row for row in rows if row["workspace_id"] == workspace_id]
                if not rows:
                    if self._suspended_owner(email, workspace_id):
                        raise suspended_error()
                    raise TenancyError("No owner membership for that workspace", 403)
            elif not rows:
                if self._suspended_owner(email):
                    raise suspended_error()
                raise TenancyError("No owner membership for that email", 403)
            elif len(rows) > 1:
                raise TenancyError("Choose a workspace", 409, {
                    "choices": [{"id": row["workspace_id"], "name": row["name"]} for row in rows]})
            row = rows[0]
            epoch = self._now()
            token, session = self._issue(row["workspace_id"], row["id"], epoch, SESSION_TTL)
            self.db.execute("UPDATE members SET last_seen=? WHERE id=?", (_stamp(epoch), row["id"]))
            self._audit(row["workspace_id"], row["id"], "session.reentered", {"session": session["id"]})
        return self._principal(session, token)

    def accept(self, token):
        parsed = split_token(token, "i")
        if parsed is None:
            raise TenancyError("Invite is invalid or expired", 401)
        ident, secret = parsed
        with self.lock, self._tx():
            row = self.db.execute("SELECT * FROM invites WHERE id=?", (ident,)).fetchone()
            if row is None or row["used"] is not None or row["revoked"] is not None:
                raise TenancyError("Invite is invalid or expired", 401)
            if not secrets.compare_digest(row["secret_hash"], _digest(secret)):
                raise TenancyError("Invite is invalid or expired", 401)
            epoch = self._now()
            if float(row["expires"]) <= epoch:
                raise TenancyError("Invite is invalid or expired", 401)
            # Refused before the invite is consumed: a suspension that is
            # lifted later must leave the invite usable.
            workspace = self._live(row["workspace_id"])
            member = self.db.execute("SELECT * FROM members WHERE workspace_id=? AND email=?",
                                     (workspace["id"], row["email"])).fetchone()
            if member is None:
                member_id = "mem_" + uuid.uuid4().hex
                stamp = _stamp(epoch)
                self.db.execute("INSERT INTO members(id,workspace_id,email,name,role,status,created,last_seen) "
                                "VALUES(?,?,?,?,?,?,?,?)",
                                (member_id, workspace["id"], row["email"], row["name"], row["role"],
                                 "active", stamp, stamp))
                self._audit(workspace["id"], member_id, "member.joined", {"role": row["role"]})
            elif member["status"] == "removed":
                member_id = member["id"]
                self.db.execute("UPDATE members SET status='active',role=?,name=?,last_seen=? WHERE id=?",
                                (row["role"], row["name"], _stamp(epoch), member_id))
                self._audit(workspace["id"], member_id, "member.rejoined", {"role": row["role"]})
            else:
                member_id = member["id"]
                if RANK[row["role"]] > RANK[member["role"]]:
                    self.db.execute("UPDATE members SET role=? WHERE id=?", (row["role"], member_id))
                    self._audit(workspace["id"], member_id, "member.role_changed",
                                {"from": member["role"], "to": row["role"], "via": "invite"})
            self.db.execute("UPDATE invites SET used=? WHERE id=?", (_stamp(epoch), ident))
            self._audit(workspace["id"], member_id, "invite.accepted", {"invite": ident})
            new_token, session = self._issue(workspace["id"], member_id, epoch, SESSION_TTL)
        return self._principal(session, new_token)

    # ---------------------------------------------------------------- members
    def members(self, workspace_id):
        # Reads take the registry lock too: the registry shares one sqlite
        # connection across request threads, and an unlocked statement can
        # interleave with a locked write on that same connection.
        with self.lock:
            rows = self.db.execute("SELECT id,email,name,role,status,created,last_seen FROM members "
                                   "WHERE workspace_id=? ORDER BY created,id", (workspace_id,)).fetchall()
        return [dict(row) for row in rows]

    def pending_invites(self, workspace_id):
        with self.lock:
            rows = self.db.execute("SELECT id,email,name,role,created,expires FROM invites "
                                   "WHERE workspace_id=? AND used IS NULL AND revoked IS NULL AND expires>? "
                                   "ORDER BY created,id",
                                   (workspace_id, self._now())).fetchall()
        return [{"id": row["id"], "email": row["email"], "name": row["name"], "role": row["role"],
                 "created": row["created"], "expiresAt": _iso(row["expires"])} for row in rows]

    def revoke_invite(self, actor, workspace_id, invite_id):
        """Revoke a pending invite before it is accepted."""
        if not isinstance(invite_id, str) or not invite_id.startswith("inv_"):
            raise TenancyError("Invite not found", 404)
        with self.lock, self._tx():
            actor_member = self._member(workspace_id, actor["member"]["id"])
            if RANK[actor_member["role"]] < RANK["owner"]:
                raise TenancyError("Only an owner can revoke invites", 403)
            epoch = self._now()
            row = self.db.execute(
                "SELECT * FROM invites WHERE id=? AND workspace_id=? AND used IS NULL "
                "AND revoked IS NULL AND expires>?", (invite_id, workspace_id, epoch)).fetchone()
            if row is None:
                raise TenancyError("Invite not found", 404)
            self.db.execute("UPDATE invites SET revoked=? WHERE id=?",
                            (_stamp(epoch), invite_id))
            self._audit(workspace_id, actor_member["id"], "invite.revoked",
                        {"invite": invite_id})
        return {"revoked": invite_id}

    def change_role(self, actor, workspace_id, member_id, role):
        role = clean_role(role)
        with self.lock, self._tx():
            actor_member = self._member(workspace_id, actor["member"]["id"])
            if RANK[actor_member["role"]] < RANK["owner"]:
                raise TenancyError("Only an owner can change roles", 403)
            target = self._member(workspace_id, member_id)
            if target["id"] == actor_member["id"]:
                raise TenancyError("Change your own role from another owner account", 409)
            if target["role"] == role:
                return target
            if target["role"] == "owner" and role != "owner" and self._owner_count(workspace_id) <= 1:
                raise TenancyError("A workspace needs at least one owner", 409)
            self.db.execute("UPDATE members SET role=? WHERE id=?", (role, member_id))
            self._audit(workspace_id, actor_member["id"], "member.role_changed",
                        {"member": member_id, "from": target["role"], "to": role})
        return self._member(workspace_id, member_id)

    def remove_member(self, actor, workspace_id, member_id):
        with self.lock, self._tx():
            actor_member = self._member(workspace_id, actor["member"]["id"])
            if RANK[actor_member["role"]] < RANK["owner"]:
                raise TenancyError("Only an owner can remove members", 403)
            target = self._member(workspace_id, member_id)
            if target["id"] == actor_member["id"]:
                raise TenancyError("Leave the workspace instead of removing yourself", 409)
            if target["role"] == "owner" and self._owner_count(workspace_id) <= 1:
                raise TenancyError("A workspace needs at least one owner", 409)
            self.db.execute("UPDATE members SET status='removed' WHERE id=?", (member_id,))
            self.db.execute("UPDATE sessions SET revoked=? WHERE member_id=? AND revoked IS NULL",
                            (_stamp(self._now()), member_id))
            self._drop_identities(workspace_id, member_id, "member.removed")
            self._audit(workspace_id, actor_member["id"], "member.removed", {"member": member_id})
        return {"removed": member_id}

    def leave(self, actor, workspace_id):
        with self.lock, self._tx():
            member = self._member(workspace_id, actor["member"]["id"])
            if member["role"] == "owner" and self._owner_count(workspace_id) <= 1:
                raise TenancyError("Transfer ownership before leaving", 409)
            self.db.execute("UPDATE members SET status='removed' WHERE id=?", (member["id"],))
            self.db.execute("UPDATE sessions SET revoked=? WHERE member_id=? AND revoked IS NULL",
                            (_stamp(self._now()), member["id"]))
            self._drop_identities(workspace_id, member["id"], "member.left")
            self._audit(workspace_id, member["id"], "member.left", {})
        return {"left": member["id"]}

    def transfer_ownership(self, actor, workspace_id, member_id):
        """Make another active member the owner and step the actor down.

        Promotion followed by self-demotion is refused for a good reason; an
        explicit transfer keeps the workspace with at least one owner and makes
        the intent auditable in one transaction.
        """
        with self.lock, self._tx():
            actor_member = self._member(workspace_id, actor["member"]["id"])
            if actor_member["role"] != "owner":
                raise TenancyError("Only an owner can transfer ownership", 403)
            target = self._member(workspace_id, member_id)
            if target["id"] == actor_member["id"]:
                raise TenancyError("Choose another member", 409)
            if target["role"] == "owner":
                raise TenancyError("That member is already an owner", 409)
            self.db.execute("UPDATE members SET role='owner' WHERE id=?", (target["id"],))
            self.db.execute("UPDATE members SET role='editor' WHERE id=?", (actor_member["id"],))
            self._audit(workspace_id, actor_member["id"], "member.ownership_transferred",
                        {"from": actor_member["id"], "to": target["id"],
                         "targetPreviousRole": target["role"]})
        return {"from": self._member(workspace_id, actor_member["id"]),
                "to": self._member(workspace_id, target["id"])}

    # --------------------------------------------------------------- sessions
    def sessions(self, actor, workspace_id):
        """List active sessions in a workspace without exposing a secret.

        An owner sees every active session; any other member sees only their
        own. Session ids are opaque handles, not bearer credentials.
        """
        with self.lock:
            actor_member = self._member(workspace_id, actor["member"]["id"])
            epoch = self._now()
            if actor_member["role"] == "owner":
                rows = self.db.execute(
                    "SELECT s.id,s.member_id,s.created,s.last_used,s.expires,m.name AS member_name "
                    "FROM sessions s JOIN members m ON m.id=s.member_id "
                    "WHERE s.workspace_id=? AND m.status='active' AND s.revoked IS NULL AND s.expires>? "
                    "ORDER BY s.created DESC,s.id", (workspace_id, epoch)).fetchall()
            else:
                rows = self.db.execute(
                    "SELECT s.id,s.member_id,s.created,s.last_used,s.expires,m.name AS member_name "
                    "FROM sessions s JOIN members m ON m.id=s.member_id "
                    "WHERE s.workspace_id=? AND s.member_id=? AND m.status='active' AND s.revoked IS NULL AND s.expires>? "
                    "ORDER BY s.created DESC,s.id",
                    (workspace_id, actor_member["id"], epoch)).fetchall()
            current = actor["session"]["id"]
            return [{"id": row["id"], "memberId": row["member_id"],
                     "memberName": row["member_name"], "created": row["created"],
                     "lastUsed": _iso(row["last_used"]),
                     "expiresAt": _iso(row["expires"]),
                     "current": row["id"] == current} for row in rows]

    def revoke_session(self, actor, workspace_id, session_id):
        """Revoke another session. The current session must use logout."""
        if not isinstance(session_id, str) or not session_id.startswith("ses_"):
            raise TenancyError("Session not found", 404)
        with self.lock, self._tx():
            actor_member = self._member(workspace_id, actor["member"]["id"])
            epoch = self._now()
            row = self.db.execute(
                "SELECT * FROM sessions WHERE id=? AND workspace_id=? AND revoked IS NULL "
                "AND expires>?", (session_id, workspace_id, epoch)).fetchone()
            if row is None:
                raise TenancyError("Session not found", 404)
            if row["id"] == actor["session"]["id"]:
                raise TenancyError("Use logout to end the current session", 409)
            if RANK[actor_member["role"]] < RANK["owner"] and row["member_id"] != actor_member["id"]:
                raise TenancyError("Only an owner can revoke another member's session", 403)
            self.db.execute("UPDATE sessions SET revoked=? WHERE id=?",
                            (_stamp(epoch), session_id))
            self._audit(workspace_id, actor_member["id"], "session.revoked",
                        {"session": session_id, "member": row["member_id"]})
        return {"revoked": session_id}

    # ------------------------------------------------------------- workspaces
    def create_workspace(self, actor, name):
        name = clean_text(name, "Workspace name")
        with self.lock, self._tx():
            if self.max_workspaces and self._account_workspace_count(actor) >= self.max_workspaces:
                raise TenancyError("This account already has the maximum number of workspaces", 403,
                                   {"code": "workspace_limit"})
            if self.max_tenants and self._active_workspace_count() >= self.max_tenants:
                raise TenancyError("This node has reached its workspace limit", 403, {"code": "node_full"})
            identity = self._session_identity(actor)
            ident = "ws_" + uuid.uuid4().hex
            path = Path(self.workspace_dir) / (ident + ".db")
            self.db.execute("INSERT INTO workspaces(id,name,kind,path,created) VALUES(?,?,?,?,?)",
                            (ident, name, "shared", str(path), _stamp(self._now())))
            member_id = "mem_" + uuid.uuid4().hex
            stamp = _stamp(self._now())
            # Keep the same member id within a workspace set so the roster is coherent.
            email, display = actor["member"]["email"], actor["member"]["name"]
            self.db.execute("INSERT INTO members(id,workspace_id,email,name,role,status,created,last_seen) "
                            "VALUES(?,?,?,?,?,?,?,?)",
                            (member_id, ident, email, display, "owner", "active", stamp, stamp))
            self._audit(ident, member_id, "workspace.created", {"name": name})
            if identity is not None:
                # The creator proved this identity seconds ago; bind it here too,
                # otherwise the new workspace could never be reached by it.
                known = self.db.execute("SELECT login FROM identities WHERE provider=? AND subject=? "
                                        "ORDER BY last_used DESC,created DESC LIMIT 1",
                                        (identity["provider"], identity["subject"])).fetchone()
                login = known["login"] if known is not None else ""
                self.db.execute("INSERT INTO identities(id,provider,subject,member_id,workspace_id,login,created,last_used) "
                                "VALUES(?,?,?,?,?,?,?,?)",
                                ("idn_" + uuid.uuid4().hex, identity["provider"], identity["subject"],
                                 member_id, ident, login, stamp, stamp))
                self._audit(ident, member_id, "identity.linked",
                            {"provider": identity["provider"], "login": login, "via": "workspace.created"})
            # Materialise the database at creation so a missing active workspace
            # file later is an anomaly that fails closed, never a never-opened
            # workspace mistaken for zero spend.
            self.open(ident)
        return {"workspace": self.describe(ident), "memberId": member_id}

    def discard(self, workspace_id, reason="import_failed"):
        """Roll back a workspace that never received user data."""
        with self.lock, self._tx():
            row = self.db.execute("SELECT * FROM workspaces WHERE id=?", (workspace_id,)).fetchone()
            if row is None:
                return False
            self._carry_provider_usage(row, workspace_id)
            self.db.execute("UPDATE workspaces SET deleted_at=?,deleted_reason=? WHERE id=?",
                            (_stamp(self._now()), reason, workspace_id))
            self.db.execute("UPDATE sessions SET revoked=? WHERE workspace_id=? AND revoked IS NULL",
                            (_stamp(self._now()), workspace_id))
            self._drop_identities(workspace_id, None, "workspace.discarded")
            self._audit(workspace_id, None, "workspace.discarded", {"reason": reason})
        self.close(workspace_id)
        for suffix in ("", "-wal", "-shm"):
            try:
                Path(row["path"] + suffix).unlink()
            except FileNotFoundError:
                pass
        return True


    def describe(self, workspace_id):
        workspace = self._workspace(workspace_id)
        return {key: workspace[key] for key in ("id", "name", "kind", "created")}

    def workspace_path(self, workspace_id):
        return self._workspace(workspace_id)["path"]

    def workspace_id_for_path(self, path):
        """The tenant id of the workspace recorded at one database path, or None."""
        with self.lock:
            row = self.db.execute("SELECT id FROM workspaces WHERE path=?", (str(path),)).fetchone()
        return row["id"] if row is not None else None

    def _owner_deletion_checks(self, actor, workspace_id, confirm):
        """Everything an owner deletion depends on, decided in one place.

        Returns (actor_member, workspace). It runs twice: once before the
        export and once inside the transaction that marks the workspace
        deleted. The export is written without the lock, so between the two a
        second request can delete another workspace, end a membership, suspend
        the actor's own workspace or rename this one. Each of those is read
        again rather than assumed.
        """
        actor_member = self._membership_for(actor, workspace_id)
        if actor_member["role"] != "owner":
            raise TenancyError("Only an owner can delete a workspace", 403)
        workspace = self._workspace(workspace_id)
        if confirm != workspace["name"]:
            raise TenancyError("Type the workspace name exactly to confirm deletion")
        if self._active_workspace_count() <= 1:
            raise TenancyError("The last workspace cannot be deleted", 409)
        if actor["workspace"]["id"] == workspace_id:
            raise TenancyError("Switch to another workspace before deleting this one", 409)
        return actor_member, workspace

    def _session_still_live(self, actor):
        """The actor's session as it is now, not as it was when the request began."""
        row = self.db.execute("SELECT revoked,expires FROM sessions WHERE id=?",
                              (actor["session"]["id"],)).fetchone()
        if row is None or row["revoked"] is not None or float(row["expires"]) <= self._now():
            raise TenancyError("Session is invalid or revoked", 401)
        self._refuse_suspended(self._workspace(actor["workspace"]["id"]))

    def delete_workspace(self, actor, workspace_id, confirm, export, cleanup=None):
        """Export, then delete one workspace. Never removes the last workspace."""
        with self.lock, self._tx():
            self._owner_deletion_checks(actor, workspace_id, confirm)
        path, orphans, exported, failed = _exported(export(workspace_id))
        with self.lock, self._tx():
            try:
                actor_member, workspace = self._owner_deletion_checks(actor, workspace_id, confirm)
                self._session_still_live(actor)
            except TenancyError as error:
                # Nothing is marked and no session is revoked. The export was
                # written before this refusal; it stays on disk and the caller
                # is told which file it is.
                error.details = {**error.details, "export": Path(path).name}
                raise
            epoch = _stamp(self._now())
            self._carry_provider_usage(workspace, workspace_id)
            self.db.execute("UPDATE sessions SET revoked=? WHERE workspace_id=? AND revoked IS NULL",
                            (epoch, workspace_id))
            self._drop_identities(workspace_id, None, "workspace.deleted")
            self.db.execute("UPDATE workspaces SET deleted_at=?,deleted_reason='owner_request',export_path=? WHERE id=?",
                            (epoch, str(path), workspace_id))
            self._audit(workspace_id, actor_member["id"], "workspace.deleted",
                        {"export": Path(path).name})
            self._audit(actor["workspace"]["id"], actor_member["id"], "workspace.deleted_from",
                        {"workspace": workspace_id, "export": Path(path).name})
        self.close(workspace_id)
        for suffix in ("", "-wal", "-shm"):
            target = Path(workspace["path"] + suffix)
            try:
                target.unlink()
            except FileNotFoundError:
                pass
        if cleanup is not None:
            cleanup(workspace["path"])
        result = {"deleted": workspace_id, "export": str(path)}
        if orphans is not None:
            # signed off by Chief acting for Owner, 2026-12-30
            result["unexportedOrphanUploads"] = orphans
            # proposed default, pending Owner sign-off (HugoXK/aerion#336, issuecomment-8210537058)
            result["exportedUploads"] = exported
            result["unexportedIntegrityFailedUploads"] = failed
        return result

    # ---------------------------------------------------------------- operator
    # The operator of a node manages tenants with an admin token, never with a
    # session: these methods take no actor and return metadata only — names,
    # counts, sizes and timestamps. No archive row, note, seat, registration or
    # member address leaves through them.

    @staticmethod
    def _storage_bytes(path):
        total = 0
        for suffix in ("", "-wal", "-shm"):
            try:
                total += Path(path + suffix).stat().st_size
            except OSError:
                pass
        return total

    def _admin_summary(self, workspace):
        """One workspace as the operator sees it."""
        ident = workspace["id"]
        epoch = self._now()

        def count(sql, args):
            return int(self.db.execute(sql, args).fetchone()[0])

        if workspace["deleted_at"]:
            state = "deleted"
        elif workspace["suspended_at"]:
            state = "suspended"
        else:
            state = "active"
        return {
            "id": ident,
            "name": workspace["name"],
            "kind": workspace["kind"],
            "state": state,
            "created": workspace["created"],
            "suspendedAt": workspace["suspended_at"],
            "suspendedReason": workspace["suspended_reason"],
            "deletedAt": workspace["deleted_at"],
            "export": Path(workspace["export_path"]).name if workspace["export_path"] else None,
            "members": count("SELECT COUNT(*) FROM members WHERE workspace_id=? AND status='active'", (ident,)),
            "sessions": count("SELECT COUNT(*) FROM sessions WHERE workspace_id=? AND revoked IS NULL AND expires>?",
                              (ident, epoch)),
            "identities": count("SELECT COUNT(*) FROM identities WHERE workspace_id=?", (ident,)),
            "pendingInvites": count("SELECT COUNT(*) FROM invites WHERE workspace_id=? AND used IS NULL "
                                    "AND revoked IS NULL AND expires>?", (ident, epoch)),
            "lastSeen": self.db.execute("SELECT MAX(last_seen) FROM members WHERE workspace_id=?",
                                        (ident,)).fetchone()[0],
            "bytes": self._storage_bytes(workspace["path"]),
        }

    def admin_overview(self):
        """Node-level counts and the switches the operator set."""
        with self.lock:
            workspaces = [self._admin_summary(dict(row))
                          for row in self.db.execute("SELECT * FROM workspaces ORDER BY created,id").fetchall()]
            live = [row for row in workspaces if row["state"] != "deleted"]
            return {
                "generatedAt": _stamp(self._now()),
                "node": {"hosted": self.hosted, "signup": self.signup_mode,
                         "maxWorkspaces": self.max_workspaces, "maxTenants": self.max_tenants},
                "counts": {
                    "workspaces": len(live),
                    "active": sum(1 for row in live if row["state"] == "active"),
                    "suspended": sum(1 for row in live if row["state"] == "suspended"),
                    "deleted": len(workspaces) - len(live),
                    "members": sum(row["members"] for row in live),
                    "sessions": sum(row["sessions"] for row in live),
                    "identities": sum(row["identities"] for row in live),
                    "pendingInvites": sum(row["pendingInvites"] for row in live),
                },
                "bytes": sum(row["bytes"] for row in workspaces) + self._storage_bytes(self.control_path),
            }

    def admin_storage(self):
        """Database sizes by role: bytes only, never a path or a name."""
        with self.lock:
            rows = self.db.execute("SELECT path FROM workspaces").fetchall()
            workspace_bytes = sum(self._storage_bytes(row["path"]) for row in rows)
            control_bytes = self._storage_bytes(self.control_path)
        return {"controlBytes": control_bytes, "workspaceBytes": workspace_bytes,
                "totalBytes": control_bytes + workspace_bytes}

    def admin_workspaces(self):
        """Every workspace the node ever had, deleted ones included."""
        with self.lock:
            return [self._admin_summary(dict(row))
                    for row in self.db.execute("SELECT * FROM workspaces ORDER BY created,id").fetchall()]

    def admin_workspace(self, workspace_id):
        """One workspace with its roster, bindings and live sessions."""
        if not isinstance(workspace_id, str) or not WORKSPACE_ID.match(workspace_id):
            raise TenancyError("Workspace not found", 404)
        with self.lock:
            row = self.db.execute("SELECT * FROM workspaces WHERE id=?", (workspace_id,)).fetchone()
            if row is None:
                raise TenancyError("Workspace not found", 404)
            members = [{"id": item["id"], "name": item["name"], "role": item["role"], "status": item["status"],
                        "created": item["created"], "lastSeen": item["last_seen"]}
                       for item in self.db.execute(
                           "SELECT id,name,role,status,created,last_seen FROM members "
                           "WHERE workspace_id=? ORDER BY created,id", (workspace_id,)).fetchall()]
            identities = [{"provider": item["provider"], "login": item["login"],
                           "created": item["created"], "lastUsed": item["last_used"]}
                          for item in self.db.execute(
                              "SELECT provider,login,created,last_used FROM identities "
                              "WHERE workspace_id=? ORDER BY created,id", (workspace_id,)).fetchall()]
            sessions = [{"id": item["id"], "memberId": item["member_id"], "auth": item["auth"],
                         "created": item["created"], "expiresAt": _iso(item["expires"])}
                        for item in self.db.execute(
                            "SELECT id,member_id,auth,created,expires FROM sessions "
                            "WHERE workspace_id=? AND revoked IS NULL AND expires>? ORDER BY created,id",
                            (workspace_id, self._now())).fetchall()]
            return {"workspace": self._admin_summary(dict(row)), "members": members,
                    "identities": identities, "sessions": sessions}

    def suspend(self, workspace_id, reason=None, operator=None):
        """Stop serving one workspace. Every session ends; nothing is deleted."""
        actor = ("operator", operator) if operator else None
        try:
            reason = clean_text(reason, "Reason", 200, required=False)
            with self.lock, self._tx():
                workspace = self._workspace(workspace_id)
                if workspace["suspended_at"]:
                    return {"workspace": self._admin_summary(workspace), "changed": False, "revokedSessions": 0}
                stamp = _stamp(self._now())
                revoked = int(self.db.execute(
                    "SELECT COUNT(*) FROM sessions WHERE workspace_id=? AND revoked IS NULL",
                    (workspace_id,)).fetchone()[0])
                self.db.execute("UPDATE workspaces SET suspended_at=?,suspended_reason=? WHERE id=?",
                                (stamp, reason, workspace_id))
                self.db.execute("UPDATE sessions SET revoked=? WHERE workspace_id=? AND revoked IS NULL",
                                (stamp, workspace_id))
                detail = {"reason": reason} if reason else {}
                if operator:
                    detail["operator"] = operator
                self._audit(workspace_id, None, "workspace.suspended", detail, actor=actor,
                            target=("workspace", workspace_id))
                summary = self._admin_summary(self._workspace(workspace_id))
        except TenancyError as error:
            # A refused suspension is an operator action that did not happen: it
            # is recorded after the transaction rolled back, so the row survives.
            self._operator_outcome(workspace_id, "workspace.suspend", operator, error)
            raise
        return {"workspace": summary, "changed": True, "revokedSessions": revoked}

    def resume(self, workspace_id, operator=None):
        """Lift a suspension. The sessions it ended stay ended: members sign in again."""
        actor = ("operator", operator) if operator else None
        try:
            with self.lock, self._tx():
                workspace = self._workspace(workspace_id)
                if not workspace["suspended_at"]:
                    return {"workspace": self._admin_summary(workspace), "changed": False}
                self.db.execute("UPDATE workspaces SET suspended_at=NULL,suspended_reason=NULL WHERE id=?",
                                (workspace_id,))
                self._audit(workspace_id, None, "workspace.resumed", {"operator": operator} if operator else {},
                            actor=actor, target=("workspace", workspace_id))
                summary = self._admin_summary(self._workspace(workspace_id))
        except TenancyError as error:
            self._operator_outcome(workspace_id, "workspace.resume", operator, error)
            raise
        return {"workspace": summary, "changed": True}

    def admin_delete(self, workspace_id, confirm, export, cleanup=None, operator=None):
        """Operator deletion: write the export, then remove the database. Never the last workspace."""
        actor = ("operator", operator) if operator else None
        try:
            with self.lock:
                workspace = self._workspace(workspace_id)
                if confirm != workspace["name"]:
                    raise TenancyError("Type the workspace name exactly to confirm deletion", 400,
                                       {"code": "confirm_mismatch"})
                if self._active_workspace_count() <= 1:
                    raise TenancyError("The last workspace cannot be deleted", 409, {"code": "last_workspace"})
        except TenancyError as error:
            self._operator_outcome(workspace_id, "workspace.delete", operator, error)
            raise
        # The export is written before anything is marked: a failed export
        # leaves the workspace exactly as it was.
        try:
            path, orphans, exported, failed = _exported(export(workspace_id))
        except Exception as error:
            self._operator_outcome(workspace_id, "workspace.delete", operator, error)
            raise
        try:
            with self.lock, self._tx():
                # The export ran without the lock, so what the first check
                # established is read again before anything is marked: the workspace
                # is still there under the name that was typed, and it is still not
                # the last one.
                try:
                    workspace = self._workspace(workspace_id)
                    if confirm != workspace["name"]:
                        raise TenancyError("Type the workspace name exactly to confirm deletion", 400,
                                           {"code": "confirm_mismatch"})
                    if self._active_workspace_count() <= 1:
                        raise TenancyError("The last workspace cannot be deleted", 409, {"code": "last_workspace"})
                except TenancyError as error:
                    error.details = {**error.details, "export": Path(path).name}
                    raise
                epoch = _stamp(self._now())
                self._carry_provider_usage(workspace, workspace_id)
                self.db.execute("UPDATE sessions SET revoked=? WHERE workspace_id=? AND revoked IS NULL",
                                (epoch, workspace_id))
                self._drop_identities(workspace_id, None, "workspace.deleted")
                self.db.execute("UPDATE workspaces SET deleted_at=?,deleted_reason='operator_request',export_path=?,"
                                "suspended_at=NULL,suspended_reason=NULL WHERE id=?",
                                (epoch, str(path), workspace_id))
                detail = {"export": Path(path).name, "via": "operator"}
                if operator:
                    detail["operator"] = operator
                self._audit(workspace_id, None, "workspace.deleted", detail, actor=actor,
                            target=("workspace", workspace_id))
        except Exception as error:
            # The second check, or the marking itself, stopped the deletion: the
            # row says so and names the export that was already written.
            self._operator_outcome(workspace_id, "workspace.delete", operator, error,
                                   detail={"export": Path(path).name})
            raise
        self.close(workspace_id)
        for suffix in ("", "-wal", "-shm"):
            target = Path(workspace["path"] + suffix)
            try:
                target.unlink()
            except FileNotFoundError:
                pass
        if cleanup is not None:
            cleanup(workspace["path"])
        result = {"deleted": workspace_id, "export": str(path)}
        if orphans is not None:
            # signed off by Chief acting for Owner, 2026-12-30
            result["unexportedOrphanUploads"] = orphans
            # proposed default, pending Owner sign-off (HugoXK/aerion#336, issuecomment-8210537058)
            result["exportedUploads"] = exported
            result["unexportedIntegrityFailedUploads"] = failed
        return result

    def record_operator_action(self, action, detail=None, operator=None):
        """An operator's own action that belongs to no tenant.

        The audit row carries no workspace, no member and no text: the detail
        is the caller's own small object of identifiers, and the console shows
        it as the node stored it. An operator label, when known, is recorded in
        the detail; the token value never is.
        """
        if operator and detail is not None:
            detail = {**detail, "operator": operator}
        elif operator:
            detail = {"operator": operator}
        with self.lock:
            self._audit(None, None, action, detail, actor=("operator", operator) if operator else None)

    @staticmethod
    def _audit_event(row, admin=False):
        """One audit row as a route answers it; a row without an outcome says so with ``None``."""
        detail = json.loads(row["detail"])
        event = {"id": row["id"], "at": row["created"], "action": row["action"],
                 "memberId": row["member_id"], "actorKind": row["actor_kind"], "actorId": row["actor_id"],
                 "targetKind": row["target_kind"], "targetId": row["target_id"],
                 "outcome": row["outcome"], "requestId": row["request_id"], "detail": detail}
        if admin:
            event["workspaceId"] = row["workspace_id"]
            event["operator"] = detail.get("operator") if isinstance(detail, dict) else None
        return event

    def admin_audit(self, limit=100, workspace_id=None):
        """Audit events across tenants, newest first. Bounded, and never a token."""
        try:
            limit = int(limit)
        except (TypeError, ValueError):
            raise TenancyError("limit must be a whole number")
        limit = max(1, min(500, limit))
        with self.lock:
            if workspace_id:
                rows = self.db.execute("SELECT * FROM audit WHERE workspace_id=? ORDER BY id DESC LIMIT ?",
                                       (workspace_id, limit)).fetchall()
            else:
                rows = self.db.execute("SELECT * FROM audit ORDER BY id DESC LIMIT ?", (limit,)).fetchall()
        return [self._audit_event(row, admin=True) for row in rows]

    # ------------------------------------------------------------ audit + open
    @staticmethod
    def _whole(value, name):
        try:
            return int(value)
        except (TypeError, ValueError):
            raise TenancyError("%s must be a whole number" % name)

    def _audit_rows(self, workspace_id, limit, before=None):
        sql = "SELECT * FROM audit WHERE workspace_id=?"
        params = [workspace_id]
        if before is not None:
            sql += " AND id<?"
            params.append(before)
        sql += " ORDER BY id DESC LIMIT ?"
        params.append(limit)
        return self.db.execute(sql, params).fetchall()

    def audit_page(self, workspace_id, limit=100, before=None):
        """One bounded page of one workspace's audit events, newest first.

        ``before`` is the id of the oldest row of the page before this one, so a
        caller walks back from the newest row. ``nextBefore`` is the id to pass
        as ``before`` for the page before this one, and is ``None`` at the end
        of the table. A limit or a cursor that is not a whole number is refused
        with a 400 rather than silently read as zero. The read holds the
        registry lock, as the operator's own read does.
        """
        limit = max(1, min(200, self._whole(limit, "limit")))
        if before is not None:
            before = self._whole(before, "before")
            if before < 1:
                raise TenancyError("before must be a whole number of at least 1")
        with self.lock:
            rows = self._audit_rows(workspace_id, limit + 1, before)
        events = [self._audit_event(row) for row in rows[:limit]]
        return {"events": events,
                "nextBefore": events[-1]["id"] if len(rows) > limit and events else None}

    def audit(self, workspace_id, limit=100, before=None):
        """Audit events of one workspace, newest first: the events of one page."""
        return self.audit_page(workspace_id, limit, before)["events"]

    def audit_export(self, workspace_id, limit=audit_policy.EXPORT_MAX_ROWS):
        """Every audit row of one workspace, newest first, up to the export bound.

        Returns ``(events, truncated)``: ``truncated`` says the table holds more
        rows than the bound answered with, so an export never looks whole when
        it is not.
        """
        limit = max(1, min(audit_policy.EXPORT_MAX_ROWS, self._whole(limit, "limit")))
        with self.lock:
            rows = self._audit_rows(workspace_id, limit + 1)
        return [self._audit_event(row) for row in rows[:limit]], len(rows) > limit

    def note(self, workspace_id, member_id, action, detail=None, *, actor=None, target=None, outcome="ok"):
        """Record one identity-adjacent event without exposing it to queries."""
        with self.lock:
            self._audit(workspace_id, member_id, action, detail, actor=actor, target=target, outcome=outcome)

    def open(self, workspace_id):
        """Return the (migrated) Workspace instance for one id."""
        if self.factory is None:
            raise TenancyError("No workspace factory is configured", 500)
        with self.lock:
            instance = self.instances.get(workspace_id)
            if instance is not None:
                return instance
            path = self.workspace_path(workspace_id)
            instance = self.factory(path)
            self.instances[workspace_id] = instance
            return instance

    def provider_spend_store(self, workspace_id):
        """The billing store for one active workspace, or fail closed.

        An absent or unopenable workspace store is never replaced with a fresh
        empty database: that would make node-wide spend look smaller than it is.
        """
        with self.lock:
            workspace = self._workspace(workspace_id)
            if workspace_id not in self.instances and not Path(workspace["path"]).is_file():
                raise TenancyError("The workspace spend store is missing", 503,
                                   {"code": "provider_spend_unavailable"})
            try:
                instance = self.open(workspace_id)
            except TenancyError:
                raise
            except Exception as error:
                raise TenancyError("The workspace spend store could not be opened", 503,
                                   {"code": "provider_spend_unavailable"}) from error
            billing = getattr(instance, "billing", None)
            if billing is None:
                raise TenancyError("The workspace has no spend store", 503,
                                   {"code": "provider_spend_unavailable"})
            return billing

    def provider_spend_stores(self):
        """Every active workspace store plus the node-level carry-over ledger."""
        with self.lock:
            active = self.active_workspaces()
        stores = [self.provider_spend_store(row["id"]) for row in active]
        stores.append(self.provider_spend_ledger)
        return stores

    def _provider_usage_rows(self, workspace_id, path):
        """Read a workspace's provider usage rows before its file is removed."""
        instance = self.instances.get(workspace_id)
        if instance is not None:
            billing = getattr(instance, "billing", None)
            if billing is None:
                return []
            try:
                tables = {row[0] for row in billing.db.execute(
                    "SELECT name FROM sqlite_master WHERE type='table'").fetchall()}
                if "billing_provider_usage" not in tables:
                    return []
                return [dict(row) for row in billing.db.execute(
                    "SELECT id,at,month,workspace,traveller,run_id,task_key,provider,tool,units,"
                    "price_lookup,outcome,cost_status,cost_minor,currency,reason "
                    "FROM billing_provider_usage ORDER BY id").fetchall()]
            except sqlite3.Error as error:
                raise TenancyError("Provider spend could not be preserved before deletion", 503,
                                   {"code": "provider_spend_unreadable"}) from error
        target = Path(path)
        if not target.is_file():
            return []
        try:
            connection = sqlite3.connect("file:%s?mode=ro" % target, uri=True)
            connection.row_factory = sqlite3.Row
            try:
                tables = {row[0] for row in connection.execute(
                    "SELECT name FROM sqlite_master WHERE type='table'").fetchall()}
                if "billing_provider_usage" not in tables:
                    return []
                return [dict(row) for row in connection.execute(
                    "SELECT id,at,month,workspace,traveller,run_id,task_key,provider,tool,units,"
                    "price_lookup,outcome,cost_status,cost_minor,currency,reason "
                    "FROM billing_provider_usage ORDER BY id").fetchall()]
            finally:
                connection.close()
        except sqlite3.Error as error:
            raise TenancyError("Provider spend could not be preserved before deletion", 503,
                               {"code": "provider_spend_unreadable"}) from error

    def _carry_provider_usage(self, workspace, workspace_id):
        """Copy one workspace's provider usage into the node ledger in this tx."""
        rows = self._provider_usage_rows(workspace_id, workspace["path"])
        for row in rows:
            self.db.execute(
                "INSERT OR IGNORE INTO provider_spend_ledger(at,month,workspace,traveller,run_id,"
                "task_key,provider,tool,units,price_lookup,outcome,cost_status,cost_minor,currency,"
                "reason,source_workspace,source_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (row["at"], row["month"], row["workspace"], row["traveller"], row["run_id"],
                 row["task_key"], row["provider"], row["tool"], row["units"], row["price_lookup"],
                 row["outcome"], row["cost_status"], row["cost_minor"], row["currency"],
                 row["reason"], workspace_id, row["id"]))

    def attach(self, workspace_id, instance):
        """Register an already booted workspace (the legacy default)."""
        with self.lock:
            self.instances[workspace_id] = instance

    def instances_snapshot(self):
        with self.lock:
            return list(self.instances.values())

    def close(self, workspace_id):
        with self.lock:
            instance = self.instances.pop(workspace_id, None)
        if instance is not None:
            try:
                instance.close()
            except Exception:
                pass

    def close_all(self):
        with self.lock:
            instances = list(self.instances.values())
            self.instances.clear()
        for instance in instances:
            try:
                instance.close()
            except Exception:
                pass
        self.db.close()


class _Transaction:
    """BEGIN IMMEDIATE helper so identity writes serialise across processes."""

    def __init__(self, db, lock):
        self.db = db
        self.lock = lock

    def __enter__(self):
        self.lock.acquire()
        self.db.execute("BEGIN IMMEDIATE")
        return self

    def __exit__(self, kind, value, traceback):
        try:
            if kind is None:
                self.db.execute("COMMIT")
            else:
                self.db.execute("ROLLBACK")
        finally:
            self.lock.release()
        return False
