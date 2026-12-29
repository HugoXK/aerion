"""Tests for single-use, content-bound approvals.

Author: HugoXK. Python standard library only.
"""
import sqlite3
import threading
import unittest

from agent_history import AgentHistory
from agent_policy import ApprovalPolicy, ApprovalRefused, content_hash, registry_resolver


def connect():
    db = sqlite3.connect(":memory:", check_same_thread=False, isolation_level=None)
    db.row_factory = sqlite3.Row
    return db


class ApprovalPolicyTests(unittest.TestCase):
    def setUp(self):
        self.db = connect()
        self.history = AgentHistory(self.db, threading.RLock(), "local")
        self.history.ensure_schema()
        self.policy = ApprovalPolicy(self.history)
        self.payload = {"text": "hello"}
        self.digest = content_hash("note.write", self.payload, {"mission": 1})

    def tearDown(self):
        self.db.close()

    def approve(self, digest=None):
        record = self.policy.request("run-1", "note.write", "write", digest or self.digest)
        return self.policy.decide(record["approvalId"], True, "looks right")

    def refused(self, code, action="note.write", digest=None):
        with self.assertRaises(ApprovalRefused) as raised:
            self.policy.consume("run-1", action, digest or self.digest)
        self.assertEqual(raised.exception.code, code)
        return raised.exception

    def test_content_hash_covers_the_action_the_proposal_and_the_inputs(self):
        same = content_hash("note.write", {"text": "hello"}, {"mission": 1})
        self.assertEqual(self.digest, same)
        self.assertEqual(len(self.digest), 64)
        for other in (content_hash("note.write", {"text": "hellp"}, {"mission": 1}),
                      content_hash("note.write", {"text": "hello"}, {"mission": 2}),
                      content_hash("note.write", {"text": "hello"}),
                      content_hash("note.publish", {"text": "hello"}, {"mission": 1})):
            self.assertNotEqual(self.digest, other)

    def test_request_records_a_pending_approval(self):
        record = self.policy.request("run-1", "note.write", "write", self.digest)
        self.assertEqual((record["decided"], record["approved"], record["usedAt"]), (False, False, None))
        self.assertEqual((record["action"], record["kind"], record["contentHash"]),
                         ("note.write", "write", self.digest))
        self.assertEqual([event["kind"] for event in self.history.events("run-1")],
                         ["approval.requested"])

    def test_a_missing_record_fails_closed(self):
        error = self.refused("approval_required")
        self.assertEqual(error.details, {"action": "note.write", "contentHash": self.digest})
        last = self.history.events("run-1")[-1]
        self.assertEqual((last["kind"], last["payload"]["reason"]), ("approval.refused", "approval_required"))

    def test_an_undecided_record_fails_closed(self):
        self.policy.request("run-1", "note.write", "write", self.digest)
        self.refused("approval_pending")

    def test_a_refused_decision_fails_closed(self):
        record = self.policy.request("run-1", "note.write", "write", self.digest)
        self.policy.decide(record["approvalId"], False, "not now")
        self.refused("approval_denied")

    def test_changed_proposal_or_inputs_expire_the_approval(self):
        self.approve()
        self.refused("approval_stale", digest=content_hash("note.write", {"text": "changed"}, {"mission": 1}))
        self.refused("approval_stale", digest=content_hash("note.write", self.payload, {"mission": 2}))
        spent = self.policy.consume("run-1", "note.write", self.digest)
        self.assertIsNotNone(spent["usedAt"])

    def test_an_approval_is_single_use(self):
        record = self.approve()
        first = self.policy.consume("run-1", "note.write", self.digest)
        self.assertEqual((first["approvalId"], first["usedAt"]), (record["approvalId"], first["usedAt"]))
        self.assertIsNotNone(first["usedAt"])
        self.refused("approval_used")
        self.assertEqual(self.policy.get(record["approvalId"])["usedAt"], first["usedAt"])

    def test_each_record_is_spent_once(self):
        first, second = self.approve(), self.approve()
        self.assertEqual(self.policy.consume("run-1", "note.write", self.digest)["approvalId"], second["approvalId"])
        self.assertEqual(self.policy.consume("run-1", "note.write", self.digest)["approvalId"], first["approvalId"])
        self.refused("approval_used")

    def test_a_decision_is_recorded_once(self):
        record = self.policy.request("run-1", "note.write", "write", self.digest)
        decided = self.policy.decide(record["approvalId"], True, "ok")
        self.assertEqual((decided["decided"], decided["approved"], decided["note"]), (True, True, "ok"))
        self.assertEqual(self.policy.decide(record["approvalId"], True, "again")["approvalId"], record["approvalId"])
        with self.assertRaises(ApprovalRefused) as raised:
            self.policy.decide(record["approvalId"], False)
        self.assertEqual(raised.exception.code, "approval_decided")
        self.assertEqual([event["kind"] for event in self.history.events("run-1")].count("approval.decided"), 1)

    def test_the_history_follows_the_record(self):
        self.approve()
        self.policy.consume("run-1", "note.write", self.digest)
        events = self.history.events("run-1")
        self.assertEqual([event["kind"] for event in events],
                         ["approval.requested", "approval.decided", "approval.consumed"])
        self.assertEqual(events[-1]["payload"]["contentHash"], self.digest)

    def test_records_are_tenant_scoped(self):
        record = self.approve()
        stranger = ApprovalPolicy(AgentHistory(self.db, threading.RLock(), "tenant-b"))
        self.assertIsNone(stranger.get(record["approvalId"]))
        self.assertEqual(stranger.approvals("run-1"), [])
        with self.assertRaises(ApprovalRefused) as raised:
            stranger.decide(record["approvalId"], True)
        self.assertEqual(raised.exception.code, "not_found")
        with self.assertRaises(ApprovalRefused) as raised:
            stranger.consume("run-1", "note.write", self.digest)
        self.assertEqual(raised.exception.code, "approval_required")
        self.assertIsNotNone(self.policy.consume("run-1", "note.write", self.digest)["usedAt"])

    def test_approvals_of_a_run_are_listed_newest_first(self):
        first = self.policy.request("run-1", "note.write", "write", self.digest)
        second = self.policy.request("run-1", "note.publish", "external", "digest-two")
        self.assertEqual([item["approvalId"] for item in self.policy.approvals("run-1")],
                         [second["approvalId"], first["approvalId"]])

    def test_deleting_the_run_removes_its_approvals(self):
        self.approve()
        self.assertEqual(self.history.delete("run-1"), {"events": 2, "approvals": 1})
        self.assertEqual(self.policy.approvals("run-1"), [])

    def test_registry_resolver_binds_the_exact_call(self):
        resolver = registry_resolver(self.policy, "run-1")
        record = self.policy.request("run-1", "note.write", "write", content_hash("note.write", self.payload))
        self.assertFalse(record["decided"])
        self.policy.decide(record["approvalId"], True)
        resolver("note.write", "write", self.payload)
        with self.assertRaises(ApprovalRefused) as raised:
            resolver("note.write", "write", self.payload)
        self.assertEqual(raised.exception.code, "approval_used")


if __name__ == "__main__":
    unittest.main()
