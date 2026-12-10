# ADR-0002 · Route fact semantics

Status: accepted
Date: 2026-12-10

## Context

The product will hold several kinds of route information from different sources: monthly observed operations (BTS T-100), scheduled windows (Taiwan CAA, HKIA, Incheon), operator announcements, and planner hypotheses. Collapsing them into one `Route` object is the most likely source of false claims in the entire product.

The publisher's own text makes the distinction unavoidable: BTS excludes segments whose endpoints are both outside the US, and reports by month, months after the fact.

## Decision

Four distinct record types, four distinct statuses, never merged:

| Kind | Meaning | Typical source | May be shown as "current"? | May satisfy a hard constraint? |
|---|---|---|---|---|
| `OBSERVED` | Operated in a specific month | BTS T-100, On-Time, ADS-B reconstruction | No — always labelled with the month | No |
| `SCHEDULED` | Planned inside a validity window | Taiwan CAA, HKIA, Incheon | Only inside the window | Only as `planned`, with the window shown |
| `ANNOUNCED` | Publicly declared, not yet operated | Airline/airport/CAAC announcements | No | No |
| `INFERRED` | Derived hypothesis | Planner | No | No |

Rules:

1. Every record carries `datasetId`, `datasetVersion`, `contentSha256`.
2. `OBSERVED` must display `observationMonth`. Copy says "observed in 2026-08", never "operates now".
3. `SCHEDULED` must display `[validFrom, validTo]`. Outside the window it is `expired`, not `current`.
4. `ANNOUNCED` requires a cited announcement URL and a date.
5. `INFERRED` can only appear as a candidate, never as evidence.
6. A user record marked `flown` is `user_confirmed`, which is a separate axis from the four route-fact kinds.

## Consequences

- The planner must consult coverage before searching (AER-031). It cannot "look up" a mainland domestic route.
- The UI has more states, but each is honest.
- Queries are per-kind; there is no generic `findRoute`.
- Benchmarks can measure whether the agent respects the distinction.

## Alternatives considered

| Option | Why rejected |
|---|---|
| One `Route` with a `status` enum | The enum invites "verified" to be applied to a schedule |
| A boolean `verified` | Cannot express month, window, or conflict |
| A knowledge graph with inferred edges by default | Inference becomes indistinguishable from observation |

## Revisit trigger

Re-open if a source appears that publishes genuinely global, dated, carrier-and-equipment-level data. Even then, the four kinds remain; only coverage changes.
