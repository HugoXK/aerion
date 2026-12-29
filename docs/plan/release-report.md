# Release report — v1.2.0

| Field | Value |
|---|---|
| Release | `v1.2.0` |
| Type | Official release (the first non-beta), local-first with an operator-runnable hosted mode |
| Date | 2026-12-21 |
| Published | 2026-12-29 — the tag and the GitHub release were created eight days after the merge |
| Branch | `release/v1.2.0` |
| Tag | `v1.2.0`, annotated, on merge commit `c8cba2d` of the release pull request |
| Previous release | `v1.1.0-beta.1` (2026-12-12), superseded — never promoted to `v1.1.0` |
| Release notes | [`CHANGELOG.md`](../../CHANGELOG.md) |
| Decision | [ADR-0033](../adr/0033-official-release-v1-2-0.md) — the maintainer decided on 2026-12-21 to release officially now instead of iterating betas |

The evidence below was produced on the release branch. The tagged tree differs
from it by #256, #257 and #258 (see §2), so the interface budgets were
measured again on the tag; every command is reproducible from a checkout. The
release pull request merged only when CI was green on its head; its checks
run on Ubuntu 24.04 with Node 22 and Python 3.11.

## 1. What this release is

Aerion is a local-first aviation experience archive: it records flown legs,
draws an estimated atlas, keeps a collection with an explicit denominator,
verifies claims against pinned open data, and exchanges signed passports
between friends. It is not a live flight tracker, a booking engine, or a
service the project operates.

`v1.2.0` supersedes `v1.1.0-beta.1` with: a second interface generation (the
Atelier shell served at `/`, with the classic document retained behind
registered exits), a hosted node an operator can run behind a public origin
(GitHub sign-in, tenants, operator console, launch kit), a verification stack
(engine, workbench, workflow runtime, evaluations), leg attachments, personal
memory, and the archive schema moving v3 → v8. The version is a minor bump:
new capability, nothing a beta user had is removed, older archives migrate
forward.

## 2. Shipped capabilities

| Capability | State | Boundary |
|---|---|---|
| Atelier shell | Shipped | Native routes at `/`; leg editing, attachments, imports and sync stay behind registered classic exits, recorded by the parity and action ledgers |
| Flight journal (classic) | Shipped | Validated CRUD, status semantics, leg times, CSV/JSON exchange, attachments (25 MB cap) |
| Atlas | Shipped | Great-circle estimates, personal layers, observed overlay; not a flown track |
| Catalogue | Shipped | 34 variants (30 included), 27 airlines (26 included), 16 families; four states with stated denominators |
| Verification | Shipped | Engine + workbench + workflow runtime; identity before facts, review before admission |
| Research | Shipped | Durable runs, fencing, scheduled briefs; deterministic executor, no LLM agent |
| Personal memory | Shipped | Archive schema v8; traveller's authorised store, synced and backed up |
| Passport | Shipped | Signed v4 (Ed25519, pinning, rotation, revocation); v3 documents still accepted |
| Circle | Shipped locally | Signed passports, follows, shared logbooks, twins, moderation; JSON files, no DMs |
| Device sync | Shipped locally | Append-only bundles, field-level merge, tombstones, pairing tokens |
| Local identity | Shipped behind `--tenancy` | Workspaces, roles, invites, audit, export-then-delete; not authentication |
| Cloud accounting | Shipped | Quotas, unpriced invoices, reconciliation; no payment processor |
| Hosted node | Shipped, not operated by the project | GitHub OAuth (two-host egress allow-list), tenants, operator console, launch kit |
| Offline shell | Shipped | Cached interface v47; read-only single-user mirror; no offline write queue |

Three pull requests merged into `main` after the release branch was cut and
before the release merge, so `v1.2.0` contains them although this table was
written before them: #256 (Atelier scenes recover missing backdrops), #257
(local-only voice input and transcript review in Home and Capture) and #258
(microphone clips recorded, reviewed and downloaded). They moved the interface
cache to `aerion-shell-v47` and the first visit from 144.7 to 149.8 KB gzip.

## 3. Verification evidence

Environment of the local run: macOS 15.7.3, arm64, Node 22.23.2,
Python 3.9.13, Chromium 145.0.7632.6 (Playwright 1.58.2). CI runs the same
commands on Ubuntu 24.04 with Node 22 and Python 3.11, plus the container job
(image build, readiness probe, restore drill, hosted boot, backup/verify/
restore, private-log scan).

The gate results for this release are recorded in `docs/VERIFY.md` and in the
release pull request, with commands and exit codes. The verification job's
step list: `schema:check`, `parity:check`, `action-ledger:check`,
`taxonomy:check`, `data:check`, `observations:verify` + `check`,
`entities:verify` + `check`, `registry:check`, `tokens:check`, `brand:check`,
`secrets:check`, `bench:check`, `agent:eval:check`, `aviation:eval:check`,
`plan:eval:check`, `verify:eval:check`, `test:bench`, `test:service`,
`drill:restore`, the three hosted self-tests, `npm test`, `build`,
`test:a11y`, `test:visual`, `test:perf`, `test:browser`, `next-smoke`,
`test:locale`, `test:workspace`, `test:tenancy`, `test:admin`, `test:sync`,
`test:circle`, `test:billing`, `test:pwa` and `npm audit --omit=dev`.

### Data inventory

| Dataset | Version | Size | Licence |
|---|---|---|---|
| OurAirports airports | `2026.12.10` | 9,054 IATA-coded, non-closed airports | Public domain |
| BTS T-100 International Segment | `2026-09` | 12 months (2025-10 … 2026-09), 110,494 route-month rows | Public domain |
| Wikidata entity extract | `2026.12.11` | entity identity for reported names | CC0 |
| Entity registry | `2026.12.1+bts-t100-intl.2026-09` | 136 airline, 47 aircraft-type entities | Project data from pinned sources |
| Taxonomy | `2026.12.1` | 34 variants (30 included), 27 airlines (26 included), 16 families | Project data |
| Entity art pack | generated | 605 assets: 593 airline marks, 12 manufacturer profiles | Per-asset licence notes in `assets/manifest.json` |

The 12-month pack totals 110,494 rows, 1,790,657 performed departures,
310,710,231 seats, 252,742,896 passengers, 95,883 mapped equipment rows
(86.8%). These are historical report values, not current schedules.

### Interface budgets

Measured on the release branch (`.tmp/gates-release/test-perf.log`):

- First visit: 45 files, 476.2 KB raw → 144.7 KB gzip against the 200 KB
  budget; FCP 52 ms; 263 DOM nodes; 42.6 MB heap.
- On-demand modules: 70 files, 996.1 KB raw → 293.4 KB gzip (printed, not
  charged); everything 438.1 KB gzip.
- Service worker cache: `aerion-shell-v44`; the previous cache is deleted on
  activate; `/api/*` and operator pages are never cached.

Measured again on the tagged tree `c8cba2d` (`.tmp/tagcheck/test-perf.log`,
2026-12-29) — the numbers `v1.2.0` ships:

- First visit: 47 files, 489.7 KB raw → 149.8 KB gzip against the 200 KB
  budget; FCP 120 ms; atlas build (5k) 80 ms; 263 DOM nodes; 42.6 MB heap.
- On-demand modules: 70 files, 996.1 KB raw → 293.4 KB gzip; everything
  443.3 KB gzip.
- Service worker cache: `aerion-shell-v47`.

### Archive migration

Schema v3 → v8 on load, each step declared in
[`docs/MIGRATIONS.md`](../MIGRATIONS.md). The SQLite `schema_version` row is
authoritative; a database written by a newer build is refused before it can be
modified; a pre-migration copy is written before boot migrations run, and
`/readyz` stays 503 until they finish.

## 4. Release gate

- [x] The maintainer decided the release (ADR-0033, 2026-12-21): official
      version now, no further beta iteration.
- [x] CI green on the release head, including a11y, visual, perf, browser,
      workspace, tenancy, admin, sync, circle, billing, pwa and the container
      job; the pull request merges only on green.
- [x] The changelog, both READMEs, the roadmap and every current document name
      `v1.2.0`; the beta label is gone from the version, badges and status
      lines.
- [x] Archive migrations forward (v3 → v8) with rollback guidance below.
- [x] Every `unknown`, `not covered` and deferred capability is listed under
      Known limitations.
- [x] No known fabricated-claim path; the evaluations keep a `fabricator`
      baseline that must lose.
- [ ] Two-reviewer human evidence precision and inter-annotator agreement
      (**not done**). Recorded as open; per ADR-0033 this no longer gates the
      version number, and this release does not claim it passed.
- [ ] Production review of [#4](https://github.com/HugoXK/aerion/issues/4)
      (**not done**; same status as above).

## 5. Known limitations

- **No live schedule, fare, seat availability, booking or current operating
  aircraft.** Every such value is `unknown` by design. The observed pack is
  U.S.-touching T-100 data; foreign-to-foreign routes stay `unknown`.
- **The #4 admission items are open** (see the gate above); the "official"
  label is a release decision, not a claim of completed human adjudication.
- **The hosted node is implemented and gated, not operated by the project.**
  The real GitHub sign-in has not been exercised end to end against GitHub
  from this repository — the first live sign-in is the verification step. A
  hosted node must be one process because pending OAuth state is in memory.
  The maintainer's live node runs an older build (shell v41, without the
  native settings and annual routes) pending redeployment; redeploying it is
  an operator step, not part of this release.
- **Atelier has not replaced everything.** Full leg editing, attachments
  management, imports, sync packages, device tokens and GitHub identity
  linking remain behind the registered classic exits; the parity ledger
  records 31 retained classic capabilities at the release head (47 mapped,
  35 classic exits).
- **No offline write queue or background sync.** Offline, a single-user node
  renders its mirrored archive read-only and refuses writes with a stated
  banner; a shared workspace is never mirrored into browser storage.
- **Local identity is a workflow boundary, not authentication.** No password,
  OIDC or passkeys; the optional model endpoint accepts a loopback server
  only and is off by default; no telemetry or paid API.
- **Registry denominators are declared, not complete.** The curated core
  merged with a fixed 12-month T-100 window; entity artwork is
  identification-only (trademarks of their owners); a missing image never
  hides an entity. Cargo-only operators are excluded by policy with reasons
  in the registry's `exclusions`.
- **Known gate flakes, documented, not hidden:** on this macOS host
  `test:visual` reports the eight `atelier:capture` key differences of issue
  #243 (native `BarcodeDetector` visibility) and the browser gate has an
  intermittent scroll assertion flake (issue #216 record); CI runs both gates
  on Linux where the baseline matches.
- **The container image is built and exercised in CI; it is not published to
  a public registry as part of this release.**

## 6. Upgrade and rollback

- Upgrade from `v1.1.0-beta.1`: rebuild or rebuild the image (`aerion:1.2.0`),
  restart, let boot migrations run the archive v3 → v8. A private
  pre-migration database copy is written first; `/readyz` stays 503 until
  the migration finishes.
- Older JSON imports and CSV keep working; the paste channel files reviewed
  proposals instead of rows.
- Rollback: restore the previous image with its matching `/data` volume or
  the pre-migration backup. An older build refuses a newer schema with
  `unsupported_future_version` rather than serving partial data.
- The release is a tag, not a moving branch. To withdraw it, delete the
  release and the tag; the previous tag stays the supported version.

## 7. What this release is for

The loop it verifies on real personal archives: record a real flight, see it
in the atlas, the collection and the annual review; attach the boarding pass
as evidence; verify the claim against pinned sources; publish only an
aggregate, signed passport; and share one leg with a friend who can pin the
key that signed it.
