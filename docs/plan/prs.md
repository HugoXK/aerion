# PR plan

17 focused PRs. Each is single-concern and independently reviewable. Data adapters are isolated so that licence review cannot block unrelated code.

If review capacity is constrained, batch `10 + 11` and `12 + 13`; do not batch anything in M0, because the contracts gate everything after them.

## 1. Stack overview

```
main
 ├─ PR-01 docs/v1-plan ──────────────── 001, 002
 │   ├─ PR-02 spike/stack ───────────── 003
 │   │   ├─ PR-03 feat/contracts ────── 004
 │   │   │   ├─ PR-05 feat/ledger-v2 ── 010
 │   │   │   │   └─ PR-06 feat/import-v2 ── 011
 │   │   │   ├─ PR-08 feat/collection-discovery ── 013, 014
 │   │   │   │   └─ PR-09 feat/profile-v1 ── 015
 │   │   │   ├─ PR-10 feat/data-registry ── 020, 021, 022
 │   │   │   │   ├─ PR-11 feat/wikidata-crosswalk ── 023, 024
 │   │   │   │   │   ├─ PR-12 data/bts-t100 ── 025
 │   │   │   │   │   └─ PR-13 data/tw-schedule ── 026
 │   │   │   └─ PR-14 feat/mission-runtime ── 030, 031, 032  (needs 8, 12, 13)
 │   │   └─ PR-04 feat/design-system ── 005
 │   │       └─ PR-07 feat/atlas-v1 ─── 012
 │   │           └─ PR-15 feat/agent-ui ── 033 (needs 7, 14)
 └─ PR-16 feat/hardening ── 040, 041, 042
     └─ PR-17 release/ops-bench ── 043, 044, 045
```

## 2. PR detail

### PR-01 · `docs/v1-plan`
- **Base:** `main` · **Closes:** AER-001, AER-002
- **Changes:** `docs/AUDIT.md`, `docs/DATA_FEASIBILITY.md`, `docs/plan/*`, `docs/adr/0001..0004` (proposed), `.github/ISSUE_TEMPLATE/*`, `.github/PULL_REQUEST_TEMPLATE.md`, `scripts/plan/file-issues.mjs`.
- **Evidence:** `node scripts/plan/file-issues.mjs --dry-run` output; `docs/AUDIT.md` reproduction commands.
- **Review focus:** Is every audit claim reproducible? Is anything overstated?
- **Rollback:** revert; no runtime impact.

### PR-02 · `spike/stack`
- **Base:** PR-01 · **Closes:** AER-003
- **Changes:** throwaway spike branches linked from `docs/adr/0001-frontend-and-runtime.md`; the ADR itself.
- **Evidence:** the measured comparison table and the shared interaction script result.
- **Review focus:** Is the decision based on measurement, and does it state a migration boundary?
- **Rollback:** delete the spike branches; keep the ADR.

### PR-03 · `feat/contracts`
- **Base:** PR-02 · **Closes:** AER-004
- **Changes:** `schema/*.json`, generated validators, `migrations/`, boot migration hook.
- **Evidence:** differential JS/Python fixture corpus; property test; v1 archive migration test.
- **Review focus:** One source of truth; no hidden logic in generated code.
- **Rollback:** keep the v1 reader; disable migration.

### PR-04 · `feat/design-system`
- **Base:** PR-02 · **Closes:** AER-005
- **Changes:** `design/tokens.json`, generated CSS variables, component gallery, axe / visual / perf CI jobs.
- **Evidence:** gallery screenshots at four viewports in both themes; axe report; a deliberate token mutation tripping the visual gate.
- **Review focus:** Colour is never the only encoding; tokens cover motion and focus.
- **Rollback:** gates advisory for one release.

### PR-05 · `feat/ledger-v2`
- **Base:** PR-03 · **Closes:** AER-010
- **Changes:** record schema, reconciliation, revision audit, privacy boundary.
- **Evidence:** reconciliation matrix; v1→v2 round-trip; privacy marker test.
- **Review focus:** No silent duplicate on re-import; private fields stay private.
- **Rollback:** migration is forward-only; keep a read-only v1 path.

### PR-06 · `feat/import-v2`
- **Base:** PR-05 · **Closes:** AER-011
- **Changes:** adapter registry, mapping UI, dry-run diff, transactional apply, rollback.
- **Evidence:** golden fixtures per adapter; fault injection; 10k-row benchmark.
- **Review focus:** Dry-run counts equal applied counts; zero silent drops.
- **Rollback:** one-click restore to the prior revision.

### PR-07 · `feat/atlas-v1`
- **Base:** PR-04 · **Closes:** AER-012
- **Changes:** map engine integration, layers, selection model, list equivalent, camera restore, clustering.
- **Evidence:** 5k-flight performance run; antimeridian fixtures; keyboard journey; colour-blind screenshot.
- **Review focus:** Map and list are equivalent; honesty notice present.
- **Rollback:** SVG path behind a feature flag.

### PR-08 · `feat/collection-discovery`
- **Base:** PR-03 · **Closes:** AER-013, AER-014
- **Changes:** taxonomy datasets, four states, completion, gaps, firsts, passport, rarity.
- **Evidence:** completion arithmetic fixtures; rarity threshold boundaries; determinism snapshot.
- **Review focus:** Denominators are explicit; `excluded` has a reason; no "globally rare" copy.
- **Rollback:** pin the previous taxonomy version.

### PR-09 · `feat/profile-v1`
- **Base:** PR-08 · **Closes:** AER-015
- **Changes:** snapshot DTO, shared renderer, publish/revoke, widget validation.
- **Evidence:** preview-equals-publish byte test; privacy fuzz; revocation test.
- **Review focus:** Allow-list, immutable snapshot, no ledger rows.
- **Rollback:** revoke the snapshot.

### PR-10 · `feat/data-registry`
- **Base:** PR-03 · **Closes:** AER-020, AER-021, AER-022
- **Changes:** manifest schema, `data:verify`, freshness report, attribution, OurAirports diffing, coverage API and page.
- **Evidence:** manifest fixtures; diff report; coverage matrix snapshot; accessibility of the matrix.
- **Review focus:** Every cell has a code; no coverage claim without a dataset.
- **Rollback:** manifests are additive; remove a dataset and its cells flip.

### PR-11 · `feat/wikidata-crosswalk`
- **Base:** PR-10 · **Closes:** AER-023, AER-024
- **Changes:** Wikidata extract with pinned query and hash; aliases; equipment crosswalk; resolution report.
- **Evidence:** reproducibility hash check; resolution report with mapped/ambiguous/unmapped counts.
- **Review focus:** Ambiguity never resolves to a concrete variant.
- **Rollback:** pin the previous dataset version.

### PR-12 · `data/bts-t100`
- **Base:** PR-11 · **Closes:** AER-025
- **Changes:** BTS adapter, observation records, query API, month display.
- **Evidence:** foreign-to-foreign exclusion test; idempotency; query tests; attribution.
- **Review focus:** Observations are never labelled current; month is mandatory.
- **Rollback:** delete the dataset version; UI shows `not covered`.

### PR-13 · `data/tw-schedule`
- **Base:** PR-11 · **Closes:** AER-026
- **Changes:** Taiwan CAA adapter, schedule windows, weekday semantics, date-drift check.
- **Evidence:** in-window / out-of-window / cross-strait fixtures; drift fixture.
- **Review focus:** Expired windows are never shown as current.
- **Rollback:** delete the dataset version.

### PR-14 · `feat/mission-runtime`
- **Base:** PR-08 (+ PR-12, PR-13) · **Closes:** AER-030, AER-031, AER-032
- **Changes:** Mission DSL, intent compiler, tool registry, coverage-aware planner, evidence and verifier, constraint solver.
- **Evidence:** golden DSL snapshots; coverage fixture plan selection; adversarial evidence corpus; unknown-hard-constraint test.
- **Review focus:** The planner refuses uncovered paths; the verifier is independent; budgets are hard.
- **Rollback:** feature flag off returns to the deterministic distance worker.

### PR-15 · `feat/agent-ui`
- **Base:** PR-07 + PR-14 · **Closes:** AER-033
- **Changes:** `AgentResult` schema, workspace tabs (plan / candidates / constraints / evidence / unresolved), map layer binding.
- **Evidence:** contract test with a golden result; invalid result error state; unknown-vs-violated UI test.
- **Review focus:** No prose parsing; every fact links to a claim.
- **Rollback:** previous renderer behind a flag.

### PR-16 · `feat/hardening`
- **Base:** PR-15 · **Closes:** AER-040, AER-041, AER-042
- **Changes:** threat model, SSRF-safe fetcher, output encoding, i18n catalogue, a11y and dark mode, perf budgets.
- **Evidence:** SSRF/XSS corpora; axe at four viewports; locale snapshots; 5k/10k benchmarks; bundle budget.
- **Review focus:** Allow-list fetcher; no hardcoded strings; contrast in both themes.
- **Rollback:** individual gates can be advisory for one release, never removed.

### PR-17 · `release/ops-bench`
- **Base:** PR-16 · **Closes:** AER-043, AER-044, AER-045
- **Changes:** container, migrations at boot, health/readiness, restore drill, AviationBench runner and report, release report, risk register.
- **Evidence:** clean-environment deploy log; restore drill output; four-baseline bench table; go/no-go record.
- **Review focus:** Commands and SHAs, not adjectives; every waiver listed.
- **Rollback:** redeploy the previous image; the report records the downgrade caveat.

## 3. Merge order and parallelism

| Wave | PRs | Why |
|---|---|---|
| 1 | 01 | Everything depends on the audit and governance |
| 2 | 02 | The stack decision gates UI and contracts |
| 3 | 03, 04 | Contracts and design system in parallel |
| 4 | 05, 08, 10 | Ledger, collection, and data registry in parallel |
| 5 | 06, 09, 11 | Import, profile, wikidata in parallel |
| 6 | 07, 12, 13 | Atlas and the two data adapters in parallel |
| 7 | 14 | Agent runtime, needs data and taxonomy |
| 8 | 15 | Agent UI, needs map and runtime |
| 9 | 16 | Hardening across the final surfaces |
| 10 | 17 | Release gate |

## 4. Review gates

Every PR must pass:

- [ ] The linked issue's acceptance criteria, each with evidence.
- [ ] `npm test`, `npm run test:service`, `npm run build`, `npm run test:browser`, `npm run test:workspace`.
- [ ] No regression of `docs/AUDIT.md` §3 invariants.
- [ ] Data PRs include manifest, licence, attribution, checksum, and freshness.
- [ ] UI PRs include the five states and screenshots.
- [ ] No secret, personal ledger, or `.tmp` artefact.

## 5. What is deliberately not a PR here

- Creating the remote issues: an operator action via `scripts/plan/file-issues.mjs`.
- Proactive monitoring, local model gateway, ADS-B bulk, 3D globe: v1.1+.
- Any change to `.github/workflows/` beyond adding jobs inside the existing file, and only with maintainer approval.

## 6. Product reset R0

After PR-12, a review found several integrity gaps that did not justify a rewrite. R0 (`fix/product-integrity`) is a single deep-polish PR with no new data source and no new dependency.

- **Scope:** one shared definition of confirmed flight, airline experience and equipment change; catalogue reads real fields and separates confirmed from pending; ledger keeps planned/actual aircraft and does not silently infer status; research targets are stored and matched against committed BTS observations; review is evidence-gated by confirmed status, date, airport, aircraft and airline; public profile gains a real local publish/revoke endpoint; navigation collapses to five primary destinations plus four utilities.
- **Non-goals:** new live tracking, paid data, LLM inference, schema version bump, or a visual redesign.
- **Evidence:** `npm test` 132/132, `npm run test:service` 22/22, both browser journeys, `test:design`, `data:check`, `observations:verify/check`, `entities:verify/check`, `schema:check`, `taxonomy:check`, `tokens:check` and `build`.
- **Rollback:** revert the merge commit; the database schema adds only an unused-on-revert `profile` table, and no committed data pack changes.
