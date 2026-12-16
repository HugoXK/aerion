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
  <img alt="Status" src="https://img.shields.io/badge/status-v1.1%20beta-b23a12">
  <img alt="Licence" src="https://img.shields.io/badge/licence-Apache--2.0-101613">
</p>

---

> **Status.** `v1.1.0-beta.1` is the current release. The journal, atlas,
> catalogue, durable research workspace, coverage console, signed passport,
> local identity/workspaces (invite and session revocation, ownership transfer),
> file-based device sync, the local Circle (passport
> v3, follows, shared logbooks, twins, moderation), cloud subscription accounting,
> an installable offline shell and the Horizon interface are implemented. A
> hosted node an operator runs — GitHub sign-in, tenants, an operator console —
> is implemented too, with the kit in [`deploy/hosted/`](deploy/hosted). A
> service run by the project, hosted replication, background sync, hosted
> discovery and a payment processor are **not**; they are specified in
> [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) and scheduled in
> [`docs/ROADMAP.md`](docs/ROADMAP.md).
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
| **Journal** | Validated CRUD, status semantics, year-grouped journey, search, CSV import/export, JSON backup | No automatic booking import |
| **Atlas** | Great-circle routes, personal layers, filters, annual metrics, observed-network overlay | Not an actual flown track or navigation data |
| **Catalogue** | 34 variants, 27 airlines and 16 families with four states, gaps and exclusions | Curated taxonomy, not a global registry |
| **Research** | Durable runs, checkpoints, fencing, candidates, observed evidence, review gate | Does not verify live schedules or fares |
| **Coverage** | Region × capability matrix derived from source manifests | Declared coverage is not completeness |
| **Passport** | Signed, revocable public profile with aggregates only | Publication is manual and reviewed |
| **Circle** | Passport v3, two-sided follows, per-leg shared logbooks, trip reports, flight twins, blocks and moderation queue | Local signed JSON files; no DMs, no ledger access, no leaderboard |
| **Billing** | Cloud tenant subscription, plan quotas, usage readout, monthly unpriced invoices with reconciliation, loopback model key | Provider-neutral; no payment processor, price or currency yet; self-hosted nodes are not cloud tenants |
| **Access review** | Owner/editor/viewer roles, one-time invites, pending-invite revocation, active-session review and revocation, explicit ownership transfer, bounded audit | Local workflow boundary for one machine; no password, OIDC or hosted identity |
| **App shell** | Installable PWA, cached interface, offline read-only archive for a single-user node, explicit reconnection state | No offline write queue or background sync; a shared workspace is never mirrored into the browser |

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

Open **http://127.0.0.1:4174**. The service binds to loopback and keeps the
workspace in `.aerion/workspace.db`.

To share one machine between several people, start with identity enabled:

```sh
python3 server/service.py --tenancy   # or: AERION_TENANCY=1 npm run workspace
```

The first owner is claimed on loopback; workspaces, roles, one-time invites,
pending-invite and session revocation, explicit ownership transfer, audit and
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
Browser ── same-origin JSON ──► Python service ──► SQLite
   │                              ├─ ledger + revisions
   ├─ atlas / collection          ├─ research runs + evidence
   ├─ forms / import              └─ snapshots + audit
   └─ passport export

Static data: Natural Earth geometry · OurAirports snapshot · BTS T-100 observed months
```

The browser never calls a third party. The Python service owns durable state and
uses only the standard library. The runtime has **zero npm dependencies**; the
static build is a complete archive-only application. Full module map and the
planned multi-tenant topology: [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md).

## Data and privacy

- **Airports.** 9,054 unique IATA-coded, non-closed entries from the
  [OurAirports public-domain dataset](https://ourairports.com/data/), with
  source, retrieval date and SHA-256 in `data/airports.metadata.json`.
- **Observed routes.** 110,494 route-month segments from the U.S. Bureau of
  Transportation Statistics T-100 International Segment (public domain),
  covering 2025-10 … 2026-09. These are executed past operations — never a
  schedule, a fare or a current aircraft.
- **World geometry.** Natural Earth public domain. Routes are great-circle
  estimates, not operational tracks.
- **Airline marks and aircraft profiles.** `assets/` holds 593 passenger-airline
  marks and 12 manufacturer side profiles, generated from two source archives
  and shipped for identification only. They are trademarks and, where
  applicable, copyrighted works of their owners; no endorsement is implied.
  Per-asset source, attribution and licence note are in `assets/manifest.json`,
  the checksums are in `assets/manifest.sha256.json`, and the removal path is in
  [`ATTRIBUTION.md`](ATTRIBUTION.md). A missing picture never hides an entity and
  never blocks a collection. Cargo-only operators are not listed and not
  shipped: the library is a passenger library, and the catalogue records what
  was kept out and why.
- **Your archive.** User-entered or user-owned CSV. It stays in local SQLite and
  is never sent to an external service. A single-user node mirrors the last
  archive into browser storage only so the shell can render it read-only while
  offline; a shared workspace archive is never copied into the browser.
- **Passport.** Built from an explicit aggregate allow-list. Dates, routes,
  registrations and private notes never enter it.
- **Telemetry and paid APIs.** None. The optional local-model drafting endpoint
  only accepts a loopback OpenAI-compatible server and is disabled by default.

The data policy and transformations live in [`docs/DATA.md`](docs/DATA.md).

## Verification

CI runs on Ubuntu 24.04 with Node 22 and Python 3.11.

```sh
npm run tokens:check       # generated tokens match design/tokens.json
npm run brand:check        # brand assets match the generator and tokens
npm test                   # domain, storage, worker, design contracts
npm run test:service       # SQLite, runtime, backup, restore, identity, Circle and billing
npm run test:a11y          # 13 pages × 4 viewports × 2 themes
npm run test:visual        # 104 page snapshots + mutation self-test
npm run test:browser       # CRUD, persistence, discovery, mobile
npm run test:workspace     # runtime, evidence, coverage, auth, mobile
npm run test:tenancy       # claim, roles, invite/session revocation, ownership transfer, isolation, export-then-delete
npm run test:admin         # operator console: token-only routes, suspend/resume, export-before-delete, audit
npm run test:sync          # two-device bundles, conflicts, pairing token
npm run test:circle        # passports, follows, shares, twins, moderation
npm run test:billing       # cloud plan, quota, invoices, key rotation, browser
npm run test:pwa           # manifest, service worker, offline read-only shell, reconnect
npm run test:perf          # bundle, DOM and first-paint budgets
npm run build
```

`docs/VERIFY.md` separates checks that ran from checks that remain open.

## Deployment

Aerion is a **single-user localhost service** by default. Do not expose that
API on a public address or behind an unauthenticated proxy. A node you operate
can be multi-tenant behind a public origin — GitHub sign-in, tenants, an
operator console — with the kit in [`deploy/hosted/`](deploy/hosted) and the
runbook in [`docs/DEPLOY.md`](docs/DEPLOY.md). The project runs no service for
you, and the real GitHub sign-in has not been exercised against GitHub from
this repository, so the first live sign-in is the verification step. Only the
public widget and a reviewed `profile.json` are intended to be hosted
separately.

## Roadmap

| Horizon | Goal | State |
| --- | --- | --- |
| v1.1.0-beta.1 | Evidence-first local workspace, Horizon design | Released |
| v1.1.0 stable | Two-reviewer evidence admission and production review | Blocked on [#4](https://github.com/HugoXK/aerion/issues/4) |
| H1 · Make it usable | Hosted accounts, sync service, background sync, onboarding, cloud deployment; cloud subscription accounting and an installable offline shell shipped | Partially shipped |
| H2 · Make it social | Local Circle shipped; hosted discovery, embeds and transparency report | Partially shipped |
| H3 · Make it intelligent | Broader open-data packs, cited research agent | Planned |

Details, gates and kill criteria: [`docs/ROADMAP.md`](docs/ROADMAP.md).

## Repository layout

| Path | Role |
| --- | --- |
| `src/` | Studio pages, interaction, domain rules, public widget |
| `server/` | Local SQLite service, research runtime, optional local model |
| `data/` | Versioned open data and provenance manifests |
| `assets/` | Generated entity art pack: airline marks, aircraft profiles, provenance manifest and checksums |
| `design/` | Tokens, component contract, outlined wordmark |
| `brand/` | Generated logo, symbol, app icon, favicon and social card |
| `scripts/` | Build, data, brand, quality gates |
| `test/` | Domain, storage, worker and design contracts |
| `docs/` | Product, architecture, brand, data, workspace, deployment, verification |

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

The position, audience, competitive frame and business model are in
[`docs/PRODUCT.md`](docs/PRODUCT.md); the current capability matrix is in
[`docs/AUDIT.md`](docs/AUDIT.md).

Aerion is a public preview. Before a large change, open an issue with the
problem, the scope and the acceptance criteria. Keep changes small and
evidence-based:

- Add a regression check for a domain invariant.
- Never mark a claim `verified` without a source span and a passing check.
- Keep the passport independent of the raw archive.
- Do not add a paid API, telemetry or a runtime npm dependency without an
  explicit decision.
- Record the commands you ran and the limits you did not test.

## Licence

Source code: **Apache-2.0** (see [`LICENSE`](LICENSE) and [`NOTICE`](NOTICE)).
Documentation: **CC BY 4.0**. Data: the licence declared in each source
manifest. The Aerion name, logo and brand assets are **not** covered by the
source licence; see [`TRADEMARK.md`](TRADEMARK.md). Third-party marks in
`assets/` are not covered by the source licence either; see
[`ATTRIBUTION.md`](ATTRIBUTION.md).

## Author

**[HugoXK](https://github.com/HugoXK)**
