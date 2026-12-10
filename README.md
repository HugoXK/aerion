<p align="center"><strong>AERION · 航空探索工作台</strong></p>
<p align="center"><b>Remember every flight. Research the next one.</b><br>记录飞行经历，探索下一段值得研究的航空体验。</p>
<p align="center"><a href="https://github.com/HugoXK/aerion/actions/workflows/ci.yml">CI</a> · <a href="docs/WORKSPACE.md">Workspace guide</a> · <a href="docs/PRODUCT.md">Architecture</a> · <a href="docs/DATA.md">Open data</a> · <a href="docs/DEPLOY.md">Deployment</a></p>

---

> **Status:** Product reconstruction on the draft PR. The local flight log, atlas, catalogue, public profile and deterministic research workspace are implemented. The current branch has passed 14 JavaScript and 8 Python tests, a static build, and both browser journeys locally. Remote CI for the reconstructed workspace must be checked at the PR tip. This is **not a v1.0 release**.

Aerion is a personal aviation workspace for enthusiasts. Your flight history becomes an atlas and a collection of aircraft, airlines and airports. A research brief turns an unvisited airport into a persistent task with candidates, source notes, a selected option and a post-flight review. The product never treats an airport-distance calculation as a real airline schedule or a confirmed aircraft assignment.

## Contents

- [Why Aerion](#why-aerion)
- [Product journey](#product-journey)
- [What is implemented](#what-is-implemented)
- [Quick start](#quick-start)
- [Architecture](#architecture)
- [Data and privacy](#data-and-privacy)
- [Verification](#verification)
- [Deployment](#deployment)
- [Development](#development)
- [Roadmap](#roadmap)
- [Project layout](#project-layout)
- [Author](#author)

## Why Aerion

Flight-status apps help with a trip already booked. Aerion starts with the enthusiast's long-term record: what have I flown, what interests me, and what should I research next? Its core loop is:

```text
Record a real flight → Explore the atlas and collection → Open a research brief
→ Compare sourced candidates → Select and verify → Fly → Review the experience
```

The first candidate engine uses local airport data, personal history and estimated great-circle distance. It labels schedules, prices and operating aircraft **unknown** until evidence is supplied. See [product position and competitive context](docs/PRODUCT.md).

## Product journey

1. **Start a collection.** Enter a flight or import a CSV. The isolated demo uses fictional flights and does not write to the private archive.
2. **Explore.** Browse the world map and open aircraft, airline or airport details to see related personal flights.
3. **Create a brief.** Choose departure airports, a distance limit and a research goal. The local worker records steps and a source-stamped candidate report.
4. **Decide with evidence.** Compare candidates, save an HTTPS source and select one to investigate. The source note is user supplied, not automatically authenticated.
5. **Close the loop.** Record an actual flight involving the selected airport before writing a post-flight review.
6. **Publish selectively.** Export the aggregate aviation profile for a separate homepage widget. Private notes, dates, routes and registration numbers are excluded.

## What is implemented

| Area | Current behavior | Boundary |
| --- | --- | --- |
| Flight archive | Validated CRUD, search, pagination, CSV import/export, JSON backup | No automatic airline booking import |
| Atlas and passport | Estimated routes, filters, yearly metrics | Not an actual flown track |
| Collection | Searchable airport, airline and aircraft entities; family grouping and personal history | Airline and aircraft labels cover a curated subset |
| Research | SQLite queue, worker, lease recovery, candidates, evidence, selection, review | Does not verify live schedules, fares or operated aircraft |
| Public profile | Aggregate export and standalone widget | Publication is a manual, reviewed step |
| Reliability | Revision checks, local backup/restore, browser write lock, service snapshots and recovery copy | Local single-user service; no hosted account system |

## Quick start

Requires **Node 18+**, **Python 3.11+** and npm. Node 22 is recommended.

```sh
npm ci
npm run build
npm run workspace
```

Open **http://127.0.0.1:4174**. The local service binds to loopback and stores the workspace in `.aerion/workspace.db`. Run `npm test` and `npm run test:service` to check the domain and service suites. See [Workspace guide](docs/WORKSPACE.md) for behavior, backup and recovery.

A static archive-only preview remains available with `npm start` at http://127.0.0.1:4173. Persistent research requires `npm run workspace`.

## Architecture

```text
Browser Studio ── same-origin JSON API ──► Python local service ──► SQLite
      │                                      ├─ flight archive + revisions
      ├─ atlas / collection                  ├─ research queue + reports
      ├─ archive forms                       └─ snapshots + audit events
      └─ public profile export

Static data: Natural Earth geometry + versioned OurAirports airport snapshot
```

The JavaScript domain module validates flights and CSV interchange, computes spherical routes, statistics and the public-data allowlist. `schema/archive.json` is the single contract source; both runtimes consume generated data and apply the same migrations. The Python service owns durable research state, job transitions and full-workspace backup. The research worker is deterministic and runs while the local service is running. [Workspace contract](docs/WORKSPACE.md) and [product architecture](docs/PRODUCT.md) record the current boundaries.

## Data and privacy

- **Airports:** 9,054 IATA-coded, non-closed entries derived from the [OurAirports public-domain dataset](https://ourairports.com/data/); source, retrieval date and SHA-256 are in `data/airports.metadata.json`.
- **World geometry:** Natural Earth public-domain geometry. Routes are estimated great-circle arcs, not operational flight paths.
- **User data:** flights, research notes and backups stay on the local device. The service has no telemetry or paid runtime API. The public profile is produced from an explicit aggregate allowlist.
- **Backups:** workspace exports contain private flight and research information. Review and protect them before sharing.

See [source and transformation details](docs/DATA.md).

## Verification

```sh
npm run test:service
npm test
npm run build
npm run test:browser
npm run test:workspace
```

The browser commands require Playwright Chromium (`npx playwright install chromium`), or `CHROME_PATH` to select a local Chrome installation. The earlier static app passed its browser smoke and remote CI. The reconstructed Studio passed the two local browser checks; remote CI must be checked at the PR tip. [verification record](docs/VERIFY.md) distinguishes completed checks from pending checks.

## Deployment

The workspace service is for a **single user on localhost**. Do not expose its API on a public address or behind an unauthenticated proxy. The public widget can be deployed separately from the private workspace; [deployment guide](docs/DEPLOY.md) explains the review and hosting steps. No production deployment is claimed.

## Development

The repository uses a private `main` branch and a draft PR for the current reconstruction. Changes to a domain invariant should include a meaningful regression check. Keep public profile export independent of raw private archives. Record the actual commands run and outstanding limits in the PR. [Issue and release plan](docs/ROADMAP.md) tracks remaining work.

## Roadmap

Before v1.0: verify the reconstructed browser journey and CI; complete source-backed airline and aircraft data; add reliable scheduled research with explicit operator evidence and replay; finish accessibility, security and production deployment reviews. [Detailed gaps](docs/WORKSPACE.md#still-open).

## Project layout

| Path | Role |
| --- | --- |
| `src/` | Studio pages, interaction, domain rules and public widget |
| `server/` | Local SQLite service, research worker and service tests |
| `data/` | Versioned open geographic data and metadata |
| `scripts/` | Build, local preview, data update and browser smoke |
| `test/` | JavaScript domain, storage and worker checks |
| `docs/` | Product, data, workspace, deployment and verification records |
| `.github/workflows/` | CI gate |

## Author

**[HugoXK](https://github.com/HugoXK)**. Commits use the GitHub noreply identity `87640074+HugoXK@users.noreply.github.com`.
