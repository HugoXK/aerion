"""Tests for the allow-list decisions and approval gate of the research tool registry.

Author: HugoXK. Python standard library only.
"""
import sqlite3
import threading
import unittest

from agent_history import AgentHistory
from agent_policy import ApprovalPolicy, content_hash, registry_resolver
from research_runtime import ApprovalRequired, Deadline, ToolNotAllowed, ToolRegistry

MISSION = {"missionId": "mission-1", "revision": 1, "researchPolicy": {"maxToolCalls": 24}}
SPECS = {"ledger.read": {"kind": "read", "label": "Read the captured ledger"},
         "note.write": {"kind": "write", "label": "Write a note"}}


def registry(**hooks):
    return ToolRegistry(MISSION, Deadline(30, clock=lambda: 0.0), specs=SPECS, clock=lambda: 0.0, **hooks)


class RegistryDecisionTests(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:", check_same_thread=False, isolation_level=None)
        self.db.row_factory = sqlite3.Row
        self.history = AgentHistory(self.db, threading.RLock(), "local")
        self.history.ensure_schema()
        self.decisions, self.calls = [], []

    def tearDown(self):
        self.db.close()

    def tool_registry(self, **hooks):
        hooks.setdefault("on_decision", self.decisions.append)
        hooks.setdefault("on_call", self.calls.append)
        return registry(**hooks)

    def test_every_call_is_checked_against_the_allow_list_and_reported(self):
        value = self.tool_registry().invoke("ledger.read", lambda: "ledger", input_payload={"a": 1})
        self.assertEqual(value, "ledger")
        self.assertEqual(self.decisions, [{"tool": "ledger.read", "kind": "read", "allowed": True,
                                          "reason": "read_tool"}])
        self.assertEqual((self.calls[0]["tool"], self.calls[0]["decision"], self.calls[0]["ok"]),
                         ("ledger.read", "allowed", True))

    def test_an_unknown_tool_is_refused_before_it_runs(self):
        ran = []
        with self.assertRaises(ToolNotAllowed):
            self.tool_registry().invoke("ghost.call", lambda: ran.append(1))
        self.assertEqual(ran, [])
        self.assertEqual(self.decisions, [{"tool": "ghost.call", "kind": None, "allowed": False,
                                          "reason": "not_in_allowlist"}])
        self.assertEqual(self.calls, [])

    def test_a_failed_call_keeps_its_decision_and_its_error(self):
        def boom():
            raise ValueError("ledger unreadable")
        with self.assertRaises(ValueError):
            self.tool_registry().invoke("ledger.read", boom)
        self.assertEqual((self.calls[0]["decision"], self.calls[0]["error"]), ("allowed", "ValueError"))

    def test_a_write_tool_fails_closed_without_a_hook_or_a_legacy_approval(self):
        ran = []
        with self.assertRaises(ApprovalRequired):
            self.tool_registry().invoke("note.write", lambda: ran.append(1))
        self.assertEqual(ran, [])
        self.assertEqual(self.decisions[-1], {"tool": "note.write", "kind": "write", "allowed": False,
                                              "reason": "approval_required"})
        legacy = ToolRegistry(MISSION, Deadline(30, clock=lambda: 0.0), specs=SPECS, clock=lambda: 0.0,
                              approvals=[{"action": "note.write", "approved": True}])
        self.assertEqual(legacy.invoke("note.write", lambda: "written"), "written")

    def test_a_write_runs_once_with_an_approval_bound_to_its_content(self):
        policy = ApprovalPolicy(self.history)
        payload = {"text": "hello"}
        record = policy.request("run-1", "note.write", "write", content_hash("note.write", payload))
        policy.decide(record["approvalId"], True)
        tools = self.tool_registry(approval_resolver=registry_resolver(policy, "run-1"))
        self.assertEqual(tools.invoke("note.write", lambda: "written", input_payload=payload), "written")
        with self.assertRaises(ApprovalRequired) as raised:
            tools.invoke("note.write", lambda: "again", input_payload=payload)
        self.assertEqual(raised.exception.details["reason"], "approval_used")
        self.assertEqual(self.decisions[-1], {"tool": "note.write", "kind": "write", "allowed": False,
                                              "reason": "approval_used"})

    def test_changed_inputs_fail_closed(self):
        policy = ApprovalPolicy(self.history)
        record = policy.request("run-1", "note.write", "write", content_hash("note.write", {"text": "hello"}))
        policy.decide(record["approvalId"], True)
        tools = self.tool_registry(approval_resolver=registry_resolver(policy, "run-1"))
        with self.assertRaises(ApprovalRequired) as raised:
            tools.invoke("note.write", lambda: "again", input_payload={"text": "changed"})
        self.assertEqual(raised.exception.details["reason"], "approval_stale")
        self.assertEqual(tools.invoke("note.write", lambda: "written", input_payload={"text": "hello"}), "written")
        with self.assertRaises(ApprovalRequired) as raised:
            tools.invoke("note.write", lambda: "again", input_payload={"text": "hello"})
        self.assertEqual(raised.exception.details["reason"], "approval_used")
        self.assertEqual([event["kind"] for event in self.history.events("run-1")],
                         ["approval.requested", "approval.decided", "approval.refused",
                          "approval.consumed", "approval.refused"])

    def test_any_hook_failure_fails_closed(self):
        def explode(tool, kind, payload):
            raise RuntimeError("approval store unavailable")
        ran = []
        with self.assertRaises(ApprovalRequired) as raised:
            self.tool_registry(approval_resolver=explode).invoke("note.write", lambda: ran.append(1))
        self.assertEqual(ran, [])
        self.assertEqual(raised.exception.details["reason"], "approval_refused")

    def test_the_history_receives_decisions_and_calls_in_order(self):
        self.tool_registry(on_decision=lambda decision: self.history.record("run-1", "allowlist.decision", decision),
                           on_call=lambda call: self.history.record("run-1", "tool.call", call)).invoke(
                               "ledger.read", lambda: "ledger")
        self.assertEqual([event["kind"] for event in self.history.events("run-1")],
                         ["allowlist.decision", "tool.call"])


if __name__ == "__main__":
    unittest.main()
