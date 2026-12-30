# Delivery governance

How Aerion turns the plan in this directory into shipped, verifiable work.

## 0. Precedence

When two documents disagree, the higher row wins. A lower document may not
contradict a higher one; when it does, the higher one is amended in the same
pull request.

| # | What | Where | Why it wins |
|---|---|---|---|
| 1 | A contract a gate enforces | `schema/`, `design/*.json`, `data/` manifests | The machine is the judge: `npm test` and the `*:check` scripts fail on drift |
| 2 | An accepted decision of record | `docs/adr/*.md` | A decision the machine cannot check; dated, with a revisit trigger |
| 3 | What was measured | `docs/VERIFY.md` | It names the commands, the date and what is still open |
| 4 | Meaning and intent | `docs/PRODUCT.md`, `docs/ARCHITECTURE.md`, `docs/DESIGN.md`, `docs/BRAND.md`, `docs/DATA.md`, `docs/THREAT_MODEL.md`, `docs/DEPLOY.md`, `docs/METRICS.md`, `docs/SLO.md`, `docs/WORKSPACE.md`, `docs/MIGRATIONS.md` | What the product is for and how it is built |
| 5 | What is planned | `docs/ROADMAP.md`, `docs/plan/*` | Not a statement about today |
| 6 | Dated snapshots | `docs/AUDIT.md`, `docs/DATA_FEASIBILITY.md`, `docs/plan/release-report.md` | True on the date they name, never current |

Every top-level document in `docs/` opens with a `Status:` line that says
whether it is current for the release in `package.json` or a snapshot dated
`YYYY-MM-DD`, and links back to this section. `test/docs.test.mjs` fails when a
document has no status line, when a current document names an older release,
when a snapshot is dated in the future, or when a status line does not link
here.

## 1. Artefacts

| File | Purpose |
|---|---|
| `v1-scope.md` | What v1.0 is and is not; success metrics; kill criteria |
| `issues/*.md` | The M0–M4 backlog that seeded the first issues, grouped by milestone. Machine-filable; a dated plan, not the backlog of record |
| `prs.md` | The stacked PR plan and review gates |
| `../AUDIT.md` | Evidence-based snapshot of 2026-12-13 |
| `../DATA_FEASIBILITY.md` | Source feasibility, coverage, licence policy |
| `../adr/*.md` | Durable decisions |
| `release-report.md` | Release gate, commands, data inventory and known limitations for the tagged release |

## 2. Labels

| Group | Values |
|---|---|
| Type | `bug`, `enhancement`, `documentation`, `accessibility`, `question`, `epic` |
| Area | `area:agent`, `area:data`, `area:release`, `area:architecture`, `area:capture`, `area:verify`, `area:tools`, `area:runtime`, `area:discover`, `area:memory`, `area:sentinel`, `area:growth`, `area:business` |
| Priority | `priority:P0`, `priority:P1`, `priority:P2` |
| Status | `state:planned`, `state:in-review`, `blocked` |

## 3. Milestones

`M0 Foundation`, `M1 Deterministic core`, `M2 Open data`, `M3 Agent`, `M4 Production`, `R1 v1.1 beta`, `R2 v1.2.0`.

## 4. Definition of Ready (DoR)

An issue may enter a sprint only when:

- [ ] The problem is stated with evidence (file, line, command output, or data sample).
- [ ] Scope has an explicit **out of scope** section.
- [ ] Acceptance criteria are testable and each maps to a test or a command.
- [ ] Data or contract changes are named.
- [ ] Dependencies are linked and closed.
- [ ] A rollback path exists.

## 5. Definition of Done (DoD)

- [ ] Acceptance criteria met, each with evidence.
- [ ] Tests added or updated; `npm test`, `npm run test:service`, `npm run build`, `npm run test:browser`, `npm run test:workspace` pass.
- [ ] No regression of the invariants in `docs/AUDIT.md` §3.
- [ ] Docs updated: `docs/PRODUCT.md` for behaviour, `docs/DATA.md` / `docs/VERIFY.md` for data and verification, and the relevant `docs/adr/` entry for a decision.
- [ ] Data change includes manifest, checksum, licence, and freshness note.
- [ ] UI change includes the five states (loading / empty / error / offline-stale / normal) and a screenshot.
- [ ] No secret, personal ledger, or `.tmp` artefact committed.

## 6. Issue body format

Each issue in `issues/*.md` uses this shape so the filing script can parse it:

```md
## AER-001 · Title
<!-- meta
milestone: M0
labels: type/audit, area/platform, P0
deps: none
pr: 1
-->

### Context
### Scope
### Out of scope
### Acceptance criteria
### Test plan
### Risks and rollback
```

The `meta` block is the machine-readable part. Everything after it becomes the issue body.

## 7. Filing the backlog

The M0–M4 backlog in `docs/plan/issues/*.md` seeded the first issues; the open
GitHub issues are the backlog of record. To create the seeded issues on GitHub:

```sh
# dry run: print what would be created
node scripts/plan/file-issues.mjs --dry-run

# create (requires an authenticated gh with repo scope)
node scripts/plan/file-issues.mjs --repo HugoXK/aerion
```

The script is idempotent: it skips an issue whose exact title already exists. It never edits or closes issues.

## 8. PR format

Every PR body follows `.github/PULL_REQUEST_TEMPLATE.md`:

- Linked issue(s) and the milestone.
- What changed and why (not a file list).
- Evidence: commands run and their results.
- Data/licence impact.
- Screenshots for UI.
- Risks, rollback, and follow-ups.

## 9. Branch and stack rules

- Branch: `feat/<issue-id>-<slug>`, `fix/<slug>`, `data/<source>-<version>`, `docs/<slug>`.
- Base: the previous PR in the stack for dependent work; `main` otherwise.
- One concern per PR. Data adapters are always isolated so licence review does not block unrelated code.
- Never rebase a PR that has review comments without a note; never force-push a shared branch.

## 10. Honesty rule

A completed checkbox requires a command, a screenshot, or a link. "Implemented" without evidence is not done. Every deferred capability is listed in `docs/plan/release-report.md` under **Known limitations**.
