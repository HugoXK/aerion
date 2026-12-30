"""Single-use, content-bound approvals for agent actions that are not read-only.

Author: HugoXK. Python standard library only.

A write or external action, and any change of scope, spend or publication,
needs an approval record that a human decided. The record is bound to the hash
of the exact proposal and inputs it covers, it is consumed by the first action
that matches, and it expires the moment the proposal or the inputs change.
Everything else fails closed: no record, a pending record, a refusal, a stale
hash or a second use all raise ``ApprovalRefused``, and none of them runs the
action. The records live in the node's own database next to the event history
(see ``agent_history``); nothing here is published or sent off the node.
"""
import hashlib
import json
import uuid
from contextlib import contextmanager

READ = "read"


class ApprovalRefused(Exception):
    """A non-read action was not authorized. ``code`` says why; the action never runs."""

    def __init__(self, code, message, details=None):
        super().__init__(message)
        self.code = code
        self.details = details or {}


def content_hash(action, proposal, inputs=None):
    """Hash the exact content an approval covers: the action, the proposal and its inputs."""
    body = json.dumps({"action": str(action), "proposal": proposal, "inputs": inputs or {}},
                      ensure_ascii=False, sort_keys=True, default=str)
    return hashlib.sha256(body.encode("utf-8")).hexdigest()


class ApprovalPolicy:
    """Approval records of one tenant, stored in the additive ``agent_approvals`` table.

    ``history`` is the ``AgentHistory`` that owns the same database and lock.
    Every state change is also written there as an ``approval.*`` event, in the
    same transaction as the change it describes.
    """

    def __init__(self, history):
        self.history = history
        self.db = history.db
        self.lock = history.lock
        self.tenant = history.tenant

    @contextmanager
    def _unit(self):
        """Run a block as one immediate transaction, or join the caller's open one."""
        with self.lock:
            own = not self.db.in_transaction
            if own:
                self.db.execute("BEGIN IMMEDIATE")
            try:
                yield
            except Exception:
                if own:
                    self.db.execute("ROLLBACK")
                raise
            if own:
                self.db.execute("COMMIT")

    def _public(self, row):
        return {"approvalId": row["id"], "runId": row["run_id"], "action": row["action"],
                "kind": row["kind"], "contentHash": row["content_hash"],
                "decided": bool(row["decided"]), "approved": bool(row["approved"]),
                "note": row["note"], "created": row["created"], "decidedAt": row["decided_at"],
                "usedAt": row["used_at"]}

    def _rows(self, sql, params):
        cursor = self.db.execute(sql, params)
        names = [column[0] for column in cursor.description]
        return [dict(zip(names, row)) for row in cursor.fetchall()]

    def get(self, approval_id):
        """Return one approval record of this tenant, or ``None``."""
        with self.lock:
            rows = self._rows("SELECT * FROM agent_approvals WHERE id=? AND tenant=?",
                              (str(approval_id), self.tenant))
        return self._public(rows[0]) if rows else None

    def approvals(self, run_id):
        """Return a run's approval records, newest first."""
        with self.lock:
            rows = self._rows("SELECT * FROM agent_approvals WHERE tenant=? AND run_id=? "
                              "ORDER BY rowid DESC", (self.tenant, str(run_id)))
        return [self._public(row) for row in rows]

    def request(self, run_id, action, kind, content_hash):
        """Record that an action waits for a human decision and return the pending record."""
        approval_id = "aga_" + uuid.uuid4().hex[:20]
        run_id, action, kind, digest = str(run_id), str(action), str(kind), str(content_hash)
        with self._unit():
            self.db.execute(
                "INSERT INTO agent_approvals(id,tenant,run_id,action,kind,content_hash,created) "
                "VALUES(?,?,?,?,?,?,?)",
                (approval_id, self.tenant, run_id, action, kind, digest, self.history.clock()))
            self.history.record_locked(run_id, "approval.requested",
                                       {"approvalId": approval_id, "action": action, "kind": kind,
                                        "contentHash": digest})
        return self.get(approval_id)

    def decide(self, approval_id, approved, note=""):
        """Record the human decision once; a second, different decision is refused."""
        approval_id = str(approval_id)
        with self._unit():
            rows = self._rows("SELECT * FROM agent_approvals WHERE id=? AND tenant=?",
                              (approval_id, self.tenant))
            if not rows:
                raise ApprovalRefused("not_found", "approval record not found",
                                      {"approvalId": approval_id})
            row = rows[0]
            if row["decided"]:
                if bool(row["approved"]) != bool(approved):
                    raise ApprovalRefused("approval_decided",
                                          "the approval already has another decision",
                                          {"approvalId": approval_id})
                return self._public(row)
            self.db.execute(
                "UPDATE agent_approvals SET decided=1,approved=?,note=?,decided_at=? "
                "WHERE id=? AND tenant=?",
                (1 if approved else 0, str(note or "")[:500], self.history.clock(),
                 approval_id, self.tenant))
            self.history.record_locked(row["run_id"], "approval.decided",
                                       {"approvalId": approval_id, "action": row["action"],
                                        "approved": bool(approved), "note": str(note or "")[:200]})
        return self.get(approval_id)

    def consume(self, run_id, action, expected_hash, used_key=""):
        """Spend the decided approval that covers exactly this content, or fail closed.

        The used-mark runs as one immediate transaction, so a record cannot be
        spent twice. When nothing can be spent the refusal is written to the
        event history and ``ApprovalRefused`` is raised with the most specific
        reason; the caller must not run the action.
        """
        run_id, action, digest = str(run_id), str(action), str(expected_hash)
        key = str(used_key or "")[:120]
        spent = None
        with self.lock:
            rows = self._rows("SELECT * FROM agent_approvals WHERE tenant=? AND run_id=? AND action=? "
                              "ORDER BY rowid DESC", (self.tenant, run_id, action))
            match = next((row for row in rows if self._covers(row, digest)), None)
            if match is not None:
                with self._unit():
                    current = self._rows("SELECT * FROM agent_approvals WHERE id=?", (match["id"],))[0]
                    if self._covers(current, digest):
                        self.db.execute("UPDATE agent_approvals SET used_at=?,used_key=? "
                                        "WHERE id=? AND tenant=?",
                                        (self.history.clock(), key, current["id"], self.tenant))
                        self.history.record_locked(run_id, "approval.consumed",
                                                   {"approvalId": current["id"], "action": action,
                                                    "contentHash": digest, "idempotencyKey": key})
                        spent = self._rows("SELECT * FROM agent_approvals WHERE id=?",
                                           (current["id"],))[0]
        if spent is None:
            code, message = self._refusal(run_id, action, digest, rows)
            raise ApprovalRefused(code, message, {"action": action, "contentHash": digest})
        return self._public(spent)

    @staticmethod
    def _covers(row, digest):
        """A record covers content only when a human approved that exact hash and it is unused."""
        return bool(row["decided"] and row["approved"] and not row["used_at"]
                    and row["content_hash"] == digest)

    def _refusal(self, run_id, action, digest, rows):
        """Write the refusal to the event history and return its code and message."""
        if not rows:
            code, message = "approval_required", "no approval record covers this action"
        elif any(row["content_hash"] == digest and row["decided"] and row["approved"] for row in rows):
            code, message = "approval_used", "the approval for this exact content was already used"
        elif any(row["decided"] and row["approved"] and row["content_hash"] != digest for row in rows):
            code, message = "approval_stale", "the proposal or its inputs changed since the approval"
        elif any(row["decided"] for row in rows):
            code, message = "approval_denied", "the approval for this action was refused"
        else:
            code, message = "approval_pending", "the approval for this action has no decision yet"
        with self._unit():
            self.history.record_locked(run_id, "approval.refused",
                                       {"approvalId": rows[0]["id"] if rows else "", "action": action,
                                        "reason": code, "contentHash": digest})
        return code, message


def registry_resolver(policy, run_id):
    """Return the hook ``ToolRegistry`` calls for a non-read tool.

    The hook spends the approval that covers exactly this tool and these inputs,
    so a changed payload, a reused record or a missing decision all fail closed.
    """
    def resolve(tool, kind, input_payload):
        return policy.consume(run_id, tool, content_hash(tool, input_payload))
    return resolve
