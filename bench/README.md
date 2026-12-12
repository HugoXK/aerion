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
