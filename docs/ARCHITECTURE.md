# Architecture

Status: the **shipped** section describes `v1.2.0` and can be verified in
this repository, including the opt-in local identity layer. The **target**
section describes the hosted, multi-tenant service; it is a design, not a
claim: it marks what is already shipped locally, and §3 lists what is not
built. Precedence: [plan/README.md](plan/README.md#0-precedence).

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

### Optional local identity layer (`--tenancy` / `AERION_TENANCY=1`)

```text
┌────────────────────────────┐   HttpOnly cookie (SameSite=Strict)
│ Browser (session gate)     │ ─────────────────┐
└────────────────────────────┘                  ▼
┌────────────────────────────┐        ┌──────────────────────────────┐
│ CLI / tests / scripts      │ bearer │  server/service.py           │
└────────────────────────────┘ ──────►│  session → workspace resolve │
                                      └───────┬──────────────┬───────┘
                                              ▼              ▼
                              ┌───────────────────┐  ┌───────────────────┐
                              │ control DB        │  │ one SQLite DB per │
                              │ workspaces        │  │ workspace         │
                              │ members · sessions│  │ ledger · research │
                              │ invites · audit   │  │ snapshots         │
                              └───────────────────┘  └───────────────────┘
```

The default remains the single-user loopback service. When tenancy is enabled,
`<db>.control.db` holds only identity rows and every workspace keeps its own
database file under `<db-parent>/workspaces/`. A session resolves to exactly
one workspace, so a token cannot name another tenant's data even by mistake:
there is no shared table to scope. An owner can review active sessions in the
workspace, revoke one device, revoke a pending invite, or transfer ownership in
one audited transaction; a member can end their own other sessions but never
another member's. Deleting a workspace writes a complete
export to `<db-parent>/exports/` first, then revokes its sessions and removes
the database, its `-wal` and `-shm` files.

### Modules

| Module | Responsibility |
| --- | --- |
| `src/core.mjs` | Validation facade, schema v2, CSV, distance, antimeridian, statistics, mission evaluation, public-data allow-list, shared entity helpers |
| `src/schema.mjs`, `src/schema-data.mjs` | Generated runtime for `schema/archive.json`, forward migrations, merge and audit primitives |
| `src/app.mjs` | Routed Studio, interaction, filters, text-safe SVG/DOM rendering, import confirmation |
| `src/atlas.mjs` | Projection, layers, status mapping, antimeridian-safe paths, camera zoom/pan/restore, clustering; 5k-leg budget |
| `src/import.mjs` | Adapter registry (`aerion-v2`, `aerion-v1`, `openflights`, `generic-profile`), alias resolution, dry-run planning, apply, report |
| `src/ingest.mjs` | Pasted itinerary text: privacy filter, format detection, segments with a provenance span per field, place resolution against the airport table and the bilingual name index, planning against the archive, filing drafts and one proposal ([ADR-0019](adr/0019-pasted-itinerary-ingestion.md)) |
| `src/taxonomy*.mjs` | Compatibility surface over `src/domain/registry.mjs`: curated core, lookups, four-state resolver |
| `src/domain/*` | Pure domain layer: flight semantics, geodesy, collection states and denominators, registry, asset and catalogue contracts, the lit/unlit experience index, data-cutoff dates, report text and the dataset wording map; no DOM, no I/O |
| `src/memory-panel.mjs` | Lazily imported personal-memory settings panel; creates its own markup on demand and keeps memory/temporal/dimensions modules off the first-visit bundle (`test:perf` budget) while the service worker precaches them |
| `src/sentinel-panel.mjs` | Lazily imported settings panel for Sentinel watches and self-hosted Web Push subscriptions; reads only the node's own routes, requests notification permission, subscribes with the node-generated VAPID public key and lists metadata-only subscriptions with removal. Kept off the first-visit bundle while precached by the service worker |
| `src/domain/memory.mjs`, `src/domain/temporal.mjs`, `src/domain/dimensions.mjs` | Traveller-owned aviation memory (source, updated-at, per-item edit/export/delete, permanent vs trip scope, one-off refusal); dated entity facts with validity windows and date-specific leg resolution; the ten collection dimensions with explicit sample source and `not_assessed` rarity below the sample floor; no DOM, no I/O |
| `src/discovery.mjs` | Compatibility surface over `src/domain/collection.mjs`: completion, family rollup, gaps, firsts, passport, rarity with `taxonomyVersion` |
| `src/annual.mjs` | Deterministic annual review; confirmed-only totals, explicit pending counts, firsts against prior years, month and distance arithmetic |
| `src/share-card.mjs` | Self-contained 1200×630 SVG for a year or one confirmed flight; token-only colours, outlined wordmark, opt-in airport detail |
| `src/profile.mjs`, `src/profile-schema.mjs` | `ProfileSnapshot` builder, allow-list, SHA-256 content-consistency hash, strict validator, publish and revoke |
| `src/widget.mjs` | Validates a separately published aggregate; no private access |
| `src/mission.mjs` | Offline deterministic mission execution, interval mode, lock, atomic replace |
| `src/workspace.mjs` | Research UI, candidates, evidence, review |
| `src/shell/*` | Six-world routes and aliases, navigation state, command palette, and page mounting: the document carries the active world only, with an id registry for the detached pages ([ADR-0008](adr/0008-lazy-view-mounting.md)) |
| `src/hangar.mjs` | The Hangar: the library, the collection and the artwork coverage as three separate plates, the persisted denominator switch with its scope and bias disclosure, the halls with search, the catalogue and the paged mark wall of the library tier with its filters and orders ([ADR-0009](adr/0009-library-collection-artwork.md)) |
| `src/freshness-data.mjs`, `src/report.mjs` | The generated table of source dates, and the in-app report of stale or wrong data that the page never uploads ([ADR-0011](adr/0011-data-cutoff-and-reports.md)) |
| `server/service.py` | SQLite workspace, revision CAS, job transitions, leases, fencing, checkpoints, snapshots, backup/restore, coverage and entity APIs, request-scoped session and role enforcement |
| `server/sentinel.py` | Sentinel watch store and additive schema, deterministic change detection over the pinned observation pack and the offer gateway, notification policy (quiet hours, digest, ignore, cooldown, TTL, local-day budget), scheduler tick with leases/fences and failure backoff, self-generated VAPID keys, RFC 8291 payload encryption and direct Web Push delivery with metadata-only subscription cleanup |
| `server/tenancy.py` | Control database, opaque session and invite tokens (SHA-256 digest at rest), role matrix, member and workspace lifecycle, invite/session revocation, ownership transfer, identity bindings, hosted-node rules, bounded audit, export-then-delete |
| `server/audit.py` | The audit vocabulary both audit tables share: actor, target and outcome words, the id and `detail` cleaners, the per-request context, the retention policy and its prune ([#371](https://github.com/HugoXK/aerion/issues/371)) |
| `server/github_auth.py` | GitHub OAuth client: authorize URL, single-use state bound to a browser nonce cookie, PKCE S256, two-host egress allow-list, public-origin validation; the access token lives for one callback ([ADR-0012](adr/0012-github-identity.md)) |
| `server/workflow_runtime.py` | Tenant-scoped durable workflow kernel: runs, tasks, fence-checked mutations, leases, checkpoints, approvals, atomic per-task/traveller budget, events, replay and trace |
| `server/verification_workflow.py` | Verification adapter: bounded fan-out, budget-gated tool registry proxy, pause for traveller approval, idempotent change-set commit ([ADR-0004](adr/0004-durable-mission-runtime.md)) |
| `server/agent_team.py` | L0-L4 level router driven by draft completeness and conflict/gap state, strict skill-file loader, additive `agent_runs` records, optional per-level budgets, budget-gated tool execution and untrusted-result handling |
| `skills/*.json` | Skills as data: input/output schema, allowed tools, coverage constraints, budget reference, error policy and eval reference; one file per level |
| `server/net_guard.py` | URL validation for evidence links and for the two GitHub endpoints (allow-list before DNS, public addresses only), and the in-process fixed-window rate limiter |
| `src/session-gate.mjs` | Claim, invite acceptance and loopback owner re-entry; never stores a token in `localStorage` |
| `src/offline.mjs`, `src/sw.js`, `src/manifest.webmanifest` | Installable shell, versioned asset cache, server-only API policy, single-user read-only mirror, workspace flag without secrets |
| `server/local_model.py` | Optional loopback OpenAI-compatible Mission DSL drafting; disabled by default |
| `server/inference_adapter.py` | Optional loopback inference adapter: the local model that `server/local_model.py` configures may propose an ordered list of read-only tools; the proposal is checked against the tool allow-list and nothing runs inside the adapter; in use only when `AERION_AGENT_ADAPTER=1` (default signed off by Chief acting for Owner, 2026-12-30: [record](https://github.com/HugoXK/aerion/issues/165#issuecomment-8205084138), [appendix](https://github.com/HugoXK/aerion/issues/165#issuecomment-8205260180), [decision](https://github.com/HugoXK/aerion/pull/318#issuecomment-8194424781)) |
| `server/agent_policy.py` | Single-use approval records bound to the content hash of the exact proposal and inputs; a missing, undecided, refused, changed or used record fails closed and the refusal is written to the event history |
| `server/agent_history.py` | Owner-only, tenant-scoped agent event history in two additive tables: allow-list decisions, tool calls, approvals, failure reasons and bounded model outputs; no ledger rows, no export, kept until the owner deletes it |
| `scripts/` | Build, local server, data update, token/brand generation, asset-pack generation, source-date table generation, a11y/visual/perf/browser gates |
| `data/` | Versioned open data and provenance manifests |
| `data/curation/`, `data/registry/` | Curated facts, names, pointers and merges; the generated evidence-bounded entity packs and their pinned index ([ADR-0007](adr/0007-evidence-bounded-registry.md)) |
| `assets/`, `data/catalogue/` | The generated entity art pack — marks, manufacturer profiles, the provenance manifest and its checksums — and the airline catalogue, which is a library tier and never a denominator ([ADR-0009](adr/0009-library-collection-artwork.md)) |

### Durable contracts

- **Schema v2** is declared once in `schema/archive.json`; JS and Python
  runtimes are generated. Boot migrates older databases forward and keeps a
  pre-migration copy.
- **Research runtime.** Each execution has a `research_runs` row and a
  monotonically increasing fence. Result, checkpoint and retry writes require
  the same fence, run id and `running` status. A checkpoint after every
  observation window allows resume; tool calls carry an idempotency key so a
  replay returns the recorded value.
- **Workflow runtime.** The generic kernel stores runs, tasks, events,
  approvals and per-task/traveller budget in `workflow_*` tables. Every
  mutation checks the tenant from the authenticated principal and the
  fence; the verification adapter pauses for traveller approval before
  any archive write and commits change sets idempotently with CAS.
- **Agent team routing.** `server/agent_team.py` picks L0-L4 from draft
  completeness and the conflict/gap state, and writes the chosen level and a
  non-empty reason to `agent_runs`; L2+ rows cannot be stored without one.
  Skill files under `skills/` declare schemas, allowed tools, coverage and
  an eval reference, with no numeric budget defaults; per-level budgets
  come only from optional configuration and an unset level cannot spend.
  Tool results are untrusted data and cannot change permissions or trigger
  actions.
- **Public snapshot.** `SNAPSHOT_FIELDS` is the allow-list; anything else is
  rejected. `coverage` is `{seen, total}` per entity class. The content-consistency
  hash is a SHA-256 hash over the canonical payload, verified identically in
  Node and the browser. Revocation recomputes it with `revokedAt`.
- **Memory and dated facts.** Schema v8 adds `memory` and `entityFacts` to the archive (and to the SQLite relations) with additive migration from v7; items store source and updated time, exports use `aerion-memory-v1`, and deletion removes the item. `data/curation/temporal.json` pins curated entity facts with `validFrom`/`validTo`; resolution at a date never falls back to today's value, and a missing fact is `unknown`. Rarity for fact-backed dimensions is `not_assessed` below the sample floor.
- **Sentinel watches.** Additive `sentinel_*` and `watch_*` tables store watch specs, run/event history, notifications with stable dedup keys, push subscriptions (endpoint and keys only, never notification history) and one node-generated VAPID key pair. Each run acquires a lease with a monotonic fence; failures back off within the watch frequency. Change detection is stateful and deterministic: a new carrier is compared with the known set, an aircraft-type match carries a dedup key, and an offer finding is identified by offer id, amount and currency and is re-priced before delivery. Policy defaults approved by the Owner (2026-12-19): quiet hours 22:00–08:00 local (editable/disableable), digest opt-in at 09:00 local with immediate as the default, minimum interval 1h/default 6h, budget 3 notifications per watch per local day (digest counts once), cooldown 6h, TTL 24h, subscription removal on invalid endpoint and prune after 90 days without a successful delivery. Web Push is the only channel: the node signs with its own VAPID key and encrypts each payload; the browser selects the push service, and delivery uses no mail provider.
- **Four states.** `OBSERVED`, `SCHEDULED`, `ANNOUNCED`, `INFERRED` are never
  merged; `Unknown` is a visible value. A great-circle estimate is never
  rendered as a schedule or an operated aircraft.
- **Local sessions.** `aer1s_<id>.<secret>` and `aer1i_<id>.<secret>` tokens are
  opaque; the control database stores only a SHA-256 digest. Browsers receive an
  HttpOnly `SameSite=Strict` cookie; only requests without Fetch Metadata
  headers (CLI, tests) get the bearer token in JSON. Rotation, switch and logout
  revoke the presented session. Roles are `owner > editor > viewer`; `GET` needs
  `viewer`, writes need `editor`, membership and workspace lifecycle need
  `owner`, and the last owner cannot be demoted, removed or leave.
- **GitHub identity.** A session records how it was minted (`auth`: `local` or
  `github`) and the provider subject it proved, never a pointer to a binding
  row. A binding is `provider + numeric account id + member`; the login is
  display only. Sign-in resolves an existing binding and never creates a member
  or matches an email. An identity session switches only to workspaces bound to
  the same account, and the binding is deleted when the member is removed or
  leaves and when the workspace is deleted or discarded.

### Agent inference boundary

The research worker is deterministic. An optional inference adapter
(`server/inference_adapter.py`) lets a model on the user's own machine propose
an ordered list of read-only tools; the proposal is checked against the tool
allow-list and nothing runs inside the adapter. The proposal is recorded in the
event history and is not carried out: the worker runs the same tools in the
same order as without a model (default signed off by Chief acting for Owner,
2026-12-30: [record](https://github.com/HugoXK/aerion/issues/165#issuecomment-8205084138),
[appendix](https://github.com/HugoXK/aerion/issues/165#issuecomment-8205260180),
[decision](https://github.com/HugoXK/aerion/pull/318#issuecomment-8194424781)). The
worker keeps the same `ToolRegistry` (`server/research_runtime.py`): every call
is checked against
the allow-list and reported, and a write or external tool runs only through a
single-use approval record (`server/agent_policy.py`). Allow-list decisions,
tool calls, approvals, failure reasons and the bounded model output are stored
in the owner-only event history (`server/agent_history.py`). Rows carry the
tenant of the workspace: its id on a hosted node, `local` on a personal node.
The owner deletes the history through `POST /api/agent/history/delete`, all of
it or one run at a time. The deletion and its `audit` row are one transaction,
and on a hosted node the registry's audit log records the owner who asked.
Nothing reads it over HTTP yet.

Configuration contract (default signed off by Chief acting for Owner, 2026-12-30: [record](https://github.com/HugoXK/aerion/issues/165#issuecomment-8205084138), [appendix](https://github.com/HugoXK/aerion/issues/165#issuecomment-8205260180), [decision](https://github.com/HugoXK/aerion/pull/318#issuecomment-8194424781)):

| Variable | Meaning | Default |
| --- | --- | --- |
| `AERION_LOCAL_MODEL_URL` | Loopback OpenAI-compatible endpoint, shared with the capture model | Unset: no model, so no adapter |
| `AERION_LOCAL_MODEL_NAME` | Model id sent in the request | `local-model` |
| `AERION_LOCAL_MODEL_TIMEOUT` | Request timeout in seconds, at most 10 | `5` |
| `AERION_AGENT_ADAPTER` | Set to `1` to let the agent use the model | Unset: the agent stays deterministic |

To disable the adapter, unset `AERION_AGENT_ADAPTER` or set it to any other
value; the capture model keeps working. A host that is not loopback is refused
before any request is made. The adapter adds no egress host (ADR-0015) and no
runtime dependency. One call sends the text of the research request and the
names and descriptions of the read-only tools; no ledger row and nothing else
leaves the node.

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

Shipped locally (PR-44): one node, several workspace databases, opaque sessions,
one-time invites, owner/editor/viewer roles, bounded audit and export-then-delete.
Access review (PR-50) adds pre-acceptance invite revocation, scoped session
listing and per-device revocation, and an explicit ownership transfer in one
audited transaction. It is a workflow boundary for people who share one machine,
not an operating-system security boundary; see `docs/THREAT_MODEL.md`.

Shipped locally (PR-64): sign in with GitHub as an OAuth web application with
PKCE, behind `AERION_GITHUB_CLIENT_ID` and `AERION_GITHUB_CLIENT_SECRET`.
`AERION_PUBLIC_ORIGIN` turns the node into a hosted node: `Secure` cookies,
HSTS, no owner re-entry by email, a bootstrap token for the first owner, and no
email-based switching, listing or deletion of another workspace
([ADR-0012](adr/0012-github-identity.md)). The session gate carries the sign-in
button, and a hosted node that has no owner asks for the bootstrap token in the
claim form.

Shipped locally: self-service tenants behind `AERION_SIGNUP=open`. An unbound
GitHub account opens one personal workspace of its own and signs in; the address
is the account's own noreply address and nothing is read from the profile. The
node refuses sign-ups until it has an owner, and `AERION_MAX_WORKSPACES` /
`AERION_MAX_TENANTS` bound one account and one node
([ADR-0018](adr/0018-cloud-sign-up.md)).

Shipped locally: an operator console for tenants behind `AERION_ADMIN_TOKEN`
or a mode-checked `0600` token file (`AERION_ADMIN_TOKEN_FILE`, re-read per
request for rotation and labelled identities)
([ADR-0020](adr/0020-operator-console.md)). `/api/admin/*` exists only when a
token source is configured, takes the token as a bearer header and never a
session, and returns metadata only. Suspension revokes a workspace's sessions and refuses
every way in until it is resumed; deletion exports first and refuses the last
workspace. The console is a standalone page the app does not link to and the
service worker never caches.

Shipped locally: the hosted kit in [`deploy/hosted/`](../deploy/hosted) — the same
image behind one trusted proxy hop, with an environment file, an nginx example
and a backup that verifies and restores
([ADR-0021](adr/0021-hosted-launch-kit.md)); the runbook is
[`docs/DEPLOY.md`](DEPLOY.md). The node still terminates no TLS (the edge does),
pending state is in memory (one process), and the real GitHub path has not been
run against GitHub because no OAuth App is registered.

Planned (issues #62 to #82): the aviation agent platform. Schema v4 separates
a draft, a flight occurrence and a passenger experience, and attaches evidence
to fields ([ADR-0013](adr/0013-schema-v4-flight-facts.md)); a model may draft,
plan and explain, but a fact enters the archive only with evidence a
deterministic verifier re-derives ([ADR-0014](adr/0014-agent-boundary.md));
the service may reach the network only for tools a traveller has enabled, from
the service process, through an allow-list checked before DNS
([ADR-0015](adr/0015-tool-egress.md)); the six worlds stay until the six
spaces are decided ([ADR-0016](adr/0016-six-spaces.md)).

Shipped (issue #64): `schema/archive.json` is version 5. A change set is a
proposal — the items, the leg revisions they were computed against, and an
idempotency key — and it never writes a leg by itself
([ADR-0017](adr/0017-ledger-change-sets.md)). An import files the file as an
evidence artefact plus one change set; the traveller approves it in a queue
under the ledger; the commit is a compare-and-swap on every named leg, so a
stale proposal cannot overwrite a newer manual edit and a replay writes
nothing twice. Not shipped: syncing `changeSets` between devices (#84) and any
agent that would propose.

Shipped (issue #63): `schema/archive.json` is version 4. Every leg carries an
`occurrence` and an `experience` derived from the traveller's own status, the
archive holds `drafts`, `assertions` and `artifacts`, and a collection unlocks
only from a confirmed or evidenced passenger experience. The drafts surface
lives under the ledger, and the v3-compatible export is a projection that asks
before it drops anything. Not shipped: syncing the three new collections
between devices (a merge carries them over untouched and never drops them), the
verification engine that would set a fact from an assertion, and every other
part of the platform — the service still reaches only the two GitHub hosts, and
no model surface exists. Schema v5 later added the change-set queue, so an
import no longer writes a leg directly.

Still planned for the hosted service:

- **Users** authenticate with email magic links, OIDC (Google, Apple) and
  passkeys. Sessions use short-lived access tokens and rotating refresh tokens.
  GitHub sign-in is the first provider and already exists locally (PR-64).
- **Isolation:** `workspace_id` on every domain row, application-level scoping,
  and Postgres row-level security. Cross-tenant reads are tested negatively in
  CI, not assumed. Today's local isolation is physical: one SQLite file per
  workspace instead of shared rows plus a policy.
- **Local node tokens** are scoped to one workspace, revocable, and never carry
  model or payment credentials.

### Sync

Shipped locally (PR-45): append-only operations with field-level merges, in the
same per-workspace SQLite file. There is no background replication and no
server authority.

- Every local save and restore writes only the fields that changed into
  `sync_ops` (tagged with its `collection`), plus one last-writer register per
  field: flights keep `sync_fields`/`sync_entities`, while drafts, assertions,
  artifacts and change sets use the additive `sync_item_fields`/`sync_items`
  tables. Entity rows carry the natural key (or item id) and a tombstone.
- A bundle is a plain JSON file (`aerion-sync-v1`) of operations after a cursor.
  Two devices exchange files; `GET /api/sync/changes` can also be read with an
  optional `aer1p_` pairing token, which is read-only and revocable. Operations
  are ordered artifacts, flights, drafts, assertions, change sets on merge.
- Flights merge on the natural identity (`date, from, to, marketing carrier,
  flight number`, fallback `date, from, to`). Two offline-created ids for one
  identity converge on the smaller id instead of failing the archive's
  duplicate-key rule. The four newer collections merge per field on item id with
  the same last-writer-wins rule and tombstones.
- Field conflicts resolve last-writer-wins with `(timestamp, device id)`. The
  losing value is kept in `sync_conflicts`; the UI can restore a flight field,
  which becomes a new local edit. Deletions are tombstones and beat older edits.
  A dangling draft/assertion/change-set reference is kept in the sync store,
  reported as a `__reference__` conflict and withheld from the materialised
  archive until the artifact or draft arrives; a change set syncs only as a
  proposal, and a stale `base` revision against the local leg is reported as a
  `__base__` conflict without writing a leg.
- A bundle from another workspace epoch is refused once the local node has
  data; an empty node adopts the epoch. After a bundle merges, the server
  materialises the touched flights and the four synced collections (with
  artifacts before their dependants) while keeping missions, wishes, audit,
  memory and entity facts.
- Research runs do not sync while running; a finished run syncs its report and
  evidence as immutable records (hosted, planned).

Still planned for the hosted service: server-authoritative replication,
vector-clock instead of wall-clock ordering, PWA background sync and encrypted
transport. The local bundle is a workflow for one person's devices, not an
availability or confidentiality guarantee; see `docs/THREAT_MODEL.md`.

### Circle (local sharing and social graph)

Shipped locally (PR-46) in `server/circle.py`, in the same per-workspace
database. It is a file-exchange protocol, not a hosted social network: every
document is a JSON file sealed with a content-consistency hash that the user moves by hand.

| Scope | Visible to | Default |
| --- | --- | --- |
| `private` | The workspace | Flights, registrations, notes, seats |
| `passport` | Anyone with the file or `/passport.json` | Handle, avatar, month-level aggregates, public snapshot |
| `followers` | Accepted follows, per selected leg | Allow-listed flight fields and an explicit trip report |

- A **passport** embeds the existing public snapshot v3 (with its
  content-consistency hash) and adds a stable `pp_<32hex>` id, handle,
  display name, initials avatar and month-level `{month, flights, km}`
  aggregates. The current format `aerion-passport-v4` adds an `issuer`
  (`keyId`, `algorithm: "Ed25519"`, `publicKey`) and a real Ed25519
  `signature` over the canonical passport content; a device-local key pair is
  generated on first publish. Peers pin a key by fingerprint only after
  explicit confirmation, rotation creates a new key id and re-signs, and the
  holder signs revocation. Existing `aerion-passport-v3` documents remain
  accepted as unsigned content-consistency-hash documents and are labelled
  honestly with a re-publish-as-signed offer. See
  [ADR-0032](adr/0032-signed-passport-v4.md). The server derives months from
  `flown` and `diverted` legs only; scheduled, cancelled and unknown legs never
  enter the document. Dates, routes, flight numbers, registrations, seats and
  notes are absent.
- A **follow** is a two-sided handshake of `aerion-follow-v1` documents, each
  sealed with a content-consistency hash:
  request → import → accept → import. A pending request grants nothing, and a
  follow never grants ledger access. Both sides must hold an accepted state
  before either can share.
- A **shared logbook** (`aerion-logbook-v1`) is an explicit, per-leg opt-in.
  The allow-list is `date, from, to, marketingCarrier, operatingCarrier,
  flightNumber, aircraftActual, status` plus an optional user-authored trip
  report attached to that leg. Importing writes only Circle tables, never
  `state`.
- **Blocks** are local `peer_id` block rows. Blocking removes follows, rejects
  new documents from that peer and revokes affected shares. **Reports** are a
  local moderation queue (`spam`, `harassment`, `impersonation`, `privacy`,
  `other`), visible to the owner; `remove` blocks the peer. There are no DMs and
  no global follower counts.
- A **flight twin** is computed locally as the intersection between an imported
  shared logbook and the local flown legs on the same flight identity. It is
  bound to one accepted, non-blocked, non-revoked peer and is never aggregated
  across peers, so it cannot become a leaderboard.
- The content-consistency hash is a SHA-256 hash. It proves integrity and
  revocation, not human identity; trust is the out-of-band exchange itself. See
  `docs/THREAT_MODEL.md` for that limit.
- Still planned for the hosted service: server-side identity, discovery,
  follower counts, push notifications, encrypted transport and a published
  transparency report.

### Safety and operations

- Rate limits per IP and per workspace; upload and export size caps.
- Report queue with a published content policy and a transparency report.
- Per-tenant envelope encryption; deletion destroys the DEK and hard-deletes
  rows within 30 days. Backups expire on the same schedule.
- Audit events for publish, revoke, share, role change and deletion, each naming
  an actor, a target, an outcome and the request it belonged to. The node
  already records them that way in the control database and in every workspace,
  and records an attempt that did not happen
  ([#371](https://github.com/HugoXK/aerion/issues/371)); the retention period
  and whether an export carries actor names are still decisions to take.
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
| Local accounts, sessions, roles, invites, audit | Shipped behind `--tenancy`; invite/session revocation and ownership transfer included |
| Sign in with GitHub | Shipped behind `--tenancy` with the two client variables; the session gate shows the sign-in and link buttons when the node reports GitHub as configured (`src/session-gate.mjs:146`, `:40`) |
| Other OIDC providers, magic links, passkeys | Planned |
| Postgres, RLS, migrations | Planned |
| Multi-device sync and conflict UI | Shipped locally (JSON bundles) |
| Passports, follows, shared logbooks, twins, moderation queue | Shipped locally (JSON files) |
| Cloud tenant subscription, plan quotas, unpriced invoices and loopback model key | Shipped behind `--cloud` / `--tenancy` (`server/billing.py`); provider adapter is a stub |
| Provider-call metering, node-level operator provider-spend quota and price table, operator cost report | Shipped (`server/provider_spend.py`, additive `billing_provider_usage` table in `server/billing.py` and node carry-over `provider_spend_ledger` in the control database); operator-only, no quota default, no admin write API |
| Payment processor, checkout, tax and hosted billing database | Planned |
| Offline write queue and background sync | Planned (reads already work offline) |
| Native mobile apps | Planned (installable PWA first) |
| Hosted deployment | Not deployed; [#106](https://github.com/HugoXK/aerion/issues/106) tracks the go-live |

Nothing in section 2 is implied by the current release. The beta has no
telemetry and no paid API; identity is local and opt-in, and the hosted
account system is merged and not deployed
([#106](https://github.com/HugoXK/aerion/issues/106)).
