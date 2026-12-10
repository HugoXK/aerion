# M4 — Production

Outcome: the product can be deployed, audited, and released. Every claim in this milestone is backed by a recorded command, a screenshot, or a benchmark run.

## AER-040 · Security and privacy hardening
<!-- meta
milestone: M4
labels: type/feature, area/privacy, area/platform, P0
deps: AER-015, AER-033
pr: 16
-->

### Context

The local service already has good controls: bearer token, host check, origin check, CSP, 5 MB body cap, path-traversal guard, CSV-injection escape (`server/service.py:282-326`, `src/core.mjs:31`). What is missing is a threat model, an automated audit, and protection against the new surfaces: user-supplied evidence URLs, agent tool output, and the public snapshot.

### Scope

- Threat model covering: SSRF and DNS rebinding on evidence URLs, prompt injection through retrieved content, stored XSS in notes and claims, IDOR on research ids, snapshot leakage, token exposure in logs, dependency risk, and secrets in the repo.
- Evidence fetcher: allow-list of schemes, block link-local, loopback, and private ranges, resolve-then-pin, size and time limits, no redirects to private ranges.
- Output encoding: text nodes only; no `innerHTML` with third-party content.
- Snapshot leak test and a redaction allow-list.
- Rate limiting on the local API; constant-time token compare already present.
- `npm audit` and a secrets scan in CI.

### Out of scope

- Multi-tenant authentication.
- Hosting a public server.

### Acceptance criteria

- [ ] An evidence URL resolving to `127.0.0.1`, `169.254.169.254`, or a private range is rejected, including after redirects.
- [ ] A note containing `<img onerror=…>` renders as text.
- [ ] A research id belonging to another session is not readable.
- [ ] A private marker never appears in the snapshot or the widget.
- [ ] CI fails on a new high-severity dependency advisory.
- [ ] The threat model is committed and each mitigation maps to a test.

### Test plan

- SSRF corpus with DNS rebinding and redirect chains.
- XSS corpus in every text field.
- Privacy fuzz across all private fields.
- IDOR test with two sessions.

### Risks and rollback

Over-blocking legitimate sources. Mitigation: an explicit allow-list with a user-visible error and a documented appeal path.

---

## AER-041 · Internationalisation, accessibility, and dark mode
<!-- meta
milestone: M4
labels: type/feature, area/ui, P0
deps: AER-005
pr: 16
-->

### Context

The UI is Chinese-only with inline literals (`src/workspace.mjs:10`). There is no message catalogue, no plural handling, no locale-aware dates or numbers. Accessibility is partial: `aria-live`, `aria-current`, focus ring, and a `role="img"` map without a list equivalent. Dark mode exists via `prefers-color-scheme` only (`src/style.css:6`).

### Scope

- Message catalogue (zh-Hans, en) with ICU-style plural, date, number, and unit formatting.
- No concatenated sentences; no Chinese inside code identifiers.
- Locale-aware dates, distances, and counts (e.g. `tabular-nums`).
- Manual theme toggle: light / dark / system, persisted.
- WCAG 2.2 AA: focus order, focus visible, skip link, landmarks, labels, error identification, target size, reduced motion.
- Map list equivalent is mandatory (ties into AER-012).
- Per-page DoD: loading, empty, error, offline-stale, normal, plus permission-denied where relevant.

### Out of scope

- Additional languages beyond zh-Hans and en.
- Right-to-left layout.

### Acceptance criteria

- [ ] Switching language changes every user-visible string, with no residual hardcoded text.
- [ ] Dates and numbers format per locale.
- [ ] axe reports zero violations on all main pages at four viewports.
- [ ] Keyboard-only journey completes every core task.
- [ ] `prefers-reduced-motion` disables non-essential motion.
- [ ] Contrast passes in both themes, including map labels and status colours.

### Test plan

- Locale snapshot tests.
- axe CI on all pages.
- Keyboard Playwright journeys.
- Contrast check on tokens.

### Risks and rollback

Translation drift. Mitigation: missing keys fail the build; no runtime fallback to Chinese in the English locale.

---

## AER-042 · Performance and scale budgets
<!-- meta
milestone: M4
labels: type/feature, area/platform, P0
deps: AER-012, AER-011
pr: 16
-->

### Context

There is no performance evidence. The brief requires 5,000 legs, a 10,000-row import, and 60fps on the map. The current code rebuilds DOM nodes per render (`src/workspace.mjs:71-111`) and has no clustering.

### Scope

- Budgets: first contentful paint < 1.5s on the reference profile; interaction < 100ms; map 60fps at 5k legs; JS bundle < 200 KB gzip excluding map assets; memory < 150 MB at 5k legs; import 10k rows within an agreed wall time; API p50/p95 recorded.
- A synthetic dataset generator and a repeatable harness.
- CI fails on budget regression beyond a tolerance.
- A documented reference machine profile.

### Out of scope

- 50k-leg optimisation beyond correctness.
- Mobile low-end tuning beyond the 390px layout.

### Acceptance criteria

- [ ] The 5k-leg map meets the frame budget on the reference machine.
- [ ] 10k-row import completes within budget and is asserted.
- [ ] The bundle budget is enforced in CI.
- [ ] A regression report is produced per PR.
- [ ] Memory stays under budget during a 5-minute session.

### Test plan

- Harness run in CI with a fixed seed.
- A deliberate slow-down test proves the gate trips.

### Risks and rollback

Benchmarks are noisy. Mitigation: fixed seed, pinned environment, and a tolerance band; advisory for one release, blocking afterwards.

---

## AER-043 · Deployment, migrations at boot, and backup drills
<!-- meta
milestone: M4
labels: type/ops, area/platform, P0
deps: AER-004, AER-020
pr: 17
-->

### Context

The only run mode is `npm run start` (`scripts/serve.mjs`). There is no container, no migration step at boot, no health/readiness distinction, and no recorded backup/restore drill.

### Scope

- Container image with a pinned runtime and a non-root user.
- Migrations run at boot, idempotently, with a lock.
- `/healthz` vs `/readyz`; readiness fails while migrations are pending.
- A restore drill script that proves a snapshot restores into a clean volume.
- Structured logs with no personal data; telemetry off by default.
- A documented upgrade path and a downgrade warning.

### Out of scope

- Kubernetes, autoscaling, multi-region.
- A managed database.

### Acceptance criteria

- [ ] A clean-environment deploy succeeds from the image alone.
- [ ] Boot runs migrations and refuses to serve on failure.
- [ ] The drill restores a backup and passes the invariant suite.
- [ ] Logs contain no ledger rows, tokens, or notes.
- [ ] `docker compose config --quiet` passes if compose is used.

### Test plan

- CI job: build image, run, migrate, import fixture, backup, restore, verify.
- Log scan for privacy markers.

### Risks and rollback

Boot migrations can brick an instance. Mitigation: pre-migration backup, idempotent migrations, and a documented rollback to the previous image.

---

## AER-044 · AviationBench v1
<!-- meta
milestone: M4
labels: type/test, area/agent, P0
deps: AER-032
pr: 17
-->

### Context

There is no evaluation. A claim of "agent" quality without a benchmark is unfalsifiable, and a naive accuracy metric can be gamed by answering `unknown` to everything.

### Scope

- 40–50 gold cases in four buckets: 30 answerable, 10 unanswerable, plus adversarial constraint and recovery cases.
- Baselines: (A) plain LLM, (B) LLM + the same data and search tools, (C) deterministic planner, (D) Aerion agent.
- Metrics: answerable accuracy, answer coverage, evidence precision, unsupported-claim rate, abstention recall, constraint-violation rate, mission success, recovery rate, retrieval efficiency, p50/p95 latency, token and request cost.
- Labelling protocol, adjudication rule, and inter-annotator agreement.
- A reproducible runner with fixed datasets and deterministic seeds.

### Out of scope

- 150-case expansion (v1.1).
- Leaderboard or public reporting.

### Acceptance criteria

- [ ] The runner produces the full metric table for all four baselines.
- [ ] An all-`unknown` strategy scores low on answerable accuracy and coverage, proving the metric cannot be gamed.
- [ ] Evidence precision is measured by human adjudication on a sample.
- [ ] Inter-annotator agreement is reported.
- [ ] Baseline C vs D is a documented decision point, not a footnote.

### Test plan

- Self-test: a known-good and a known-bad synthetic agent must produce expected scores.
- Re-run reproducibility check.

### Risks and rollback

Gold labels encode the authors' bias. Mitigation: publish the protocol, keep the cases versioned, and adjudicate disagreements.

---

## AER-045 · v1.0 release gate and risk register
<!-- meta
milestone: M4
labels: type/ops, area/platform, P0
deps: AER-040, AER-041, AER-042, AER-043, AER-044
pr: 17
-->

### Context

"v1.0" must mean something checkable. Without a release report, the version number is marketing.

### Scope

- `docs/plan/release-report.md` with: commit SHA, CI links, every P0 issue and its evidence, the bench table, the deploy/restore drill output, the security checklist, and the known-limitations list.
- `docs/plan/risk-register.md`: each open risk with owner, severity, mitigation, and trigger.
- A go / no-go checklist derived from `docs/plan/v1-scope.md` §8.

### Out of scope

- Marketing copy.
- A public launch campaign.

### Acceptance criteria

- [ ] Every P0 issue is closed or waived with a written reason.
- [ ] Every waiver is in the known-limitations list.
- [ ] The release report contains commands and SHAs, not adjectives.
- [ ] The risk register has no unowned entry.
- [ ] The go/no-go decision is recorded explicitly.

### Test plan

- A dry run of the checklist on a release candidate.
- A reviewer who did not write the code verifies three random claims.

### Risks and rollback

The gate becomes a rubber stamp. Mitigation: a reviewer independent of the implementer, sampled verification, and public evidence.
