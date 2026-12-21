<p align="center">
  <img src="brand/logo.svg" alt="Aerion" width="340">
</p>

<h3 align="center">A logbook with a horizon.</h3>

<p align="center">
  The open-source core of a social flight atlas —<br>
  an evidence-first journal, atlas and collection for the people who remember the aircraft.
</p>

<p align="center">
  English | <a href="README.zh.md">简体中文</a>
</p>

<p align="center">
  <a href="https://github.com/HugoXK/aerion/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/HugoXK/aerion/actions/workflows/ci.yml/badge.svg?branch=main"></a>
  <img alt="Node" src="https://img.shields.io/badge/node-%E2%89%A518-339933?logo=node.js&logoColor=white">
  <img alt="Python" src="https://img.shields.io/badge/python-%E2%89%A53.11-3776AB?logo=python&logoColor=white">
  <img alt="Status" src="https://img.shields.io/badge/status-v1.2.0-339933">
  <img alt="Licence" src="https://img.shields.io/badge/licence-Apache--2.0-101613">
</p>

---

> **Status.** `v1.2.0` is the current release and the first official
> (non-beta) one ([ADR-0033](docs/adr/0033-official-release-v1-2-0.md)). Two
> interfaces ship: the native **Atelier** shell served at `/` and the classic
> document at `classic.html`, both bound to one archive (schema v8). The
> journal, atlas, catalogue, verification workbench, coverage console, signed
> passport v4, local identity/workspaces (invite and session revocation,
> ownership transfer), file-based device sync, the local Circle, cloud
> subscription accounting, leg attachments, personal memory, an installable
> offline shell and a hosted node an operator can run — GitHub sign-in,
> tenants, operator console, launch kit in [`deploy/hosted/`](deploy/hosted) —
> are implemented. A service run by the project, hosted replication,
> background sync, hosted discovery and a payment processor are **not**; they
> are specified in [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) and
> scheduled in [`docs/ROADMAP.md`](docs/ROADMAP.md). The two-reviewer
> evidence admission and production review of
> [#4](https://github.com/HugoXK/aerion/issues/4) remain open — the official
> label is a release decision, not a claim they passed.
>
> Aerion runs as a single-user localhost service by default. It does not call a
> paid flight API, does not include live schedules, and does not send telemetry.

## Why Aerion

Airline apps end when the aircraft parks. Aerion starts there.

For the part of aviation that happens after the trip and before the next one:
the routes you have flown, the airports you have touched, the variants you still
want to meet, and the friends whose maps are worth comparing. Every recorded
flight joins a map, a collection and a research queue — and every gap becomes a
place to go next. The local archive is complete today; hosted accounts, a sync
service and the social layer are the next horizon.

- What have I flown, and on which aircraft?
- Which airports, airlines and families are still missing?
- Which unvisited airport is worth researching next?
- What did I learn when I finally flew it?

A great-circle estimate is never dressed up as a schedule, a fare or a confirmed
aircraft. When the evidence is missing, Aerion says **unknown**.

## The product

| Surface | What it does | Boundary |
| --- | --- | --- |
| **Atelier** | Native shell at `/`: flight lounge, next-flight card, globe, composer, explore inspector, capture, annual review, passport and account settings | Leg editing, attachments and imports stay behind registered classic exits; the ledgers record which |
| **Journal** | Validated CRUD, status semantics, leg times as written, year-grouped journey, search, CSV import/export, JSON backup, image/PDF attachments (25 MB cap) | No automatic booking import |
| **Atlas** | Great-circle routes, personal layers, filters, annual metrics, observed-network overlay | Not an actual flown track or navigation data |
| **Catalogue** | 34 variants (30 included), 27 airlines (26 included), 16 families with four states, gaps and exclusions; 136 airline and 47 aircraft registry entities | Curated taxonomy, not a global registry |
| **Verification** | Engine, workbench and workflow runtime: a leg verified against its sources, identity before facts, review before admission | Does not verify live schedules or fares |
| **Research** | Durable runs, checkpoints, fencing, candidates, observed evidence, scheduled briefs, review gate | Deterministic executor; no LLM agent |
| **Memory** | Personal preferences and dated entity facts, synced and backed up with the archive, agent-team router on demand | The traveller's own authorised store, never a profile |
| **Coverage** | Region × capability matrix derived from source manifests | Declared coverage is not completeness |
| **Passport** | Signed v4 profile (device-local Ed25519, explicit pinning, rotation, revocation); v3 documents sealed with a content-consistency hash still accepted; embeddable public page | Publication is manual and reviewed |
| **Circle** | Passport v4, two-sided follows, per-leg shared logbooks, trip reports, flight twins, blocks and moderation queue | Local JSON files; no DMs, no ledger access, no leaderboard |
| **Billing** | Cloud tenant subscription, plan quotas, usage readout, monthly unpriced invoices with reconciliation, loopback model key | Provider-neutral; no payment processor, price or currency yet; self-hosted nodes are not cloud tenants |
| **Access review** | Owner/editor/viewer roles, one-time invites, pending-invite revocation, active-session review and revocation, explicit ownership transfer, bounded audit | Local workflow boundary for one machine; no password, OIDC or hosted identity |
| **App shell** | Installable PWA, cached interface (v44), offline read-only archive for a single-user node, first visit 144.7 KB gzip against a 200 KB budget | No offline write queue or background sync; a shared workspace is never mirrored into the browser |

The loop is deliberately closed: a post-flight review is refused until a real
ledger flight involving the selected airport exists.

```text
Record a real flight
        │
        ▼
Explore the atlas and collection
        │
        ▼
Open a research brief  ──►  compare candidates and sources
        │                              │
        │                              ▼
        │                     select one to investigate
        │                              │
        └──────────────► fly it ◄──────┘
                           │
                           ▼
                  record the actual flight
                           │
                           ▼
                  write the post-flight review
```

## Quick start

Requires **Node 18+** (22 recommended), **Python 3.11+** and npm.

```sh
npm ci
npm run build
npm run workspace
```

Open **http://127.0.0.1:4174** — the Atelier shell. The classic document stays
at `classic.html`. The service binds to loopback and keeps the workspace in
`.aerion/workspace.db`.

To share one machine between several people, start with identity enabled:

```sh
python3 server/service.py --tenancy   # or: AERION_TENANCY=1 npm run workspace
```

The first owner is claimed on loopback; workspaces, roles, one-time invites,
pending-invite and session revocation, ownership transfer, audit and
export-then-delete are documented in
[`docs/WORKSPACE.md`](docs/WORKSPACE.md). This is a local workflow boundary, not
an authentication system, and the default single-user service is unchanged.

A static, archive-only preview is available separately:

```sh
npm start          # http://127.0.0.1:4173
```

Research requires the workspace service. The preview and the service keep
separate stores; move an older browser archive with an explicit JSON import.

## Architecture

```text
Browser (Atelier + classic) ── same-origin JSON ──► Python service ──► SQLite
    │                                                ├─ ledger + revisions
    ├─ atlas / collection                            ├─ research runs + evidence
    ├─ forms / import / attachments                  └─ snapshots + audit + memory
    └─ passport export

Static data: Natural Earth geometry · OurAirports snapshot · BTS T-100 observed months
```

The browser never calls a third party (the only node egress is the two-host
GitHub OAuth allow-list on a hosted node). The Python service owns durable
state and uses only the standard library. The runtime has **zero npm
dependencies**; the static build is a complete archive-only application, and
the Atelier modules beyond the shell load on demand. Full module map and the
planned multi-tenant topology: [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md).

## Data and privacy

- **Airports.** 9,054 unique IATA-coded, non-closed entries from the
  [OurAirports public-domain dataset](https://ourairports.com/data/), with
  source, retrieval date and SHA-256 in `data/airports.metadata.json`.
- **Observed routes.** 110,494 route-month segments (12 months, 2025-10 …
  2026-09; 1,790,657 performed departures) from the U.S. Bureau of
  Transportation Statistics T-100 International Segment (public domain).
  These are executed past operations — never a schedule, a fare or a current
  aircraft.
- **Entity registry.** 136 airline and 47 aircraft-type entities from a
  curated core merged with the fixed T-100 window and a pinned Wikidata
  identity extract (2026.12.11) for reported names; the merge, exclusions and
  checksums are in `data/registry/`.
- **World geometry.** Natural Earth public domain. Routes are great-circle
  estimates, not operational tracks.
- **Airline marks and aircraft profiles.** `assets/` holds 593 passenger-airline
  marks and 12 manufacturer side profiles (605 assets, two source archives),
  shipped for identification only. They are trademarks and, where applicable,
  copyrighted works of their owners; no endorsement is implied. Per-asset
  source, attribution and licence note are in `assets/manifest.json`, the
  checksums are in `assets/manifest.sha256.json`, and the removal path is in
  [`ATTRIBUTION.md`](ATTRIBUTION.md). A missing picture never hides an entity
  and never blocks a collection. Cargo-only operators are not listed and not
  shipped: the library is a passenger library, and the catalogue records what
  was kept out and why.
- **Your archive.** User-entered or user-owned CSV, plus attachments whose
  bytes stay device-local or in the node's tenant-scoped store. Nothing is
  sent to an external service. A single-user node mirrors the last archive
  into browser storage only so the shell can render it read-only while
  offline; a shared workspace archive is never copied into the browser.
- **Passport.** Built from an explicit aggregate allow-list. Dates, routes,
  registrations and private notes never enter it.
- **Telemetry and paid APIs.** None. The optional local-model drafting endpoint
  only accepts a loopback OpenAI-compatible server and is disabled by default.

The data policy and transformations live in [`docs/DATA.md`](docs/DATA.md).

## Verification

CI runs on Ubuntu 24.04 with Node 22 and Python 3.11, in a `verification` job
(static contracts, unit and service tests, every browser gate) and a
`container` job (image build, readiness probe, restore drill, hosted-node
boot, backup/verify/restore, private-log scan).

```sh
npm run schema:check      # archive schema v8 matches the generated contract
npm run parity:check      # classic ↔ Atelier capability parity ledger
npm run action-ledger:check  # route ownership ratchet for classic exits
npm run taxonomy:check    # 34 variants / 27 airlines / 16 families
npm run data:check        # provenance, checksums, attribution
npm run observations:verify && npm run observations:check
npm run entities:verify && npm run entities:check
npm run registry:check    # entity pack matches its sources
npm run tokens:check      # generated tokens match design/tokens.json
npm run brand:check       # brand assets match the generator and tokens
npm run secrets:check     # no credential patterns
npm run bench:check && npm run agent:eval:check
npm run aviation:eval:check && npm run plan:eval:check && npm run verify:eval:check
npm run test:bench
npm test                  # domain, storage, worker, design contracts
npm run test:service      # SQLite, runtime, backup, restore, identity, Circle, billing
npm run drill:restore
npm run build
npm run test:a11y         # classic + Atelier pages × viewports × themes × locales
npm run test:visual       # page snapshots + mutation self-test
npm run test:perf         # bundle, DOM and first-paint budgets
npm run test:browser      # CRUD, persistence, discovery, mobile
node scripts/next-smoke.mjs   # Atelier journeys on a real node
npm run test:locale       # locale and formatting gates
npm run test:workspace    # runtime, evidence, coverage, auth, mobile
npm run test:tenancy      # claim, roles, revocation, isolation, export-then-delete
npm run test:admin        # operator console routes and audit
npm run test:sync         # two-device bundles, conflicts, pairing token
npm run test:circle       # passports, follows, shares, twins, moderation
npm run test:billing      # cloud plan, quota, invoices, key rotation
npm run test:pwa          # manifest, service worker, offline read-only shell
npm audit --omit=dev
```

`docs/VERIFY.md` separates checks that ran from checks that remain open.

## Deployment

Aerion is a **single-user localhost service** by default. Do not expose that
API on a public address or behind an unauthenticated proxy. A node you operate
can be multi-tenant behind a public origin — GitHub sign-in, tenants, an
operator console — with the kit in [`deploy/hosted/`](deploy/hosted) and the
runbook in [`docs/DEPLOY.md`](docs/DEPLOY.md). The project runs no service for
you. The real GitHub sign-in has not been exercised against GitHub from this
repository, so the first live sign-in is the verification step; the maintainer's
live node (`aerion.hugoxk.online`) runs an older build pending redeployment,
which is an operator step, not part of this release. Only the public widget and
a reviewed `profile.json` are intended to be hosted separately.

## Roadmap

| Horizon | Goal | State |
| --- | --- | --- |
| v1.1.0-beta.1 | Evidence-first local workspace, Horizon design | Superseded by v1.2.0 |
| **v1.2.0** | Atelier shell, hosted node kit, verification stack, attachments, memory, schema v8 | **Released** |
| v1.1.0 stable gate | Two-reviewer evidence admission, production review | Open as [#4](https://github.com/HugoXK/aerion/issues/4); no longer gates the version ([ADR-0033](docs/adr/0033-official-release-v1-2-0.md)) |
| H1 · Make it usable | Hosted accounts, sync service, background sync, onboarding, cloud deployment; cloud subscription accounting and an installable offline shell shipped | Partially shipped |
| H2 · Make it social | Local Circle shipped; hosted discovery, embeds and transparency report | Partially shipped |
| H3 · Make it intelligent | Broader open-data packs, cited research agent | Planned |

Details, gates and kill criteria: [`docs/ROADMAP.md`](docs/ROADMAP.md).

## Repository layout

| Path | Role |
| --- | --- |
| `src/` | Atelier and classic pages, interaction, domain rules, public widget |
| `server/` | Local SQLite service, research runtime, optional local model |
| `data/` | Versioned open data and provenance manifests |
| `assets/` | Generated entity art pack: airline marks, aircraft profiles, provenance manifest and checksums |
| `design/` | Tokens, component contract, outlined wordmark |
| `brand/` | Generated logo, symbol, app icon, favicon and social card |
| `deploy/hosted/` | The hosted-node launch kit: compose file, nginx example, backup scripts |
| `scripts/` | Build, data, brand, quality gates |
| `test/` | Domain, storage, worker and design contracts |
| `docs/` | Product, architecture, brand, data, workspace, deployment, verification; the order of precedence is in [`docs/plan/README.md`](docs/plan/README.md#0-precedence) |

## Brand

The name, the mark and the interface are one system: paper surfaces, an ink
rail, one vermilion signal and an A drawn as a route that lands on a horizon.
The primary logo is the wordmark with its vermilion full stop; the symbol is
reserved for app icons, avatars and watermarks. See
[`docs/BRAND.md`](docs/BRAND.md) for construction, clear space, colourways and
misuse, and [`docs/DESIGN.md`](docs/DESIGN.md) for the interface language.

Regenerate every brand asset after changing the geometry or the tokens:

```sh
npm run brand
```

## Contributing

Read [`CONTRIBUTING.md`](CONTRIBUTING.md) before a change; an agent reads
[`AGENTS.md`](AGENTS.md) as well. When two documents disagree, the order of
precedence is in [`docs/plan/README.md`](docs/plan/README.md#0-precedence).
The position, audience, competitive frame and business model are in
[`docs/PRODUCT.md`](docs/PRODUCT.md); the dated capability snapshot is in
[`docs/AUDIT.md`](docs/AUDIT.md).

## Licence

Source code: **Apache-2.0** (see [`LICENSE`](LICENSE) and [`NOTICE`](NOTICE)).
Documentation: **CC BY 4.0**. Data: the licence declared in each source
manifest. The Aerion name, logo and brand assets are **not** covered by the
source licence; see [`TRADEMARK.md`](TRADEMARK.md). Third-party marks in
`assets/` are not covered by the source licence either; see
[`ATTRIBUTION.md`](ATTRIBUTION.md).

## Author

**[HugoXK](https://github.com/HugoXK)**
