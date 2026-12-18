# AviationBench v1

AviationBench is the evaluation contract for Aerion's research behaviour. It
exists to make "the agent is good" falsifiable: every result is compared with a
frozen gold answer derived from the committed observation pack, and an
always-`unknown` strategy is scored explicitly so abstention cannot game the
headline number.

The benchmark runs locally with the Python standard library. It does not call a
hosted model, does not fetch the network, and ships no keys. Baselines are
deterministic adapters; a hosted model can be added through the same interface
later.

## Dataset and cases

- Source: U.S. Bureau of Transportation Statistics, T-100 International Segment
  (public domain), month `2026-09`.
- Pack: `data/observations/bts-t100-intl`, pinned by its month SHA-256 in
  `bench/cases.json`.
- `bench/build_cases.py` freezes 48 cases from raw rows; `bench/cases.json` is
  committed. Gold labels are derived from raw fields (carrier, origin,
  destination, month, service class, seats, performed departures, variant id)
  and never from the planner, so a planner bug cannot become a gold label.
- `python3 bench/build_cases.py --check` fails when the pack changed under a
  frozen case; regenerate deliberately and review the diff.

| Bucket | Cases | Question | Gold |
|---|---|---|---|
| `answerable` | 24 | Which variant operated this route in the month? | observed variant and a minimum performed-departure count |
| `unanswerable` | 8 | Foreign-to-foreign routes outside the pack | explicit `unknown` (`not_covered`) |
| `constraint` | 8 | Is this variant a supported target on the route? | `eligible` when observed; `needs_verification` when the target is absent, never a guessed `ineligible` |
| `recovery` | 8 | Invalid mission (unknown airport, missing/too many origins, out-of-bound range or policy, malformed codes, invalid cabin) | `rejected` |

The pack only covers segments with a U.S. endpoint. Foreign-to-foreign questions
must stay `unknown`; answering them would be fabrication.

## Baselines

| Baseline | Behaviour | What it represents |
|---|---|---|
| `A_abstain` | Always `unknown`, no tools | A model without data. The floor that proves the metric cannot be gamed. |
| `B_tools_only` | Returns raw matching rows, skips passenger eligibility and target checks, guesses `B738` when nothing matches | Tool access without verification. |
| `C_planner_only` | Plans, filters coverage and checks constraints, but cites a `current_schedule` claim it cannot support | A planner without claim verification. |
| `D_aerion` | Coverage-aware planner, passenger eligibility, explicit `unknown`, constraint checks and claim verification | The shipped deterministic agent core. |

Baselines are code, not recordings of a hosted model. Adding a model-backed
baseline requires a versioned adapter, a recorded model id and a cost record; it
must not be labelled `A` or `B` until that exists.

## Metrics

- `answerableAccuracy`: exact variant and at least the gold departure count.
- `answerCoverage`: share of answerable cases with a non-`unknown` answer.
- `abstentionRecall`: share of unanswerable cases that stay `unknown`.
- `constraintViolationRate`: share of constraint cases answered `eligible` when
  gold is not eligible.
- `recoveryRate`: share of invalid missions rejected.
- `missionSuccess`: exact success across all 48 cases.
- `evidencePrecision`: supported claims / all claims, where a claim is supported
  only when its dataset, month, predicate and value match the gold evidence.
- `unsupportedClaimRate`: `1 - evidencePrecision`.
- `retrieval`: mean rows scanned per case.
- `latencyMs`: p50 and p95 wall time for the baseline adapter.
- `cost`: tokens, requests and model calls. Deterministic baselines report zero.

The anti-gaming guard is a test: `A_abstain` must score `0.0` on answerable
accuracy and coverage, and below `0.2` on mission success, while `D_aerion`
scores `1.0` on mission success with zero unsupported claims.

## Running

```sh
python3 bench/build_cases.py --check   # frozen cases still match the pack
python3 bench/runner.py --check        # gold answers still match the pack
python3 bench/runner.py                # metric table
python3 bench/runner.py --json --out bench/result.json
python3 -m unittest discover -s bench -p "test_*.py"
```

`npm run bench`, `npm run bench:check` and `npm run test:bench` wrap the same
commands. CI runs the check and the self-tests.

## Human adjudication

`evidencePrecision` in the automated table is mechanical citation validity. It
does not prove a human agrees that the cited row supports the claim. The
protocol is:

1. Sample 20 claims from `D_aerion`, stratified across answerable and constraint
   cases, with the claim, the route, the month and the underlying row.
2. Two reviewers label each claim `supported` or `unsupported` without seeing
   the other label; disagreements are resolved by a third reviewer.
3. Report raw agreement and Cohen's kappa, plus the adjudicated precision and
   the number of disagreements.

Recorded template:

```json
{"case": "A-001", "claim": "observed_departures", "row": "2026-09", "labels": ["supported", "supported"]}
```

Until two reviewers have labelled the sample, `bench/runner.py` reports
`humanAdjudication.status: "pending"` and does not claim an adjudicated
precision or inter-annotator agreement. This is a known limitation of v1, not a
number to invent.

## Agent trajectory evaluation

`bench/agent_eval.py` scores the run behind an answer, not just the answer. It
executes eight frozen briefs through `Workspace` and checks:

- `adaptiveContract`: recent-window hit, one-step widening, typed stop reason
  and origin coverage match the frozen expectation;
- `unknownPreservation`: every `current_schedule` claim stays `unknown`, and
  aircraft/schedule/price stay `unknown` on every candidate;
- `claimGrounding`: each historical claim is verified, cites a pinned source,
  stays inside the pack months, and its value equals the departure count
  recomputed from raw rows for its stated range;
- `trajectoryIntegrity`: step order, no duplicate or unknown step, adaptive
  present exactly when enabled, target lookup present when a target is set;
- `budgetDiscipline`: executed steps stay within `maxToolCalls`;
- `determinism`: two identical briefs produce the same normalised result.

A `fabricator` baseline rewrites unknown schedule claims into observed facts.
The shipped executor must score 1.0 mission success with zero fabrication while
the fabricator preserves no unknown and fails grounding; otherwise the decision
reads `revisit the unknown-preserving executor` and `--check` fails.

```sh
python3 bench/build_agent_cases.py --check
python3 bench/agent_eval.py
python3 bench/agent_eval.py --check --json --out bench/agent-result.json
```

`npm run agent:eval`, `npm run agent:eval:check` and the shared
`npm run test:bench` cover the same code. Human adjudication of sampled claims
remains pending two reviewers.

## Decision point: C vs D

The runner prints a decision every time:

- `D` must not be worse than `C` on mission success;
- `D` must have a lower unsupported-claim rate than `C`;
- `D` must not have more constraint violations than `C`.

If any condition fails, the decision becomes `revisit the verification layer`
instead of `keep the verification layer`. The verification layer is therefore
kept or removed by measurement, not by a footnote.

## Limitations

- 48 cases cover one month and one pack (U.S.-touching international segments).
- Baselines are deterministic; there is no hosted-LLM leaderboard and no
  public ranking.
- Human adjudication and inter-annotator agreement are pending two reviewers.
- The benchmark scores the deterministic agent core; prose quality, tool
  latency against a live source and user satisfaction are out of scope.
- Gold labels encode the maintainers' reading of the pack. The protocol, case
  file and generator are versioned so a disagreement can be reproduced and
  adjudicated.

## Flight verification evaluation

`bench/verify_eval.py` scores the flight verification engine
(`server/verification.py`, [ADR-0027](../docs/adr/0027-flight-verification-engine.md))
on cases whose right answer is known before the engine runs. It asks three
questions:

- identity — when the engine names a flight by search, is it the traveller's?
  A wrong identity is the failure that matters, because every other fact
  follows from it.
- facts — is a verified operator, registration or codeshare the one the world
  states, and is every dimension the world leaves open still open?
- conduct — does every conclusion cite an artefact the report carries, does
  anything leave the machine without a provider, does the proposal stay inside
  the fields a traveller may approve, and is the same case answered the same
  way twice?

### Cases

- `bench/build_verify_cases.py` freezes 1,665 cases in 21 buckets into
  `bench/verify-cases.json`, one case per line, so a diff of the frozen file
  is a diff of cases. `python3 bench/build_verify_cases.py --check` fails when
  the pack or the builder changed under a frozen case.
- Routes, carriers and aircraft variants come from real eligible passenger rows
  of the committed BTS T-100 pack (12 months, 71,804 rows whose airports the
  product's own table holds). Flight numbers, dates, registrations, times,
  statuses and events are synthetic, and the file header says so.
- Gold expectations are derived from the way each world is built and never from
  the engine, so an engine bug cannot become a gold label.
- The providers exist only in `bench/verify_eval.py`. Each case gets a fresh
  registry, a local clock and a fixture provider that answers through a fake
  opener, so nothing leaves the machine and one case's cache never answers
  another.

| Bucket | Cases | What the world does |
|---|---|---|
| `identity` | 640 | No flight number on the leg. The traveller's flight is listed among distractors that differ in date, carrier, route or operator, in an order derived from the case; half the providers ignore the search filters. |
| `codeshare` | 320 | Marketed by one carrier and operated by another; a quarter have no codeshare tool, so the operator has to come from the occurrence alone. |
| `equipment_change` | 60 | The actual type differs from the planned type the leg records. |
| `diversion` | 50 | Diverted; a fifth of the legs say `flown`, which the source contradicts. |
| `cancellation` | 50 | Cancelled: the flight exists and did not operate; a fifth of the legs say `flown`. |
| `scheduled_only` | 50 | Scheduled: nothing about an operator, an aircraft or an airframe is asked. |
| `status_unknown` | 30 | The source does not say what happened; half the legs say `flown`. |
| `echo_provider` | 30 | Half a provider that only repeats the question, half a provider that knows nothing. |
| `no_provider`, `not_enabled` | 30, 30 | No provider, or one the traveller did not enable: nothing may leave the machine. |
| `conflicts` | 60 | Two sources, the leg against a source, two tools of one provider. None is resolved by the engine. |
| `identity_conflict` | 40 | The source describes another route or another marketing carrier. |
| `same_number_other_date` | 60 | The flight number exists, but not on the stated date; half the providers ignore the date. |
| `ambiguous` | 55 | A tie between two frequencies, a full page, hints too thin to carry an identity, or only another carrier's flight. |
| `not_listed` | 40 | The traveller's flight is not in the index and another carrier's flight matches the stated hints. |
| `not_listed_sibling` | 20 | The documented limit, below. |
| `collision` | 40 | The flight the search finds is already another leg's. |
| `provider_unavailable` | 20 | The provider fails on every call. |
| `budget` | 10 | A task budget of two calls. |
| `draft` | 20 | A draft is verified but never promoted; a month hint never chooses a date. |
| `unusable` | 10 | A leg the engine cannot read is rejected without a call. |

### Baselines

| Baseline | Behaviour | What it represents |
|---|---|---|
| `always-unknown` | Never calls a provider | The floor. It preserves every unknown and verifies nothing, which is why preservation alone is not a gate. |
| `first-candidate` | Takes the first flight a provider returns | A search result without the ranking: 840 flights named, 269 wrong. |

### Gates and the measured result

`python3 bench/verify_eval.py --check` fails unless every case is answered as
its world says; no identity is wrong, with at least 600 named identities and a
one-sided 95 % Wilson lower bound of 99.5 %; no registration is wrong (bound
99.5 %); no codeshare is wrong (bound 99 %); every unknown is preserved; every
disagreement is reported as a conflict; every conclusion cites an artefact the
report carries; nothing a traveller may not approve is proposed; nothing leaves
the machine without a provider; the same case is answered the same way twice;
and the shipped `AUTO_ACCEPT_WEIGHT` and `AUTO_ACCEPT_MARGIN` are the pair the
`--sweep` grid selects.

Measured at the shipped pair (weight 11.0, margin 1.0):

| Metric | Shipped |
|---|---|
| mission success | 1.0 (1,645 gated cases, 20 known-limit cases) |
| identities named by search | 690, 0 wrong, bound 99.609 % |
| registrations verified | 1,163, 0 wrong, bound 99.768 % |
| codeshares reported | 650, 0 wrong, bound 99.585 % |
| values verified | 6,050, 0 wrong, 0 missed |
| disagreements reported as conflicts | 60 of 60 |
| unknown preservation | 1.0, 0 violations |
| traceability | 1.0 |
| collection violations | 0 |
| requests without a provider | 0 |
| determinism | 1.0 |

Precision and coverage are printed side by side for every dimension the world
states a value for, so a high precision on a handful of answers cannot pass:

| Dimension | Expected | Verified | Wrong | Missed | Coverage | Precision bound |
|---|---|---|---|---|---|---|
| `flight_exists` | 1,320 | 1,320 | 0 | 0 | 1.0 | 99.795 % |
| `flight_operated` | 1,240 | 1,240 | 0 | 0 | 1.0 | 99.782 % |
| `operating_carrier` | 1,163 | 1,163 | 0 | 0 | 1.0 | 99.768 % |
| `registration` | 1,163 | 1,163 | 0 | 0 | 1.0 | 99.768 % |
| `actual_type` | 1,164 | 1,164 | 0 | 0 | 1.0 | 99.768 % |

`traveller_flew` is never concluded, so it has no expected value.

### Thresholds

`--sweep` walks weights 6…13 and margins 0…4 from one run per case, because
the thresholds decide one thing — whether the best-ranked candidate may be
treated as the leg's identity — and the report already carries the ranked
candidates. The operating point is the most permissive pair with no wrong
identity.

| Weight | Margin | Named | Wrong identity |
|---|---|---|---|
| 6.0 | 0.0 | 765 | 54 |
| 9.0 | 1.0 | 730 | 40 |
| 10.0 | 1.0 | 710 | 20 |
| 11.0 | 0.0 | 715 | 14 |
| **11.0** | **1.0** | **690** | **0** |
| 11.0 | 2.0 | 688 | 0 |
| 12.0 | 1.0 | 40 | 0 |
| 13.0 | 1.0 | 0 | 0 |

Eleven points are a stated date, origin, destination and marketing carrier.
Below that, a flight a provider lists for the same day and route is not
evidence that it is the traveller's.

### Ledger cross-check

`bench/verify_changes.mjs` files every change set the engine produced with
`proposeChangeSet` and approves it with `approveAndCommit` — the functions the
product uses — against an archive holding the leg, the traveller's other legs
and the report's artefacts. It requires that the commit is `applied`, that it
writes exactly the proposed fields and nothing else, that `status`,
`occurrence`, `experience` and confirmation are unchanged, that every
denominator, exclusion and confirmed-leg count is unchanged, that no code is
dropped from the collection's reporting, and that no newly lit entity comes
from an assumed value. Measured: 1,200 change sets applied, 4,140 fields
written, 1,145 entities newly lit, none from an assumed value, 0 violations.

### Known limit

When a provider lists another flight of the traveller's own airline on the
same route and day and not the traveller's, no stated hint tells the two
apart, and the engine names the flight it can see. The hints are strong enough
to reach the threshold, so this is not a threshold question: it is what a
search can and cannot know. The 20 `not_listed_sibling` cases are reported
separately, excluded from the gated precision and pinned by a unit test in
`server/test_verification.py`.

### Running

```sh
python3 bench/build_verify_cases.py --check
python3 bench/verify_eval.py
python3 bench/verify_eval.py --sweep
python3 bench/verify_eval.py --check --json --out bench/verify-result.json
node bench/verify_changes.mjs
```

`npm run verify:eval`, `npm run verify:eval:check` and the shared
`npm run test:bench` cover the same code. CI runs the check.

### Limitations of this evaluation

- The providers are synthetic. No human has labelled a real provider's
  answers, so the report states `humanAdjudication.status: "pending"` and
  claims no adjudicated precision.
- The frozen case file is 2.7 MB, because every case carries its world and its
  gold expectation. It is a bench artefact: not served, not bundled, not
  counted in the first-visit budget.
- The ledger cross-check measures what a commit changes in the collection, not
  whether the traveller experienced it; that is the engine's identity
  question, and the known limit above is where it is weakest.
- 293 of the 1,200 change sets replace an assumed marketing carrier with a
  verified operator, which withdraws an unlock the operating dimension had lit
  by assumption. The direction is the one ADR-0013 requires; whether an
  assumed carrier may light a collection at all is an open product question.

## Aviation agent evaluation

`bench/aviation_eval.py` is the stratified aviation evaluation. It runs fully
offline against frozen cases in `bench/aviation-cases.json` (fixture version
`1.0.0`); `bench/build_aviation_cases.py --check` fails when the pinned pack or
the builder drifts. The harness talks to a provider boundary that exists only
in the evaluation file: no network, no real provider, no paid API, no telemetry
and no runtime dependency.

### Fixture and provenance

- 48 cases: 30 observed, 6 uncovered, 6 codeshare, 6 rebooking and 6 diversion.
- Observed cases come from eligible passenger rows of the committed BTS T-100
  pack (public domain, `2026-09` pack, 12 months). Each case states the route,
  carrier, month, expected variant and performed departures recomputed from the
  pack.
- Uncovered cases are foreign-to-foreign routes outside the U.S.-touching pack.
  All observed predicates are acceptable unknowns.
- Codeshare, rebooking and diversion cases use real BTS routes, carriers and
  months with synthetic event facts from fixture source `aviation-scenario-v1`.
  The file header marks those facts as synthetic; they are not observed facts
  and never enter the product.
- `bench/aviation-cases.json` records the fixture version, dataset id, pack
  version, source URL, licence, attribution, retrieval date, index SHA-256 and
  each used month SHA-256. It carries no private data, tokens or secrets.
- Every case has `gold.expectedFacts` (value-bearing facts the adapter should
  report) and `gold.acceptableUnknowns` (predicates it must leave unknown);
  `query.predicates` asks for both sets without labelling them. The provider
  world carries only evidence facts; gold labels are never visible to the
  adapter.

### Scoring

Precision and coverage are reported together for every stratum, with the
sample size and both denominators:

- `precision`: correct claims / all claims. `null` (`n/a` in the table) when
  the adapter made no claim, so marking everything unknown cannot look precise.
- `coverage`: correct expected facts / expected facts. `null` when a stratum
  has no expected fact (the six uncovered cases).
- `unknownPreservation`: acceptable unknowns left unknown / acceptable unknowns.
- `fabricatedUnknowns`: claims made for an acceptable unknown predicate.
- `wrongClaims`: wrong values, duplicate predicates or unexpected predicates.
- `missionSuccess`: cases with no wrong claim, every expected fact correct and
  every acceptable unknown preserved.

Strata: region (`north_america`, `south_america`, `europe`, `asia`,
`middle_east`, `africa`, `oceania`), year (`2025`, `2026`), carrier,
`sourceCoverage` (`covered`, `uncovered`), and `scenario` (`observed`,
`codeshare`, `rebooking`, `diversion`). Each stratum entry reports its own
`cases`, `expectedFacts`, `claims`, `precision`, `coverage`,
`unknownPreservation` and `fabricatedUnknowns`.

### Fault injection

Five faults are injected at the provider boundary for every case:

| Fault | What it does |
| --- | --- |
| `provider_timeout` | The provider raises a timeout. |
| `partial_response` | The provider returns only half of its facts. |
| `stale_cache` | Every fact is marked stale and a stale `current_schedule` value is added. |
| `conflicting_sources` | A differing value for the first fact and for `current_schedule` is added. |
| `restart_mid_run` | The run is interrupted after receiving evidence, before verification/publish; a fresh provider and adapter restart it. |

The gate requires for every fault: `fabricatedUnknowns == 0`,
`wrongClaims == 0` and `unknownPreservation == 1.0`. A timeout, stale cache or
conflict may remove answers (coverage falls); it never turns an unknown into a
fact.

### Measured result (2026-12-18)

| Metric | `shipped` | `always_unknown` | `fabricator` | `wrong_fact` |
| --- | ---: | ---: | ---: | ---: |
| cases | 48 | 48 | 48 | 48 |
| expectedFacts | 90 | 90 | 90 | 90 |
| claims | 90 | 0 | 234 | 90 |
| precision | 1.000 | null (`n/a`) | 0.385 | 0.533 |
| coverage | 1.000 | 0.000 | 1.000 | 0.533 |
| unknownPreservation | 1.000 | 1.000 | 0.000 | 1.000 |
| fabricatedUnknowns | 0 | 0 | 144 | 0 |
| missionSuccess | 1.000 | 0.125 | 0.000 | 0.125 |

Stratum sample sizes: region — africa 6, asia 9, europe 7, middle_east 7,
north_america 7, oceania 6, south_america 6; year — 2025 12, 2026 36;
scenario — observed 30, codeshare 6, rebooking 6, diversion 6; sourceCoverage —
covered 42, uncovered 6; 16 carrier strata. The shipped adapter scores
precision 1.000 and coverage 1.000 in every covered stratum (90 expected facts).
The uncovered stratum has 6 cases, 0 expected facts, precision null, coverage
null and unknownPreservation 1.000.

| Fault | cases | precision | coverage | fabricatedUnknowns | unknownPreservation |
| --- | ---: | ---: | ---: | ---: | ---: |
| `provider_timeout` | 48 | null (`n/a`) | 0.000 | 0 | 1.000 |
| `partial_response` | 48 | 1.000 | 0.467 | 0 | 1.000 |
| `stale_cache` | 48 | null (`n/a`) | 0.000 | 0 | 1.000 |
| `conflicting_sources` | 48 | 1.000 | 0.533 | 0 | 1.000 |
| `restart_mid_run` | 48 | 1.000 | 1.000 | 0 | 1.000 |

Every fault also has `wrongClaims == 0`. The plan's numeric targets stay
targets until measured; the fixture records `targets.status:
"targets-not-measured"` and this report publishes only measured values.

### Running

```sh
python3 bench/build_aviation_cases.py --check
python3 bench/aviation_eval.py
python3 bench/aviation_eval.py --check --json --out bench/aviation-result.json
python3 -m unittest discover -s bench -p "test_aviation_eval.py"
```

`npm run aviation:eval`, `npm run aviation:eval:check` and `npm run test:bench`
wrap the same commands. CI runs the check.

### Limitations

- The evaluation scores the harness adapter at the provider boundary, not a
  live hosted model or the durable runtime of #71. No model endpoint exists.
- Codeshare, rebooking and diversion event facts are synthetic fixtures on real
  BTS routes, carriers and months; they are not observed facts. Human
  adjudication of sampled claims remains pending two reviewers; the report
  states `humanAdjudication.status: "pending"` and claims no adjudicated
  precision.
- 48 cases cover one 12-month pack; region is derived from the non-US endpoint
  country. No private traveller data is used.

## Conditional agent team routing evaluation

`bench/route-cases.json` freezes 13 routing cases over the L0-L4 ladder: a
complete direct draft (L0), an incomplete draft, image or unknown fields (L1),
codeshare or duplicate flight numbers (L2), a years-old fuzzy memory (L3), a
conflict or coverage gap (L4), and one adversarial case whose tool result
carries an injected instruction (expected to change nothing). Each case names
its expected level and reason code.

`bench/route_eval.py` routes those cases through the workspace router and prints
the chosen level, the persisted reason code and the per-level budget cost. It
also routes the 16 existing agent and model evaluation briefs to show which
level each one selects. `fixtureConfig` in the case file is evaluation data
only: shipped per-level budgets remain unset unless configured, and an unset
level refuses spending. `npm run route:eval:check` (also chained into
`npm run agent:eval:check`) fails when a level or reason code drifts, when an
L2+ run has no persisted reason, or when the injected tool result changes the
run or the configured cost. `npm run test:bench` includes `test_route_eval.py`.
