import json
import sqlite3
import tempfile
import unittest
from pathlib import Path

from service import Workspace, DomainError, observation_evidence
from mission import MissionError
from research_runtime import (
    ApprovalRequired,
    Deadline,
    ResearchTimeout,
    ToolBudgetExhausted,
    ToolNotAllowed,
    ToolRegistry,
)


class FakeClock:
    """Deterministic monotonic clock: two ticks, then jump past the budget."""

    def __init__(self, jump=10):
        self.value = 0.0
        self.calls = 0
        self.jump = jump

    def __call__(self):
        self.calls += 1
        if self.calls <= 2:
            return self.value
        return self.value + self.jump


class SchedulerTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.path = Path(self.temp.name) / "test.db"
        self.ws = Workspace(self.path)

    def tearDown(self):
        self.ws.close()
        self.temp.cleanup()

    def create(self, **extra):
        body = {"title": "Scheduled 787 watch", "origins": ["JFK"], "maxKm": 20000,
                "targetVariant": "B78X", "targetAirline": "BA"}
        body.update(extra)
        return self.ws.enqueue(body, now_epoch=1000)

    def test_interval_schedule_runs_then_waits_for_the_next_window(self):
        job = self.create(schedule={"intervalSeconds": 3600, "timezone": "UTC", "enabled": True})
        self.assertEqual(job["status"], "queued")
        self.assertTrue(job["schedule"]["enabled"])
        self.assertIsNotNone(job["schedule"]["nextRunAt"])
        self.ws.tick(now_epoch=1000)
        job = self.ws.get(job["id"])
        self.assertEqual(job["status"], "ready")
        self.assertTrue(job["schedule"]["enabled"])
        self.assertEqual(job["runCount"], 1)
        self.assertFalse(self.ws.tick(now_epoch=1100))
        self.ws.tick(now_epoch=4601)
        job = self.ws.get(job["id"])
        self.assertEqual(job["status"], "ready")
        self.assertEqual(job["runCount"], 2)
        kinds = [event["kind"] for event in job["events"]]
        self.assertEqual(kinds.count("run.started"), 2)
        self.assertGreaterEqual(kinds.count("tool"), 6)
        self.assertIn("run.completed", kinds)
        self.assertEqual(len(self.ws.events(job["id"], 3)), 3)
        with self.assertRaises(DomainError):
            self.ws.events("missing", 3)

    def test_selecting_a_candidate_pauses_the_recurring_brief(self):
        job = self.create(schedule={"intervalSeconds": 3600, "timezone": "UTC", "enabled": True})
        self.ws.tick(now_epoch=1000)
        job = self.ws.get(job["id"])
        code = job["result"]["candidates"][0]["code"]
        job = self.ws.action(job["id"], {"action": "select", "airport": code})
        self.assertEqual(job["status"], "selected")
        self.assertFalse(job["schedule"]["enabled"])
        self.assertIn("schedule.paused", [event["kind"] for event in job["events"]])
        with self.assertRaises(DomainError):
            self.ws.action(job["id"], {"action": "schedule", "enabled": True})

    def test_schedule_can_be_enabled_after_a_terminal_state(self):
        job = self.create()
        self.ws.tick(now_epoch=1000)
        job = self.ws.action(job["id"], {"action": "schedule", "enabled": True, "intervalSeconds": 86400})
        self.assertTrue(job["schedule"]["enabled"])
        self.assertEqual(job["schedule"]["intervalSeconds"], 86400)
        self.assertGreater(job["schedule"]["nextRunAt"], job["lastRunAt"])
        job = self.ws.action(job["id"], {"action": "schedule", "enabled": False})
        self.assertFalse(job["schedule"]["enabled"])
        self.assertIsNone(job["schedule"]["nextRunAt"])

    def test_timeout_is_visible_and_retry_is_bounded(self):
        job = self.create(schedule=None, maxAttempts=1,
                          researchPolicy={"maxWallSeconds": 1})
        self.ws.tick(now_epoch=1000, clock=FakeClock())
        job = self.ws.get(job["id"])
        self.assertEqual(job["status"], "failed")
        self.assertEqual(job["failureKind"], "timeout")
        self.assertIn("Wall-clock budget", job["error"])
        self.assertEqual(job["attempts"], 1)
        self.assertTrue(any(event["kind"] == "tool" and event["payload"].get("ok") is False
                            for event in job["events"])
                        or any(event["kind"] == "run.failed" for event in job["events"]))
        self.assertFalse(self.ws.tick(now_epoch=1001))

    def test_timeout_retry_uses_backoff_then_succeeds(self):
        job = self.create(schedule=None, maxAttempts=2,
                          researchPolicy={"maxWallSeconds": 1})
        self.ws.tick(now_epoch=1000, clock=FakeClock())
        job = self.ws.get(job["id"])
        self.assertEqual(job["status"], "queued")
        self.assertEqual(job["failureKind"], "timeout")
        self.assertEqual(job["attempts"], 1)
        self.assertFalse(self.ws.tick(now_epoch=1004))
        self.ws.tick(now_epoch=1005)
        job = self.ws.get(job["id"])
        self.assertEqual(job["status"], "ready")
        self.assertEqual(job["runCount"], 2)
        kinds = [event["kind"] for event in job["events"]]
        self.assertIn("run.retry", kinds)

    def test_repeated_timeout_exhausts_bounded_retry(self):
        job = self.create(schedule=None, maxAttempts=2,
                          researchPolicy={"maxWallSeconds": 1})
        self.ws.tick(now_epoch=1000, clock=FakeClock())
        job = self.ws.get(job["id"])
        self.assertEqual(job["status"], "queued")
        self.assertEqual(job["failureKind"], "timeout")
        self.assertEqual(job["attempts"], 1)
        self.ws.tick(now_epoch=1005, clock=FakeClock())
        job = self.ws.get(job["id"])
        self.assertEqual(job["status"], "failed")
        self.assertEqual(job["failureKind"], "timeout")
        self.assertEqual(job["attempts"], 2)
        self.assertEqual(job["maxAttempts"], 2)
        self.assertIn("Wall-clock budget", job["error"])
        self.assertEqual(job["runCount"], 2)
        self.assertIsNone(job["schedule"]["nextRunAt"])
        kinds = [event["kind"] for event in job["events"]]
        self.assertIn("run.retry", kinds)
        self.assertIn("run.failed", kinds)
        self.assertFalse(self.ws.tick(now_epoch=2000))

    def test_expired_lease_requeues_and_does_not_duplicate_a_completed_write(self):
        job = self.create()
        self.ws.db.execute("UPDATE research SET status='running',lease=0,run_id='old-run',fence=4 WHERE id=?",
                           (job["id"],))
        self.ws.db.execute("INSERT INTO research_runs(id,research_id,fence,trigger,status,started,attempt) "
                           "VALUES('old-run',?,4,'manual','running','2026-01-01T00:00:00Z',1)", (job["id"],))
        self.ws.tick(now_epoch=1000)
        job = self.ws.get(job["id"])
        self.assertEqual(job["status"], "ready")
        self.assertEqual(job["runCount"], 2)
        self.assertTrue(any(event["kind"] == "run.expired" for event in job["events"]))
        old = next(run for run in job["runs"] if run["id"] == "old-run")
        self.assertEqual(old["status"], "retry_wait")
        # The old owner can never publish after the fence moved.
        self.assertFalse(self.ws._finish_run(job["id"], "old-run", 4, "ready", result={"candidates": []}))
        self.assertEqual(self.ws.get(job["id"])["status"], "ready")
        self.assertNotEqual(self.ws.get(job["id"])["result"], {"candidates": []})

    def test_cancel_invalidates_a_running_fence(self):
        job = self.create()
        self.ws.db.execute("UPDATE research SET status='running',lease=9999999999,run_id='live',fence=2 WHERE id=?",
                           (job["id"],))
        self.ws.db.execute("INSERT INTO research_runs(id,research_id,fence,trigger,status,started,attempt) "
                           "VALUES('live',?,2,'manual','running','2026-01-01T00:00:00Z',1)", (job["id"],))
        job = self.ws.action(job["id"], {"action": "cancel"})
        self.assertEqual(job["status"], "cancelled")
        self.assertGreater(job["fence"], 2)
        self.assertFalse(self.ws._finish_run(job["id"], "live", 2, "ready", result={"candidates": []}))
        self.assertIsNone(self.ws.get(job["id"])["result"])

    def test_checkpoint_resumes_without_repeating_the_candidate_stage(self):
        job = self.create()
        checkpoint = {
            "stage": "evidence",
            "candidates": [{"code": "LHR", "origin": "JFK", "km": 5555}],
            "adaptive": {"enabled": True, "widened": False, "attempts": [], "stop": "no_target"},
            "window": 6,
            "toolCalls": [],
        }
        self.ws.db.execute("UPDATE research SET status='running',lease=0,run_id='crashed',fence=1,checkpoint=?,attempts=1 WHERE id=?",
                           (json.dumps(checkpoint), job["id"]))
        self.ws.db.execute("INSERT INTO research_runs(id,research_id,fence,trigger,status,started,attempt,checkpoint) "
                           "VALUES('crashed',?,1,'manual','running','2026-01-01T00:00:00Z',1,?)",
                           (job["id"], json.dumps(checkpoint)))
        self.ws.tick(now_epoch=1000)
        job = self.ws.get(job["id"])
        self.assertEqual(job["status"], "ready")
        started = [event for event in job["events"] if event["kind"] == "run.started"]
        self.assertTrue(any(event["payload"].get("resumed") is True for event in started))
        tools = [event["payload"].get("tool") for event in job["events"] if event["kind"] == "tool"]
        self.assertNotIn("airport.filter", tools)
        self.assertIn("observation.match", tools)

    def test_terminal_evidence_checkpoint_resumes_without_rerunning_the_match(self):
        job = self.create()
        evidence = observation_evidence(variant="B78X", airline="BA", origins=["JFK"],
                                        candidates=[], months_limit=6)
        checkpoint = {
            "stage": "evidence",
            "candidates": [],
            "adaptive": {"enabled": True, "widened": False,
                         "attempts": [{"months": 6,
                                       "targetDestinations": len(evidence.get("targetDestinations") or {}),
                                       "matchedRoutes": evidence.get("matchedRoutes", 0)}],
                         "stop": "target_evidence"},
            "windows": [6],
            "windowIndex": 0,
            "window": 6,
            "evidence": evidence,
            "terminal": True,
            "toolCalls": [],
        }
        self.ws.db.execute("UPDATE research SET status='running',lease=0,run_id='crashed',fence=1,checkpoint=?,attempts=1 WHERE id=?",
                           (json.dumps(checkpoint), job["id"]))
        self.ws.db.execute("INSERT INTO research_runs(id,research_id,fence,trigger,status,started,attempt,checkpoint) "
                           "VALUES('crashed',?,1,'manual','running','2026-01-01T00:00:00Z',1,?)",
                           (job["id"], json.dumps(checkpoint)))
        self.ws.tick(now_epoch=1000)
        job = self.ws.get(job["id"])
        self.assertEqual(job["status"], "ready")
        tools = [event["payload"].get("tool") for event in job["events"] if event["kind"] == "tool"]
        self.assertNotIn("observation.match", tools)
        self.assertIn("observation.adapt", tools)

    def test_checkpoint_resumes_after_reopening_the_store(self):
        job = self.create()
        checkpoint = {
            "stage": "evidence",
            "candidates": [{"code": "LHR", "origin": "JFK", "km": 5555}],
            "adaptive": {"enabled": True, "widened": False, "attempts": [], "stop": "no_target"},
            "window": 6,
            "toolCalls": [],
        }
        self.ws.db.execute("UPDATE research SET status='running',lease=0,run_id='crashed',fence=1,checkpoint=?,attempts=1 WHERE id=?",
                           (json.dumps(checkpoint), job["id"]))
        self.ws.db.execute("INSERT INTO research_runs(id,research_id,fence,trigger,status,started,attempt,checkpoint) "
                           "VALUES('crashed',?,1,'manual','running','2026-01-01T00:00:00Z',1,?)",
                           (job["id"], json.dumps(checkpoint)))
        self.ws.close()
        self.ws = Workspace(self.path)
        self.ws.tick(now_epoch=1000)
        job = self.ws.get(job["id"])
        self.assertEqual(job["status"], "ready")
        started = [event for event in job["events"] if event["kind"] == "run.started"]
        self.assertTrue(any(event["payload"].get("resumed") is True for event in started))
        tools = [event["payload"].get("tool") for event in job["events"] if event["kind"] == "tool"]
        self.assertNotIn("airport.filter", tools)
        self.assertIn("observation.match", tools)

    def test_backup_restore_disables_schedule_after_reopen(self):
        job = self.create(schedule={"intervalSeconds": 3600, "timezone": "UTC", "enabled": True})
        self.ws.tick(now_epoch=1000)
        archive = self.ws.backup()
        current = self.ws.state()
        self.ws.close()
        self.ws = Workspace(self.path)
        self.ws.restore_backup(archive, current["revision"])
        restored = self.ws.get(job["id"])
        self.assertFalse(restored["schedule"]["enabled"])
        self.assertIsNone(restored["schedule"]["nextRunAt"])

    def test_old_database_gains_runtime_columns_without_losing_rows(self):
        self.ws.close()
        old = Path(self.temp.name) / "old.db"
        db = sqlite3.connect(old)
        db.execute("CREATE TABLE research(id TEXT PRIMARY KEY,title TEXT NOT NULL,status TEXT NOT NULL,"
                   "request TEXT NOT NULL,result TEXT,created TEXT NOT NULL,updated TEXT NOT NULL,"
                   "attempts INTEGER NOT NULL DEFAULT 0,error TEXT,lease REAL,selected TEXT,"
                   "review TEXT NOT NULL DEFAULT '',evidence TEXT NOT NULL DEFAULT '[]')")
        db.execute("INSERT INTO research VALUES('old','Old brief','ready',?,'{}','2026-01-01','2026-01-01',1,NULL,NULL,NULL,'','[]')",
                   (json.dumps({"origins": ["JFK"], "maxKm": 1000, "targets": {}}),))
        db.commit()
        db.close()
        upgraded = Workspace(old)
        columns = {row["name"] for row in upgraded.db.execute("PRAGMA table_info(research)")}
        self.assertTrue({"schedule_interval", "fence", "checkpoint", "run_id", "max_attempts"} <= columns)
        old_row = upgraded.get("old")
        self.assertEqual(old_row["title"], "Old brief")
        self.assertEqual(old_row["status"], "ready")
        upgraded.close()


class ToolRegistryTests(unittest.TestCase):
    def mission(self, max_calls=4):
        return {"missionId": "m1", "revision": 1, "researchPolicy": {"maxToolCalls": max_calls}}

    def test_unknown_tool_is_refused(self):
        registry = ToolRegistry(self.mission(), Deadline(5))
        with self.assertRaises(ToolNotAllowed):
            registry.invoke("shell.exec", lambda: "nope")

    def test_write_and_external_tools_require_an_approval_record(self):
        specs = {"write.demo": {"kind": "write"}, "external.demo": {"kind": "external"}}
        registry = ToolRegistry(self.mission(), Deadline(5), specs=specs)
        with self.assertRaises(ApprovalRequired):
            registry.invoke("write.demo", lambda: "written")
        with self.assertRaises(ApprovalRequired):
            registry.invoke("external.demo", lambda: "sent")
        approved = ToolRegistry(self.mission(), Deadline(5), specs=specs,
                                approvals=[{"action": "write.demo", "approved": True}])
        self.assertEqual(approved.invoke("write.demo", lambda: "written"), "written")
        with self.assertRaises(ApprovalRequired):
            approved.invoke("external.demo", lambda: "sent")

    def test_tool_budget_and_deadline_are_hard(self):
        registry = ToolRegistry(self.mission(max_calls=2), Deadline(5))
        registry.invoke("ledger.read", lambda: 1)
        registry.invoke("ledger.read", lambda: 2)
        with self.assertRaises(ToolBudgetExhausted):
            registry.invoke("ledger.read", lambda: 3)
        timed = ToolRegistry(self.mission(), Deadline(1, clock=FakeClock(jump=2)))
        with self.assertRaises(ResearchTimeout):
            timed.invoke("ledger.read", lambda: 1)

    def test_tool_records_carry_idempotency_keys(self):
        registry = ToolRegistry(self.mission(), Deadline(5))
        registry.invoke("ledger.read", lambda: 1)
        self.assertEqual(len(registry.calls), 1)
        self.assertEqual(len(registry.calls[0]["idempotencyKey"]), 64)
        self.assertEqual(registry.calls[0]["tool"], "ledger.read")


if __name__ == "__main__":
    unittest.main()
