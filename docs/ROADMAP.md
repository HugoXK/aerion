# Roadmap and execution plan

This file is an index. The plan itself lives in `docs/plan/`.

| Document | Purpose |
|---|---|
| [`AUDIT.md`](AUDIT.md) | Evidence-based current state: Done / Partial / Missing / Blocked |
| [`DATA_FEASIBILITY.md`](DATA_FEASIBILITY.md) | Open-source feasibility, coverage, licence policy, anchor-based limits |
| [`plan/v1-scope.md`](plan/v1-scope.md) | What v1.0 is and is not, success metrics, kill criteria |
| [`plan/issues/`](plan/issues/) | The 28-issue backlog, grouped by milestone, machine-filable |
| [`plan/prs.md`](plan/prs.md) | The 17-PR stack, merge order, review gates |
| [`plan/release-report.md`](plan/release-report.md) | Release gate, evidence, data inventory and known limitations for `v1.1.0-beta.1` |
| [`plan/README.md`](plan/README.md) | Labels, milestones, DoR/DoD, filing and PR rules |
| [`adr/`](adr/) | Durable decisions: stack, route semantics, evidence, runtime, frontend view layer |
| [`DESIGN.md`](DESIGN.md) | Design language: principles, state encoding, type/space/motion/focus rules |

## Milestones

| Milestone | Outcome | Issues |
|---|---|---|
| M0 Foundation | Baseline, decisions, one contract, migrations, quality gates | AER-001 … 005 |
| M1 Deterministic core | Real ledger, import, atlas, collection, discovery | AER-010 … 015 |
| M2 Open data | Versioned datasets, coverage matrix, route facts | AER-020 … 026 |
| M3 Discovery agent | Mission DSL, coverage-aware planner, evidence, runtime, UI | AER-030 … 033 |
| M4 Production | Security, i18n/a11y, performance, deploy, bench, release gate | AER-040 … 045 |
| R1 v1.1 beta | Observed intelligence, temporal verdicts, adaptive research, design language, experience shell, coverage console, public profile v2 | PR-18 … PR-37; report in [`plan/release-report.md`](plan/release-report.md) |

R0 (`fix/product-integrity`) is an integrity pass after M2 data work, not a new milestone; it changes no data pack and adds no dependency. See [`plan/prs.md`](plan/prs.md) §6.

## Historical note

Earlier work created issues #1–4 and draft PR #5 against `codex/v0.9-foundation`. That state is **not re-verified** in this repository (the audit environment has no network; see `docs/AUDIT.md` §0). The new backlog supersedes the old eight-row table that previously lived in this file. Do not close the old issues until their content has been reconciled with the mapping below.

| Old | New |
|---|---|
| 01 Foundation | AER-001, AER-004 |
| 02 Atlas | AER-012 |
| 03 Collections | AER-013, AER-015 |
| 04 Import/export | AER-011 |
| 05 Mission | AER-030, AER-033 |
| 06 Quality | AER-005, AER-042 |
| 07 Global data | AER-020 … 026 |
| 08 v1.0 release | AER-040 … 045 |

## Filing

```sh
node scripts/plan/file-issues.mjs --dry-run
node scripts/plan/file-issues.mjs --apply --repo HugoXK/aerion
```

The script is idempotent on exact title and never edits or closes an issue.
