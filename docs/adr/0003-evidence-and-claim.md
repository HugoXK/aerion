# ADR-0003 · Evidence and claim model

Status: accepted
Date: 2026-12-10

## Context

The current evidence object is `{ claim, url, at, status }` with `status` in `pending | user-verified` (`src/core.mjs:48-54`). It cannot express who asserted a fact, when it was true, whether it is stale, whether two sources disagree, or whether the system or the user confirmed it.

Because the product's credibility rests on traceability, the evidence model is a core contract, not a feature detail.

## Decision

A claim is an immutable assertion with a verdict and a source. Generation and verification are separate stages.

### Verdict taxonomy

| Verdict | Meaning | Who can set it |
|---|---|---|
| `user_confirmed` | The user asserts it about their own experience | User action only |
| `source_verified` | A stored dataset row or a cited source directly supports it | Verifier only |
| `historical` | True for a past window, not current | Verifier |
| `inferred` | Derived, awaiting evidence | Planner only |
| `unsupported` | No supporting source could be found | Verifier |
| `stale` | Was supported, but is past `staleAfter` | Automatic |
| `conflicted` | Two credible sources disagree | Verifier |
| `unknown` | Not determined | Default |

### Fields

`subject`, `predicate`, `value`, `verdict`, `source{kind,id,url}`, `retrievedAt`, `observedAt?`, `validFrom?`, `validTo?`, `contentSha256?`, `staleAfter?`, `confidence`, `supersedes?`, `conflictGroup?`.

### Rules

1. **Independence.** The verifier is not the generator. It re-derives the claim from stored data or the cited source; it never reuses the generator's reasoning.
2. **No fake precision.** `confidence` is a small ordered set (`high | medium | low`) derived from source kind and corroboration. No percentages.
3. **Immutability + supersession.** A changed fact creates a new claim with `supersedes`; the old claim is retained with `supersededBy`.
4. **Conflicts are visible.** Same `subject` + `predicate` with different values and credible sources produce `conflicted`, grouped by `conflictGroup`. The system never picks a hidden winner.
5. **Staleness is automatic.** `staleAfter` is derived from the dataset's `refreshCadence`; expiry flips the verdict without a code change.
6. **Hard constraints require evidence.** A hard constraint with verdict `unknown`, `unsupported`, `stale`, or `conflicted` makes a candidate `ineligible`.
7. **Cite the version.** `source_verified` requires `datasetId + datasetVersion + contentSha256`, or `user_supplied` with a URL and retrieval time.

## Consequences

- Candidate cards must render verdict and source; there is no "plain fact" path.
- The UI needs a first-class `conflicted` state, which is unusual and valuable.
- Benchmarks can score evidence precision directly.
- Some questions will return `unknown` more often. That is the intended behaviour, not a defect.

## Alternatives considered

| Option | Why rejected |
|---|---|
| Boolean `verified` | Cannot represent stale, conflict, or window |
| Percentage confidence | Fabricated precision with no calibration data |
| Let the generator self-verify | Reproduces the failure mode the product exists to avoid |
| Silent conflict resolution (latest wins) | Hides disagreement and destroys trust |

## Revisit trigger

Re-open if calibrated confidence becomes measurable with a large adjudicated corpus. Even then, the verdict taxonomy stays.

## Implementation note (PR-14)

`server/mission.py` now implements the claim boundary for the deterministic path: `build_claims` emits only `historical` or `unknown` claims, `verify_claim` re-checks a claim against the cited stored dataset and returns `verified`, `unsupported`, `unknown` or `stale`, `detect_conflicts` marks same-subject/same-predicate disagreement as `conflicted`, and `candidate_verdict` keeps any candidate with an unknown hard constraint out of the eligible set. `confidence` and `supersedes` remain declared fields without a producer yet; they are not rendered until a source can set them.
