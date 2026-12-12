<h1 align="center">AERION · 飞行图鉴</h1>

<p align="center">
  <b>A logbook with a horizon.</b><br>
  一本有地平线的飞行日志。
</p>

<p align="center">
  For the flights you've flown, the airports you've collected,<br>
  and the next one you can't stop thinking about.
</p>

<p align="center">
  <a href="https://github.com/HugoXK/aerion/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/HugoXK/aerion/actions/workflows/ci.yml/badge.svg?branch=main"></a>
  <img alt="Node" src="https://img.shields.io/badge/node-%E2%89%A518-339933?logo=node.js&logoColor=white">
  <img alt="Python" src="https://img.shields.io/badge/python-%E2%89%A53.11-3776AB?logo=python&logoColor=white">
  <img alt="Status" src="https://img.shields.io/badge/status-v1.0%20foundation-2f6f5e">
</p>

<p align="center">English | <a href="README.zh.md">中文</a></p>

---

> **Status:** v1.0 foundation on `main` (PR-01…PR-12 merged, CI green at the tip).
> The flight ledger, atlas, catalogue, persistent research workspace, signed public profile, open-data coverage matrix and the BTS T-100 observed-segment pack are implemented.
> Live schedules, fares, current operating aircraft and a hosted account system are **not** included; PR-13…PR-17 are in progress.
> This is not a v1.0 release.

Aerion is a local-first logbook for people who collect airports the way others collect stamps. Every flight you record joins a map, a collection and a research queue; every airport you have not reached yet gets a place to become a plan.

## Contents

- [Why Aerion](#why-aerion)
- [What it is, and what it is not](#what-it-is-and-what-it-is-not)
- [The loop](#the-loop)
- [Feature status](#feature-status)
- [Quick start](#quick-start)
- [How research works](#how-research-works)
- [Architecture](#architecture)
- [Data and privacy](#data-and-privacy)
- [Verification](#verification)
- [Deployment](#deployment)
- [Roadmap](#roadmap)
- [Project layout](#project-layout)
- [Contributing](#contributing)
- [License](#license)
- [Author](#author)

## Why Aerion

Most aviation apps start at the gate: departures, delays, gates and disruptions. Aerion starts with the shelf — the routes you have flown, the airports you have touched, the aircraft you still want to meet. It is for the part of aviation that happens before and after the trip.

- What have I flown?
- What have I collected, and what is still missing?
- Which unvisited airport is worth researching next?
- What did I learn when I finally flew it?

The product keeps a durable, user-owned record and makes the next question explicit. Its value comes from the personal archive and the research loop, not from a proprietary live feed. A great-circle estimate is never dressed up as a schedule, a fare or a confirmed aircraft: when the evidence is missing, Aerion says **unknown**.

The longer product position and competitive context live in `docs/PRODUCT.md`.

## What it is, and what it is not

| It is | It is not |
| --- | --- |
| A personal logbook, atlas and collection | A live flight tracker |
| A searchable airport, airline and aircraft collection | A booking or fare-comparison engine |
| A persistent research notebook with evidence boundaries | An autonomous agent that books, buys or publishes |
| A deterministic candidate engine over open airport data | A source of confirmed schedules or operating aircraft |
| A deliberately small, user-reviewed public profile | A hosted multi-tenant account system |

## The loop

```text
Record a real flight
        │
        ▼
Explore the atlas and collection
        │
        ▼
Open a research brief  ──►  compare candidates and source notes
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

The loop is deliberately closed: a post-flight review is refused until an actual ledger flight involving the selected airport exists.

## Feature status

| Surface | Available in v0.9 | Boundary |
| --- | --- | --- |
| Flight archive | Validated CRUD, search, pagination, CSV import/export, JSON backup/restore | No automatic airline or booking import |
| Atlas and passport | Estimated great-circle routes, filters, annual metrics | Not an actual flown track or navigation data |
| Collection | Searchable airports, airlines and aircraft with family grouping and personal history | Airline and aircraft labels cover a curated subset |
| Research | SQLite queue, deterministic worker, lease recovery, candidates, evidence, selection, review | Does not verify live schedules, fares or operated aircraft |
| Public profile | Aggregate allowlist, standalone widget | Publication is a manual, reviewed step |
| Reliability | Revision checks, snapshots, browser write lock, workspace backup/restore | Local single-user service; no hosted accounts |
| Agent | Deterministic rule-based worker | No LLM, durable scheduler or external actions yet (#3) |

## Quick start

Requires **Node 18+** (22 recommended), **Python 3.11+** and npm. From a checkout of `codex/v0.9-foundation` (PR #5), or of `main` after the PR merges:

```sh
npm ci
npm run build
npm run workspace
```

Open **http://127.0.0.1:4174**. The service binds to loopback and stores the workspace in `.aerion/workspace.db`.

A static, archive-only preview remains available at **http://127.0.0.1:4173**:

```sh
npm start
```

Persistent research requires `npm run workspace`. The static preview and the local service keep separate stores; use an explicit JSON import to move an older browser archive into the service.

## How research works

A brief records the departure airports, a distance limit and a research goal. The shipped worker is deterministic:

1. Read a captured snapshot of the flight ledger.
2. Filter unvisited large airports inside the requested distance.
3. Rank candidates by spherical great-circle distance.
4. Write a source-stamped report with explicit limitations.
5. Let the user compare candidates, attach an HTTPS source and select one.

The worker does not call a model and does not invent evidence. Requested aircraft and free-text preferences are preserved in the brief, but they are not silently matched to real flights. Schedules, prices and operating aircraft remain **unknown** until the user supplies a source.

State transitions:

```text
queued ─► running ─► ready ─► selected ─► reviewed
   │          │
   ├─ cancel ─┤
   │          └─ fail ─► retry
   └─ cancel ──────────► retry
```

`queued`, `running` and `failed` jobs can be cancelled. `failed` and `cancelled` jobs can be retried. An expired lease returns the job to the queue, and a completed calculation can write only under its original lease.

## Architecture

```text
Browser Studio ── same-origin JSON API ──► Python local service ──► SQLite
      │                                      ├─ flight archive + revisions
      ├─ atlas / collection                  ├─ research queue + reports
      ├─ archive forms                       └─ snapshots + audit events
      └─ public profile export

Static data: Natural Earth geometry + versioned OurAirports snapshot + BTS T-100 observations
```

| Layer | Responsibility |
| --- | --- |
| `src/core.mjs` | Validation, canonical schema v2, CSV interchange, distance, antimeridian projection, statistics, mission evaluation, public-data allowlist |
| `src/app.mjs` | Routed Studio, interaction, filters, text-safe SVG/DOM rendering, import confirmation |
| `src/workspace.mjs` | Research UI, candidate comparison, evidence and review flow |
| `src/widget.mjs` | Standalone public widget; validates an explicitly published aggregate file |
| `server/service.py` | SQLite workspace, revision compare-and-swap, job transitions, leases, snapshots, backup/restore, coverage and entity APIs |
| `scripts/` | Package-free build, local server, airport updater, generated-data checks, browser/a11y/visual/perf gates |
| `data/` | Versioned open geographic data and provenance metadata |

The JavaScript domain module is independent of the UI. The Python service owns durable state and uses only the standard library. The runtime has **zero npm dependencies**; Playwright is development-only.

## Data and privacy

- **Airports:** 9,054 unique IATA-coded, non-closed entries derived from the [OurAirports public-domain dataset](https://ourairports.com/data/). Source URL, retrieval date and SHA-256 are recorded in `data/airports.metadata.json`.
- **Observed routes:** 110,494 route-month segments from the U.S. Bureau of Transportation Statistics T-100 International Segment (public domain), covering 2025-10 … 2026-09. These are executed operations reported for past months, not schedules or current flights. Only segments with a U.S. endpoint are published; unknown BTS aircraft codes stay explicit.
- **World geometry:** Natural Earth public-domain geometry. Routes are estimated great-circle arcs, not operational flight paths.
- **Flight ledger:** User-entered or user-owned CSV. Never sent to an external service.
- **Research:** Briefs, candidates, source notes and reviews stay in the local SQLite workspace.
- **Public profile:** Produced from an explicit aggregate allowlist. Dates, routes, registrations and private notes are excluded before export.
- **Telemetry and paid APIs:** None.
- **Backups:** Workspace exports contain private flight and research data. Review and protect them before sharing.

The data policy and transformation details live in `docs/DATA.md`.

## Verification

CI runs on Ubuntu 24.04 with Node 22 and Python 3.11. The `verification` job covers:

```sh
npm run test:service
npm test
npm run build
npm run test:browser
npm run test:workspace
npm audit --omit=dev
```

The browser checks install Playwright Chromium. To run them locally:

```sh
npx playwright install chromium
npm run test:browser
npm run test:workspace
```

Set `CHROME_PATH` to use a local Chrome installation instead. `docs/VERIFY.md` separates checks that ran from checks that remain open.

## Deployment

Aerion is a **single-user localhost service**. Do not expose its API on a public address or behind an unauthenticated proxy.

The public widget can be deployed separately from the private workspace. Publish only the widget assets and a reviewed `profile.json`; never publish a workspace backup. `docs/DEPLOY.md` covers the review and hosting steps. No production deployment is claimed.

## Roadmap

| Stage | Goal | Tracker |
| --- | --- | --- |
| v0.9 | Local-first foundation: ledger, atlas, catalogue, research, profile | [PR #5](https://github.com/HugoXK/aerion/pull/5) |
| v0.10 | Versioned airline and aircraft catalogues with provenance and aliases | [#2](https://github.com/HugoXK/aerion/issues/2) |
| v0.11 | Durable scheduler and bounded local inference | [#3](https://github.com/HugoXK/aerion/issues/3) |
| v1.0 | Security, accessibility, durability and production review | [#4](https://github.com/HugoXK/aerion/issues/4) |

The roadmap is a sequence of gates, not a promise of dates. A stage ships only when its acceptance criteria and verification record are complete.

## Project layout

| Path | Role |
| --- | --- |
| `src/` | Studio pages, interaction, domain rules and public widget |
| `server/` | Local SQLite service, research worker and service tests |
| `data/` | Versioned open geographic data and provenance metadata |
| `scripts/` | Build, local preview, data update and browser smoke |
| `test/` | JavaScript domain, storage and worker checks |
| `docs/` | Product, data, workspace, deployment and verification records |
| `.github/workflows/` | CI gate |

## Contributing

Aerion is a public preview. Before a large change, open an issue with the problem, the scope and the acceptance criteria. Keep changes small and evidence-based:

- Add a regression check for a domain invariant.
- Never mark a claim `verified` without a source span and a passing check.
- Keep the public profile independent of raw private archives.
- Do not add a paid API, telemetry or a runtime npm dependency without an explicit decision.
- Record the commands you ran and the limits you did not test.

## License

This repository is public, but no license is granted for redistribution until a `LICENSE` file is added.

## Author

**[HugoXK](https://github.com/HugoXK)**
