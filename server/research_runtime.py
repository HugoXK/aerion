"""Durable research runtime: typed tools, approvals, deadlines and retries.

Author: HugoXK. Python standard library only.

The executor is still deterministic. This module makes the boundary explicit so
that a future model planner can only choose from the same registry, cannot
widen its own permissions, and cannot turn a timeout into an infinite retry.
"""
import hashlib
import json
import time

READ = "read"
WRITE = "write"
EXTERNAL = "external"

# Tools the deterministic worker may call without a human approval record.
# A write or external tool is declared here only when it is actually shipped;
# an unregistered name is refused rather than guessed.
TOOL_SPECS = {
    "ledger.read": {"kind": READ, "label": "Read the captured flight ledger"},
    "mission.plan": {"kind": READ, "label": "Compile and plan the mission"},
    "coverage.read": {"kind": READ, "label": "Read the capability matrix"},
    "entity.resolve": {"kind": READ, "label": "Resolve airports, airlines and aircraft"},
    "airport.filter": {"kind": READ, "label": "Filter airports by distance and visits"},
    "distance.rank": {"kind": READ, "label": "Rank candidates by great-circle distance"},
    "route.observed": {"kind": READ, "label": "Query observed segments"},
    "route.scheduled": {"kind": READ, "label": "Query the scheduled window"},
    "observation.match": {"kind": READ, "label": "Match target evidence in the pack"},
    "observation.adapt": {"kind": READ, "label": "Widen the evidence window once"},
    "candidate.rank": {"kind": READ, "label": "Rank candidates with evidence"},
    "evidence.verify": {"kind": READ, "label": "Verify claims against stored rows"},
}

RETRY_BACKOFF_SECONDS = (5, 20, 80, 300)


class RuntimeErrorBase(Exception):
    code = "runtime_error"
    retryable = False

    def __init__(self, code, message, details=None):
        super().__init__(message)
        self.code = code
        self.details = details or {}


class ToolNotAllowed(RuntimeErrorBase):
    code = "tool_not_allowed"

    def __init__(self, tool):
        super().__init__("tool_not_allowed", "Tool %s is not in the allow-list" % tool,
                         {"tool": tool})


class ApprovalRequired(RuntimeErrorBase):
    code = "approval_required"
    retryable = False

    def __init__(self, tool, kind):
        super().__init__("approval_required",
                         "%s tool %s requires an explicit approval record" % (kind, tool),
                         {"tool": tool, "kind": kind})


class ToolBudgetExhausted(RuntimeErrorBase):
    code = "tool_budget_exhausted"

    def __init__(self, used, maximum):
        super().__init__("tool_budget_exhausted",
                         "Tool budget exhausted after %d call(s); the mission allows %d" % (used, maximum),
                         {"used": used, "maxToolCalls": maximum})


class ResearchTimeout(RuntimeErrorBase):
    code = "timeout"
    retryable = True

    def __init__(self, seconds):
        super().__init__("timeout", "Wall-clock budget of %ss exhausted" % seconds,
                         {"maxWallSeconds": seconds})


class Deadline:
    """A monotonic deadline. The clock is injectable so tests never sleep."""

    def __init__(self, max_seconds, clock=time.monotonic):
        self.max_seconds = max(1, int(max_seconds))
        self.clock = clock
        self.started = clock()

    def remaining(self):
        return self.max_seconds - (self.clock() - self.started)

    def check(self, stage="tool"):
        if self.remaining() <= 0:
            raise ResearchTimeout(self.max_seconds)


def idempotency_key(mission_id, revision, step_index, tool, payload):
    """Stable key for one tool call. Re-execution returns the recorded result."""
    body = json.dumps({"mission": mission_id, "revision": revision, "step": step_index,
                       "tool": tool, "payload": payload}, ensure_ascii=False, sort_keys=True)
    return hashlib.sha256(body.encode()).hexdigest()


class ToolRegistry:
    """Allow-listed, budgeted tool invocation with an approval gate.

    Every invocation is recorded with a stable key and a bounded outcome. A
    completed step can be seeded from a checkpoint; the registry then reports a
    reuse instead of pretending to run it again.
    """

    def __init__(self, mission, deadline, approvals=(), specs=None, clock=time.monotonic, on_call=None,
                 approval_resolver=None, on_decision=None):
        policy = mission.get("researchPolicy") or {}
        self.max_calls = int(policy.get("maxToolCalls", 24))
        self.mission_id = mission.get("missionId", "")
        self.revision = int(mission.get("revision", 1))
        self.deadline = deadline
        self.clock = clock
        self.specs = specs if specs is not None else TOOL_SPECS
        self.approved = {item.get("action") for item in approvals or [] if item.get("approved")}
        self.calls = []
        self.completed = {}
        self.on_call = on_call
        # A non-read tool is authorized by this hook (tool, kind, input payload) -> record, or
        # it raises. Without a hook the legacy action-name check applies.
        self.approval_resolver = approval_resolver
        self.on_decision = on_decision
        self.executed = 0

    def seed(self, records):
        for record in records or []:
            key = record.get("idempotencyKey")
            if key:
                self.completed[key] = record
                self.calls.append(dict(record, reused=True))

    def _spec(self, tool):
        spec = self.specs.get(tool)
        if spec is None:
            raise ToolNotAllowed(tool)
        return spec

    def authorize(self, tool):
        spec = self._spec(tool)
        if spec.get("kind") != READ and tool not in self.approved:
            raise ApprovalRequired(tool, spec.get("kind", "write"))
        return spec

    def _decide(self, tool, spec, allowed, reason):
        if self.on_decision:
            self.on_decision({"tool": tool, "kind": spec.get("kind", READ) if spec else None,
                              "allowed": allowed, "reason": reason})

    def _check(self, tool, input_payload):
        """Allow-list decision for one call; reported through ``on_decision`` on every path."""
        try:
            spec = self._spec(tool)
        except ToolNotAllowed:
            self._decide(tool, None, False, "not_in_allowlist")
            raise
        kind = spec.get("kind", READ)
        if kind == READ:
            self._decide(tool, spec, True, "read_tool")
            return spec
        reason = "approved"
        if self.approval_resolver is not None:
            try:
                self.approval_resolver(tool, kind, input_payload or {})
            except Exception as error:  # any refusal fails closed, whatever raised it
                reason = str(getattr(error, "code", "") or "approval_refused")
                self._decide(tool, spec, False, reason)
                refused = ApprovalRequired(tool, kind)
                refused.details["reason"] = reason
                raise refused from error
        elif tool not in self.approved:
            reason = "approval_required"
            self._decide(tool, spec, False, reason)
            raise ApprovalRequired(tool, kind)
        self._decide(tool, spec, True, reason)
        return spec

    def invoke(self, tool, fn, input_payload=None, outcome=None):
        spec = self._check(tool, input_payload)
        step_index = len(self.calls)
        key = idempotency_key(self.mission_id, self.revision, step_index, tool, input_payload or {})
        if key in self.completed:
            record = dict(self.completed[key], reused=True)
            self.calls.append(record)
            if self.on_call:
                self.on_call(record)
            return record.get("value")
        if len(self.calls) >= self.max_calls:
            raise ToolBudgetExhausted(len(self.calls), self.max_calls)
        self.deadline.check(tool)
        started = self.clock()
        try:
            value = fn()
        except Exception as error:
            self.executed += 1
            record = {"tool": tool, "kind": spec.get("kind", READ),
                      "idempotencyKey": key, "decision": "allowed", "ok": False,
                      "error": type(error).__name__, "durationMs": 0,
                      "outcome": "failed"}
            self.calls.append(record)
            if self.on_call:
                self.on_call(record)
            raise
        duration = max(0, int((self.clock() - started) * 1000))
        self.deadline.check(tool + ".complete")
        self.executed += 1
        record = {"tool": tool, "kind": spec.get("kind", READ),
                  "idempotencyKey": key, "decision": "allowed", "ok": True, "durationMs": duration,
                  "outcome": str(outcome if outcome is not None else spec.get("label", tool))[:300]}
        self.calls.append(record)
        if self.on_call:
            self.on_call(record)
        return value


def retry_delay(attempts):
    """Bounded exponential backoff after a retryable failure."""
    index = max(0, min(int(attempts) - 1, len(RETRY_BACKOFF_SECONDS) - 1))
    return RETRY_BACKOFF_SECONDS[index]
