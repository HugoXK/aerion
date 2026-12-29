"""Tests for the persistent, owner-only agent event history.

Author: HugoXK. Python standard library only.
"""
import json
import sqlite3
import tempfile
import threading
import unittest
from pathlib import Path
from unittest import mock

import agent_history
from agent_history import AGENT_HISTORY_SCHEMA, EVENT_KINDS, AgentHistory, HistoryError


def connect(path=":memory:"):
    db = sqlite3.connect(path, check_same_thread=False, isolation_level=None)
    db.row_factory = sqlite3.Row
    return db


class AgentHistoryTests(unittest.TestCase):
    def setUp(self):
        self.db = connect()
        self.lock = threading.RLock()
        self.stamps = iter(["2026-12-29T10:00:00Z", "2026-12-29T10:00:01Z"])
        self.history = AgentHistory(self.db, self.lock, "local",
                                    clock=lambda: next(self.stamps, "2026-12-29T10:00:02Z"))
        self.history.ensure_schema()

    def tearDown(self):
        self.db.close()

    def test_schema_is_additive_and_repeatable(self):
        self.history.ensure_schema()
        tables = {row[0] for row in self.db.execute(
            "SELECT name FROM sqlite_master WHERE type='table'")}
        self.assertTrue({"agent_events", "agent_approvals"} <= tables)
        for statement in AGENT_HISTORY_SCHEMA:
            self.assertIn("IF NOT EXISTS", statement)

    def test_record_returns_the_stored_event_with_a_bounded_payload(self):
        event = self.history.record("run-1", "tool.call", {
            "tool": "ledger.read", "kind": "read", "ok": True, "durationMs": 12, "outcome": "x" * 900})
        self.assertEqual(event["id"], 1)
        self.assertEqual(event["created"], "2026-12-29T10:00:00Z")
        self.assertEqual(event["payload"], {"tool": "ledger.read", "kind": "read", "ok": True,
                                            "durationMs": 12, "outcome": "x" * 500})

    def test_keys_outside_the_event_kind_are_dropped_before_writing(self):
        self.history.record("run-1", "tool.call", {
            "tool": "ledger.read", "outcome": "3 flights, 2 airports", "ledger": [{"flight": "XX123"}],
            "request": {"ledger": [{"flight": "XX123"}]}, "flights": ["XX123"], "rows": [1, 2, 3]})
        stored = [row[0] for row in self.db.execute("SELECT payload FROM agent_events")]
        self.assertEqual(len(stored), 1)
        self.assertNotIn("XX123", stored[0])
        self.assertEqual(sorted(json.loads(stored[0])), ["outcome", "tool"])

    def test_lists_and_nesting_are_bounded(self):
        event = self.history.record("run-1", "model.output", {
            "steps": [{"tool": "t%d" % index, "input": {"a": ["x" * 50] * 40}} for index in range(30)]})
        steps = event["payload"]["steps"]
        self.assertEqual(steps["truncated"], True)
        self.assertEqual(len(steps["items"]), agent_history.MAX_ITEMS)
        self.assertEqual(steps["items"][0]["input"]["a"], {"items": [], "truncated": True})

    def test_unknown_kind_and_non_mapping_payload_are_refused(self):
        with self.assertRaises(HistoryError) as raised:
            self.history.record("run-1", "ledger.dump", {"ledger": []})
        self.assertEqual(raised.exception.code, "unknown_kind")
        with self.assertRaises(HistoryError) as raised:
            self.history.record("run-1", "failure", ["timeout"])
        self.assertEqual(raised.exception.code, "invalid_payload")
        self.assertEqual(self.history.count("run-1"), 0)

    def test_a_payload_that_stays_too_large_is_refused_not_stored_whole(self):
        with mock.patch.object(agent_history, "MAX_PAYLOAD_BYTES", 60):
            with self.assertRaises(HistoryError) as raised:
                self.history.record("run-1", "tool.call", {"tool": "ledger.read", "outcome": "x" * 500})
        self.assertEqual(raised.exception.code, "payload_too_large")
        self.assertEqual(self.history.count("run-1"), 0)

    def test_events_are_tenant_scoped_and_paged(self):
        for index in range(5):
            self.history.record("run-1", "failure", {"code": "c%d" % index})
        page = self.history.events("run-1", limit=2, offset=2)
        self.assertEqual([event["payload"]["code"] for event in page], ["c2", "c3"])
        self.assertEqual(self.history.count("run-1"), 5)
        stranger = AgentHistory(self.db, self.lock, "tenant-b")
        self.assertEqual(stranger.events("run-1"), [])
        self.assertEqual(stranger.count("run-1"), 0)
        self.assertEqual(stranger.delete("run-1"), {"events": 0, "approvals": 0})
        self.assertEqual(self.history.count("run-1"), 5)

    def test_history_is_kept_until_the_owner_deletes_it(self):
        for _ in range(250):
            self.history.record("run-1", "failure", {"code": "timeout", "retryable": True})
        self.assertEqual(self.history.count("run-1"), 250)
        self.assertEqual(self.history.delete("run-1"), {"events": 250, "approvals": 0})
        self.assertEqual(self.history.count("run-1"), 0)

    def test_delete_all_removes_only_this_tenant(self):
        self.history.record("run-1", "failure", {"code": "a"})
        AgentHistory(self.db, self.lock, "tenant-b").record("run-2", "failure", {"code": "b"})
        self.assertEqual(self.history.delete_all(), {"events": 1, "approvals": 0})
        self.assertEqual(self.history.count("run-1"), 0)
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM agent_events").fetchone()[0], 1)

    def test_history_survives_a_restart(self):
        with tempfile.TemporaryDirectory() as folder:
            path = str(Path(folder) / "node.db")
            db = connect(path)
            AgentHistory(db, threading.RLock()).ensure_schema()
            AgentHistory(db, threading.RLock()).record("run-1", "tool.call", {"tool": "ledger.read", "ok": True})
            db.close()
            db = connect(path)
            reopened = AgentHistory(db, threading.RLock())
            reopened.ensure_schema()
            events = reopened.events("run-1")
            db.close()
        self.assertEqual([event["payload"]["tool"] for event in events], ["ledger.read"])

    def test_no_event_kind_can_carry_the_raw_ledger(self):
        banned = ("ledger", "flights", "rows", "records", "segments", "archive", "changeSets")
        for keys in EVENT_KINDS.values():
            for key in keys:
                self.assertNotIn(key, banned)


if __name__ == "__main__":
    unittest.main()
