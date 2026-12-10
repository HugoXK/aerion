# M0 — Foundation and contracts

Outcome: the repository has an evidence-based baseline, durable decisions, one domain contract, a migration path, and quality gates that make every later PR verifiable.

## AER-001 · Repository audit and evidence matrix
<!-- meta
milestone: M0
labels: type/audit, area/platform, P0
deps: none
pr: 1
-->

### Context

`docs/ROADMAP.md:3` and `docs/VERIFY.md:10` make claims about issues, PRs, tests, and CI outcomes. Those claims are not reproducible from the repository, and `docs/VERIFY.md` mixes verified results with statements that could not be checked. A v1.0 programme needs a baseline where every "done" has a command behind it.

### Scope

- Produce `docs/AUDIT.md` with a Done / Partial / Missing / Blocked matrix, each row citing file and line.
- Record the exact commit, branch, remote, and test counts.
- Separate "verified in this environment" from "claimed but unverified" (remote issues, PR #5, CI status).
- List the invariants that later PRs must not regress.

### Out of scope

- Fixing anything found. This issue only establishes truth.
- Re-auditing the upstream homepage; only the references already used by this repo.

### Acceptance criteria

- [ ] Every capability row cites a file and line range.
- [ ] Every "pass" cites a command that was actually run in this checkout.
- [ ] Items that cannot be checked offline are marked `Blocked` with the reason.
- [ ] The invariants section lists at least the eight guarantees already tested.
- [ ] `docs/ROADMAP.md` links to `docs/AUDIT.md` and drops unverifiable completion language.

### Test plan

- Re-run the reproduction commands in `docs/AUDIT.md` §5 from a clean shell; outputs must match the recorded counts.

### Risks and rollback

Low risk, documentation only. Rollback: revert the commit. The risk of *not* doing this is that every later estimate is built on unverified claims.

---

## AER-002 · Delivery governance, templates, and backlog filing
<!-- meta
milestone: M0
labels: type/feature, area/platform, P0
deps: AER-001
pr: 1
-->

### Context

There is no issue or PR template, no label taxonomy, no Definition of Ready/Done, and no way to file the backlog reproducibly. With a 26-issue programme, ad-hoc issues become the coordination bottleneck.

### Scope

- `docs/plan/README.md`: labels, milestones, DoR, DoD, branch and stack rules, honesty rule.
- `.github/ISSUE_TEMPLATE/{bug,feature,data-source,spike}.yml`.
- `.github/PULL_REQUEST_TEMPLATE.md`.
- `scripts/plan/file-issues.mjs`: parses `docs/plan/issues/*.md`, files via `gh`, idempotent on exact title, `--dry-run` by default.

### Out of scope

- Creating the issues on the remote. That is an operator action, run with explicit authorisation.
- Modifying `.github/workflows/`.

### Acceptance criteria

- [ ] `node scripts/plan/file-issues.mjs --dry-run` prints every issue with milestone and labels and exits 0.
- [ ] Running twice against a repo that already has one of the titles creates zero duplicates.
- [ ] The script fails loudly if a `meta` block is missing or malformed.
- [ ] Templates require evidence (command output, screenshot, or link) and a rollback section.

### Test plan

- Unit test the parser against a fixture with a missing `meta` block and a malformed label line.
- Dry-run against the real backlog in CI.

### Risks and rollback

The script writes to GitHub. Mitigation: dry-run default, explicit `--repo`, idempotent title check. Rollback: close the created issues; the script never edits or deletes.

---

## AER-003 · ADR: frontend and runtime stack, with a real spike
<!-- meta
milestone: M0
labels: type/adr, area/ui, P0
deps: AER-001
pr: 2
-->

### Context

The current app is vanilla ESM with hand-built DOM (`src/workspace.mjs:71-111`). A v1.0 product needs a map engine, a state model, and a component contract. The brief from the product side recommends React + Vite + MapLibre; the repository's own principle is "do not rewrite what works". Both cannot be assumed.

### Scope

- Build one vertical spike: Atlas selection ↔ candidate list ↔ evidence drawer, implemented twice — once in the current stack, once in the candidate stack.
- Measure: component count, state-consistency defects, lines of glue code, test effort, bundle size, first interaction latency.
- Decide with `docs/adr/0001-frontend-and-runtime.md`, including what is kept from the current code.
- Decide whether the Python service stays the source of truth.

### Out of scope

- Migrating any production view.
- Choosing a component library before the spike result.

### Acceptance criteria

- [ ] The spike exists on a throwaway branch and is linked from the ADR.
- [ ] The ADR records the measured comparison, not opinions.
- [ ] The ADR states the migration boundary: which modules move, which stay, and in what order.
- [ ] The ADR states the exit condition for the old stack.

### Test plan

- Both spikes must pass the same interaction script: select a candidate, open its evidence, change a filter, restore the selection.

### Risks and rollback

A spike can be discarded by design. The risk is choosing a stack that makes the map and the agent UI unmaintainable; the spike is the cheapest way to find out.

---

## AER-004 · Domain contracts v1 and schema migrations
<!-- meta
milestone: M0
labels: type/feature, area/ledger, area/platform, P0
deps: AER-003
pr: 3
-->

### Context

The archive schema is validated twice — in JS (`src/core.mjs:5-15,60-63`) and in Python (`server/service.py:29-51`) — with no shared source. `version` is a hard gate, so any v2 archive is rejected (`src/core.mjs:60`). Every later feature (status, carrier split, evidence, missions) needs a forward path.

### Scope

- Define JSON Schema for `Archive`, `FlightRecord`, `Mission`, `EvidenceClaim`, `AgentResult`.
- Generate runtime validators for JS and Python from the schema; delete the hand-written duplicates.
- Add `migrations/` with `v1 -> v2 -> ...`, each idempotent and reversible where possible.
- `schema_version` table becomes authoritative; boot runs pending migrations.
- Reject unknown *future* versions with a clear error and a link to the migration guide.

### Out of scope

- The actual v2 fields; those land in AER-010.
- A database engine change.

### Acceptance criteria

- [ ] A schema change requires editing exactly one file; CI fails if generated validators drift.
- [ ] `v1` archives load, migrate, and pass the same invariants as `src/core.mjs` today.
- [ ] A `v3` archive on a `v2` build fails with a typed error, not a crash.
- [ ] Migration tests cover: empty archive, 50k flights, duplicate ids, invalid airport, unknown version.
- [ ] Python and JS accept and reject the same fixture corpus (shared `test/fixtures/contracts/`).

### Test plan

- Property test: generate random valid archives, migrate `v1 -> latest`, validate, compare normalised output.
- Differential test: the same corpus through the JS and Python validators must agree.

### Risks and rollback

Generated code can hide logic. Mitigation: keep the generator small, commit the generated output, and review it. Rollback: keep a `v1` reader that bypasses migration for one release.

---

## AER-005 · Design system v1 and CI quality gates
<!-- meta
milestone: M0
labels: type/feature, area/ui, P0
deps: AER-003
pr: 4
-->

### Context

Tokens are nine colours and a font stack (`src/style.css:1`), with a dark override (`:6`). There are no motion, elevation, or data-viz tokens, no component contract, and no automated accessibility, visual, or performance gate. The provided UI RFC and prototype define a richer system that must be encoded, not copied by hand.

### Scope

- `design/tokens.json` as the single source; build CSS variables from it.
- Token groups: colour, typography (including CJK), spacing, radius, elevation, motion, focus, map (ocean, label halo, layer colours), data-viz.
- Decide and document status encoding that is not colour-only (icon + text + stroke pattern).
- Component contract for ~30 components with `props / state / variant / a11y notes`.
- A static gallery page listing every component and state, rendered in CI.
- CI jobs: axe on every page, visual regression on the gallery and the five main pages, a performance budget check.

### Out of scope

- Building every production page with the new components; that happens per milestone.
- A full Storybook dependency if the static gallery is sufficient.

### Acceptance criteria

- [ ] No raw hex colour remains in page CSS; all colours resolve to tokens.
- [ ] Status is distinguishable in greyscale and with `prefers-reduced-motion`.
- [ ] Every component in the gallery renders loading / empty / error states.
- [ ] axe reports zero violations on the five main pages at 390, 768, 1024, 1440.
- [ ] Visual regression fails on an intentional 1px token change and passes on an unrelated text edit.
- [ ] Performance budget fails the build when exceeded.

### Test plan

- `npm run test:a11y`, `npm run test:visual`, `npm run test:perf` added to CI.
- A deliberate token mutation test proves the visual gate is not a no-op.

### Risks and rollback

Visual regression is flaky across OS and font rendering. Mitigation: run in a pinned container, pin fonts, and set a perceptual diff threshold. Rollback: gate can be advisory for one release, never removed.
