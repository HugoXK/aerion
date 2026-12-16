# ADR-0006 · Local inference boundary

Status: accepted
Date: 2026-12-12
Amended by: [ADR-0014](0014-agent-boundary.md) §3 (per-task, consented reads)

## Context

Issue #3 asked for an optional local inference adapter without giving a model
the ability to invent evidence or take external actions. The deterministic
executor already compiles a brief into Mission DSL v1, runs a fixed tool
registry and validates every claim. A model can help a user who writes a broad
description ("find a comfortable wide-body long-haul") turn that into explicit
origin, distance, aircraft, airline and cabin fields.

The workspace is loopback-only and single-user. Downloading a model at runtime,
calling a paid API, or sending the private ledger to a third party would break
the product boundary. The adapter must also be absent by default so a fresh
checkout behaves exactly as it did before this ADR.

## Decision

Ship a **Mission DSL drafting assist**, not a model-backed research agent.

1. **Loopback-only, opt-in.** The adapter is enabled only when
   `AERION_LOCAL_MODEL_URL` names an `http` endpoint on `127.0.0.1` or `::1`
   that ends in `/v1/chat/completions` (or `/v1`). `localhost` is rewritten to
   `127.0.0.1` before use. Non-loopback hosts, HTTPS, credentials, queries,
   fragments, redirects and arbitrary paths are refused at configuration time.
   `AERION_LOCAL_MODEL_NAME` labels the model; `AERION_LOCAL_MODEL_TIMEOUT`
   bounds the request (0.1–10 seconds).
2. **Drafting only.** `POST /api/research/draft` sends the user-authored brief
   fields only: title, origins, destination, distance, target aircraft, target
   airline, cabin, notes, category and text. It never sends the ledger, profile,
   flight numbers, dates, registrations or notes attached to ledger rows. The
   response is a draft object with an allow-listed schema; it cannot carry
   claims, evidence, tools, prices or a narrative.
3. **Deterministic validation.** The model draft is merged into a copy of the
   brief only where the user did not set a value. Explicit origin, distance,
   target aircraft, target airline and cabin always win and are reported as
   ignored. The merged payload must pass `compile_mission`; an unknown key, an
   invalid code, a non-loopback endpoint, a timeout, a redirect, an oversized
   response or an unresolved entity falls back to the deterministic compiler
   with a typed reason.
4. **No execution path.** Drafting does not create a research row, does not
   call a tool, and does not run the worker. The user reviews the filled fields
   and presses the existing create button. Research execution remains the
   deterministic, source-stamped path in ADR-0004.
5. **Default off.** With no endpoint configured, `GET /api/session` reports
   `localModel.enabled=false`, the draft control stays hidden, and the
   deterministic create flow is unchanged.
6. **Offline contract evaluation.** `npm run plan:eval:check` runs eight
   scripted cases covering field filling, explicit-scope preservation, invalid
   output, an unknown entity, an unreachable endpoint, the disabled adapter and
   a prompt-injection string. It asserts plan validity, scope preservation,
   refusal accuracy, unknown preservation, evidence provenance and determinism
   without a network or a downloaded model.

## Consequences

- A user can get a better-structured brief from a local model, while every
  candidate, claim and source still comes from the deterministic executor.
- The model vendor and prompt can change without changing the evidence path;
  only the draft schema and the fallback behaviour are contractual.
- The adapter is not a general chat surface, a planner or a source. It cannot
  widen scope or spend, and it cannot publish.
- A model that always returns malformed JSON is not an outage: the draft
  assistant reports the fallback and the rest of the product still works.
- Running a local model is the operator's choice. The repository does not
  bundle weights, download a runtime or call a hosted endpoint.

## Alternatives considered

- **Model as the planner.** Rejected: it would let generated text choose tools
  and claims, which breaks the evidence boundary.
- **Model as a narrative writer.** Rejected: fluent text over unknown schedules
  and fares is exactly the failure the product exists to avoid.
- **Cloud model with a privacy toggle.** Rejected for this release: a toggle is
  not a boundary, and the private ledger must not leave the process by default.
- **Bundled runtime and weights.** Rejected: image size, licence and hardware
  assumptions are out of scope for the local workspace.
- **Free-form model output parsed into Mission DSL.** Rejected: the adapter
  accepts a strict JSON schema, not prose that is repaired after the fact.

## Revisit trigger

Re-open this ADR if any of the following becomes true:

- A second execution path needs a model to choose tools or write claims.
- The draft contract needs fields the deterministic compiler cannot validate.
- A hosted multi-user deployment needs per-tenant model credentials or egress.
- The local endpoint must be reached over TLS or a non-loopback address.
- `npm run plan:eval:check` cannot reach 1.000 on scope preservation or
  evidence provenance after a model or prompt change.
