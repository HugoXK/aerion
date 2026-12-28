# PR plan

17 focused PRs. Each is single-concern and independently reviewable. Data adapters are isolated so that licence review cannot block unrelated code. The M0–M4 stack below is the v1.0 plan; the post-v1.1 work is appended in §7.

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

## 7. Post-v1.1 stack (R2)

R1 shipped PR-18…PR-41. The next stack is single-concern and numbered from
PR-39; the first three are already merged and are listed for traceability.

| PR | Branch | Scope | State |
| --- | --- | --- | --- |
| PR-39 | `feat/durable-runtime` | Fence, checkpoint/resume, idempotency, events, approvals, bounded retry, interval schedule | Merged (#34) |
| PR-40 | `feat/local-model-draft` | Optional loopback Mission DSL draft; strict URL and schema checks; deterministic fallback | Merged (#35) |
| PR-41 | `feat/ui-redesign` | Horizon v2: tokens `2.0.0`, full interface, gallery, widget, baseline | Merged (#36) |
| PR-42 | `feat/brand-identity` | Identity, generated brand assets, product and architecture rewrite, licence | Merged (#37) |
| PR-43 | `feat/annual-review` | Annual review, share cards, chart-table shell and page grammar | Merged (#40) |
| PR-44 | `feat/identity-tenancy` | Local workspaces, sessions, roles, invites, audit, export-then-delete | Merged (#41) |
| PR-45 | `feat/sync` | Operation log, two-device replay, conflict UI, local-node tokens | Merged (#42) |
| PR-46 | `feat/circle` | Passport v3, follows, shared logbooks, trip reports, moderation | Merged (#43) |
| PR-47 | `feat/billing` | Local usage, optional budget, zero-charge statements, loopback model key | Merged (#44) |
| PR-48 | `feat/cloud-billing` | Tenant subscriptions, cloud quota enforcement, unpriced invoices, provider adapter | Merged (#45) |
| PR-49 | `feat/offline-shell` | Installable PWA, cached shell, read-only offline archive, explicit reconnect state | Merged (#46) |
| PR-50 | `feat/access-review` | Invite and session revocation, explicit ownership transfer, access-review panel | Merged (#47) |
| PR-51 | `feat/horizon-foundation` | Tokens 3.0, six-world navigation with route aliases, phone tab bar, account menu, command palette with the bilingual airport index, shell modules | Merged (#48) |
| PR-52 | `feat/collection-domain` | Entity registry, asset registry, `collection-state`, versioned denominators | Merged (#49) |
| PR-53 | `feat/lazy-shell` | One world mounted at a time, lazy panel data, no-JavaScript fallback, DOM headroom | Merged (#50) |
| PR-54 | `feat/hangar` | Evidence-pack activation, denominator switch with scope and bias disclosure, three halls with collection states, exhibit detail through the active registry, Hangar components in the gallery | Merged (#51) |
| PR-55 | `feat/entity-art` | Generated passenger art pack (593 airline marks, 12 aircraft profiles) with provenance, checksums, tone and framing; the library-tier mark wall and detail page; plates that follow the ink | Merged (#52) |
| PR-56 | `feat/hangar-museum` | Design foundation 3.0 (sheet-and-register grammar, serif titles, night chart, state legend) and the Hangar as a museum: entrance sheet with the three figures, room index, six rooms (aircraft, airlines, airports, families, mark wall, catalogue), exhibits with plates and state stamps, aviation-native components in the gallery | Merged (#53) |
| PR-57 | `feat/explore-agent` | Aviation-goal Explore, research phases, Aviation Brief, wishlist, gap-to-agent entry from the Hangar | Merged (#54) |
| PR-58 | `feat/journey-atlas` | Journey home, Flight Replay, Atlas workspace | Planned |
| PR-59 | `feat/logbook` | Timeline, boarding pass and table views, trips, quick entry | Planned |
| PR-60 | `feat/passport` | Aviation Passport, milestones, annual story, Circle by aviation identity | Planned |
| PR-61 | `feat/utility-release` | Settings centre, PWA compatibility, performance and accessibility pass | Planned |
| PR-62 | `feat/hangar-compare` | Fleet compare and dimension plates, once a dimension source and the observation service are available | Planned |

The programme plan, decisions, asset policy and gates are in
[`docs/plan/horizon-3.md`](horizon-3.md).

PR-43 was inserted as the first reviewable slice of the H2 sharing work. It
does not claim the hosted social surface; it makes the existing local ledger
worth sharing and keeps the four-state boundary explicit. PR-44 is the local
slice of the identity work: it ships workspaces, sessions, roles, invites,
audit and deletion on one machine, and explicitly leaves OIDC, passkeys and
Postgres + RLS to the hosted H1 gate.

### PR-42 · `feat/brand-identity`

Merged as #37. A binary-only follow-up (#38) restored `brand/social.png` after
the first upload passed its bytes through a UTF-8 string.

- **Changes:** `design/wordmark.json`, `scripts/brand.mjs`, generated `brand/`,
  `docs/BRAND.md`, rewritten `docs/PRODUCT.md`, `docs/ARCHITECTURE.md`,
  `docs/ROADMAP.md`, `docs/AUDIT.md`, both READMEs, licence and trademark.
- **Evidence:** `npm run brand:check`, `npm run tokens:check`, `npm test`,
  `npm run test:design`, `npm run build`, real browser screenshots of the new
  rail brand, and `npm run secrets:check`.
- **Review focus:** no capability claim that the beta does not ship; the
  multi-tenant design is marked planned; the brand assets are generated, not
  hand-edited; the licence change is explicit.
- **Rollback:** revert the merge commit. The old README and product docs return;
  no runtime or storage change is involved.

### PR-43 · `feat/annual-review`

- **Changes:** `src/annual.mjs`, `src/share-card.mjs`, the chart-table shell in
  `src/index.html` and `src/style.css`, the `drawCoverMap()` and annual map
  renderers in `src/app.mjs`, the annual review page, the share-card action in
  the ledger, the visual/a11y page matrices and the annual contract tests.
- **Evidence:** `npm test` (196 passing), `npm run test:design` (88 snapshots),
  `npm run test:a11y` (11 pages × 4 viewports × 2 themes), `npm run test:browser`,
  `npm run test:workspace`, `npm run test:perf`, real browser screenshots of the
  ten pages in light and dark at 1440 and 390 px, and the generated annual and
  flight share cards.
- **Review focus:** scheduled, cancelled and unknown legs never enter the
  headline totals; airport codes are opt-in on the annual card; a flight card
  omits the full date, registration, seat and note; the SVG is self-contained
  and uses only design tokens; the shell rewrite keeps every page id, hash
  route, four-state badge and skip/no-script fallback.
- **Rollback:** revert the merge commit. The new page and cards disappear; the
  ledger, storage and service are unchanged.

### PR-44 · `feat/identity-tenancy`

- **Changes:** `server/tenancy.py` (control database, opaque session and invite
  tokens, role matrix, members, workspaces, bounded audit, export-then-delete),
  `server/service.py` request-scoped session resolution and role enforcement,
  `src/workspace-api.mjs`, `src/session-gate.mjs`, the gate and workspace panel
  in `src/index.html` / `src/style.css`, `scripts/tenancy-smoke.mjs`, the CI
  step, and the identity, threat, workspace, deploy, audit and roadmap docs.
- **Deliberately deferred:** OIDC, magic links, passkeys, Postgres + RLS and
  hosted deployment. They remain the H1 gate in `docs/ROADMAP.md`; nothing in
  this PR claims them.
- **Evidence:** `npm run test:service` (153, including 12 identity tests),
  `npm run test:tenancy` (real HTTP + two browser contexts: claim, HttpOnly
  cookie, per-workspace revision isolation, viewer 403, one-time invite,
  last-owner guard, audit without tokens, export-then-delete, owner re-entry,
  cross-site refusal), `npm test`, `npm run test:a11y`, `npm run test:visual`,
  `npm run test:browser`, `npm run test:workspace`, `npm run test:perf`, and
  gate/panel screenshots at 1440 and 390 px in light and dark.
- **Review focus:** a session resolves to exactly one workspace and each
  workspace is a separate database file; roles are enforced on the server, not
  only hidden in the UI; browsers never receive the token; the last owner and
  the last workspace are protected; the audit never contains a token; deletion
  exports before it destroys anything; the default single-user service is
  unchanged when the flag is absent.
- **Rollback:** run without `--tenancy`. Existing single-user databases are
  adopted in place, so the flag can be removed without migrating data back; the
  control database and extra workspace files are simply left unused.

### PR-45 · `feat/sync`

- **Changes:** append-only `flight_events`, device ids, workspace epoch,
  field-level merge with audit, tombstones, conflict UI, local-node tokens.
- **Evidence:** two-device replay, forced field conflicts, offline queue, full
  export after a conflict.
- **Review focus:** no silent loss; a losing value stays in the audit log; a
  research run never syncs while running.
- **Status:** merged as #42.
- **Rollback:** disable sync; local writes continue.

### PR-46 · `feat/circle`

- **Changes:** passport v3 (handle, avatar, months), follows, blocks, reports,
  shared logbooks, flight twins, trip reports, moderation queue.
- **Evidence:** opt-in on both sides, revoked passport rejection, abuse corpus,
  no-ledger-access test.
- **Review focus:** private by default; no DMs; comparison never becomes a
  public leaderboard.
- **Changes shipped:** `server/circle.py` (passport v3 with a content-consistency hash, follow handshake,
  blocks, local reports/moderation, trip reports, allow-listed shares, twins,
  status), `server/service.py` routes and `/passport.json`, `#/circle` in
  `src/index.html` / `src/workspace.mjs` / `src/style.css`, `server/test_circle.py`,
  `scripts/circle-smoke.mjs`, `test:circle` in `package.json` and CI, the
  a11y/visual page matrices, and the architecture, threat, workspace, deploy,
  roadmap, product, audit, verification and changelog updates.
- **Evidence:** `npm run test:service` (191, including 25 Circle tests),
  `npm run test:circle` (two real services + Chromium: passport, month
  aggregates, import, two-sided follow, opt-in share, twin, no-ledger-access,
  revocation, moderation), `npm test` (196), `npm run test:a11y` (12 pages × 4
  viewports × 2 themes), `npm run test:visual` (96 snapshots + mutation
  self-test), `npm run test:browser`, `npm run test:workspace`,
  `npm run test:tenancy`, `npm run test:sync`, `npm run test:perf`, real
  screenshots at 1440 and 390 px in light and dark, and a deep comparison of
  `/api/state` before and after import.
- **Deliberately local:** no server account, discovery, background replication,
  follower ranking, DM or push. The passport content-consistency hash is a SHA-256 hash, not
  proof of human identity; the trust boundary is the out-of-band exchange.
- **Status:** merged as #43.
- **Rollback:** revert the merge commit; the Circle tables and files are unused
  and the default single-user ledger is unchanged.

### PR-47 · `feat/billing`

PR-48 supersedes the local-only semantics below; the entry is kept for
traceability.

- **Changes:** local usage accounting, a read-only hosted plan catalogue,
  an optional owner-set budget on new research briefs, immutable zero-charge
  monthly statements with reconciliation, and a bring-your-own loopback model
  key stored in a `0600` file.
- **Evidence:** budget enforcement, statement reconciliation and a key-rotation
  drill; `server/test_billing.py` (19), keyed/401 local-model tests,
  `npm run test:billing` against a real service and Chromium, viewer route
  restrictions in `npm run test:tenancy`.
- **Review focus:** no paid model or flight API is required for the local core;
  billing never gates the local ledger; amounts stay null and no price is
  invented; the key never enters SQLite, backups, logs or API responses.
- **Deliberately local:** no payment processor, currency, tax invoice, plan
  purchase, hosted enforcement or egress. The budget caps only new briefs and
  is off by default.
- **Rollback:** revert the merge commit; the billing tables and `<db-stem>.model.key` are
  unused, and the default single-user ledger and research flow are unchanged.

### PR-48 · `feat/cloud-billing`

- **Changes:** replaces the local-only billing narrative with tenant-scoped
  cloud subscriptions, a Free plan whose 10-brief monthly quota is enforced
  before insertion, an optional narrower owner self-cap, provider-neutral plan
  changes that refuse paid plans while no adapter is connected, and immutable
  unpriced `aerion-invoice-v1` invoices with reconciliation. `--cloud` or
  `--tenancy` enables cloud billing; a self-hosted node uses `self_hosted`.
- **Evidence:** `server/test_billing.py` (23), `npm run test:billing` against a
  real `--cloud` service and Chromium, viewer/editor subscription and invoice
  restrictions in `npm run test:tenancy`, 13-page a11y and 104 visual snapshots.
- **Review focus:** the default adapter cannot fake a subscription or a charge;
  quota and self-cap errors are typed; invoices carry a plan snapshot, content
  hash and no price; a self-hosted node is not a cloud tenant; the key boundary
  is unchanged.
- **Deliberately not included:** a payment processor, checkout, webhook
  verification, tax, currency, automatic collection, plan purchase or hosted
  Postgres billing. The provider is an interface only.
- **Rollback:** revert the merge commit; existing invoice rows remain readable
  and the workspace ledger and research flow are unchanged.


### PR-49 · `feat/offline-shell`

- **Changes:** ships `manifest.webmanifest`, a 192/512 icon pair and a versioned
  service worker that caches the shell and public data snapshots while keeping
  every `/api/*` response network-only. A single-user node mirrors its last
  archive for read-only offline rendering; a shared workspace is never mirrored
  and offline renders an explicit banner. Static deployments keep their editable
  browser archive. HTML/CSS/modules are network-first with a cache fallback,
  data snapshots are stale-while-revalidate, and the previous cache is deleted
  on activate.
- **Evidence:** `npm run test:pwa` against a real node and Chromium (manifest,
  icons, worker control, shell cache, no API cache, mirrored entry, offline
  read-only ledger, refused offline write, reconnect);
  `.tmp/pwa/offline-1440.png` and `offline-390.png`; 104 visual snapshots and
  13-page a11y unchanged.
- **Review focus:** the API and passports never enter a cache; no bearer token
  reaches `localStorage`; a shared workspace archive is never mirrored; an
  offline write cannot mutate the mirror; the shell cannot serve stale modules
  without a cache-version bump.
- **Deliberately not included:** an offline write queue, background sync,
  push notifications or a native app. Offline reading is explicit and
  read-only.
- **Rollback:** revert the merge commit; the manifest and worker are additive,
  and existing browser archives and server state are unchanged.

### PR-50 · `feat/access-review`

- **Changes:** owners can revoke a pending invite, review active sessions
  (owner sees all; a member sees their own) and revoke one device without
  rotating everyone; members can revoke their own other sessions; and ownership
  transfers explicitly in one audited transaction. The control database gains
  an additive `invites.revoked` migration. The settings panel adds pending-invite
  revoke, a session table and an owner-only transfer action.
- **Evidence:** four new `server/test_tenancy.py` cases and
  `npm run test:tenancy` HTTP/browser coverage for scoped listing, refusal of a
  viewer revoke, current-session logout rule, revoked-session rejection,
  invite revocation and both halves of a transfer; 219 Python and 196 JS tests;
  13-page a11y and 104 visual snapshots unchanged;
  `.tmp/access-review/` screenshots.
- **Review focus:** session handles are not bearer credentials; no hash or token
  appears in a listing or audit row; a non-owner cannot see or revoke another
  member's sessions; the current session must use logout; the last owner cannot
  be lost; the migration is additive and preserves existing data.
- **Deliberately not included:** device names, remote wipe, session revoke
  across workspaces, hosted identity, password/OIDC/passkeys and a background
  session-expiry notifier. These require the hosted account system.
- **Rollback:** revert the merge commit; the schema change is additive and
  unused by reverted code.

### PR-52 · `feat/collection-domain`

- **Changes:** a pure domain layer (`src/domain/{semantics,geo,collection,registry,assets}.mjs`)
  replaces the duplicated predicates and totals behind `core.mjs`,
  `taxonomy.mjs`, `discovery.mjs` and `profile.mjs`, which become thin
  surfaces over it. Eight provable defects are fixed: `isFlown()` counted
  `unknown` as flown; airline coverage merged marketing and operating carriers
  while the snapshot counted marketing only; the `excluded` branch was dead;
  `passport()` and `stats` crashed on an airport missing from the map; rarity
  shares could not sum to 100 %; `firsts().newCountry` observed destinations
  only; a row matching an existing flight key but recording another operating
  carrier was merged away instead of reported as `flight_conflict`; and airport
  validation was skipped when no table was supplied, which now raises
  `airport_table_required`. `scripts/build-registry.mjs` generates the
  evidence-bounded packs described in [ADR-0007](../adr/0007-evidence-bounded-registry.md)
  from the pinned BTS window, the reviewed crosswalk, the pinned Wikidata pack
  and two curation files, with `registry:build` / `registry:check` and a CI
  step. The ledger gains a bulk “确认已飞” bar for the filtered unknown rows
  dated today or earlier, applied through `applyUserEdit` behind a confirm
  dialog; the per-row action and the `unknown` default are unchanged. The
  command palette restores focus synchronously on close.
- **Evidence:** `npm test` 273/273 (27 registry cases covering every admission
  and failure mode plus the generated packs, and the domain contract cases);
  `npm run test:service` 219/219; `registry:check`, `data:check`,
  `entities:check`, `observations:check`, `schema:check`, `taxonomy:check`,
  `tokens:check` and `build`; `test:browser` (palette focus, bulk confirm with
  the future-date guard, missions), `test:workspace`, `test:tenancy`,
  `test:sync`, `test:circle`, `test:billing`, `test:pwa`; `test:a11y` 13 pages
  × 5 viewports × 2 themes; `test:visual` 130 snapshots plus the mutation
  self-test, baseline unchanged; `test:perf` 567.7 KB raw → 161.1 KB gzip,
  1,370 DOM nodes, 35.6 MB heap.
- **Review focus:** a collection unlocks only from a confirmed leg and
  `unknown` stays explicit; the denominator grows only from pinned evidence
  (the 767-200 exclusion, the Porter merge, curated pointers, alias
  uniqueness); a same-key row with another operating carrier is reported, not
  merged; a missing airport table is an error, not a silent pass; the packs are
  never precached and are not activated before a surface discloses their scope.
- **Deliberately not included:** activating the packs in the app (Hangar,
  PR-54), airline marks and manufacturer artwork, the local asset-pack loader,
  a server-side registry API, and the OpenSky airframe database (no seat
  configuration, no operating evidence, CC BY-SA 4.0).
- **Rollback:** revert the commit. `schema/archive.json` gains one
  `conflictFields` entry that the generated runtimes read; no stored field
  changes, so existing archives and databases are unaffected. The packs and
  curation files are additive data.

### PR-56 · `feat/hangar-museum`

- **Base:** `main` (stacked on PR-55, merged as #53) · **ADR:**
  [0009](../adr/0009-library-collection-artwork.md)
- **Changes:** `design/language.json`, `design/tokens.json` and
  `src/tokens.css` (tokens `3.0.0`, 156 light and 71 dark values, the
  `map.route-planned` pair), `docs/DESIGN.md` (the sheet-and-register grammar
  and the museum), `src/style.css` (rewritten: paper sheets on a warm ground,
  serif titles, overline kickers, bordered controls, stat bar, tags, evidence
  rows, timeline steps, dark chart chrome; the class surface grows from 306 to
  326 classes and drops none), `src/index.html` (entrance sheet, state legend,
  room index, six room headers), `src/hangar.mjs` (the legend, the room index,
  the family room, an adaptive exhibit wall, catalogue labels that never print
  a code twice), `src/workspace.mjs` (the agent error panel is an alert),
  `src/gallery.mjs`, `src/gallery.css` and `design/components.json` (62
  components, contract `1.3.0`, wide layout cards, narrow previews),
  `scripts/visual.mjs` (museum and agent selectors), `scripts/a11y.mjs`
  (reflow at every width, and no sample may paint over a neighbouring gallery
  card), `test/fixtures/design/visual-baseline.json`.
- **Deliberately deferred:** fleet compare and dimension plates (PR-62); the
  packs carry no dimensions, so a comparison would be an empty table.
- **Evidence:** `npm test` 294/294 and all 31 gates on the final tree, including
  `data:check` ("6 source(s) OK · asset pack 605 assets OK"), `test:service`
  219/219, `test:bench` 17/17, `test:a11y` (13 pages × 5 viewports × 2 themes,
  with the new reflow and gallery-overflow checks), `test:visual` (130 page
  snapshots, 156 tokens × 2 themes, mutation self-test PASS), `test:perf`
  (654.1 KB raw → 184.3 KB gzip, 211 DOM nodes, 40.1 MB heap, FCP 40 ms, 65 ms
  5k-route atlas build) and `npm audit --omit=dev` (0 vulnerabilities). The
  regenerated baseline records no auto margin and no text-width-dependent value.
- **Review focus:** the three concepts stay apart on three surfaces; a room
  regroups the same state rows and never recomputes a state; the family room
  keeps a variant outside the denominator visible with its own stamp; a missing
  picture says 素材待补 and never hides an exhibit; the chart is night in both
  themes and every route colour comes from `--map-*`; no raw hex and no
  undefined token in the stylesheets; the room index moves the viewport and the
  focus and is never a hash anchor.
- **Rollback:** revert the commits. The previous stylesheet, the five-room
  Hangar and the previous visual baseline return; no data, pack or ledger
  change is involved.

### PR-55 · `feat/entity-art`

- **Base:** `main` · **ADR:** [0009](../adr/0009-library-collection-artwork.md)
- **Changes:** `scripts/build-assets.mjs` and `scripts/lib/{png,tone,svg,cargo}.mjs`
  (the pack generator and its gates: identity, opacity, tone, orientation,
  framing, passenger library), `scripts/data.mjs` (pack verification and
  credits), `assets/` (593 passenger-airline marks, 12 aircraft profiles,
  `manifest.json`, `manifest.sha256.json`), `data/catalogue/airlines.json`,
  `src/domain/{assets,catalogue}.mjs`, `src/hangar.mjs` (plates, mark wall,
  library-tier tiles), `src/workspace.mjs` (library-tier detail),
  `src/index.html`, `src/style.css`, `src/gallery.mjs`,
  `design/components.json`, `src/sw.js`, `scripts/build.mjs`,
  `scripts/serve.mjs`, `scripts/visual.mjs`, `scripts/pwa-smoke.mjs`,
  `test/asset-pack.test.mjs`, `test/domain.test.mjs`, `ATTRIBUTION.md`.
- **Deliberately deferred:** the family tree is PR-56; fleet compare and
  dimension plates are PR-62 — the packs carry no dimensions, so a dimension
  plate would have nothing to draw.
- **Evidence:** `npm test` 294/294; `npm run build`; `node scripts/data.mjs
  verify` → "6 source(s) OK · asset pack 605 assets OK"; `npm run test:a11y`
  (13 pages × 5 viewports × 2 themes); `npm run test:visual` (130 page
  snapshots, 155 tokens × 2 themes; the baseline gains the plate token, the
  plate border and the mark-wall selectors); `npm run test:perf` (623.4 KB raw
  → 177.4 KB gzip, 211 DOM nodes, 26.3 MB heap, FCP 52 ms, 68 ms 5k-route
  atlas build); `npm run test:browser`, `test:workspace`, `test:tenancy`,
  `test:sync`, `test:circle`, `test:billing`, `test:pwa`; `npm run
  test:service` 219/219, `test:bench` 17/17, `bench:check`, `agent:eval:check`,
  `plan:eval:check`, `drill:restore`, `npm audit --omit=dev` (0
  vulnerabilities). Framing: 635 of 731 vector variants reframed, 0
  unmeasurable, no frame hides anything its source showed (worst 0.000000
  units) and the smallest share of a frame a drawing fills is 96.9%, measured
  against the geometry and confirmed in Chromium. Passenger library: 83 source
  entries kept out (82 cargo-only, 1 not an airline), 4 IATA codes shared with
  a passenger operator keep the passenger one, no registry carrier is excluded,
  and no shipped entry names a freight operator.
- **Review focus:** the library is a passenger library — no cargo-only
  operator is listed or shipped, registry evidence always wins over the curated
  list, and a code two operators share keeps the passenger one; a missing
  picture never hides an entity; a collected
  catalogue airline is shown as collected and never counted in a denominator; a
  vector mark is reframed by `viewBox` alone; the plate follows the ink and the
  mark is never recoloured; the published profile is never answered from the
  shell cache.
- **Rollback:** revert the commit. The pack, the catalogue and the manifest are
  additive data; `src/hangar.mjs`, `src/workspace.mjs` and `src/style.css`
  return to the typographic stand-in, and the service-worker cache falls back
  to the previous generation.

### PR-54 · `feat/hangar`

- **Base:** `main` · **ADR:** [0009](../adr/0009-library-collection-artwork.md)
- **Changes:** `src/domain/registry.mjs` (window on a registry, pack state,
  `useCoreRegistries()`, richer `registryStatus()`), `src/hangar.mjs` (the
  Hangar: three-concept strip, denominator switch persisted in
  `localStorage`, disclosure, three halls, catalogue, exhibit helpers),
  `src/index.html` and `src/style.css` (Hangar markup and components),
  `src/app.mjs` (collections writes moved out of the global render, form
  datalists follow the active registry), `src/workspace.mjs` (detail resolves
  through the active registry, route and boot wiring), `src/sw.js`,
  `scripts/build.mjs`, `scripts/pwa-smoke.mjs`, `scripts/visual.mjs`,
  `src/gallery.mjs`, `design/components.json`.
- **Deliberately deferred:** fleet compare, family tree, dimension plates and
  the artwork pack itself; they are PR-55 and PR-56.
- **Evidence:** `npm run build`, `npm test` (273), `npm run test:a11y`
  (13 pages × 5 viewports × 2 themes), `npm run test:visual` (130 snapshots,
  additive baseline), `npm run test:perf` (171.1 KB gzip, 211 DOM, FCP 92 ms),
  `npm run test:browser`, `npm run test:workspace`, plus real browser
  screenshots of the Hangar at 1440 and 390 px with the core and the pack.
- **Review focus:** a collection still unlocks only from a confirmed leg; the
  denominator switch never hides the scope; a failed pack load keeps the core
  and says so; a missing picture never hides an entity.
- **Rollback:** revert the merge commit; the curated core and the old
  collections page return.

### PR-53 · `feat/lazy-shell`

- **Changes:** `src/shell/dom.mjs` mounts the routed `[data-page]` section and
  detaches the others, so the document carries the active world only; a
  detached section keeps its state, its listeners and its ids, and `byId` /
  `queryAll` resolve against the document and the detached sections. Every page
  section ships `hidden`, so a deep link no longer paints thirteen stacked
  pages, and `src/noscript.css` reveals them when scripting is disabled. Panel
  data (workspace, sync, circle, billing, catalogue) loads when its world is
  entered instead of at start-up. The service-worker shell gains
  `shell/dom.mjs` and the cache moves to `aerion-shell-v4`. The decision is
  [ADR-0008](../adr/0008-lazy-view-mounting.md), which supersedes ADR-0005 on
  the point its revisit trigger named.
- **Evidence:** `npm test` 273/273; `npm run build`; `test:browser` (one
  mounted world per route, demo mode still disables the profile export in
  another world, a no-JavaScript context still reads all thirteen pages),
  `test:workspace`, `test:tenancy`, `test:sync`, `test:circle`,
  `test:billing`, `test:pwa`; `test:a11y` 13 pages × 5 viewports × 2 themes;
  `test:visual` 130 snapshots plus the mutation self-test, baseline unchanged;
  `test:perf` 570.4 KB raw → 162.4 KB gzip, **211 DOM nodes** at the default
  route (was 1,370), 40.1 MB heap, 48 ms FCP.
- **Review focus:** no renderer changed, so the diff is the mount, the registry
  and the lazy loads; a cross-page id must go through `byId` or `queryAll`;
  the no-JavaScript fallback must keep every page readable.
- **Deliberately not included:** splitting `render()` per view, moving page
  markup into modules, and any new world content (Hangar, PR-54).
- **Rollback:** revert the commit. `showPage` returns to the `hidden` toggle,
  the sections lose their `hidden` attribute and the panels load at start-up
  again; no stored record, schema or API changes.

### PR-57 · `feat/explore-agent`

- **Base:** `main` (stacked on PR-56, merged as #53) · **ADR:**
  [0010](../adr/0010-wishlist-goals.md)
- **Changes:** `schema/archive.json` (v3: the `wish` contract,
  `archive.fields.wishes`, `limits.wishes: 500`, the audit kinds `wish.add` and
  `wish.delete`, migration `2`) with the regenerated `src/schema-data.mjs`,
  `server/schema_data.py` and `migrations/manifest.json`, and the runtime parity
  in `src/schema.mjs`, `server/schema_runtime.py`, `src/core.mjs`,
  `server/service.py` and `server/sync.py`; `src/domain/wishes.mjs` (the wish
  vocabulary, canonical code, alias-aware matching, derived state and
  sentences); `src/explore.mjs` (the wishlist surface, `addWish`, and the single
  `prefillResearch` / `applyPendingGoal` hand-off); `src/app.mjs`
  (`window.aerionWishlist`, the audit entries, the render and wire hooks);
  `src/hangar.mjs` (`renderGaps` and the gap tiles, silent on an empty
  archive); `src/workspace.mjs` (research phases derived from the validated
  result, the Aviation Brief tab, the entity-detail hand-off refactored onto
  the same path); `src/index.html`, `src/style.css`, `src/gallery.mjs`,
  `design/components.json` (contract `1.4.0`), `scripts/visual.mjs`,
  `src/sw.js` (shell `aerion-shell-v7`) and `scripts/build.mjs`;
  `scripts/pwa-smoke.mjs` now asserts the worker's own `VERSION` instead of a
  pinned generation; new contract fixtures `wish-v3`, `duplicate-wish-id`,
  `invalid-wish-kind` and `optional-wishes`.
- **Deliberately deferred:** reminders, dates or price ceilings on a wish, and
  sharing a wish — both are revisit triggers in ADR-0010. The gap strip still
  lists the first gaps of the active denominator; a finder that ranks gaps
  against the traveller's own ledger is the next step.
- **Evidence:** `npm test` 298/298 and all 31 gates on the final tree, including
  `test:perf` (688.1 KB raw → 195.6 KB gzip, 211 DOM nodes, 40.1 MB heap, FCP
  48 ms, 65 ms 5k-route atlas build), `test:a11y` (13 pages × 5 viewports ×
  2 themes), `test:visual` (130 page snapshots, 156 tokens × 2 themes, mutation
  self-test PASS), `test:workspace`, `test:browser` and `test:pwa`. On the
  published tree (`fa7f0c7`) the `container` and `verification` workflows and
  the Vercel preview passed; it merged as #54 (`04e549a`).
- **Review focus:** a wish never unlocks a collection and never enters a
  denominator, and its state is derived, so deleting a leg changes it; a wish
  and the Hangar resolve the same code through the same registry; the gap strip
  says only that the archive has no record; the phases come from the validated
  result, so a discarded or failed run shows none; the hand-off writes the
  canonical code and never submits the form.
- **Rollback:** revert the commit. The archive drops `wishes` through the
  declared `down` step, and the Explore world loses the wishlist, the brief tab
  and the phase tracker; no ledger field changes.
