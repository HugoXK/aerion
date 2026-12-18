# ADR-0027 · Flight verification: identity before facts, six separate dimensions, and a threshold that was measured

Status: accepted
Date: 2026-12-18

## Context

Issue #69 asks for the engine that answers, for one leg of a traveller's
ledger, what the sources say about the flight and what they disagree about.
[ADR-0026](0026-aviation-tool-gateway.md) shipped the tools such an engine
calls and registered no provider; this decision is about what the engine does
with the answers, and about the evidence that it does it correctly.

What existed before this change:

- [ADR-0013](0013-schema-v4-flight-facts.md): a leg carries separate facts —
  `occurrence` and `experience` derived from `status`, a marketing carrier, an
  operating carrier, a planned and an actual aircraft type, a registration —
  and "a planned type or a marketing carrier never lights a collection".
- [ADR-0017](0017-ledger-change-sets.md): nothing writes a leg on its own. A
  proposal is filed, the traveller decides, and the commit is a compare-and-swap
  on the leg revision.
- [ADR-0014](0014-agent-boundary.md): a model drafts and explains; a fact
  enters the archive only with re-derived evidence.
- `src/domain/semantics.mjs`: `experiencedCarrier` falls back to the marketing
  carrier when no operator was recorded and says so (`assumed: true`);
  `isConfirmed` is the traveller's own experience, never a source's statement
  that a flight operated.

Measured on `main` (`bea5853`) before this change: `server/` holds no
verification engine and `bench/` no verification evaluation. The word
`verification` appears in `server/agent_result.py`, `server/mission.py` and
`server/service.py` as evaluation coverage and in `server/research_runtime.py`
as the internal `evidence.verify` tool, which is not about flights.

The danger this engine has to be designed against is not a wrong airline name
in a detail page. It is a wrong *identity*: if the engine decides that a leg
the traveller recorded as "some flight to San Francisco" is flight MU5101, then
every fact that follows — operator, aircraft, registration — is a fact about
somebody else's flight, written into the traveller's ledger under a source's
name. So identity is decided first, by a rule that is measured rather than
argued, and every later step is a question about the flight that was confirmed.

## Decision

1. **In-process, stateless, at most six calls.** `server/verification.py`
   verifies one leg against the gateway registry of ADR-0026 and returns a
   report; it stores nothing, and one verification never makes more than
   `MAX_CALLS = 6` calls. No HTTP route calls it, because no route calls a tool.

2. **Six dimensions, three states, five outcomes.** `flight_exists`,
   `flight_operated`, `traveller_flew`, `operating_carrier`, `registration`
   and `actual_type` each end `verified`, `conflict` or `unknown`, each with
   its own sources and basis. `traveller_flew` is never concluded: a source
   that says a flight operated does not say the traveller was on it. The
   report's outcome is `complete`, `partial`, `unresolved`, `abstained` or
   `rejected`.

3. **Identity before facts.** A leg that states a flight number and a date is
   its own identity. A leg that does not is searched for — one call, a window
   of one day around the stated date — and the best-ranked candidate becomes
   the identity only if the auto-accept rule below admits it; otherwise the
   engine stops with every dimension unknown. With an identity, the plan is
   occurrence → codeshare (when a marketing carrier is known) → actual aircraft
   → registration. A search by flight number is a fallback, used only when the
   occurrence tool answered `empty` or abstained.

4. **What counts as an answer.** A record that states no fact beyond the
   request confirms nothing (`empty_answer`). An answer about another flight
   or another date is not an answer (`answer_mismatch`). A route or marketing
   carrier that disagrees with the leg is an identity conflict: the engine
   stops, and unknown stays unknown. Every conflict is a record carrying both
   evidences, leaving the dimension without a value, and stating
   `resolution: "traveller"`; `validate_report` refuses a conflict that is not
   left to the traveller. A conflict between the leg and one source carries a
   suggested resolution — the source's value, with its reason — which never
   becomes a ledger proposal, because a field the traveller stated is never
   written. A conflict between two sources, and an identity conflict, carry
   none: ranking sources against each other is a policy the product has not
   decided. Only a definite occurrence
   status — `departed`, `arrived`, `diverted`, `cancelled` — can conflict with
   the leg; a `scheduled` or `unknown` source status cannot, because a source
   that does not know what happened cannot contradict the traveller.

5. **Questions are asked only of a flight that operated.** Who operated it,
   which aircraft it was and which airframe carried it are asked only when a
   source states the flight as operated. A cancelled, scheduled or unknown
   flight answers none of them (`not_operated`), proposes nothing and files no
   change set: a scheduled operator is not an operator. The planned type is
   never touched, an equipment change is reported as such, and a diversion is
   reported without a landing airport because the contract carries no
   diverted-to field.

6. **A proposal fills a blank and never overwrites.** The proposable fields
   are `flightNumber`, `marketingCarrier`, `operatingCarrier`, `aircraftActual`
   and `registration`; `status`, `experience`, `occurrence`, `date`, `from`,
   `to`, `cabin`, `seat` and `note` are never proposed. A field the traveller
   stated is agreement or a conflict, never a write. A proposal that would
   change the flight's identity is refused when another leg already records
   that flight. A marketing carrier is proposed only when the same report
   states who operated the flight — alone it would become the leg's experienced
   carrier by assumption, and an assumed carrier must never light a collection.
   A draft is verified but never promoted: it files no change set.

7. **The ranking is a weighted sum of stated hints, with a reason for every
   component.** Flight number 4, date 3, origin 3, destination 3, marketing
   carrier 2, operating carrier 1; a stated operating carrier is matched
   against a candidate's operator only. A candidate is auto-accepted only when
   it matches every stated hint, the stated hints weigh at least
   `AUTO_ACCEPT_WEIGHT = 11.0`, it leads the field by at least
   `AUTO_ACCEPT_MARGIN = 1.0`, the date is exact, and the search did not fill
   the contract's page of 50 candidates. Both constants are the operating point
   the evaluation's sweep selects, not a preference:

   | Weight | Margin | Named | Wrong identity |
   | --- | --- | --- | --- |
   | 6.0 | 0.0 | 765 | 54 |
   | 9.0 | 1.0 | 730 | 40 |
   | 10.0 | 1.0 | 710 | 20 |
   | 11.0 | 0.0 | 715 | 14 |
   | **11.0** | **1.0** | **690** | **0** |
   | 11.0 | 2.0 | 688 | 0 |
   | 12.0 | 1.0 | 40 | 0 |
   | 13.0 | 1.0 | 0 | 0 |

   Eleven points are a stated date, origin, destination and marketing carrier
   (or the same hints with an operator instead of the brand and one more
   point). Below that, a flight a provider lists for the same day and route is
   not evidence that it is the traveller's.

8. **The report validates itself, and filing goes through the archive's own
   gate.** `validate_report` refuses a conclusion without evidence, an unknown
   dimension carrying a value, a concluded `traveller_flew`, a proposal outside
   the proposable set and a change set writing a field nobody proposed.
   `file_report` adds the artefacts, the assertions, the evidence records and
   the change set, and runs `schema_runtime.normalize_archive`; it refuses
   `artifact_conflict`, `report_rejected`, `duplicate` and `nothing_to_file`,
   and never writes into the archive it was given.

9. **The engine is evaluated on cases whose right answer is known before it
   runs.** `bench/build_verify_cases.py` freezes 1,665 cases in 21 buckets
   into `bench/verify-cases.json`, one case per line. Routes, carriers and
   aircraft variants come from real eligible passenger rows of the committed
   BTS T-100 pack (12 months, 71,804 rows whose airports the product's own
   table holds); flight numbers, dates, registrations, times, statuses and
   events are synthetic and the file header says so. Gold expectations are
   derived from the way each world is built and never from the engine.
   `bench/verify_eval.py` runs every case through a fresh registry and a
   provider that exists only in that file, answers through a fake opener and
   judges the report against the gold. It fails (`--check`) unless: every case
   is answered as its world says; no identity is wrong, with at least 600
   named identities and a one-sided 95 % Wilson lower bound of 99.5 %; no
   registration is wrong, bound 99.5 %; no codeshare is wrong, bound 99 %;
   every unknown is preserved; every disagreement is reported as a conflict;
   every conclusion cites an artefact the report carries; nothing a traveller
   may not approve is proposed; nothing leaves the machine without a provider;
   the same case is answered the same way twice; and the shipped thresholds are
   the sweep's operating point. Two baselines keep the numbers honest:
   `always-unknown` names nothing and verifies nothing, which is why
   preservation alone is not a gate, and `first-candidate` takes the first
   flight a provider returns.

10. **What the engine would write is checked against the real ledger.**
    `bench/verify_changes.mjs` files every change set the engine produced with
    `proposeChangeSet` and approves it with `approveAndCommit` — the functions
    the product uses — against an archive holding the leg, the traveller's
    other legs and the report's artefacts. It requires that the commit is
    `applied`, that it writes exactly the proposed fields and nothing else,
    that `status`, `occurrence`, `experience` and confirmation are unchanged,
    that every denominator, exclusion and confirmed-leg count is unchanged,
    that no code is dropped from the collection's reporting, and that no newly
    lit entity comes from an assumed value.

11. **A known limit is documented, reported and not gated.** When a provider
    lists another flight of the traveller's own airline on the same route and
    day and not the traveller's, no stated hint tells the two apart, and the
    engine names the flight it can see. Twenty cases in the evaluation are
    exactly that; they are reported separately, they are excluded from the
    gated precision, and a unit test pins the behaviour so that changing it is
    a change to this ADR.

## Consequences

- Measured on this branch: `server/test_verification.py` 56 tests (no network,
  a fixture provider that exists only in that file) and
  `bench/test_verify_eval.py` 14 tests, which also test the judge — a
  fabricated value, a wrong identity, a missing citation, a proposal outside
  the proposable set and egress without a provider are each caught.
- The evaluation at the shipped thresholds: 1,665 cases, mission success
  1.0; 690 identities named, 0 wrong, Wilson lower bound 99.609 %; 1,163
  registrations verified, 0 wrong, bound 99.768 %; 650 codeshares reported,
  0 wrong, bound 99.585 %; 6,050 values verified, 0 wrong, 0 missed; 60 of 60
  disagreements reported as conflicts; unknown preservation 1.0 with 0
  violations; traceability 1.0; 0 collection violations; 0 requests without a
  provider; determinism 1.0. Precision and coverage are reported side by side
  for every dimension: `flight_exists` 1,320, `flight_operated` 1,240,
  `operating_carrier` 1,163, `registration` 1,163 and `actual_type` 1,164
  values expected, all verified, none wrong and none missed. The
  `first-candidate` baseline names 840 flights
  and gets 269 wrong; `always-unknown` verifies nothing and misses all 6,050
  values.
- The ledger cross-check: 1,200 change sets applied, 4,140 fields written,
  1,145 entities newly lit, none from an assumed value, 0 violations.
- Issue #69 asks every conflict to carry a proposed resolution. This engine
  carries one only when the leg and a single source disagree; two sources
  disagreeing, and an identity conflict, carry none and the dimension stays
  unknown. The traveller decides in every case, which is the issue's own rule,
  but the narrower reading is a deliberate deviation from that scope bullet and
  is the one part of the issue's scope this change does not implement; it is
  tracked as #140.
- No real aviation data reaches the product with this change. With no provider
  configured the engine abstains without a single call, so a node's outbound
  hosts are unchanged; the engine is useful the day #68 connects a source
  whose terms fit.
- The frozen case file is 2.7 MB (2,739,531 bytes) against the roughly 800 KB
  the plan assumed, because every case carries its world and its gold
  expectation. It is a bench artefact: it is not served, not bundled and not
  counted in the first-visit budget.
- 293 of the 1,200 change sets replace an assumed marketing carrier with a
  verified operator, which withdraws an unlock the operating dimension had lit
  by assumption. That is the direction ADR-0013 requires, but it is a visible
  change in the Hangar and it rests on a product question that is still open:
  `src/domain/collection.mjs` lights `flown` for an assumed hit while
  ADR-0013 says a marketing carrier never lights a collection. Until that is
  decided, the engine's rule is the conservative one — it never writes a brand
  that would become an assumed operator.
- 639 change sets write a code the curated core registry does not hold (499
  carriers, 140 aircraft types). The collection reports such a code under
  `unknown`; it is never dropped and never added to the denominator. A
  traveller whose Hangar runs on a fuller pack sees them as entities.
- The evaluation's providers are synthetic. No human has labelled a real
  provider's answers, so the report states `humanAdjudication.status:
  "pending"` and claims no adjudicated precision.
- The engine is in-process. A review queue that verifies on demand would be a
  route that can cause egress, which needs the policy decision ADR-0026 left
  open.

## Alternatives considered

| Option | Why rejected |
| --- | --- |
| Let a model read the sources and verify the leg | ADR-0014: a model drafts; a fact enters the archive only with re-derived evidence. The engine is deterministic so that the same answers give the same report. |
| One `verified` flag per leg | A cancelled flight exists and did not operate; a flight can be verified as operated and still not be the traveller's. Six dimensions keep those apart. |
| Conclude that the traveller flew when a source says the flight operated | "The flight operated" is not "I was on it". The dimension is never concluded. |
| Search first for every leg | A leg that states a flight number and a date is its own identity; a search is a fallback, and a provider's search is the least reliable answer it gives. |
| Auto-accept the best candidate whenever it matches the stated hints | Measured: 54 wrong identities at weight 6 and margin 0, 20 at weight 10 and margin 1. The threshold is where the errors reach zero. |
| Propose a marketing carrier on its own | It would become the leg's experienced carrier by assumption and light a collection, which ADR-0013 forbids. |
| Move a leg's date to the date a source states | The date is the traveller's own fact. A flight that exists on another date is reported, never used. |
| Write verified facts straight into the ledger | ADR-0017: a proposal is filed, the traveller decides. The engine's output is a change set with `status: proposed`. |
| An HTTP route that verifies a leg on demand | It would be a route that can cause egress, with no server-side budget policy behind it. |
| A hosted provider in the evaluation | No licence exists for one, and an evaluation that depends on a network is not reproducible. The providers are fixtures and say so. |
| Ship a mock provider so the product looks alive | The product would answer with invented flights, aircraft and registrations. The repository's rule is the opposite. |

## Revisit trigger

- The first provider adapter exists (#68). The fixture world then needs a
  recorded sample of real answers, and human adjudication of that sample can
  start; the gates here were measured on synthetic worlds.
- A POST route may cause egress under the traveller's own consent. That is the
  precondition for a verification review queue.
- The product decides whether an assumed marketing carrier may light a
  collection. The 293 withdrawals in the ledger cross-check are the measured
  size of that question.
- A source states where a diverted flight landed. The contract has no field
  for it, so the engine reports the diversion and nothing more.
- The hint weights, the thresholds or the page limit change, or a new case
  bucket produces a wrong identity. The sweep and `--check` are the place to
  settle it.
- Two sources — two tools of one provider, or two providers — answer the same
  question differently. Today that is a conflict with unknown preserved and no
  proposed resolution; a ranking between sources would be a new decision, and
  it is the missing half of #69's adjudication bullet, tracked as #140.
- The archive's change-set or evidence model changes.
