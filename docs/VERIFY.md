# Verification

Status: current for `v1.2.0`; the table records the run of 2026-12-13, and later changes are noted in the paragraph below it and in the pull request that made them. Precedence: [plan/README.md](plan/README.md#0-precedence).

## Current release — 2026-12-13

`v1.1.0-beta.1`, PR-54 (`feat/hangar`) on top of `main` after PR-53 (merged as #50).
The following ran locally on macOS with Node 22.23.2, Python 3.9.13 and
Chromium 1248 unless noted.

| Check | Result |
| --- | --- |
| `npm run tokens:check` | `src/tokens.css matches 2.0.0` |
| `npm run brand:check` | 8 assets match the generator and tokens |
| `npm test` | 273 / 273 pass |
| `npm run test:service` | 219 / 219 pass (includes device-sync, Circle, local-model-key, access-review and 23 billing tests) |
| `npm run test:sync` | pass (base bundle, idempotent replay, field conflicts + restore, field-level merge, read-only token, tombstones, epoch refusal, cross-site refusal, browser panel and export) |
| `npm run test:circle` | pass (passport v3, month aggregates, browser import, two-sided follow, opt-in share, twin, no-ledger-access, revoked passport/share rejection, moderation) |
| `npm run test:billing` | pass (cloud plan, quota, provider refusal, unpriced invoice, reconciliation, key rotation, browser readout) |
| `npm run test:pwa` | pass (manifest, icons, worker control, shell cache, no API cache, read-only offline mirror, refused offline write, reconnect) |
| `npm run test:a11y` | 13 pages × 5 viewports × 2 themes pass |
| `npm run test:visual` | 130 snapshots + mutation self-test pass (the PR-54 baseline is additive: no existing value changed) |
| `npm run test:browser` | pass, zero page errors, mobile layout |
| `npm run test:workspace` | pass (runtime, evidence, coverage, auth, mobile) |
| `npm run test:tenancy` | pass (claim gate, HttpOnly cookie, per-workspace isolation, roles, invite and session revocation, ownership transfer, audit, export-then-delete, owner re-entry, cross-site refusal) |
| `npm run test:perf` | 602.0 KB raw → 171.1 KB gzip, FCP 92 ms, atlas 5k 74 ms, 211 DOM, 33.5 MB heap |
| `npm run secrets:check` | 264 tracked files, no credential patterns |
| Data and release checks | `data:check`, `observations:check`, `entities:check`, `bench:check`, `agent:eval:check`, `plan:eval:check`, `test:bench`, `drill:restore`, `npm audit` pass |

Screenshots (not committed): `.tmp/design/app/` holds the chart-table shell
evidence — desk, atlas, ledger, collections, research, profile, annual, coverage,
knowledge, detail and settings at 1440 and 390 in light and dark, including the
annual poster and the self-contained share card. Identity evidence:
`.tmp/tenancy/gate-claim-desk.png`, `gate-claim-dark.png`,
`gate-claim-mobile.png`, `gate-reenter.png`, `panel.png` (owner settings) and
`viewer.png` (read-only settings), captured from the real service through
`scripts/tenancy-smoke.mjs`. Access-review evidence:
`.tmp/access-review/settings-1440.png` and `settings-390.png`, showing the
owner roster, a pending invite with revoke, two active sessions with one
revocable row and the audit trail. Sync evidence: `.tmp/sync/panel-1440.png`,
`panel-390.png` and `panel-390-dark.png`, captured by `scripts/sync-smoke.mjs`
from a real service after a forced field conflict. Circle evidence:
`.tmp/circle/panel-1440.png`, `panel-390.png` and `panel-390-dark.png`,
captured by `scripts/circle-smoke.mjs` after a real passport import, two-sided
follow and shared-logbook import. Billing evidence: `.tmp/billing/panel-1440.png`,
`panel-390.png` and `panel-390-dark.png`, captured by `scripts/billing-smoke.mjs`
after a real plan quota, self-cap, invoice, reconciliation and key rotation. PWA
evidence: `.tmp/pwa/offline-1440.png` and `offline-390.png`, captured by
`scripts/pwa-smoke.mjs` after an offline reload of a mirrored ledger. Older evidence:
`.tmp/ui-before/`, `.tmp/ui-after-final/` and `.tmp/ui-demo/`. Brand evidence:
`.tmp/brand/rail-light.png`, `rail-dark.png`, `gallery-brand.png`, `widget.png`
and `mobile.png`; the committed social card is `brand/social.png`. Annual card
exports: `.tmp/brand/annual-2025.png`, `annual-2025.svg` and `flight-share.png`.

Known limits: sharing is local-only in this release — the owner downloads the
card, nothing is uploaded or indexed, and there is no hosted link or Open Graph
endpoint. The browser rasterises SVG to PNG, so PNG export needs
`canvas.toDataURL`; SVG export does not. Local identity is opt-in and has no
password; it separates workspaces for people sharing one OS account but is not
an authentication system, and claiming an owner inside the container is refused
because the client address is not loopback. Device sync exchanges a plaintext
JSON file by hand: clocks are wall clocks, bundles are capped at 1,000
operations / 5 MB, there is no background replication, and the read-only pairing
token protects the loopback API rather than the file. Circle is a local
file-exchange protocol, not a hosted network: a passport signature is a SHA-256
content hash, not proof of human identity; there is no discovery, follower
ranking, DM, push or transparency report, and documents are capped at 512 KB.
Billing is cloud tenant accounting with a provider-neutral adapter, not a
payment system: a Free tenant has a 10-brief monthly quota, the optional
self-cap only tightens it, invoices carry no currency, tax or amount, and no
paid plan can be purchased while no provider is connected. A self-hosted node
is not a cloud tenant. The offline shell caches only the interface and public
data: `/api/*` is never cached, a shared workspace archive is never mirrored to
the browser, and offline writes are refused rather than queued. The loopback
model key is only
as private as the workspace directory, and a gateway that ignores the Bearer
header is outside this boundary. The committed browser smoke is timing-sensitive in CI: run `49063223750`
timed out at `scripts/smoke.mjs:25` while waiting for the atlas zoom, and
passed unchanged on rerun, so a single red browser step is retried before it
is treated as a regression. The mission-evidence step failed the same way until
2026-12-17, when it was found to race the scroll reveal (48 failures in 204
probe rounds on `230211a`); the journey now runs with scroll animation off and
asserts the product's own scroll behaviour in a separate context
([ADR-0024](adr/0024-route-scroll-and-journey.md)). Interface icons are inline
SVG from one table ([ADR-0025](adr/0025-interface-icons.md)); `test/icons.test.mjs`
refuses any symbol in `src/` that is not on a written allow-list, so a character
cannot return as an icon. The aviation tool gateway
([ADR-0026](adr/0026-aviation-tool-gateway.md)) declares twelve tools in
`server/aviation_tools.py` and registers no provider, so `GET /api/tools`
answers `not_configured` for every tool on a node with no adapter and the
node's outbound hosts are unchanged; its 57 unit tests (no network) and 12
route tests over a real loopback node brought `npm run test:service` to
392 / 392 on 2026-12-18. Number formatting follows the product locale,
not the host: the fifteen host-locale calls in `src/app.mjs` and the compact
count in `src/workspace.mjs` now go through `formatNumber` and `APP_LOCALE`
(`zh-CN`), and `npm run test:locale` (port `LOCALE_PORT`, default 4193) records
one long leg in a `zh-CN` browser and in a `de-DE` browser and requires the
route table, the route detail and the passport card to read the same in both
while the host itself formats the number differently; the share card keeps
`en-US`, the locale of its own copy, in one named constant. The Atelier
environment clock rendered in the browser's own locale
(`Intl.DateTimeFormat(undefined, …)`); it now takes the interface language the
shell selected and redraws when that language changes, and the source scan
refuses `undefined` as well as an omitted argument. 32 `localeCompare`
calls in `src/` still follow the host collation and `formatDateTime` /
`formatClock` still render in the viewer's time zone — both are open in #114.
The Circle twin direction avatar is covered by that
gate and by code, not by a screenshot. The flight verification engine
([ADR-0027](adr/0027-flight-verification-engine.md)) verifies one leg against
the gateway's tools in `server/verification.py` — identity before facts, six
separate dimensions, a proposal that fills only a blank field — and abstains
without a single call while no provider is configured, so the node's outbound
hosts are still unchanged. Its evaluation (`bench/verify_eval.py`, 1,665 frozen
cases) reports 690 identities named by search with none wrong (Wilson lower
bound 99.609 %), 1,163 registrations and 650 codeshares verified with none
wrong, 6,050 values verified with none wrong or missed, 60 of 60 disagreements
reported as conflicts, unknown preservation 1.0, traceability 1.0 and
determinism 1.0, against a first-candidate baseline that gets 269 of 840
identities wrong; `bench/verify_changes.mjs` applied all 1,200 change sets to
the real ledger with no state, denominator or assumed-value violation. Its 56
unit tests and the evaluation's 14 brought `npm run test:service` to 448 / 448
and `npm run test:bench` to 31 / 31 on 2026-12-18, with `npm test` at
516 / 516. The Docker image build is
verified by the CI `container` job, not locally (no daemon); the two-reviewer
evidence admission and the production security review (#4) remain open; the
hosted multi-tenant node is merged and is not deployed
([#106](https://github.com/HugoXK/aerion/issues/106)). Every top-level document
carries a status line and one order of precedence (`docs/plan/README.md` §0);
`test/docs.test.mjs` fails when a document has no status line, names an older
release or is dated in the future. Hosted operations
([ADR-0028](adr/0028-hosted-operations.md)) adds what an operator needs once the
node runs: `GET /api/admin/metrics` behind the operator token (counts and status
classes per route label, seventeen latency buckets, storage, the scheduler's
backup result), a request id the node makes on every response and writes to that
request's log line, `AERION_SUPPORT_URL` and `AERION_STATUS_URL` shown to a
traveller on a sign-in failure and on a server error,
`deploy/hosted/scheduled-backup.sh` and `hosted-check.sh` with their timer
units, a static operator status page and sections 12 and 13 of `docs/DEPLOY.md`.
Measured on 2026-12-18: `server/test_metrics.py` 17 tests and
`server/test_hosted_ops.py` 15 tests over a real loopback node,
`npm run test:service` 480 / 480, `npm test` 526 / 526, `npm run test:admin`
pass, `npm run test:perf` 199.8 KB gzip of the 200.0 KB first-visit budget
(204,561 of 204,800 bytes; `src/support.mjs` is loaded on demand and is not
charged), `npm run secrets:check` 1,647 tracked files. Its limits: the metrics
live in the process, so a restart clears them and there is no history; a p50 or
p95 is the upper bound of a bucket; a failed GitHub sign-in has no request id to
quote; the support line is not on `next.html`; the systemd units have not been
loaded anywhere and `status.html` has not been published; the `--compose` path
of the two scripts runs in the CI container job, not on the machine that
measured this (no Docker daemon).

The annual review and the share cards load on demand (2026-12-18). `src/app.mjs`
reaches `./annual.mjs` and `./share-card.mjs` with a dynamic `import()` only
when the traveller opens the annual page or asks for a card, and the annual view
is built when the router opens its page rather than on every `render()`. The
first-visit set measured by `npm run test:perf` falls from 52 files and 204,561
gzip bytes to 49 files and 199,121 bytes (194.5 KB of the 200.0 KB budget,
5,679 bytes of headroom): `annual.mjs` (2,138 B), `share-card.mjs` (3,277 B)
and `taxonomy.mjs` (208 B, reached only through the review) leave the entry
graph, while `app.mjs` grows by 163 B and `workspace.mjs` by 20 B.
`npm run test:browser` asserts that a first visit does not fetch the two modules
and that opening `#/annual` does; `test/annual.test.mjs` pins the dynamic
imports, the visibility gate and the router hook. Measured on 2026-12-18: the
36-gate battery all exit 0, `npm test` 527 / 527, `npm run build` 74 files,
`npm run test:perf` first contentful paint 88 ms, atlas build (5k) 72 ms, 374
DOM nodes, 42.6 MB heap, `npm run test:a11y` 278 audits, `npm run test:visual`
278 snapshots, `npm audit --omit=dev` 0 vulnerabilities. Its limits: the
service worker still precaches both modules, so the bytes are fetched in the
background after the first paint and the first-visit figure is not the total
download; the first open of the annual page waits for the module and shows
“正在加载年度回顾…” until it arrives, and a failed load is shown as
“无法加载年度回顾：…” rather than as an empty page; the annual view is no
longer rebuilt while its page is detached, which
[ADR-0008](adr/0008-lazy-view-mounting.md) records as the behaviour of every
page; no other request in the first-visit graph changed.

The first run opens three real doors (2026-12-18). An archive with no flight
shows three cards on the overview — paste, import, add — and hides the single
call to action they replace. Each card opens a channel that already exists, and
`npm run test:browser` walks all three in a fresh browser context per door: the
paste door opens `#ingest`, focuses its text box and files a proposal without
writing a leg; the import door opens the real file chooser and previews one CSV
row; the add door opens `#/add`, focuses the form and writes a leg. The rules
live in `src/first-run.mjs`: the cards disappear for an archive with any flight
of any status, any draft, a proposal waiting for a decision, a read-only member,
an offline read-only archive or a dismissal, and `test/first-run.test.mjs`
proves that the copy and the static section carry no digit, date, flight number
or code. When a change turns an archive with no confirmed flight into one that
has one, the unlock panel names that leg from its own data, states a missing
field as missing and says so when the marketing carrier is shown in place of an
unrecorded operator. A dismissal is an optional `settings.firstRunDismissedAt`
written without a schema bump ([ADR-0029](adr/0029-first-run-and-settings.md)).
Measured on 2026-12-18: the 36-gate battery all exit 0, `npm test` 540 / 540,
`npm run build` 75 files, `npm run test:perf` 197.4 KB of the 200.0 KB
first-visit budget (202,186 of 204,800 bytes, 50 files, 2,614 bytes of
headroom), first contentful paint 120 ms, atlas build (5k) 73 ms, 392 DOM
nodes, 42.6 MB heap, `npm run test:a11y` 278 audits, `npm run test:visual` 278
snapshots, `npm run test:browser` pass with zero page errors, `npm run
test:workspace` and `npm run test:tenancy` pass with the first-run checks added,
and `npm run test:pwa` passes on `aerion-shell-v22`. Its limits: a dismissal in
a shared workspace is archive-wide and cannot be undone; the cards are
Chinese-only and are on the app shell, not on `next.html`; the sentence about
the first route holds under the default atlas filters only; the ledger page's
own paste copy still says “不联网、不调用模型” while the parser loads the search
index from the node; only Chromium was measured.

A leg states the clock someone wrote (2026-12-18). Schema v7 adds five optional
fields to `flight` — `departureTime`, `arrivalTime`, `arrivalDate`,
`departureZone`, `arrivalZone` — and two field types: `time` stores `H:MM` or
`HH:MM` as `HH:MM` and refuses seconds, a 24th hour, a meridiem word and an
offset; `zone` accepts an IANA-shaped name and refuses `UTC+8` and `+08:00`,
and no name is ever looked up ([ADR-0030](adr/0030-leg-times.md)). `identity`,
`identityFallback` and `conflictFields` are untouched, so `flightKey` is
byte-identical with and without a clock, and `migrations["6"]` declares
`up: []`. The paste channel proposes a time only where a clock can be written,
with a span, and reports rather than guesses: a reading with seconds or an
offset, or behind a duration or boarding label, is not proposed; an unanchored
time is read in the order it was written, with a warning; an arrival date is
proposed only from a second stated date. The ledger shows `时刻` and `时区` rows
only when the leg states them, with `时间未记录` for a missing half and `(+N)`
from the two stated dates; the form gains two `type=time` inputs, an arrival
date and two zone inputs. Measured on 2026-12-18: the 33-gate battery all
exit 0 (`npm run test:visual` on `VISUAL_PORT=4205`, because another process
held port 4200 on that machine), `npm test` 554 / 554, `node --test
test/leg-times.test.mjs` 10 / 10, `npm run test:service` 480 / 480, `npm run
test:bench` 31 / 31, `npm run schema:check` green for JavaScript and Python,
`npm run test:perf` 198.3 KB of the 200.0 KB first-visit budget (203,082 of
204,800 bytes, 50 files, 1,718 bytes of headroom), first contentful paint
64 ms, atlas build (5k) 85 ms, 392 DOM nodes, 45.2 MB heap, `npm run test:a11y`
278 audits, `npm run test:visual` 278 snapshots on Chromium 145.0.7632.6, `npm
run secrets:check` 1,657 tracked files. Its limits: a zone is checked for shape
only and nothing resolves one; a time is a clock reading and not an instant, so
no duration and no comparison across zones exists anywhere; the paste channel
proposes no zone; the journal row and the share card do not show the clock; the
labels are Chinese; an edited value on a proposal for a leg that does not exist
yet is stored unvalidated and the approval is lost, which every field does
today ([#145](https://github.com/HugoXK/aerion/issues/145)); only Chromium was
measured.

Verification workbench (2026-12-18). `#/verify` adds a keyboard-first room
that reviews the archive's verification findings — missing date, unknown
aircraft type, codeshare/operating-carrier conflict and unconfirmed passenger
experience — together with reports supplied by the traveller from local files.
The workbench opens no HTTP route and fetches nothing: reports are validated
in the browser, evidence is kept text-only (no links, images or HTML), and
loading or navigating to the room writes nothing. Every accept, edit, reject
or bulk decision creates a persisted change set through the existing
`proposeChangeSet`/`approveAndCommit` path, with evidence ids, the leg's base
revision and audit entries (`change.propose`, `change.approve`, `change.edit`,
`change.reject`); a stale base or duplicate decision follows the existing
change-set conflict and idempotency rules, and a bulk decision is refused
unless every item cites the same single evidence kind. The room is in
`scripts/design-matrix.mjs` (`#verify-summary[data-ready=true]`) and is
mounted lazily. Measured on 2026-12-18: `npm test` 565 / 565, `node --test
test/verification-workbench.test.mjs` 11 / 11, `npm run test:service`
480 / 480, `npm run test:workspace` pass (runtime, evidence, coverage, auth,
mobile), `npm run test:browser` pass (zero page errors, workbench at 390 px
with keyboard bulk accept, reload persistence, edit/reject, base=3, evidence
ids and audit kinds; no write on open/load), `npm run test:a11y` 288 audits
(14 pages, the new verify room included), `npm run test:visual` 288 page
snapshots on Chromium 145.0.7632.6 plus the mutation self-test after adding
the verify baseline, `npm run build` pass (77 files shipped), `npm run
test:perf` pass (first visit 197.5 KB of the 200.0 KB budget, FCP 184 ms,
atlas build 340 ms, 392 DOM nodes, workbench DOM 698 / 1500 for 500 legs —
4 groups, 30 rendered items, 917 findings, 0 reports), `npm run secrets:check`
1,666 tracked files with no credential patterns. Its limits: a supplied report
is a local JSON file and is not signed or authenticated; evidence text is
whatever the report carries; only the four named finding kinds are grouped;
finding suggestions are proposals until committed; the room is keyboard-first
and tested at 390 px, and only Chromium was measured.
A node with an operator receives data reports (2026-12-18). A traveller's report
about an entity page had two ways out — copy it, or open a pre-filled GitHub
issue — and the operator of a hosted node never saw it. `buildReport` now also
returns the five parts the page already previews (`subject`, `reason`, `note`,
`asOf`, `tier`, clipped per code point), and a 「提交给节点运营方」 button
appears only when the node says the session is a workspace session of an
operator; the receipt is shown only when its id matches `^rp_[0-9a-f]{16}$`
([ADR-0031](adr/0031-node-report-queue.md)). `POST /api/reports` stores exactly
those five parts with no identity column, rate-limits per session through a
SHA-256 digest of the session id (5 a minute, checked after validation), refuses
at 500 open or 5,000 stored, and answers `201 {"report": {id, receivedAt,
status}}`; it is 404 without the identity layer and without an operator token on
the node. The console carries counts in its overview and fetches the
traveller's words only when the operator clicks 「读取报告」; triage writes
`accepted`, `rejected` or `duplicate` with a note into an append-only
`report_events` and a text-free `report.triaged` audit row. Measured on
2026-12-18 on the branch rebased on `0004d96`, which carries the verification
workbench and the workflow runtime: the 35-gate battery all exit 0, `npm test`
567 / 567, `npm run test:service` 501 / 501 (the 10 report-queue tests among
them), `npm run test:bench` 50 / 50, `npm run aviation:eval:check` holding,
`npm run test:perf` 199.9 KB of the 200.0 KB first-visit budget — 204,685 of
204,800 bytes in 50 files, 115 bytes of headroom, where `0004d96` itself
measures 203,952 bytes and has 848 — first contentful paint 56 ms, 392 DOM
nodes, 23.4 MB heap, `npm run test:a11y` 288 audits, `npm run test:visual` 288
snapshots on Chromium 145.0.7632.6, `npm run test:admin` 78 admin requests
across two node lifetimes with 0 × 429, `npm run secrets:check` 1,672 tracked
files. Its limits: any
member, a viewer included, may file a report because a report writes no archive
state, which is the maintainer's call to confirm; the traveller cannot learn the
outcome, since the receipt is an id and nothing reads a status back; reports
live in the control database with no identity column, so they are not deleted
with a workspace and no route deletes one; the queue is per node, with no mail
and no forwarding; the console's text is fetched only on request; no container
step ran on this machine and only Chromium was measured.

Experience-goal planner and provider-neutral offers (2026-12-19). `server/goal_planner.py` searches the pinned BTS T-100 observation pack for an experience goal: it applies hard constraints first (date coverage, avoided carriers, connection limit, budget, connection time), combines one observed month's scheduled passenger segments up to the goal's connection limit, carries schedule/equipment/source evidence on every candidate, and returns the Pareto front plus a weighted ordering inside the front instead of one "best". `server/offer_gateway.py` is the provider-neutral adapter over `search_flight_offers` / `reprice_offer`: search results are never available before re-pricing, every quote carries source, retrieved-at and expiry, missing provenance is refused, and expired or unavailable quotes are not shown as available. No provider is registered in the product: `POST /api/plan` returns local observation candidates with `offers.status = not_configured` and an empty offer list, never calls a tool and never causes egress (ADR-0026). The research page gains a lazily imported `src/goal-planner.mjs` panel (no amount is shown without an available re-priced quote; static mode says no node data and shows no offer), precached in the service-worker shell. `#76` permanent memory supplies home airport, cabin, budget/currency, holiday window, connection time, carrier preference and trade-off weights; trip-scoped memory is ignored. Fixture providers exist only in tests and the planner evaluation. Measured on 2026-12-19 on branch `feat/77-discover-planner-offers` from main `baa9970`: `npm test` 588/588 pass, `npm run test:service` 551/551 tests OK (including 13 planner/offer unit tests and 4 planner route HTTP tests), `npm run test:bench` 57/57 OK, `npm run plan:eval:check` holds (8 local-model cases plus 6 planner contract cases: local-only, uncovered dates, memory preferences, Pareto front, fixture offer, expired offer), `npm run agent:eval:check` holds, `npm run verify:eval:check` 0 violations, `npm run test:browser` PASS including the planner panel in static mode showing no offer, `npm run test:workspace` PASS including the node planner panel showing candidates with no price and "未配置报价提供方", `npm run test:pwa` PASS with the planner module in the shell cache, `npm run test:a11y` PASS 288 audits, `npm run test:visual` PASS 288 page snapshots and 160 tokens × 2 themes, `npm run test:perf` PASS with first-visit bundle 194.6 KB gzip under the 200.0 KB budget (47 files, 713.3 KB raw; on-demand 41 files, 369.9 KB raw → 123.3 KB gzip), `npm run build` 83 files shipped, and `npm run secrets:check` 1704 tracked files with no credential patterns. Limits: the observation pack is monthly historical evidence with no clock times or cabin product data, so connection time and cabin stay unknown; no offer provider is configured by Owner decision (2026-12-19 03:55Z), so prices, budget and real availability stay unknown and only local-data-only candidates are produced; the curated route search uses one observed month per itinerary; real offers remain blocked on the paid API, egress host and commercial-terms decision; only Chromium was measured.

## Historical log

The entries below are the running record from the v0.9 foundation to the beta.
They are kept verbatim for traceability.


- Original /mnt/data/aerion-v0.1.zip not found; prior chat summary reviewed, no original source diff possible.
- Homepage source reviewed locally; live homepage and OurAirports/Natural Earth terms consulted.
- OurAirports raw CSV downloaded; SHA-256 recorded; transformed dataset contains 9,054 unique IATA-coded non-closed airports.
- npm test: 11/11 pass (schema, validation, import, CSV, geodesic, public confidentiality, mission lifecycle, discovery, specific targets, evidence, worker concurrency).
- npm run build: pass.
- Chromium real browser smoke: isolated demo, flight create/edit/delete, reload persistence, discovery, mission, CSV import, JSON restore, aggregate export, widget and 375px responsive width. Initial restricted shell blocked browser launch; verified through permitted local execution.
- Playwright pinned development-only; zero runtime npm dependencies.
- GitHub repository HugoXK/aerion is public (since 2026-12-11). Issues #1–4 and PR #5 record the v0.9 review.
- No real flights, credentials, live flight sources or payment service included.

CI compatibility: the first browser-CI run failed at Playwright installation because ubuntu-latest resolved to Ubuntu 26.04, unsupported by the pinned Playwright release. CI is pinned to Ubuntu 24.04; inspect the rerun for the final outcome. Unit tests and build passed even on the failed run.

Reliability update: 14 unit/integration tests pass. Added previous-snapshot recovery, original-corrupt-data preservation, stale-tab write rejection and backup-quota failure coverage. Flight mutations recompute mission progress. Storage comparison is optimistic detection, not a transactional cross-tab lock; simultaneous writes still require an IndexedDB/Web Locks migration for full concurrency guarantees.

Cross-tab reliability upgrade: browser saves and recovery now use an exclusive Web Lock plus snapshot comparison. The UI refuses writes on unsupported contexts rather than silently using unsafe concurrency. Added a data center with reload, backup download and previous-save recovery, and 20-row ledger pagination. The browser smoke test races two independent tabs and requires exactly one winner.

Reconstructed Studio: local workspace browser journey and archive browser journey passed. Initial workpace browser run exposed static JSON response failure, which was fixed and retested. Remote CI must be checked for the latest commit.

Contract v2 update: `npm test` passes 32/32, `npm run test:service` passes 11/11, and `npm run schema:check` reports no drift. The fixture corpus under `test/fixtures/contracts/` is run through both the JavaScript and Python validators; the 50k-flight migration is checked in both runtimes. Both local browser smoke journeys pass after the canonical field rename.

Ledger v2 update: `npm test` passes 44/44 (the new `test/ledger-v2.test.mjs` covers the reconciliation matrix, user-edit precedence, status semantics, v1 round-trip, CSV round-trip, private-field export and audit bounds), `npm run test:service` passes 11/11, `npm run schema:check` reports no drift and `npm run build` passes. The browser smoke now asserts `已飞` / `计划` badges, cabin/seat persistence and that private seat values never appear in `profile.json`; both browser smoke journeys pass locally.

Import v2 update: `npm test` passes 55/55, including `test/import.test.mjs` (adapter detection, Chinese/aliased and explicit mapping, dry-run/apply parity, duplicate ids, forced save failure, report hash/sample and a 10k-row preview under a provisional 5s budget). `npm run test:service` passes 11/11, `npm run schema:check` reports no drift and `npm run build` passes. The browser smoke imports a custom-header CSV through the explicit mapping panel, downloads the report, rolls back to the prior snapshot and re-imports; both browser smoke journeys pass locally.

Collection discovery update: `npm test` passes 66/66, including `test/discovery.test.mjs` (taxonomy dataset integrity, completion arithmetic and family invariants, excluded-with-reason, unknown codes, airline states, rarity threshold, deterministic passport/firsts/collection output, scheduled/cancelled exclusion and distance-sorted gaps). `npm run taxonomy:check` reports no drift for `2026.12.1` (34 variants, 27 airlines). `npm run test:service` passes 11/11, `npm run schema:check` reports no drift and `npm run build` passes. The browser smoke asserts the taxonomy version and completion denominator in the catalogue and the `insufficient_sample` rarity state; both browser smoke journeys pass locally.

Profile snapshot update: `npm test` passes 73/73, including `test/profile.test.mjs` (SHA-256 vectors, allow-list equality, preview/publish byte equality and freezing, private-marker fuzz, revocation refusal, tamper/extra-field/old-version rejection and flown-only aggregation). The widget smoke publishes `profile.json`, renders five aggregate metrics, revokes it, and asserts the widget refuses the revoked snapshot with `revoked_snapshot`. `npm run test:service` passes 11/11, both generated-data checks report no drift and `npm run build` passes.

Data registry update: `npm test` passes 83/83, including `test/data-registry.test.mjs` (valid manifest, missing licence, checksum mismatch, validation matrix, freshness, one code per coverage cell, dataset-removal flip, airport parser with ICAO/municipality, no-op re-parse, referenced-removal guard and recovery, large-removal guard and coverage scope). `npm run data:check` validates both manifests and generated `ATTRIBUTION.md`; `npm run data:report` reports freshness. `npm run test:service` passes 12/12, including the manifest-derived coverage matrix. `npm run schema:check`, `npm run taxonomy:check` and `npm run build` pass. The workspace smoke checks `#/coverage`, the table legend and the per-cell dataset version; both browser smoke journeys pass locally.

Design system update: `npm test` passes 99/99 including `test/design-system.test.mjs` (generated CSS drift, one-pixel token mutation sensitivity, light/dark group parity, token coverage, no raw hex in page CSS, every `var(--…)` resolving, WCAG AA contrast for text and map graphics, status text/pattern non-colour semantics, one-to-one component contracts and renderers, and a complete visual baseline). `npm run test:a11y` passes six pages × four viewports × two themes, including keyboard focus rings and 24px target sizes; the gallery renders 34 components in default, loading, empty and error states. `npm run test:visual` passes 48 style snapshots, and its self-test proves a token mutation fails while a text edit does not. `npm run test:perf` reports 59.5 KB gzip for HTML/JS/CSS, 144 ms FCP, 527 DOM nodes on the overview, 25.1 MB JS heap, a 70 ms 5k-route build and a sub-millisecond camera step. Both browser smoke journeys pass locally.

Atlas v1 update: `test/atlas.test.mjs` covers layer labels/markers/status mapping, two-way route grouping with priority, layer filtering and selection, PVG–LAX antimeridian segment continuity, camera zoom/pan/restore determinism, deterministic airport clustering and a 5k-leg build under the recorded 1.5s budget. The browser smoke focuses a route row, presses Enter, asserts the detail and `aria-selected`, zooms the map with `+`, reloads and asserts the camera viewBox persisted, then hides the flown layer and asserts both the map and the list become empty. Camera zoom/pan updates only the SVG viewBox instead of rebuilding the route DOM. The workspace smoke passes and `npm run build` copies the atlas module.

Remote submission: the local `github.com:443` transport was unavailable, so the 19 foundation commits and the follow-up fixes were uploaded with the REST Git Data API, the matching `feat/*`, `docs/v1-plan` and `v1.0-integration` refs were created, and `HugoXK/aerion@main` now points at `e39a9f21`. Actions run `48706792028` passed every step: schema, taxonomy, data, tokens, Python service, 99 JavaScript tests, build, Playwright install, a11y, visual, perf, both browser journeys and `npm audit`. The Linux runner exposed two platform assumptions that local macOS runs missed: native date fields move focus into their shadow tree (`:focus-within` now keeps the ring) and Chromium reports the initial `medium` outline width as 3px on macOS but 0px on Linux (the snapshot now normalises an unpainted outline and the visual baseline was regenerated). Both are covered by the a11y/visual gates that failed before the fix.

Wikidata entity pack and equipment crosswalk (PR-11 / AER-023, AER-024): eight pinned SPARQL queries produced 6,208 bilingual entities (1,595 airlines, 176 aircraft, 4,437 airports) and cached raw results for 2,861 airline rows, 3,968 airline-alias rows, 414 manufacturer-aircraft rows, 238 taxonomy-variant label rows, 160 variant-alias rows, 2,558 aircraft-alias rows, 8,550 airport rows and 26,706 airport-alias rows. Every cache has a `.meta.json` sidecar binding the query hash, row count, byte count and result hash; `entities:verify` recomputes the query, cache, pack, crosswalk, index and both manifest hashes. The equipment crosswalk is 21/34 mapped (61.8%), 0 ambiguous, 9 family-only and 4 no-match; family aggregates such as `Airbus A320 family` are never published as specific identities, and `matchedOn` records the winning name/alias/designator for every mapped row. Label coverage is 6,208/6,208 in both languages; extra aliases are 5,329 English and 2,605 Chinese. `npm test` passes 120/120, `npm run test:service` passes 14/14, and `data:check`, `entities:verify`, `entities:check`, `schema:check`, `taxonomy:check`, `tokens:check` and `build` pass. `test:visual` passes 48 snapshots with its mutation self-test, `test:a11y` passes 6 pages × 4 viewports × 2 themes, `test:perf` reports 61.1 KB gzip, and the workspace smoke asserts the coverage table, the entity/crosswalk table, Wikidata QID links, attribution text and mobile layout.

BTS T-100 observation pack (PR-12 / AER-025): twelve monthly partitions (2025-10 … 2026-09) contain 110,494 performed international segments with a U.S. endpoint. The adapter excludes 121 zero-departure reported segments and rejects foreign-to-foreign rows defensively (the publisher already reports zero for 2026-07 and 2026-09 probes). A versioned 129-code crosswalk maps 98 BTS aircraft types to one ICAO 8643 designator (95,883 observations, 86.8%), keeps 15 bundled labels `ambiguous` with candidate designators, and leaves 16 generic/waivered/unclear labels `unclassified`; the other 14,611 observations carry `unknown_equipment` with the raw BTS code and description. A rebuild of an unchanged month is a byte-identical no-op, and an upstream CSV hash change is refused without `--accept-revision`. `npm test` passes 130/130, including `test/observations.test.mjs` (RFC 4180 parsing, exclusion matrix, derived unknown equipment, part tampering, ZIP reading, committed-pack hashes/geography/crosswalk completeness) and the new partitioned-manifest row-count case. `npm run test:service` passes 17/17, including month enumeration, required-month errors, unknown-equipment filtering and filtered totals. `npm run data:check`, `observations:verify`, `observations:check`, `schema:check`, `taxonomy:check`, `tokens:check`, `entities:verify`, `entities:check` and `build` pass. `test:visual` passes 48 snapshots with its mutation self-test, `test:a11y` passes 6 pages × 4 viewports × 2 themes after giving the new scroll container a focus ring, and `test:perf` reports 63.0 KB gzip and 603 DOM nodes. The workspace smoke asserts the observation month label, totals, unknown-aircraft rows, carrier filtering, empty state and mobile layout.

Product Reset R0 (fix/product-integrity): the deep-polish pass fixed correctness rather than adding surfaces. Shared helpers now define confirmed flight (`flown`/`diverted`), airline experience (marketing ∪ operating) and equipment change once for the catalogue, atlas and detail views. The catalogue reads the real `aircraftActual` field, shows confirmed vs pending counts, and the detail page no longer fabricates a model lookup. The ledger keeps planned and actual aircraft, never silently rewrites a manual status when the date changes, accepts names with an explicit ambiguity error, and warns when an imported file has no status column. Research stores `targetVariant`/`targetAirline`/`cabin`, matches them against BTS observations with directional evidence and an explicit scope, and refuses a review without a confirmed, dated, airport-matching and target-matching leg. The public profile now has two honest paths: JSON export and a real local `/profile.json` publish/revoke backed by SQLite. Navigation is five primary destinations plus four utilities. Verification: `npm test` 132/132, `npm run test:service` 22/22 (target validation, observation evidence, coverage gap, review gating, profile publish/revoke), browser smoke and workspace smoke pass, `test:visual` 48 snapshots, `test:a11y` 6 pages × 4 viewports × 2 themes, `test:perf` 67.7 KB gzip / 626 DOM nodes, and `data:check`, `observations:verify/check`, `schema:check`, `taxonomy:check`, `tokens:check`, `entities:verify/check`, `build` pass.

Operations and AviationBench (PR-16 `feat/hardening`, PR-17 `release/ops-bench`): the local API now validates evidence URLs with an SSRF guard that resolves the host on write and fails closed on a mixed public/private DNS answer, revalidates every hypothetical redirect hop, rate-limits each client IP, scans tracked files for credential patterns and documents the trust boundary in `docs/THREAT_MODEL.md`. The theme control persists system/light/dark, a skip link and keyboard focus are asserted, and stored `<img onerror>` content is proven to stay text. Boot now binds first, runs migrations in a thread, exposes `/healthz` (liveness) and `/readyz` (503 while `migrating`), serialises upgrades with a private lock, writes a private pre-migration database copy, refuses to serve on failure, and emits JSON logs from an allow-listed field set. `npm test` passes 147/147, `npm run test:service` passes 77/77 (including readiness stages, lock/backup, log filtering, SSRF/DNS rebinding, redirect chains, rate limiting and non-truncated mission codes), `npm run test:bench` passes 9/9 and `npm run drill:restore` restores a backup into a clean database with `integrity: ok`, revision 1, one ledger row, one research row and the 0600 mode. AviationBench v1 freezes 48 cases from the 2026-09 T-100 pack (24 answerable, 8 unanswerable, 8 constraint, 8 recovery) and reports: A `abstain` 0.00 answerable accuracy / 0.00 coverage / 1.00 abstention recall / 0.17 mission success, B `tools_only` 0.92 / 1.00 / 0.00 / 0.54, C `planner_only` 0.92 / 0.92 / 0.89 / 0.94, D `aerion` 1.00 / 1.00 / 1.00 / 1.00 with 0.00 constraint violations and 0.00 unsupported claims. The runner prints `keep the verification layer`; human adjudication and inter-annotator agreement remain `pending` until two reviewers label the sample. `npm run build`, `schema:check`, `data:check`, `observations:check`, `entities:check`, `taxonomy:check`, `tokens:check`, `secrets:check`, `test:browser`, `test:a11y`, `test:visual`, `test:perf` (79.7 KB gzip, 629 DOM nodes, 28.0 MB heap) and `test:workspace` pass. The container job builds the image, waits for `/readyz`, runs the restore drill inside the image and scans the logs for private markers. Locally the Docker daemon was unavailable, so the image build itself is verified by the CI container job rather than on macOS.

Observation passenger eligibility (PR-18 `feat/observed-eligibility`): `/api/observations` now attaches a per-row eligibility verdict derived only from BTS service class and reported seats, and accepts `passenger=true`. All-cargo classes (`G`/`P`/`R`) and rows with zero seats are `ineligible`; non-scheduled (`L`/`N`/`Q`/`V`) or unknown classes stay `needs_verification`; scheduled classes with seats are `eligible`. The response reports candidate rows, the eligible/needs-verification/ineligible counts, the excluded total and the excluded counts by reason, so a filtered table cannot be mistaken for the whole month. The workspace adds a “passenger only” checkbox, a verdict column with Chinese reason text and three summary metrics. Evidence for 2026-09 with the filter on: 8,455 candidate rows → 6,265 eligible, 1,039 needs verification, 1,151 ineligible, 2,190 excluded; 120,513 performed departures and a 81.3% load factor among eligible rows. `npm run test:service` passes 80/80 (including per-row verdict shape, candidate arithmetic, cargo exclusion, explicit exclusion reasons and rejection of an ambiguous flag), `npm test` passes 147/147, `npm run test:workspace` passes with the 10-column table and an all-eligible filtered page, `npm run test:browser`, `test:a11y`, `test:visual`, `test:perf` (80.3 KB gzip), `bench:check`, `drill:restore` and the data/schema/token/secret checks pass. Screenshot: `.tmp/pr-18-observations.png` (not committed).

Observation metrics (PR-19 `feat/observation-metrics`): `GET /api/observations/metrics` aggregates the same validated, passenger-eligible filter set by carrier, route or aircraft. It returns candidate and observed rows, performed departures, seats, passengers, load factor, seats and passengers per departure, the equipment-mapping rate, each group's departure share, a 12-month dataset-level series and named definitions. Totals reconcile with `/api/observations` (same candidates, observations, departures, seats, passengers, mapped/unknown and eligibility counts), and every ratio uses its stated denominator. The workspace renders a compact group table with a dimension selector, truncation note and series load-factor range; the text says the numbers are historical report values, not bookings, fares or a current schedule. Evidence for 2026-09, carrier grouping: 8,455 observations, 192 carriers, 3,840 routes, 120,513 performed departures; the top carrier has 980 observations, 16,842 departures, 207 seats per departure and an 80.5% load factor; the 12-month dataset range is 78.2%–85.7%. `npm run test:service` passes 84/84 (metric reconciliation, route/aircraft grouping, passenger filter candidate totals, invalid `groupBy`/limit/flag/month and the 50-group cap), `npm test` passes 147/147, `npm run test:workspace` passes with the metrics table and a `groupBy=aircraft` switch, and `test:browser`, `test:a11y`, `test:visual`, `test:perf` (81.3 KB gzip), `bench:check`, `drill:restore` and the data/schema/token/secret checks pass. Screenshot: `.tmp/pr-19-metrics.png` (not committed).

Observation coverage index (PR-20 `feat/observation-index`): `GET /api/observations/coverage` answers the cross-month question for a filter set without requiring a month. It returns per-month candidates, observations, eligible rows, excluded rows, performed departures, seats, passengers and load factor, plus `coveredMonths`, `missingMonths`, the total month count and the earliest/latest covered month. A missing month is explicitly “no matching row in the pinned pack”, not proof that a route did not operate. Results are cached by the index file stamp and the normalized filter set, and totals reconcile with `/api/observations`: with no filters the index covers 12/12 months and its candidate rows sum to the 110,494 committed observations; for carrier `07Q` on `JFK → SFJ` it reports 2/12 months (2026-08 to 2026-09) and names the 10 missing months, matching the month query's totals. The workspace adds a coverage line under the filters that is only requested when a filter is active. `npm run test:service` passes 87/87 (full-index totals, explicit gaps for an absent airport, month-query reconciliation, passenger exclusion and filter validation), `npm test` passes 147/147, `npm run test:workspace` passes with the carrier-triggered coverage request and the gap wording, and `test:browser`, `test:a11y`, `test:visual`, `test:perf` (81.7 KB gzip), `bench:check`, `drill:restore` and the data/schema/token/secret checks pass. Screenshot: `.tmp/pr-20-coverage.png` (not committed).

Canonical identity resolution (PR-21 `feat/canonical-identity`): `GET /api/identity?kind=airline|airport|aircraft&code=...` resolves one code or exact name against the pinned Wikidata entity pack. Resolution is kind-scoped and ordered: stable id, ICAO, IATA, then an exact case-folded English/Chinese label or alias. A unique hit returns `resolved` with the canonical QID, bilingual labels, codes and the Wikidata URL; several exact hits return `ambiguous` with candidates and no canonical id; no hit returns `unmapped` with `not_in_entity_pack`. No fuzzy score or nearest match is produced, and a 2–3 character BTS DOT carrier code gets an explicit note that it is not an ICAO/IATA designator. Pack files are cached by their file stamp. Measured results at dataset `2026.12.11`: airline `BUC` → `Q1003679` (`European Air Charter`) via ICAO, airport `JGS` → `Q1000018` via IATA, kind scoping keeps airline `BUC` and airport `BUC` distinct, `avianca` → `ambiguous` with 4 candidates, and `02Q` → `unmapped`. The `#/settings` page exposes the same lookup with pack version and CC0 licence. `npm run test:service` passes 91/91 (ordered code/alias matching, kind scoping, ambiguity, BTS non-inference and input validation), `npm test` passes 147/147, `npm run test:workspace` covers the resolved and unmapped lookups, and `test:browser`, `test:a11y`, `test:visual`, `test:perf` (85.5 KB gzip), `bench:check`, `drill:restore` and the data/schema/token/secret checks pass. Screenshots: `.tmp/pr-21-resolved.png`, `.tmp/pr-21-identity.png` (not committed).

Typed domain queries (PR-22 `feat/domain-queries`): `GET /api/domain?kind=airport|airline|aircraft&code=...` returns one entity's month observation and its 12-month coverage. The month block contains candidates, eligible rows, observations, performed departures, seats, passengers and load factor; `groups` returns the top 20 counterpart groups (other airport, route or operator) with departure share; `series` returns every covered month and `missingMonths` names explicit pack gaps. Totals reconcile with `/api/observations`: airline `UA` in 2026-09 reports 980 observations, 16,842 departures, 3,486,069 seats, 2,806,769 passengers, an 80.5% load factor and 569 routes, identical to the carrier filter; `JFK` reports 643 observations, exactly the sum of the origin (320) and destination (323) filters; mapped aircraft `A21N` reconciles with the variant filter, and an unmapped raw BTS code still returns rows. `passenger=true` on `UA` keeps 960 of 980 candidate rows and reports the 20 exclusions. Identity is attached when the code resolves; `UA` is honestly `ambiguous` in the entity pack and the UI says so instead of picking one. The `#/coverage` page adds the domain panel with identity status, month totals, coverage range and the top-group table. `npm run test:service` passes 96/96 (reconciliation, both-direction airport counting, mapped/raw aircraft codes, gaps, passenger exclusion and input validation), `npm test` passes 147/147, `npm run test:workspace` covers the airline query, and `test:browser`, `test:a11y`, `test:visual`, `test:perf`, `bench:check`, `drill:restore` and the data/schema/token/secret checks pass. Screenshot: `.tmp/pr-22-domain.png` (not committed).

Catalogue observed archive (PR-23 `feat/catalogue-observed`): each airport, airline and aircraft detail page now loads `/api/domain` for its code and renders an observed archive after the personal history. The block shows the latest month's observed segments, performed departures, seats, passengers and load factor; the identity status; the covered/total month count and range; and the top 20 counterpart groups with departure share. A code with no matching rows states the coverage count and that a missing month is a dataset gap, not proof of no operation. Airport `JFK` in 2026-09 shows 643 observed segments, 13,610 performed departures, 3,155,807 seats, 2,616,959 passengers, an 82.9% load factor, identity `Q8685`, 12/12 covered months and 122 counterpart airports; the totals match `/api/domain` and therefore the underlying observation filters. Every block carries “观测值不是当前班表、票价或可订状态”. `npm run test:service` passes 96/96, `npm test` passes 147/147, `npm run test:workspace` covers the A359 detail load and the JFK airport archive, and `test:browser`, `test:a11y`, `test:visual`, `test:perf`, `bench:check`, `drill:restore` and the data/schema/token/secret checks pass. Screenshot: `.tmp/pr-23-catalogue-observed.png` (not committed).

Aircraft intelligence (PR-24 `feat/aircraft-intelligence`): `GET /api/intelligence/aircraft?code=...` reports one variant's observed capacity and deployment. The summary reconciles with `/api/domain`: `A21N` in 2026-09 has 654 observations, 9,357 performed departures, 1,813,405 seats, 1,474,401 passengers, a 81.3% load factor, 3,105,257,560 available seat miles, 2,535,271,863 passenger miles and a 1,789-mile average stage. It reports 19 operators (top: B6 with 24.7% of departures) and 451 routes. The taxonomy-derived family comparison keeps both siblings: `A21N` 9,357 departures (71.6% family share) and `A20N` 3,712 (28.4%), and a family with an unobserved variant keeps it at zero rather than hiding it. Rows with no mapped equipment are counted separately and never assigned to a nearby type; `A321` confirms the zero-observation path. The aircraft detail page renders available seat miles, passenger miles, average stage, operators and the family table. `npm run test:service` passes 101/101 (reconciliation, grouped shares, month-bound family comparison, unknown equipment and validation), `npm test` passes 147/147, `npm run test:workspace` covers the aircraft intelligence and family tables, and `test:browser`, `test:a11y`, `test:visual`, `test:perf`, `bench:check`, `drill:restore` and the data/schema/token/secret checks pass. Screenshot: `.tmp/pr-24-aircraft-intelligence.png` (not committed).

Airline intelligence (PR-25 `feat/airline-intelligence`): `GET /api/intelligence/airline?code=...` describes one carrier's observed month. For `UA` in 2026-09 the summary reports 980 observations, 16,842 departures, 3,486,069 seats, 2,806,769 passengers, a 80.5% load factor, 12,456,977,762 available seat miles, 10,012,686,183 passenger miles and a 3,147-mile average stage, matching `/api/domain`. It reports 150 airports and 17 aircraft types; the fleet mix keeps unmapped equipment under raw BTS keys and the top type is the 737 Max 800 with 15.8% of departures. Route groups reconcile with the domain query (569 routes), with EWR–LHR first at 181 departures. Identity for `UA` is `ambiguous` in the entity pack and is shown as context only. The airline detail page renders capacity, type mix and top routes above the generic archive. `npm run test:service` passes 104/104 (domain reconciliation, grouped shares, raw equipment codes, absent carrier and validation), `npm test` passes 147/147, `npm run test:workspace` covers the airline intelligence tables, and `test:browser`, `test:a11y`, `test:visual`, `test:perf`, `bench:check`, `drill:restore` and the data/schema/token/secret checks pass. Screenshot: `.tmp/pr-25-airline-intelligence.png` (not committed).

Airport intelligence (PR-26 `feat/airport-intelligence`): `GET /api/intelligence/airport?code=...` reports one airport's observed month with both directions counted once per segment. For `JFK` in 2026-09 it reports 643 observations, 13,610 departures, 3,155,807 seats, 2,616,959 passengers, a 82.9% load factor, 12,358,778,541 available seat miles, 10,096,794,442 passenger miles and a 3,610-mile average stage, matching the origin + destination domain totals. It reports 79 carriers, 122 destinations and 233 directional routes; DL leads carriers at 19.6% of departures and LHR leads destinations at 9.4%. Identity resolves to `Q8685`. The airport detail page renders capacity, carriers and destinations above the generic archive. `npm run test:service` passes 107/107 (domain reconciliation, grouped shares, destination/route totals, absent airport and validation), `npm test` passes 147/147, `npm run test:workspace` covers the airport intelligence tables, and `test:browser`, `test:a11y`, `test:visual`, `test:perf`, `bench:check`, `drill:restore` and the data/schema/token/secret checks pass. Screenshot: `.tmp/pr-26-airport-intelligence.png` (not committed).

Observed atlas (PR-27 `feat/atlas-observed`): the atlas page gains an opt-in observed-network overlay backed by `GET /api/intelligence/atlas?month=...&limit=...`. For 2026-09 it returns 8,455 observation rows, 2,310 directions-merged routes (2,303 drawable, 7 without a local coordinate), 135,455 performed departures, 24,109,726 seats, 19,491,449 passengers and a 80.8% load factor, reconciling with the month totals. `JFK–LHR` merges 14 outbound and 14 inbound observations into 28, with a 5,556 km departure-weighted stage. The overlay draws the top 60 routes as dotted great-circle arcs with a tooltip, lists the top 20 in a table and states that the values are historical reports, not personal flights or a current schedule. It is visually and textually separated from personal layers; cargo rows read 0%. `npm run test:service` passes 110/110 (month reconciliation, direction merging, limit ordering, coordinate ranges and validation), `npm test` passes 147/147, `npm run test:workspace` covers the toggle, summary, table and drawn arcs, and `test:browser`, `test:a11y`, `test:visual`, `test:perf`, `bench:check`, `drill:restore` and the data/schema/token/secret checks pass. Screenshot: `.tmp/pr-27-atlas-observed.png` (not committed).

Temporal verdicts (PR-28 `feat/temporal-verdicts`): `GET /api/temporal?month=...&as_of=...` classifies every pinned observation month relative to an explicit reference month. The reference defaults to the pack's latest month, so the answer is deterministic and does not drift with the wall clock. `current` is the newest month in the pack, `recent` is 1–3 months behind, `historical` is older, and a reference that precedes the observation or an uncovered month is `unknown`. For the shipped pack, 2026-09 is `current`, 2026-06 through 2026-08 are `recent`, and 2025-10 through 2026-05 are `historical`; the source was retrieved three months after its latest available month and is reported as `delayed` separately from observation age. The coverage page adds a temporal panel with a month selector, reference selector, summary metrics and a table; selecting 2026-06 shows `recent` and highlights the row, while an earlier reference flips 2026-09 to `unknown` instead of guessing. `current` is explicitly described as the newest month in the pinned pack, not a live feed. `npm run test:service` passes 113/113 (default reference, explicit reference, selected month, source lag, invalid formats and uncovered months), `npm test` passes 147/147, `npm run test:workspace` covers the panel and both reference changes, and `test:browser`, `test:a11y`, `test:visual`, `test:perf`, `bench:check`, `drill:restore` and the data/schema/token/secret checks pass. Screenshot: `.tmp/pr-28-temporal-verdicts.png` (not committed).

Adaptive research windows (PR-29 `feat/adaptive-research`): a research target aircraft or airline now starts with the six most recent observation months and widens once to the full pack only when that window has no target evidence. Every run records the attempts (`months`, `targetDestinations`, `matchedRoutes`) and a typed stop reason. `B78X` with `BA` out of JFK hits the recent window, so it does not widen (`target_evidence`, 1 attempt). `B744` out of JFK is present only in 2025-10, outside the recent window, so the lookup widens to 12 months and finds it (`target_evidence`, attempts `[6, 12]`). An unknown code such as `ZZZZ` widens once and stops with `no_target_evidence`; a brief without a target reports `enabled: false` and `no_target`. The report and UI state that widening happened, so older evidence is never presented as recent. `npm run test:service` passes 116/116 (recent hit, older-only widening, bounded stop, no-target), `npm test` passes 147/147, `npm run test:workspace` asserts the adaptive note in the evidence panel, and `test:browser`, `test:a11y`, `test:visual`, `test:perf`, `bench:check`, `drill:restore` and the data/schema/token/secret checks pass. Screenshot: `.tmp/pr-29-adaptive-research.png` (not committed).

Agent evaluation (PR-30 `feat/agent-eval`): `bench/agent_eval.py` runs eight frozen briefs through the shipped executor and scores the run rather than only the answer. Five briefs are executable and three are invalid. Shipped metrics are 1.000 for `adaptiveContract`, `unknownPreservation`, `claimGrounding`, `trajectoryIntegrity`, `budgetDiscipline`, `determinism` and `missionSuccess`, with `fabricationRate` 0.000; a `fabricator` baseline that rewrites `current_schedule` claims into observed facts scores 0.000 unknown preservation, 0.048 claim grounding, 1.000 fabrication and 0.375 mission success (only the three recovery cases still pass), so the decision is `keep the unknown-preserving executor`. The evaluation also exposed and fixed an evidence-range bug: `observed_target_departures` summed all observed months but cited only the last three, so claims now carry `firstMonth`/`lastMonth` and `validFrom`/`validTo` covering the reported value; the evaluator recomputes the expected departure count from raw pack rows. `npm run agent:eval:check` passes, `npm run test:bench` passes 17/17, `npm run test:service` passes 117/117, `npm test` passes 147/147, and browser/a11y/visual/perf/bench/restore/data/schema/token/secret checks pass.

Frontend view-layer ADR (PR-31 `feat/frontend-adr`): ADR-0005 records the measured decision to keep vanilla ESM and the layered SVG atlas for v1.1 instead of adopting React, SvelteKit or MapLibre. It cites the committed suite: 299.2 KB raw → 88.6 KB gzip and 629 DOM nodes at 5,000 synthetic routes (`test:perf`), 48 snapshots plus the mutation self-test (`test:visual`), 6 pages × 4 viewports × 2 themes with token contrast and focus (`test:a11y`), 117 tokens × 2 themes, and the browser/workspace journeys. ADR-0001 is marked superseded and links to ADR-0005. Revisit triggers are explicit: failed frame budget, continuous zoom/vector tiles/3D or roughly 20,000 simultaneous routes, more than roughly 1,200 DOM nodes, a second locale, or more than roughly 120 visual snapshots. A new test enforces ADR numbering, required sections, the supersession link and the presence of measured evidence. `npm test` passes 151/151, `npm run test:service` 117/117, and browser/a11y/visual/perf/bench/agent-eval/restore/data/schema/token/secret checks pass.

Design language (PR-32 `feat/design-language`): `design/language.json` now names the meaning behind the tokens: five principles (observed before asserted, unknown is a state, text and pattern carry meaning, density follows the task, motion is optional), five personal states with matching labels and border patterns, the four reported semantics plus `unknown`, five typography roles, the spacing/radius/elevation/motion/focus scales and five hard rules. The gallery gains a rendered language panel built from that file, and `docs/DESIGN.md` is the human-readable contract. The evaluation found that `scheduled` and `announced` had no semantic styles, so they now render as dashed and dotted labels respectively; colour remains supplementary. `npm test` passes 156/156 (five new language tests resolve every state, semantic, type role and scale to a token and require the document to name each principle, state and rule), `npm run test:visual` passes 48 baselines including the new language specimens, `test:a11y`, `test:perf` (89.8 KB gzip), `test:browser`, `test:workspace`, service, bench, agent-eval, restore and data/schema/token/secret checks pass. Screenshot: `.tmp/pr-32-design-language.png` (not committed).

Experience shell (PR-33 `feat/experience-shell`): every page now carries one persistent context band above the content. In local-service mode it reads `/api/temporal` and shows `本地服务`, the latest observed month with its temporal verdict, the source search lag and a local refresh time; in static export mode it shows `静态档案` and `无服务端观测数据` instead of pretending the pack is live. A failed read renders `观测状态未知` with the error, and the refresh button is disabled while loading. The band is wired to `aerion-ready`, so it re-reads once the service flag is known rather than staying on the static branch. The shell keeps the skip link, route titles and `aria-current` navigation, and adds a `<noscript>` fallback. `npm test` passes 162/162 (six shell tests cover the band structure, the three states, refresh wiring, non-colour state encoding, skip/no-script fallback and route titles), `npm run test:workspace` passes with a ready band (`观测 2026-09 · 当前包最新`, `源检索滞后 3 个月`) and the band visible on coverage, `npm run test:browser` passes with the static band, `test:visual` passes 48 baselines including the band, `test:a11y` and `test:perf` pass (307.9 KB raw → 90.6 KB gzip). Screenshots: `.tmp/pr-33-experience-shell.png` and `.tmp/pr-33-experience-shell-static.png` (not committed).

Accessibility and locale-safe formatting (PR-34 `feat/a11y-i18n`): user-facing values now go through `src/i18n.mjs`, which passes the locale explicitly (`zh-CN`) and covers numbers, percentages, date-times and clock times; `workspace.mjs` no longer calls a host-dependent `toLocaleString()`, so grouping cannot change between a browser and CI. Unit tests pin `8,455` under zh-CN/en-US versus `8.455` under de-DE, one-decimal percentages, deterministic timestamps and RTL direction, and a static test bans the unlocalised calls from returning. The accessibility audit expanded from six to eight pages (adding research and settings) and now fails on a missing `aria-live` region, more than one `main`, an unnamed `nav`, a positive `tabindex`, an unresolved skip link, the wrong `lang`, or a sub-24px target. The gallery gained its own skip link, `main` id and explicit live status. Forced-colour and `prefers-contrast: more` rules keep the non-colour state encoding and focus ring. `npm test` passes 171/171, `npm run test:a11y` passes 8 pages × 4 viewports × 2 themes, browser/workspace/visual/bench/agent-eval/restore/data/schema/token/secret checks pass, and `npm run test:perf` records 310.6 KB raw → 91.6 KB gzip. Screenshots: `.tmp/pr-34-forced-colors.png` (forced colours keep borders and focus) and `.tmp/pr-34-skip-link-focus.png` (first Tab reveals the skip link) (not committed).

Logbook journey (PR-35 `feat/logbook-journey`): the ledger now renders a year-grouped timeline instead of a flat record list. A live summary reports total records, flown and scheduled counts and flown distance; each year heading reports its own records and flown count; each leg keeps the status badge and flight/aircraft line and adds a `详情` disclosure with flight, operator, aircraft (planned-to-actual when changed), cabin, seat, registration, great-circle distance, source and private note. Missing values render as `未记录` or `未知`. Pagination states the visible range, and the empty state offers `记录第一段飞行` and `载入示例`. `npm test` passes 171/171, `npm run test:browser` covers the empty state, two demo year groups, the summary, the 1–4 range, an opened detail panel and the existing CRUD/import flows, `npm run test:workspace` passes, `test:visual` passes 48 baselines, `test:a11y` passes 8 pages × 4 viewports × 2 themes, and `test:perf` records 316.4 KB raw → 93.1 KB gzip. Screenshots: `.tmp/pr-35-logbook-journey.png` and `.tmp/pr-35-logbook-journey-mobile.png` (not committed).

Coverage console (PR-36 `feat/coverage-console`): `GET /api/coverage` now returns `summary` (region/capability/cell counts and the covered/unknown/not-covered totals), `capabilityCoverage` (per-capability totals) and `datasets` (the full manifest ledger, including entries that declare no coverage). The JS coverage builder used by `data:coverage` returns the same contract, and both are pinned by tests. The `#/coverage` page renders six summary metrics, a per-capability meter with explicit counts, a named list of capabilities with no covered region (`计划航班`, `票价`), and a dataset ledger with version, declared regions/capabilities, row count, last-success timestamp and licence; reference datasets show `无能力声明`. The page states that the ratio is declared coverage, not completeness, and that empty capabilities are never inferred from `observed`. At this commit the matrix is 2 regions × 4 capabilities: 2 covered, 0 unknown, 6 not covered (25.0% declared); the ledger lists 6 datasets. `npm test` passes 172/172, `npm run test:service` passes 118/118, `npm run test:workspace` and `npm run test:browser` pass, `npm run test:a11y` passes 8 pages × 4 viewports × 2 themes, `npm run test:visual` passes 48 snapshots, `npm run test:perf` records 322.2 KB raw → 94.4 KB gzip, and bench/agent-eval/restore/schema/data/observations/entities/taxonomy/token/secret checks pass. Screenshots: `.tmp/pr-36-coverage-console.png`, `.tmp/pr-36-dataset-ledger.png` and `.tmp/pr-36-coverage-console-mobile.png` (not committed).

Public profile v2 (PR-37 `feat/public-profile-v2`): `ProfileSnapshot` moves to contract version 3 and adds `coverage`, an object of `{seen, total}` entries for airlines, aircraft variants and manufacturer families. The builder derives the seen counts from flown legs and the totals from the versioned taxonomy; scheduled, cancelled and unknown legs contribute nothing. The validator and the Python publisher reject a missing coverage key, a non-integer, or `seen > total`, and the canonical signature covers the new field. A three-leg sample (UA B77W, MU A320, MU B789) produces 3 flights, 3 airports, 2 airlines, 3 aircraft, 20,988 km, and coverage of 2/26 airlines (7.7%), 3/30 variants (10.0%) and 3/16 families (18.8%). The workspace preview and the standalone widget render the same `snapshotView`: five aggregate metrics, three coverage meters, airline and aircraft lists, privacy notes, taxonomy version, formatted generation time and a short signature. The widget gains an `h1`, a skip link, a single `main`, a live status region and a `<noscript>` fallback; a revoked or v2 snapshot renders a typed message with no statistics. The accessibility matrix now includes `#/profile` (nine pages) and the visual baseline includes it (56 snapshots). `npm test` passes 173/173, `npm run test:service` passes 118/118, `test:workspace` and `test:browser` pass (including widget success and revocation), `test:a11y` passes 9 pages × 4 viewports × 2 themes, `test:visual` passes 56 snapshots, `test:perf` records 328.2 KB raw → 96.3 KB gzip, and bench/agent-eval/restore/schema/data/observations/entities/taxonomy/token/secret checks pass. Screenshots: `.tmp/pr-37-profile-preview.png`, `.tmp/pr-37-public-profile.png` and `.tmp/pr-37-public-profile-mobile.png` (not committed).

Release `v1.1.0-beta.1` (PR-38 `release/v1.1-beta`): the first tagged beta closes the PR-13…PR-37 stack. `package.json` and `package-lock.json` move to `1.1.0-beta.1`, the container image is labelled `org.opencontainers.image.version=1.1.0-beta.1`, and Compose tags it `aerion:1.1.0-beta.1`. `CHANGELOG.md` records the added, changed, fixed, security and known-limitation sections; `docs/plan/release-report.md` records the gate, the exact commands and results, the four AviationBench baselines, the agent-evaluation table, the data inventory and every open item. The README (English and Chinese) now states the beta status, the v1.1 feature table, the `main` quick start and the open stable-release gates. `docs/ROADMAP.md` indexes the release report and the R1 milestone. The deployment guide now lists `i18n.mjs` and `tokens.css` as required widget assets (the previous list omitted both) and states the contract version 3 republish requirement. `docs/WORKSPACE.md` corrects the nine-page a11y matrix and the current 56-snapshot / 328.2 KB / 96.3 KB gzip design evidence, and replaces the old v1.0-readiness note with the tagged-beta status. Local verification on macOS 15.7.3 arm64 with Node 22.23.2 and Python 3.9.13: `npm test` 173/173, `test:service` 118/118, `test:workspace` PASS, `test:browser` PASS, `test:a11y` 9 pages × 4 viewports × 2 themes, `test:visual` 56 snapshots plus mutation self-test, `test:perf` 328.2 KB raw → 96.3 KB gzip, `test:bench` 17/17, `bench:check` 48 gold cases match, `agent:eval:check` contract holds, `drill:restore` ok twice, schema/data/observations/entities/taxonomy/tokens/secrets checks PASS, `npm audit --omit=dev` 0 vulnerabilities, `docker compose config --quiet` OK and `npm run build` PASS. The local Docker daemon was unavailable, so the image build, `/readyz` probe, restore drill and private-log scan are delegated to the CI `container` job. Release admission is still open: human evidence precision and inter-annotator agreement need two independent reviewers, and issue #4 (production review) remains open; neither is represented as passed.

Durable research runtime (PR-39 `feat/durable-runtime`): the research worker now implements the ADR-0004 fencing, checkpoint, idempotency, approval and retry contract instead of a lease-only loop. Each run gets a monotonically increasing fence and a `research_runs` row; result, checkpoint and retry writes require the same fence, `run_id` and `status='running'`, so a cancelled, expired or zombie run is recorded as `discarded` and cannot overwrite the current result. Cancelling or retrying increments the fence immediately. The evidence stage checkpoints `{stage, plan, coverage, candidates, adaptive, windows, windowIndex, evidence, terminal, toolCalls}`; a resumed run uses the stored evidence instead of re-querying the same window and skips the candidate stage. `server/research_runtime.py` allow-lists every tool, records a SHA-256 idempotency key per call, enforces the wall-clock and tool-call budgets, refuses an unregistered tool, and requires an approved `research_approvals` row for a `write` or `external` tool. `timeout`, `internal` and `lease_expired` retry within `maxAttempts` (1–5, default 3) using 5/20/80/300-second backoff; tool-budget exhaustion is terminal `budget_exhausted`, while mission errors and missing approvals are terminal `failed` with a typed `failure_kind`. `mission.schedule` (60–86400 seconds) runs immediately and then sets `next_run_at = now + interval`; selecting a candidate or saving a review pauses the schedule, and backup restore disables it. The dossier adds execution cadence and retry fields, next/last run, pause/resume, run history, a bounded event timeline and approval records; `GET /api/research/:id/events` returns the same event list. Verification: `npm run test:service` 132/132 (14 scheduler/runtime tests at PR-39; the #166 test hardening corrected the suite to 17: schedule re-run, pause on selection, enable/disable, timeout visibility, bounded retry with backoff, repeated-timeout exhaustion to terminal `failed` bounded by `maxAttempts`, expired-lease recovery without a duplicate write, cancel fencing, checkpoint stage skip, checkpoint resume after closing and reopening the SQLite store, terminal-evidence resume without a repeated match, standalone backup restore after store reopen, additive old-schema upgrade, unknown tool, approval gate, hard budget/deadline, idempotency keys). Re-measured after #166 on `10dde10`: `npm run test:service` 764/764 and `npm test` 905/905, with `server/test_scheduler.py` at 17 tests, `npm test` 173/173, `npm run test:workspace` PASS after driving the cadence form and asserting the runtime timeline and pause state, `test:browser` PASS, `test:a11y` PASS (9 pages × 4 viewports × 2 themes), `test:visual` PASS (56 snapshots plus self-test), `test:perf` PASS (334.6 KB raw → 98.2 KB gzip, 807 DOM nodes), `test:bench` 17/17, `bench:check` 48 cases, `agent:eval:check` holds (determinism 1.000, mission success 1.000), `drill:restore` ok, schema/data/observations/entities/taxonomy/tokens/secrets checks PASS, `npm audit --omit=dev` 0 vulnerabilities, `docker compose config --quiet` OK and `npm run build` PASS. Screenshots: `.tmp/pr-39-runtime.png` (run history and event timeline expanded) and `.tmp/pr-39-paused.png` (schedule paused, re-enable offered) (not committed). Docker image build remains delegated to CI because the local daemon is unavailable.

Local model drafting (PR-40 `feat/local-model-draft`): `POST /api/research/draft` compiles a brief into Mission DSL fields through an optional loopback OpenAI-compatible endpoint. The adapter is off by default: with no `AERION_LOCAL_MODEL_URL`, `GET /api/session` reports `localModel.enabled=false`, the draft control stays hidden, and the deterministic create/research path is unchanged. When enabled, the URL must be `http` on `127.0.0.1` or `::1` (or `localhost`, rewritten to `127.0.0.1`), end in `/v1` or `/v1/chat/completions`, and carry no credentials, query or fragment; redirects, proxies, non-loopback hosts and arbitrary paths are refused. The request contains only user-authored fields (`title`, `origins`, `destination`, `maxKm`, `targetVariant`, `targetAirline`, `cabin`, `notes`, `category`, `text`); the ledger, profile, flight numbers, dates, registrations and row notes are never serialized. The model response must be a strict JSON object with an allow-listed key set; extra keys, invalid codes, oversized bodies, HTTP errors, timeouts and unknown entities fall back to the deterministic compiler with a typed reason. Explicit origins, distance, target aircraft, airline and cabin always win; model values for those fields are reported as `ignored`. A draft never creates a research row, calls a tool, or returns evidence/claims. UI: `src/index.html` adds a hidden draft control, `src/workspace.mjs` fills only blank fields and states that evidence still comes from the deterministic executor, and `src/workspace-api.mjs` caches the session capability. Verification: `npm run test:service` 141/141 (9 new tests: loopback-only configuration, `localhost` normalization, disabled default, strict draft schema, explicit-scope preservation, private-ledger exclusion, malformed/oversized/redirect/timeout fallback, unresolved entity, and a draft that never writes a research row), `npm run plan:eval:check` 8/8 scripted cases at 1.000 for plan validity, scope preservation, refusal accuracy, unknown preservation, evidence provenance and determinism, `npm test` 173/173, `npm run test:workspace` PASS with a real browser driving a fake loopback endpoint (the draft button fills `B78X` / `BA` / `J`, the note says evidence remains deterministic, and the captured request omits `ledger`/`flights`), `test:browser` PASS, `test:a11y` PASS (9 pages × 4 viewports × 2 themes), `test:visual` PASS (56 snapshots plus self-test), `test:perf` PASS (337.2 KB raw → 99.1 KB gzip, 810 DOM nodes), `test:bench` 17/17, `agent:eval:check` holds, schema/data/observations/entities/taxonomy/tokens/secrets checks PASS, `npm audit --omit=dev` 0 vulnerabilities, `docker compose config --quiet` OK, `drill:restore` ok and `npm run build` PASS. Screenshot: `.tmp/pr-40-draft.png` (not committed). This is a drafting boundary, not a model-backed research agent: the adapter is not evaluated against a live model, and no weights or runtime are bundled.

Annual review and share cards (PR-43 `feat/annual-review`): `src/annual.mjs` derives one year from the local ledger with the four-state boundary explicit. Only `flown` and `diverted` legs enter the headline totals; `scheduled`, `cancelled` and `unknown` legs are counted separately and never fill a metric. Firsts are compared with earlier years, a confirmed leg without an actual aircraft counts toward legs and distance but not aircraft types, partial dates are excluded rather than assigned to a year, and an equal-distance tie is broken by the earlier date. `src/share-card.mjs` renders a self-contained 1200×630 SVG for the year or one confirmed flight from design tokens and the outlined wordmark: airport codes are opt-in on the annual card, a flight card omits the full date, registration, seat and note, and the browser rasterises the same SVG to PNG without a server or font request. Evidence: `npm test` passes 196/196 including 15 annual contract tests, `test:a11y` passes 11 pages × 4 viewports × 2 themes, `test:visual` passes 88 snapshots with its mutation self-test, `test:browser` and `test:workspace` pass, `test:perf` reports 114.5 KB gzip / 1,049 DOM nodes / 40.1 MB heap, and the data, schema, taxonomy, token, brand and secret checks pass. Screenshots and cards: `.tmp/brand/annual-light.png`, `annual-dark.png`, `annual-mobile.png`, `annual-2025.png`, `annual-2025.svg` and `flight-share.png` (not committed).

Chart-table shell and page grammar (PR-43 branch): the fixed sidebar was replaced by a numbered masthead index (`01 桌面` … `10 设置`), an issue line and a paper context band. All ten pages now share one grammar — kicker, serif title, plate, ruled readout and ledger rows — instead of a generic dashboard of cards. The cover draws the world route plate with the same `buildAtlas` camera as the atlas; the atlas stacks its layer controls above the map below 720 px so the map is never buried; the annual page auto-frames the year's routes and previews the self-contained share card. Existing ids, hash routes, four-state badges and the skip/no-script fallbacks are unchanged. Verification on this branch: `npm test` 196/196, `test:a11y` 11 pages × 4 viewports × 2 themes, `test:visual` 88 snapshots plus the mutation self-test, `test:browser` and `test:workspace` PASS, `test:perf` 407.1 KB raw → 114.5 KB gzip / 1,049 DOM nodes / 40.1 MB heap. Screenshots: `.tmp/design/app/` (ten pages × light/dark × 1440/390, plus annual and share-card close-ups). Docs updated: `BRAND.md` (masthead instead of rail, interface grammar), `DESIGN.md` (page grammar and counts), `AUDIT.md` (chart-table capability row), `WORKSPACE.md` (shell, counts) and `CHANGELOG.md`.

Local device sync (PR-45 `feat/sync`): every save and backup restore now records only the changed fields into `sync_ops`, keeps one last-writer register per field in `sync_fields`, and tracks the natural key plus a tombstone in `sync_entities`; a pre-sync database bootstraps one operation per existing flight on first open after migration. A bundle is an `aerion-sync-v1` JSON file of operations after a cursor; `POST /api/sync/merge` is idempotent by `opId`, folds two offline-created ids for the same natural identity onto the smaller id, resolves fields by `(at, deviceId)`, keeps the losing value in `sync_conflicts`, and materialises only the touched flights into the ledger while leaving missions and audit intact. Deletions are tombstones that beat older edits; a bundle from another epoch is refused with `409` once the node has data, while an empty node adopts it. Owners can mint a read-only `aer1p_…` pairing token whose SHA-256 digest is stored and which can only `GET /api/sync/changes`. The settings panel exports and imports bundles, lists conflicts with both values, keeps or restores the losing value (as a new local edit) and revokes tokens; a viewer sees no write control. Verification: `npm run test:service` 166/166 (13 sync tests: bootstrap, field-level ops, idempotency, independent-field merge, conflict + restore, tombstone precedence, device-id tie-break, epoch refusal and adoption, offline duplicate identity, invalid bundles, token digest/scope/revocation and bundle privacy), `npm run test:sync` PASS against three real services and Chromium (base bundle, replay, forced conflict and restore, field-level convergence, read-only token, tombstones, epoch refusal, cross-site refusal, browser export), `npm test` 196/196, `test:workspace`, `test:browser`, `test:tenancy`, `test:a11y` (11 pages × 4 viewports × 2 themes), `test:visual` (88 snapshots plus self-test), `test:perf` (443.1 KB raw → 124.1 KB gzip, 1,147 DOM nodes, 33.5 MB heap), `tokens:check`, `brand:check`, `secrets:check` (249 files), `docker compose config --quiet` and `npm run build` pass; the Docker image build remains delegated to CI because the local daemon is unavailable. Screenshots: `.tmp/sync/panel-1440.png`, `.tmp/sync/panel-390.png`, `.tmp/sync/panel-390-dark.png` (not committed). Limits: wall-clock ordering, plaintext bundles, 1,000 operations / 5 MB per bundle, no background replication or encryption, and no hosted identity.

Horizon foundation (PR-51 `feat/horizon-foundation`): the shell is rebuilt around six worlds and a command palette. `design/tokens.json` moves to 3.0.0 with the Midnight Aviation palette, scenario surfaces that carry light and dark values, and type roles; `design/surfaces.json` and `design/motion.json` join tokens, language and components as machine-checked contracts, and the gallery renders `world-nav`, `tabbar`, `account-menu` and `command-palette` (37 components). One brand row carries the wordmark, the six worlds, a search trigger, the record action and an account menu; a phone gets a five-item tab bar; every pre-3.0 hash still resolves to the same page and an empty hash is the default route rather than a missing page. The ⌘K/Ctrl+K palette searches airports (the local catalogue plus the lazily fetched CC0 index `data/search-index.json`: 4,437 airports, 19 shared IATA codes), the curated airline and aircraft taxonomy, flight numbers and the user's own flights; a shared IATA code is reference-only, an unknown code is stated rather than guessed, and Escape closes the palette on the first press. Coverage, knowledge, billing and settings move behind the account disclosure on the Utility surface. Verification: `npm test` 208/208, `test:service` 219/219, `test:browser` (now including the palette journey), `test:workspace`, `test:tenancy`, `test:sync`, `test:circle`, `test:billing`, `test:pwa`, `test:a11y` (13 pages × 5 viewports × 2 themes), `test:visual` (130 snapshots plus the mutation self-test), `test:perf` (531.8 KB raw → 148.4 KB gzip, 1,365 DOM nodes, 40.1 MB heap), `tokens:check`, `taxonomy:check`, `search:check`, `brand:check`, `schema:check`, `data:check` and `secrets:check` pass. The image build runs in the CI container job: its first run failed because the image web stage did not copy `data/search-index.json`, so that stage now copies every runtime data file the build script reads. Screenshots: `.tmp/horizon3/before/` and `.tmp/horizon3/after/` (13 pages × 5 viewports × 2 themes) and `.tmp/horizon3/shell/` (palette states, account menu, sub-tabs, unknown route), not committed. Limits: the index is fetched on first use and is never precached, so a first search while offline shows only the local catalogue; airlines and aircraft are searched from the curated taxonomy only, because their codes are not unique in the entity pack.

Collection domain and entity registry (PR-52 `feat/collection-domain`): the predicates and totals behind the ledger, catalogue, atlas, profile and widget now come from one pure domain layer (`src/domain/{semantics,geo,collection,registry,assets}.mjs`), and eight provable defects are fixed: `unknown` was counted as flown; airline coverage merged marketing and operating carriers while the snapshot counted marketing only; the `excluded` branch was dead; `passport()` and `stats` crashed on an airport missing from the map; rarity shares could not sum to 100 %; `firsts().newCountry` observed destinations only; a row matching an existing flight key but recording another operating carrier was merged away and is now reported as `flight_conflict`; and airport validation was skipped without a table and now raises `airport_table_required`. The ledger adds a bulk “确认已飞” bar for the filtered unknown rows dated today or earlier, behind a confirm dialog, with the per-row action and the `unknown` default unchanged. `scripts/build-registry.mjs` generates evidence-bounded packs (ADR-0007) from the pinned BTS window, the reviewed crosswalk, the pinned Wikidata pack and two curation files: 47 aircraft types with 43 in the denominator and 24 reference entries, 136 carriers with 135 in the denominator, names 43 curated / 91 Wikidata / 2 BTS, 18 pinned inputs. The 767-200 stays out because its only class-F evidence (Air India, 288 seats per departure) exceeds the 255 seats certified in the standard exit arrangement and that carrier's type reporting is not trustworthy; Porter's PD and P3 are one carrier with 23,839 departures and both codes resolve; every alternative code addresses exactly one entity, and the build fails rather than guesses. Verification: `npm test` 273/273 (27 registry cases covering every admission and failure mode plus the generated packs), `npm run test:service` 219/219, `registry:check`, `data:check`, `entities:check`, `observations:check`, `schema:check`, `taxonomy:check`, `tokens:check`, `search:check`, `brand:check`, `secrets:check`, `bench:check`, `agent:eval:check`, `plan:eval:check`, `test:bench` 17/17, `drill:restore`, `npm audit` (0 vulnerabilities) and `build` pass; `test:browser` (palette focus, bulk confirm with the future-date guard, missions), `test:workspace`, `test:tenancy`, `test:sync`, `test:circle`, `test:billing` and `test:pwa` pass; `test:a11y` passes 13 pages × 5 viewports × 2 themes; `test:visual` passes 130 snapshots plus the mutation self-test with the baseline unchanged; `test:perf` records 567.7 KB raw → 161.1 KB gzip, 1,370 DOM nodes, 35.6 MB heap, 92 ms FCP and a 70 ms 5k-route atlas build. Limits: the packs are not activated until a surface discloses their scope and U.S.-endpoint bias (Hangar, PR-54), so the app still collects against the curated core; two carriers keep their BTS name because no pinned entity matches (2T BermudAir, H8 Sky Airline Peru); N3 and Q6 carry a curated display name without an identity claim; LR points at one of two Avianca Costa Rica items that share a name; the OpenSky aircraft database was evaluated and not ingested (no seat configuration, no operating evidence, CC BY-SA 4.0; `.tmp/opensky/EVALUATION.md`, not committed). The image build runs in the CI container job; the same COPY now carries the two registry packs the build script reads.

Lazy world mounting (PR-53 `feat/lazy-shell`): the document now carries the active world only. `src/shell/dom.mjs` attaches the routed `[data-page]` section and detaches the others; a detached section keeps its state, its listeners and its ids, and `byId` / `queryAll` resolve against the document and the detached sections, so no renderer changed. Every page section ships `hidden`, so nothing paints before the router runs, and `src/noscript.css` — loaded only when scripting is disabled — keeps the static markup readable. Panel data (workspace, sync, circle, billing, catalogue) loads when its world is entered instead of at start-up. Verification: `npm test` 273/273, `npm run build`, `test:browser` (one mounted world per route, demo mode still disables the profile export in another world, a no-JavaScript context still reads all thirteen pages), `test:workspace`, `test:tenancy`, `test:sync`, `test:circle`, `test:billing`, `test:pwa` (cache `aerion-shell-v4`); `test:a11y` 13 pages × 5 viewports × 2 themes; `test:visual` 130 snapshots plus the mutation self-test with the baseline unchanged; `test:perf` records 570.4 KB raw → 162.4 KB gzip, 211 DOM nodes at the default route (was 1,370), 40.1 MB heap, 48 ms FCP and a 62 ms 5k-route atlas build. Limits: a detached page still renders in the background because `render()` writes to every page, and an overflow container inside a page loses its scroll position when the page is re-attached; splitting `render()` per view is a later step.

### Optional Atelier entry

Run `node scripts/next-smoke.mjs` after the build. On 2026-12-17 local
Chromium exercised the SQLite node through proposal, source inspection,
approval, reload and research events, then checked eight routes at 390,
768, 1024 and 1440 CSS pixels. The input is test data. No airline provider
or inference endpoint was configured. The route check covers navigation
and overflow, not full parity or a mobile device. Run `npm run test:tenancy`
for mismatched workspace and session checks on state reads and writes.

Atelier scene checks on 2026-12-17 used Chromium and the SQLite node.
The Next smoke selected day, dusk and night under reduced motion, then
compared the actual globe pixels before rotation, after rotation and after
Home. This covers the Canvas path only. No mobile GPU claim is made.

On 2026-12-17, macOS Chromium 145 decoded the PDF417 test vector in
`test/fixtures/capture/bcbp.png` during `node scripts/next-smoke.mjs`.
This is a Core Image encoding of the existing ingestion test route with
blank name and locator, never a travel document. The smoke reads the new
barcode artifact back from SQLite before approval and removes the detector
on reload to exercise fallback. Other native formats and physical cameras
have not been measured. The decoder follows the mandatory fields in the
[IATA BCBP guide](https://www.iata.org/contentassets/1dccc9ed041b4f3bbdcf8ee8682e75c4/2021_03_02-bcbp-implementation-guide-version-7-.pdf).

On 2026-12-17 the Atelier node smoke checked 10 routes at four widths,
all four room selectors, device sync status, keyboard camera reset by
canvas pixel equality, research handoff and the desktop composer within
1672 × 941 and 1366 × 768. NEXT_RECORD=1 writes browser captures under
.tmp/. The optional background and texture add 327,520 bytes before
transport compression. The root performance gate does not measure those
assets. Physical phones, full keyboard and screen reader parity are open.

The 2026-12-17 Atelier smoke loaded the A359 illustration, switched to
the catalogue plate and back, and decoded the visible illustration. The
test does not certify geometric fidelity. Generated covers and illustrations
are presentation assets and do not replace the upstream asset manifest.

The Next smoke uses separate zh-CN and en-US contexts. It checks automatic
selection, a manual override, a reload, switching back to browser language
and preservation of the research input. It does not verify cross-device
preferences, translation of service diagnostics or the original root UI.

On 2026-12-18 the real-node Next smoke opened the aircraft gallery,
decoded all twelve illustrated cards and their twelve original profiles,
then restored the full catalogue. This covers availability and interaction,
not the accuracy of the illustrations.

Atelier home globe guidance (2026-12-19, issue #183, branch
`feat/183-atelier-globe-guidance` from main `5fd3d46`). The home globe keeps
one Atlas action in `.camera-tools`; the floating hint is non-interactive
(`pointer-events: none`, no link), hidden at rest at 390, 768, 1024 and 1440
in Chinese and English, and connected to the canvas through a per-mount
`aria-describedby` id. `node scripts/next-smoke.mjs` measured on the real
SQLite node: hovering the flight card shows no hint; hovering the canvas
reveals one hint inside the globe canvas bounds and clear of the flight card,
without changing globe or collection bounding boxes; leaving hides it;
Tab focus shows arrow keys, `+ / -` and Home, Escape hides the hint while
keeping canvas focus, and refocusing shows it again; the wheel leaves the
camera pixel-identical before focus and changes zoom after pointer focus;
mouse focus alone does not keep the hint open after the pointer leaves; the
Atlas control reaches `#/atlas`, browser Back returns home and the next mount
uses a new hint id; in the touch context where fine-pointer hover is
unavailable, Tab focus still reveals the keyboard guidance and Escape keeps
focus; touch tapping shows drag and `+ / -` guidance without any wheel or
scroll wording, hides it after its 2.5 s tip, does not repeat per mount, and
switching routes mid-tip leaves no stale hint or console error;
`prefers-reduced-motion: reduce` makes the hint transition duration `0s`.
Gates: `npm test` 604/604; `npm run test:service` 570 tests OK (one earlier
run failed `test_timeout_retry_uses_backoff_then_succeeds` under parallel
load, isolated and full reruns passed); `npm run build` 89 files;
`npm run test:browser` PASS; `npm run test:workspace` PASS;
`node scripts/next-smoke.mjs` PASS (including the new globe guidance journey);
`npm run test:perf` PASS first visit 302.0 KB raw → 95.3 KB gzip / 200.0 KB
budget (on demand 837.6 KB raw → 241.4 KB gzip); `npm run schema:check` v8;
`npm run secrets:check` 1716 tracked files clean. `test:a11y` and
`test:visual` target the classic pages, not `next.html`, and were not rerun;
screen-reader and physical touch devices were not tested.

Aviation agent evaluation (2026-12-18). `bench/aviation_eval.py` adds a
stratified evaluation over 48 frozen cases in `bench/aviation-cases.json`
(fixture version `1.0.0`, provenance and month hashes recorded in the file):
30 observed cases derived from eligible rows of the pinned BTS T-100 pack across
all 12 months (24 covered route cases plus 6 uncovered foreign-to-foreign
routes), 6 codeshare, 6 rebooking and 6 diversion cases on real BTS routes,
carriers and months with synthetic event facts labelled
`aviation-scenario-v1`. Every case declares expected facts and acceptable
unknowns; the provider world never carries gold labels. The adapter runs at a
local provider boundary with no network, no real provider, no paid API and no
telemetry. Measured shipped result: precision 1.000, coverage 1.000,
unknownPreservation 1.000 and missionSuccess 1.000 over 90 expected facts and
90 claims (0 fabricated, 0 wrong). The `always_unknown` baseline has null
precision, 0.000 coverage and 0.125 mission success, so abstention cannot buy a
precision score; the `fabricator` baseline has 0.385 precision, 0.000 unknown
preservation, 144 fabricated claims and 0.000 mission success; the `wrong_fact`
baseline has 0.533 precision and 0.533 coverage. Strata cover the seven regions
(africa 6, asia 9, europe 7, middle_east 7, north_america 7, oceania 6,
south_america 6), both years (2025 12, 2026 36), 16 carriers, source coverage
(covered 42, uncovered 6) and scenario (observed 30, codeshare 6, rebooking 6,
diversion 6); the covered stratum scores precision 1.000 and coverage 1.000,
while the uncovered stratum has 0 expected facts and reports null precision and
coverage with unknown preservation 1.000. Five provider-boundary faults were
injected over all 48 cases: `provider_timeout` (coverage 0.000, precision null),
`partial_response` (coverage 0.467, precision 1.000), `stale_cache`
(coverage 0.000, precision null), `conflicting_sources` (coverage 0.533,
precision 1.000) and `restart_mid_run` (coverage 1.000, precision 1.000); every
fault reports 0 fabricated unknowns, 0 wrong claims and unknown preservation
1.000. `npm run aviation:eval:check` passes the fixture check and the contract
gate; `npm run test:bench` 50/50, `npm test` 540/540, `npm run test:service`
480/480, `npm run bench:check` 48 cases, `npm run agent:eval:check`,
`npm run plan:eval:check` and `npm run verify:eval:check` hold, `npm run build`
75 files, and `npm run secrets:check` 1,656 tracked files with no credential
patterns. Limits: the evaluation scores the harness adapter at the provider
boundary, not a live hosted model or the durable runtime of #71; codeshare,
rebooking and diversion event facts are synthetic fixtures on real routes,
carriers and months, and human adjudication of sampled claims still needs two
reviewers; plan numeric targets are recorded as `targets-not-measured` and stay
targets until measured. No new runtime input or boundary was added, so
`docs/THREAT_MODEL.md` is unchanged.

Durable workflow runtime (2026-12-18). `server/workflow_runtime.py` adds a
tenant-scoped durable kernel with five additive `workflow_*` tables (runs,
tasks, events, approvals, budget), fence-checked mutations, lease takeover,
checkpoints, pause/approve, atomic per-task and per-traveller budgets (`unset`
refuses spending), replay and trace. `server/verification_workflow.py` is the
verification adapter: bounded fan-out, a budget-gated registry proxy, a pause
before any archive write and an idempotent change-set commit after a traveller
approval. `server/service.py` creates the schema on start and exposes
`Workspace.workflow(principal)`, deriving the tenant from the authenticated
principal (`local` in single-user mode). Import, discovery and watch adapters
are not part of this change. Measured shipped result on 2026-12-18:
`server/test_workflow.py` 11/11 pass, including a 100-leg forced restart with
no lost or duplicate writes, stale-fence rejection, cancel stopping spend at
one tool call, `partial` runs on task and traveller budget exhaustion, zero
registry calls with an unset budget, fail-closed traveller approval, tenant
isolation, bounded concurrency (max active 2), idempotent start and an old
database gaining the tables without losing rows. Full gates: `npm test`
554/554 pass, `npm run test:service` 491/491 tests OK, `npm run test:bench`
50/50 tests OK, `npm run bench:check` 48 cases and 48 gold cases match,
`npm run verify:eval:check` holds (0 violations), `npm run build` 75 files,
`npm run drill:restore` ok with 1 recovery file, `npm run test:browser` PASS
and `npm run test:workspace` PASS. Limits: the kernel and adapter are exercised
with an in-process fake registry and do not add a network provider, queue or
egress host; import, discovery and watch adapters remain future issues; only
the verification adapter is wired to the kernel.

Hosted artefact uploads (2026-12-18). `server/artefacts.py` adds a tenant-scoped
byte store and `server/service.py` exposes `POST /api/uploads`,
`GET /api/uploads`, `GET /api/uploads/<id>`, `GET /api/uploads/<id>/content`
and `POST /api/uploads/<id>/delete`. The store validates archive-schema kinds
and content types (refusing HTML, XHTML, SVG and script media), the
100,000,000-byte schema bound and `session`/`workspace` retention, writes files
under `<root>/<tenant>/<art_...>` with `0700` directories and `0600` files, and
records metadata in an additive `uploads` table. Tenant scope comes from the
authenticated principal: 401 without a session, 404 for another workspace's id.
No public URL is minted and no new egress host or runtime dependency is added.
`server/test_uploads.py` and `server/test_tenancy.py::ArtefactTenancyTests`
cover the store, every upload route across two workspaces, operator metadata
non-disclosure, deletion purge and sync scope. The browser gates assert that no
upload metadata or bytes enter a service-worker cache and that a shared
workspace never writes the archive mirror into browser storage. Measured on
2026-12-18: `npm test` 565/565 pass, `npm run test:service` 502 tests OK,
`npm run test:tenancy` PASS, `npm run test:pwa` PASS, `npm run test:sync` PASS,
`npm run test:workspace` PASS, `npm run test:browser` PASS, `npm run build`
77 files, `npm run drill:restore` ok with 1 recovery file, and
`npm run secrets:check` 1,671 tracked files with no credential patterns.
Limits: no timed workspace retention duration or smaller product attachment cap
has been decided (the schema bound is used; ADR-0013 leaves retention open);
the hosted nginx example's 8 MB body cap is below the schema bound; artefact
bytes are in the data-directory backup and deletion purge but not in the JSON
workspace export or the per-collection sync routes (#84); the upload routes are
not yet called by the product UI or archive ingestion, and these gates ran on
loopback nodes, not the deployed host.
Personal aviation memory and time-versioned entity facts (2026-12-18). Schema v8 adds the `memory` and `entityFacts` archive collections with additive migration from v7. `src/domain/memory.mjs` implements fifteen memory kinds with source, updated-at, edit, local `aerion-memory-v1` export, per-item delete and clear, permanent versus trip scope and refusal of a one-off request. `src/domain/temporal.mjs` resolves dated entity facts by `validFrom`/`validTo` (`fieldAt`, `entityAt`, `legAt`), so a 2015 leg uses the 2015 view and an uncovered field stays unknown; `data/curation/temporal.json` pins two curated facts with HTTP(S) sources valid from 2026-12-17 (Asiana operating ceased, alliance none), and an archive fact wins a same-day `validFrom` tie over the curated pack. `src/domain/dimensions.mjs` adds ten collection dimensions over confirmed legs only, records each sample's source and denominator, and reports rarity as `not_assessed` below the 20-leg floor or when no dated fact resolves. The settings memory panel lives in `src/memory-panel.mjs` and is dynamically imported from the settings route; `dimensions.mjs` and its temporal chain are loaded through a dynamic import from `src/discovery.mjs`, and the in-app report block (`report.mjs`) and AgentResult validation (`agent-result.mjs`) are also dynamically imported, so the first-visit budget stays under 200 KB with margin across zlib builds while the service-worker SHELL (cache `aerion-shell-v26`) precaches `memory-panel.mjs`, `domain/memory.mjs`, `domain/dimensions.mjs`, `domain/temporal.mjs`, `temporal-data.mjs`, `report.mjs`, `domain/report.mjs` and `agent-result.mjs` for offline use. The panel has keyboard-reachable controls, a 390 px layout, local export and confirmed deletion. Deletion leaves no residual copy apart from explicit backups or exports: node save scrubs memory and entityFacts from `snapshots` and `GET /api/previous`, browser `StateStore` scrubs them from `localStorage` `.previous`, and a sync merge carries the local `memory` and `entityFacts` collections untouched instead of dropping them. Known trade-offs: rolling back via `.previous` restores memory as `[]` (privacy choice), `recover()` may keep the corrupted current archive in `.recovery-original` for manual recovery, and memory/entityFacts are not merged across devices. Measured shipped result on 2026-12-18 after merging main `963d538` (keeping the #149 reports, #153 uploads, #75 agent-team, #114 locale and #76 memory sections): `npm test` 584/584 pass, `npm run test:service` 529/529 tests OK (including the 14-test sync file and node snapshot privacy test), `npm run schema:check` schema v8 generated files match, `npm run data:check` 7 sources and 605 assets verify with attribution matching, `npm run test:browser` PASS including the memory add/edit/export/reload/delete/clear flow at 390 px with zero page errors and no deleted memory in `.previous`, `npm run test:a11y` PASS 288 audits (14 pages × 5 viewports × 2 themes in the journal edition, two edition pages in three editions, every Hangar room; settings waits explicitly for the lazy panel), `npm run test:visual` PASS 288 page snapshots and 160 tokens × 2 themes (baseline unchanged; the sampler does not select the new memory panel classes), `npm run test:workspace` PASS, `npm run test:pwa` PASS (including cold-offline loading of the memory panel and dimensions from the shell cache), `npm run test:sync` PASS, `npm run test:perf` PASS with first-visit bundle 194.0 KB gzip under the 200.0 KB budget (47 files, 711.0 KB raw; on-demand 40 files, 365.2 KB raw → 121.4 KB gzip), `npm run verify:eval:check` holds (0 violations), `npm run build` 82 files shipped, and `npm run secrets:check` 1696 tracked files with no credential patterns. Limits: the curated temporal pack currently covers only the two Asiana facts; the memory panel is local-archive UI and is not a hosted sync surface; fact-backed dimensions remain `not_assessed` without dated facts; no graph database, embedding service, new egress host, paid API or new licensed source was added, and collection denominators and the confirmed-experience rule are unchanged.

Conditional agent team (2026-12-18). `server/agent_team.py` adds the
deterministic L0-L4 level router, a strict skill-file loader and an additive
`agent_runs` table; `skills/*.json` holds one structured skill per level with
input/output schema, allowed tools, coverage constraints, a budget reference, an
error policy and an eval reference. Every routed run persists its chosen level
and a non-empty reason; a database CHECK rejects L2, L3 or L4 without one. The
router picks L0 for a complete draft, L1 for an image, incomplete fields or
unknowns, L2 for codeshare or duplicate flight numbers, L3 for a years-old
fuzzy memory, and L4 for a conflict or coverage gap (human confirmation or
unknown, no tools). Per-level budgets come only from optional configuration;
there are no default caps, and an unset level refuses tool execution without
calling the executor. Tool results are stored as untrusted data; control-looking
keys are stripped, and an injected instruction inside a tool result leaves
level, reason, budget, permissions and approval unchanged. `server/service.py`
adds `ensure_agent_schema` and `Workspace.agent_team(principal, config)` with
the tenant derived from the authenticated principal (`local` in single-user
mode). Measured shipped result on 2026-12-18: `server/test_agent_team.py` 13/13
pass (skill validation and injection inertness, router precedence, persisted
L2+ reason, no default caps, unset budget refuses, per-level call/unit budget,
tool-result injection inertness, tenant isolation, additive schema).
`bench/route_eval.py --check` routes 13 frozen cases (levels L0-L4, including
adversarial case RT-13) and the 16 agent/model eval-set briefs: all route cases
match their expected level and reason code, all costs equal `fixtureConfig`,
the injection case executed once and changed nothing, and the combined level
distribution is L0=2, L1=20, L2=2, L3=1, L4=4 with total fixture cost maxCalls
21 / maxUnits 21 (fixture data only, not product defaults). Gates: `npm test`
567/567 pass, `npm run test:service` 525/525 tests OK, `npm run test:bench`
55/55 tests OK, `npm run bench:check` 48 cases and 48 gold cases match,
`npm run plan:eval:check` 8/8 cases and contract holds, `npm run
agent:eval:check` holds including `route:eval --check`, `npm run
verify:eval:check` holds (0 violations), `npm run build` 77 files,
`npm run secrets:check` 1,684 tracked files with no credential patterns. Limits:
the router and skill runner are exercised offline with an in-process executor;
no model, provider, network, paid API or new egress host is involved. Routing
is not yet wired to the existing research execution path or the UI; L4 and all
skill files expose no write or external action, and external actions still
require approval. Budget caps remain unset until the owner configures them.

Locale formatting gate (2026-12-18). Stage 1's first half shipped in #139; this
change closes the remaining gate and test gaps without changing copy, state,
denominators or the viewer-time-zone decision. `test/i18n.test.mjs` reads every
file under `src/` and rejects `.toLocaleString()`, `.toLocaleDateString()` and
`.toLocaleTimeString()` that omit the locale, pass `undefined`, or pass only an
options object, and rejects `Intl` number, date, relative-time, collation, list
and plural formatters without an explicit locale. `src/share-card.mjs` is the
one declared English exception (`CARD_LOCALE = 'en-US'`); the test names it and
keeps checking that its pin is explicit. `src/next/lounge.mjs` passes the
selected `locale` when it reads the resolved time zone. A node test runs the
route-table expressions in a German host in `Europe/Berlin` and a Chinese host
in `Asia/Shanghai` and asserts identical route values (`9,877` km, `10,428`
observations, recorded date string) while the two hosts print different number
formats; the browser locale smoke now runs the two contexts in `Asia/Shanghai`
and `America/Los_Angeles` and compares the whole route row, route detail and
passport card. Measured on 2026-12-18: `npm test` 567/567 pass, `npm run
test:locale` PASS (route table, route detail and passport card read `9,877` in
both contexts), `npm run test:browser` PASS, `npm run build` 77 files,
`npm run secrets:check` 1,684 tracked files clean, `npm run verify:eval:check`
0 violations. Limits: `formatDateTime` and `formatClock` still render an
instant in the viewer's time zone, which is a pending maintainer decision (UTC
versus an airport zone); `localeCompare` calls that sort codes and dates are
not covered by this gate.

Collection sync for drafts, assertions, artifacts and change sets (#84) measured on 2026-12-18. `server/sync.py` extends the operation log with a `collection` column and additive tables `sync_items`/`sync_item_fields`, reuses schema-derived per-collection field lists and bounds, orders merge application artifacts → flights → drafts → assertions → change sets, and materialises only valid rows so a dangling reference is reported as a `__reference__` conflict while the archive still loads; the row appears once the artifact or draft arrives and the conflict is marked resolved. Change sets sync as proposals only: a stale `base` revision against the local leg is reported as a `__base__` conflict and no leg is written by sync. The status response and bundle carry the four collection counts, the settings sync panel shows them, and the export ops name their collection. Five new `server/test_sync.py` cases cover draft arrival with timestamps, tombstones for all four collections, dangling-reference reporting plus ordering resolution, proposal approval/no-write and stale-base conflict, and two-device replay never dropping a collection; `scripts/sync-smoke.mjs` exercises the same five cases against three services and Chromium, and `scripts/workspace-smoke.mjs` checks the panel summary and exported collections. Recorded in the same run: `npm test` 584/584 pass (19.95 s), `npm run test:service` 534 tests OK (128.1 s), `npm run test:sync` PASS, `npm run test:workspace` PASS, `npm run build` 82 files, `npm run test:browser` PASS, `npm run secrets:check` 1,696 tracked files clean, `npm run verify:eval:check` 0 violations. Limits: artifact bytes (not metadata) still do not cross devices; reference and base conflicts are reported, not auto-adjudicated, and only flight field conflicts can be restored; missions, wishes, audit, memory and entity facts remain carry-over-only; runs and captures were on this Linux machine with SQLite and Chromium, not on a second physical device.

Private artefact attachments (#116) measured on 2026-12-19. The attach UI
exposes image and PDF only (the other schema kinds stay out of the attach UI);
the archive keeps metadata only, with the existing `origin` field binding a
record to its leg and media type as `leg:<flightId>|<media-type>`, and the
supported audit kinds add `artifact.add` and `artifact.delete` without a schema
version change. Static and local modes store bytes in device-local IndexedDB
`aerion-artefacts-v1` (store `blobs`) keyed by artefact id and verify
`contentSha256` on read; a missing or corrupted blob renders `文件缺失` with its
hash rather than an empty image. The leg detail lists attachments (image
thumbnail, download for PDF), attaches and deletes them with bytes and metadata
together, and falls back to the hosted tenant upload store in a shared
workspace without writing bytes to `localStorage`, IndexedDB or the
service-worker cache. Export-with-files writes a zip with `manifest.json`
(artefact id → file name → sha256), `archive.json` (metadata only) and
`artefacts/<id>.<ext>`; import verifies every file hash and restores metadata
and bytes. `test/artefacts.test.mjs` adds 7 tests and one `test/import.test.mjs`
case covers the zip round trip; `scripts/smoke.mjs` exercises static
attach/list/open/download/corrupt/missing/atomic delete/audit/zip restore on a
fresh profile, and `scripts/pwa-smoke.mjs` checks a hosted workspace keeps
artefact metadata and bytes out of browser storage and caches. Measured on
`a68e130`: `npm test` 592/592 pass (19.65 s), `npm run build` 84 files,
`npm run schema:check` schema v8, `npm run test:browser` PASS,
`npm run test:pwa` PASS (including hosted no-browser-storage), `npm run
test:workspace` PASS, `npm run test:service` 534 tests OK (117.024 s),
`npm run secrets:check` 1,699 tracked files with no credential patterns.
Limits: the product attachment size limit remains a pending Owner decision
(only the schema `artifact.bytes.max` bound is enforced, not stated as a
product cap); a device-local blob is lost if browser site data is cleared (the
zip export is the backup); the fresh-profile restore was exercised on the same
Linux machine, not a second physical device; the hosted import-with-files path
is covered by unit remap tests, not a browser gate; OCR, barcode, camera UI and
syncing bytes remain out of scope (#66/#84).

## Attachment bundle follow-up (2026-12-19)

PR #160 first-visit bundle exceeded the 200.0 KB gzip budget because
`src/app.mjs` statically imported `artefacts.mjs` and `zip.mjs`. On `c575f21`
the attachment UI, metadata and zip export/import helpers load on demand via
dynamic `import('./artefacts.mjs')`; both modules remain in the service worker
precache (`aerion-shell-v27`). Measured on `c575f21` with Chromium
`chromium_headless_shell-1208`: `npm run test:perf` PASS — first-visit bundle
197.7 KB gzip / 200.0 KB budget (47 files, 724.6 KB raw; `artefacts.mjs`
3.5 KB and `zip.mjs` 1.5 KB charged on demand), FCP 192 ms / 1500,
atlas build 322 ms / 1500, DOM nodes 392 / 1500, heap 28.0 MB / 150 MB;
`npm test` 592/592 pass (20.11 s), `npm run build` 84 files,
`npm run schema:check` schema v8, `npm run test:browser` PASS,
`PWA_PORT=4481 npm run test:pwa` PASS, `npm run test:workspace` PASS,
`npm run test:service` 534 tests OK (105.987 s), `npm run secrets:check`
1,699 tracked files clean.

Sentinel watches and self-hosted Web Push (2026-12-19, branch `feat/78-sentinel-watches` with `origin/main` `338206c` merged and fixes at `47682f8`, first PR slice of #78). `server/sentinel.py` adds additive watch storage (`watch_specs`, `watch_runs`, `watch_events`, `sentinel_notifications`, `sentinel_push_subscriptions`, `sentinel_vapid`), deterministic change detection for observed aircraft type/new carrier over the pinned BTS T-100 pack and re-priced offers through the offer gateway, notification policy, scheduler tick with leases/fences and bounded backoff, node-generated VAPID keys and direct RFC 8291/8292 Web Push delivery. Owner-approved defaults (2026-12-19 06:34Z): quiet hours 22:00–08:00 local editable/disableable, digest opt-in at 09:00 local with immediate default, minimum interval 1 h (values below 3600 s rejected) /default 6 h, budget 3 per watch per local day (digest counts once), cooldown 6 h, TTL 24 h with expired/unrevalidated offers dropped before delivery, subscription removal on invalid endpoint and prune after 90 days with metadata-only storage; Web Push only, self-generated VAPID, no mail and no third-party service. Changes found during cooldown or quiet hours that share a deferred delivery time coalesce into one notification at the next allowed time. Push delivery performs its DNS/HTTPS I/O outside the workspace lock, using a default `socket.getaddrinfo` resolver, with internal defensive bounds of 200 send attempts and a 25 s wall-clock budget per tick and a 120 s claim lease. `AERION_VAPID_SUBJECT` must be one https or mailto link of at most 200 characters without credentials or a fragment; an unusable value refuses startup. The settings route gains a lazily imported `src/sentinel-panel.mjs` (VAPID-keyed subscription registration, metadata-only list, removal, watch list with run/delete) and `src/sw.js` gains `push`/`notificationclick` handlers (VERSION stays `aerion-shell-v28`); `/api/sentinel/*` stays network-only and is named in the metrics vocabulary. `server/test_sentinel.py` holds 47 tests with an injected clock and fixture provider/recording push opener. Measured on 2026-12-19 after merging main `338206c`: `npm test` 596/596 pass, `npm run test:service` 610 tests OK (47 sentinel tests; a verbose rerun also passed 610 after one transient segfault in an earlier standard run), `npm run build` 86 files shipped, `npm run test:browser` PASS (static settings panel says push needs the node), `npm run test:pwa` PASS (self-hosted subscription registered with the node's VAPID public key, no third-party request), `npm run test:workspace` PASS, `npm run test:a11y` PASS 288 audits (passed on rerun after one timeout waiting for `#metrics .metric`), `npm run test:visual` PASS 288 snapshots, `npm run test:perf` PASS first-visit 198.2 KB gzip under the 200.0 KB budget (47 files, 726.4 KB raw; on-demand 44 files, 396.3 KB raw → 132.1 KB gzip; sentinel-panel 3.1 KB on demand), `npm run secrets:check` 1711 tracked files with no credential patterns. Limits: the observation pack is monthly historical evidence; no offer provider is configured so offer watches report `not_configured` and never egress; watch creation UI is not in this slice (the node API creates watches); the remaining watch target types stay tracked on #78; workspace JSON export/import (`aerion-workspace-v1`) does not carry sentinel tables (watches, subscriptions, VAPID key, notification history), so use the whole-node backup to preserve them; an `aircraft_type` dedup key is `[watch, kind, target]` and a target notifies once for the watch lifetime; the 100-watch, 50-subscription, 200-notification, 300 s push-TTL and send-budget values are internal defensive bounds, not UI-surfaced product quotas; Chromium push registration stubs the browser push endpoint because headless Chromium has no push service; only Chromium was measured; egress host policy for user-provided push endpoints remains pending the ADR-0015 Owner decision.
## Operator token lifecycle, identities and failure counter (2026-12-19)

Issue #100 implements the four Owner decisions of 2026-12-19 06:34Z.
`server/admin_auth.py` adds `AERION_ADMIN_TOKEN_FILE` (regular file owned by the
node user, mode no looser than `0600`, re-read on every admin request) with
`AERION_ADMIN_TOKEN` as the fallback only when no file is configured. A file
holds one token per line as `<label>:<token>` or a bare token (label
`operator`), so adding a line and then removing the retired line rotates
tokens without a restart or a dropped tenant session. An unusable file fails
closed: startup refuses before opening the database, and a file that becomes
invalid during rotation makes admin routes answer `503 admin_unavailable`.
Every `admin.request` log line carries `operator` (matched label or
`unidentified`); operator audit entries (`workspace.suspended`,
`workspace.resumed`, `workspace.deleted`, `report.triaged`) carry the label in
`detail.operator` and in `/api/admin/audit`'s top-level `operator`. Unauthorized
attempts are counted in memory; when the operator sets
`AERION_ADMIN_FAILURE_THRESHOLD` (whole number >= 1), a consecutive run
reaching it emits one `admin.failure.threshold` log line per run. There is no
built-in threshold: unset disables only that log event, while the counters,
`thresholdReached` and the `/admin.html` disabled state appear on
`/api/admin/overview` under `admin`. The 60-per-minute per-address rate limit and constant-time
comparison are unchanged; no new egress, dependency or schema change was
added (`src/sw.js` stays `aerion-shell-v28`).

Measured on `b35ea71`: `npm test` 596/596 pass (16.77 s), `npm run
test:service` 563 tests OK (135.412 s), `npm run test:admin` PASS, `npm run
test:tenancy` PASS, `npm run test:workspace` PASS, `npm run test:browser`
PASS, `npm run build` Static build complete: dist/ (85 files shipped
without comments), `npm run schema:check` schema v8, `npm run secrets:check`
1,708 tracked files clean. Browser gates used Chromium
`chromium_headless_shell-1208`; the browser gate passed on its third run after
its first two runs hit the scroll assertion at `scripts/smoke.mjs:376` (619 and
607 against 600) on unchanged main-app code. `test:perf` was not rerun for
#100 because the first-visit entry graph is unchanged (only
`admin.html`/`admin.mjs`, on demand, and server code changed). Known limits:
the failed-attempt counter and latch are per-process and reset on restart; the
threshold log exists only when the operator sets `AERION_ADMIN_FAILURE_THRESHOLD`;
there is no lockout beyond the existing rate limit, because the chosen channel
is logs plus the admin surface; token file rotation relies on an atomic rename
by the operator.

## Verification: suggested resolution for source-versus-source conflicts (2026-12-19)

Issue #140 implements the Owner decision of 2026-12-19 06:34Z in
`server/verification.py`: a source-versus-source conflict prefers the answer
that states a basis, and when both or neither answer states a basis no ranking
is proposed. A source row records `basisStated` only when its own answer
carried a basis (`resolve_codeshare` and `get_actual_aircraft`); the engine's
provenance labels and observation times do not count. `rank_source_groups`
returns the preferred group or none with the reason. The conflict record keeps
both evidences and adds `proposed: {to, reason}` only where the rule allows;
`validate_report` refuses a suggestion naming another answer, a suggestion
where both or neither state a basis, a missing required suggestion, and an
identity conflict carrying a proposal. The suggestion never becomes a ledger
proposal; the dimension stays `conflict` with no value and the existing
leg-versus-source suggestion shape is unchanged. `bench/verify-cases.json`
gold expectations now record the preferred source for the 40
source-versus-source cases; `bench/verify_eval.py` reports preferred-source
sample, named count and Wilson lower bound (40/40, lower bound 0.93665, 0
declined) and the ledger cross-check stays at 0 violations. ADR-0027 records
the amendment. No schema, egress, dependency or service-worker change
(`src/sw.js` stays `aerion-shell-v28`).

Measured on `8040888` (code/test state; the ADR-0027 amendment and this record
add docs only): `npm test` 596/596 pass (15.68 s), `npm run test:bench` 59
tests OK (31.385 s), `npm run test:service` 570 tests OK (149.257 s; the first
full run hit a transient Python segmentation fault, clean on rerun),
`npm run verify:eval:check` cases match 1,665, contract holds, ledger
cross-check 1,200 change sets / 0 violations, `npm run build` 85 files,
`npm run schema:check` schema v8, `npm run secrets:check` 1,708 tracked files
clean. Known limits: the rule ranks only the sources the engine already has;
identity conflicts still propose nothing; the 40 source-versus-source
evaluation cases are synthetic fixtures and all state a basis on exactly one
side, so the both/neither classes are covered by unit and validator tests
rather than the frozen evaluation; no UI code, route or product wording
changed.

Passport wording (#174 `feat/174-consistency-hash-wording`): the canonical SHA-256 over the public snapshot and Circle documents is a content-consistency hash, not a cryptographic signature. UI and widget copy (`src/app.mjs`, `src/widget.mjs`, `src/widget.html`, `src/profile-schema.mjs`, `src/workspace.mjs`), server messages (`server/circle.py`, `server/service.py`), README, CHANGELOG and current documentation now say "content-consistency hash" / "内容一致性哈希". The v3 `signature` wire field, error codes, canonicalisation and verification behaviour are unchanged. Earlier entries in this append-only record used "signature" for the same hash; that term was inaccurate and is corrected here. `test/consistency-hash-wording.test.mjs` guards the wording and `test/profile.test.mjs` pins the v3 wire field.

Measured on `544d4a8` (this paragraph adds docs only): `npm test` 600/600 pass (18.06 s), `npm run test:service` 570 tests OK (241.333 s), `npm run build` 85 files, `npm run schema:check` schema v8, `npm run secrets:check` 1,709 tracked files clean (re-measured after correction: 1,709 on both `544d4a8` and the docs-only `b1cc50a`, which included the new test file; the earlier 1,708 was an undercount), `npm run test:browser` PASS (first attempt hit a transient `EADDRINUSE` on port 4197, second the known scroll assertion at `scripts/smoke.mjs:376` (619 !== 600) on unchanged main-app code, third passed), `npm run test:workspace` PASS, `npm run test:a11y` PASS (288 audits: 14 pages × 5 viewports × 2 themes in the journal edition, the two edition pages in 3 editions, every Hangar room at every viewport in the journal edition and at 390 and 1440 in the other two; token contrast, keyboard focus and reflow), `npm run test:visual` PASS (288 page snapshots on Chromium 145.0.7632.6, 160 tokens × 2 themes; self-test PASS), `npm run test:circle` PASS. No schema, egress, dependency, service-worker (`aerion-shell-v28`) or v3 wire-format change.

## Verification: signed passport v4 (2026-12-19)

Issue #175 implements the Owner decision of 2026-12-19 14:17Z across
`server/circle.py`, `server/ed25519.py`, `src/passport-crypto.mjs`, the Circle
UI and API, and ADR-0032. Passports are `aerion-passport-v4`: each own passport
carries an Ed25519 issuer block (`keyId`, `algorithm`, `publicKey`) and a
signature over the canonical v4 document (fixed field order, structured
avatar/months/issuer/snapshot; the SHA-256 content-consistency hash is
unchanged for v3). Ed25519 is implemented in pure Python (RFC 8032) and
verified in browsers with WebCrypto; RFC 8032 test vectors 1–3 and a
Python-to-WebCrypto cross-check pass. Import pins a key only on explicit
confirmation (`confirmPin`; `unknown_issuer` returns HTTP 409 with key ID,
fingerprint, rotation flag and `requiresConfirmation`), verifies the signature
before pinning or revocation checks, and keeps accepting unsigned v3 documents
(re-publish upgrades an own v3 passport to v4). Pins are written only after
self, block, downgrade, revocation and replay checks pass; a pinned v4
identity cannot be replaced by an unsigned v3 document or by a follow/share
signed with another key, and embedded senders in follow/share documents never
create a pin. Rotation is traveller-initiated
(`POST /api/circle/passport/rotate`), issues a new key and re-signs; there is no
automatic rotation period/expiry and no key escrow/recovery in v1.1. Revocation
is signed by the holder (or a v3 content-consistency hash for a legacy own v3
passport); a node records a local revocation tombstone only when the
revocation is signed by a key matching an existing pin, rejects replay of a
document whose signed `publishedAt` is not later than it with
`revoked_passport`, and a revoked document from an unknown, unpinned or
mismatched key (including unsigned v3) returns `revoked_passport` without
pinning, recording a tombstone or changing peer, follow or share state;
delisting removes an imported peer locally without forging a revocation
document while keeping pin history and revocation memory.
Verification checks structural/signature fields, then revocation, then pin
state, in both node and browser, and Ed25519 rejects small-order public keys
and `R` points. Typed errors: `invalid_passport`, `tampered_content`,
`unknown_issuer` (409), `revoked_passport` (410). No schema, archive format,
egress host, runtime dependency or service-worker cache change (`src/sw.js`
stays `aerion-shell-v29`). Known limits: key pinning is trust-on-first-use
with explicit confirmation and no revocation-distribution or timestamp/expiry
checking; a rotated key must be re-confirmed on each peer; v3 documents remain
unsigned; no browser test clicks the new rotate or delist buttons (rotation and
delist are covered by `server/test_circle.py`, and `scripts/circle-smoke.mjs`
covers v4 import with the pin-confirmation dialog); the browser smoke test's
smooth-scroll assertion is timing-sensitive on this machine.

Measured on `1ba12c0`: `npm test` 608/608 pass (19.017 s), `npm run
test:service` 584 tests OK (138.043 s; includes 4 Ed25519 tests and 35 Circle
tests), `npm run build` 90 files, `npm run schema:check` schema v8, `npm run
secrets:check` 1,721 tracked files clean, `npm run test:circle` PASS,
`git diff --check` clean. The RFC 8032 vectors and Python/WebCrypto cross-check
run inside `node --test test/passport-v4.test.mjs` (4 tests) and `python3 -m
unittest discover -s server -p 'test_ed25519.py'` (4 tests). Earlier on code
head `a86fafd` (before the server-side security-fix delta): `npm run
test:workspace` PASS, `npm run
test:browser` PASS on the fifth attempt (the four earlier attempts hit the
known timing-sensitive smooth-scroll assertion at `scripts/smoke.mjs:386` with
609, 607, 621 and 619 !== 600; the test was not modified), `npm run test:a11y`
PASS (288 audits: 14 pages × 5 viewports × 2 themes in the journal edition, the
two edition pages in 3 editions, every Hangar room at every viewport in the
journal edition and at 390 and 1440 in the other two; token contrast, keyboard
focus and reflow), `npm run test:visual` PASS (288 page snapshots on Chromium
145.0.7632.6, 160 tokens × 2 themes; self-test PASS).

Session-bound shared attachment save (#189 `feat/189-shared-session-bound-attachment-save`): hosted upload routes (`GET /api/uploads`, `GET /api/uploads/<id>`, `GET /api/uploads/<id>/content`, `POST /api/uploads`, `POST /api/uploads/<id>/delete`) validate an optional `X-Aerion-Workspace` + `X-Aerion-Session` pair before reading, writing or deleting bytes; a stale or partial pair returns `409 session_binding_changed`, callers without the pair keep working, and `/api/session` advertises `uploadMaxBytes`. `src/attachment-save.mjs` exports the lazy `saveLegAttachment` entry, now used by the classic attach flow, which checks that the leg exists and the caller may write, enforces the schema and advertised upload bounds, hashes bytes, keeps hosted content on the node and device content in IndexedDB, preserves the committed revision and audit path, and reconciles or retains blobs on ambiguous failures. A `409 session_binding_changed` response is a definite client refusal: `AuthRequiredError` and `WorkspaceSuspendedError` now carry the HTTP `status`, so `saveLegAttachment` reports `upload_rejected` (no retained fresh blob, no recovery flag) instead of `upload_uncertain`; `test/attachment-save.test.mjs` and `test/workspace-api-binding.test.mjs` pin that mapping. The service worker shell cache moved from `aerion-shell-v29` to `aerion-shell-v30` so the new lazy module is precached. Measured on merge commit `4c31850` (merge of `origin/main` `1f312a4`, #136 A1; this paragraph adds docs only): `node --test test/attachment-save.test.mjs test/workspace-api-binding.test.mjs` 15/15 pass; `npm test` 627/627 pass (19.285 s); `npm run test:service` 587 tests OK (158.876 s); `npm run build` 92 files; `npm run test:pwa` PASS (first attempt failed at `scripts/pwa-smoke.mjs:30` while a concurrent verification run held port 4321; clean rerun on `PWA_PORT=4322`); `npm run test:tenancy` PASS (first attempt hit a concurrent run claiming the fixed ports 4196/4197; clean rerun; claim, HttpOnly cookie, workspace isolation, roles, invite and session revocation, ownership transfer, audit, export-on-delete, owner re-entry, loopback-only gate, cross-site refusal, GitHub start redirect and state gate, hosted claim with a bootstrap token, open sign-up gate and workspace caps); `git diff --check` clean. The merge with `origin/main` conflicted only in `docs/VERIFY.md`; both the #189 and #136 entries were kept. Earlier on code head `fe2d000` (before merging main): `npm run test:workspace` PASS; `npm run test:browser` PASS on the third attempt after two failures at `scripts/smoke.mjs:386` (`607 !== 600`, the known timing-sensitive scroll assertion on unchanged scroll code); `npm run test:a11y` PASS (288 audits: 14 pages × 5 viewports × 2 themes in the journal edition, the two edition pages in 3 editions, every Hangar room at every viewport in the journal edition and at 390 and 1440 in the other two; token contrast, keyboard focus and reflow). Real-browser captures were re-taken on the merged build (`4c31850`) against a `server/service.py --tenancy` node with the owner re-enter session, on `classic.html` (zh-CN only), at 390/768/1024/1440 widths, stored under `.tmp/attach-189/` and never committed (`zh-normal-<width>.png`, `zh-error-<width>.png`, `zh-offline-stale-<width>.png`). Observed via browser DOM/layout readback (image pixel inspection was unavailable on this model): normal shows one image and one PDF, both `data-state=ready`, with `下载图片`, `下载 PDF`, `删除` and status `附件已上传到工作区。`; error rejects a `.txt` with `附件添加失败：只支持图片和 PDF 附件`; offline-stale shows the banner `离线 · 正在显示只读缓存；恢复连接后可继续编辑。` with `重新载入` and an attach attempt reports `离线只读：重新连接后即可添加附件。`. At all four widths the attachment section is 298/480/614/644 px wide (left 46/46/148/156), the attach button is visible without overflow, both attachments remain ready, the status line is visible and neither the document nor the attachment section scrolls horizontally; zero page errors. No schema, egress, dependency or storage-policy change. Known limits and UI waiver: the classic interface has only zh-CN copy (`APP_LOCALE = 'zh-CN'`; all classic HTML is `lang="zh-CN"`), and the Next interface has an en/zh selector but no attachment UI, so an English capture has no attachment surface to show; the attachment save path has no loading indicator (status is set only after completion and the button/label is unchanged), so no loading capture exists, and the empty state (`尚无附件。`) is unchanged from the pre-existing UI. Wiring a Next attachment UI remains out of scope for this issue.

## Verification: Atelier entry routes and auth return (#136 A1)

Atelier entry routes (slice A1 under #136): shared, bookmarked, reloaded and
history-navigated fragments resolve to the owning entry. The five route names
only Atelier owns (`#/today`, `#/flights`, `#/capture`, `#/favorites`,
`#/sync`) and the two home aliases stay in Atelier; classic fragments, unknown
fragments and account callbacks still land on classic. `#/verify` reaches the
classic verification workbench through an explicit bridge from Atelier and
directly from root. An `auth_required` response redirects to the classic
account gate carrying only a validated `returnHash`, and the gate returns to
the requested Atelier fragment after claim, invitation, owner re-entry or
GitHub sign-in. For hosted GitHub sign-in the gate stores the validated
same-document fragment in tab-scoped `sessionStorage` when the sign-in link is
clicked; on the node's `/?github=signed_in` or `/?github=created` callback
Atelier consumes and clears that value before routing. Unsafe or foreign
values are ignored and storage failure falls back to the Atelier home; the
server GitHub routes keep their fixed `/?github=<status>` redirect and accept
no return parameter. `test/atelier-entry.test.mjs` covers entry decisions,
Atelier route resolution, redirect construction, rejection of unsafe return
values and storage remember/consume/clear/rejection; `scripts/next-smoke.mjs`
covers direct loads from root and `/next.html`, a shared URL with reload,
back/forward history, the `#/verify` bridge, the `auth_required` handoff from
both entries and the GitHub callback return leg with the OAuth start hop
stubbed to redirect to `/?github=signed_in`.

Measured on `34cc9f6`: `npm test` 612/612 pass (19.655 s), `npm run
test:service` 584 tests OK (242.928 s), `npm run build` 91 files,
`node scripts/next-smoke.mjs` PASS (including the GitHub callback return to
`#/flights` with storage cleared), `npm run schema:check` schema v8, `npm run
secrets:check` 1,722 tracked files clean, `git diff --check` clean. Limits:
the browser smoke stubs the provider hop at `/api/auth/github/start`; a full
hosted GitHub OAuth round-trip is not exercised end to end. Classic pages
remain the destination for the retained capabilities listed in the
`docs/DEPLOY.md` route parity ledger.

## Verification: embeddable public passport page (2026-12-19)

Issue #176 adds `src/passport.html`, `src/passport.mjs`, `src/passport.css` and
the pure `src/passport-view.mjs` model. The page reads `/passport.json` from its
own origin (forwarding a `?workspace=<id>` query when present), verifies an
`aerion-passport-v4` document with `verifyPassport` from
`src/passport-crypto.mjs` (WebCrypto Ed25519), and renders only allow-listed
public fields: handle, display name, initials avatar, monthly aggregates, public
snapshot aggregates/coverage/collections, publish time and the issuer key block.
Extra fields on the document are never read; a snapshot with an unexpected field
is refused. Typed states are `valid`, `unsigned` (v3 content-consistency hash
only, labelled unsigned with no issuer block), `unknown_issuer` (key id and
fingerprint shown, no profile content until explicit confirmation), `revoked_passport`,
`tampered_content`, `invalid_passport`, `unpublished` and `error`; only `valid`
and `unsigned` render profile content. Confirming an issuer fingerprint stores it
per passport id in `localStorage` `aerion.passport.pins.v1`; pins are never
written automatically, and a rotated or new key needs one explicit confirmation.
The static document carries Open Graph/embed metadata (`og:type=profile`,
`og:title`, `og:description`, `og:image` = local `brand/icon-512.png`,
`twitter:card`, description); after verification the page updates title,
description, `og:url` and `og:image` to the public profile. Assets are listed in
`notPrecached` in `scripts/build.mjs` alongside `widget.html`; the service-worker
shell cache stays `aerion-shell-v30` (no shell change, no cache bump) and the
existing 200.0 KB first-visit budget is unchanged (`scripts/perf.mjs`). No schema,
sharing allow-list, egress host or runtime npm dependency changed. Tests:
`test/passport-embed.test.mjs` pins fixture verification, typed state mapping,
allow-list/pin helpers and static metadata; `scripts/smoke.mjs` covers
unknown-issuer withholding, explicit confirmation, private-field non-leak,
tampered, revoked, unsigned v3, unpublished and error states plus Open Graph
metadata; `scripts/circle-smoke.mjs` exercises the same page against a real node
(publish → confirm → valid, then revoke → revoked state); `scripts/a11y.mjs` and
`scripts/visual.mjs` include `passport.html` through `scripts/design-matrix.mjs`
using committed test fixtures (RFC 8032 test key only, no real key material).

Measured on merged head `4b8c49d` (code `851b21c`, main `0a894cb` merged): focused `node --test test/passport-embed.test.mjs
test/a11y-contract.test.mjs test/consistency-hash-wording.test.mjs` 14/14 pass;
`npm test` 639/639 pass (19.542 s); `npm run test:service` 587 tests OK
(161.180 s); `npm run build` 96 files; `npm run test:browser` PASS on the first
attempt on the merged head including the new embed assertions (on pre-merge
`927a29a` it passed on the fourth attempt after three known smooth-scroll
assertion hits at `scripts/smoke.mjs:442`, `607 !== 600` / `621 !== 600`,
unchanged product code); `npm run test:a11y` PASS
(298 audits: 15 pages × 5 viewports × 2 themes in the journal edition, the two
edition pages in three editions, every Hangar room); `npm run test:visual` PASS
(298 page snapshots on Chromium 145.0.7632.6, 160 tokens × 2 themes, self-test
PASS; baseline added 3,620 lines and removed 0); `npm run test:perf` PASS with
first-visit bundle 98.3 KB gzip under the 200.0 KB budget (37 files, 310.8 KB
raw; on-demand 65 files 257.0 KB gzip including `passport.mjs` 3.2 KB,
`passport-view.mjs` 1.8 KB, `passport.html` 1.3 KB and `passport.css` 0.8 KB);
`npm run test:circle` PASS (including the real-node embed checks);
`npm run test:workspace` PASS; `npm run schema:check` schema v8;
`npm run secrets:check` 1,739 tracked files clean; `git diff --check` clean.
Real-browser captures on 2026-12-19 under `.tmp/passport-176/` (not committed; captured on `927a29a` before merging main `0a894cb`, page assets unchanged by the merge):
32 zh-CN screenshots (`zh-{unpublished,unknown-issuer,normal,loading,offline-error,
tampered,unsigned-v3,revoked}-{390,768,1024,1440}.png`) and
`observations.json`. Normal, unknown-issuer, confirmation, revoked and
unpublished states came from real `server/service.py` nodes; tampered and
unsigned v3 states from the real static server serving real fixture files;
loading and offline/error from browser network conditions. Readback at every
width: no horizontal overflow in any state; normal state renders 5 metrics and
the issuer block with the profile visible; unknown-issuer, tampered, revoked,
unpublished, loading and error withhold profile content; zero page errors.
Keyboard walk: the skip link receives a 3 px focus ring, the confirmation
button receives a 3 px focus ring, and Enter confirms the key and moves the page
to `valid`. Limits: the page is zh-CN only like `widget.html`; English copy and
English captures are not implemented and an English capture waiver is requested
from the maintainer. The page is non-precached and network-only by design (a
withdrawn document must stop being served), so there is no offline-stale state;
a failed fetch shows the `error` state with a retry button. Open Graph metadata
is generic before JavaScript runs and updated client-side after verification;
crawlers that do not execute JavaScript see the generic card. The captures were
read back as DOM/layout measurements, not reviewed as pixels.
## Verification: route parity ledger v2 and completeness gate (#136 A2)

The route parity ledger behind Atelier is now a checked-in JSON source of
truth (`schema/parity-ledger.json`, version 2) with one row per classic
capability: 45 capabilities across all 14 classic pages, 35 retained gaps
owned by #136, and 35 classic exits mapped to pages. The hand-written
`docs/DEPLOY.md` table is generated from the ledger between
`parity-ledger:start`/`parity-ledger:end` markers (`npm run parity:build`),
and `npm run parity:check` (also a CI step after `schema:check`) fails on a
missing classic page, duplicate id, unknown Atelier destination, unowned
retained gap, a classic exit without a ledger row or without a retained-gap
row, an unregistered dynamic exit, or drift between the ledger and the
DEPLOY table. `test/parity-ledger.test.mjs` covers the checked-in ledger,
the negative cases and source scanning of the Atelier entry, lounge and
static shell.

Measured on `d8620a5`: `npm test` 616/616 pass (19.4 s), `npm run
test:service` 584 tests OK (169.3 s), `npm run build` 91 files, `npm run
schema:check` schema v8, `npm run secrets:check` 1,726 tracked files clean
(main had 1,722; this slice adds four files), `npm run parity:check` 45
capabilities on 14 classic pages, 35 retained
gaps, 35 classic exits mapped, `git diff --check` clean. Limits: the gate
scans the static classic exits in `src/next/main.mjs`, `src/next/lounge.mjs`
and `src/next.html`; a URL assembled elsewhere at runtime is not discovered
until registered. No `src/next/` or style files changed in this slice, so
browser smoke, a11y, visual and perf suites were not rerun.

## Verification: Atelier route matrix, keyboard access and baseline gates (#196 slice)

This slice covers the test and gate work permitted for #196 while its six
prerequisite features (#185, #188, #190, #193, #194, #195) stay `blocked`:
expanded route coverage in `scripts/next-smoke.mjs`, the built-root and real
tenancy session boundaries, keyboard-access fixes, and Atelier coverage inside
the existing accessibility and visual gates. It does not implement or unblock a
prerequisite feature; the prerequisite paths remain follow-ups on #196.

- `scripts/design-matrix.mjs` now owns the ten Atelier routes, their ready
  selectors, four viewports, the dark theme and both languages, and a shared
  `useAtelier()` setup. `scripts/a11y.mjs` runs an isolated local node
  (`scripts/atelier-node.mjs`) and audits those ten routes at 390/768/1024/1440
  in zh and en with token contrast, painted Atelier text contrast, keyboard
  focus and reflow. `scripts/visual.mjs` snapshots the same routes and
  viewports/locales into the existing baseline (288 → 368 pages: +80 Atelier
  entries, no classic page changed or removed) after normalizing port-bearing
  absolute URLs to relative `./` values.
- Keyboard fixes in Atelier: `src/next.html` adds the skip link to `#main-content`
  and the main landmark, `src/next/shell.css` reveals the skip link on focus,
  `src/next/lounge.mjs` promotes the welcome heading to `h2` so every route has
  one `h1`, and `src/next/lounge.css` raises the composer input focus ring to
  2px. `test/a11y-contract.test.mjs` and `test/design-system.test.mjs` require
  the Atelier matrix, baseline keys, contrast check and skip link.
- `scripts/next-smoke.mjs` covers direct load and reload of all ten Atelier
  fragments, back/forward across them, aliases, unknown-fragment not-found with
  a link back to overview, classic fallback for root classic-owned fragments,
  the classic `/classic.html` ownership boundary, root built-home rendering,
  picker cancellation preserving the fragment, zh/en titles at four widths, and
  an isolated `--tenancy` node reaching the classic account gate with the
  Atelier fragment preserved. The existing GitHub callback return leg is
  unchanged.

Measured on `986cb81` (the final code commit only adds the painted text-contrast
check to `scripts/a11y.mjs`, updates the smoke expected titles, and extends its
contract test): `npm test` 632/632 pass (18.9 s), `npm run test:service` 587
tests OK (158.934 s), `npm run build` 92 files, `npm run schema:check` schema
v8, `npm run secrets:check` 1,730 tracked files clean, `git diff --check`
clean, `node scripts/next-smoke.mjs` PASS (including `PASS: 10 Atelier routes
in zh and en at 390/768/1024/1440`, the real tenancy session boundary and the
GitHub callback return), `npm run test:a11y` PASS (368 audits; 10 Atelier routes
× 4 viewports × 1 theme × 2 locales; token contrast, Atelier text contrast,
keyboard focus and reflow), `npm run test:visual` PASS (368 page snapshots on
Chromium 145.0.7632.6, 160 tokens × 2 themes; self-test PASS), `npm run
test:perf` PASS (first visit 37 files 310.0 KB raw → 98.2 KB gzip; on demand 60
files 855.6 KB raw → 245.9 KB gzip; everything 344.1 KB gzip), `npm run
test:workspace` PASS (all journey summary), and `npm run test:browser` PASS on
rerun after one hit of the known `scripts/smoke.mjs:386` smooth-scroll timing
assertion (actual 619, expected 600); the assertion was not changed and the
rerun passed in full.

Gate integration: CI already executes `npm run test:a11y`, `npm run
test:visual`, `npm run test:browser` and `node scripts/next-smoke.mjs` in
`.github/workflows/ci.yml`; no new CI step is needed because the existing gates
now include Atelier through the shared matrix, and the checked-in baseline plus
contract tests fail if Atelier coverage or a snapshot disappears.

Limits: the six prerequisite feature paths remain unimplemented and `#196`
stays `blocked`; they are registered as follow-ups on the issue. Atelier
baseline snapshots use the dark theme and day scene (scene changes and the day
theme are exercised by `next-smoke`, not by a separate baseline). The painted
text-contrast check measures visible text over solid backgrounds and skips
gradient/image backgrounds and SVG; the hosted GitHub OAuth round-trip is still
stubbed at the provider hop as before. `scripts/smoke.mjs:386`'s smooth-scroll
flake is tracked separately and not weakened here. `.tmp/196-shots/` holds ten
local screenshots (zh/en at 390/768/1024/1440 plus skip-link focus and classic
fallback) as analysis evidence, not committed.

## Verification: Atelier baseline portability and main merge (#196 F1)

CI `verification` on `7b4735a` failed `npm run test:visual` with 40 changed
snapshots. Every difference was the new Atelier `.identity` margin
(`margin-top: auto` resolving to the remaining flex space in pixels), which
shifted by 1–2px with the runner's font metrics. `scripts/visual.mjs` now
records `.identity`'s declared margin as `auto 0px 0px` instead of the
layout-dependent resolved value, and the 80 Atelier baseline entries were
normalized to that value; `test/design-system.test.mjs` requires the
normalized value for every Atelier baseline key and `test/a11y-contract.test.mjs`
requires the normalization in the gate. The branch was updated with a normal
merge of `origin/main` (`a5de5d8`, #232) at `9c7e5a4`; the two gate-script
conflicts (`scripts/a11y.mjs`, `scripts/visual.mjs`) kept both sides: the
Atelier matrix/node plus the passport embed additions (`pagePath`,
`PIN_STORAGE_KEY`, passport selectors and fixture).

Measured on merged head `9c7e5a4`: `npm test` 640/640 pass (19.8 s), `npm run
test:service` 587 tests OK (164.921 s), `npm run build` 96 files, `npm run
schema:check` schema v8, `npm run parity:check` 45 capabilities on 14 classic
pages, 35 retained gaps, 35 classic exits mapped, `npm run secrets:check`
1,740 tracked files clean, `git diff --check` clean, `node
scripts/next-smoke.mjs` PASS (including the ten Atelier routes at four widths,
the real tenancy boundary and the GitHub callback return), `npm run test:a11y`
PASS (378 audits: 15 pages × 5 viewports × 2 themes in the journal edition,
the edition pages, Hangar rooms, and 10 Atelier routes × 4 viewports × 1 theme
× 2 locales with token contrast, Atelier painted text contrast, keyboard focus
and reflow), `npm run test:visual` PASS (378 page snapshots on Chromium
145.0.7632.6, 160 tokens × 2 themes; self-test PASS; the baseline adds 80
Atelier keys on top of main's 298 classic/passport keys (288 classic and 10
passport), with the `.identity` margin normalized), `npm run test:perf` PASS
(first visit 37 files 311.3 KB raw → 98.5 KB gzip; on demand 65 files 885.8 KB
raw → 257.1 KB gzip; everything
355.6 KB gzip), and `npm run test:workspace` PASS (all journey summary).

CI on `9c7e5a4`: both `verification` runs (pull_request run `50530026804`, push
run `50530020388`) completed `SUCCESS`, including `npm run test:visual` and
`npm run test:browser`. Locally `npm run test:browser` first hit port 4197
occupied by another concurrent gate run, then hit the known smooth-scroll
timing assertion (now `scripts/smoke.mjs:442`, same assertion moved by main;
actual 607 and 603, expected 600) twice, and the next run passed in full. The
assertion was not changed; the flake is tracked separately. Limits remain as
recorded in the previous section, and the six prerequisite feature paths stay
`blocked` and registered on #196.

## Verification: next-flight, apron and camera sync (2026-12-19)

Issue #192 adds the pure selector `src/next/next-flight.mjs` and feeds one
selected leg to the boarding card, `planFor` and the globe camera. Cancelled
legs and confirmed passenger experiences are excluded. A leg with a stated
date, `departureTime` and valid IANA `departureZone` is compared by its
resolved local departure instant using `Intl.DateTimeFormat` parts in that
zone; a date without a time, a time without a zone, an invalid zone or a local
time in a DST spring-forward gap keeps the previous day-only eligibility
(today or later on the device's local day). Missing times stay unknown and are
never inferred from arrival times. A DST fall-back overlap is deterministic and
uses the earlier occurrence; this policy choice is flagged in the pull request
for maintainer confirmation. Ordering is deterministic: resolved instants compare
by instant, unresolved candidates keep date then clock order, and an
incomparable pair compares the stated local date then clock before preserving
archive order for ties. The result carries `leg`, `id`, `precision`, `reason`
and `nextReevaluation`.

`focusForSelection` in `src/next/earth.mjs` resolves the camera from the same
selection. If the selected scheduled leg has no airport coordinates, the
camera does not substitute another upcoming leg; the documented most recent
confirmed arrival fallback remains separate and is labelled
`data-focus-source="last-confirmed"`. With no next flight the apron is empty,
no paint is fetched, and the camera publishes no `next-flight` focus. A
missing apron asset keeps the card visible and explains the absence
(`仅日期` precision labels are shown on the card for day-only selection).

The overview reevaluates on the selected departure boundary or local date
rollover, on returning to a visible tab and on archive state refresh. Each
timer delay is capped at `2^31-1` ms by `timerDelayFor`; the callback evaluates
at the real wall clock and reschedules until the boundary, so a leg more than
about 24.85 days away is not dropped by timer overflow or early firing and a
wall-clock rollback cannot advance the selection. The
single timer is cleared on route change, locale change and `pagehide`; stale
apron requests are aborted; only a changed selection or changed rendered facts
writes the card, apron or camera. The research question, input focus, globe
interaction and locale survive an in-place update, and no archive state is
written. Tests: `test/next-flight.test.mjs` covers two same-day timed legs,
cross-zone instant ordering, midnight rollover, missing time/zone, DST fall-back
ambiguity, spring-forward gap, cancelled, confirmed, empty, incomparable order,
rendered facts and camera fallback evidence; `test/i18n.test.mjs` records the
explicit `en-US` numeric parts formatter in the pure module;
`scripts/next-smoke.mjs` extends the disposable-node scheduled-form journey
with deterministic 2030 legs and runs injected-clock journeys in
`Asia/Shanghai` (zh-CN) and `America/Los_Angeles` (en-US): the card advances
after the earlier instant, a hidden-tab resume past the boundary while typing
preserves the question and focus, updates the apron and camera, and sends no
`POST /api/state`; local date rollover empties the apron; date-only data shows
the precision label in both locales; a missing aircraft profile keeps the card
visible; loading and error states are exercised for both locales.

Measured on head `37b7ba9` (code and tests; the following docs commit adds only
this record): focused `node --test test/next-flight.test.mjs
test/i18n.test.mjs test/atelier-locale.test.mjs test/next-controller.test.mjs
test/atelier-airframe.test.mjs` 36/36 pass; `npm test` 649/649 pass (21.864 s);
`npm run test:service` 587 tests OK (165.239 s); `npm run build` 97 files;
`node scripts/next-smoke.mjs` PASS including the extended #192 journey;
`npm run test:workspace` PASS; `npm run test:browser` PASS on the second
attempt (first attempt hit the known timing-sensitive smooth-scroll assertion
at `scripts/smoke.mjs:442`, `607 !== 600`, unrelated to this change and also
seen before #176 merged); `npm run test:a11y` PASS (298 audits: 15 pages × 5
viewports × 2 themes, two edition pages in 3 editions, every Hangar room);
`npm run test:visual` PASS (298 page snapshots on Chromium 145.0.7632.6, 160
tokens × 2 themes, self-test PASS); `npm run test:perf` PASS with first-visit
bundle 101.8 KB gzip under the 200.0 KB budget (38 files, 322.1 KB raw;
on-demand 65 files 885.7 KB raw → 257.0 KB gzip; the new pure module is in the
Atelier first visit); `npm run schema:check` schema v8; `npm run secrets:check`
1,741 tracked files clean; `git diff --check` clean. Real-browser captures
under `.tmp/next-flight-192/` (not committed; 40 PNGs plus
`observations.json`): zh-CN and en-US at 390/768/1024/1440 for normal,
date-only, empty, loading and error states, and zh-CN missing-asset; every
state and width had no horizontal overflow and zero page errors. Readback is
DOM/layout observation, not pixel-by-pixel visual review. Limits: the DST
fall-back occurrence choice is a policy ambiguity flagged in the pull request; confirmed
route arcs are built when the overview mounts, so an in-place archive refresh
updates selection, card, apron and camera focus but route arcs refresh on the
next render; offline-stale is not applicable because Atelier keeps no private
offline archive copy and its `next/` assets are network-only; only Chromium was
measured.

Follow-up F1 fix measured on head `38d6fe1` (timer delay capped and callback
rechecks the real wall clock): `test/next-flight.test.mjs` adds a
long-horizon date-only/timed case checking boundaries above `2^31-1` ms and
the capped delay; `scripts/next-smoke.mjs` adds a long-horizon browser journey
against the disposable node: a 42-day date-only leg and a 30.5-day timed leg
each keep the card, apron and camera focus after 150 ms, every requested
`setTimeout` delay is <= `2147483647` ms and includes the cap. Focused
`node --test test/next-flight.test.mjs` 11/11 pass; `npm test` 650/650 pass
(20.161 s); `npm run test:service` 587 tests OK (162.942 s); `npm run build`
97 files; `node scripts/next-smoke.mjs` PASS (including both long-horizon
legs); `npm run test:workspace` PASS; `npm run test:a11y` PASS 298 audits;
`npm run test:visual` PASS 298 snapshots, self-test PASS; `npm run test:perf`
PASS first visit 38 files 322.4 KB raw -> 101.9 KB gzip under the 200.0 KB
budget; `npm run test:locale` PASS; `npm run parity:check`,
`schema:check`, `secrets:check` and `git diff --check` PASS. `npm run
test:browser` passed on the fourth attempt: earlier attempts hit the known
smooth-scroll timing assertion at `scripts/smoke.mjs:442` (`603 !== 600`,
`621 !== 600`) and one `EADDRINUSE` on port 4197 from another concurrent run;
none touches this change. Screenshots were not recaptured for the F1 fix.

CI follow-up after merging #196 (`4f226e1`): the combined `next-smoke.mjs`
journeys exceeded the product's 240 requests / 60 s API limiter on the shared
disposable node (`429 Too many requests` while waiting for `.lounge`). Only the
test infrastructure changed: `scripts/next-smoke.mjs` now starts a separate
disposable node with `startAtelierNode()` for the #192 clock journeys and their
timed-leg seed, leaving main-node API requests in a measured 60 s window at
159 (limit 240). Three consecutive local `node scripts/next-smoke.mjs` runs
passed with exit 0, including both #192 journeys. The product rate limiter and
`scripts/smoke.mjs` were not changed.


## Verification: home research composer consolidation (2026-12-19)

Issue #184 removes the duplicate connected-home `.ask` bar and its dedicated
grid track at every `lounge.css` breakpoint, including short screens, and
keeps one labelled `<form class="composer">` beneath the collections with one
research input (`maxlength=160`, localized accessible label), one submit
button and two `type=button` attachment controls. The inert microphone button
is gone; the localized shortcut hint lives in the composer on desktop and the
static archive link stays under local tools. Cmd/Ctrl+K is bound once per page
Scope and ignores composition, repeated keys, modifier conflicts, open
dialogs/popovers and unrelated editable elements; it focuses and scrolls the
field into view. The submit handler is shared by Enter, native form submission
and the send button, blocks whitespace navigation and IME composition, keeps
the draft through render/language changes and keeps the explicit research
handoff with zero research creation POSTs before confirmation. Read-only
members see a localized explanation and cannot submit. `test/atelier-composer.test.mjs`
covers the shortcut predicate and the removed Ask/composer contracts;
`scripts/next-smoke.mjs` adds `homeComposerJourney` (form structure, geometry
at 390/768/1024/1440 and 1366x768, blank/IME/shortcut guards, language switch
and exact draft handoff, button submit, three home/Atlas round trips and one
focus call) and a real tenancy viewer journey; `scripts/smoke.mjs` static
journey checks the home has no Ask bar and the local workspace link works.

Measured on final code head `2fe3ab8`: `npm test` 653/653 pass; `npm run
test:a11y` PASS 378 audits; `npm run test:visual` PASS 378 snapshots plus
self-test PASS after removing the stale `.ask` selector, adding `.composer
kbd` and `.composer button[type=submit]`, and regenerating the baseline.
Measured on code head `6c69ddb` (identical product code; `2fe3ab8` changes
only visual selectors/baseline, the static smoke assertion and docs):
focused `node --test test/atelier-composer.test.mjs
test/atelier-locale.test.mjs test/i18n.test.mjs test/next-flight.test.mjs`
24/24 pass; `npm run test:service` 587 tests OK (139.245 s); `npm run
build` 97 files; `node scripts/next-smoke.mjs` PASS including `PASS home
composer` and `PASS: real tenancy viewer sees the read-only explanation...`;
`npm run test:browser` PASS on the final `scripts/smoke.mjs` (after
correcting the new static assertion to check the home before navigating);
`npm run test:workspace` PASS; `npm run test:perf` PASS first visit 38
files 323.9 KB raw -> 102.5 KB gzip, on demand 65 files 885.8 KB -> 257.1
KB gzip; `npm run test:locale` PASS; parity/schema/secrets/diff checks
PASS. Real-browser captures live in `.tmp/composer-184/` (not committed; 34
PNGs plus `observations.json`): zh and en at 390/768/1024/1440 for empty,
normal, loading and error states, plus keyboard focus at 1440; every
capture had no horizontal overflow and no page error. Offline-stale is not
applicable: Atelier keeps no private offline archive copy and its `next/`
assets are network-only; loading/error are the connect panel states. Limits:
only Chromium was measured.
## Verification: route ownership and action-ledger ratchet (#200, 2026-12-19)

The Atelier entry now owns every route and classic-world alias it already
serves from the built root, including `#/ledger`, `#/add`, `#/atlas` and
`#/settings`; classic-only pages, account and join returns, unknown and
malformed fragments keep the temporary classic fallback. `parseAtelierRoute`,
`serializeAtelierRoute` and `parseEntryContext` are pure, decode once, reject
encoded separators, dot segments, malformed percent escapes and unknown detail
kinds, and preserve add intent, detail kind/id, join and OAuth return
contexts. Shared segment and join-token validation lives in the cached
`src/shell/worlds.mjs` so the classic account gate keeps booting offline
without loading network-only `/next/` modules.

The checked-in action ledger is `schema/action-ledger.json` (JSON, version 1)
with separate `shipped` and `planned` arrays keyed by stable capability id.
Every row records kind, source symbol, mode, permission, destination,
maturity, owner issue, regression id and retirement condition; it covers
pages, actions, forms, commands, rooms, shortcuts and account actions. Every
remaining classic exit is declared in `src/next/classic-exits.mjs`, and
`npm run action-ledger:check` validates the ledger, registry and source scan,
failing on an unregistered raw or bare classic URL, an unregistered builder
call, an unused exception or a missing ledger row. Negative tests live in
`test/atelier-routes.test.mjs`. `docs/PRODUCT.md` records the user-visible
routing behaviour; `docs/DEPLOY.md` records the operator contract separately.

Measured on code head `f42961d` (this record adds docs only): focused
`node --test test/atelier-routes.test.mjs test/atelier-entry.test.mjs
test/parity-ledger.test.mjs test/docs.test.mjs` 20/20 pass (1.34 s);
`npm test` 659/659 pass (17.129 s); `npm run test:service` 587 tests OK
(127.005 s); `npm run build` 98 files; `node scripts/next-smoke.mjs` PASS
(including every route and alias from the root, `#/detail/aircraft/B789`
reload and Back/Forward, malformed hashes without off-origin redirect and the
classic fallback, with no classic document request on supported links);
`npm run test:workspace` PASS; `npm run test:pwa` PASS on `PWA_PORT=4370`
(the default port 4321 was held by another concurrent process), covering the
worker shell cache, offline read-only classic mirror, refusal to cache API or
operator console; `npm run action-ledger:check` 14 shipped, 151 planned
capabilities (17 page, 3 action, 15 account, 90 command, 26 form, 7 room, 7
shortcut), 21 ROUTES destinations, 20 classic exits registered;
`npm run parity:check` 45 capabilities on 14 classic pages, 35 retained gaps,
39 classic exits mapped; `npm run schema:check` schema v8; `npm run
secrets:check` 1,747 tracked files clean; `git diff --check` clean.
`npm run test:browser` passed after retries: earlier runs hit the known
smooth-scroll timing assertion at `scripts/smoke.mjs:442`, one port-4197
collision with another concurrent run and one entity-suggestion timeout; the
scroll assertion and entity suggestion code were not changed by this issue.
Limits: `#/journey` and `#/overview` keep the existing strip-to-home choice
instead of staying in the fragment; Atelier's `/next/` assets stay
network-only, so the offline mirror is the classic fallback and Atelier
offline-stale is not applicable; the routing change alters link targets and
bridges without changing visual layout, so no new screenshots were captured
and the browser smoke covers zh-CN at the existing widths; only Chromium was
measured.

CI verification on `dc01d74` hit the product's 240 requests / 60 s API limiter
while the new saved-leg reload journey shared the main smoke node: 429 on
`/api/next/session-check` and `/api/session`, followed by a 10 s timeout
waiting for the apron canvas. `scripts/next-smoke.mjs` now runs the #200
route-ownership journey and the saved scheduled-leg reload plus globe-guidance
journeys on their own disposable nodes via `startAtelierNode()`; the product
limiter, assertions and journey steps are unchanged. `node
scripts/next-smoke.mjs` passed three consecutive times with zero 429 responses
and zero timeouts; an instrumented run counted 157 API requests on the
route-ownership node, 65 on the capture journey phase, and 31 on the saved-leg
node, so no node reaches the 240-request ceiling even if its requests fall in
one 60 s window.

`#/settings` now belongs to Atelier, so `scripts/sync-smoke.mjs` reaches the
classic sync panel through the registered classic exit
`/classic.html#/settings` instead of the root fragment; the gate's assertions
are unchanged and `SYNC_PORT_A=4762 SYNC_PORT_B=4763 SYNC_PORT_C=4764 npm run
test:sync` passes. The sync panel is reachable from the new frontend: Atelier
Settings keeps a visible **账户及同步** link through the registered
`settings.account` exit and Atelier Sync keeps **管理同步包、冲突与设备令牌**
through `settings.device-tokens`; both exits are registered in
`src/next/classic-exits.mjs` and `schema/action-ledger.json`, the parity
ledger keeps `settings.sync` mapped to `#/sync` with the retained settings
rows (#136), and `test/atelier-routes.test.mjs` guards the visible entries and
the sync-smoke target.

Archive posture, write boundary and recovery (#204 `feat/204-archive-recovery`): one side-effect-free resolver (`src/archive-mode.mjs`) decides the archive mode from health, prior server flag, session status, connectivity, mirror availability, storage failure and previous-copy availability, and exposes independent capabilities for edits, research, attachments and sync. One write boundary (`src/archive-write.mjs`) wraps the existing `StateStore` and `ServerStore`, keeping validation, `navigator.locks`, revision checks, prior backup, session binding, audit and multi-tab conflicts, and checking tenant binding before and after async results. Fresh static hosts stay editable in the browser archive (including offline); a single-user node mirrors read-only and is marked stale; a prior workspace or unknown node flag never authorizes the writable browser archive, and a shared workspace is never mirrored. A 401/403/5xx, malformed health response, revoked/suspended session, or damaged browser archive never falls back to blank data. Atelier now mounts an archive recovery panel with a safe retry, protected download of the damaged original and previous-copy restore with confirmation (the damaged original is preserved in `aerion.v1.recovery-original` before replacement); the classic boot uses the same resolver and boundary, gates attachments by capability and hides the sync panel when sync is not allowed. The service worker cache moved to `aerion-shell-v32` and precaches the Atelier HTML/CSS/modules/scenes so an offline reload reaches the same recovery and read-only mirror modes; it still never caches API responses, private uploads, published profiles/passports, the operator console, workspace archives or tokens. This supersedes the earlier #136 note that Atelier's `/next/` assets stay network-only and offline-stale is not applicable: offline navigation now serves the cached Atelier shell first and falls back to the classic shell only when Atelier is unavailable. No schema change, new storage key holding private content, new runtime dependency, paid API or egress host was added; background sync and queued offline writes remain out of scope and reconnect never replays an offline change.

Measured on code head `723b3ac` after `npm run build` (100 files): `node --test test/atelier-storage.test.mjs` 10/10 pass; `npm test` 672/672 pass (17.361 s); `npm run test:service` 587 tests OK (134.785 s); `node scripts/next-smoke.mjs` PASS; `PWA_PORT=4331 node scripts/pwa-smoke.mjs` PASS (manifest/icons, v32 classic+Atelier shell cache, offline read-only mirror marked stale with no capture form, static offline edits persisting across reload, corrupt-original export without replacing the damaged bytes, previous-copy restore with confirmation, workspace-offline recovery with no mirror, admin/API/private responses uncached, reconnect without replay); `node scripts/tenancy-smoke.mjs` PASS (workspace-offline Atelier recovery with no classic document request and no mirror, revoked viewer session landing on the gate with no archive, admin suspend/resume and `workspace_suspended` re-entry refusal); `npm run test:workspace` PASS; `npm run test:browser` PASS on attempt 2 (attempt 1 hit the known smooth-scroll timing assertion at `scripts/smoke.mjs:451`, 619 !== 600; assertion unchanged); `npm run test:a11y` PASS 378 audits (including 10 Atelier routes × 4 viewports × 2 locales); `npm run test:visual` PASS 378 page snapshots + self-test; `npm run test:perf` PASS (first visit 41 files, 355.2 KB raw → 110.8 KB gzip under the 200.0 KB budget; on demand 65 files, 889.9 KB raw → 258.2 KB gzip); `npm run test:locale` PASS; `SYNC_PORT_A=4762 SYNC_PORT_B=4763 SYNC_PORT_C=4764 npm run test:sync` PASS; `npm run action-ledger:check` 14 shipped, 151 planned, 21 ROUTES, 20 classic exits; `npm run parity:check` 45 capabilities, 35 retained gaps, 36 classic exits; `npm run schema:check` and `npm run secrets:check` PASS; `git diff --check` clean. Real-browser Atelier UI matrix in `.tmp/recovery-204/` (not committed): 48 screenshots, zh-CN and en-US × 390/768/1024/1440 × empty, normal, loading, corrupt-recovery, node-error and offline-stale states; observations show 0 page errors, 0 horizontal overflow at all widths, 0 unexpected classic document requests, keyboard Tab/Enter download and restore with the damaged original preserved, Back and reload restoring the route and data, and the classic recovery stays separate. Limits: Chromium only; the classic interface remains zh-CN only; the static offline archive is the existing browser archive; a shared workspace has no offline archive; queued offline writes and background sync are not implemented; the operator-console check covers the existing admin routes only.

## Verification: scroll-safe Atelier globe (#193)

On 2026-12-20, branch `feat/193-globe-scroll-safe` from main `0c1204e` (code
heads `56cae95` for the shell-cache/pointer fixes and `f50597b` for the
touch-swipe baseline settle below; this record adds docs only). `mountGlobe`
now owns one active pointer through a pure gesture state machine: mouse and pen drag rotate
immediately; touch waits for a 10 px horizontal threshold and then rotates
longitude only, so taps and vertical swipes never move the camera. A repeated
`pointerdown` with the active pointer id (for example a right button pressed
mid-drag) is ignored without swallowing that pointer's `pointerup`. Touch keeps
`pan-y pinch-zoom` and no global scroll lock; a single vertical swipe from the
globe reaches the collections. Zoom remains clamped through `moveCamera` at
0.7–1.6. Wheel zooms only while the canvas is focused without Ctrl/Meta;
unfocused wheel and Ctrl/Meta+wheel stay with the browser. Keyboard Home,
arrows, `+`/`-` and Tab exit remain available, and reduced motion keeps
working. All listeners are registered through `Scope`; pointer cancel, lost
pointer capture, canvas/window blur, hidden tab and route change cancel an
active drag. At most one animation frame is pending and dispose cancels it.
The no-selection initial-focus path now resolves `journeyCamera` directly
instead of double-wrapping it, so Atlas also focuses the selected airport.
The touch tip now explains horizontal drag and `+ / -` zoom in both locales.
Because four precached Atelier shell files changed (`next/globe.mjs`,
`next/lounge.css`, `next/lounge.mjs`, `next/messages.mjs`), the service-worker
shell cache moved from `aerion-shell-v32` to `aerion-shell-v33`.

The touch journey now waits for the saved-leg apron, fonts, images and the
entrance animation to finish, holds each synthetic swipe at its end point so
no inertial scroll animation starts, asserts the page is at scrollY 0 and
stable over four frames before the horizontal swipe, and reads scrollY after
the globe draw frame.

Measured on code head `56cae95` after `npm run build` (100 files):
`node --test test/globe-gesture.test.mjs test/next-controller.test.mjs
test/next-flight.test.mjs test/atelier-locale.test.mjs
test/hosted-ops.test.mjs` 42/42 pass;
`npm test` 678/678 pass (20.112 s); `npm run test:service` Ran 587 tests in
132.701 s — OK (earlier head `be3bcf5`; code path unchanged since);
`npm run test:browser` PASS; `npm run test:workspace` PASS;
`node scripts/next-smoke.mjs` PASS including the new real Chromium
CDP-touch journeys on the saved-leg node:
`PASS globe scroll-safe desktop: wheel, keyboard, zoom clamp, lifecycle, rAF
dispose, remount listeners and selection`,
`PASS globe scroll-safe touch: scroll, rotate, tap, two pointers/cancel,
rotation, Atlas and pinch`, and `PASS globe scroll-safe English touch tip`.
That journey checks `scrollY`, dataset longitude, zoom boundaries 0.7/1.6,
non-prevented Ctrl/Meta+wheel, keyboard Tab exit, pointer capture loss,
canvas/window blur, hidden tab, route navigation during a pending frame in
both directions (home and Atlas), remount selection and listener counts,
390×844 ↔ 844×390 rotation and real pinch zoom (`visualViewport.scale`);
`A11Y_PORT=4299 npm run test:a11y` PASS 378 audits (including 10 Atelier
routes × 4 viewports × 1 theme × 2 locales); `VISUAL_PORT=4300 npm run
test:visual` PASS 378 page snapshots on Chromium 145.0.7632.6 and 160 tokens ×
2 themes, self-test PASS (token mutation fails, text edit does not);
`PWA_PORT=4391 npm run test:pwa` PASS (manifest/icons, v33 classic and Atelier
shell cache, offline read-only mirror marked stale, static offline edits,
corrupt-original recovery, workspace-node requirement without a mirror,
API/private/admin pages uncached, reconnect without replay);
`npm run action-ledger:check` 14 shipped, 151 planned, 21 ROUTES, 20 classic
exits; `npm run parity:check` 45 capabilities, 35 retained gaps, 36 classic
exits; `git diff --check` clean. On final code head `f50597b` (smoke script and docs
only after `56cae95`) `node scripts/next-smoke.mjs` PASS again with 17 PASS
lines including the three new journeys. Real-browser captures in `.tmp/193/` (not
committed): 13 screenshots covering home normal zh-CN and en-US at
390/768/1024/1440, Atlas at 390 and 1440 in both locales, and the zh-CN
390 px touch-scroll state; observations show 0 page errors, 0 horizontal
overflow, `data-focus=PVG` with zoom `1` on home and Atlas, and the touch
scroll measured `scrollY=531` with `.museum` top `637.75`. Existing smoke
journeys cover zh/en × 390/768/1024/1440 and normal/loading/empty/error
states; `test:pwa` covers offline-stale; `test:a11y` and `test:visual` cover
Atelier routes across locales and viewports. Limits: Chromium only; physical
Safari/WebKit and physical touch devices were not verified; screen-reader
behaviour was not tested; pinch zoom was verified with Chromium touch
emulation, not a physical device; no exclusive-touch toggle was added because
default `pan-y pinch-zoom` with the horizontal threshold keeps page scrolling
and browser pinch zoom available. No schema, runtime dependency, paid API,
telemetry or egress host changed.

## Verification: actionable next-flight card and details (#195)

On 2026-12-20, branch `feat/195-next-flight-card` from main `0299d44`
(code head `ec3677f`; this record and the intentional visual baseline update
follow as docs/fixture-only commits). `src/next/next-flight.mjs` now exposes a
pure `nextFlightCard(selection)` formatter that keeps departure/arrival clocks
as stated local readings, prints a `(+N)` arrival rollover only from two stated
dates, shows the operating carrier only when it differs from the marketing
carrier, and leaves missing or invalid fields unknown or omitted. The home
board card has separate empty and scheduled layouts: with no leg it offers only
**Record or import** and **Explore** with an empty apron; with a leg it shows
the saved itinerary and **View details**, **Add trip** and **Explore**. The new
native details dialog resolves the leg by stable id again, shows scheduled
status, clocks, cabin, planned type, operating carrier, side-view provenance
(factory profile, operator colour study with the fleet/paint notice, or missing
art), the recorded source (only `http(s)` references become external links)
and a link to the existing full ledger editor. The private flight id never
appears in the URL. Closing restores focus; a live selection or record change
closes the dialog safely and reports it in the status region; an unchanged
id re-renders the dialog from the latest record. The card no longer repeats the
terminal photograph, its grid row grows with the card, and long text wraps so
the last action stays reachable on low heights. Three precached Atelier shell
files changed (`next/lounge.css`, `next/lounge.mjs`, `next/messages.mjs`), so
the service-worker shell cache moved from `aerion-shell-v33` to
`aerion-shell-v34` before the merge below; after merging main `752b351`
(which had moved to `aerion-shell-v35`) the merged shell moves to
`aerion-shell-v36`, and `test/hosted-ops.test.mjs` asserts the new version.
No schema, runtime dependency, paid API, telemetry, egress host or archive
mutation was added; no check-in or seat action is shown because no trusted
capability exists.

The real scheduled-ledger smoke flow adds three legs through the classic ledger
form (two same-route `PVG → HKG` legs with distinct ids and an unknown-equipment
date-only leg), then verifies rollover/zone/codeshare rendering, operator
colour study versus factory-profile provenance, source and full-editor links,
focus restoration with Escape and the Close button, a live change from the first
same-route leg to the second while details are open (safe close plus status
notice and no stale details), the date-only unknown-equipment state, both
languages, empty-state actions, absence of check-in/seat controls, no
third-party requests, no horizontal overflow at 390/768/1024/1440 and last
action reachability plus no section overlap at 1366×600.

Measured after `npm run build` (100 files): focused `node --test
test/next-flight.test.mjs test/atelier-locale.test.mjs
test/hosted-ops.test.mjs test/next-controller.test.mjs` 38/38 pass;
`npm test` 680/680 pass (19.152 s); `npm run test:service` Ran 587 tests in
144.649 s — OK; `npm run test:browser` PASS; `npm run test:workspace` PASS;
`node scripts/next-smoke.mjs` PASS including `PASS: next-flight details,
provenance, focus, live selection and bilingual card`; `PWA_PORT=4391 npm run
test:pwa` PASS with shell cache v34; `A11Y_PORT=4299 npm run test:a11y` PASS 378
audits; `VISUAL_PORT=4300 npm run test:visual` PASS 378 page snapshots on
Chromium 145.0.7632.6 plus self-test after an intentional baseline update for
8 `.panorama minHeight` entries (`0px`/`auto` → `468px`) from making the
Atelier grid row flexible; `npm run test:perf` PASS (first visit 41 files,
370.6 KB raw → 114.9 KB gzip under the 200.0 KB budget; on demand 65 files,
889.9 KB raw → 258.2 KB gzip); `npm run test:locale` PASS; `SYNC_PORT_A=4762
SYNC_PORT_B=4763 SYNC_PORT_C=4764 npm run test:sync` PASS;
`npm run action-ledger:check` 14 shipped, 151 planned capabilities, 21 ROUTES
destinations, 20 classic exits registered; `npm run parity:check` 45
capabilities, 35 retained gaps, 37 classic exits mapped; `npm run schema:check`
generated files match schema v8; `npm run secrets:check` 1752 tracked files with
no credential patterns; `git diff --check` clean. Real-browser captures in
`.tmp/next-flight-195/` (not committed): 16 screenshots covering zh-CN and
en-US × 390/768/1024/1440 × empty and scheduled states, with 0 page errors,
0 third-party requests, no horizontal overflow and fitting card text; the
existing #192 smoke captures cover loading, error, missing-asset and date-only
states, and `test:pwa` covers offline-stale. Limits: Chromium only; physical
touch devices and screen readers were not verified; external evidence links
were only verified for safe href construction, not by opening a live external
URL; no vendor integration, ticket purchase, itinerary mutation, guessed livery
or automatic dispatch was added.


### Merge verification after external #239/#240/#241

Commit `ad7f9aa` merged `origin/main` `752b351` (base `b730b2e`, Atelier
stage/inspector/passport) into `feat/195-next-flight-card` without rewriting
history. Only `src/sw.js` and `test/hosted-ops.test.mjs` conflicted; both were
resolved to `aerion-shell-v36` (main had `v35`; the branch needed v34, and the
merged shell carries both sets of shell changes). All other files merged
cleanly, and the combined tree keeps both the external Atelier routes,
exhibit sheet, passport, globe and design-matrix changes and #195's card,
details dialog, provenance and scheduled-ledger smoke journey. Fresh
verification on `ad7f9aa` after `npm run build` (102 files): focused
`node --test test/next-flight.test.mjs test/atelier-locale.test.mjs
test/hosted-ops.test.mjs test/next-controller.test.mjs
test/atelier-exhibit.test.mjs test/atelier-routes.test.mjs` 49/49 pass;
`npm test` 682/682 pass (16.294 s); `node scripts/next-smoke.mjs` PASS with 20
PASS lines including the external passport/exhibit/globe journeys and
`PASS: next-flight details, provenance, focus, live selection and bilingual
card`; `PWA_PORT=4391 npm run test:pwa` PASS with shell cache v36;
`A11Y_PORT=4299 npm run test:a11y` PASS 378 audits; `VISUAL_PORT=4300 npm run
test:visual` PASS 378 snapshots on Chromium 145.0.7632.6 plus self-test with
the merged baseline; `npm run test:perf` PASS (first visit 41 files, 375.6 KB
raw → 116.4 KB gzip under the 200.0 KB budget; on demand 67 files, 898.8 KB
raw → 262.2 KB gzip); `npm run test:locale` PASS; `SYNC_PORT_A=4762
SYNC_PORT_B=4763 SYNC_PORT_C=4764 npm run test:sync` PASS;
`npm run action-ledger:check` 14 shipped, 151 planned capabilities, 21 ROUTES
destinations, 20 classic exits registered; `npm run parity:check` 45
capabilities, 34 retained gaps, 37 classic exits mapped; `npm run schema:check`
generated files match schema v8; `npm run secrets:check` 1755 tracked files with
no credential patterns; `git diff --check` clean. `npm run test:browser` passed
on attempt 3 after the known smooth-scroll timing assertion at
`scripts/smoke.mjs:451` (`607 !== 600`; assertion unchanged),
`npm run test:workspace` PASS and `npm run test:service` Ran 587 tests in
141.257 s — OK. The branch's 16 `.tmp/next-flight-195/`
screenshots remain valid for the #195 card and details; no new baseline update
was needed for the merge.

## Verification: private home selection pickers (#186)

On 2026-12-20, branch `feat/186-selection-pickers` from main
`1e56e0864ad4e93d856fb24f84a691e8c14cb04f` (code head `b214476`, docs-only
commit follows). `src/next/selection.mjs` owns one ephemeral home-composer
selection with a generation counter and private in-memory state: validation
runs before replacement against the boarding-pass 8 MiB image scan limit, the
existing `src/artefacts.mjs` PDF type and `SCHEMA_BYTE_BOUND` limit, and a
bounded 20,000-character UTF-8 text read; PNG/JPEG/WebP/PDF signatures, MIME
and extension agreement, empty/NUL/binary/non-UTF-8 input and forged or
oversized files are rejected without discarding the prior selection. The home
composer in `src/next/lounge.mjs` has two native `type=button` pickers whose
trusted click handlers call `input.click()` synchronously on real hidden
single-file inputs (no `capture`, no `multiple`; `accept` is a hint), a
separate paste link to Capture, an escaped/truncated chip with local image,
bounded text preview or `PDF (not parsed)` label, remove control, localized
feedback, and disabled submit while unconsumed evidence exists. `src/next/main.mjs`
disposes the selection on leaving home, pagehide, session invalidation/sign-out
and workspace session changes; locale rerenders on home keep the question,
selection and preview URL; object URLs are revoked on replace, remove and
dispose. `src/sw.js` bumps the shell cache to `aerion-shell-v37` and precaches
`next/selection.mjs`, synced with `test/hosted-ops.test.mjs`.

Measured locally on this machine:

- Focused: `node --test test/atelier-selection.test.mjs
  test/atelier-composer.test.mjs test/atelier-locale.test.mjs
  test/hosted-ops.test.mjs` 22/22 pass.
- `npm test` 690/690 pass (17.473 s).
- `npm run test:service` Ran 587 tests in 140.210 s — OK.
- `npm run build` 102 files shipped without comments.
- `node scripts/next-smoke.mjs` PASS, exit 0, 21 PASS lines including
  `PASS selection pickers: filechooser/cancel/replace/same-file/remove,
  keyboard+touch, invalid safe feedback, PDF unparsed,
  locale/leave-home/pagehide/sign-out cleanup, zero writes`; the journey uses
  `Promise.all([waitForEvent('filechooser'), click])` for trusted click,
  keyboard and touch picks, real temporary PNG/JPEG/WebP/TXT/PDF fixtures,
  cancel/replace/same-file/remove, forged MIME/empty/oversize/hostile filename
  preservation, 390/768/1024/1440 widths, zh/en switches, leaving home,
  pagehide, sign-out and a disabled read-only viewer that starts no
  filechooser, with zero write requests and zero third-party requests.
- `npm run test:browser` PASS on attempt 3 after the known smooth-scroll timing
  assertion `607 !== 600` at `scripts/smoke.mjs:451` (assertion unchanged):
  `PASS: empty start, CRUD, persistence, discovery, missions, public export,
  widget, mobile layout, first run, zero page errors.`
- `npm run test:workspace` PASS (onboarding, catalogue detail, queued research,
  report, candidate selection, evidence persistence, coverage matrix, BTS
  observations, scheduled runtime history and pause, authentication, sync
  panel collections/export, mobile).
- `PWA_PORT=4391 npm run test:pwa` PASS (manifest, icons, classic and Atelier
  shell cache with `aerion-shell-v37`, offline read-only mirror, static offline
  edits, corrupt-original recovery, workspace-node requirement without a mirror,
  API/private pages not cached, reconnect without replay).
- `A11Y_PORT=4299 npm run test:a11y` PASS 378 audits (including 10 Atelier
  routes × 4 viewports × 1 theme × 2 locales, keyboard focus and reflow).
- `VISUAL_PORT=4300 npm run test:visual` PASS 378 page snapshots on Chromium
  145.0.7632.6 and 160 tokens × 2 themes, self-test PASS; no baseline update
  was needed.
- `npm run test:perf` PASS (first visit 44 files, 414.1 KB raw → 127.5 KB gzip
  under the 200.0 KB budget; on demand 65 files, 882.7 KB raw → 257.3 KB gzip).
- `npm run test:locale` PASS; `SYNC_PORT_A=4762 SYNC_PORT_B=4763
  SYNC_PORT_C=4764 npm run test:sync` PASS;
  `npm run tokens:check` matches 3.0.0; `npm run action-ledger:check` 14
  shipped, 151 planned capabilities, 21 ROUTES destinations, 20 classic exits;
  `npm run parity:check` 45 capabilities, 34 retained gaps, 37 classic exits;
  `npm run schema:check` generated files match schema v8; `npm run
  secrets:check` 1757 tracked files with no credential patterns;
  `git diff --check` clean.

Real-browser captures in `.tmp/186-captures/` (not committed): 48 screenshots
covering zh-CN and en-US × 390/768/1024/1440 × empty, selected image, selected
UTF-8 text, selected PDF, validation loading and localized invalid-file error
states with zero page errors, no horizontal overflow, fitting chip and 44 px
remove targets; the loading capture slowed `Blob.prototype.arrayBuffer` by
700 ms in the capture page only to observe the existing checking feedback.
Existing smoke journeys cover loading/empty/error states and `test:pwa` covers
offline-stale; `test:a11y`/`test:visual` cover Atelier routes across locales and
viewports. Limits: Chromium only; physical touch devices and screen readers
were not verified; the OS file dialog itself was not visually inspected
(Playwright filechooser events and real fixture files were used); no backend
upload, OCR/ASR, PDF parsing, persistence or new runtime dependency was added.

## Verification: compact mobile composer dock (#185, 2026-12-20)

Baseline on `main` at `1e56e0864ad4e93d856fb24f84a691e8c14cb04f`
(Chromium, zh-CN, fresh empty archive) before the branch:

| Viewport | Composer box | Notable content | Document height | Horizontal overflow |
|---|---|---|---|---|
| 390×844 | top 1333, height 105, bottom 1438 | input top 1344, attachment top 1382 | 1486 | false |
| 390×900 | top 1362 | input top 1373, attachment top 1411 | 1515 | false |
| 768×900 | top 1055 | input top 1073, attachment top 1069, full width 547 at x 208 | 1143 | false |
| 768×1024 | top 1113 | | | |
| 320×640 | top 1295 | | | false |
| 844×390 | top 963 | | | |

Note: the old issue baseline on `5fd3d46` reported composer top 1350 at
390×900 and 1063 at 768×900; it was not reused. The numbers above were
re-measured on `1e56e086`, and the after numbers were re-measured on the
branch merged with current `main` `59f100064be5681099919a7d3acfc9766b62f64d`
(including #186 selection pickers/chips, head `5676a4a6`):

| Viewport | Dock (`.copilot`) | Form / input / actions | Reserve | Document height | Horizontal overflow |
|---|---|---|---|---|---|
| 390×844 | x 14, y 778, w 362, h 66, bottom 844 | form x 27 y 789 w 336 h 44; input x 131 y 789 w 180 h 44; attachment x 27 44×44; send x 319 44×44 | lounge padding-bottom 82px (16 + 66) | 1330 | false |
| 390×900 | x 14, y 834, w 362, h 66, bottom 900 | form y 845 h 44; input x 131 y 845 w 180 h 44 | | 1355 | false |
| 768×900 | x 208, y 834, w 547, h 66, bottom 900 | form x 221 y 845 w 521 h 44; input x 325 y 845 w 365 h 44; send x 698 y 845 44×44 | | 1048 | false |
| 768×1024 | x 208, y 958, w 547, h 66, bottom 1024 | input x 325 y 969 w 365 h 44 | | 1098 | false |
| 320×640 | x 14, y 574, w 292, h 66, bottom 640 | input x 131 y 585 w 110 h 44 | | 1295 | false |
| 844×390 | x 210, y 324, w 619, h 66, bottom 390 | input x 327 y 335 w 437 h 44 | | 962 | false |

Combined #186 chip + #185 dock at 390×844 with the seeded selection:
dock x 14 y 605 w 362 h 239 bottom 844; chip x 27 y 668 w 336 h 70;
remove control 58×44; `--dock-height` 239px; lounge padding-bottom 255px;
document height 1503; no horizontal overflow. At 768×900 the selection chip,
44px remove target and dock reserve are asserted inside the
`next-smoke` dock journey. Focus expansion at 390×844 without a selection
gives dock height 143px in zh-CN (141px with the Paste link hidden in the
collapsed state), the input moves to a full-width row (w 336), and the same
form, input and `activeElement` identity are kept with caret `[2,4]`
preserved. Mocked `visualViewport.height = 500` produced
`--dock-keyboard: 344px` and dock bottom 500; restoring removed the property.

Commands and measured results:

- `npm test` PASS, 692/692 tests (23.536 s).
- `npm run test:service` PASS, 587 tests in 180.732 s.
- `npm run build` PASS, 102 files shipped without comments.
- `node scripts/next-smoke.mjs` PASS, exit 0, including:
  `PASS home dock: one form, 390/768 first paint, collapsed one-row, focus expand without reparenting, rotate/keyboard mock/blur reopen caret, 320 no overflow, scroll above dock, globe touch, modal suspend, selection chip combined 390/768, route cleanup, tablet Ctrl/Cmd+K`.
  The existing #184 assertions in `scripts/next-smoke.mjs:133-332` and the
  globe margin/scroll journeys were not modified or weakened.
- `npm run test:browser` PASS on attempt 2 (`PASS: empty start, CRUD,
  persistence, discovery, missions, public export, widget, mobile layout,
  first run, zero page errors.`). Attempt 1 hit the known smooth-scroll timing
  assertion `619 !== 600` at `scripts/smoke.mjs:451` while `test:sync` ran
  concurrently; the rerun alone passed and the assertion was unchanged.
- `npm run test:workspace` PASS.
- `PWA_PORT=4394 npm run test:pwa` PASS (manifest, icons, classic and Atelier
  shell cache with `aerion-shell-v38`, offline read-only mirror, static offline
  edits, corrupt-original recovery, workspace-node requirement, no API/private
  cache). `src/sw.js` was bumped `aerion-shell-v37` → `aerion-shell-v38` and
  `test/hosted-ops.test.mjs:260` and `docs/PRODUCT.md` were synced.
- `A11Y_PORT=4299 npm run test:a11y` PASS, 378 audits (15 pages × 5 viewports
  × 2 themes, edition pages, Hangar rooms, 10 Atelier routes × 4 viewports,
  keyboard focus and reflow).
- `VISUAL_PORT=4301 npm run test:visual -- --update` wrote 378 snapshots and
  passed the self-test on Chromium 145.0.7632.6. The baseline diff is
  108 insertions / 108 deletions in `test/fixtures/design/visual-baseline.json`,
  solely the compact home composer layout (fixed dock, collapsed row, computed
  styles); no assertion or threshold was relaxed or deleted. The updated
  baseline is committed because the page layout intentionally changed.
- `npm run test:perf` PASS: first visit 44 files, 419.1 KB raw → 128.7 KB gzip
  under the 200.0 KB budget; FCP 220 ms / 1500; atlas build 385 ms / 1500;
  camera 0.01 ms; DOM 263 / 1500; heap 42.6 MB / 150; workbench DOM 698;
  on demand 65 files 882.7 KB raw → 257.3 KB gzip; everything 386.0 KB gzip.
  No regression in the measured built assets or mount cost.
- `npm run test:locale` PASS (zh-CN/Asia/Shanghai and
  de-DE/America/Los_Angeles, 9,877 checks).
- `SYNC_PORT_A=4402 SYNC_PORT_B=4403 SYNC_PORT_C=4404 npm run test:sync` PASS.
- `npm run schema:check` generated files match schema v8;
  `npm run secrets:check` 1757 tracked files, no credential patterns;
  `git diff --check` clean.

Implementation notes verified by source/CSS contracts and the browser journey:
one `form.composer` stays mounted across 390/768/1024 widths, locale switches
and route exits; on compact home the enclosing `.copilot` is fixed and the
form stays static in its flow, while above 940px the composer remains in flow
and untouched. Focus expansion changes styles and `data-expanded` only — it
does not reparent, clone or rebuild the form/input, and only input focus
expands (button focus keeps the current state so pointer clicks complete).
`ResizeObserver` observes only the mounted dock and disconnects on scope
close/route exit; `--dock-height`, `--dock-keyboard` and listeners are
removed on exit. The dock is hidden/non-interactive behind an open modal
dialog, preserves the globe centre hit area and `touch-action`, leaves
scrollable gutters, keeps 44 CSS px controls, and has no launch auto-focus.
Local and read-only composer semantics in `src/next/lounge.mjs:542-549` and
`:587-592` are unchanged.

Limits: all measurements and journeys ran in Chromium (Playwright); real iOS
Safari and Android Chrome software keyboards, native viewport resizing and
physical rotation were not verified on devices. The keyboard adjustment was
exercised with a mocked `visualViewport.height`; the native search-input
cancel control and the OS file chooser were not visually inspected (Playwright
filechooser events were used). No new runtime dependency, paid API or telemetry
was added.

### Follow-up fix and re-verification (head `031a9c5f`, 2026-12-20)

Review found that on compact home the expanded dock collapsed on the
`focusout` that precedes a Paste click, tap or Tab/Enter, hiding the link
before activation. The fix keeps the dock expanded while focus or pointer
interaction remains within the dock (`.copilot`): `focusout` ignores focus
moves whose `relatedTarget` is still inside the dock, and pointer activation
is held until the click default action completes. The selection chip remove
control now also remains usable while the dock is expanded, and the chip stays
inside the dock bounds.

`scripts/next-smoke.mjs` (`homeDockJourney`) now asserts mouse click, touch
tap and keyboard Tab/Enter on Paste all reach `#/capture` from the expanded
compact dock at 390×844 and 768×900, and that removing the selection chip while
expanded works; existing #184, globe, selection and #195 assertions are
unchanged.

Re-run on head `031a9c5f918d4aebbfe2093ec594d297ff8162a9`:

- `node --test test/atelier-composer.test.mjs` PASS 5/5.
- `npm test` PASS 692/692 (19.534 s).
- `npm run test:service` PASS 587 tests in 142.764 s.
- `npm run build` PASS 102 files shipped without comments.
- `node scripts/next-smoke.mjs` PASS exit 0 including
  `PASS home dock: one form, 390/768 first paint, collapsed one-row, focus expand without reparenting, rotate/keyboard mock/blur reopen caret, 320 no overflow, scroll above dock, globe touch, modal suspend, selection chip combined 390/768 + expanded removal, mouse/touch/keyboard Paste reaches #/capture at 390/768, route cleanup, tablet Ctrl/Cmd+K`.
- `npm run test:workspace` PASS; `PWA_PORT=4394 npm run test:pwa` PASS
  (`aerion-shell-v38`); `A11Y_PORT=4299 npm run test:a11y` PASS 378 audits;
  `VISUAL_PORT=4301 npm run test:visual` PASS 378 snapshots and self-test
  without a baseline update (the earlier 108/108-line dock layout update still
  applies); `npm run test:locale` PASS;
  `SYNC_PORT_A=4402 SYNC_PORT_B=4403 SYNC_PORT_C=4404 npm run test:sync` PASS.
- `npm run test:perf` PASS: first visit 44 files, 420.0 KB raw → 128.9 KB gzip
  under 200.0 KB budget; FCP 184 ms / 1500; atlas build 306 ms / 1500; camera
  0.00 ms; DOM 263 / 1500; JS heap 40.1 MB / 150; workbench DOM 698; on demand
  65 files 882.7 KB raw → 257.3 KB gzip; everything 386.2 KB gzip.
- `npm run schema:check` PASS, `npm run secrets:check` PASS (1757 tracked
  files), `git diff --check` clean.
- `npm run test:browser` did not pass on this head: five attempts hit the
  known smooth-scroll timing assertion at `scripts/smoke.mjs:451`
  (`590 !== 600`, `607 !== 600`, `619 !== 600`). The same assertion failed
  identically (`607 !== 600`) on a built clean worktree of `main` `59f1000`,
  outside this branch, and the assertion was not modified; the previous head
  `8d20252` passed this gate on attempt 2. This is recorded as a pre-existing
  timing flake in `scripts/smoke.mjs:451`, not a regression of the dock.

### Inline research plan review (#191)

Code head `22cbbd21a92e9d14c924c584d7508a0d70d696ca` on
`feat/191-plan-review` (based on `fba2a64997f61de587f60e700e3a1a82c39f9129`,
SW `aerion-shell-v39`), 2026-12-20, Node 22.22.1, Python 3.14, Chromium
145.0.7632.6. The visual baseline and docs updates are in this PR's follow-up
commit.

Home submit now opens the shared inline plan editor on home with the submitted
text intact and no hash change; opening or cancelling review creates no job and
cancelling returns focus to the composer. Explore keeps its editor, deep links
and job/timeline/evidence panel. Preview alone calls `research.preview`, edits
clear stale results, unresolved entities disable confirmation, validation keeps
the 160-character title, up to five known origins, 100–20000 km and a
missing-origin prompt, and human-readable fields/source/constraints/unresolved/
unknowns are primary while escaped structured details stay in a closed
disclosure. Confirm alone calls `submit()`, consumes the draft before the POST,
guards session and operation epochs, and double Enter/clicks create one job. An
uncertain submission keeps the editable brief, points to the real job list and
never replays the POST; cancel/retry remain the only actions. Changing language
keeps the brief; a revoked session clears it.

Two root-cause fixes were made while re-running the gates: Explore's shared
review now selects a newly created job and refreshes the job/timeline panel
(previously the timeline events were never fetched, causing the smoke timeout),
and stale home-route assertions in `scripts/next-smoke.mjs` were updated for
the no-navigation route decision while retaining separate Explore coverage and
the #186/#185 assertions. Validation of missing origin, unresolved drafts,
edits, repeated confirmation, uncertain POST and session reset is covered by
`test/atelier-research-plan.test.mjs` and `test/next-controller.test.mjs`.

Measured results:

- Focused (`node --test test/atelier-research-plan.test.mjs
  test/next-controller.test.mjs test/atelier-locale.test.mjs
  test/hosted-ops.test.mjs test/icons.test.mjs`): PASS 38/38.
- `npm test`: PASS 700/700 (19.269 s).
- `npm run test:service`: PASS 587 tests (144.933 s).
- `npm run build`: PASS, 103 files shipped without comments.
- `node scripts/next-smoke.mjs`: PASS exit 0, including homepage inline
  review preview/confirm/cancel, double Enter single job, real job/event ids
  before/after, Explore timeline/evidence and `PASS: real node
  capture/proposal/approval/reload, 10 routes × 4 widths`.
- `npm run test:workspace`: PASS.
- `PWA_PORT=4394 npm run test:pwa`: PASS (shell `aerion-shell-v39`,
  `research-plan.mjs` precached).
- `A11Y_PORT=4299 npm run test:a11y`: PASS 378 audits across journal, Hangar
  and 10 Atelier routes × 4 viewports × 2 locales.
- `VISUAL_PORT=4301 npm run test:visual`: the first run reported 8 intentional
  Explore input style changes in the new plan fields; the baseline was
  re-recorded on purpose with `node scripts/visual.mjs --update --self-test`,
  and the rerun passed 378 snapshots + self-test (Chromium 145.0.7632.6).
- `npm run test:perf`: PASS — first visit 45 files, 447.0 KB raw → 136.5 KB
  gzip (budget 200.0 KB); FCP 188 ms; atlas build 334 ms; camera 0.00 ms;
  DOM 263; JS heap 40.1 MB; workbench DOM 698; on-demand 65 files 882.7 KB raw
  → 257.3 KB gzip.
- `SYNC_PORT_A=4402 SYNC_PORT_B=4403 SYNC_PORT_C=4404 npm run test:sync`: PASS.
- `npm run test:locale`: PASS.
- `npm run schema:check`: PASS (schema v8). `npm run secrets:check`: PASS
  (1757 tracked files, no credential patterns). `git diff --check`: clean.
- `npm run test:browser`: did not pass on this head. Two attempts hit the
  known pre-existing timing assertion at `scripts/smoke.mjs:451`
  (`619 !== 600` and `607 !== 600`), reproducible on clean main; the assertion
  was not modified.

Real-browser captures (not committed): 32 files under `.tmp/` —
`191-home-{zh,en}-{390,768,1024,1440}-{normal,error,preview}.png` and
`191-explore-{zh,en}-{390,768,1024,1440}-preview.png` from the isolated real
node, covering both locales at all four widths.

Limits: browser journeys and captures ran in Chromium (Playwright) only; real
iOS Safari, Android Chrome and physical devices were not verified. No new
runtime dependency, paid API, telemetry, egress, server API/schema or action
was added; #209/#210 remain out of scope.

### Explore claim inspector and fact-state views (#209)

Code head `6c45e8c6c0845de2cf3ffdba9993cdd14a1c5e4c` on
`feat/209-explore-inspector` (based on main
`f85274ec7806a7fbe518c06e516640cb4fce664b`, SW `aerion-shell-v40`),
2026-12-20, Node 22.22.1, Python 3.14, Chromium 145.0.7632.6. This paragraph
is a docs-only follow-up commit.

Explore facts now open a local claim inspector without a page reload. It shows
the supporting span and quoted text, source identity and dataset version,
observation time, valid period, conflict group and confidence when present,
and keeps observed, scheduled, announced, inferred, historical and unknown
claims distinct. "Source verified" wording requires a `source_verified` verdict,
verified status and complete evidence (dataset id, version and content hash for
open datasets; URL and retrieval time for user-supplied data). Empty reports,
stale claims and conflicting claim groups have independent views. Safe
diagnostics stay behind a closed disclosure, list whitelisted fields only and
never render private payloads. Opening an inspector writes candidate, fact and
brief state to history; Back closes it, restores the candidate and query, and
returns focus to the same fact control; reload restores the inspector and
brief. The research-plan raw JSON view remains a closed disclosure from #191
and was not reopened as primary UI (R2 narrowed to confirmation). The slow old
response guard for a newly selected job now has an explicit browser regression
test. No server, schema, design, data, runtime dependency, paid API, telemetry
or egress change was made.

Measured results:

- Focused (`node --test test/agent-result.test.mjs
  test/atelier-decisions.test.mjs test/atelier-claim-inspector.test.mjs
  test/hosted-ops.test.mjs`): PASS 27/27.
- `npm test`: PASS 708/708 (16.168 s).
- `npm run test:service`: PASS 587 tests (124.576 s).
- `npm run build`: PASS, 103 files shipped without comments.
- `node scripts/next-smoke.mjs`: PASS exit 0, including `PASS: claim
  inspector, Back focus/query and empty/stale/conflict views` (with keyboard
  Enter/Tab/Enter path and candidate/fact history state), `PASS: slow old
  response never overwrites a newly selected job`, and the unchanged
  #186/#185/#191 assertions and 10 routes × 4 widths coverage.
- `npm run test:workspace`: PASS (onboarding, catalogue detail, queued
  research, report, candidate selection, evidence persistence, coverage
  matrix, BTS observations, scheduled runtime history and pause,
  authentication, sync panel collections/export, mobile).
- `PWA_PORT=4394 npm run test:pwa`: PASS (shell `aerion-shell-v40` and the
  offline read-only mirror/static offline/recovery checks).
- `A11Y_PORT=4299 npm run test:a11y`: PASS 378 audits (15 pages × 5 viewports ×
  2 themes in the journal edition, the two edition pages in 3 editions, every
  Hangar room at every viewport in the journal edition and at 390 and 1440 in
  the other two; 10 Atelier routes × 4 viewports × 1 theme × 2 locales).
- `VISUAL_PORT=4301 npm run test:visual`: PASS 378 snapshots + self-test
  (Chromium 145.0.7632.6), baseline unchanged.
- `npm run test:perf`: PASS — first visit 45 files, 453.2 KB raw → 138.0 KB
  gzip (budget 200.0 KB), FCP 136 ms, atlas build 238 ms, camera 0.00 ms, DOM
  263, JS heap 42.6 MB, workbench DOM 698; on demand 65 files, 899.1 KB raw →
  261.2 KB gzip; everything 399.2 KB gzip.
- `SYNC_PORT_A=4402 SYNC_PORT_B=4403 SYNC_PORT_C=4404 npm run test:sync`: PASS.
- `npm run test:locale`: PASS. `npm run schema:check`: PASS (schema v8).
  `npm run secrets:check`: PASS (1762 tracked files, no credential patterns).
  `npm run agent:eval:check`: PASS, no failures. `npm run
  aviation:eval:check`: PASS. `git diff --check`: clean.
- `npm run test:browser`: did not pass on this head. Two attempts hit the
  known pre-existing timing assertion at `scripts/smoke.mjs:451` (`607 !==
  600` and `619 !== 600`), matching the documented main flake on unchanged
  scroll code; the assertion was not modified.

Real-browser captures (not committed): 56 screenshots under
`.tmp/209-evidence/` plus 113 observations in `.tmp/209-evidence.json` from an
isolated real node, covering zh/en × 390/768/1024/1440 for normal evidence,
inspector, loading, error (simulated node 500), empty, stale/conflict and
offline-stale (service-worker cached shell with the read-only mirror banner).
Every state had no horizontal overflow and zero page errors; console errors
from the intentional 500 and offline disconnection were filtered. In every
width and locale, keyboard Enter/Tab/Enter opened and closed the inspector with
focus returned, Back restored focus and the query, and reload restored the
inspector history state and brief.

Limits: browser journeys and captures ran in Chromium (Playwright) only; real
iOS Safari, Android Chrome and physical devices were not verified. Empty,
stale and conflict browser states used fixture reports injected through the
real job route, while deterministic contract and node tests cover the same
rules. In offline-stale the cached Atelier shell and read-only mirror banner
appear, but the research API is unavailable, so Explore shows the node error
message instead of fresh jobs. External #147/#149 work and #191's closed
plan-JSON disclosure were not touched.

## Verification: Atelier detail identifiers, references and native reports (#201 residual)

Code head `5b9480ece67bc11ebd80c89fc8994b0ba53ab2f9` on
`feat/201-detail-residuals` (based on main
`dbda08bea3e6f40c0269e934127c7d206ae9fcd2`, SW `aerion-shell-v41`),
2026-12-20, Node 22.22.1, Python 3.14, Chromium 145.0.7632.6. This paragraph
is a docs-only follow-up commit.

The native detail sheet now renders entity identifiers (Q id, designator or
candidate designators with the shared/unverified reason, makers, aliases,
IATA/ICAO, countries, dissolved date, catalogue/BTS/reporting codes and
airport coordinates), references (library source URL, licence, retrieval date
and rule, Wikidata link, registry cutoff and sources, observation evidence,
OurAirports/BTS notes and artwork credit or missing-art reason) and native
reports built from `src/domain/report.mjs` (problem type, note, live preview,
copy, GitHub prefill link, and an operator submit button only for a workspace
session whose node reports an operator via the existing `reports` node API).
The classic detail route stays reachable only through the clearly labelled
"Advanced report (Classic)" bridge. `detail.identifiers` and
`detail.references` moved to `atelier: ["hangar"]` and are no longer retained
gaps; `detail.reports` moved to `atelier: ["hangar"]` with retained reason
"Advanced report classic bridge" and owner `#136`, so the ledger is 45 rows /
32 retained gaps / 37 exits. No server, schema, design, data, runtime
dependency, paid API, telemetry or egress change was made.

Measured results:

- Focused `node --test test/atelier-exhibit.test.mjs`: PASS 4/4.
- `npm test`: PASS 710/710 (17.148 s).
- `npm run test:service`: PASS 587 tests (128.874 s).
- `npm run build`: PASS, 103 files shipped without comments.
- `npm run parity:check`: PASS, 45 capabilities on 14 classic pages, 32
  retained gaps, 37 classic exits mapped.
- `node scripts/next-smoke.mjs`: PASS exit 0, including `PASS: detail sheet
  identifiers, references, native reports, Q-id entities, widths, colour study
  separation, delayed A→B and missing/unavailable fallbacks` (seeded node,
  Q-id aircraft/airline and shared/ambiguous code cases, Q-id airport
  fallback, PVG, missing art A343, unavailable A359 intelligence, colour study
  separation and unchanged counts, 390/768/1024/1440 sheet bounds, English
  labels, delayed intelligence and library A→B races with no classic document
  requests), plus unchanged #186/#185/#191/#209 assertions and 10 routes × 4
  widths.
- `npm run test:workspace`: PASS.
- `PWA_PORT=4394 npm run test:pwa`: PASS (shell `aerion-shell-v41` and the
  offline read-only mirror/static offline/recovery checks).
- `A11Y_PORT=4299 npm run test:a11y`: PASS 378 audits.
- `VISUAL_PORT=4301 npm run test:visual`: PASS 378 snapshots + self-test
  (Chromium 145.0.7632.6), baseline unchanged.
- `npm run test:perf`: PASS — first visit 45 files, 454.1 KB raw → 138.2 KB
  gzip (budget 200.0 KB), FCP 132 ms, atlas build 230 ms, camera 0.00 ms, DOM
  263, JS heap 42.6 MB, workbench DOM 698; on demand 65 files, 913.3 KB raw →
  266.0 KB gzip; everything 404.2 KB gzip.
- `SYNC_PORT_A=4402 SYNC_PORT_B=4403 SYNC_PORT_C=4404 npm run test:sync`: PASS.
- `npm run test:admin`: PASS, including the new Atelier workspace-operator
  report submission (`POST /api/reports` 201, receipt status, and admin queue
  readback of the stored report words) alongside the classic report check.
- `npm run test:browser`: PASS (`PASS: empty start, CRUD, persistence,
  discovery, missions, public export, widget, mobile layout, first run, zero
  page errors.`); the known pre-existing `scripts/smoke.mjs:451` timing flake
  did not reproduce on this head.
- `npm run test:locale`: PASS. `npm run schema:check`: PASS (schema v8).
  `npm run secrets:check`: PASS (1762 tracked files, no credential patterns).
  `npm run agent:eval:check`: PASS, no failures. `npm run
  aviation:eval:check`: PASS. `git diff --check`: clean.

CI follow-up: the three route-mocked detail contexts in `scripts/next-smoke.mjs`
(delayed-intelligence A→B race, delayed-library A→B race, and the unavailable
A359 intelligence fallback) now create their browser context with
`serviceWorkers: 'block'`, and each delayed-request `seen` wait rejects with an
explicit error after 15 s instead of waiting forever. With the service worker
active and claiming early, `page.route` does not see requests issued by the
worker, so the bare `await seen` could hang CI indefinitely; blocking the
service worker in these route-mocked contexts keeps the same A→B and fallback
assertions deterministic without changing any product code or assertion.
Verified with `CI=true node scripts/next-smoke.mjs`: PASS exit 0 twice on
2026-12-20, including the unchanged
`PASS: detail sheet identifiers, references, native reports, Q-id entities,
widths, colour study separation, delayed A→B and missing/unavailable fallbacks`
line and the 10 routes × 4 widths journey.

Limits: airports are addressed by OurAirports IATA code; the shipped data has
no airport Q-id index (classic also does not resolve airport Q-ids), so an
airport Q-id route renders the requested id with "name unavailable" and the
identifier/reference/report structure instead of guessing an airport. The
report preview/copy text remains Chinese in the English UI, matching the
existing classic report builder. Browser journeys ran in Chromium (Playwright)
only; real iOS Safari, Android Chrome and physical devices were not verified.

Control-database leak check (2026-12-21). `server/test_reports.py` searched the
control database's own bytes for every private value, and a three-byte value
turns up there by chance. Measured on this suite: an index entry
(`invites_workspace`) whose workspace id ended in "12" and whose next column was
a timestamp float — whose first byte is 0x41 — read "12A" together, while no row
of any control table held a seat; that failed
`test_a_stored_report_holds_no_flight_field_no_identifier_and_no_session_token`
once in the suite run of 2026-12-18, once in 300 runs and once in 98 runs of
the test alone. The check now reads every value of every control table back
(`control_values` in `server/test_github_routes.py`) and searches the stored
text for every private value, keeps the two member addresses to the identity
layer's own columns (`members.email`, `invites.email`, `identities.login`), and
searches the file's bytes only for the values of six bytes or more.
`LeakCheckTests` proves both directions: the same id and timestamp still put
"12A" in the file's bytes and are not a leak, and a text value that holds "12A"
is reported with its table, column and rowid. Gates on `07cfe3b` with this
change: `npm run test:service` 590 tests OK, `npm test` 710/710, `npm run
secrets:check` 1,762 tracked files with no credential patterns, and 200 runs of
the test with no failure. Limits: a short value that a deleted row left in a
page's free space is no longer found by the byte search — the values read back
from the tables are what the gate asserts now; the check runs against a
loopback node, not the deployed host.

## Verification: native annual review (#216 Scope 3)

Code head `4d2bffebf2b54251de2cef22d37e8fd1129a3ca0` on `feat/216-annual`
(normal merge of main `9cb7438b330669ef2c54f28ebbf095a8bfe50fc0`; this
paragraph is a docs-only verification follow-up commit), 2026-12-21, Node
22.22.1, Python 3.14, Chromium 145.0.7632.6. Scope 2 (#250, signed-v4
passport management) merged first; the merge kept all Scope 2 and #203
changes and assertions alongside Scope 3, resolved the five conflicts
semantically, regenerated `docs/DEPLOY.md` with `npm run parity:build`, and
bumped the service-worker version to `aerion-shell-v43` with the pins in
`test/hosted-ops.test.mjs` and `test/atelier-passport.test.mjs` synced.

Atelier now serves `#/annual` natively. `src/next/annual.mjs` is imported on
route entry only and statically imports `src/annual.mjs` and
`src/share-card.mjs`, so a cold unrelated visit fetches none of them and the
first-visit JS graph does not grow. The page renders year selection, an empty
year, confirmed-only metrics, firsts, the 12-month distribution, top
airports/operators/aircraft, notes, the sharing preview and SVG/PNG downloads
in zh/en. Airport codes are off by default and hidden in the preview, SVG and
PNG unless the visitor checks "Include airport codes"; per-leg dates, flight
numbers, seats, registrations and private notes never appear in those outputs,
and exports write no archive or cloud state. Empty years disable both exports
and never fill the card from planned or unconfirmed records. The route
retires the `page.annual` classic exit, moves `page.annual` to the shipped
action-ledger section, and marks `annual.story`/`annual.exports` as
`atelier: ["annual"]` with no retained gap. For #135 the module exports the
pure `annualYears`, `annualStory` and `annualCardSvg` seams plus
`mountAnnual`; no film UI, placeholder, promise or runtime dependency ships.

The first CI run of the annual journey hit a timing race in
`scripts/next-smoke.mjs` (pre-merge line 3865; after merging main the annual
journey sits around line 4366): the outer `.annual-review` container exists
before the lazy `import('./annual.mjs')` resolves and `mountAnnual` renders
its controls, so the module-request assertions could run before the module was
requested. The fix waits for the `#annual-year` control rendered by
`mountAnnual` (`.annual-review #annual-year`) before asserting that
`/next/annual.mjs`, `/annual.mjs` and `/share-card.mjs` were requested; no
assertion was weakened or removed.

Measured results on `4d2bffeb`:

- Focused `node --test test/atelier-annual.test.mjs
  test/atelier-entry.test.mjs test/atelier-passport.test.mjs
  test/hosted-ops.test.mjs`: PASS 26/26.
- `npm test`: PASS 735/735 (18.10 s).
- `npm run test:service`: PASS 590 tests in 137.108 s, OK.
- `npm run build`: PASS, 106 files shipped without comments.
- `npm run parity:check`: PASS, 45 capabilities on 14 classic pages, 30
  retained gaps, 35 classic exits mapped.
- `npm run action-ledger:check`: PASS, 17 shipped, 150 planned capabilities
  (17 page, 3 action, 17 account, 90 command, 26 form, 7 room, 7 shortcut),
  21 ROUTES destinations, 19 classic exits registered.
- `npm run schema:check`: PASS schema v8. `npm run secrets:check`: PASS 1768
  tracked files, no credential patterns.
- `CI=true node scripts/next-smoke.mjs`: PASS exit 0, 31 PASS lines,
  including the native annual journey (lazy module loading, empty year,
  firsts, months, redacted preview, SVG/PNG downloads, keyboard airport-code
  opt-in, 390/768/1024/1440, English, Back/reload, zero classic documents and
  zero archive writes) and the Scope 2 passport journeys.
- `PWA_PORT=4671 npm run test:pwa`: PASS (shell `aerion-shell-v43`, classic
  and Atelier shell cache, offline read-only mirror, static offline edits and
  recovery, no private API/console caching).
- `A11Y_PORT=4674 npm run test:a11y`: PASS 378 audits (15 pages × 5 viewports
  × 2 themes in the journal edition, edition pages, every Hangar room, 10
  Atelier routes × 4 viewports × 2 locales; token/text contrast, keyboard
  focus and reflow).
- `VISUAL_PORT=4672 npm run test:visual`: PASS 378 page snapshots on Chromium
  145.0.7632.6, 160 tokens × 2 themes, self-test PASS (token mutation fails,
  text edit does not); no baseline changed.
- `npm run test:workspace`: PASS.
- `PERF_PORT=4673 npm run test:perf`: PASS — first visit 45 files, 470.5 KB
  raw → 141.8 KB gzip (budget 200.0 KB), on demand 68 files, 973.5 KB raw →
  284.2 KB gzip, everything 426.0 KB gzip, workbench DOM 698 / budget 1500.
  `next/annual.mjs` (4.4 KB gzip), `annual.mjs` (2.0 KB) and
  `share-card.mjs` (3.2 KB) remain on-demand only.
- `npm run test:browser` was not rerun locally for this merge head. CI on
  `4d2bffeb` hit the known pre-existing timing flake at `scripts/smoke.mjs:451`
  (`604 !== 600`); no assertion or threshold was changed for it.
- `git diff --check`: clean.

Limits: browser evidence is Chromium (Playwright) only; real iOS Safari,
Android Chrome and physical devices were not verified. #135 receives only the
documented pure extension seams and route mount — no film UI, placeholder,
promise or new dependency ships. Airport codes remain hidden unless the
visitor explicitly checks the opt-in; downloads and previews never include
per-leg dates, flight numbers, seats, registrations or private notes. Scope 2
signed-v4 passport management is merged from main and its assertions remain
intact. This docs-only follow-up changes no code; rollback of the Scope 3
change remains a normal revert.

## Verification: Atelier account gate (#203 slice 1)

Code head `d7b5bb838e56a574f3c485225f0f88fb0de10bdc` on
`feat/203-atelier-account-gate` (rebased onto main `2e98b40`), 2026-12-21,
Node 22.23.2, Python 3.9.13, Chromium 145.0.7632.6 (Playwright 1.58.2).

What changed: when the node answers `auth_required` or `workspace_suspended`
while the Atelier shell starts, `src/next/main.mjs` no longer leaves for the
classic gate. It drops whatever private state reached memory and mounts a lazy
`src/next/account-gate.mjs` in the same document. The classic gate stays the
fallback when that module cannot load, so the registered `account.auth-gate`
exit is still a real path.

Measured on that head:

- `npm test` PASS 721/721 (9.6 s).
- `npm run test:service` PASS 590 tests in 82.8 s.
- `npm run build` PASS 104 files shipped without comments.
- `npm run test:a11y` PASS 378 audits.
- `npm run test:perf` PASS: first visit 45 files, 458.7 KB raw → 140.7 KB gzip
  under the 200.0 KB budget; on demand 66 files, 930.7 KB raw → 273.7 KB gzip;
  everything 414.4 KB gzip; FCP 40 ms; atlas build 76 ms; DOM 263; JS heap
  54.2 MB; workbench DOM 698. The gate module and its stylesheet are loaded on
  demand, so the first-visit file count is unchanged.
- `npm run test:browser` PASS; `node scripts/next-smoke.mjs` PASS (26 PASS
  lines), including `PASS: auth_required is gated inside Atelier, and falls
  back to the classic gate when the gate module cannot load`, `PASS: a real
  tenancy session boundary is gated inside Atelier with the requested fragment
  preserved` and `PASS: a GitHub sign-in started from the Atelier gate restores
  and clears the validated fragment`.
- `npm run test:locale` PASS; `npm run test:workspace` PASS;
  `npm run test:tenancy` PASS (claim, roles, invite and session revocation,
  owner re-entry, hosted claim with a bootstrap token, and the same gate served
  inside the Atelier document: in place at `/` and `/next.html`, no
  `/classic.html` document request, every capability false, no horizontal
  overflow at 390/768/1024/1440, the English catalogue, a revoked viewer
  session gated in place, and a claim on a third unclaimed node whose wrong
  proof is refused and dropped); `npm run test:admin` PASS (including the
  suspended gate inside the Atelier document); `npm run test:sync`,
  `test:circle`, `test:billing`, `test:pwa` PASS.
- `npm run action-ledger:check` PASS: 15 shipped, 151 planned capabilities
  (17 page, 3 action, 16 account, 90 command, 26 form, 7 room, 7 shortcut),
  21 ROUTES destinations, 20 classic exits registered.
- `npm run parity:check` PASS: 45 capabilities on 14 classic pages, 32 retained
  gaps, 37 classic exits mapped.
- `npm run secrets:check` PASS (1764 tracked files); `npm audit --omit=dev`
  found 0 vulnerabilities; every other `ci.yml` check (`schema`, `taxonomy`,
  `data`, `observations`, `entities`, `registry`, `tokens`, `brand`, `bench`,
  the four eval checks, `test:bench`, `drill:restore` and the three hosted
  self-tests) exited 0.
- `npm run test:visual` FAIL on this head: 8 changed, all
  `atelier:capture@<width>/dark/<lang>/input: undefined -> {…}`. This is the
  open issue #243, not this branch. Control measured the same day: the same
  gate on a clean worktree of main `2e98b40` (built from that commit, same
  pinned Chromium, `VISUAL_PORT=4205`) fails with the same 8 differences and
  the same computed styles. This macOS Chromium exposes `BarcodeDetector`, so
  Capture renders the boarding-pass file input that the committed baseline
  lacks. No gate input was removed and no baseline was rewritten; the
  `verification` check of PR #249 was green on this same main commit, so the
  gate passes on the CI runner.

Limits: OAuth callbacks and join returns still land on the classic shell
(slice 2 of #203). The GitHub hop is stubbed in every smoke, so no real
provider round-trip ran here; the suspended gate is exercised with a stubbed
403 answer because a single-process node revokes the workspace's sessions in
the same transaction and answers 401 first. The gate was measured in Chromium
at 390/768/1024/1440 only; real iOS Safari and Android Chrome were not
verified.

## Verification: join links and OAuth callbacks inside Atelier (#203 slice 2)

Code head `0c80f47` on `feat/203-atelier-return` (rebased onto main `260b4d7`,
the merge of PR #251), 2026-12-21, Node 22.23.2, Python 3.9.13, Chromium
145.0.7632.6 (Playwright 1.58.2). This paragraph is a docs-only follow-up
commit.

What changed: an invitation link (`#/join/<token>`) and a callback the node
sends back to the root (`?github_error=<code>`, `?github=linked`) are answered
in the Atelier document. `entryTarget` keeps them in Atelier when the route is
one Atelier owns, or at `/next.html`; a callback on a route classic owns still
travels to classic with its query. `start()` consumes the query once with
`replaceState`, mounts the gate for an invitation before it requests any
archive, passes the callback sentence to every account gate, and says it once
on the shell's status line when a session opens. The gate names the node's own
callback codes and gives a code it does not know a neutral sentence; a callback
sentence counts as a failure but quotes no request id, because the page never
saw the request that failed. The invitation token is read into the form and
removed from the address bar, and is never remembered for a GitHub return. A
sign-in reloads the shell, which re-bootstraps and re-validates the session
binding before anything is shown, and no pending mutation is replayed. The
ledger drops the shipped `account.join-return` row and adds
`account.atelier-join` and `account.atelier-callback`.

The browser gates ran on the tree before the rebase; its code is identical to
the rebased head (`git diff` between the two reports only this file), and
`npm test`, the contract checks and the build were re-run on the rebased head.

Measured results:

- Focused `node --test test/atelier-entry.test.mjs test/atelier-routes.test.mjs
  test/account-gate.test.mjs`: PASS 27/27.
- `npm test`: PASS 724/724 (9.53 s).
- `npm run test:service`: PASS 590 tests (85.008 s).
- `npm run build`: PASS, 104 files shipped without comments.
- `npm run schema:check`: PASS (schema v8). `npm run parity:check`: PASS, 45
  capabilities on 14 classic pages, 32 retained gaps, 37 classic exits mapped.
  `npm run action-ledger:check`: PASS, 16 shipped, 151 planned capabilities,
  21 ROUTES destinations, 20 classic exits registered.
- `npm run secrets:check`: PASS, 1764 tracked files, no credential patterns.
- `npm run test:a11y`: PASS 378 audits.
- `npm run test:perf`: PASS — first visit 45 files, 460.9 KB raw → 141.3 KB
  gzip (budget 200.0 KB), FCP 52 ms, atlas build 60 ms, DOM 263, JS heap
  42.6 MB, workbench DOM 698; on demand 66 files, 931.9 KB raw → 274.1 KB
  gzip; everything 415.4 KB gzip.
- `npm run test:browser`: PASS (`PASS: empty start, CRUD, persistence,
  discovery, missions, public export, widget, mobile layout, first run, zero
  page errors.`).
- `node scripts/next-smoke.mjs`: PASS exit 0, including `PASS: an invitation
  link and a callback the node sent back are answered inside Atelier`: the
  join from `/` and from `/next.html` with the token in the form and gone from
  the address bar and no classic document requested; the fallback to the
  classic gate with the token intact when the gate module cannot load; the
  callback sentence in zh and en, said once and gone after a reload; the linked
  sentence on the shell's status line.
- `npm run test:tenancy`: PASS — the invitation is accepted in the Atelier
  document, the member lands read-only on the Atelier home with a viewer's
  capabilities, and the classic shell shows the same session.
- `npm run test:admin`: PASS — a suspended callback at the root is answered in
  Atelier with the request id, a denied callback without one, and the classic
  gate still answers the same callback.
- `npm run test:locale`, `npm run test:workspace`, `npm run test:sync`, `npm
  run test:circle`, `npm run test:billing`, `npm run test:pwa`: PASS.
- Data and release checks (`taxonomy:check`, `data:check`,
  `observations:verify`, `observations:check`, `entities:verify`,
  `entities:check`, `registry:check`, `tokens:check`, `brand:check`,
  `bench:check`, `agent:eval:check`, `aviation:eval:check`, `plan:eval:check`,
  `verify:eval:check`, `test:bench`, `drill:restore`,
  `deploy/hosted/backup.sh --self-test`, `scheduled-backup.sh --self-test`,
  `hosted-check.sh --self-test`): PASS. `npm audit --omit=dev`: found 0
  vulnerabilities.
- `npm run test:visual`: FAIL, 8 changed, every one
  `atelier:capture@<width>/dark/<lang>/input: undefined -> {…}`. This is the
  known host difference of issue #243, not a change of this branch: a control
  run on a clean built worktree of main `2e98b40` with the same pinned Chromium
  fails with the same 8 keys and the same computed styles
  (`.tmp/visual-control-main-2e98b40.log`). No baseline was rewritten and no
  gate input was removed; the `verification` check was green on the same
  commit in CI.

First run of the browser gates: `node scripts/next-smoke.mjs` and `npm run
test:tenancy` both failed on the same thing. The gate said it had read the
invitation token, but the token was not in the form's field, because slice 1
never wrote it there (the classic gate does). The gate now writes the token
into the field once, the unit test asserts that the view carries it, and both
smokes pass on a re-run together with `npm run test:admin`.

Limits:

- A join link offers the invitation only, as the classic gate does: no GitHub
  button, no claim form and no owner re-entry.
- A callback on a route classic owns still travels to classic, and a join link
  whose gate module cannot load falls back to the classic gate with the token
  in the classic address bar, as it always was there. Both are registered
  fallbacks.
- The join and callback journeys ran at the default 1280×720 viewport in
  Chromium; the gate's own 390/768/1024/1440 layouts were measured in slice 1.
  Real iOS Safari and Android Chrome were not verified.
- Live OAuth against a real GitHub app was not run on this machine; the
  callback was exercised through the node's own redirect with a stubbed
  session answer, on a loopback node and not on the deployed host.
- Owner re-entry with workspace selection was measured in slice 1 and is not
  re-measured here.

## Verification: native signed-v4 Circle passport management (#216 Scope 2)

Code head `6528ac8b9ea051333ddb76c9bd96b48f887743c3` on
`feat/216-passport-publish-signed-v4`, merged with main
`e5785a8cb352ace653e378c794e1597c1bd4625a` (after `260b4d7`; merge commit
`3c5c16070c0ae07e96bd2658f4895c7bd94fae18`), 2026-12-21, Node 22.22.1,
Python 3.14.4, Chromium 145.0.7632.6. This paragraph is a docs-only follow-up
commit. SW stays `aerion-shell-v42` with `'./next/circle-passport.mjs'`,
`'./passport-crypto.mjs'` and `'./passport-view.mjs'` in the shell and the
`hosted-ops` pin updated.

`#/passport` now has a native signed-v4 Circle passport panel
(`src/next/circle-passport.mjs`) on the existing `/api/circle/status`,
`/api/circle/passport`, `/api/circle/passport/publish` and
`/api/circle/passport/revoke` endpoints. Publish and re-publish require an
inline accessible confirmation listing the real public allow-list fields
(handle, display name, avatar tone, monthly flight counts and estimated km,
totals, coverage and aircraft/operator code lists), the exclusion of individual
dates, seats, registrations and notes, and the device-local Ed25519 key-loss
statement (ADR-0032 §3 lines 51–58, §5 lines 77–83). Revoke keeps the classic
meaning plus the D1 accurate qualification that previously shared files are
rejected only after the other party has seen the revocation, that follows stop
working and that this node's `/passport.json` and embed page show the
revocation immediately (ADR-0032 §6 lines 84–99). Legacy v3 documents are
labelled unsigned with their content-consistency hash and re-publish upgrade
wording (ADR-0032 §8 lines 109–117). Local verification is read-only, never
pins, uses the typed `passport-view.mjs` states and shows the full issuer
fingerprint; without WebCrypto Ed25519, server-signed publish/revoke remain
available while verification is shown as unavailable with no verified badge.
State (unpublished, signed v4, legacy v3, revoked, stale) comes from node GET
responses after reload.

Identity and handle setup stays classic-only with a read-only notice and a
clearly labelled "(Classic)" link to `page.circle` (D2). Legacy v3 public
profile management (`/api/profile/*`) stays classic-only with a clearly
labelled "(Classic)" bridge to `profile.publication` (D3); the parity ledger
keeps `profile.publication` and `profile.revocation` as retained gaps owned by
`#136`, with `retainedReason` updated to name legacy v3 classic-only plus
signed-v4 native on `#/passport`; counts stay 45 capabilities / 32 retained
gaps / 37 classic exits. No native rotate or peer pin-import UI is added (D4),
no `/api/circle/passports/*` or `/api/profile/*` calls are made from Atelier,
and no server, session-check contract, schema, runtime dependency, paid API,
telemetry or egress host changed. Viewer/read-only members can preview,
download and verify but cannot publish or revoke (the server still answers 403).
Failures keep the prior node state, announce the message in a `role="status"`
live region and offer Retry. Security review fixes are included: the
unsupported-node local preview opens its `summary` before downloading, and only
`auth_required`/`workspace_suspended`/`session_binding_changed` (and normalized
401/403) follow the auth path while `409 unknown_issuer` stays a retryable
error with Retry.

Measured results:

- Focused `node --test test/atelier-passport.test.mjs`: PASS 8/8.
- `npm test`: PASS 732/732 (17.861 s).
- `npm run test:service`: PASS 590 tests in 146.979 s, OK (on the merged tree;
  `e5785a8` contains no `server/` changes).
- `npm run build`: PASS, 105 files shipped without comments.
- `npm run parity:build`: regenerated `docs/DEPLOY.md` (4-line ledger update);
  `npm run parity:check`: PASS, 45 capabilities on 14 classic pages, 32
  retained gaps, 37 classic exits mapped.
- `npm run action-ledger:check`: PASS, 16 shipped, 151 planned capabilities
  (17 page, 3 action, 17 account, 90 command, 26 form, 7 room, 7 shortcut),
  21 ROUTES destinations, 20 classic exits registered.
- `CI=true node scripts/next-smoke.mjs`: PASS exit 0, 30 PASS lines. New:
  `PASS atelier passport: lazy route, publish confirmation/one POST, privacy,
  download parity, verify, reload, revoke §6, failure retry, revoked embed,
  re-publish`; `PASS atelier passport: en-US publish/revoke copy, states and
  zero classic document requests`; `PASS atelier passport: unsupported node
  fallback, zero signed POSTs and working local preview/download`; `PASS
  atelier passport: viewer read-only notice, disabled writes, verification and
  server 403`. The journey covers both zh-CN and en-US, cold-route lazy
  loading, Escape/Cancel with no POST, exactly one publish POST, `/passport.json`
  allow-listed fields only with the scheduled leg and private airports, seat,
  registration, note and flight number excluded, download parity with
  `/api/circle/passport`, valid verification and full fingerprint, reload,
  D1 revoke confirmation and ADR §6 citation, simulated `409 unknown_issuer`
  retaining the published state with Retry succeeding, revoked `/passport.json`
  and `/passport.html` embed, re-publish with simulated 503 and Retry plus a
  later `publishedAt`, four-width 390/768/1024/1440 fit, zero `/api/profile`
  requests, zero classic document loads and a real tenancy viewer with server
  403. The existing Scope 1 `PASS passport: lazy route, keyboard, public file
  parity and scheduled leg privacy in two languages` and all earlier journeys
  (including 10 routes × 4 widths) still pass.
- `PWA_PORT=4588 npm run test:pwa`: PASS (shell `aerion-shell-v42`, offline
  read-only mirror/static offline/recovery, private uploads and published
  documents not cached). The default 4394/4395 pair collided with another
  process on the shared host (claim 409), so the documented alternate port was
  used with no assertion change.
- `VISUAL_PORT=4311 npm run test:visual`: PASS 378 page snapshots + self-test
  on Chromium 145.0.7632.6 (160 tokens × 2 themes), baseline unchanged.
- `A11Y_PORT=4599 npm run test:a11y`: PASS 378 audits (15 pages × 5 viewports
  × 2 themes, edition pages, every Hangar room, 10 Atelier routes × 4 viewports
  × 2 locales; token/text contrast, keyboard focus and reflow).
- `npm run schema:check`: PASS (schema v8). `npm run secrets:check`: PASS
  (1766 tracked files, no credential patterns). `git diff --check`: clean.

Limits: all browser evidence ran in Chromium 145.0.7632.6 (Playwright) only;
real iOS Safari, Android Chrome and physical devices were not verified.
Client verification requires WebCrypto Ed25519; browsers without it keep
server-signed publish/revoke but show verification unavailable and no verified
badge. Unsupported old-node (404 status probe), `409 unknown_issuer` revoke and
503 publish paths are simulated with Playwright route interception; no old-node
binary fixture exists. Native rotate and peer pin-import UI are intentionally
out of scope (D4); pinning, rotation and revocation remain covered by the
existing server/widget paths and tests. Legacy v3 public profile management
stays classic-only (D3). `npm run test:browser` was not rerun for this slice;
the known pre-existing timing flake at `scripts/smoke.mjs:451` remains
documented from earlier verifications and its assertion was not modified. No
archive/schema migration is involved, so rollback is a normal revert and the
published passport remains on the node in its existing signed-v4 format.

## Verification: 25 MB product attachment cap (#116, 2026-12-21)

Code head `da42b71` on `feat/116-attachment-cap`, 2026-12-21, Node 22.23.2,
Python 3.9.13, Chromium 145.0.7632.6 (Playwright 1.58.2). This paragraph is a
docs-only follow-up commit. The code was first measured on main `2e98b40` (the
merge of PR #249), then rebased onto main `260b4d7` (the merge of PR #251),
`e5785a8` (the merge of PR #254) and `9cb7438` (the merge of PR #250); every
gate below was re-run on the rebased tree. The files #251, #254 or #250 touch
that this change also touches are `docs/VERIFY.md` and `docs/DEPLOY.md`; every
verification record is kept and the generated deployment table is checked
again by `npm run parity:check`.

The Owner decision recorded on issue #116 (comment of 2026-12-19 06:35:37Z,
"per-file attachment size limit = 25 MB, enforced before hashing/storing and
stated in UI/docs; schema ceiling remains 100,000,000 bytes") is now the code.
A new attachment is bounded by 25,000,000 bytes, decimal like the schema
ceiling: the save service refuses a larger file before it is read, and measures
a file whose reported size lied after the read and refuses it before it is
hashed or stored; the node refuses a larger upload with `413 too_large` and
writes no record, file or prefix; `/api/session` advertises the cap as
`uploadMaxBytes`; the attach button states it. The schema bound stays the
ceiling for a record, so an attachment saved before the decision is still
listed, read and downloaded. A hosted zip restore that holds a file above the
cap is refused before anything is uploaded; a device restore is unchanged. The
hosted nginx example passes a file at the cap (`client_max_body_size 26m`).

Measured results (the run on the rebased tree):

- Focused `node --test test/artefacts.test.mjs test/attachment-save.test.mjs
  test/hosted-deploy.test.mjs`: PASS 31/31.
- `python3 -m unittest test_uploads` from `server/`: PASS 10 tests (1.901 s).
- `npm test`: PASS 737/737 (9.034 s). An earlier run of this branch, on main
  `2e98b40`, failed 1 of 715 on `test/hosted-deploy.test.mjs`, which still
  asserted the example's old `client_max_body_size 8m;`; the assertion was
  corrected to `26m` and the suite re-run on the committed tree.
- `npm run test:service`: PASS 592 tests (81.668 s).
- `npm run build`: PASS, 105 files shipped without comments.
- `npm run schema:check`: PASS (schema v8). `npm run parity:check`: PASS, 45
  capabilities on 14 classic pages, 32 retained gaps, 37 classic exits mapped.
  `npm run action-ledger:check`: PASS, 16 shipped, 151 planned capabilities,
  21 ROUTES destinations, 20 classic exits registered.
- `npm run secrets:check`: PASS, 1766 tracked files, no credential patterns.
- `npm run test:a11y`: PASS 378 audits.
- `npm run test:perf`: PASS — first visit 45 files, 465.9 KB raw → 142.2 KB
  gzip (budget 200.0 KB), FCP 40 ms, atlas build 81 ms, camera 0.00 ms, DOM
  263, JS heap 54.2 MB, workbench DOM 698; on demand 67 files, 960.1 KB raw →
  282.4 KB gzip; everything 424.6 KB gzip.
- `npm run test:browser`: PASS (`PASS: empty start, CRUD, persistence,
  discovery, missions, public export, widget, mobile layout, first run, zero
  page errors.`), including the cap sentence on the attach button and a file
  of 25,000,001 bytes that leaves the attachment list and the archive
  untouched.
- `node scripts/next-smoke.mjs`: PASS exit 0 (108 s).
- `npm run test:locale`, `npm run test:workspace`, `npm run test:tenancy`,
  `npm run test:admin`, `npm run test:sync`, `npm run test:circle`, `npm run
  test:billing`, `npm run test:pwa`: PASS.
- Data and release checks (`taxonomy:check`, `data:check`,
  `observations:verify`, `observations:check`, `entities:verify`,
  `entities:check`, `registry:check`, `tokens:check`, `brand:check`,
  `bench:check`, `agent:eval:check`, `aviation:eval:check`, `plan:eval:check`,
  `verify:eval:check`, `test:bench`, `drill:restore`,
  `deploy/hosted/backup.sh --self-test`, `scheduled-backup.sh --self-test`,
  `hosted-check.sh --self-test`): PASS. `npm audit --omit=dev`: found 0
  vulnerabilities.
- `npm run test:visual`: FAIL, 8 changed, every one
  `atelier:capture@<width>/dark/<lang>/input: undefined -> {…}`. This is the
  known host difference of issue #243, not a change of this branch: a control
  run on a clean built worktree of main `9cb7438` (this branch's base) with the
  same pinned Chromium fails with the same 8 keys and byte-identical lines
  (`.tmp/visual-control-main-9cb7438.log`); an earlier control on main
  `2e98b40` failed the same way (`.tmp/visual-control-main-2e98b40.log`). No
  baseline was rewritten and no gate input was removed; the `verification`
  check is green on this branch in CI.

Limits and open decisions:

- The proxy's own `client_max_body_size` is an operator setting: a proxy
  configured below the cap refuses a larger upload before the node sees it,
  and no deployed proxy was measured.
- A hosted zip restore that holds a file above the cap is refused as a whole.
  Whether a hosted node should keep a restore-only path for a pre-decision
  attachment above 25 MB is an open decision for the Owner.
- `PDF_MAX_BYTES` in `src/next/selection.mjs` (the selection PDF import) is
  unchanged: a different feature with its own bound.
- Hosted attachment retention, and whether files whose leg was deleted may be
  pruned, are still open.
- The gates ran against a loopback node, not the deployed host, and the
  browser checks ran in Chromium only. Python here is 3.9.13; CI uses 3.11.

## Verification: native account and workspace administration in Atelier (#214 slice 1, 2026-12-21)

Code head `e5871d3` on `feat/214-atelier-settings` (rebased onto main
`9cb7438`), 2026-12-21, Node 22.23.2, Python 3.9.13, Chromium 145.0.7632.6
(Playwright 1.58.2).

What changed: a workspace session in the Atelier shell answers `#/settings`
itself, loaded on demand from `src/next/settings.mjs` with its own stylesheet
(`src/next/settings.css`, neither of them in the service-worker precache, like
the account gate). It shows the account line and the session controls (rotate,
leave, log out), the workspace switcher, the member roster with role change,
ownership transfer and removal, the invitation form whose token is shown once,
the active sessions with per-device revoke, and the recent identity events in
the product's words. It speaks to the same node routes as the classic panel,
with the same confirmation sentences, and the node authorizes every request: a
control the node would refuse is hidden only because the roster it just read
says so. Requests go out without the shell's session binding, so a role
refusal stays a refusal instead of turning into a sign-in gate; a rotate, a
switch, a leave or a logout reloads the shell, because the shell's binding
names a session that no longer exists. The surface states whether it is
loading, ready or failed (`data-state`, `aria-busy`, a status line), queues its
refreshes instead of dropping one, and hands focus back after an in-place
repaint. An invitation token is shown once in the page, never reaches browser
storage or the address bar, and leaves the page when the invitation is revoked.
The groups that are still classic keep their registered exits, and a single-user
or static shell shows the classic links only, exactly as before.

The ledgers record what shipped: the `settings.account` parity row and eleven
action rows with owner `#214`; `settings.identity` and
`settings.workspace-lifecycle` are retained with the same owner, and
`docs/DEPLOY.md` is regenerated from the parity ledger.

Measured results:

- `npm run build`: 107 files shipped without comments.
- `npm test`: 738 / 738 pass (9.304 s).
- `node --test test/atelier-settings.test.mjs test/atelier-locale.test.mjs test/atelier-routes.test.mjs test/parity-ledger.test.mjs`: 22 / 22 pass.
- `npm run test:service`: 590 tests OK (82.483 s).
- `npm run schema:check`: PASS (schema v8). `npm run parity:check`: 47 capabilities on 14 classic pages, 33 retained gaps, 37 classic exits mapped. `npm run action-ledger:check`: 27 shipped, 140 planned capabilities (17 page, 3 action, 17 account, 26 form, 90 command, 7 room, 7 shortcut), 21 ROUTES destinations, 20 classic exits registered.
- `npm run secrets:check`: 1769 tracked files, no credential patterns.
- `npm run test:tenancy`: PASS — claim, HttpOnly cookie, workspace isolation, roles, invite and session revocation, ownership transfer, audit, export-on-delete, owner re-entry, loopback-only gate, cross-site refusal, GitHub start redirect and state gate, hosted claim with a bootstrap token, open sign-up gate and workspace caps, the same gate served inside the Atelier document, and native Settings with invitations, role change, session revocation, refusal, rotation, workspace switch and logout.
- `npm run test:a11y`: PASS (378 audits: 15 pages × 5 viewports × 2 themes in the journal edition, the two edition pages in 3 editions, every Hangar room at every viewport in the journal edition and at 390 and 1440 in the other two; 10 Atelier routes × 4 viewports × 1 theme × 2 locales; token contrast, Atelier text contrast, keyboard focus and reflow).
- `PERF_PORT=4208 npm run test:perf`: PASS — first visit 45 files, 470.7 KB raw → 143.7 KB gzip (budget 200.0 KB), FCP 52 ms, atlas build 63 ms, camera step 0.00 ms, DOM 263, JS heap 42.6 MB, workbench DOM 698 / 1500; on demand 69 files, 981.3 KB raw → 288.8 KB gzip (`next/settings.mjs` 5.9 KB among them); everything 432.5 KB gzip.
- `npm run test:browser`: PASS on the second run of the same tree (32 s). The first run failed at `scripts/smoke.mjs:451` (`605 !== 600`), the scroll-position assertion that the record of #216 on main already names a known pre-existing timing flake; this slice changes no module the classic document loads, and the assertion was not modified.
- `node scripts/next-smoke.mjs`: PASS (109 s).
- `npm run test:locale`, `npm run test:workspace`, `npm run test:admin`, `npm run test:sync`, `npm run test:circle`, `npm run test:billing`, `npm run test:pwa`: PASS.
- `VISUAL_PORT=4206 npm run test:visual`: FAIL, 8 changed, every one `atelier:capture@<width>/dark/<lang>/input: undefined -> {…}`. This is the known host difference of issue #243, not a change of this branch: a control run on a clean built worktree of main `9cb7438` with the same pinned Chromium fails with the same 8 keys and byte-identical lines (`.tmp/visual-control-main-9cb7438.log`). No baseline was rewritten and no gate input was removed.
- `npm audit --omit=dev`: 0 vulnerabilities.

Known limits: workspace create, import and export-then-delete, GitHub identity
linking, sync packages, conflicts, device tokens and backups stay on the
classic page behind the registered exit, and the searchable settings index and
the lower-left identity entry are not built yet (#214 slices 2 and 3). The
native surface is exercised by its own journey in `scripts/tenancy-smoke.mjs`,
which runs on a node of its own so that it neither depends on what the earlier
journeys left behind nor spends the first node's 240 requests per minute guard;
the a11y and visual gates run in single-user mode and never see it, so its
captions, header scopes, focusable scroll regions, field labels, status live
region and its fit at 390, 768, 1024 and 1440 px are asserted in the journey
rather than by those gates. No product policy was decided: every rule on the
page is the node's.

### Re-verification after merging main (head `3e1bb62`, 2026-12-21)

Code head `3e1bb62` on `feat/214-atelier-settings` (tree `4b232b5`), 2026-12-21,
same toolchain as above: Node 22.23.2, Python 3.9.13, Chromium 145.0.7632.6,
Playwright 1.58.2.

What changed since `e5871d3`: `origin/main` (`dfbff6c`, which carries the #252
and #253 merges) was merged into the branch as `6561562`, and the shell cache
generation moved from `aerion-shell-v43` to `aerion-shell-v44` in `3e1bb62`,
because this slice changes `src/next/main.mjs`, which the service worker
precaches. No other file of the slice changed. The measurements above stand for
`e5871d3`; this section is the measurement of the tree proposed for merge, and
the whole gate set was run again on it (logs in `.tmp/gates-slice1-final/`).

Measured results:

- `npm run build`: 108 files shipped without comments.
- `npm test`: 746 / 746 pass (9.078 s).
- `node --test test/atelier-settings.test.mjs test/atelier-locale.test.mjs test/atelier-routes.test.mjs test/parity-ledger.test.mjs`: 22 / 22 pass (0.230 s).
- `npm run test:service`: 592 tests OK (80.872 s).
- `npm run schema:check`: PASS (schema v8). `npm run parity:check`: 47 capabilities on 14 classic pages, 31 retained gaps, 35 classic exits mapped. `npm run action-ledger:check`: 28 shipped, 139 planned capabilities (17 page, 3 action, 17 account, 26 form, 90 command, 7 room, 7 shortcut), 21 ROUTES destinations, 19 classic exits registered.
- `npm run taxonomy:check`, `data:check`, `observations:verify`, `observations:check`, `entities:verify`, `entities:check`, `registry:check`, `tokens:check`, `brand:check`, `bench:check`, `agent:eval:check`, `aviation:eval:check`, `plan:eval:check`, `verify:eval:check`, `test:bench`: PASS.
- `npm run secrets:check`: 1771 tracked files, no credential patterns.
- `npm run drill:restore`, `sh deploy/hosted/backup.sh --self-test`, `sh deploy/hosted/scheduled-backup.sh --self-test`, `sh deploy/hosted/hosted-check.sh --self-test`: PASS.
- `npm run test:tenancy`: PASS (8 s), the same journeys as above.
- `npm run test:a11y`: PASS (378 audits, 177 s).
- `npm run test:browser`: PASS on the first run (33 s).
- `node scripts/next-smoke.mjs`: PASS (114 s).
- `npm run test:locale`, `test:workspace` (26 s), `test:admin`, `test:sync`, `test:circle`, `test:billing`, `test:pwa`: PASS.
- `PERF_PORT=4214 npm run test:perf`: PASS — first visit 45 files, 476.2 KB raw → 144.7 KB gzip (budget 200.0 KB), FCP 52 ms, atlas build 74 ms, camera step 0.00 ms, DOM 263, JS heap 42.6 MB, workbench DOM 698 / 1500; on demand 70 files, 996.1 KB raw → 293.4 KB gzip; everything 438.1 KB gzip.
- `VISUAL_PORT=4216 npm run test:visual`: FAIL, 8 changed, the same eight `atelier:capture@<width>/dark/<lang>/input: undefined -> {…}` keys as above. The eight lines are byte-identical to the clean-main control of `9cb7438` (`.tmp/visual-control-rerun-main-9cb7438.log` in the `main-control` worktree) and to the slice 2 run. No baseline was rewritten and no gate input was removed.
- `npm audit --omit=dev`: 0 vulnerabilities.

The counts that differ from the record above moved because main moved, not
because this slice changed: tests 738 → 746, service tests 590 → 592, tracked
files 1769 → 1771, parity retained gaps 33 → 31 and classic exits 37 → 35, the
action ledger from 27 shipped / 140 planned with 20 classic exits to 28 shipped
/ 139 planned with 19, and the first-visit bundle from 143.7 to 144.7 KB gzip.
Which module accounts for that 1.0 KB was not measured; the budget is 200.0 KB
and was not raised.

Known limits: unchanged from the record above.

## Verification: the v1.2.0 release (2026-12-21)

Release branch `release/v1.2.0` from `main` (`d92d69a`, the merge of PR #255),
plus the release changes: version bump to `1.2.0` in `package.json`,
`package-lock.json`, the Dockerfile label, both compose files and the CI
restore steps; ADR-0033 recording the maintainer's decision to release
officially now instead of iterating betas; the `v1.2.0` changelog entry (the
Atelier shell, the hosted node, the verification stack, attachments, memory,
schema v3 → v8, and the known limitations including the still-open #4
admission items); both READMEs rewritten around the measured product state
(two interfaces, 9,054 airports, 110,494 observed route-months with
1,790,657 performed departures, 136 airline / 47 aircraft registry entities,
34/27/16 taxonomy, 605 art assets, 144.7 KB gzip first visit against the
200 KB budget, `aerion-shell-v44`); the roadmap release table; the v8 row in
`docs/MIGRATIONS.md`; the v1.2.0 release report; and every current document's
status line naming `v1.2.0`.

Measured results (logs in `.tmp/gates-release/`, run on the release working
tree `ea62ea2` at `release/v1.2.0` from `d92d69a`; everything changed after
the run is documentation only):

- Every static gate exit 0: `schema:check` (schema v8), `parity:check`,
  `action-ledger:check`, `taxonomy:check`, `data:check`,
  `observations:verify`/`check`, `entities:verify`/`check`, `registry:check`,
  `tokens:check`, `brand:check`, `secrets:check`, `bench:check`,
  `agent:eval:check`, `aviation:eval:check`, `plan:eval:check`,
  `verify:eval:check`, `test:bench`.
- `npm run test:service`: 592 tests OK (82 s).
- `drill:restore`, the three hosted self-tests (`backup.sh`,
  `scheduled-backup.sh`, `hosted-check.sh`): PASS.
- `npm run build`: exit 0 (3 s).
- `npm run test:tenancy`: PASS (10 s). `npm run test:a11y`: PASS, 378 audits
  (184 s). `node scripts/next-smoke.mjs`: PASS (111 s).
  `npm run test:locale` (3 s), `test:workspace` (25 s), `test:admin` (6 s),
  `test:sync` (3 s), `test:circle` (3 s), `test:billing` (4 s),
  `test:pwa` (11 s), `test:browser` (34 s, PASS on the first run,
  the scroll flake did not recur).
- `PERF_PORT=4215 npm run test:perf`: PASS — first visit 45 files,
  476.2 KB raw → 144.7 KB gzip (budget 200.0 KB), FCP 52 ms, atlas build
  (5k) 73 ms, 263 DOM nodes, 42.6 MB heap; on demand 70 files, 996.1 KB raw
  → 293.4 KB gzip; everything 438.1 KB gzip.
- `npm audit --omit=dev`: 0 vulnerabilities.
- `npm test` failed in the chain run with two documentation tests —
  `README.md`/`README.zh.md` no longer carried the content-consistency-hash
  label after the rewrite, and `docs/VERIFY.md` still named `v1.1.0-beta.1`
  in its status line. Both were fixed on the release branch (the READMEs now
  state the v3 content-consistency-hash label, and the status line names
  `v1.2.0`), and `node --test` re-run on the fixed tree passes
  746 / 746 (10.3 s).
- `VISUAL_PORT=4217 npm run test:visual`: exit 1 with exactly the eight
  known `atelier:capture@<width>/dark/<lang>/input` keys of issue #243
  (390/768/1024/1440 × zh/en, native `BarcodeDetector` visibility on this
  macOS host); CI runs the gate on Linux where the baseline matches. No
  baseline was rewritten. The `test:browser` scroll-position assertion
  (604/605 vs 600) is the known intermittent timing flake documented in the
  #216 record; it did not occur in this run.

Known limits: the release report's §5 list is the record for this release —
the #4 two-reviewer admission items remain open and are not claimed passed;
the real GitHub sign-in has not been exercised end to end against GitHub from
this repository; the maintainer's live node still runs an older build (shell
v41) pending redeployment; Atelier keeps full leg editing, attachments
management, imports, sync packages and identity linking behind the registered
classic exits; there is no offline write queue or background sync; the
container image is built and exercised in CI but not published to a public
registry.

### Home text review on the v1.2.0 base (#187)

An isolated node and Chromium ran the Home and Capture journey. Pasted
and selected UTF-8 text gave matching fields. The redacted source panel
contained the departure code. The server state was identical before and
after preview. Explicit save produced one change set with zero flights.
An independent approval committed one flight, still unconfirmed, and a
reload read it back. Controller tests rejected superseded parses and stale
review handles at the same archive epoch.

Local results were 747 passing tests with npm test and 592 with
npm run test:service. npm run build, npm run test:workspace,
npm run test:browser, npm run test:pwa and node scripts/next-smoke.mjs
passed. Captures at widths 390, 768, 1024 and 1440 stayed local.
No physical device or hosted deployment was tested for this change.

### Provider spend quota and report review fixes (#81, 2026-12-23)

Fixed the Security FAIL on PR #263: the node-wide monthly quota now carries a
deleted workspace's usage rows into a `provider_spend_ledger` table in the
control database inside the deletion transaction (owner and operator delete),
active missing/unreadable workspace stores fail closed in the gate instead of
being skipped, and the operator report marks missing/corrupt/unreadable sources
as `readStatus: unknown` with `readErrors` and null spend rather than zero.
Regression tests cover owner delete-and-recreate, operator delete, a missing
active workspace store, an unreadable node store, and corrupt/missing report
sources.

The Dev Lead review of the same PR also required the workflow adapter to keep
task identity across runs and to preserve `#71`/`#75` budget semantics on
pre-egress billing refusal: `BudgetedRegistry.call` now forwards `run_id` to the
registry, and `PRE_EGRESS_REFUSALS` includes the five billing refusal codes
(`provider_spend_unconfigured`, `provider_spend_invalid_config`,
`provider_price_unknown`, `provider_quota_exhausted`,
`provider_spend_unavailable`) so a pre-egress refusal refunds the kernel budget.
`server/test_workflow.py` adds `ProviderSpendWorkflowTests` for both cases.

Measured on the fix working tree at `feat/81-provider-spend-quota`:

- `python3 -m unittest discover -s server -p 'test_provider_spend.py'` — Ran
  25 tests, OK (2.500 s).
- `python3 -m unittest discover -s server -p 'test_billing.py'` — Ran 23
  tests, OK (2.473 s).
- `python3 -m unittest discover -s server -p 'test_aviation_tools.py'` — Ran
  57 tests, OK (0.166 s).
- `python3 -m unittest discover -s server -p 'test_metrics.py'` — Ran 17
  tests, OK (0.021 s).
- `python3 -m unittest discover -s server -p 'test_tenancy.py'` — Ran 55
  tests, OK (7.886 s).
- `python3 -m unittest discover -s server -p 'test_workflow.py'` — Ran 13
  tests, OK (7.666 s).
- `npm test` — 748 / 748 pass (17.798 s); `deploy/hosted/aerion.env.example`
  documents `AERION_PROVIDER_SPEND_QUOTA` and `AERION_PROVIDER_PRICES_FILE`
  empty.
- `npm run test:service` — Ran 619 tests, OK (136.978 s).
- `npm run build` — Static build complete: dist/ (111 files).
- `BILLING_PORT=4723 npm run test:billing` — PASS billing: cloud plan, quota,
  provider refusal, unpriced invoice, reconciliation, key rotation, browser
  readout.
- `npm run test:tenancy` — PASS tenancy: claim, HttpOnly cookie, workspace
  isolation, roles, invite and session revocation, ownership transfer, audit,
  export-on-delete, owner re-entry, loopback-only gate, cross-site refusal,
  GitHub start redirect and state gate, hosted claim with a bootstrap token,
  open sign-up gate and workspace caps, the same gate served inside the Atelier
  document, and native Settings with invitations, role change, session
  revocation, refusal, rotation, workspace switch and logout.

Known limits: the ledger carry-over happens at owner/operator deletion; any
workspace database removed outside those paths after this change is an
external filesystem event, for which the gate now fails closed (missing active
store) instead of silently treating spend as zero. The gate lock remains
process-local; a multi-process deployment would need a shared lock/atomic
ledger. No hosted deployment or real provider was exercised.

## Verification: acceptance metrics (#137, 2026-12-25)

Seven acceptance metrics with a typed `measured` / `unmeasured` / `unknown`
status, the local creation and restore stamps an honest onboarding count
needs, an operator-only report route and command, and a written performance
report contract. Head measured: `c6f8bab` on `feat/137-acceptance-metrics`
(code final; the commit that adds this section changes documents only).
Commands ran in a clean worktree of that head on this machine; nothing from
`.tmp/` or `.aerion/` is tracked.

Gates, each with what it measured:

| Command | Result |
|---|---|
| `npm test` | 756 tests, 756 pass, 0 fail |
| `npm run test:service` | 667 tests OK (125 s) |
| `npm run build` | exit 0 |
| `npm run test:browser` | PASS: empty start, CRUD, persistence, discovery, missions, public export, widget, mobile layout, first run, zero page errors |
| `npm run test:workspace` | PASS: onboarding, catalogue detail, queued research, report, candidate selection, evidence persistence, coverage matrix |
| `npm run test:bench` | 60 tests OK |
| `npm run verify:eval:check` | exit 0; conflicts reported 60/60; suggestions naming the preferred source 40/40 (lower bound 0.93665) |
| `npm run test:perf` (default, no arguments) | exit 0; 7 of 7 budgets ok; no mobile profile collected |
| `npm run test:perf -- --mobile --out .aerion/metrics/perf-report.json` | exit 0; report `aerion-perf-report-v1` written |
| `python3 server/test_net_guard.py` | 19 tests OK |
| `git diff --check origin/main...HEAD` | clean |
| `git log origin/main..HEAD --format='%an <%ae>'` | one author: `HugoXK <87640074+HugoXK@users.noreply.github.com>` |
| `git ls-files` for `.tmp/`, `.aerion/`, `*.log`, `metrics/*report*.json` | none tracked |
| `git diff --stat origin/main...HEAD -- schema/` | empty: `schema/archive.json` unchanged |

`python3 server/test_acceptance_metrics.py` ran 29 tests OK,
`server/test_workspace_meta.py` 10 and `server/test_acceptance_report.py` 9
(the last two inside the service suite).

Verification report (`python3 bench/verify_eval.py --out
.aerion/metrics/verify-report.json`): fixture `bench/verify-cases.json`,
format `aerion-verify-cases-v1`, SHA-256
`ea4311e8a05ee047c730a50faac2e56741e6abe10e03f9dd709d16c81b08b26d`,
2,768,367 bytes, 1,665 cases. Accepted verification answers named the truth
690 of 690 times (coverage 1.0); the one-sided 95% Wilson lower bound is
0.99609. The documented known limit stays: 20 cases where a sibling of the
traveller's airline is listed.

Performance on the final head. Desktop, default run: first-visit bundle
160,558 bytes gzip (raw 524,532 bytes, 49 files; budget 204,800 bytes), first
contentful paint 132 ms, atlas build of 5,000 legs 232 ms. Mobile, the
`--mobile` run: Chromium 390x800, 4x CPU, Slow 4G (1.6 Mbps down, 750 kbps
up, 150 ms RTT), 5 cold starts in a fresh context each. First contentful
paint per run 940, 960, 944, 940, 948 ms, nearest-rank p75 948 ms; atlas
build per run 962.4, 992.5, 1035.4, 887.7, 988.5 ms, p75 992.5 ms. There is
no mobile target (`target: null`); these numbers are the first baseline.
The default run collected no mobile profile, and its report file did not
change.

The acceptance report on this checkout
(`python3 server/acceptance_report.py --db .aerion/workspace.db`, no
workspace database present): verification precision measured 690 of 690;
first visit measured 160,558 bytes with the mobile p75 948 ms; the rest
carried a reason and a null value, never a zero:

- onboarding activation: a workspace database could not be read. On a node
  with databases, an archive without a creation stamp reports "archive
  creation time not recorded"; one with a restore stamp reports "archive
  restored from a backup, so it is not counted as created empty"; a node
  whose archives made no attempt in a closed window reports "no new empty
  archive made a save or import attempt inside a closed 24-hour window".
- manual corrections: no field change has been applied or rejected yet.
- offer revalidation: no offer provider is configured, so no revalidation
  outcome is recorded (#77 shipped provider-neutral plumbing only).
- notification precision: the node records no notification delivery or
  feedback (#78 is open).
- external provider cost: a provider ledger could not be read. With no
  terminal task that has a recorded call it is `unmeasured` with "no
  terminal workflow task with a recorded provider call".
- Without the two report files in `<db directory>/metrics/`, verification
  precision and first visit are `unmeasured`, and the reason names the
  command that writes the report. Without a `--mobile` run the mobile
  profile is `unmeasured` with "the mobile profile was not collected".
- Hosted sign-up is `unmeasured` until #106; browser-only static mode has no
  node and reports `unmeasured`.

Proposed defaults on #137, pending the Owner's sign-off: the leg rule and
its breakdown for metric 1 (confirmed or evidenced experience, or flown and
not disputed; flown legs with an unconfirmed or missing experience counted
apart); metric 6 read from the #263
provider ledger over all time, per terminal `workflow_tasks` row, carried
rows outside the per-task figure, refused calls with an unknown cost status
left `unknown`, and no workspace id in the output.

Implemented, and not one of those proposed defaults: the `restoredAt` marker
is written on every successful restore, and metric 1 is `unmeasured` for such
an archive (`server/test_workspace_meta.py`, `server/test_acceptance_metrics.py`).

A `ResourceWarning` ("unclosed resource") appears in the service suite. Its
source is a test fixture response, an `HTTPError 404` raised for the "no
answer" case, which the fixture does not close. It is recorded here and no
assertion was changed or masked.

Known limits: no hosted deployment, real provider or tenancy node with live
data was exercised; the hosted paths are covered by loopback tests with a
fake GitHub. The local activation value is a local sample and is not the
sign-up rate behind the 40% target of `ROADMAP` section 4. The mobile
numbers are one baseline from one machine. A route whose report cannot be
built answers 5xx; a specific code was not chosen. An archive created before
this change has no creation stamp and stays `unmeasured`; there is no
backfill.

### Review fixes re-measured on head `e779bc2` (2026-12-25)

Security's review of PR #265 on head `eb50be6` found two defects in the
acceptance report. On a tenancy node every workspace database was read with
no known workspace id, so an active workspace's provider rows were booked as
carried from a deleted workspace and left out of the node value. The operator
request was also logged as answered before its report was built. Commit
`e779bc2` passes the node's active workspace ids on every path, keeps a
carried row when the control database holds no row of its own, and logs the
request only after the report exists. Three tests were added to
`server/test_acceptance_report.py`, which now has 12. The gates below ran on
`e779bc2` in a clean worktree; the commit that adds this section changes
documents only. The table above stays as measured on `c6f8bab`.

| Command | Result on `e779bc2` |
|---|---|
| `npm test` | 756 tests, 756 pass, 0 fail |
| `npm run test:service` | 670 tests OK (134 s); 3 more than on `c6f8bab` |
| `npm run build` | exit 0 |
| `npm run test:browser` | PASS: empty start, CRUD, persistence, discovery, missions, public export, widget, mobile layout, first run, zero page errors |
| `npm run test:workspace` | PASS: onboarding, catalogue detail, queued research, report, candidate selection, evidence persistence, coverage matrix |
| `npm run test:bench` | 60 tests OK |
| `npm run verify:eval:check` | exit 0; conflicts reported 60/60; suggestions naming the preferred source 40/40 (lower bound 0.93665); identity precision bound 0.99609 |
| `npm run test:perf` (default, no arguments) | exit 0; 7 of 7 budgets ok; no mobile profile collected |
| `npm run test:perf -- --mobile --out .aerion/metrics/perf-report.json` | exit 0; report `aerion-perf-report-v1` written, naming commit `e779bc284f4f415ba5b74915933aee259caf0d8e` |
| `python3 server/test_net_guard.py` | 19 tests OK |
| `node --test test/docs.test.mjs test/hosted-deploy.test.mjs test/hosted-ops.test.mjs test/dockerfile.test.mjs` | 23 tests, 23 pass, 0 fail |
| `git diff --check origin/main...HEAD` | clean |
| `git log origin/main..HEAD --format='%an <%ae>'` | one author: `HugoXK <87640074+HugoXK@users.noreply.github.com>` |
| `git ls-files` for `.tmp/`, `.aerion/`, `*.log`, `metrics/*report*.json` | none tracked |
| `git diff --stat origin/main...HEAD -- schema/` | empty: `schema/archive.json` unchanged |

Performance on `e779bc2`, same machine and settings as above. Desktop,
default run: first-visit bundle 160,558 bytes gzip (unchanged), first
contentful paint 136 ms, atlas build of 5,000 legs 221 ms. Mobile, the
`--mobile` run: first contentful paint per run 964, 964, 956, 944, 956 ms,
nearest-rank p75 964 ms; atlas build per run 968.6, 890.3, 963.7, 959.7,
884.9 ms, p75 963.7 ms. The timings differ from the ones above (132 ms,
232 ms, 948 ms, 992.5 ms) by run-to-run variation; `e779bc2` changes no file
of the web bundle, and the bundle size is the same.

The acceptance report on this checkout
(`python3 server/acceptance_report.py --db .aerion/workspace.db`, no
workspace database present) reports the same reasons as above: verification
precision measured 690 of 690, first visit measured 160,558 bytes with the
mobile p75 964 ms, and every other metric `unmeasured` or `unknown` with a
null value.

### Review fixes re-measured on head `ead541f` (2026-12-25)

The Lead's review of the fix on `e779bc2` found one more defect of the same
class. A tenancy node whose control database could not be read was treated as
one that lists no workspace, so every provider row booked for an active
workspace was counted as carried from a deleted workspace. Commit `ead541f`
separates "could not be read" (not a database, an error on reading, no
`workspaces` table) from "read, and it lists nothing". When the node has a
control database whose records cannot be read, no row is booked as deleted:
the rows are counted under `callsWithUnknownWorkspaceState` and the node
figure is `unknown` with the reason "the node's active workspace set could
not be read". A node with no control database keeps its own rows; a row
booked there for another workspace, which nothing on that node can call
active or deleted, is counted under the same bucket and gives the node figure
the same reason. Five tests were added to `server/test_acceptance_report.py`,
which now has 17. The gates below ran on `ead541f` in a clean worktree; the
commit that adds this section changes documents only. The sections above stay
as measured on `c6f8bab` and `e779bc2`.

| Command | Result on `ead541f` |
|---|---|
| `npm test` | 756 tests, 756 pass, 0 fail |
| `npm run test:service` | 675 tests OK (153 s); 5 more than on `e779bc2` |
| `npm run build` | exit 0 |
| `npm run test:browser` | PASS: empty start, CRUD, persistence, discovery, missions, public export, widget, mobile layout, first run, zero page errors. This is the second run: the first stopped before any check with `listen EADDRINUSE: address already in use 127.0.0.1:4197`, the fixed port of `scripts/smoke.mjs`, which another process on this machine held at that time; no process held the port a minute later and the same checkout then passed |
| `npm run test:workspace` | PASS: onboarding, catalogue detail, queued research, report, candidate selection, evidence persistence, coverage matrix |
| `npm run test:bench` | 60 tests OK |
| `npm run verify:eval:check` | exit 0; conflicts reported 60/60; suggestions naming the preferred source 40/40 (lower bound 0.93665); identity precision bound 0.99609 |
| `npm run test:perf` (default, no arguments) | exit 0; 7 of 7 budgets ok; no mobile profile collected |
| `npm run test:perf -- --mobile --out .aerion/metrics/perf-report.json` | exit 0; report `aerion-perf-report-v1` written, naming commit `ead541fb56039131c537e63b737c555170c3924e` |
| `python3 server/test_net_guard.py` | 19 tests OK |
| `python3 bench/verify_eval.py --out .aerion/metrics/verify-report.json` | exit 0; fixture SHA-256 `ea4311e8a05ee047c730a50faac2e56741e6abe10e03f9dd709d16c81b08b26d`, 2,768,367 bytes, 1,665 cases (1,645 shipped, 20 known-limit) |
| `node --test test/docs.test.mjs test/hosted-deploy.test.mjs test/hosted-ops.test.mjs test/dockerfile.test.mjs` | 23 tests, 23 pass, 0 fail |
| `git diff --check origin/main...HEAD` | clean |
| `git log origin/main..HEAD --format='%an <%ae>'` | one author: `HugoXK <87640074+HugoXK@users.noreply.github.com>` |
| `git ls-files` for `.tmp/`, `.aerion/`, `*.log`, `metrics/*report*.json` | none tracked |
| `git diff --stat origin/main...HEAD -- schema/` | empty: `schema/archive.json` unchanged |

Performance on `ead541f`, same machine and settings as above. Desktop,
default run: first-visit bundle 160,558 bytes gzip (unchanged), first
contentful paint 128 ms, atlas build of 5,000 legs 223 ms. Mobile, the
`--mobile` run: first contentful paint per run 956, 976, 980, 988, 952 ms,
nearest-rank p75 980 ms; atlas build per run 1000.5, 888.8, 944.7, 925.9,
902.8 ms, p75 944.7 ms. The timings differ from the ones on `e779bc2` (136 ms,
221 ms, 964 ms, 963.7 ms) by run-to-run variation; `ead541f` changes no file
of the web bundle, and the bundle size is the same.

The acceptance report on this checkout
(`python3 server/acceptance_report.py --db .aerion/workspace.db`, no
readable workspace database present) reports the same reasons as on
`e779bc2`: verification precision measured 690 of 690, first visit measured
160,558 bytes with the mobile p75 980 ms, and every other metric `unmeasured`
or `unknown` with a null value.

## Verification: the v1.2.0 tag and release (2026-12-29)

`v1.2.0` was merged on 2026-12-21 (#259, merge commit `c8cba2d`) and tagged
and published as a GitHub release (not a prerelease) on 2026-12-29. The
record written on the release branch names `aerion-shell-v44` and a 144.7 KB
gzip first visit; the tagged tree also contains #256, #257 and #258, which
moved the interface cache to `aerion-shell-v47` and the first visit to
149.8 KB gzip over 47 files. The release notes state the difference, and the
record on `main` is corrected. `main` has moved the interface cache on since
the tag (the tree at `d3f53aa` ships `aerion-shell-v56`); the README rows, the
changelog entry and this record state the generation `v1.2.0` ships, and a
release pull request restates them.

Re-measured on a detached checkout of `c8cba2d` (macOS 15.7.3, Node 22.23.2,
Python 3.9.13, Chromium 145.0.7632.6, Playwright 1.58.2; logs in
`.tmp/tagcheck/`):

- `npm test`: 746 / 746 pass (10.3 s).
- `npm run test:service`: 592 tests, OK (81.5 s).
- `npm run schema:check`: schema v8. `npm run parity:check`: 47 capabilities
  on 14 classic pages, 31 retained gaps, 35 classic exits mapped.
  `npm run action-ledger:check`: 28 shipped, 139 planned.
- `npm run build`: exit 0.
- `PERF_PORT=4201 npm run test:perf`: PASS — first visit 47 files, 489.7 KB
  raw → 149.8 KB gzip (budget 200.0 KB), FCP 120 ms, atlas build (5k) 80 ms,
  camera step 0.00 ms, 263 DOM nodes, 42.6 MB heap, workbench DOM 698; on
  demand 70 files, 996.1 KB raw → 293.4 KB gzip; everything 443.3 KB gzip.
- `A11Y_PORT=4199 npm run test:a11y`: PASS, 378 audits (185 s).
- `node scripts/next-smoke.mjs`: PASS (125 s), 32 `PASS` lines, including
  "real node capture/proposal/approval/reload, 10 routes × 4 widths".
- `npm audit --omit=dev`: found 0 vulnerabilities.

Not re-run on this host for the tag: `test:visual` (the eight known #243
`atelier:capture@<width>/dark/<lang>/input` keys fail on macOS, and no
baseline may be rewritten), `test:browser`, the remaining service gates and
the container job. CI ran all of them green on the merge commit.

The first attempt at the three browser gates failed before running, with
`ERR_MODULE_NOT_FOUND` for `playwright`: the dependency tree this session
shares between worktrees has no root entry in `node_modules/playwright` (no
`package.json`, no `index.js`). After `npm ci --ignore-scripts` in the
checkout, Playwright 1.58.2 resolved and Chromium 145.0.7632.6 launched. No
repository file was changed to make a gate pass.

## Verification: the native ledger journey's dialogs and diagnosis (#305, 2026-12-29)

`scripts/next-smoke.mjs` no longer registers a one-shot dialog handler before a
click that opens a confirmation. The native ledger journey records every
dialog, page error and console error; each site that expects a confirmation
states which one it expects and answers it from the handler, because a dialog
that opens during a click blocks that click until it is answered; and a save
the product refuses now fails with the recorded dialogs, the stored leg, the row
text, the matches for the aircraft, the editor's own problem text, the status
line and a screenshot instead of a bare 30 s locator timeout. No assertion was
relaxed.

Measured on macOS 15.7.3 with Node 22.23.2, Python 3.9.13 and Chromium
145.0.7632.6 (Playwright 1.58.2), on `fix/smoke-ledger-journey` at `c3d3b53`
on top of `1eeda34`:

- `npm test`: 890 / 890 pass (14 s). `npm run test:service`: 708 tests, OK
  (92.8 s). `npm run build`: exit 0, `dist/` 116 files. `npm run test:browser`:
  PASS (36 s). `npm run test:workspace`: PASS (27 s).
  `node scripts/next-smoke.mjs`: PASS (157 s), 33 `PASS` lines.
- The journey alone — extracted from `origin/main` and from this branch, each
  run against a fresh node — passes 20 / 20 on both, 4–6 s a run. The timeout of
  #305 did not reproduce on this host in either variant, so this measures the
  harness, not the flake.
- With one injected fault (the traveller declines the "did you travel on this
  flight?" confirmation, so nothing is written) `origin/main` fails as
  `locator.waitFor: Timeout 30000ms exceeded` on the row locator with no product
  words, and this branch fails with `the row never showed the saved aircraft`,
  the recorded confirmation, the stored leg still `scheduled` with
  `experience: unconfirmed`, the row text `Actual type unknown`, no `B789`
  match, the editor still open and a screenshot path. The two console errors in
  that diagnosis are the journey's own `/healthz` stub (404), not a product
  defect.

Not run: `npm run test:visual` (the eight known #243 capture keys fail on this
host and no baseline may be rewritten). The change touches no CSS, no markup and
no baseline.

## Verification: bounded request-metric history and the SLO window (#310, 2026-12-29)

`server/metrics.py` harvested nothing before this change, so `GET
/api/admin/metrics` could only answer "since the process started". The node now
harvests an additive interval into a ring bounded by a count and a byte cap,
mirrored `0600` beside the database, and `GET
/api/admin/metrics/history?window=<seconds>` (operator token) answers a window
with the span it covers and a verdict on the two targets the node can measure.
Measured on macOS 15.7.3 with Node 22.23.2, Python 3.9.13 and Chromium
145.0.7632.6 (Playwright 1.58.2), on `feat/observability-slo` on top of
`origin/main` (`e4dbc30`); the commit that adds this section changes documents
only.

| Command | Result |
|---|---|
| `npm test` | 890 tests, 890 pass, 0 fail (11 s) |
| `npm run test:service` | 750 tests OK (98.4 s) |
| `npm run build` | exit 0, `dist/` 116 files |
| `npm run test:browser` | PASS (36 s): empty start, CRUD, persistence, discovery, missions, public export, widget, mobile layout, first run, zero page errors |
| `npm run test:workspace` | PASS: onboarding, catalogue detail, queued research, report, candidate selection, evidence persistence, coverage matrix, BTS observations, scheduled runtime history and pause, authentication, sync panel collections/export, mobile |
| `npm run test:admin` | PASS: token-only routes, memory-only token, metadata only, suspend and resume, export-before-delete, audit, health panel, support links, phone layout, no-console node, non-node origin, suspended gate, server-error line, report queue read on demand, a traveller report with a receipt |
| `python3 -m unittest test_metrics test_admin_routes` in `server/` | 45 tests OK, against 34 on `origin/main` |
| `python3 -m unittest test_metrics_history` in `server/` | 31 tests OK (new module) |

What the new tests measure, against the acceptance criteria of #310:

- **Across a restart** a request answered before it is in the window after it:
  7 requests, p95 bucket 50 ms.
- **The bounds hold on every append**: 20 appends into a ring of 5 leave 5
  lines and 15 dropped; 220 appends into a ring capped at the 64 KiB floor
  never take the file above that cap.
- **A line that is not the node's own arithmetic is skipped** — not JSON, a
  missing group, another format version, a stamp in the future, a stray label,
  or classes and buckets that do not add up to the count — and is counted in
  `history.skipped`.
- **An unwritable path degrades to memory** and reports `persisted: false` with
  a reason code, never a path; the node keeps answering.
- **The verdict**: `met` only with p95 ≤ 300 ms and a 5xx rate < 1% over at
  least the minimum sample (1,000 of 1,000 met; 10 errors in 1,000 unmet, with
  the measured 0.02 and the denominator 1,000; both targets failing names
  both); `unknown` with `insufficient_samples` at 99 of 100.
- **Refusals**: a window below the interval, a negative window, a fraction and
  anything that is not a number are 400, not an approximation, and the refused
  requests leave the owner's session usable.
- **Nothing but arithmetic**: a file and a report written after recording
  `/api/state`, `PRIVATE_MARKER`, two workspace paths, `static` and an operator
  path contain none of those strings.
- **End to end**: on a node with a one-second interval, an answered request
  reaches the file (mode `0600`, keys `api`, `t`, `total`, `v`) and a window,
  and the verdict follows the measurement it reports.

The ring at its documented defaults, measured on this host:

| Fact | Value |
|---|---|
| Retention | 2,016 intervals × 300 s = 604,800 s (7 days) |
| A full ring | 683,424 bytes (667.4 KiB) of the 2,097,152-byte cap; one line 338 bytes |
| One append into a full ring | median 0.91 ms, worst 2.03 ms — it rewrites the whole file |
| One report over a full ring | 18.8 ms for 2,016 intervals and 241,920 requests |

Not run: `npm run test:visual` (the change touches no CSS, no markup and no
baseline), the container job (no Docker daemon on this host) and anything on a
hosted node (not reachable from here). No production number exists yet, so the
targets in `docs/PRODUCT.md` §8 are still targets; `AERION_SLO_MIN_SAMPLES`
defaults to 100 as a provisional value the maintainer has not decided, and
`deploy/hosted/hosted-check.sh` is unchanged.

## Verification: browser CI matrix and keyboard-only accessibility gate (#161)

Measured 2026-12-30 on `feat/161-browser-ci-a11y-gate` merged into
`origin/main` `89c515a` (merge commit `bc47a01`). Chromium and WebKit ran on
this host (Playwright 1.58.2, WebKit 26.0 build 2248); firefox is not
installed here, so its evidence is CI's, not this host's. A missing engine is
a skip, never a pass. `origin/main` has since moved on to `eaac8d4` (operator
credentials, OAuth state); this branch does not take it, and `git merge-tree`
shows that merge is conflict-free.

What the red matrix jobs were, and what fixed them:

- `browser (webkit)` failed twice at `scripts/atelier-only-smoke.mjs:128`
  (`assert.deepEqual(errors, [])`) with the page errors `Returned response is
  null.` and `/127.0.0.1:<port>/data/search-index.json.`. The cause is in the
  product: the data branch of `src/sw.js` answered `respondWith` with
  `cached || network`, which is not a Response when a data request is neither
  cached nor answerable, and WebKit raises that as a page error where
  chromium and firefox report a network error. `origin/main` already carries
  the fix (#382, `3bfc080`, merged as `ec91fed`, pinned by
  `test/sw-offline-data-response.test.mjs`), so this branch takes it from the
  merge and changes nothing in `src/sw.js`.
- `browser (chromium)` failed at `scripts/atelier-only-smoke.mjs` in the
  workspace-settings waits, on CI only. Run `52663840283` (head `188a9e0`):
  `locator.waitFor: Timeout 12000ms exceeded` waiting for
  `locator('#atelier-settings-workspaces').getByText(/临时工作区/)` to be
  visible at `scripts/atelier-only-smoke.mjs:156:73`. Run `52681134669` (this
  head, `push` event): the same timeout one step later, waiting for
  `getByText(/恢复的工作区/)` at `scripts/atelier-only-smoke.mjs:172:74`, while
  the `pull_request` run `52681141697` on the same SHA passed every step.
  Firefox failed once in the same step (`getByText(/恢复的工作区/)`,
  `scripts/atelier-only-smoke.mjs:149:74`, run `52650905678`, head `3a5badf`),
  and one run on this host failed at the restore wait (pre-merge head
  `3aade97`). Not reproduced here: ten consecutive runs of the create step on
  chromium took 198–222 ms and all passed. The reason is Unknown; what the
  wait covers is visible in the source — `src/next/workspace-tools.mjs`
  answers a create or an import by reloading the page (`location.reload()`),
  so the wait spans that reload, the boot behind it, the dynamic
  `import('./settings.mjs')` and the panel's four requests (`workspaces`,
  `members`, `sessions`, `audit`), and the gate prints no page state when it
  times out. No timeout was raised and no step was changed.

- `AERION_ENGINE=chromium node scripts/keyboard-journey.mjs` — rc=0,
  `PASS (2 runs: chromium:zh, chromium:en; 0 skipped: none)`. A keyboard-only
  traveller completes flight (home composer) → brief (plan review) → select
  (decision option cards) → review (comparison table and its gate). Two gate
  defects were found and fixed inside the gate script: confirming the plan
  leaves the home view, so the journey now follows the job card's timeline
  link to `#/explore` before waiting for the decision; and the script's own
  `/api/research` recheck now takes the session token from `GET /api/session`
  the way the browser does. The comparison section sits earlier in the tab
  order than the candidate cards (`src/next/decisions.mjs`, `renderComparison`
  before the card loop), so from an open candidate the walk to it is
  Shift+Tab; every stop asserts the visible focus ring. The journey mapping
  is signed off by Chief acting for Owner, 2026-12-30
  (https://github.com/HugoXK/aerion/pull/355#issuecomment-8205258218).
- `AERION_ENGINE=chromium node scripts/a11y.mjs --routes today,flights,atlas,hangar,capture,explore,passport,favorites,sync,settings`
  — rc=0, `PASS (10 audits: route mode (…) on an isolated atelier node)`.
  The audit is parameterized by base URL and route list; exceptions live in
  the fence below and an exception that never matches is stale and fails the
  gate.
- `AERION_ENGINE=chromium node scripts/atelier-only-smoke.mjs` — rc=0, two
  PASS lines (native-only build, old bookmark, device token lifecycle,
  knowledge, coverage, statements and signed passport exchange; temporary
  workspace creation, exact-name guard, server backup before deletion and
  restore into a new workspace). Honesty note: one earlier run on the
  pre-merge head `3aade97` failed at the restore wait (12 s timeout,
  `scripts/atelier-only-smoke.mjs:149`, `.tmp/g3-atelier-only.log` — not
  committed); the reason is Unknown. The commits the merge brought in
  touch none of that step, so the merge is not claimed as the fix, and no
  port/listener snapshot was taken before the failing run;
  `scripts/atelier-node.mjs` picks a free port per node (`freePort()`), so
  the gate never binds a fixed port.
- `AERION_ENGINE=chromium node scripts/capture-smoke.mjs` — rc=0,
  `PASS text to editable saved flight, image, PDF, removal, handle, native routes`.
- `AERION_ENGINE=chromium node scripts/route-planner-smoke.mjs` — rc=0,
  `PASS planner: nonstop, transfers, compare, reset, validation, open destination at 390px`.
- `AERION_ENGINE=chromium node scripts/memory-smoke.mjs` — rc=0,
  `PASS memory: save, reload, edit, export, applied origin, one-run bypass, delete`.
- Gate hygiene, measured: the no-engine failure path prints nothing on
  stdout (`AERION_ENGINE=firefox … > stdout.log 2> stderr.log` → rc=1,
  stdout 0 lines, stderr 2 lines: the skip line and
  `keyboard-journey: FAIL (no engine ran: firefox)`); failures exit via
  `process.exitCode` so the node child is closed, and a full run leaves no
  orphan `aerion-atelier-gate-*` process.

WebKit, the same six steps — they had never run on WebKit in CI before this
head, because the job stopped at its first step:

- `AERION_ENGINE=webkit node scripts/atelier-only-smoke.mjs`,
  `capture-smoke.mjs`, `route-planner-smoke.mjs` and `memory-smoke.mjs` —
  rc=0 each, the same PASS lines as chromium.
- `AERION_ENGINE=webkit node scripts/a11y.mjs --routes …` — rc=0 after the
  select fix below; before it the run failed with
  `route:hangar: target-size: <select> is 111×23`.
- `AERION_ENGINE=webkit node scripts/keyboard-journey.mjs` — rc=1 on this
  host: `webkit:zh draft plan stop 3: focus is on the document body after a
  keyboard step`. Measured cause, and not a product defect: on this host's
  WebKit a plain Tab reaches text fields, `summary` and elements with an
  explicit `tabindex="0"`, and skips a plain `<button>` and `<a href>`;
  Option+Tab reaches them, and chromium reaches them with plain Tab. The gate
  walks with plain Tab only, so the journey's first button (生成计划草稿) is
  out of reach on macOS WebKit with the platform's default keyboard
  navigation, and CI's Linux WebKit passes the same journey (below). Nothing
  was changed to make this pass: whether the gate should use the platform's
  full-keyboard-access modifier on WebKit, or the product should force these
  controls into the plain-Tab order, is a maintainer decision that only
  concerns macOS WebKit and Safari travellers.

Two fixes this merge adds, measured on WebKit and neutral on chromium:

- `scripts/capture-smoke.mjs` and `scripts/memory-smoke.mjs` wait for
  `networkidle` before their `page.reload()`. A navigation that aborts an
  in-flight boot fetch is a page error on WebKit (`Fetch API cannot load
  …/api/session due to access control checks.`, raised 20–30 ms after the
  reload), and both gates assert zero page errors. Measured on this host's
  WebKit: with the parent commit's scripts `capture-smoke` passed 1 of 3 runs
  and `memory-smoke` 0 of 3, every failure being that page error; at this head
  `memory-smoke` passes 6 of 6 and `capture-smoke` 14 of 16, and chromium
  passes 3 of 3 runs of each. The two remaining `capture-smoke` failures were
  not the reload error: the one whose output was kept timed out at the gate's
  first step — `locator.click: Timeout 10000ms exceeded` waiting for
  `getByRole('button', { name: '智能填表', exact: true })` to be visible,
  enabled and stable, `scripts/capture-smoke.mjs:33:14`, which is before the
  reload — and 20 further runs of exactly those first steps all clicked in
  847–873 ms, so its cause is Unknown; the other run printed neither an
  assertion error nor that page error (its output was not kept), so it was a
  timeout or another thrown error, and its cause is Unknown too.
  No assertion was relaxed.
- `src/next/shell.css` gives `select` an explicit `height: 40px`. WebKit
  paints a native menulist at its theme metrics and ignores the author
  padding, `min-height` and `border-radius`, so the hangar's 收藏维度 select
  rendered 23px tall and failed the gate's 24×24 target size: measured
  111×23 → 111×40 on WebKit, and chromium stays at 126×40. A `min-height`
  floor cannot fix this (WebKit ignores it on the native control too), so the
  44px `min-height` floors elsewhere in the shell do not apply on WebKit.

What CI measured on this head (`4b54044`), from the two runs the push started:

- `pull_request` run `52681141697` — `container`, `browser (chromium)`,
  `browser (firefox)`, `browser (webkit)` and `verification` all green. WebKit's
  six steps pass on CI's `ubuntu-24.04` WebKit, `keyboard-journey` and the
  10-route `a11y` audit included, so the Tab limitation above is this host's
  macOS WebKit and not WebKit's.
- `push` run `52681134669` — `browser (webkit)`, `browser (firefox)`,
  `container` and `verification` green, `browser (chromium)` red at
  `atelier-only-smoke` (above). Same SHA, same code, different outcome.

Not verified on this host: firefox (not installed; CI's firefox job passed all
six steps in both runs on this head); `keyboard-journey` on WebKit (fails here
for the platform reason above, passes on CI); `npm run test:visual` (times out
waiting for `#metrics .metric` on the retired `classic.html`, identically on
`origin/main`); `npm run test:admin` (flaky here: 2 of 3 runs failed on this
branch and 1 of 3 on `origin/main`, with the same empty support-line
assertion); and real-device baselines on the newest iOS Safari / Android
Chrome (no such device here; the baseline scope is signed off by Chief acting
for Owner, 2026-12-30:
https://github.com/HugoXK/aerion/pull/355#issuecomment-8205258218).

Measured on chromium in an isolated copy with `cp -n`'s no-clobber semantics
(`rsync --ignore-existing src/ dist/`) and the retired `classic.html` in
place, the way `scripts/test-compat.sh` runs them: `npm test` 935 pass / 0
fail; `test:a11y` PASS (84 audits: 2 static pages × 2 themes; 10 Atelier
routes × 4 viewports × 1 theme × 2 locales); `test:perf` PASS with a
first-visit bundle of 201,599 bytes gzip against the 204,800-byte budget
(`origin/main` measures 201,595 bytes on this host); `test:browser`,
`node scripts/next-smoke.mjs`, `test:locale`, `test:workspace`,
`test:tenancy`, `test:sync`, `test:circle`, `test:billing` and `test:pwa` all
rc=0. `npm run test:perf` outside that copy times out on
`#verify-summary[data-ready=true]`, because the build ships no
`dist/classic.html`.

```a11y-exceptions
# The documented accessibility exception list (#161). Format:
#   scope | rule | selector | reason | owner
# scope: all, static (gallery/passport pages) or atelier (next.html app).
# A row that matches no violation in a full run is stale and fails the gate.
# The list is empty by measurement: the 10-route audit above passes with
# no exception needed on 2026-12-30.
```

## Verification: boarding-pass scan in place (#188, 2026-12-28)

Base `115fd70dca464fcee3b0bed8de657323dd0e0350`; head before the fixes below
`aeb132e43128d19dbe99b8f3db2c2130568677ad`; fix commits
`035f4b207885459a7488c5ff13f0f139d0f7f96a` (scroll) and `e290dfc` +
`6f512ffa216474c1894e6264cbee7a6c6125715c` (preview URL, in two steps)
(PR #287).

### Selection-picker scroll regression, found by interleaved contrast

The existing selection-picker journey asserts `selection keeps URL, history,
draft and scroll` — `assert.deepEqual(afterState, beforeState)` at
`scripts/next-smoke.mjs:3539` on both sides. After an image is chosen there,
the head moved the window (`scrollY` 0 -> 439); the base did not.

- Cause: the composer's image pick now opens the home itinerary disclosure
  (`src/next/lounge.mjs` `scanImage` dispatch -> `src/next/main.mjs` ->
  `src/next/capture-preview.mjs` `open()` -> `expand()` -> `restore()`), and
  the restored textarea focus scrolled it into view.
- Fix: that path opens the disclosure quietly — `expand(focus, { quiet })`
  skips the focus restore, focus stays with the composer — while every
  existing open path keeps its behavior.

### Second red point, one run later on the same head

With the disclosure quiet, the same journey's next assertion failed: one
image pick created two object URLs (`assert.equal(afterSelect.created.length,
clickMark.beforeSpy.created.length + 1)`, actual 2 vs expected 1). The
selection's own URL for the composer chip is the first; the scan surface
created a second for the same File.

- Fix (commits `e290dfc` and `6f512ff` together): the scan surface borrows
  the URL the host's selection already holds (`borrowPreviewUrl`) and never
  revokes one it does not own; a pick on the home page creates exactly one
  URL and replacement revokes it once, through the selection. Where no URL
  can be borrowed — the Capture page has no selection — the surface creates
  exactly one URL of its own for its local preview and revokes it on image
  replacement, removal and dispose.

Interleaved contrast, one run per checkout with a fresh build, stopped early
by ruling after four runs:

| run | window (UTC) | rc | load1 | PASS lines | red point |
| --- | --- | --- | --- | --- | --- |
| base 1 | 00:37:13 -> 00:41:42 | 0 | 1.31 | 32 | none |
| head 1 | 00:42:22 -> 00:45:56 | 1 | 1.20 | 23 | `:3539`, `scrollY` 439 vs 0 |
| base 2 | 00:46:37 -> 00:51:07 | 0 | 1.64 | 32 | none |
| head 2 | 00:51:48 -> 00:55:24 | 1 | 1.62 | 23 | `:3539`, `scrollY` 439 vs 0 |

Fact, recorded without cause or classification: on the same `aeb132e`, the
red point moved between runs — the two single runs before the contrast
(00:12:15 -> 00:13:21 and 00:13:35 -> 00:14:42, both rc 1) failed at the
globe pixel assertion below, while both contrast failures failed at `:3539`.

### Globe pixel assertion, record without a new contrast

`assert.ok(before === (await pixels()))` — head
`scripts/next-smoke.mjs:5509/:5515/:5521`, base `:5384/:5390/:5396`. No
contrast was run for it in this change. The evidence on record:

- 2026-12-27, PR #280: an interleaved contrast on main `77d73ff3` failed this
  assertion in 2 of 5 base runs (`:5395` on that checkout); the section is
  unchanged since.
- Neither `aeb132e` nor the fix commits changes that section.
- In this round's contrast, base `115fd70` passed it in 2 of 2 runs.
- On `aeb132e`, the two single runs named above failed at `:5521`
  (actual false / expected true).
- The final head's run of this gate is recorded in the PR #287 body.

### Zero page-error gate

Reaching `assert.deepEqual(errors, [])` — head
`scripts/next-smoke.mjs:6287`, base `:6150` — proves the two new journeys of
this change both ran: they are invoked before that gate.

## Quick entry and Web Share Target (#110)

Run the share-target unit tests and the PWA gate. In an installed app the Record shortcut should open
the native flight editor. Share text while offline with a cached static
shell. Confirm it opens in Capture without a write or classic redirect.
Verify a reader cannot import it and no shared content enters a cache.
Offline replay for server-backed archives remains out of scope.

## Verification: the audit trail's actor, target, outcome and request id (#371, 2026-12-30)

Before this change the workspace audit table was `audit(id, event, created)` and
the control database's `audit(id, workspace_id, member_id, action, detail,
created)`: neither named an actor, a target, an outcome or a request; an attempt
that did not happen left no row; nothing deleted or exported a row; and the share
paths wrote none. Both tables now carry the same additive columns behind one
vocabulary (`server/audit.py`), a refusal or a failure is recorded after the
transaction it failed in rolled back, `GET /api/audit` pages with a cursor,
`GET /api/audit/export` answers one bounded attachment, and retention defaults to
deleting nothing. Measured on macOS 15.7.3 with Node 22.23.2, Python 3.9.13 and
Chromium 145.0.7632.6 (Playwright 1.58.2), on `feat/audit-trail` on top of
`origin/main` (`cb6be5c`); no file under `src/`, `scripts/` or `test/` changed.

| Command | Result |
|---|---|
| `npm test` | 905 tests, 905 pass, 0 fail (11.1 s) |
| `npm run test:service` | 870 tests OK (123.4 s) |
| `npm run build` | exit 0, `dist/` 98 files |
| `npm run schema:check` | `generated files match schema v8` |
| `npm run parity:check` | 47 capabilities on 14 classic pages, 17 retained gaps, 0 classic exits mapped |
| `npm run secrets:check` | 1846 tracked files, no credential patterns |
| `npm run drill:restore` | `ok: true`, mode `0600`, one recovery file |
| `npm audit --omit=dev` | 0 vulnerabilities |
| `python3 -m unittest test_audit` in `server/` | 38 tests OK (4.2 s); the module is new |
| `npm run test:browser` | PASS: empty start, CRUD, persistence, discovery, missions, public export, widget, mobile layout, first run, zero page errors |
| `npm run test:workspace` | PASS: onboarding, catalogue detail, queued research, report, candidate selection, evidence persistence, coverage matrix, BTS observations, scheduled runtime history and pause, authentication, sync panel collections/export, mobile |
| `npm run test:tenancy` | PASS: claim, HttpOnly cookie, workspace isolation, roles, invite and session revocation, ownership transfer, audit, export-on-delete, owner re-entry, loopback-only gate, cross-site refusal, GitHub start redirect and state gate, hosted claim with a bootstrap token, open sign-up gate and workspace caps, native Settings |
| `npm run test:admin` | PASS: token-only routes, memory-only token, metadata only, suspend and resume, export-before-delete, audit, health panel, support links, phone layout, no-console node, non-node origin, suspended gate, server-error line, report queue read on demand, a traveller report with a receipt |

How the four browser gates were run: on this base `npm run test:browser` and
`npm run test:workspace` open `/classic.html`, which the build no longer emits, so
they need the isolated copy `scripts/test-compat.sh` makes. That script cannot run
on this host: `cp -rn src/. dist/` (line 10) exits 1 under `set -eu`, because BSD
`cp` returns 1 when `-n` makes it skip a file that already exists (measured in a
temporary directory: `cp -n` exit 1, `cp -R` exit 0; `sh -x
scripts/test-compat.sh browser` stops at that line and writes nothing else). The
same steps were therefore run by hand — `tar` the tree into a temporary
directory, `cp -R src/. dist/`, `cp
test/fixtures/retired/workspace.html.txt dist/classic.html` — and all four suites
passed there. The Linux behaviour of `cp -n` was not measured on this host. Both
facts are recorded on issue #356; this change does not touch the harness.

What the new tests measure, against the acceptance criteria of #371:

- **The vocabulary** (6 tests): an actor and a target come from a closed
  vocabulary; a value shaped like a token (`aer1…`, `bootstrap-…`) is refused
  whole and never truncated; a `detail` is allow-listed, scalar and bounded; an
  outcome names the error's code and never its message; the request context
  names one actor and is cleared; one thread's context never reaches another.
- **Retention** (5): the default policy deletes nothing; a prune keeps the newest
  rows and reports what it deleted; an age bound deletes what is older than it;
  only the audit table is pruned; the environment refuses a value it cannot use.
- **The control database** (9): a row names its actor, target, outcome and
  request; a row the node cannot attribute names nobody; an old control database
  gains the columns and keeps its rows; a refused operator action is recorded and
  names no workspace the node cannot serve; a refused deletion writes no export
  and names the workspace it refused; a page walks back with a cursor and refuses
  what is not a whole number; the export is bounded and says when it is not
  whole; a refusal cannot grow the table without bound; retention keeps the
  newest rows.
- **A workspace** (6): an old workspace database gains the columns and keeps its
  rows; a save that was refused is recorded after the rollback; a row never
  carries a token, a note or a leg; a refusal cannot grow the table without
  bound; a prune keeps the newest rows and records what is still kept; the default
  policy writes no retention stamp.
- **The acceptance guards** (3): metric 1 reads what happened and not what was
  refused; a database without the outcome column still reads; a pruned window
  answers `unknown` and never `not_activated`.
- **A real node on loopback** (7): a row names the request and the member who
  acted; the page walks back to the first row and refuses a bad limit or cursor;
  the export answers the same rows and says when it is not whole; a refused role
  is recorded and an unauthenticated caller writes nothing; a refused operator
  action is recorded without inventing a workspace; the history-deletion row
  names the actor, the target and the request; a refused history deletion is
  recorded and leaves no history row.
- **The share paths** (2): a share is recorded when it is created, imported and
  revoked — the row names the id the node itself issued, a replay is recorded as
  the action it was, and no row carries a flight, a note or a share document; a
  share the node refused is recorded as `denied` with the error's code, names
  only what was attempted, and leaves the ledger and the share list untouched.

Not run: the container job (no Docker daemon on this host), `npm run test:visual`,
`npm run test:a11y` and `npm run test:perf` (this change touches no CSS, no
markup and no baseline, so the first-visit bundle was not re-measured), and
anything on a hosted node (not reachable from here). CI runs the whole list on
`ubuntu-24.04` with Python 3.11; this host has Python 3.9.13, and the new module
uses no syntax newer than that. `AERION_AUDIT_MAX_ROWS` and
`AERION_AUDIT_MAX_AGE_DAYS` default to `0`, which deletes nothing, and an export
carries ids only: both are maintainer decisions this change does not take.

## Verification: the pending sign-in state in the control database (#380, 2026-12-30)

Before this change the pending OAuth state of the GitHub flow lived in process
memory (`server/github_auth.py`), so a node had to be one process and a restart
stranded every sign-in in flight, and one nonce cookie with a fixed name meant
that only the last tab of a browser could finish. The state now lives in one new
additive table of the control database (`server/oauth_state.py`), the nonce
cookie is named for a digest of its state, and `server/github_auth.py` keeps its
in-memory store for a node without a control database. Measured on macOS 15.7.3
with Node 22.23.2 and Python 3.9.13, on `feat/durable-oauth-state` on top of
`origin/main` (`e17c954`); no file under `src/` changed.

| Command | Result |
|---|---|
| `python3 -m unittest test_github_auth test_github_routes test_oauth_state` in `server/` | 65 tests OK (15.2 s) |
| `python3 -m unittest test_oauth_state` in `server/` | 16 tests OK (0.1 s); the module is new |
| `npm run test:service` | 893 tests OK (127.6 s) |
| `npm test` | 912 tests, 912 pass, 0 fail (14.3 s) |
| `npm run build` | exit 0, `dist/` 100 files |
| `npm run schema:check` | `generated files match schema v8` |
| `node --check scripts/tenancy-smoke.mjs` | exit 0 — the file parses; the gate itself was not run |

The nonce cookie name is computed in two languages, so the two were compared:
Node (`createHash('sha256')`) and Python
(`github_auth.nonce_cookie_name`) both answer
`aerion_oauth_e4714a4a05e9efb275171aeb4ebadd11` for one sample state.

What the new tests measure, against the acceptance criteria of #380:

- **Single use** (5): a state is consumed exactly once; another browser's nonce
  is refused and destroys the state; the record carries the flow's fields and
  no nonce; an unknown, empty, non-string or forged state leaves the real one
  pending; a discarded state is gone.
- **Processes** (3, plus 2 route tests): a second connection to the same
  database — its own page cache and locks, which is what a second process looks
  like to SQLite — consumes what the first issued; a state still completes after
  the issuing connection is closed and a new one is opened; two connections
  racing for one state cannot both win it; and through the routes, a node that
  was stopped and a node that runs at the same time both finish a sign-in the
  other started, while a replay is refused.
- **Expiry** (3): a state inside its TTL completes and one past it is refused
  and deleted; three expired rows are deleted by a sweep and the next issue
  stores one row; a row carries its own deadline, so a process with a ten times
  longer TTL still refuses what the issuing process said had expired.
- **Bounds** (3): a client holds at most `owner_capacity` states and a third
  attempt raises `too_many_pending` (429) without storing a row; at the
  node-wide cap the oldest state loses its place; a refused attempt does not
  undo the sweep that ran before it — the expired row went and the refusal
  stored nothing.
- **What is stored** (2): the database bytes hold neither the state, the nonce
  nor the cookie name, and hold the SHA-256 digests of the first two and the
  verifier in the clear; an old control database gains exactly one table, keeps
  its audit rows and gains no audit row for a pending sign-in.
- **Two tabs** (1): two starts from one browser keep two nonce cookies under two
  names, both callbacks succeed, and a third attempt cannot finish with another
  tab's nonce.
- **What did not change** (existing tests, unchanged, passing): the per-IP limit
  of 20 requests a minute and the `too_many_pending` answer
  (`HostedFlowTests.test_the_limits_count_the_forwarded_client`), and the
  invariant that neither the state, the nonce nor a token reaches the browser,
  the log or the control database
  (`HostedSignUpTests.test_nothing_secret_reaches_the_browser_the_log_or_the_database`).

Not run: every browser gate. `npm run test:tenancy` asserts the nonce cookie and
its file was updated for the new name, so that gate is unverified here and only
its syntax was checked; `npm run test:browser`, `test:workspace`, `test:admin`,
`test:pwa`, `test:a11y`, `test:visual`, `test:perf`, `test:sync`, `test:circle`,
`test:billing`, `test:locale` and the other `scripts/*-smoke.mjs` gates were not
run. The container job (no Docker daemon on this host) and anything on a hosted
node were not run either. CI runs the whole list on `ubuntu-24.04` with Python
3.11; this host has Python 3.9.13, and the new module uses no syntax newer than
that. `origin/main` has moved on since this branch was cut: it was `a9e3caa` when
this section was written and `89c515a` when the work finished. The branch was not
rebased and nothing here was measured against those commits.

## Verification: operator credentials at rest, scoped, expiring and recorded (#381, 2026-12-30)

What changed and what was measured on `feat/operator-credentials` on top of
`e17c954`, on macOS with Node 22.23.2 and Python 3.9.13. CI runs Python 3.11;
the new module uses no syntax newer than 3.9.

| Check | Result |
| --- | --- |
| `python3 -m unittest test_operator_credentials test_admin_routes test_reports test_audit test_metrics test_hosted_ops` in `server/` | 140 tests OK (40.2 s) |
| `npm run test:service` | 903 tests OK (125.3 s) |
| `npm test` | 912 tests, 912 pass, 0 fail (11.4 s) |
| `npm run schema:check` | `schema:check: generated files match schema v8` |
| `npm run build` | not run: no file under `src/` or `scripts/` changed |

The new tests are `server/test_operator_credentials.py` (20 tests: the record,
the scope vocabulary, the route-to-scope table, the token-file grammar and the
lockout counter) and `CredentialTests` in `server/test_admin_routes.py` (9
tests against a real node on loopback). Against the acceptance criteria of
#381:

- **At rest.** The node writes a SHA-256 digest, a label and the moments of the
  credential's life; every value of every control table, every byte of every
  file the node wrote, every log line and the answer it returned were read back
  and hold no secret. A plaintext token file and `AERION_ADMIN_TOKEN` still
  bootstrap a working credential on a node that never wrote a record about it.
- **The four refusals.** Unknown is `401 admin_unauthorized`, expired is `401
  admin_expired`, revoked is `401 admin_revoked`, out of scope is `403
  admin_forbidden`. Each writes one audit row; the last three name the
  credential as actor and the first names nobody.
- **Rotation.** The overlap keeps both secrets working and the retired one
  stops on the next request; a rotation in place records the new secret and
  revokes the old one with reason `rotated`.
- **Lockout.** A run that reaches the threshold closes the console with `429
  admin_locked_out` and `Retry-After`, refuses the right credential too, counts
  no failure while it lasts and recovers when the cooldown elapses. With the
  variable unset the threshold only counts, as it did before.
- **One row per request.** Seven operator requests — two reads, an unserved
  path, an unknown credential, an out-of-scope credential, a scoped read and a
  refused suspension — wrote exactly one audit row each.
- **The record.** Creation, revocation, rotation and expiry each write one row,
  once; a revoked secret stays revoked when its line comes back; an expiry is
  fixed at creation and recorded once; every route the node serves has a scope
  the node names, and a route it does not serve has none.

Two existing assertions changed because the node now records operator reads:
`server/test_reports.py` selects the two triage rows from a larger answer, and
`server/test_hosted_ops.py` compares the overview's byte count with
`assertGreaterEqual` instead of equality, because the control database holds one
audit row more by the time the overview is answered.

Not run: every browser gate (this change touches no page, no stylesheet and no
bundle), `npm run drill:restore` and the container job (no Docker daemon on this
host), and anything on a hosted node (not reachable from here). The digest is
SHA-256 without a salt or a work factor: that is a limit of this change, not a
measurement.

## Verification: rate limits that survive a restart, count per workspace and say when to retry (#383, 2026-12-30)

Before this change every budget was counted in the memory of the process that
served the request (`net_guard.RateLimiter`): a restart forgot a window that was
already spent, two processes that open the same control database each started
with a full budget, and a refusal answered a bare `429` that said nothing about
when to try again (`grep -rni "retry.after" server/` matched nothing). The
budgets are now counted in a new additive table of the control database,
`rate_limit_hits` (`server/rate_limits.py`), in two dimensions — the client
address as a SHA-256 digest, and the workspace id the node made — and in seven
route classes. A refusal answers `429` with `Retry-After` and a body naming the
dimension and the budget class and nothing else. The three budgets the node
already had keep their numbers (240 per 60 s node-wide per address, 20 per 60 s
sign-in, 60 per 60 s operator); every budget this change adds ships at `0`
requests, which counts nothing and writes nothing, because its number is a
maintainer decision. Measured on macOS 15.7.3 with Node 22.23.2 and Python
3.9.13, on `feat/workspace-rate-limits` on top of `e17c954`; `origin/main` has
since moved to `89c515a` and this branch has not been rebased. No file under
`src/`, `scripts/` or `test/` changed, so `npm run build` was not run and no
browser gate was run.

| Command | Result |
|---|---|
| `npm test` | 912 tests, 912 pass, 0 fail (10.4 s) |
| `npm run test:service` | 902 tests OK (116.6 s); 874 before this change |
| `npm run schema:check` | `generated files match schema v8` |
| `npm run secrets:check` | 1854 tracked files, no credential patterns found |
| `node --test test/hosted-deploy.test.mjs` | 6 tests, 6 pass, 0 fail |
| `python3 -m unittest test_rate_limits` in `server/` | 28 tests OK (2.9 s); the module is new |
| `python3 -m unittest test_rate_limits test_net_guard test_metrics test_ops test_admin_routes test_github_routes test_reports test_service test_tenancy test_audit test_hosted_ops` in `server/` | 332 tests OK (64.1 s) |

What the new tests measure, against the acceptance criteria of #383:

- **The boundary** (7): exactly at the limit is allowed and one over is refused;
  the window slides out one hit at a time, including 59.999 s after the oldest
  hit and at exactly one window; `Retry-After` counts down to the oldest hit
  (60, 50, 1); a permissive budget writes no row in 2000 spends; two workspaces
  and two addresses do not share one budget; the expired rows of a key nobody
  touches again are swept; the table may be created again and every statement
  in it is `IF NOT EXISTS`.
- **A restart** (3 in the store, 1 on a real service): a second store on the
  same control database sees the spent window and the window still ends when it
  would have ended; two connections cannot both spend one budget; a second
  process — a real `subprocess` — is allowed exactly the one request the first
  process had left; and a real service on loopback, stopped and started again on
  the same database, still answers `429` for the window spent before the
  restart.
- **The refusal** (3 in the store, 3 on a real node): the body is
  `{"error","code","dimension","budget","retryAfter"}` and the header is
  `Retry-After` for all seven budget classes, and the body names neither the
  subject it counted nor a path; an address is stored as a 64-character digest
  and never as itself; a workspace is counted by the id the node made. On a real
  node the refusal carries `Cache-Control: no-store`, names no path, no token
  and no workspace, and wrote no row; the workspace dimension refuses with
  `dimension: workspace`; and the sign-in tier stays a `302` to
  `/?github_error=rate_limited` and gains `Retry-After`.
- **The configuration** (4 and 1 start-up refusal): a budget is read from
  `AERION_RATE_LIMIT_<DIMENSION>_<BUDGET>`; an empty value keeps the default;
  eight values the node cannot use are refused; a name the node does not have
  is not read; and a value the node cannot use stops `serve()` before the
  database is opened, leaving an empty directory behind.
- **The defaults** (4): the three budgets the node already had keep their
  numbers; every budget this change adds is `0` requests over 60 s; there is no
  workspace budget for a route without a workspace; and a node without a
  control database keeps its counters in the process.
- **The route classes** (2): each path belongs to exactly one class, and a
  caller cannot choose a cheaper one — a query string, a `..` segment or an
  offered pairing token does not move a request into another class.

Measured costs and limits:

- An enforced budget writes one row per allowed request. A burst of 200 allowed
  spends on one key wrote 1 882 840 bytes into the control database's files
  (9 414 bytes a spend, write-ahead log frames included) and took 0.146 ms a
  spend.
- The table does not grow without bound: 5 000 allowed spends over 1 500 s of an
  injected clock held 200 rows at the peak and at the end, and the database's
  files 4 243 080 bytes at the peak and at the end.
- A spend that cannot take the control database's write lock within that
  connection's busy timeout raises `sqlite3.OperationalError: database is
  locked` after 5.43 s, which the node answers as its generic `500`; the same
  spend succeeded 1.0 ms after the lock was released. The node does not turn a
  lock it could not take into a refusal, because the budget's state is then
  unknown.
- A node without the identity layer has no control database, so its budgets are
  counted in the process and a restart clears them; every budget is still
  enforced.
- An address digest is not a secret: anyone who can read the control database
  can recover an IPv4 address from it by enumerating the address space.

Not run: `npm run build` (nothing under `src/` or `scripts/` changed), every
browser gate (`test:browser`, `test:workspace`, `test:tenancy`, `test:admin`,
`test:pwa`, `test:a11y`, `test:visual`, `test:perf`, `test:sync`, `test:circle`,
`test:billing`, `test:locale` and the smoke scripts — this change touches no
page, no stylesheet and no script), `npm run drill:restore`, `npm run
parity:check`, `npm audit --omit=dev`, the container job (no Docker daemon on
this host) and anything on a hosted node (not reachable from here). CI runs the
whole list on `ubuntu-24.04` with Python 3.11; this host has Python 3.9.13 and
the new module uses no syntax newer than that. One existing assertion changed:
`server/test_hosted_ops.py` compared the metrics route's storage bytes with the
overview's to the byte, and a request now writes rate-limit rows between those
two answers, so it asserts that the difference is bounded by 64 KiB instead of
being zero; the difference measured 96, 16 480 and 24 720 bytes in three runs.
