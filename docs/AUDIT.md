# Repository audit

Status: snapshot dated 2026-12-13; it describes `v1.1.0-beta.1` at PR-44 and is not current. Precedence: [plan/README.md](plan/README.md#0-precedence).

Date: 2026-12-13 · Release: `v1.1.0-beta.1` · PR-44 review
(`feat/identity-tenancy`) on top of `main`, after PR-43 and the chart-table
redesign (#40). This audit supersedes the 2026-12-12 pass, which described the
PR-43 surface. Every row cites the artefact that proves it.

## 1. Method

Claims are verified from the checkout and the commands in
[`VERIFY.md`](VERIFY.md). Remote CI state, hosted deployments and live data
providers are called out where they could not be verified locally. A feature is
`Done` only when it has a passing automated check; `Partial` means it works with
a stated gap; `Planned` means it is specified but absent.

## 2. Runtime facts

| Fact | Evidence |
| --- | --- |
| Node `>=18`, zero runtime npm dependencies | `package.json`; Playwright is the only dev dependency |
| Python 3 standard library only | `server/service.py`, `server/local_model.py` |
| Browser app is hash-routed, vanilla ESM | `src/workspace.mjs`, `src/app.mjs` |
| 9,054 IATA airports with provenance | `data/airports.metadata.json` |
| 110,494 observed route-month segments, 12 months | `data/observations/*`; `npm run observations:verify` |
| 34 aircraft variants, 27 airlines, 16 families | `data/taxonomy.json`; `npm run taxonomy:check` |
| Schema v2 defined once, generated for JS and Python | `schema/archive.json`; `npm run schema:check` |
| SQLite WAL, revision CAS, 20-snapshot ring, audit log | `server/service.py` |
| Durable research runs: fence, checkpoint, idempotency key, bounded retry | `docs/adr/0004-durable-mission-runtime.md`; `server/test_research_runtime.py` |
| Optional loopback Mission DSL draft, disabled by default | `server/local_model.py`; `server/test_local_model.py` |
| Local identity: control DB, per-workspace SQLite, opaque sessions, invites, roles, audit | `server/tenancy.py`, `server/test_tenancy.py`, `scripts/tenancy-smoke.mjs` |
| Access review: invite and session revocation, ownership transfer, atomic audit | `server/tenancy.py`, `server/test_tenancy.py`, `scripts/tenancy-smoke.mjs` |
| Circle: passport v3 sealed with a content-consistency hash, two-sided follows, allow-listed shares, twins, moderation queue | `server/circle.py`, `server/test_circle.py`, `scripts/circle-smoke.mjs` |
| Tests: 196 JS, 219 Python | `npm test`, `npm run test:service` |
| Quality gates: a11y, visual, browser, workspace, tenancy, sync, circle, billing, PWA, perf, secrets | `scripts/a11y.mjs`, `scripts/visual.mjs`, `scripts/smoke.mjs`, `scripts/workspace-smoke.mjs`, `scripts/tenancy-smoke.mjs`, `scripts/sync-smoke.mjs`, `scripts/circle-smoke.mjs`, `scripts/billing-smoke.mjs`, `scripts/pwa-smoke.mjs`, `scripts/perf.mjs`, `scripts/secrets.mjs` |
| Brand assets generated and checked | `scripts/brand.mjs`; `npm run brand:check` |

## 3. Capability matrix

| Capability | Status | Evidence and remaining gap |
| --- | --- | --- |
| Flight CRUD and validation | Done | `src/core.mjs`; `test/core.test.mjs` |
| CSV import with dry run and report | Done | `src/import.mjs`; `test/import.test.mjs` |
| JSON backup and restore | Done | `src/schema.mjs`; service restore drill |
| Deduplication and merge audit | Done | Natural identity + `mergeFlight`; `test/core.test.mjs` |
| Atlas projection and antimeridian | Done | `src/atlas.mjs`; 5k-leg budget in `test/atlas.test.mjs` |
| Atlas layers, selection, camera restore | Done | `test/atlas.test.mjs` |
| Collection taxonomy and four states | Done | `src/taxonomy.mjs`, `src/discovery.mjs`; denominators visible |
| Gaps, firsts, passport, rarity floor | Done | `src/discovery.mjs`; `insufficient_sample` below the floor |
| Observed intelligence (BTS T-100) | Done | `server/service.py`; month on every row; unknown equipment preserved |
| Coverage console | Done | `GET /api/coverage`; `#/coverage`; matrix from manifests |
| Research runtime | Done | Fence, checkpoint, resume, retry, cancel, terminal `budget_exhausted` |
| Local-model draft | Done, opt-in | Loopback only, strict URL/shape checks, no ledger access |
| Public passport and widget | Done (local publish) | Allow-list, SHA-256 content-consistency hash, revoke; `src/widget.mjs` |
| Annual review and share cards | Done (local sharing) | Confirmed-only totals; token-only SVG; opt-in airport codes; `test/annual.test.mjs` |
| Experience shell and a11y gate | Done | 13 pages × 4 viewports × 2 themes; `npm run test:a11y` |
| Chart-table shell and page grammar | Done | Numbered masthead index, cover plate, ledger rows, annual poster; `src/index.html`, `src/style.css`; 104 visual snapshots |
| Visual regression | Done | 104 snapshots + mutation self-test; `npm run test:visual` |
| Performance budget | Done | `npm run test:perf` (bundle, FCP, atlas, DOM, heap) |
| Local identity and workspaces | Done, opt-in | `--tenancy`; separate DB per workspace; invite and session revocation, ownership transfer; `server/test_tenancy.py`; `scripts/tenancy-smoke.mjs` |
| Companion package staging audit | Done (`artefact.staged` is a proposed default, pending Owner sign-off, issue #390) | `POST /api/import/artefacts` writes one `artefact.staged` row per staged package with `bytes` and `files` only, as an upload writes `artefact.uploaded` and a deletion writes `artefact.deleted`; a refused staging writes none; `server/test_tenancy.py`; the row cannot be tied to the `workspace.imported` row of the import that consumes the package (§5) |
| Hosted accounts, OIDC, passkeys, Postgres + RLS | Planned | [`ARCHITECTURE.md`](ARCHITECTURE.md) §2 |
| Multi-device sync | Done (local JSON bundles) | `server/sync.py`; field-level LWW, tombstones, conflict restore; `npm run test:sync` |
| Passports, follows, shared logbooks, twins, reports, moderation | Done (local JSON exchange) | `server/circle.py`; no ledger access, opt-in both sides; `npm run test:circle`; hosted discovery and transparency report remain planned |
| Cloud subscriptions, quotas, invoices and model key | Done (provider-neutral) | `server/billing.py`; free-plan quota enforcement, owner self-cap, unpriced invoices, `0600` key; `npm run test:billing`; payment provider, checkout and tax remain planned |
| Installable PWA and offline shell | Done (static editable, single-user read-only; workspace online-only) | `src/sw.js`, `src/manifest.webmanifest`, `src/offline.mjs`, `src/archive-mode.mjs`, `src/archive-write.mjs`; cached classic and Atelier shells, API/private/operator responses never cached, static browser archive editable offline, single-user read-only stale mirror, workspace never mirrored and prior flags never authorize offline writes, Atelier recovery panel for retry/protected export/previous-copy restore; `npm run test:pwa`, `npm run test:tenancy`, `node scripts/next-smoke.mjs`; offline write queue and background sync remain planned |
| Live schedules, fares, booking | Not a goal | Requires licensed data; explicitly out of scope |
| Interface localisation | Partial | zh-CN copy only; locale-safe formatting is done |
| Broader open-data coverage | Partial | U.S.-touching T-100 only; coverage matrix states it |

## 4. Integrity invariants

These must not regress. Each has a check.

1. A route or number is never shown without source, month and semantics.
2. `Unknown` is never rendered as zero, empty or an error.
3. A research review requires a confirmed ledger flight that matches the target.
4. A public passport contains only allow-listed aggregates.
5. A snapshot with a mismatched content-consistency hash is rejected, as is a revoked one.
6. A late worker cannot publish under an old fence.
7. A model draft can never become evidence, a ledger row or a narrative.
8. Page CSS contains no raw colour; every token resolves.
9. Every state carries text and a border pattern, not colour alone.
10. No telemetry, paid API or runtime npm dependency without an explicit decision.

## 5. Known limitations

- The stable v1.1 release still needs the two-reviewer evidence admission and the
  production security review (#4). The beta does not fake either.
- Observed evidence covers segments with a U.S. endpoint only. Other regions are
  `not_covered`, not estimated.
- The interface is Chinese-only; the domain formatting is locale-safe.
- The service is loopback-only. Without `--tenancy` it is single-user; with it, several
  workspaces on one machine are possible, but the identity layer has no password
  and is a workflow boundary inside one OS account, not an authentication system.
  There is no hosted deployment.
- The optional local model drafts Mission DSL fields only. It is not an agent and
  cannot produce evidence, narrative or writes.
- Circle is a local file-exchange protocol, not a hosted network. A passport's
  content-consistency hash is a SHA-256 hash, so it proves integrity and revocation but
  not that a handle belongs to a person; trust comes from the out-of-band
  exchange. There is no discovery service, follower ranking, DM, push
  notification or transparency report.
- Offline reading never widens the archive boundary. The service worker caches
  only the shell and public data snapshots; `/api/` is network-only. A
  single-user node may mirror its last archive read-only into browser storage; a
  shared workspace is never mirrored, and no session token enters browser
  storage.
- Session review lists opaque handles, member, creation, last use and expiry.
  It is not device attestation: it cannot name a device, and revoking a session
  ends it on the next request rather than reaching into the client. Session
  revocation is scoped to the current workspace.
- A staged companion package (`POST /api/import/artefacts`) writes one
  `artefact.staged` row in the audit trail of the workspace the staging member
  belongs to, with the bytes received and the number of members the manifest
  declares and nothing else: no import token, member file name, member content
  or manifest hash. The import that consumes the package writes
  `workspace.imported` for the new workspace it creates, so the two rows cannot
  be tied together, and a refused staging leaves no row. The event name, its
  fields and the handling of a refused staging are a proposed default, pending
  Owner sign-off (issue #390).
- Billing is cloud tenant accounting, not payment. A cloud workspace starts on
  Free with a 10-brief monthly quota; paid plans are refused while the provider
  adapter is disconnected; invoices carry no price, currency or amount; the
  optional self-cap only tightens the plan quota; the loopback model key is a
  `0600` file that never enters SQLite, backups, logs or API responses.

## 6. Next audit

Re-run this matrix after hosted accounts and server-authoritative sync land, and add negative
cross-tenant tests to the evidence column before claiming isolation.
