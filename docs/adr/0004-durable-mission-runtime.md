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

## Implementation note (PR-14)

The current `research` table implements the user-visible run states `queued → running → ready | selected | reviewed | failed | cancelled | no_covered_path | budget_exhausted`. A lease and a guarded write (`status='running' AND lease=?`) prevent a replaced run from publishing; expired leases are re-queued. Checkpoint/resume, a monotonically increasing fence token, per-tool idempotency keys and a transactional outbox are **not** implemented yet and remain in the hardening scope (PR-16). PR-14 adds the typed mission, planner and evidence contracts; it does not claim the full durability model in this ADR.
