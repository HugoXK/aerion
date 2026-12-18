# ADR-0004 · Durable mission runtime

Status: accepted
Date: 2026-12-10

## Context

The current worker is a lease loop: it reclaims `running` rows older than 120 seconds, runs a fixed computation, and writes the result guarded by `status='running' AND lease=?` (`server/service.py:228-263`). It has no checkpoint, no fencing token, no idempotency key, and no outbox. That is adequate for a distance filter; it is not adequate for multi-step research with tool calls and partial results.

## Decision

Two independent state machines, plus four runtime guarantees.

### State machines

**Mission state** (user-visible, long-lived): `draft → active → paused → completed → archived`.
**Run state** (one execution): `queued → running → succeeded | failed | cancelled | expired`.

A mission can have many runs. A run never changes the mission state directly; it emits a `MissionEvent`.

### Guarantees

1. **Fencing.** Every lease carries a monotonically increasing `fenceToken`. A write from a run whose token is not the current one is discarded, even if the process is a zombie. This closes the late-result race that a lease alone cannot.
2. **Checkpoint.** Long runs persist progress after each tool call: `{ runId, stepIndex, state, partialResult }`. On recovery, the run resumes from the last checkpoint, not from zero, and completed steps are not repeated.
3. **Idempotency.** Every tool call carries an `idempotencyKey` derived from `(missionId, revision, stepIndex, tool, inputHash)`. Re-execution returns the stored result instead of repeating a side effect.
4. **Outbox.** User-visible effects (notifications, snapshot publication) are written to an outbox inside the same transaction as the state change, then delivered at least once. Delivery is deduplicated by event id.

### Cancellation

- `cancel` moves `queued → cancelled` immediately and `running → cancel_requested`.
- A running job observes the request between steps, at a tool boundary, never mid-write.
- A cancelled run's late result is discarded by the fence check.

### Recovery

On boot: any `running` run whose lease has expired becomes `expired`, then is re-queued from its checkpoint with a new fence token, up to an attempt limit. Exceeding the limit moves it to `failed` with a typed reason.

## Consequences

- The `research` table gains: `fence`, `checkpoint`, `idempotency`, `outbox`, `cancelRequested`, `attempt`, `backoff`.
- Tests must inject: process kill mid-run, duplicate delivery, late write from an old fence, cancel during a tool call, clock skew.
- The design is more complex than a lease loop; it is still far simpler than a workflow engine.

## Alternatives considered

| Option | Why rejected |
|---|---|
| Keep lease only | Late writes can overwrite newer results; no resume |
| Adopt Temporal or a workflow engine | Operational weight for a single-user local-first product |
| In-memory queue | Loses work on restart; contradicts the product promise |
| At-least-once without an outbox | Duplicate notifications and snapshot publishes |

## Revisit trigger

Re-open if multi-user hosted execution becomes a goal. The fencing and checkpoint concepts carry over; the queue implementation may change.

## Implementation note (PR-39)

The durable runtime is now implemented for the deterministic research executor:

- **Fencing.** Each run gets a monotonically increasing `research.fence` and a `research.run_id`. Every result, retry and checkpoint write is guarded by `fence` + `status='running'` + `run_id`. A late worker is recorded as `research_runs.status='discarded'` and cannot overwrite the current result. Cancelling a brief increments the fence immediately, so an in-flight run can never publish after the cancel.
- **Checkpoint.** The evidence stage writes `{stage, plan, coverage, candidates, adaptive, window, toolCalls}` after every observation window. A recovered run resumes from that stage instead of rebuilding its candidate set or repeating completed tool calls; the UI exposes the checkpoint stage.
- **Idempotency.** Every tool invocation carries a SHA-256 key over `(missionId, revision, stepIndex, tool, input)`. A seeded checkpoint returns the recorded value and marks the step `reused` instead of executing it again.
- **Approval gate.** `server/research_runtime.py` holds the allow-list. A tool that is not registered is refused. A `write` or `external` tool has no shipped implementation and is refused unless an explicit `research_approvals` row with `approved=1` exists for that action, so the boundary fails closed.
- **Bounded retry.** `timeout`, `internal` and `lease_expired` are retryable up to `maxAttempts` (1–5, default 3) with backoff `5 / 20 / 80 / 300` seconds. A tool-budget exhaustion is terminal `budget_exhausted`; a mission-definition error and a missing approval are terminal `failed` with a typed `failure_kind`.
- **Events.** `research_runs` records one row per execution (the newest 100 are kept) and `research_events` records a bounded (200) ordered timeline of run/tool/schedule events. This is a local audit trail, **not an outbox**: the product has no external notification or snapshot delivery in this release, so guarantee 4 remains future work.
- **Scheduling.** `mission.schedule` (`intervalSeconds` 60–86400) is compiled into the brief. The first run starts immediately; a completed run sets `next_run_at = now + interval`. A due scheduled brief may re-enter `running` from `ready`, `no_covered_path` or `budget_exhausted`. Selecting a candidate or saving a post-flight review pauses scheduling so reviewed evidence is never overwritten. Restoring a backup imports queued/running rows as cancelled with scheduling disabled.

The scheduler tick remains single-writer inside one process; the fence is what makes a second process or a zombie worker safe. The mission state machine in this ADR is represented by the existing research statuses (`queued/running/ready/selected/reviewed/failed/cancelled/no_covered_path/budget_exhausted`) rather than a separate `draft/active/paused/completed/archived` column; mapping the user-visible lifecycle to a dedicated mission table is not required for the current single-user build.

## Implementation note (PR-71)

The generic kernel and the verification adapter are shipped, with import,
discovery and watch adapters still owned by their own issues:

- **Kernel.** `server/workflow_runtime.py` adds the additive tables
  `workflow_runs`, `workflow_tasks`, `workflow_events`, `workflow_approvals`
  and `workflow_budget`. `Workspace.workflow(principal)` binds a tenant from the
  authenticated principal (`local` in single-user mode). Runs support
  idempotent `start`, lease `claim` with fence increment, `recover`, `cancel`,
  `finish`, per-task `checkpoint`/`complete_task`/`fail_task`, ordered `event`
  timeline, `request_approval`/`decide_approval`, and `spend`/`refund` against
  per-task and per-traveller limits. Every mutation checks tenant and fence;
  cross-tenant access is `not_found`; a stale fence raises `StaleFence`.
- **Budget.** A budget that is unset or empty refuses spending, so an agent
  cannot call tools without an explicit allowance. Reservation is atomic under
  the kernel lock; an exhausted budget produces `budget.exhausted` events and a
  `partial` run rather than a hard failure.
- **Verification adapter.** `server/verification_workflow.py` fans out over
  legs with `max_concurrency`, verifies each batch through a budget-gated
  registry proxy, checkpoints `verify` → `awaiting_approval` → `commit`,
  pauses before any archive write, and after a traveller approval commits
  reports through the existing verification file/report/apply path with
  base-revision CAS. Commit is idempotent (`changed: False` on repeat).
- **Tests.** `server/test_workflow.py` covers 100-leg restart without lost or
  duplicate writes, fence rejection, cancel within one step, task and traveller
  budget `partial` results, unset-budget refusal, approval/deny and idempotent
  commit, tenant isolation, bounded concurrency, idempotent start and schema
  migration. The research runtime in PR-39 is unchanged.
