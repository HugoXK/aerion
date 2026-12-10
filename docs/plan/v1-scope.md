# v1.0 scope

This file is the contract for what v1.0 is. Anything not listed under **In scope** is out, regardless of how attractive it is. The long-term vision lives in `docs/PRODUCT.md`; this file deliberately does not restate it.

## 1. Product statement

> **Aerion — Aviation Experience Intelligence.**
> A private logbook of record, an evidence-backed aviation world model, and a coverage-aware discovery agent that tells an enthusiast the next flight worth taking — and says "unknown" when the world has not published the answer.

Three assets, in priority order:

1. **Memory** — the user's own ledger, durable and user-owned.
2. **World model** — entity facts plus `OBSERVED` / `SCHEDULED` / `ANNOUNCED` / `INFERRED` route facts with provenance.
3. **Agent** — a planner that only searches where evidence exists.

The differentiator is not "AI". It is **honesty at scale**: every claim traceable, every gap classified, every unknown shown as unknown. Deterministic value comes first; the agent amplifies it.

## 2. Primary user and the 10-minute aha

**Primary:** aviation enthusiasts and experience collectors, currently China-based, who already keep a log somewhere and care which aircraft variant they have flown.

**Secondary:** premium-cabin travellers and aviation researchers who plan long-haul trips around equipment and cabin.

The first-session test: a new user imports a real logbook (≥20 legs) and within 10 minutes sees a populated passport, atlas, and collection with at least one gap they did not know they had.

## 3. In scope (P0)

| Area | v1.0 deliverable |
|---|---|
| Ledger | Flight record v2: status, marketing vs operating carrier, planned vs actual aircraft, cabin/seat (optional), source, revision audit |
| Import / export | Field mapping, adapter registry, dry-run diff, one transaction, rollback, ≥10k rows |
| Atlas | Layered map (flown / planned / historical / verified / research), list-equivalent, camera restore, 5k-flight performance |
| Collection | Versioned aircraft/airline/airport taxonomy with `flown / missing / unknown / excluded` states |
| Discovery | Deterministic gaps, firsts, completion, annual passport, rarity with an explicit denominator |
| World model | Source registry, manifests, provenance, freshness telemetry, coverage matrix |
| Open data | OurAirports (hardened), Wikidata entities, BTS T-100, Taiwan CAA schedule, equipment crosswalk |
| Mission | Versioned Mission DSL, hard/soft constraints, revisioning |
| Agent | Coverage-aware planner, typed `AgentResult`, evidence verifier, candidate ranking |
| Runtime | Durable execution: lease, fencing token, checkpoint, idempotency, cancel, recovery |
| Public profile | Snapshot DTO, preview equals publish, revocation, private fields never serialised |
| Quality | Contracts as a single source, migrations, design tokens, a11y + i18n + dark gates, perf budgets |
| Release | Deployable build, migration-at-boot, backup/restore drill, AviationBench 40 cases, release gate |

## 4. Out of scope (explicit)

| Excluded | Why | Earliest |
|---|---|---|
| Real-time tracking / radar | Requires a licensed feed; already disclaimed | Never in v1.x |
| Fares, availability, booking, OTA | Zero-paid constraint; cannot be evidenced | v3+ or never |
| Mainland China domestic route–aircraft research | No public source exists | Until a source appears |
| ADS-B bulk reconstruction | Hundreds of GB/day, heavy compute, low yield | v1.1 experiment |
| Proactive monitoring and notifications | Valuable but not required to prove the loop | v1.1 |
| Local model gateway | Rule-only must be sufficient for v1.0 | v1.1 optional |
| 3D globe, social graph, open registration | Not on the value path | v2+ |
| Multi-agent free-form conversation | Architectural anti-pattern for this product | Never |

## 5. Non-negotiable rules

1. A `SCHEDULED` or `INFERRED` fact is never rendered as a verified flight.
2. A hard constraint that is `unknown` makes a candidate ineligible.
3. No fabricated flight, equipment, fare, registration, source, or execution state.
4. Every key claim carries source, retrieval time, and content hash.
5. The public profile is built from an allow-list and contains no ledger rows.
6. ODbL-derived data never enters the public snapshot.
7. A page is not "done" until its loading / empty / error / offline-stale / normal states exist.

## 6. Success metrics for v1.0

Proposed targets, to be re-baselined after the first real beta cohort. They are targets, not achieved results.

| Metric | Target | Measured by |
|---|---|---|
| Import success rate | ≥95% of rows | Import report, 10k-row fixture |
| Silent data loss | 0 | Import round-trip test |
| Hard-constraint violations | 0 | Fixed adversarial set |
| Fabricated verified claims | 0 | Evidence audit sample |
| Claim traceability | 100% of P0 claims | Schema requires source + hash |
| Answerable accuracy | ≥80% | AviationBench answerable subset |
| Answer coverage | ≥80% | AviationBench |
| Evidence precision | ≥95% | AviationBench |
| Abstention recall | ≥90% | AviationBench unanswerable subset |
| Mission success | ≥85% | AviationBench |
| Recovery rate | 100% | Fault-injection suite |
| Atlas performance | 5k flights, 60fps target | Performance suite |
| Time to aha | ≤10 minutes | Moderated first-session test |

## 7. Kill criteria

These are decision points, not aspirations. If a criterion fails, the scope changes; we do not relabel a failure as success.

| Trigger | Consequence |
|---|---|
| Agent (baseline D) does not beat the deterministic planner (baseline C) on cost-adjusted value | Ship rule-only; keep the LLM behind a flag; do not market "agent" |
| Coverage matrix for the primary user's actual routes is mostly `○` | Reposition v1.0 as passport + collection + evidence desk; drop route research claims |
| Import success <90% on real user data | v1.0 is beta; block the release |
| Any fabricated verified claim survives audit | Stop, fix the verifier, re-run the full bench |
| 5k flights cannot hit 60fps after two optimisation passes | Ship the list view as primary; map becomes secondary |

## 8. Release gate

v1.0 may be tagged only when all of the following are recorded in `docs/plan/release-report.md` with commands and commit SHAs:

- All P0 issues closed or explicitly waived with a written reason.
- CI green on the release commit, including a11y, visual, perf, and data-freshness jobs.
- Fresh-environment deploy, migration, backup, and restore drills executed.
- AviationBench 40-case report with all four baselines.
- Security checklist with no open release-blocking finding.
- Known-limitations section listing every `unknown`, `not covered`, and `deferred` capability.
