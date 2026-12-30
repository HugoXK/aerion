"""HTTP tests for deleting the agent event history: a real service on loopback.

The history is the owner's to remove. The node runs in a thread, in the two
shapes it has: a personal node with one user, and a hosted-shaped node with
sessions and roles. The store is seeded straight through AgentHistory, the
same class the node writes with.

Author: HugoXK. Python standard library only.
"""
import sqlite3
import threading
import unittest
from pathlib import Path

from agent_history import AgentHistory
from agent_policy import ApprovalPolicy
from test_tool_routes import Node

ROUTE = "/api/agent/history/delete"


def connect(path):
    return sqlite3.connect(str(path), isolation_level=None)


def seed(path, tenant, run_id, events=2):
    """Write two tool calls and one approval request for one run, as the node would.

    The request of the approval is an event of its own, so one run holds three
    events and one approval record.
    """
    db = connect(path)
    try:
        db.row_factory = sqlite3.Row
        history = AgentHistory(db, threading.RLock(), tenant)
        history.ensure_schema()
        for index in range(events):
            history.record(run_id, "tool.call", {"tool": "fixture", "index": index})
        ApprovalPolicy(history).request(run_id, "fixture.write", "write", "h" * 64)
    finally:
        db.close()


def remaining(path, tenant=None):
    """The events and approval records still stored, for one tenant or all of them."""
    db = connect(path)
    try:
        if tenant is None:
            events = db.execute("SELECT COUNT(*) FROM agent_events").fetchone()[0]
            approvals = db.execute("SELECT COUNT(*) FROM agent_approvals").fetchone()[0]
        else:
            events = db.execute("SELECT COUNT(*) FROM agent_events WHERE tenant=?", (tenant,)).fetchone()[0]
            approvals = db.execute("SELECT COUNT(*) FROM agent_approvals WHERE tenant=?", (tenant,)).fetchone()[0]
        return {"events": events, "approvals": approvals}
    finally:
        db.close()


def deletions(path):
    """The audit rows that record a deletion of the history, oldest first."""
    db = connect(path)
    try:
        return [row[0] for row in db.execute(
            "SELECT event FROM audit WHERE event LIKE 'agent.history.%' ORDER BY id")]
    finally:
        db.close()


def refuse_audit(path, refuse, only=None):
    """Make the audit table of one database refuse inserts, or accept them again.

    A trigger on the node's own database is the fault: the connection the node
    serves with is the one that fails, and nothing in the node is replaced.
    ``only`` limits the refusal to rows that meet a condition on ``NEW``.
    """
    db = connect(path)
    try:
        if refuse:
            db.execute("CREATE TRIGGER IF NOT EXISTS refuse_audit BEFORE INSERT ON audit%s "
                       "BEGIN SELECT RAISE(ABORT,'audit is unavailable'); END"
                       % ("" if only is None else " WHEN " + only))
        else:
            db.execute("DROP TRIGGER IF EXISTS refuse_audit")
    finally:
        db.close()


class HistoryDeletionLocalTests(unittest.TestCase):
    """A personal node: one user, whose session asks for the deletion."""

    def setUp(self):
        self.node = Node(self)
        self.token = self.node.local_token()
        self.path = Path(self.node.dir) / "workspace.db"

    def test_the_owner_deletes_the_whole_history(self):
        seed(self.path, "local", "run-1")
        seed(self.path, "local", "run-2")
        response = self.node.call("POST", ROUTE, token=self.token)
        self.assertEqual(response.status, 200, response.raw[:200])
        self.assertEqual(response.json(), {"events": 6, "approvals": 2, "scope": "all", "runId": None})
        self.assertEqual(remaining(self.path), {"events": 0, "approvals": 0})
        self.assertEqual(deletions(self.path), ["agent.history.deleted"])

    def test_one_run_can_be_deleted_on_its_own(self):
        seed(self.path, "local", "run-1")
        seed(self.path, "local", "run-2")
        response = self.node.call("POST", ROUTE, body={"runId": "run-1"}, token=self.token)
        self.assertEqual(response.status, 200, response.raw[:200])
        self.assertEqual(response.json(), {"events": 3, "approvals": 1, "scope": "run", "runId": "run-1"})
        self.assertEqual(remaining(self.path), {"events": 3, "approvals": 1})
        self.assertEqual(deletions(self.path), ["agent.history.run.deleted"])

    def test_an_empty_history_reports_zero_and_is_audited(self):
        response = self.node.call("POST", ROUTE, token=self.token)
        self.assertEqual(response.status, 200, response.raw[:200])
        self.assertEqual(response.json(), {"events": 0, "approvals": 0, "scope": "all", "runId": None})
        self.assertEqual(deletions(self.path), ["agent.history.deleted"])

    def test_a_bad_run_id_changes_nothing(self):
        seed(self.path, "local", "run-1")
        for bad in ("", "   ", 7, ["run-1"]):
            with self.subTest(bad=bad):
                response = self.node.call("POST", ROUTE, body={"runId": bad}, token=self.token)
                self.assertEqual(response.status, 400, response.raw[:200])
        self.assertEqual(remaining(self.path), {"events": 3, "approvals": 1})
        self.assertEqual(deletions(self.path), [])

    def test_an_unknown_run_removes_nothing_and_says_so(self):
        seed(self.path, "local", "run-1")
        response = self.node.call("POST", ROUTE, body={"runId": "run-missing"}, token=self.token)
        self.assertEqual(response.status, 200, response.raw[:200])
        self.assertEqual(response.json(), {"events": 0, "approvals": 0, "scope": "run", "runId": "run-missing"})
        self.assertEqual(remaining(self.path), {"events": 3, "approvals": 1})

    def test_a_post_without_the_session_token_is_refused(self):
        seed(self.path, "local", "run-1")
        self.assertEqual(self.node.call("POST", ROUTE).status, 401)
        self.assertEqual(remaining(self.path), {"events": 3, "approvals": 1})
        self.assertEqual(deletions(self.path), [])

    def test_a_get_does_not_reach_the_route(self):
        seed(self.path, "local", "run-1")
        self.assertEqual(self.node.call("GET", ROUTE, token=self.token).status, 404)
        self.assertEqual(remaining(self.path), {"events": 3, "approvals": 1})

    def test_an_audit_row_that_cannot_be_written_undoes_the_deletion(self):
        seed(self.path, "local", "run-1")
        refuse_audit(self.path, True)
        self.addCleanup(refuse_audit, self.path, False)
        response = self.node.call("POST", ROUTE, body={"runId": "run-1"}, token=self.token)
        self.assertEqual(response.status, 500, response.raw[:200])
        self.assertEqual(remaining(self.path), {"events": 3, "approvals": 1})
        self.assertEqual(deletions(self.path), [])
        # The audit table was the only thing in the way: the same request then goes through.
        refuse_audit(self.path, False)
        response = self.node.call("POST", ROUTE, body={"runId": "run-1"}, token=self.token)
        self.assertEqual(response.status, 200, response.raw[:200])
        self.assertEqual(remaining(self.path), {"events": 0, "approvals": 0})
        self.assertEqual(deletions(self.path), ["agent.history.run.deleted"])


class HistoryDeletionTenancyTests(unittest.TestCase):
    """A hosted-shaped node: sessions, roles, one workspace of the owner's own."""

    def setUp(self):
        self.node = Node(self, tenancy=True)
        claimed = self.node.call("POST", "/api/session/claim",
                                 body={"name": "Hugo", "email": "owner@example.com", "workspaceName": "主档案"})
        self.assertEqual(claimed.status, 200, claimed.raw[:200])
        self.owner = claimed.json()["token"]
        self.owner_member = claimed.json()["member"]["id"]
        self.workspace = claimed.json()["workspace"]["id"]
        # The first workspace of a node is stored in the node's own database file.
        self.path = Path(self.node.dir) / "workspace.db"

    def member(self, email, role):
        invite = self.node.call("POST", "/api/workspaces/%s/invites" % self.workspace,
                                body={"email": email, "name": email.split("@")[0], "role": role}, token=self.owner)
        self.assertEqual(invite.status, 200, invite.raw[:200])
        accepted = self.node.call("POST", "/api/session/accept", body={"token": invite.json()["token"]})
        self.assertEqual(accepted.status, 200, accepted.raw[:200])
        return accepted.json()["token"]

    def test_the_owner_deletes_the_history_of_the_workspace(self):
        seed(self.path, self.workspace, "run-1")
        response = self.node.call("POST", ROUTE, body={"runId": "run-1"}, token=self.owner)
        self.assertEqual(response.status, 200, response.raw[:200])
        self.assertEqual(response.json(), {"events": 3, "approvals": 1, "scope": "run", "runId": "run-1"})
        self.assertEqual(remaining(self.path, self.workspace), {"events": 0, "approvals": 0})
        self.assertEqual(deletions(self.path), ["agent.history.run.deleted"])

    def test_a_viewer_cannot_delete_the_history(self):
        seed(self.path, self.workspace, "run-1")
        viewer = self.member("viewer@example.com", "viewer")
        for body in ({}, {"runId": "run-1"}):
            with self.subTest(body=body):
                response = self.node.call("POST", ROUTE, body=body, token=viewer)
                self.assertEqual(response.status, 403, response.raw[:200])
        self.assertEqual(remaining(self.path), {"events": 3, "approvals": 1})
        self.assertEqual(deletions(self.path), [])

    def test_an_editor_cannot_delete_the_history_either(self):
        seed(self.path, self.workspace, "run-1")
        editor = self.member("editor@example.com", "editor")
        response = self.node.call("POST", ROUTE, token=editor)
        self.assertEqual(response.status, 403, response.raw[:200])
        self.assertEqual(remaining(self.path), {"events": 3, "approvals": 1})
        self.assertEqual(deletions(self.path), [])

    def test_without_a_session_the_route_refuses(self):
        seed(self.path, self.workspace, "run-1")
        self.assertEqual(self.node.call("POST", ROUTE).status, 401)
        self.assertEqual(remaining(self.path), {"events": 3, "approvals": 1})

    def operational_deletions(self):
        """The deletions the workspace's own audit log names, oldest first."""
        events = self.node.call("GET", "/api/audit", token=self.owner).json()["events"]
        return [row for row in events if row["action"].startswith("agent.history.")]

    def test_the_deletion_is_recorded_against_the_owner_who_asked(self):
        seed(self.path, self.workspace, "run-1")
        seed(self.path, self.workspace, "run-2")
        for body, action, scope, removed, run_id in (
                ({"runId": "run-1"}, "agent.history.run.deleted", "run",
                 {"events": 3, "approvals": 1}, "run-1"),
                ({}, "agent.history.deleted", "all", {"events": 3, "approvals": 1}, None)):
            with self.subTest(action=action):
                response = self.node.call("POST", ROUTE, body=body, token=self.owner)
                self.assertEqual(response.status, 200, response.raw[:200])
                recorded = [row for row in self.operational_deletions() if row["action"] == action]
                self.assertEqual(len(recorded), 1)
                self.assertEqual(recorded[0]["memberId"], self.owner_member)
                self.assertEqual(recorded[0]["detail"], dict(removed, scope=scope, runId=run_id))
        self.assertEqual(remaining(self.path, self.workspace), {"events": 0, "approvals": 0})

    def test_an_audit_row_that_cannot_be_written_undoes_the_deletion(self):
        seed(self.path, self.workspace, "run-1")
        refuse_audit(self.path, True)
        self.addCleanup(refuse_audit, self.path, False)
        response = self.node.call("POST", ROUTE, body={"runId": "run-1"}, token=self.owner)
        self.assertEqual(response.status, 500, response.raw[:200])
        self.assertEqual(remaining(self.path, self.workspace), {"events": 3, "approvals": 1})
        self.assertEqual(deletions(self.path), [])
        self.assertEqual(self.operational_deletions(), [])
        refuse_audit(self.path, False)
        response = self.node.call("POST", ROUTE, body={"runId": "run-1"}, token=self.owner)
        self.assertEqual(response.status, 200, response.raw[:200])
        self.assertEqual(remaining(self.path, self.workspace), {"events": 0, "approvals": 0})
        self.assertEqual(len(self.operational_deletions()), 1)

    def test_a_record_that_cannot_name_the_owner_leaves_the_deletion_audited_in_the_workspace(self):
        # The record against the owner is written after the deletion, into the registry's database.
        seed(self.path, self.workspace, "run-1")
        control = Path(self.node.dir) / "workspace.db.control.db"
        refuse_audit(control, True, only="NEW.action LIKE 'agent.history.%'")
        self.addCleanup(refuse_audit, control, False)
        response = self.node.call("POST", ROUTE, body={"runId": "run-1"}, token=self.owner)
        self.assertEqual(response.status, 500, response.raw[:200])
        self.assertEqual(remaining(self.path, self.workspace), {"events": 0, "approvals": 0})
        self.assertEqual(deletions(self.path), ["agent.history.run.deleted"])
        self.assertEqual(self.operational_deletions(), [])


if __name__ == "__main__":
    unittest.main()
