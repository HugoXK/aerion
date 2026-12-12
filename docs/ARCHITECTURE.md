# Architecture

Status: the **shipped** section describes `v1.1.0-beta.1` and can be verified in
this repository. The **target** section describes the hosted, multi-tenant
service; it is a design, not a claim, and every item there is marked planned.

## 1. Shipped topology

```text
┌─────────────────────────────┐        same-origin JSON        ┌──────────────────────────┐
│ Browser                     │ ─────────────────────────────► │ Python local service     │
│  index.html + app.mjs       │ ◄───────────────────────────── │  server/service.py       │
│  atlas / workspaces / forms │        no third-party calls    │  stdlib only             │
└──────────────┬──────────────┘                                └────────────┬─────────────┘
               │ static ESM                                                  │
               ▼                                                             ▼
┌─────────────────────────────┐                                ┌──────────────────────────┐
│ Static data                 │                                │ SQLite (WAL)             │
│  airports · world · taxonomy│                                │  ledger · revisions      │
│  BTS T-100 observed months  │                                │  research · snapshots    │
└─────────────────────────────┘                                │  audit · profile         │
                                                               └──────────────────────────┘
```

The browser never talks to a third party. The service binds to loopback. The
runtime has zero npm dependencies; Playwright is development-only. The static
build in `dist/` is a complete archive-only application.

### Modules

| Module | Responsibility |
| --- | --- |
| `src/core.mjs` | Validation facade, schema v2, CSV, distance, antimeridian, statistics, mission evaluation, public-data allow-list, shared entity helpers |
| `src/schema.mjs`, `src/schema-data.mjs` | Generated runtime for `schema/archive.json`, forward migrations, merge and audit primitives |
| `src/app.mjs` | Routed Studio, interaction, filters, text-safe SVG/DOM rendering, import confirmation |
| `src/atlas.mjs` | Projection, layers, status mapping, antimeridian-safe paths, camera zoom/pan/restore, clustering; 5k-leg budget |
| `src/import.mjs` | Adapter registry (`aerion-v2`, `aerion-v1`, `openflights`, `generic-profile`), alias resolution, dry-run planning, apply, report |
| `src/taxonomy*.mjs` | Versioned aircraft and airline dataset, lookups, four-state resolver |
| `src/discovery.mjs` | Completion, family rollup, gaps, firsts, passport, rarity with `taxonomyVersion` |
| `src/annual.mjs` | Deterministic annual review; confirmed-only totals, explicit pending counts, firsts against prior years, month and distance arithmetic |
| `src/share-card.mjs` | Self-contained 1200×630 SVG for a year or one confirmed flight; token-only colours, outlined wordmark, opt-in airport detail |
| `src/profile.mjs`, `src/profile-schema.mjs` | `ProfileSnapshot` builder, allow-list, SHA-256 signature, strict validator, publish and revoke |
| `src/widget.mjs` | Validates a separately published aggregate; no private access |
| `src/mission.mjs` | Offline deterministic mission execution, interval mode, lock, atomic replace |
| `src/workspace.mjs` | Research UI, candidates, evidence, review |
| `server/service.py` | SQLite workspace, revision CAS, job transitions, leases, fencing, checkpoints, snapshots, backup/restore, coverage and entity APIs |
| `server/local_model.py` | Optional loopback OpenAI-compatible Mission DSL drafting; disabled by default |
| `scripts/` | Build, local server, data update, token/brand generation, a11y/visual/perf/browser gates |
| `data/` | Versioned open data and provenance manifests |

### Durable contracts

- **Schema v2** is declared once in `schema/archive.json`; JS and Python
  runtimes are generated. Boot migrates older databases forward and keeps a
  pre-migration copy.
- **Research runtime.** Each execution has a `research_runs` row and a
  monotonically increasing fence. Result, checkpoint and retry writes require
  the same fence, run id and `running` status. A checkpoint after every
  observation window allows resume; tool calls carry an idempotency key so a
  replay returns the recorded value.
- **Public snapshot.** `SNAPSHOT_FIELDS` is the allow-list; anything else is
  rejected. `coverage` is `{seen, total}` per entity class. The signature is a
  SHA-256 hash over the canonical payload, verified identically in Node and the
  browser. Revocation re-signs with `revokedAt`.
- **Four states.** `OBSERVED`, `SCHEDULED`, `ANNOUNCED`, `INFERRED` are never
  merged; `Unknown` is a visible value. A great-circle estimate is never
  rendered as a schedule or an operated aircraft.

## 2. Target topology

```text
        ┌──────────────┐   ┌──────────────┐   ┌──────────────┐
        │ Web / PWA    │   │ iOS / Android│   │ Aerion Local │
        └──────┬───────┘   └──────┬───────┘   └──────┬───────┘
               │ HTTPS / JSON      │                  │ signed sync
               ▼                   ▼                  ▼
        ┌─────────────────────────────────────────────────────┐
        │ Edge: CDN + WAF + rate limits                       │
        └───────────────────────┬─────────────────────────────┘
                                ▼
        ┌─────────────────────────────────────────────────────┐
        │ Control plane (stateless API)                       │
        │  auth · workspaces · ledger · research · social     │
        └───┬──────────────┬──────────────┬──────────────┬────┘
            ▼              ▼              ▼              ▼
     ┌───────────┐  ┌───────────┐  ┌───────────┐  ┌────────────┐
     │ Postgres  │  │ Object    │  │ Queue /   │  │ Key vault  │
     │ RLS by    │  │ storage   │  │ workers   │  │ per-tenant │
     │ workspace │  │ exports   │  │ research  │  │ DEKs       │
     └───────────┘  └───────────┘  └───────────┘  └────────────┘
```

### Identity and tenancy

- **Users** authenticate with email magic links, OIDC (GitHub, Google, Apple) and
  passkeys. Sessions use short-lived access tokens and rotating refresh tokens.
- **Workspaces** are the tenant boundary: `personal` by default, `crew` for a
  shared club. Roles: owner, editor, viewer.
- **Isolation:** `workspace_id` on every domain row, application-level scoping,
  and Postgres row-level security. Cross-tenant reads are tested negatively in
  CI, not assumed.
- **Local node tokens** are scoped to one workspace, revocable, and never carry
  model or payment credentials.

### Sync

The local node remains authoritative when offline. Each device appends
`flight_events` with a device id and a per-workspace epoch.

- Flights merge on the natural identity (`date, from, to, marketing carrier,
  flight number`), with a fallback of `date, from, to`.
- Field conflicts resolve last-writer-wins with `updated_at` + device id, and
  the losing value is kept in the audit log. Deletions are tombstones.
- Research runs do not sync while running; a finished run syncs its report and
  evidence as immutable records.
- A full export is always available in JSON and CSV; there is no lock-in.

### Sharing and social graph

| Scope | Visible to | Default |
| --- | --- | --- |
| `private` | The workspace | Flights, registrations, notes |
| `followers` | Accepted followers | Trip reports |
| `public` | Anyone with the link | Passport aggregates, handle, avatar |
| `unlisted` | Anyone with the link, not indexed | Share cards |

- `follows`, `blocks` and `reports` are the only graph edges at launch. There
  are no direct messages.
- The passport extends the shipped snapshot contract with `handle`, `avatar`
  and month-level aggregates. Dates, routes and registrations never enter it.
- A “flight twin” is computed server-side as the intersection of two workspaces
  on the same flight identity, and is only revealed when both sides opt in.

### Safety and operations

- Rate limits per IP and per workspace; upload and export size caps.
- Report queue with a published content policy and a transparency report.
- Per-tenant envelope encryption; deletion destroys the DEK and hard-deletes
  rows within 30 days. Backups expire on the same schedule.
- Audit events for publish, revoke, share, role change and deletion.
- Observability: structured logs without payloads, traces on API and workers,
  SLOs for availability and p95 latency.

### Deployment shape

The cloud is a single-region start (EU or US) with a read replica and PITR.
Workers scale independently from the API. Static assets and passports are
served from the CDN; the API is never exposed without the edge. The local node
is still shipped as a container and as `npm run workspace`.

## 3. What is not built yet

| Item | State |
| --- | --- |
| Accounts, sessions, OIDC | Planned |
| Postgres, RLS, migrations | Planned |
| Multi-device sync and conflict UI | Planned |
| Follow graph, reports, moderation | Planned |
| Billing and quotas | Planned |
| Mobile apps | Planned (PWA first) |
| Hosted deployment | Not available |

Nothing in this section is implied by the current release. The beta remains a
single-user, loopback-only service with no telemetry and no paid API.
