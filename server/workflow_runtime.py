"""Durable workflow kernel: leases, fences, checkpoints, budgets and approvals.

Author: HugoXK. Python standard library only.

The kernel generalises the durable primitives that the research runtime proved:
a run is a state machine (queued -> running -> paused/succeeded/partial/failed/
cancelled), every claim increments a monotonic fence, and every mutation is
guarded by the fence that owns the run.  The storage is the workspace SQLite
database, so a workflow survives a restart and a stale worker cannot overwrite a
newer result.

All reads and writes are scoped by a tenant derived from the authenticated
principal.  A run, task, event, approval or budget row belonging to another
tenant is indistinguishable from a missing row.

The kernel knows nothing about verification, discovery or import.  Workflow
adapters plug their own work in through ``tasks`` and store results with
``complete_task``; the kernel only enforces durability, fencing, budgets,
approvals, cancellation and the event trace.
"""
import datetime as dt
import json
import sqlite3
import time
import uuid

LOCAL_TENANT = "local"

RUN_STATUSES = ("queued", "running", "paused", "succeeded", "partial", "failed", "cancelled")
TASK_STATUSES = ("pending", "running", "succeeded", "failed", "skipped")
TERMINAL_RUN_STATUSES = ("succeeded", "partial", "failed", "cancelled")

WORKFLOW_SCHEMA = """
CREATE TABLE IF NOT EXISTS workflow_runs(
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  tenant TEXT NOT NULL,
  traveller TEXT NOT NULL,
  idempotency_key TEXT,
  status TEXT NOT NULL,
  fence INTEGER NOT NULL DEFAULT 0,
  lease REAL,
  input TEXT NOT NULL DEFAULT '{}',
  checkpoint TEXT,
  budget TEXT,
  result TEXT,
  error TEXT,
  failure_kind TEXT,
  cancel_requested INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  max_concurrency INTEGER NOT NULL DEFAULT 4,
  created TEXT NOT NULL,
  updated TEXT NOT NULL,
  finished TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS workflow_runs_idem
  ON workflow_runs(tenant,kind,idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS workflow_runs_tenant ON workflow_runs(tenant,created);
CREATE TABLE IF NOT EXISTS workflow_tasks(
  run_id TEXT NOT NULL,
  task_key TEXT NOT NULL,
  status TEXT NOT NULL,
  result TEXT,
  error TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  created TEXT NOT NULL,
  updated TEXT NOT NULL,
  PRIMARY KEY(run_id,task_key)
);
CREATE INDEX IF NOT EXISTS workflow_tasks_run ON workflow_tasks(run_id,status);
CREATE TABLE IF NOT EXISTS workflow_events(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL,
  tenant TEXT NOT NULL,
  seq INTEGER NOT NULL,
  at TEXT NOT NULL,
  kind TEXT NOT NULL,
  payload TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS workflow_events_run ON workflow_events(run_id,seq);
CREATE TABLE IF NOT EXISTS workflow_approvals(
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  tenant TEXT NOT NULL,
  action TEXT NOT NULL,
  scope TEXT NOT NULL,
  decided INTEGER NOT NULL DEFAULT 0,
  approved INTEGER NOT NULL DEFAULT 0,
  note TEXT NOT NULL DEFAULT '',
  created TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS workflow_approvals_run ON workflow_approvals(run_id,created);
CREATE TABLE IF NOT EXISTS workflow_budget(
  tenant TEXT NOT NULL,
  traveller TEXT NOT NULL,
  scope TEXT NOT NULL,
  name TEXT NOT NULL,
  calls INTEGER NOT NULL DEFAULT 0,
  units INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(tenant,traveller,scope,name)
);
"""


class WorkflowError(Exception):
    code = "workflow_error"

    def __init__(self, code, message, details=None):
        super().__init__(message)
        self.code = code
        self.details = details or {}


class StaleFence(WorkflowError):
    code = "stale_fence"

    def __init__(self, message="a newer fence owns this run"):
        super().__init__("stale_fence", message)


class RunCancelled(WorkflowError):
    code = "run_cancelled"

    def __init__(self, message="the run was cancelled"):
        super().__init__("run_cancelled", message)


class BudgetRefused(WorkflowError):
    code = "budget_refused"

    def __init__(self, scope, message, details=None):
        super().__init__("budget_refused", message, dict(details or {}, scope=scope))
        self.scope = scope


def ensure_schema(db):
    """Create the generic workflow tables additively; existing rows are untouched."""
    db.executescript(WORKFLOW_SCHEMA)


def principal_tenant(principal):
    """Derive the tenant scope from the authenticated principal only.

    The tenancy layer resolves one workspace per request.  A request without a
    resolvable workspace identity never reaches a workflow.
    """
    if not isinstance(principal, dict):
        raise WorkflowError("unauthenticated", "an authenticated principal is required")
    workspace = principal.get("workspace")
    ident = workspace.get("id") if isinstance(workspace, dict) else workspace
    if not isinstance(ident, str) or not ident.strip():
        raise WorkflowError("unauthenticated", "the principal names no workspace")
    return ident.strip()


def validate_budget(budget):
    """Validate the optional spend configuration.  Unset means agents cannot spend."""
    if budget is None:
        return None
    if not isinstance(budget, dict):
        raise WorkflowError("invalid_budget", "a budget must be an object")
    if not budget:
        return None
    unknown = sorted(set(budget) - {"task", "traveller"})
    if unknown:
        raise WorkflowError("invalid_budget", "a budget may only name task and traveller scopes")
    checked = {}
    for scope in ("task", "traveller"):
        limit = budget.get(scope)
        if limit is None:
            continue
        if not isinstance(limit, dict) or not limit:
            raise WorkflowError("invalid_budget", "the %s budget needs maxCalls or maxUnits" % scope)
        extra = sorted(set(limit) - {"maxCalls", "maxUnits"})
        if extra:
            raise WorkflowError("invalid_budget", "the %s budget carries unknown limits" % scope)
        for name, value in limit.items():
            if isinstance(value, bool) or not isinstance(value, int) or value < 0:
                raise WorkflowError("invalid_budget", "the %s budget %s must be a whole number that is not negative"
                                    % (scope, name))
        checked[scope] = dict(limit)
    return checked or None


def _stamp(epoch=None):
    if epoch is None:
        return dt.datetime.now(dt.timezone.utc).isoformat()
    return dt.datetime.fromtimestamp(float(epoch), dt.timezone.utc).isoformat()


def _json(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True)


def _loads(value, fallback=None):
    if value is None:
        return fallback
    try:
        return json.loads(value)
    except (TypeError, ValueError):
        return fallback


class WorkflowRuntime:
    """One tenant's view of the durable workflow tables."""

    def __init__(self, db, lock, tenant):
        if not isinstance(tenant, str) or not tenant.strip():
            raise WorkflowError("unauthenticated", "a workflow runtime needs a tenant")
        self.db = db
        self.lock = lock
        self.tenant = tenant.strip()

    # ---- rows --------------------------------------------------------------
    def _run_row(self, run_id):
        row = self.db.execute("SELECT * FROM workflow_runs WHERE id=? AND tenant=?",
                              (str(run_id), self.tenant)).fetchone()
        if row is None:
            raise WorkflowError("not_found", "workflow run not found", {"runId": str(run_id)})
        return row

    def _public_run(self, row):
        return {"id": row["id"], "kind": row["kind"], "tenant": row["tenant"],
                "traveller": row["traveller"], "status": row["status"], "fence": row["fence"],
                "attempts": row["attempts"], "maxAttempts": row["max_attempts"],
                "maxConcurrency": row["max_concurrency"], "cancelRequested": bool(row["cancel_requested"]),
                "budget": _loads(row["budget"]), "input": _loads(row["input"], {}),
                "checkpoint": _loads(row["checkpoint"]), "result": _loads(row["result"]),
                "error": row["error"], "failureKind": row["failure_kind"],
                "createdAt": row["created"], "updatedAt": row["updated"],
                "finishedAt": row["finished"], "lease": row["lease"]}

    @staticmethod
    def _public_task(row):
        return {"runId": row["run_id"], "taskKey": row["task_key"], "status": row["status"],
                "result": _loads(row["result"]), "error": row["error"],
                "attempts": row["attempts"], "createdAt": row["created"], "updatedAt": row["updated"]}

    @staticmethod
    def _public_approval(row):
        return {"id": row["id"], "runId": row["run_id"], "action": row["action"],
                "scope": row["scope"], "decided": bool(row["decided"]),
                "approved": bool(row["decided"]) and bool(row["approved"]),
                "note": row["note"], "createdAt": row["created"]}

    def _event_locked(self, run_id, kind, payload, at):
        seq_row = self.db.execute("SELECT COALESCE(MAX(seq),0)+1 FROM workflow_events WHERE run_id=?",
                                  (run_id,)).fetchone()
        self.db.execute("INSERT INTO workflow_events(run_id,tenant,seq,at,kind,payload) VALUES(?,?,?,?,?,?)",
                        (run_id, self.tenant, int(seq_row[0]), at, kind, _json(payload or {})))
        self.db.execute("DELETE FROM workflow_events WHERE run_id=? AND id NOT IN "
                        "(SELECT id FROM workflow_events WHERE run_id=? ORDER BY id DESC LIMIT 500)",
                        (run_id, run_id))

    def _owner(self, run_id, fence):
        row = self._run_row(run_id)
        if row["status"] == "cancelled" or row["cancel_requested"]:
            raise RunCancelled()
        if int(row["fence"] or 0) != int(fence) or row["status"] != "running":
            raise StaleFence()
        return row

    # ---- lifecycle ---------------------------------------------------------
    def start(self, kind, traveller, input=None, budget=None, tasks=None, idempotency_key=None,
              max_concurrency=4, max_attempts=3, now_epoch=None):
        if not isinstance(kind, str) or not kind.strip():
            raise WorkflowError("invalid_run", "a workflow needs a kind")
        if not isinstance(traveller, str) or not traveller.strip():
            raise WorkflowError("invalid_run", "a workflow needs a traveller")
        if isinstance(max_concurrency, bool) or not isinstance(max_concurrency, int) or not 1 <= max_concurrency <= 16:
            raise WorkflowError("invalid_run", "maxConcurrency must be between 1 and 16")
        if isinstance(max_attempts, bool) or not isinstance(max_attempts, int) or not 1 <= max_attempts <= 10:
            raise WorkflowError("invalid_run", "maxAttempts must be between 1 and 10")
        checked_budget = validate_budget(budget)
        payload = input if isinstance(input, dict) else {}
        keys = []
        for key in tasks or []:
            if not isinstance(key, str) or not key.strip():
                raise WorkflowError("invalid_task", "a task key must be a non-empty string")
            if key in keys:
                raise WorkflowError("invalid_task", "duplicate task key %s" % key)
            keys.append(key)
        stamp = _stamp(now_epoch)
        with self.lock:
            self.db.execute("BEGIN IMMEDIATE")
            try:
                if idempotency_key:
                    existing = self.db.execute(
                        "SELECT * FROM workflow_runs WHERE tenant=? AND kind=? AND idempotency_key=?",
                        (self.tenant, kind, idempotency_key)).fetchone()
                    if existing is not None:
                        self.db.execute("COMMIT")
                        return self._public_run(existing)
                run_id = "wf_" + uuid.uuid4().hex[:24]
                self.db.execute(
                    "INSERT INTO workflow_runs(id,kind,tenant,traveller,idempotency_key,status,"
                    "input,budget,max_attempts,max_concurrency,created,updated) "
                    "VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
                    (run_id, kind, self.tenant, traveller, idempotency_key, "queued",
                     _json(payload), _json(checked_budget) if checked_budget else None,
                     max_attempts, max_concurrency, stamp, stamp))
                for key in keys:
                    self.db.execute(
                        "INSERT INTO workflow_tasks(run_id,task_key,status,created,updated) "
                        "VALUES(?,?,?,?,?)", (run_id, key, "pending", stamp, stamp))
                self._event_locked(run_id, "run.queued", {"kind": kind, "tasks": len(keys)}, stamp)
                self.db.execute("COMMIT")
            except Exception:
                self.db.execute("ROLLBACK")
                raise
        return self.get(run_id)

    def get(self, run_id):
        with self.lock:
            return self._public_run(self._run_row(run_id))

    def list_runs(self, limit=50):
        with self.lock:
            rows = self.db.execute(
                "SELECT * FROM workflow_runs WHERE tenant=? ORDER BY created DESC, id DESC LIMIT ?",
                (self.tenant, max(1, int(limit)))).fetchall()
            return [self._public_run(row) for row in rows]

    def recover(self, now_epoch=None):
        """Expire running runs whose lease is gone; they become claimable again."""
        epoch = time.time() if now_epoch is None else float(now_epoch)
        stamp = _stamp(epoch)
        recovered = []
        with self.lock:
            rows = self.db.execute(
                "SELECT * FROM workflow_runs WHERE tenant=? AND status='running' "
                "AND (lease IS NULL OR lease<?)", (self.tenant, epoch)).fetchall()
            for row in rows:
                self.db.execute("BEGIN IMMEDIATE")
                try:
                    self._event_locked(row["id"], "run.expired",
                                       {"fence": row["fence"], "lease": row["lease"]}, stamp)
                    if int(row["attempts"] or 0) >= int(row["max_attempts"] or 3):
                        self.db.execute(
                            "UPDATE workflow_runs SET status='failed',failure_kind='lease_expired',"
                            "error=?,fence=fence+1,lease=NULL,finished=?,updated=? "
                            "WHERE id=? AND tenant=? AND status='running' AND fence=?",
                            ("lease expired and the attempt limit was reached", stamp, stamp,
                             row["id"], self.tenant, row["fence"]))
                        self._event_locked(row["id"], "run.failed",
                                           {"failureKind": "lease_expired"}, stamp)
                        recovered.append({"id": row["id"], "status": "failed"})
                    else:
                        self.db.execute(
                            "UPDATE workflow_runs SET status='queued',lease=NULL,updated=? "
                            "WHERE id=? AND tenant=? AND status='running' AND fence=?",
                            (stamp, row["id"], self.tenant, row["fence"]))
                        recovered.append({"id": row["id"], "status": "queued"})
                    self.db.execute("COMMIT")
                except Exception:
                    self.db.execute("ROLLBACK")
                    raise
        return recovered

    def claim(self, run_id, now_epoch=None, lease_seconds=120):
        """Take (or take over) the run lease and return the new fence."""
        epoch = time.time() if now_epoch is None else float(now_epoch)
        stamp = _stamp(epoch)
        with self.lock:
            self.db.execute("BEGIN IMMEDIATE")
            try:
                row = self._run_row(run_id)
                if row["status"] in TERMINAL_RUN_STATUSES:
                    raise WorkflowError("run_terminal", "the run is already %s" % row["status"])
                if row["status"] == "paused":
                    raise WorkflowError("awaiting_approval", "the run is waiting for a decision")
                if row["status"] == "running":
                    lease = row["lease"]
                    if lease is not None and float(lease) > epoch:
                        raise WorkflowError("run_leased", "another worker holds an unexpired lease")
                    self._event_locked(row["id"], "run.expired",
                                       {"fence": row["fence"], "lease": lease}, stamp)
                    if int(row["attempts"] or 0) >= int(row["max_attempts"] or 3):
                        self.db.execute(
                            "UPDATE workflow_runs SET status='failed',failure_kind='lease_expired',"
                            "error=?,fence=fence+1,lease=NULL,finished=?,updated=? "
                            "WHERE id=? AND tenant=? AND status='running' AND fence=?",
                            ("lease expired and the attempt limit was reached", stamp, stamp,
                             row["id"], self.tenant, row["fence"]))
                        self._event_locked(row["id"], "run.failed",
                                           {"failureKind": "lease_expired"}, stamp)
                        self.db.execute("COMMIT")
                        raise WorkflowError("attempts_exhausted", "the run exhausted its attempts")
                    updated = self.db.execute(
                        "UPDATE workflow_runs SET status='queued',lease=NULL,updated=? "
                        "WHERE id=? AND tenant=? AND status='running' AND fence=?",
                        (stamp, row["id"], self.tenant, row["fence"]))
                    if updated.rowcount != 1:
                        raise WorkflowError("fence_conflict", "the run moved while it was recovered")
                    row = self._run_row(run_id)
                if row["status"] != "queued":
                    raise WorkflowError("not_claimable", "the run is %s" % row["status"])
                new_fence = int(row["fence"] or 0) + 1
                attempts = int(row["attempts"] or 0) + 1
                updated = self.db.execute(
                    "UPDATE workflow_runs SET status='running',fence=?,lease=?,attempts=?,updated=? "
                    "WHERE id=? AND tenant=? AND fence=? AND status='queued'",
                    (new_fence, epoch + float(lease_seconds), attempts, stamp,
                     row["id"], self.tenant, row["fence"]))
                if updated.rowcount != 1:
                    raise WorkflowError("fence_conflict", "the run was claimed concurrently")
                self._event_locked(row["id"], "run.started",
                                   {"fence": new_fence, "attempt": attempts,
                                    "resumed": bool(row["checkpoint"])}, stamp)
                fresh = self._run_row(run_id)
                self.db.execute("COMMIT")
            except Exception:
                if self.db.in_transaction:
                    self.db.execute("ROLLBACK")
                raise
        return {"run": self._public_run(fresh), "fence": new_fence, "lease": fresh["lease"],
                "leaseSeconds": float(lease_seconds)}

    def cancel(self, run_id, reason="cancelled by the user", now_epoch=None):
        stamp = _stamp(now_epoch)
        with self.lock:
            self.db.execute("BEGIN IMMEDIATE")
            try:
                row = self._run_row(run_id)
                if row["status"] == "cancelled":
                    self.db.execute("COMMIT")
                    return self._public_run(row)
                if row["status"] in ("succeeded", "partial", "failed"):
                    raise WorkflowError("not_cancellable", "the run is already %s" % row["status"])
                self.db.execute(
                    "UPDATE workflow_runs SET status='cancelled',cancel_requested=1,fence=fence+1,"
                    "lease=NULL,finished=?,updated=? WHERE id=? AND tenant=? AND fence=?",
                    (stamp, stamp, row["id"], self.tenant, row["fence"]))
                self.db.execute(
                    "UPDATE workflow_approvals SET decided=1,approved=0,note=? "
                    "WHERE run_id=? AND tenant=? AND decided=0",
                    ("run cancelled before a decision", row["id"], self.tenant))
                self._event_locked(row["id"], "run.cancelled",
                                   {"from": row["status"], "reason": reason}, stamp)
                fresh = self._run_row(run_id)
                self.db.execute("COMMIT")
                return self._public_run(fresh)
            except Exception:
                self.db.execute("ROLLBACK")
                raise

    def finish(self, run_id, fence, status, result=None, error=None, failure_kind=None, now_epoch=None):
        if status not in ("succeeded", "partial", "failed"):
            raise WorkflowError("invalid_status", "a worker may only finish with succeeded, partial or failed")
        stamp = _stamp(now_epoch)
        with self.lock:
            self.db.execute("BEGIN IMMEDIATE")
            try:
                self._owner(run_id, fence)
                updated = self.db.execute(
                    "UPDATE workflow_runs SET status=?,result=?,error=?,failure_kind=?,lease=NULL,"
                    "finished=?,updated=? WHERE id=? AND tenant=? AND fence=? AND status='running' "
                    "AND cancel_requested=0",
                    (status, _json(result) if result is not None else None, error, failure_kind,
                     stamp, stamp, run_id, self.tenant, fence))
                if updated.rowcount != 1:
                    raise StaleFence()
                self.db.execute(
                    "UPDATE workflow_tasks SET status='skipped',error=?,updated=? "
                    "WHERE run_id=? AND status IN ('pending','running')",
                    (error or "the run finished before this task ran", stamp, run_id))
                self._event_locked(run_id, "run." + status,
                                   {"status": status, "error": error, "failureKind": failure_kind}, stamp)
                fresh = self._run_row(run_id)
                self.db.execute("COMMIT")
                return self._public_run(fresh)
            except Exception:
                self.db.execute("ROLLBACK")
                raise

    # ---- tasks and checkpoints --------------------------------------------
    def tasks(self, run_id):
        with self.lock:
            self._run_row(run_id)
            rows = self.db.execute(
                "SELECT * FROM workflow_tasks WHERE run_id=? ORDER BY created, task_key",
                (str(run_id),)).fetchall()
            return [self._public_task(row) for row in rows]

    def checkpoint(self, run_id, fence, checkpoint):
        stamp = _stamp()
        if not isinstance(checkpoint, dict):
            raise WorkflowError("invalid_checkpoint", "a checkpoint must be an object")
        with self.lock:
            self.db.execute("BEGIN IMMEDIATE")
            try:
                row = self._owner(run_id, fence)
                updated = self.db.execute(
                    "UPDATE workflow_runs SET checkpoint=?,updated=? WHERE id=? AND tenant=? "
                    "AND fence=? AND status='running' AND cancel_requested=0",
                    (_json(checkpoint), stamp, run_id, self.tenant, fence))
                if updated.rowcount != 1:
                    raise StaleFence()
                self._event_locked(run_id, "checkpoint.saved",
                                   {"stage": checkpoint.get("stage")}, stamp)
                self.db.execute("COMMIT")
                return {"runId": row["id"], "stage": checkpoint.get("stage")}
            except Exception:
                self.db.execute("ROLLBACK")
                raise

    def _require_task(self, run_id, task_key):
        row = self.db.execute("SELECT * FROM workflow_tasks WHERE run_id=? AND task_key=?",
                              (str(run_id), str(task_key))).fetchone()
        if row is None:
            raise WorkflowError("task_not_found", "workflow task not found", {"taskKey": str(task_key)})
        return row

    def complete_task(self, run_id, fence, task_key, result=None):
        """Record one finished task exactly once.  A replay returns the stored result."""
        stamp = _stamp()
        with self.lock:
            self.db.execute("BEGIN IMMEDIATE")
            try:
                self._owner(run_id, fence)
                task = self._require_task(run_id, task_key)
                if task["status"] == "succeeded":
                    self.db.execute("COMMIT")
                    return {"taskKey": task["task_key"], "status": "succeeded", "reused": True,
                            "result": _loads(task["result"])}
                updated = self.db.execute(
                    "UPDATE workflow_tasks SET status='succeeded',result=?,error=NULL,"
                    "attempts=attempts+1,updated=? WHERE run_id=? AND task_key=? AND status!='succeeded'",
                    (_json(result) if result is not None else None, stamp, str(run_id), str(task_key)))
                if updated.rowcount != 1:
                    raise StaleFence("the task changed while it was recorded")
                self._event_locked(run_id, "task.completed", {"taskKey": str(task_key)}, stamp)
                self.db.execute("COMMIT")
                return {"taskKey": str(task_key), "status": "succeeded", "reused": False, "result": result}
            except Exception:
                self.db.execute("ROLLBACK")
                raise

    def fail_task(self, run_id, fence, task_key, error):
        stamp = _stamp()
        with self.lock:
            self.db.execute("BEGIN IMMEDIATE")
            try:
                self._owner(run_id, fence)
                task = self._require_task(run_id, task_key)
                if task["status"] == "succeeded":
                    self.db.execute("COMMIT")
                    return {"taskKey": task["task_key"], "status": "succeeded", "reused": True,
                            "result": _loads(task["result"])}
                self.db.execute(
                    "UPDATE workflow_tasks SET status='failed',error=?,attempts=attempts+1,updated=? "
                    "WHERE run_id=? AND task_key=? AND status!='succeeded'",
                    (str(error)[:500], stamp, str(run_id), str(task_key)))
                self._event_locked(run_id, "task.failed", {"taskKey": str(task_key), "error": str(error)[:200]}, stamp)
                self.db.execute("COMMIT")
                return {"taskKey": str(task_key), "status": "failed", "reused": False, "error": str(error)[:500]}
            except Exception:
                self.db.execute("ROLLBACK")
                raise

    def event(self, run_id, fence, kind, payload=None):
        stamp = _stamp()
        with self.lock:
            self.db.execute("BEGIN IMMEDIATE")
            try:
                self._owner(run_id, fence)
                self._event_locked(run_id, str(kind), payload or {}, stamp)
                self.db.execute("COMMIT")
                return True
            except Exception:
                self.db.execute("ROLLBACK")
                raise

    def guard(self, run_id, fence):
        """Cheap ownership and cancellation check used before each costly step."""
        with self.lock:
            self._owner(run_id, fence)
            return True

    # ---- approvals ---------------------------------------------------------
    def request_approval(self, run_id, fence, action, scope):
        """Pause the run until a traveller decides.  No mutation is allowed meanwhile."""
        stamp = _stamp()
        with self.lock:
            self.db.execute("BEGIN IMMEDIATE")
            try:
                row = self._owner(run_id, fence)
                existing = self.db.execute(
                    "SELECT * FROM workflow_approvals WHERE run_id=? AND tenant=? AND action=? AND scope=? "
                    "ORDER BY created DESC, id DESC LIMIT 1",
                    (run_id, self.tenant, str(action), str(scope))).fetchone()
                if existing is not None and not existing["decided"]:
                    self.db.execute("COMMIT")
                    return {"approval": self._public_approval(existing), "run": self._public_run(row),
                            "reused": True}
                approval_id = "wfa_" + uuid.uuid4().hex[:20]
                self.db.execute(
                    "INSERT INTO workflow_approvals(id,run_id,tenant,action,scope,decided,approved,note,created) "
                    "VALUES(?,?,?,?,?,0,0,'',?)",
                    (approval_id, run_id, self.tenant, str(action), str(scope), stamp))
                updated = self.db.execute(
                    "UPDATE workflow_runs SET status='paused',fence=fence+1,lease=NULL,updated=? "
                    "WHERE id=? AND tenant=? AND fence=? AND status='running' AND cancel_requested=0",
                    (stamp, run_id, self.tenant, fence))
                if updated.rowcount != 1:
                    raise StaleFence()
                self._event_locked(run_id, "approval.requested",
                                   {"approvalId": approval_id, "action": str(action), "scope": str(scope)}, stamp)
                approval = self.db.execute("SELECT * FROM workflow_approvals WHERE id=?",
                                           (approval_id,)).fetchone()
                fresh = self._run_row(run_id)
                self.db.execute("COMMIT")
                return {"approval": self._public_approval(approval), "run": self._public_run(fresh),
                        "reused": False}
            except Exception:
                self.db.execute("ROLLBACK")
                raise

    def approval(self, run_id, action, scope=None):
        with self.lock:
            self._run_row(run_id)
            if scope is None:
                row = self.db.execute(
                    "SELECT * FROM workflow_approvals WHERE run_id=? AND tenant=? AND action=? "
                    "ORDER BY created DESC, id DESC LIMIT 1",
                    (str(run_id), self.tenant, str(action))).fetchone()
            else:
                row = self.db.execute(
                    "SELECT * FROM workflow_approvals WHERE run_id=? AND tenant=? AND action=? AND scope=? "
                    "ORDER BY created DESC, id DESC LIMIT 1",
                    (str(run_id), self.tenant, str(action), str(scope))).fetchone()
            return self._public_approval(row) if row is not None else None

    def approvals(self, run_id):
        with self.lock:
            self._run_row(run_id)
            rows = self.db.execute(
                "SELECT * FROM workflow_approvals WHERE run_id=? AND tenant=? ORDER BY created DESC, id DESC",
                (str(run_id), self.tenant)).fetchall()
            return [self._public_approval(row) for row in rows]

    def decide_approval(self, approval_id, approved, note=""):
        """Record the traveller's decision.  Approval resumes; refusal cancels."""
        stamp = _stamp()
        with self.lock:
            self.db.execute("BEGIN IMMEDIATE")
            try:
                row = self.db.execute(
                    "SELECT * FROM workflow_approvals WHERE id=? AND tenant=?",
                    (str(approval_id), self.tenant)).fetchone()
                if row is None:
                    raise WorkflowError("not_found", "approval not found")
                if row["decided"]:
                    if bool(row["approved"]) == bool(approved):
                        run = self._public_run(self._run_row(row["run_id"]))
                        self.db.execute("COMMIT")
                        return {"approval": self._public_approval(row), "run": run, "reused": True}
                    raise WorkflowError("approval_decided", "the approval already has another decision")
                run_row = self._run_row(row["run_id"])
                if run_row["status"] != "paused":
                    raise WorkflowError("not_awaiting_approval", "the run is not waiting for a decision")
                self.db.execute(
                    "UPDATE workflow_approvals SET decided=1,approved=?,note=? WHERE id=? AND tenant=?",
                    (1 if approved else 0, str(note or "")[:500], str(approval_id), self.tenant))
                if approved:
                    self.db.execute(
                        "UPDATE workflow_runs SET status='queued',updated=? WHERE id=? AND tenant=? AND status='paused'",
                        (stamp, row["run_id"], self.tenant))
                    self._event_locked(row["run_id"], "approval.approved",
                                       {"approvalId": row["id"], "note": str(note or "")[:200]}, stamp)
                else:
                    self.db.execute(
                        "UPDATE workflow_runs SET status='cancelled',cancel_requested=1,fence=fence+1,"
                        "finished=?,updated=? WHERE id=? AND tenant=? AND status='paused'",
                        (stamp, stamp, row["run_id"], self.tenant))
                    self._event_locked(row["run_id"], "approval.denied",
                                       {"approvalId": row["id"], "note": str(note or "")[:200]}, stamp)
                    self._event_locked(row["run_id"], "run.cancelled",
                                       {"from": "paused", "reason": "approval denied"}, stamp)
                approval = self.db.execute("SELECT * FROM workflow_approvals WHERE id=?",
                                           (str(approval_id),)).fetchone()
                run = self._public_run(self._run_row(row["run_id"]))
                self.db.execute("COMMIT")
                return {"approval": self._public_approval(approval), "run": run, "reused": False}
            except Exception:
                self.db.execute("ROLLBACK")
                raise

    def approved(self, run_id, action, scope):
        with self.lock:
            self._run_row(run_id)
            row = self.db.execute(
                "SELECT * FROM workflow_approvals WHERE run_id=? AND tenant=? AND action=? AND scope=? "
                "AND decided=1 AND approved=1 ORDER BY created DESC, id DESC LIMIT 1",
                (str(run_id), self.tenant, str(action), str(scope))).fetchone()
            return self._public_approval(row) if row is not None else None

    # ---- budgets -----------------------------------------------------------
    def _budget_row(self, traveller, scope, name):
        row = self.db.execute(
            "SELECT calls,units FROM workflow_budget WHERE tenant=? AND traveller=? AND scope=? AND name=?",
            (self.tenant, traveller, scope, name)).fetchone()
        return {"calls": int(row["calls"]) if row else 0, "units": int(row["units"]) if row else 0}

    def spend(self, run_id, fence, task_key, units=1):
        """Atomically reserve one tool call against the task and traveller budgets."""
        units = int(units)
        with self.lock:
            self.db.execute("BEGIN IMMEDIATE")
            try:
                row = self._owner(run_id, fence)
                limits = _loads(row["budget"])
                if not limits:
                    raise BudgetRefused("unconfigured", "no spend budget is configured for this run")
                checks = []
                for scope, name in (("task", str(task_key)), ("traveller", "")):
                    limit = limits.get(scope)
                    if limit is None:
                        continue
                    used = self._budget_row(row["traveller"], scope, name)
                    max_calls = limit.get("maxCalls")
                    max_units = limit.get("maxUnits")
                    if (max_calls is not None and used["calls"] + 1 > int(max_calls)) or \
                            (max_units is not None and used["units"] + units > int(max_units)):
                        raise BudgetRefused(scope, "the %s budget is exhausted" % scope,
                                            {"used": used, "limit": dict(limit), "taskKey": str(task_key)})
                    checks.append((scope, name))
                for scope, name in checks:
                    self.db.execute(
                        "INSERT INTO workflow_budget(tenant,traveller,scope,name,calls,units) VALUES(?,?,?,?,1,?) "
                        "ON CONFLICT(tenant,traveller,scope,name) DO UPDATE SET "
                        "calls=calls+1,units=units+excluded.units",
                        (self.tenant, row["traveller"], scope, name, units))
                self.db.execute("COMMIT")
                return {scope: self._budget_row(row["traveller"], scope, name) for scope, name in checks}
            except Exception:
                self.db.execute("ROLLBACK")
                raise

    def refund(self, run_id, fence, task_key, units=1):
        """Return an unused reservation, e.g. a cached answer that costs nothing."""
        units = int(units)
        with self.lock:
            self.db.execute("BEGIN IMMEDIATE")
            try:
                self._owner(run_id, fence)
                for scope, name in (("task", str(task_key)), ("traveller", "")):
                    self.db.execute(
                        "UPDATE workflow_budget SET calls=MAX(0,calls-1),units=MAX(0,units-?) "
                        "WHERE tenant=? AND traveller=? AND scope=? AND name=?",
                        (units, self.tenant, self._run_row(run_id)["traveller"], scope, name))
                self.db.execute("COMMIT")
                return True
            except Exception:
                self.db.execute("ROLLBACK")
                raise

    def budget_used(self, run_id, task_key=None):
        with self.lock:
            row = self._run_row(run_id)
            result = {"traveller": self._budget_row(row["traveller"], "traveller", "")}
            if task_key is not None:
                result["task"] = self._budget_row(row["traveller"], "task", str(task_key))
            return result

    # ---- replay and trace --------------------------------------------------
    def trace(self, run_id, limit=200):
        with self.lock:
            self._run_row(run_id)
            rows = self.db.execute(
                "SELECT * FROM workflow_events WHERE run_id=? AND tenant=? ORDER BY seq DESC LIMIT ?",
                (str(run_id), self.tenant, max(1, int(limit)))).fetchall()
            return [{"seq": row["seq"], "at": row["at"], "kind": row["kind"],
                     "payload": _loads(row["payload"], {})} for row in reversed(rows)]

    def replay(self, run_id):
        """Return a past run's basis without executing anything."""
        with self.lock:
            run = self._public_run(self._run_row(run_id))
            task_rows = self.db.execute(
                "SELECT * FROM workflow_tasks WHERE run_id=? ORDER BY created, task_key",
                (str(run_id),)).fetchall()
            tasks = [self._public_task(row) for row in task_rows]
        return {"run": run, "tasks": tasks, "events": self.trace(run_id, limit=500)}
