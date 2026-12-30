"""Tests for the agent boundary as wired into the research worker.

Author: HugoXK. Python standard library only.
"""
import json
import socket
import sqlite3
import tempfile
import unittest
from pathlib import Path

from agent_history import AgentHistory
from inference_adapter import InferenceAdapter
from local_model import LocalModel
from service import Workspace

URL = "http://127.0.0.1:11434/v1/chat/completions"
BODY = {"title": "Scheduled 787 watch", "origins": ["JFK"], "maxKm": 20000,
        "targetVariant": "B78X", "targetAirline": "BA"}
PLAN = {"steps": [{"tool": "ledger.read", "reason": "start from the captured ledger"},
                  {"tool": "coverage.read", "reason": "check what the workspace covers"}]}


class FakeResponse:
    status = 200

    def __init__(self, body):
        self.body = body
        self.headers = {"Content-Type": "application/json"}

    def read(self, limit=-1):
        return self.body if limit is None or limit <= 0 else self.body[:limit]

    def __enter__(self):
        return self

    def __exit__(self, *exc_info):
        return False


class FakeEndpoint:
    def __init__(self, error=None):
        self.error = error
        self.requests = []

    def open(self, request, timeout=None):
        self.requests.append(request)
        if self.error is not None:
            raise self.error
        message = json.dumps(PLAN)
        return FakeResponse(json.dumps({"choices": [{"message": {"content": message}}]}).encode("utf-8"))


class JumpingClock:
    """Two flat ticks, then a jump past the wall-clock budget (same shape as the scheduler tests)."""

    def __init__(self, jump=10):
        self.value, self.calls, self.jump = 0.0, 0, jump

    def __call__(self):
        self.calls += 1
        return self.value if self.calls <= 2 else self.value + self.jump


class AgentWiringTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.path = Path(self.temp.name) / "node.db"
        self.ws = Workspace(self.path)

    def tearDown(self):
        self.ws.close()
        self.temp.cleanup()

    def run_once(self, workspace=None, **extra):
        workspace = workspace or self.ws
        job = workspace.enqueue(dict(BODY, **extra), now_epoch=1000)
        workspace.tick(now_epoch=1000)
        return workspace.get(job["id"])

    def events(self, job, kind=None, tenant="local", workspace=None):
        workspace = workspace or self.ws
        history = AgentHistory(workspace.db, workspace.lock, tenant)
        run_id = job["runs"][0]["id"]
        return [event["payload"] for event in history.events(run_id) if kind is None or event["kind"] == kind]

    def test_a_new_database_gets_the_agent_tables(self):
        tables = {row[0] for row in self.ws.db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        self.assertTrue({"agent_events", "agent_approvals"} <= tables)

    def test_no_adapter_configured_keeps_the_worker_deterministic(self):
        self.assertEqual(self.ws.agent_adapter.reason, "adapter_disabled")
        job = self.run_once()
        self.assertEqual(job["status"], "ready")
        self.assertEqual(self.events(job, "model.output"), [])
        self.assertEqual(job["runs"][0]["toolCalls"], len(self.events(job, "tool.call")))

    def test_every_tool_call_is_preceded_by_an_allow_list_decision(self):
        job = self.run_once()
        history = AgentHistory(self.ws.db, self.ws.lock)
        kinds = [event["kind"] for event in history.events(job["runs"][0]["id"])]
        calls = [index for index, kind in enumerate(kinds) if kind == "tool.call"]
        self.assertTrue(calls)
        for index in calls:
            self.assertEqual(kinds[index - 1], "allowlist.decision")
        decisions = self.events(job, "allowlist.decision")
        self.assertTrue(all(decision["allowed"] and decision["reason"] == "read_tool" for decision in decisions))
        self.assertEqual(len(decisions), len(calls))
        self.assertTrue(all(event["kind"] == "read" and event["decision"] == "allowed" for event in self.events(job, "tool.call")))

    def test_an_enabled_adapter_records_its_proposal_and_changes_nothing_else(self):
        endpoint = FakeEndpoint()
        self.ws.agent_adapter = InferenceAdapter(LocalModel(url=URL, model="test-model", opener=endpoint), enabled=True)
        job = self.run_once()
        self.assertEqual(job["status"], "ready")
        self.assertEqual(len(endpoint.requests), 1)
        outputs = self.events(job, "model.output")
        self.assertEqual(len(outputs), 1)
        self.assertEqual(outputs[0]["ok"], True)
        self.assertEqual([step["tool"] for step in outputs[0]["steps"]], ["ledger.read", "coverage.read"])
        self.assertEqual((outputs[0]["model"], outputs[0]["endpoint"]), ("test-model", "127.0.0.1:11434"))
        self.assertIn("Scheduled 787 watch", endpoint.requests[0].data.decode("utf-8"))
        baseline = Path(self.temp.name) / "baseline.db"
        plain = Workspace(baseline)
        try:
            reference = self.run_once(workspace=plain)
            reference_tools = [event["tool"] for event in self.events(reference, "tool.call", workspace=plain)]
        finally:
            plain.close()
        self.assertEqual([event["tool"] for event in self.events(job, "tool.call")], reference_tools)

    def test_a_failing_model_call_is_recorded_and_the_run_still_finishes(self):
        self.ws.agent_adapter = InferenceAdapter(
            LocalModel(url=URL, model="test-model", opener=FakeEndpoint(error=socket.timeout("timed out"))), enabled=True)
        job = self.run_once()
        self.assertEqual(job["status"], "ready")
        outputs = self.events(job, "model.output")
        self.assertEqual([(outputs[0]["ok"], outputs[0]["reason"])], [(False, "timeout")])

    def test_a_failed_attempt_records_its_reason(self):
        job = self.ws.enqueue(dict(BODY, maxAttempts=1, researchPolicy={"maxWallSeconds": 1}), now_epoch=1000)
        self.ws.tick(now_epoch=1000, clock=JumpingClock())
        job = self.ws.get(job["id"])
        self.assertEqual((job["status"], job["failureKind"]), ("failed", "timeout"))
        failures = self.events(job, "failure")
        self.assertEqual(len(failures), 1)
        self.assertEqual((failures[0]["code"], failures[0]["retryable"]), ("timeout", True))
        self.assertIn("Wall-clock budget", failures[0]["message"])

    def test_history_rows_carry_the_workspace_tenant(self):
        self.ws.close()
        self.ws = Workspace(self.path, tenant="workspace-9")
        job = self.run_once()
        self.assertEqual(job["status"], "ready")
        self.assertTrue(self.events(job, tenant="workspace-9"))
        self.assertEqual(self.events(job, tenant="local"), [])
        self.assertEqual(AgentHistory(self.ws.db, self.ws.lock, "local").events(job["runs"][0]["id"]), [])


class AgentHistoryDeletionTests(unittest.TestCase):
    """Deleting the history and auditing the deletion are one transaction."""

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.ws = Workspace(str(Path(self.temp.name) / "workspace.db"))
        self.addCleanup(self.ws.close)
        self.history = AgentHistory(self.ws.db, self.ws.lock, self.ws.tenant)
        self.history.ensure_schema()
        self.history.record("run-1", "tool.call", {"tool": "fixture"})

    def audit_rows(self):
        return [row[0] for row in self.ws.db.execute(
            "SELECT event FROM audit WHERE event LIKE 'agent.history.%' ORDER BY id")]

    def refuse_audit(self):
        self.ws.db.execute("CREATE TRIGGER refuse_audit BEFORE INSERT ON audit "
                           "BEGIN SELECT RAISE(ABORT,'audit is unavailable'); END")

    def test_an_audit_row_that_cannot_be_written_undoes_the_deletion(self):
        self.refuse_audit()
        with self.assertRaises(sqlite3.IntegrityError):
            self.ws.delete_agent_history("run-1")
        self.assertFalse(self.ws.db.in_transaction)
        self.assertEqual(self.history.count("run-1"), 1)
        self.assertEqual(self.audit_rows(), [])

    def test_the_note_is_written_once_the_deletion_has_committed(self):
        notes = []
        self.ws.delete_agent_history("run-1", note=lambda event, detail: notes.append(
            dict(detail, event=event, committed=not self.ws.db.in_transaction)))
        self.assertEqual(notes, [{"events": 1, "approvals": 0, "scope": "run", "runId": "run-1",
                                  "event": "agent.history.run.deleted", "committed": True}])

    def test_the_note_carries_the_run_id_as_it_was_stored(self):
        run_id = "r" * 200
        self.history.record(run_id, "tool.call", {"tool": "fixture"})
        notes = []
        view = self.ws.delete_agent_history(run_id, note=lambda event, detail: notes.append(detail))
        self.assertEqual(notes, [{"events": 1, "approvals": 0, "scope": "run", "runId": "r" * 80}])
        self.assertEqual(view["runId"], run_id)

    def test_the_deletion_joins_a_transaction_the_caller_has_open(self):
        self.ws.db.execute("BEGIN IMMEDIATE")
        self.ws.delete_agent_history("run-1")
        # The caller's transaction is still open: nothing is kept until it commits.
        self.assertTrue(self.ws.db.in_transaction)
        self.ws.db.execute("ROLLBACK")
        self.assertEqual(self.history.count("run-1"), 1)
        self.assertEqual(self.audit_rows(), [])
        self.ws.db.execute("BEGIN IMMEDIATE")
        self.ws.delete_agent_history()
        self.ws.db.execute("COMMIT")
        self.assertEqual(self.history.count("run-1"), 0)
        self.assertEqual(self.audit_rows(), ["agent.history.deleted"])

    def test_a_refused_audit_row_inside_a_callers_transaction_is_left_to_the_caller(self):
        self.ws.db.execute("BEGIN IMMEDIATE")
        self.refuse_audit()
        with self.assertRaises(sqlite3.IntegrityError):
            self.ws.delete_agent_history("run-1")
        self.assertTrue(self.ws.db.in_transaction)
        self.ws.db.execute("ROLLBACK")
        self.assertEqual(self.history.count("run-1"), 1)
        self.assertEqual(self.audit_rows(), [])


if __name__ == "__main__":
    unittest.main()
