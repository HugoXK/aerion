"""Verification workflow adapter: run the ADR-0027 report through the kernel.

Author: HugoXK. Python standard library only.

The adapter does not decide anything about a flight: ``server/verification.py``
keeps its contract and this module only carries it through the durable workflow
kernel.  One leg is one task; a bounded worker pool runs tasks, each finished
task is checkpointed, and a restart resumes from the stored task rows.  Tool
spend is reserved atomically in the kernel before the underlying registry is
called, so an unset budget means no spend and exhaustion yields a partial
result instead of a failure.  Field changes are written only through the
verification report's change set, and only after an explicit traveller approval.
"""
import concurrent.futures
import copy
import datetime as dt
import threading

import schema_runtime
import verification
from workflow_runtime import (
    BudgetRefused,
    RunCancelled,
    StaleFence,
    WorkflowError,
    WorkflowRuntime,
)

APPROVAL_ACTION = "verification.commit"
PRE_EGRESS_REFUSALS = frozenset({"not_configured", "not_enabled", "unsupported", "invalid_input",
                                 "invalid_tool", "unknown_tool", "provider_spend_unconfigured",
                                 "provider_spend_invalid_config", "provider_price_unknown",
                                 "provider_quota_exhausted", "provider_spend_unavailable"})


class BudgetedRegistry:
    """A registry proxy that charges the kernel budget and checks the fence first.

    The engine talks to this object exactly as it talks to a registry: every
    refusal is an abstention-shaped answer, never a raise.  A refusal before the
    underlying registry is called means no egress and no spend.
    """

    def __init__(self, kernel, run_id, fence, registry, workspace, traveller, task):
        self.kernel = kernel
        self.run_id = run_id
        self.fence = fence
        self.registry = registry
        self.workspace = workspace
        self.traveller = traveller
        self.task = task
        self.refusals = []
        self.traveller_stop = False
        self.stopped = None

    def __getattr__(self, name):
        return getattr(self.registry, name)

    @staticmethod
    def _refuse(tool, code, message):
        return {"status": "abstain", "tool": tool, "provider": "workflow",
                "error": {"code": code, "message": message, "retryable": False}}

    def _refund(self):
        try:
            self.kernel.refund(self.run_id, self.fence, self.task, units=1)
        except (StaleFence, RunCancelled, WorkflowError):
            pass

    def call(self, tool, payload, workspace, traveller, task=None, budget=None):
        task_key = self.task if task is None else task
        try:
            self.kernel.guard(self.run_id, self.fence)
        except RunCancelled as error:
            self.stopped = "cancelled"
            return self._refuse(tool, "run_cancelled", str(error))
        except StaleFence as error:
            self.stopped = "stale_fence"
            return self._refuse(tool, "stale_fence", str(error))
        try:
            self.kernel.spend(self.run_id, self.fence, task_key, units=1)
        except BudgetRefused as error:
            reason = "budget_unconfigured" if error.scope == "unconfigured" else "budget_exhausted"
            self.refusals.append({"scope": error.scope, "code": reason, "tool": tool})
            if error.scope in ("traveller", "unconfigured"):
                self.traveller_stop = True
            return self._refuse(tool, "budget_unconfigured" if error.scope == "unconfigured"
                                else "budget_exceeded", str(error))
        except (StaleFence, RunCancelled) as error:
            self.stopped = error.code
            return self._refuse(tool, error.code, str(error))
        result = self.registry.call(tool, payload, workspace, traveller, task=task_key, budget=None,
                                    run_id=self.run_id)
        if isinstance(result, dict):
            if result.get("cached"):
                self._refund()
            elif result.get("status") != "ok":
                code = (result.get("error") or {}).get("code")
                if code in PRE_EGRESS_REFUSALS:
                    self._refund()
        return result

    def budget_used(self, workspace, traveller, task=None):
        task_key = self.task if task is None else task
        durable = self.kernel.budget_used(self.run_id, task_key)
        used = {"traveller": durable["traveller"], "task": durable["task"]}
        try:
            underlying = self.registry.budget_used(workspace, traveller, task_key)
            if isinstance(underlying, dict):
                used["cached"] = {"traveller": underlying.get("traveller", {}),
                                  "task": underlying.get("task", {})}
        except Exception:
            pass
        return used


class VerificationWorkflow:
    """The verification workflow adapter over a :class:`WorkflowRuntime`."""

    KIND = "verification"

    def __init__(self, kernel, registry, workspace_id=None, store=None, airports=None, archive=None):
        self.kernel = kernel
        self.registry = registry
        self.workspace_id = workspace_id or kernel.tenant
        self.store = store
        self.airports = set(airports) if airports is not None else None
        self.archive = archive

    # ---- public surface ----------------------------------------------------
    def start(self, legs, traveller, budget=None, idempotency_key=None, max_concurrency=4,
              max_attempts=3, now_epoch=None):
        if not isinstance(legs, list) or not legs:
            raise WorkflowError("invalid_run", "verification needs at least one leg")
        for leg in legs:
            if not isinstance(leg, dict) or not isinstance(leg.get("id"), str) or not leg["id"]:
                raise WorkflowError("invalid_run", "every leg needs an id")
        keys = [leg["id"] for leg in legs]
        if len(set(keys)) != len(keys):
            raise WorkflowError("invalid_run", "leg ids must be unique")
        return self.kernel.start(self.KIND, traveller, input={"legs": legs}, budget=budget,
                                 tasks=keys, idempotency_key=idempotency_key,
                                 max_concurrency=max_concurrency, max_attempts=max_attempts,
                                 now_epoch=now_epoch)

    def advance(self, run_id, now=None, now_epoch=None, max_tasks=None, lease_seconds=120):
        """Claim the run and move it forward by at most one stage.

        A claim with an expired lease takes over from a crashed worker with a
        newer fence.  ``max_tasks`` bounds how many pending tasks this call
        processes (used to simulate a crash mid-run).
        """
        now = now if isinstance(now, dt.datetime) else dt.datetime.now(dt.timezone.utc)
        lease = self.kernel.claim(run_id, now_epoch=now_epoch, lease_seconds=lease_seconds)
        fence = lease["fence"]
        run = lease["run"]
        checkpoint = run.get("checkpoint") or {}
        stage = checkpoint.get("stage") or "verify"
        try:
            if stage == "awaiting_approval":
                if self.kernel.approved(run_id, APPROVAL_ACTION, run_id) is None:
                    raise WorkflowError("approval_required", "the commit needs a traveller approval")
                self.kernel.checkpoint(run_id, fence, dict(checkpoint, stage="commit"))
                stage = "commit"
            if stage == "verify":
                outcome = self._work_verify(run, fence, now, max_tasks, checkpoint)
                if outcome["state"] in ("stopped", "running"):
                    return {"run": self.kernel.get(run_id), "state": outcome["state"],
                            "processed": outcome["processed"]}
                partial = bool(outcome["partial"])
                reason = outcome.get("reason")
                self.kernel.checkpoint(run_id, fence, {"stage": "awaiting_approval",
                                                       "partial": partial, "reason": reason})
                requested = self.kernel.request_approval(run_id, fence, APPROVAL_ACTION, run_id)
                return {"run": requested["run"], "approval": requested["approval"],
                        "state": "awaiting_approval", "processed": outcome["processed"]}
            if stage == "commit":
                if self.kernel.approved(run_id, APPROVAL_ACTION, run_id) is None:
                    raise WorkflowError("approval_required", "the commit needs a traveller approval")
                reports = [task["result"] for task in self.kernel.tasks(run_id)
                           if task["status"] == "succeeded" and isinstance(task["result"], dict)]
                committed = self._commit(reports, now)
                tasks = self.kernel.tasks(run_id)
                partial = bool(checkpoint.get("partial")) or any(t["status"] == "failed" for t in tasks)
                status = "partial" if partial else "succeeded"
                result = {"reports": len(reports), "filed": committed["filed"],
                          "appliedChangeSets": committed["applied"], "partial": partial,
                          "reason": checkpoint.get("reason")}
                finished = self.kernel.finish(run_id, fence, status, result=result)
                return {"run": finished, "state": status, "commit": committed}
            raise WorkflowError("invalid_checkpoint", "unknown workflow stage %s" % stage)
        except (StaleFence, RunCancelled) as error:
            return {"run": self.kernel.get(run_id), "state": "stopped", "stopped": error.code}

    def replay(self, run_id):
        """Replay a past run's basis: stored legs, reports and trace, no execution."""
        basis = self.kernel.replay(run_id)
        reports = {}
        for task in basis["tasks"]:
            if task["status"] == "succeeded" and isinstance(task["result"], dict):
                reports[task["taskKey"]] = task["result"]
        legs = {leg["id"]: leg for leg in (basis["run"].get("input") or {}).get("legs") or []}
        return {"run": basis["run"], "legs": legs, "reports": reports,
                "tasks": basis["tasks"], "events": basis["events"]}

    # ---- verification phase ------------------------------------------------
    def _work_verify(self, run, fence, now, max_tasks, checkpoint):
        run_id = run["id"]
        legs = (run.get("input") or {}).get("legs") or []
        by_id = {leg["id"]: leg for leg in legs}
        tasks = self.kernel.tasks(run_id)
        pending = [task["taskKey"] for task in tasks if task["status"] == "pending"]
        if max_tasks is not None:
            selected = pending[:max(0, int(max_tasks))]
            truncated = len(pending) > len(selected)
        else:
            selected = list(pending)
            truncated = False
        partial = {"value": False, "reason": None, "lock": threading.Lock()}
        budget_stop = threading.Event()
        stopped = threading.Event()
        stop_reason = {"code": None, "lock": threading.Lock()}
        concurrency = max(1, int(run.get("maxConcurrency") or 1))
        processed = 0

        def verify_one(key):
            leg = by_id.get(key)
            wrapper = BudgetedRegistry(self.kernel, run_id, fence, self.registry,
                                       self.workspace_id, run["traveller"], key)
            if leg is None:
                try:
                    self.kernel.fail_task(run_id, fence, key, "the leg is missing from the run input")
                except (StaleFence, RunCancelled) as error:
                    stopped.set()
                    stop_reason["code"] = error.code
                return
            try:
                report = verification.verify(wrapper, leg, self.workspace_id, run["traveller"],
                                             legs=legs, task=key, budget=None, now=now)
            except Exception as error:  # the engine promises an answer, but a bug must not kill the run
                try:
                    self.kernel.fail_task(run_id, fence, key, "engine_error: %s" % type(error).__name__)
                except (StaleFence, RunCancelled) as stop:
                    stopped.set()
                    stop_reason["code"] = stop.code
                return
            for refusal in wrapper.refusals:
                with partial["lock"]:
                    partial["value"] = True
                    if partial["reason"] is None:
                        partial["reason"] = refusal["code"]
                try:
                    self.kernel.event(run_id, fence, "budget.exhausted",
                                      {"taskKey": key, "scope": refusal["scope"],
                                       "reason": refusal["code"]})
                except (StaleFence, RunCancelled):
                    pass
            if wrapper.traveller_stop:
                budget_stop.set()
            if wrapper.stopped:
                stopped.set()
                with stop_reason["lock"]:
                    stop_reason["code"] = wrapper.stopped
                return
            try:
                self.kernel.complete_task(run_id, fence, key, report)
            except (StaleFence, RunCancelled) as error:
                stopped.set()
                with stop_reason["lock"]:
                    stop_reason["code"] = error.code

        for offset in range(0, len(selected), concurrency):
            if stopped.is_set() or budget_stop.is_set():
                break
            try:
                self.kernel.guard(run_id, fence)
            except (StaleFence, RunCancelled) as error:
                stopped.set()
                stop_reason["code"] = error.code
                break
            batch = selected[offset:offset + concurrency]
            if concurrency == 1:
                for key in batch:
                    if stopped.is_set() or budget_stop.is_set():
                        break
                    verify_one(key)
                    processed += 1
            else:
                with concurrent.futures.ThreadPoolExecutor(max_workers=concurrency) as pool:
                    futures = [pool.submit(verify_one, key) for key in batch]
                    for future in futures:
                        future.result()
                processed += len(batch)
            try:
                self.kernel.checkpoint(run_id, fence, {"stage": "verify", "processed": processed})
            except (StaleFence, RunCancelled) as error:
                stopped.set()
                stop_reason["code"] = error.code
                break
            if truncated and offset + len(batch) >= len(selected):
                break

        if stopped.is_set():
            return {"state": "stopped", "processed": processed, "partial": partial["value"]}
        if truncated:
            # The call was bounded on purpose: leave the run running so a
            # crash/restart can resume from the stored task rows.
            return {"state": "running", "processed": processed, "partial": partial["value"]}
        remaining = [task for task in self.kernel.tasks(run_id) if task["status"] == "pending"]
        if remaining:
            with partial["lock"]:
                partial["value"] = True
                partial["reason"] = partial["reason"] or (
                    "budget_exhausted" if budget_stop.is_set() else "tasks_remaining")
        return {"state": "verify", "processed": processed, "partial": partial["value"],
                "reason": partial["reason"]}

    # ---- commit phase ------------------------------------------------------
    def _load_archive(self):
        if self.store is not None:
            current = self.store.state()
            return current["state"], current["revision"]
        return copy.deepcopy(self.archive or {}), None

    def _save_archive(self, candidate, revision):
        if self.store is not None:
            try:
                self.store.save(candidate, revision)
            except Exception as error:
                raise WorkflowError("archive_conflict", str(error))
            return True
        self.archive = candidate
        return True

    def commit_reports(self, reports, now=None):
        """File reports and apply their change sets; a repeated call is a no-op."""
        now = now if isinstance(now, dt.datetime) else dt.datetime.now(dt.timezone.utc)
        current, revision = self._load_archive()
        candidate = copy.deepcopy(current or {})
        for key in ("artifacts", "assertions", "missions", "changeSets", "flights"):
            candidate[key] = list(candidate.get(key) or [])
        filed = 0
        filed_keys = []
        for report in reports:
            if not isinstance(report, dict) or report.get("outcome") == verification.REJECTED:
                continue
            result = verification.file_report(candidate, report, airports=self.airports, now=now)
            if result.get("filed"):
                candidate = result["archive"]
                filed += 1
                change_set = result.get("changeSet")
                if change_set:
                    filed_keys.append(change_set["idempotencyKey"])
        sets = list(candidate.get("changeSets") or [])
        flights = list(candidate.get("flights") or [])
        applied = []
        stamp = now.isoformat()
        for index, change_set in enumerate(sets):
            key = change_set.get("idempotencyKey")
            if key not in filed_keys or change_set.get("status") == "applied":
                continue
            updated_set = dict(change_set, status="approved", updatedAt=stamp)
            new_flights = list(flights)
            conflicts = []
            for item_index, item in enumerate(updated_set.get("items") or []):
                if (item.get("status") or "proposed") != "proposed":
                    continue
                leg_id = item.get("legId")
                position = next((pos for pos, flight in enumerate(new_flights)
                                 if flight.get("id") == leg_id), None) if leg_id else None
                if position is None:
                    conflicts.append({"item": item_index, "kind": "missing_leg", "legId": leg_id})
                    continue
                flight = new_flights[position]
                base = item.get("base")
                if base is not None and int(flight.get("revision") or 1) != int(base):
                    conflicts.append({"item": item_index, "kind": "base_changed", "legId": leg_id,
                                      "base": base, "current": flight.get("revision")})
                    continue
                clash = None
                for change in item.get("changes") or []:
                    field = change.get("field")
                    if not field:
                        continue
                    existing = flight.get(field)
                    if existing not in (None, "") and existing != change.get("to"):
                        clash = field
                        break
                if clash is not None:
                    conflicts.append({"item": item_index, "kind": "field_filled", "legId": leg_id,
                                      "field": clash})
                    continue
                updated_flight = dict(flight)
                for change in item.get("changes") or []:
                    if change.get("field"):
                        updated_flight[change["field"]] = change.get("to")
                if base is not None:
                    updated_flight["revision"] = int(base) + 1
                new_flights[position] = updated_flight
            if conflicts:
                updated_set["status"] = "conflicted"
                updated_set["conflicts"] = conflicts
                updated_set.pop("resolvedAt", None)
            else:
                updated_set["status"] = "applied"
                updated_set["resolvedAt"] = stamp
                flights = new_flights
                applied.append(updated_set.get("id"))
            sets[index] = updated_set
        candidate["changeSets"] = sets
        candidate["flights"] = flights
        if not filed and not applied:
            return {"archive": current, "changed": False, "filed": 0, "applied": []}
        if self.airports is not None:
            try:
                candidate = schema_runtime.normalize_archive(candidate, airports=self.airports, now=now)
            except schema_runtime.SchemaError as error:
                raise WorkflowError("archive_invalid", str(error))
        return {"archive": candidate, "changed": True, "filed": filed, "applied": applied}

    def _commit(self, reports, now):
        current, revision = self._load_archive()
        outcome = self.commit_reports(reports, now)
        if outcome["changed"]:
            self._save_archive(outcome["archive"], revision)
        return {"filed": outcome["filed"], "applied": outcome["applied"],
                "changed": outcome["changed"]}
