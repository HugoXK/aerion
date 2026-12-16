# ADR-0014 · The agent boundary: a model drafts, plans and explains; facts come from evidence

Status: accepted
Date: 2026-12-16
Amends: [ADR-0006](0006-local-inference-boundary.md) §2

## Context

[ADR-0006](0006-local-inference-boundary.md) lets a local model fill a mission
brief and nothing else. It never sees the ledger, never calls a tool and never
returns a claim. That rule was right for the release it served: the product had
one deterministic research path and no tool gateway.

The product plan read on 2026-12-16 asks for agents that read an authorised
archive, call aviation tools and return evidence — a capture agent that turns a
memory into drafts, an investigation agent that resolves candidates, a research
agent that plans a search. The plan is also explicit that a model must not
become the source of truth: every conclusion must be traceable to evidence, and
a percentage confidence is not an answer.

The boundary that matters is not "local or hosted". It is who may state a fact,
what may leave the machine, and what the product does when no model exists.

## Decision

1. **A model is optional.** With no model configured, every model-backed
   surface reports that it is not configured and the deterministic path is the
   product. No feature requires a model to be useful.
2. **Where a model runs.** The default is the loopback endpoint of ADR-0006,
   with its configuration rules unchanged. An operator may configure another
   endpoint explicitly; there is no hosted default, and no model is contacted
   until an endpoint is configured.
3. **What may be sent is per task and consented.** A task declares the fields
   it needs. The traveller approves a task kind the first time it runs and can
   revoke the approval; revocation stops the task and deletes what it stored.
   PNR, passenger name, frequent-flyer number and free-text notes are never
   sent unless the task declares them and the traveller approves.
   This widens ADR-0006 §2, which forbade sending any ledger field; every other
   rule of ADR-0006 stands.
4. **What a model may produce.** Drafts, plans, tool-call requests and
   explanations. Never facts. A value enters the archive only through a change
   set whose evidence a deterministic verifier re-derives
   ([ADR-0003](0003-evidence-and-claim.md), independence rule). A model that
   asserts a registration, a price or a date produces a candidate, not a field.
5. **Every tool call is recorded.** Input hash, evidence record, provider,
   cost and duration are written to the run's trace. Budgets are enforced by
   the runtime, not by a prompt.
6. **Content from outside is data.** Tool results, web pages, mail and OCR text
   cannot change permissions, budgets, the tool allow-list or the task's
   scope. An instruction found inside a tool result is inert.
7. **Four permission levels.** Read, Propose, Commit, External action. Propose
   is the default for every agent. Commit needs the traveller's approval unless
   the operator has pre-authorised that task kind. External action — sending
   mail, publishing a profile, paying — always needs an explicit confirmation
   and is never granted by an agent's own reasoning.

## Consequences

- The product can gain capture, verification and research agents without
  weakening the evidence rules: the model's output is a proposal, and the
  proposal is checked.
- An operator who runs a hosted model endpoint accepts that the fields a task
  declares leave the machine. The consent record says which fields, for which
  task, since when.
- The eval harness can test the boundary directly: a model that returns a
  malformed plan, an unknown entity or an injected instruction must leave the
  archive unchanged.
- "Not configured" becomes a normal state of several surfaces, and the
  interface has to say it plainly rather than hide the feature.

## Alternatives considered

| Option | Why rejected |
| --- | --- |
| Let the model write fields directly when it is "confident" | Confidence is not evidence; this is the failure the product exists to avoid. |
| A single long system prompt with all tools | No per-skill schema, budget or eval; the plan's own objection. |
| A hosted model with a privacy toggle | A toggle is not a boundary; the fields and the consent must be explicit per task. |
| No model at all | Capture of free text, screenshots and voice is where a model helps most; refusing it would leave the product's hardest entry problem unsolved. |
| Send the whole archive for context | Sends far more than any task needs and makes consent meaningless. |

## Revisit trigger

- A task needs a field the traveller cannot meaningfully consent to (for
  example, a whole mailbox).
- A provider's terms forbid sending the fields a task needs.
- The eval harness shows a model output reaching the archive without a
  re-derived evidence record.
