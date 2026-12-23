"""Tests for the durable workflow kernel and the verification workflow adapter.

No network, no provider: the fixture registry exists only in this file.  The
tests cover the acceptance criteria of #71 plus the security boundaries:
restart without duplicate writes, cancellation within one step, stale fencing,
partial results on budget exhaustion, fail-closed approvals, tenant scoping,
atomic per-task and per-traveller budgets, bounded fan-out and replay.
"""
import datetime as dt
import hashlib
import json
import sqlite3
import tempfile
import threading
import time
import unittest
from pathlib import Path

from service import Workspace
from verification_workflow import VerificationWorkflow
from workflow_runtime import (
    StaleFence,
    WorkflowError,
    principal_tenant,
)

NOW = dt.datetime(2026, 12, 18, tzinfo=dt.timezone.utc)
STAMP = "2026-12-18T00:00:00+00:00"
AIRPORTS = {"PVG", "SFO"}


def make_legs(count):
    return [{"id": "f%d" % (index + 1), "date": "2026-03-14", "from": "PVG", "to": "SFO",
             "marketingCarrier": "MU", "flightNumber": "MU%d" % (5101 + index),
             "status": "flown", "revision": 2} for index in range(count)]


class FakeRegistry:
    """Answers the five verification tools from fixture data, never the network."""

    def __init__(self, on_call=None, delay=0.0, refuse=None):
        self.calls = []
        self.on_call = on_call
        self.delay = delay
        self.refuse = refuse
        self.lock = threading.Lock()
        self.active = 0
        self.max_active = 0

    def _data(self, tool, payload):
        flight = payload.get("flightNumber", "")
        date = payload.get("date", "2026-03-14")
        origin = payload.get("origin", "PVG")
        if tool == "get_flight_occurrence":
            return {"occurrence": {"flightNumber": flight, "date": date, "origin": origin,
                                   "destination": "SFO", "marketingCarrier": "MU",
                                   "operatingCarrier": "CA", "status": "arrived",
                                   "scheduledDeparture": "%sT13:00:00+00:00" % date}}
        if tool == "resolve_codeshare":
            return {"operatingCarrier": "CA", "operatingFlightNumber": "CA981", "basis": "fixture"}
        if tool == "get_actual_aircraft":
            return {"aircraftType": "B789", "registration": "B-1234", "basis": "fixture"}
        if tool == "get_aircraft_registration":
            return {"registration": "B-1234", "aircraftType": "B789",
                    "observedAt": "%sT13:05:00+00:00" % date}
        if tool == "search_flight_candidates":
            return {"candidates": []}
        return None

    def _result(self, tool, payload, workspace, traveller):
        data = self._data(tool, payload)
        canonical = json.dumps(data, ensure_ascii=False, sort_keys=True)
        digest = hashlib.sha256(canonical.encode("utf-8")).hexdigest()
        url = ("https://api.fixture.example/v1/%s?flight=%s&date=%s&ws=%s&traveller=%s"
               % (tool, payload.get("flightNumber", ""), payload.get("date", ""), workspace, traveller))
        artifact_id = "art_" + hashlib.sha256((url + digest).encode("utf-8")).hexdigest()[:24]
        return {
            "status": "ok", "tool": tool, "provider": "workflow-fixture", "contractVersion": 1,
            "data": data, "sentFields": sorted(payload), "cached": False,
            "artifact": {"id": artifact_id, "kind": "link", "origin": url, "receivedAt": STAMP,
                         "contentSha256": digest, "bytes": len(canonical.encode("utf-8")),
                         "retention": "device"},
            "evidence": {"claim": "%s answered by workflow-fixture" % tool, "url": url,
                         "at": STAMP, "status": "pending", "source": "workflow-fixture"},
            "trace": {"requestHash": hashlib.sha256(
                json.dumps(payload, ensure_ascii=False, sort_keys=True).encode("utf-8")).hexdigest(),
                "contentSha256": digest, "retrievedAt": STAMP, "cached": False,
                "cost": {"unit": "call", "units": 1}},
        }

    def call(self, tool, payload, workspace, traveller, task=None, budget=None, run_id=None):
        with self.lock:
            self.active += 1
            self.max_active = max(self.max_active, self.active)
        try:
            if self.delay:
                time.sleep(self.delay)
            with self.lock:
                self.calls.append({"tool": tool, "payload": dict(payload or {}), "task": task,
                                   "run_id": run_id})
            if self.on_call:
                self.on_call(tool, payload, workspace, traveller, task)
            if self.refuse:
                return {"status": "abstain", "tool": tool, "provider": "workflow-fixture",
                        "error": {"code": self.refuse, "message": "billing refused", "retryable": False}}
            if self._data(tool, payload) is None:
                return {"status": "abstain", "tool": tool, "provider": "workflow-fixture",
                        "error": {"code": "unsupported", "message": "fixture has no answer", "retryable": False}}
            return self._result(tool, payload, workspace, traveller)
        finally:
            with self.lock:
                self.active -= 1

    def describe(self, workspace=None, traveller=None):
        return {"configured": True, "providers": [{"id": "workflow-fixture", "enabled": True}],
                "tools": [{"id": tool, "state": "ready"} for tool in (
                    "search_flight_candidates", "get_flight_occurrence", "resolve_codeshare",
                    "get_actual_aircraft", "get_aircraft_registration")]}

    def to_assertion(self, result, subject, field, value, verdict="source_verified", assertion_id=None,
                     evidence_id=None):
        evidence = result.get("evidence") or {}
        artifact = result.get("artifact") or {}
        trace = result.get("trace") or {}
        ident = evidence_id or artifact.get("id")
        digest = trace.get("contentSha256")
        key = json.dumps([result.get("tool"), subject, field, value], sort_keys=True)
        assertion = {"id": assertion_id or "asr_%s" % hashlib.sha256(key.encode()).hexdigest()[:24],
                     "subject": str(subject), "field": str(field), "value": str(value),
                     "verdict": verdict, "evidenceIds": [ident],
                     "retrievedAt": trace.get("retrievedAt"), "contentSha256": digest}
        return {"artifact": artifact, "evidence": evidence, "assertion": assertion}

    def budget_used(self, workspace, traveller, task=None):
        return {"traveller": {"calls": 0, "units": 0}, "task": {"calls": 0, "units": 0}}


class WorkflowCase(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.path = Path(self.temp.name) / "test.db"
        self.ws = Workspace(self.path)
        current = self.ws.state()
        self.revision = current["revision"]

    def tearDown(self):
        self.ws.close()
        self.temp.cleanup()

    def seed(self, legs):
        state = self.ws.state()["state"]
        state["flights"] = [dict(leg) for leg in legs]
        saved = self.ws.save(state, self.ws.state()["revision"])
        return saved

    def adapter(self, registry, principal=None, store=True):
        kernel = self.ws.workflow(principal)
        return VerificationWorkflow(kernel, registry, store=self.ws if store else None,
                                    airports=AIRPORTS), kernel

    def approve(self, kernel, approval_id, approved=True):
        return kernel.decide_approval(approval_id, approved, note="traveller decision")


class RestartAndFencingTests(WorkflowCase):
    def test_100_leg_verification_survives_restart_without_duplicate_writes(self):
        legs = make_legs(100)
        self.seed(legs)
        registry = FakeRegistry()
        adapter, kernel = self.adapter(registry)
        budget = {"task": {"maxCalls": 8}, "traveller": {"maxCalls": 1000}}
        run = adapter.start(legs, "mem_a", budget=budget, max_concurrency=2, idempotency_key="verify:100",
                            now_epoch=1000)
        first = adapter.advance(run["id"], now=NOW, now_epoch=1000, max_tasks=40)
        self.assertEqual(first["state"], "running")
        self.assertEqual(first["processed"], 40)
        first_fence = first["run"]["fence"]
        succeeded = [task for task in kernel.tasks(run["id"]) if task["status"] == "succeeded"]
        self.assertEqual(len(succeeded), 40)

        # The worker dies; its lease expires and a new worker takes over with a new fence.
        second = adapter.advance(run["id"], now=NOW, now_epoch=2000)
        self.assertEqual(second["state"], "awaiting_approval")
        tasks = kernel.tasks(run["id"])
        self.assertEqual(len(tasks), 100)
        self.assertEqual(sum(1 for task in tasks if task["status"] == "succeeded"), 100)
        reports = [task["result"] for task in tasks]
        self.assertEqual(len({report["subject"]["id"] for report in reports}), 100)
        self.assertTrue(all(report["outcome"] == "complete" for report in reports))

        # The stale worker cannot mutate anything after the fence moved.
        with self.assertRaises(StaleFence):
            kernel.complete_task(run["id"], first_fence, "f1", {"tampered": True})
        with self.assertRaises(StaleFence):
            kernel.checkpoint(run["id"], first_fence, {"stage": "verify"})
        with self.assertRaises(StaleFence):
            kernel.finish(run["id"], first_fence, "succeeded", result={"tampered": True})
        stored = next(task for task in kernel.tasks(run["id"]) if task["taskKey"] == "f1")
        self.assertEqual(stored["result"]["subject"]["id"], "f1")

        # Nothing is committed before the traveller approves.
        self.assertEqual(len(self.ws.state()["state"]["changeSets"]), 0)
        archive_revision = self.ws.state()["revision"]
        approval = second["approval"]
        self.assertTrue(kernel.decide_approval(approval["id"], True, note="file the verified fields")["approval"]["approved"])
        final = adapter.advance(run["id"], now=NOW, now_epoch=2100)
        self.assertEqual(final["state"], "succeeded")
        self.assertEqual(final["run"]["status"], "succeeded")
        committed = self.ws.state()
        self.assertEqual(committed["revision"], archive_revision + 1)
        self.assertEqual(len(committed["state"]["changeSets"]), 100)
        self.assertTrue(all(row["status"] == "applied" for row in committed["state"]["changeSets"]))
        flights = {flight["id"]: flight for flight in committed["state"]["flights"]}
        self.assertEqual(len(flights), 100)
        for flight in flights.values():
            self.assertEqual(flight.get("operatingCarrier"), "CA")
            self.assertEqual(flight.get("aircraftActual"), "B789")
            self.assertEqual(flight.get("registration"), "B-1234")
            self.assertEqual(flight.get("revision"), 3)

        # Replaying the basis is read-only; filing the same reports again does not write again.
        calls_before = len(registry.calls)
        basis = adapter.replay(run["id"])
        self.assertEqual(len(basis["reports"]), 100)
        self.assertEqual(len(basis["legs"]), 100)
        self.assertEqual(len(registry.calls), calls_before)
        kinds = [event["kind"] for event in basis["events"]]
        self.assertEqual(kinds.count("run.started"), 3)
        self.assertIn("run.expired", kinds)
        self.assertIn("approval.requested", kinds)
        self.assertIn("approval.approved", kinds)
        self.assertIn("run.succeeded", kinds)
        again = adapter.commit_reports([task["result"] for task in tasks], now=NOW)
        self.assertFalse(again["changed"])
        self.assertEqual(again["applied"], [])
        self.assertEqual(self.ws.state()["revision"], committed["revision"])

    def test_stale_worker_cannot_overwrite_a_newer_result(self):
        legs = make_legs(3)
        self.seed(legs)
        adapter, kernel = self.adapter(FakeRegistry())
        budget = {"task": {"maxCalls": 8}, "traveller": {"maxCalls": 100}}
        run = adapter.start(legs, "mem_a", budget=budget, max_concurrency=1, now_epoch=1000)
        first = adapter.advance(run["id"], now=NOW, now_epoch=1000, max_tasks=1)
        old_fence = first["run"]["fence"]
        old_result = next(task["result"] for task in kernel.tasks(run["id"]) if task["taskKey"] == "f1")
        second = adapter.advance(run["id"], now=NOW, now_epoch=2000)
        new_fence = second["run"]["fence"]
        self.assertGreater(new_fence, old_fence)
        with self.assertRaises(StaleFence):
            kernel.complete_task(run["id"], old_fence, "f1", {"overwritten": True})
        with self.assertRaises(StaleFence):
            kernel.event(run["id"], old_fence, "run.succeeded", {})
        task = next(task for task in kernel.tasks(run["id"]) if task["taskKey"] == "f1")
        self.assertEqual(task["result"], old_result)
        self.assertEqual(kernel.get(run["id"])["status"], "paused")


class CancellationAndBudgetTests(WorkflowCase):
    def test_cancel_stops_spending_within_one_step(self):
        legs = make_legs(10)
        self.seed(legs)
        holder = {}

        def cancel_after_one(tool, payload, workspace, traveller, task):
            run_id = holder.get("run_id")
            if run_id and "cancelled" not in holder:
                holder["cancelled"] = True
                holder["status"] = holder["kernel"].cancel(run_id)["status"]

        registry = FakeRegistry(on_call=cancel_after_one)
        adapter, kernel = self.adapter(registry)
        holder["kernel"] = kernel
        budget = {"task": {"maxCalls": 8}, "traveller": {"maxCalls": 100}}
        run = adapter.start(legs, "mem_a", budget=budget, max_concurrency=1, now_epoch=1000)
        holder["run_id"] = run["id"]
        outcome = adapter.advance(run["id"], now=NOW, now_epoch=1000)
        self.assertEqual(outcome["state"], "stopped")
        self.assertEqual(holder["status"], "cancelled")
        self.assertEqual(kernel.get(run["id"])["status"], "cancelled")
        self.assertEqual(len(registry.calls), 1)
        used = kernel.budget_used(run["id"], "f1")
        self.assertEqual(used["traveller"]["calls"], 1)
        self.assertEqual(used["task"]["calls"], 1)
        with self.assertRaises(WorkflowError):
            kernel.claim(run["id"], now_epoch=5000)

    def test_task_budget_exhaustion_yields_partial_not_failure(self):
        legs = make_legs(4)
        self.seed(legs)
        registry = FakeRegistry()
        adapter, kernel = self.adapter(registry)
        budget = {"task": {"maxCalls": 2}, "traveller": {"maxCalls": 100}}
        run = adapter.start(legs, "mem_a", budget=budget, max_concurrency=1, now_epoch=1000)
        outcome = adapter.advance(run["id"], now=NOW, now_epoch=1000)
        self.assertEqual(outcome["state"], "awaiting_approval")
        self.assertEqual(len(registry.calls), 8)
        kinds = [event["kind"] for event in kernel.trace(run["id"])]
        self.assertGreaterEqual(kinds.count("budget.exhausted"), 4)
        approval = outcome["approval"]
        kernel.decide_approval(approval["id"], True, note="commit verified parts")
        final = adapter.advance(run["id"], now=NOW, now_epoch=1100)
        self.assertEqual(final["run"]["status"], "partial")
        self.assertEqual(final["run"]["failureKind"], None)
        self.assertEqual(final["commit"]["filed"], 4)
        reports = [task["result"] for task in kernel.tasks(run["id"])]
        self.assertEqual(len(reports), 4)
        self.assertTrue(all(report["outcome"] != "rejected" for report in reports))
        self.assertTrue(all(report["dimensions"]["registration"]["state"] == "unknown" for report in reports))

    def test_traveller_budget_stops_fan_out_and_returns_partial(self):
        legs = make_legs(5)
        self.seed(legs)
        registry = FakeRegistry()
        adapter, kernel = self.adapter(registry)
        budget = {"task": {"maxCalls": 8}, "traveller": {"maxCalls": 3}}
        run = adapter.start(legs, "mem_a", budget=budget, max_concurrency=1, now_epoch=1000)
        outcome = adapter.advance(run["id"], now=NOW, now_epoch=1000)
        self.assertEqual(outcome["state"], "awaiting_approval")
        self.assertLessEqual(len(registry.calls), 3)
        self.assertEqual(kernel.budget_used(run["id"])["traveller"]["calls"], len(registry.calls))
        approval = outcome["approval"]
        pending = kernel.approval(run["id"], "verification.commit")
        self.assertFalse(pending["decided"])
        self.assertFalse(pending["approved"])
        kernel.decide_approval(approval["id"], True, note="commit partial")
        final = adapter.advance(run["id"], now=NOW, now_epoch=1100)
        self.assertEqual(final["run"]["status"], "partial")
        self.assertIsNone(final["run"]["failureKind"])
        succeeded = [task for task in kernel.tasks(run["id"]) if task["status"] == "succeeded"]
        self.assertGreaterEqual(len(succeeded), 1)
        self.assertLess(len(succeeded), 5)
        self.assertIn("budget.exhausted", [event["kind"] for event in kernel.trace(run["id"])])

    def test_unset_budget_means_agents_cannot_spend(self):
        legs = make_legs(2)
        self.seed(legs)
        registry = FakeRegistry()
        adapter, kernel = self.adapter(registry)
        run = adapter.start(legs, "mem_a", budget=None, max_concurrency=1, now_epoch=1000)
        outcome = adapter.advance(run["id"], now=NOW, now_epoch=1000)
        self.assertEqual(outcome["state"], "awaiting_approval")
        self.assertEqual(registry.calls, [])
        events = [event for event in kernel.trace(run["id"]) if event["kind"] == "budget.exhausted"]
        self.assertTrue(events)
        self.assertTrue(all(event["payload"]["reason"] == "budget_unconfigured" for event in events))
        approval = outcome["approval"]
        kernel.decide_approval(approval["id"], True, note="nothing verified yet")
        final = adapter.advance(run["id"], now=NOW, now_epoch=1100)
        self.assertEqual(final["run"]["status"], "partial")
        self.assertEqual(registry.calls, [])
        with self.assertRaises(WorkflowError):
            kernel.spend(run["id"], kernel.get(run["id"])["fence"], "f1")


class ApprovalAndTenantTests(WorkflowCase):
    def test_commit_waits_for_traveller_approval_and_is_idempotent(self):
        legs = make_legs(1)
        self.seed(legs)
        registry = FakeRegistry()
        adapter, kernel = self.adapter(registry)
        budget = {"task": {"maxCalls": 8}, "traveller": {"maxCalls": 100}}
        run = adapter.start(legs, "mem_a", budget=budget, max_concurrency=1, now_epoch=1000)
        outcome = adapter.advance(run["id"], now=NOW, now_epoch=1000)
        self.assertEqual(outcome["state"], "awaiting_approval")
        before = self.ws.state()
        self.assertEqual(before["state"]["changeSets"], [])
        with self.assertRaises(WorkflowError):
            adapter.advance(run["id"], now=NOW, now_epoch=1050)
        self.assertEqual(self.ws.state()["revision"], before["revision"])
        # Denial cancels the run and writes nothing.
        denied_run = adapter.start(legs, "mem_a", budget=budget, max_concurrency=1,
                                   idempotency_key="deny", now_epoch=1100)
        denied = adapter.advance(denied_run["id"], now=NOW, now_epoch=1100)
        kernel.decide_approval(denied["approval"]["id"], False, note="do not file")
        with self.assertRaises(WorkflowError):
            adapter.advance(denied_run["id"], now=NOW, now_epoch=1150)
        self.assertEqual(kernel.get(denied_run["id"])["status"], "cancelled")
        self.assertEqual(self.ws.state()["revision"], before["revision"])

        # Approval resumes and commits once through the change set.
        decision = kernel.decide_approval(outcome["approval"]["id"], True, note="file")
        self.assertTrue(decision["approval"]["approved"])
        final = adapter.advance(run["id"], now=NOW, now_epoch=1200)
        self.assertEqual(final["run"]["status"], "succeeded")
        after = self.ws.state()
        self.assertEqual(after["revision"], before["revision"] + 1)
        self.assertEqual(len(after["state"]["changeSets"]), 1)
        change_set = after["state"]["changeSets"][0]
        self.assertEqual(change_set["status"], "applied")
        self.assertEqual(after["state"]["flights"][0]["operatingCarrier"], "CA")
        self.assertEqual(after["state"]["flights"][0]["registration"], "B-1234")
        reports = [task["result"] for task in kernel.tasks(run["id"])]
        again = adapter.commit_reports(reports, now=NOW)
        self.assertFalse(again["changed"])
        self.assertEqual(self.ws.state()["revision"], after["revision"])

    def test_tenant_scope_is_derived_from_the_principal_and_blocks_cross_tenant_writes(self):
        principal_a = {"workspace": {"id": "ws_a"}, "member": {"id": "mem_a"}}
        principal_b = {"workspace": {"id": "ws_b"}, "member": {"id": "mem_b"}}
        self.assertEqual(principal_tenant(principal_a), "ws_a")
        kernel_a = self.ws.workflow(principal_a)
        kernel_b = self.ws.workflow(principal_b)
        kernel_local = self.ws.workflow()
        self.assertEqual(kernel_a.tenant, "ws_a")
        self.assertEqual(kernel_local.tenant, "local")
        with self.assertRaises(WorkflowError):
            self.ws.workflow({"member": {"id": "mem_a"}})
        with self.assertRaises(WorkflowError):
            self.ws.workflow({})
        run = kernel_a.start("verification", "mem_a", input={"legs": []}, tasks=["t1"],
                             budget={"task": {"maxCalls": 2}, "traveller": {"maxCalls": 2}})
        lease = kernel_a.claim(run["id"], now_epoch=1000)
        fence = lease["fence"]
        for call in (lambda: kernel_b.get(run["id"]),
                     lambda: kernel_b.trace(run["id"]),
                     lambda: kernel_b.replay(run["id"]),
                     lambda: kernel_b.cancel(run["id"]),
                     lambda: kernel_b.complete_task(run["id"], fence, "t1", {"bad": True}),
                     lambda: kernel_b.checkpoint(run["id"], fence, {"stage": "x"}),
                     lambda: kernel_b.finish(run["id"], fence, "succeeded")):
            with self.assertRaises(WorkflowError) as caught:
                call()
            self.assertEqual(caught.exception.code, "not_found")
        self.assertEqual(kernel_b.list_runs(), [])
        self.assertEqual(kernel_a.spend(run["id"], fence, "t1")["task"]["calls"], 1)
        with self.assertRaises(WorkflowError):
            kernel_b.budget_used(run["id"])
        # Another tenant's run with the same idempotency key is a separate run.
        other = kernel_b.start("verification", "mem_a", input={"legs": []}, tasks=["t1"],
                               idempotency_key=run.get("idempotencyKey") or "same-key")
        self.assertEqual(other["tenant"], "ws_b")
        self.assertNotEqual(other["id"], run["id"])


class ConcurrencyAndMigrationTests(WorkflowCase):
    def test_fan_out_is_bounded_by_max_concurrency(self):
        legs = make_legs(6)
        self.seed(legs)
        registry = FakeRegistry(delay=0.03)
        adapter, kernel = self.adapter(registry)
        budget = {"task": {"maxCalls": 8}, "traveller": {"maxCalls": 100}}
        run = adapter.start(legs, "mem_a", budget=budget, max_concurrency=2, now_epoch=1000)
        outcome = adapter.advance(run["id"], now=NOW, now_epoch=1000)
        self.assertEqual(outcome["state"], "awaiting_approval")
        self.assertLessEqual(registry.max_active, 2)
        self.assertGreaterEqual(registry.max_active, 2)
        self.assertEqual(len([task for task in kernel.tasks(run["id"]) if task["status"] == "succeeded"]), 6)

    def test_start_is_idempotent_for_the_same_key(self):
        legs = make_legs(1)
        registry = FakeRegistry()
        adapter, kernel = self.adapter(registry)
        first = adapter.start(legs, "mem_a", idempotency_key="verify:once", budget={"task": {"maxCalls": 2}})
        second = adapter.start(legs, "mem_a", idempotency_key="verify:once", budget={"task": {"maxCalls": 2}})
        self.assertEqual(first["id"], second["id"])
        self.assertEqual(len(kernel.list_runs()), 1)
        self.assertEqual(len(kernel.tasks(first["id"])), 1)
        self.assertEqual(registry.calls, [])

    def test_old_database_gains_workflow_tables_without_losing_rows(self):
        self.ws.close()
        old = Path(self.temp.name) / "old.db"
        db = sqlite3.connect(old)
        db.execute("CREATE TABLE research(id TEXT PRIMARY KEY,title TEXT NOT NULL,status TEXT NOT NULL,"
                   "request TEXT NOT NULL,result TEXT,created TEXT NOT NULL,updated TEXT NOT NULL,"
                   "attempts INTEGER NOT NULL DEFAULT 0,error TEXT,lease REAL,selected TEXT,"
                   "review TEXT NOT NULL DEFAULT '',evidence TEXT NOT NULL DEFAULT '[]')")
        db.execute("INSERT INTO research VALUES('old','Old brief','ready',?,'{}','2026-01-01','2026-01-01',"
                   "1,NULL,NULL,NULL,'','[]')", (json.dumps({"origins": ["JFK"], "maxKm": 1000, "targets": {}}),))
        db.commit()
        db.close()
        upgraded = Workspace(old)
        tables = {row["name"] for row in upgraded.db.execute(
            "SELECT name FROM sqlite_master WHERE type='table'")}
        self.assertTrue({"workflow_runs", "workflow_tasks", "workflow_events",
                         "workflow_approvals", "workflow_budget"} <= tables)
        self.assertEqual(upgraded.get("old")["title"], "Old brief")
        kernel = upgraded.workflow()
        run = kernel.start("verification", "mem_a", tasks=["t1"])
        self.assertEqual(kernel.get(run["id"])["status"], "queued")
        upgraded.close()


if __name__ == "__main__":
    unittest.main()


class ProviderSpendWorkflowTests(WorkflowCase):
    def test_wrapper_forwards_run_id_to_provider_call(self):
        legs = make_legs(2)
        self.seed(legs)
        registry = FakeRegistry()
        adapter, kernel = self.adapter(registry)
        budget = {"task": {"maxCalls": 8}, "traveller": {"maxCalls": 100}}
        run = adapter.start(legs, "mem_a", budget=budget, max_concurrency=1, now_epoch=1000)
        adapter.advance(run["id"], now=NOW, now_epoch=1000)
        self.assertTrue(registry.calls)
        self.assertTrue(all(call["run_id"] == run["id"] for call in registry.calls))
        self.assertEqual({call["task"] for call in registry.calls}, {"f1", "f2"})

    def test_pre_egress_billing_refusal_refunds_budget(self):
        legs = make_legs(2)
        self.seed(legs)
        registry = FakeRegistry(refuse="provider_spend_unconfigured")
        adapter, kernel = self.adapter(registry)
        budget = {"task": {"maxCalls": 8}, "traveller": {"maxCalls": 100}}
        run = adapter.start(legs, "mem_a", budget=budget, max_concurrency=1, now_epoch=1000)
        adapter.advance(run["id"], now=NOW, now_epoch=1000)
        self.assertTrue(registry.calls)
        used = kernel.budget_used(run["id"])
        self.assertEqual(used["traveller"]["calls"], 0)
        self.assertEqual(used["traveller"]["units"], 0)
        for task_key in ("f1", "f2"):
            self.assertEqual(kernel.budget_used(run["id"], task_key)["task"]["calls"], 0)
