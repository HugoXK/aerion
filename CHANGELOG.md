# Changelog

All notable changes to Aerion are recorded here. The project is a local-first,
single-user product; a version number is a statement about verified behaviour,
not a promise of hosted availability.

## [Unreleased]

Nothing yet.

## [1.2.0] — 2026-12-21

The first official (non-beta) release, per
[ADR-0033](docs/adr/0033-official-release-v1-2-0.md). It supersedes
`v1.1.0-beta.1` (2026-12-12) with a second interface generation (the Atelier
shell), a hosted node an operator can run, the verification stack, leg
attachments, personal memory and the archive schema moving v3 → v8. The
version is a minor bump because the scope grew; nothing a beta user had is
removed — older archives migrate forward and the classic interface remains.
The #4 admission items (two-reviewer evidence admission, production review)
are open, not claimed passed; see **Known limitations** below.

The tagged tree also contains three pull requests that merged into `main`
after this entry was written: #256 (Atelier scenes recover missing backdrops),
#257 (local-only voice input and transcript review in Home and Capture) and
#258 (microphone clips recorded, reviewed and downloaded). They are in
`v1.2.0`; the interface cache and first-visit numbers below are the ones
measured on the tagged tree.

### Added

- **Signed passport v4.** `aerion-passport-v4` adds a device-local Ed25519
  key pair per traveller, `issuer: {keyId, algorithm, publicKey}` and a real
  Ed25519 signature over canonical passport content, implemented with
  stdlib-only `server/ed25519.py` on the node and WebCrypto verification in
  `src/passport-crypto.mjs` (RFC 8032 vectors plus a Python→JS cross-check).
  Peers pin a key by fingerprint only after explicit confirmation; a rotated
  key requires confirmation again. Rotation is traveller-initiated via
  `POST /api/circle/passport/rotate` (new key id + re-sign); there is no
  automatic period, expiry, escrow or recovery. Revocation is re-signed by the
  holder, and nodes may delist an imported passport locally without forging a
  revocation. Pinned v4 identities cannot be downgraded by an unsigned v3
  document or replaced by a follow/share signed with another key, revocation
  memory rejects replay of an older document, and a rejected or revoked
  document never pins its key. A revocation is trusted only when signed by an
  existing matching pin; unknown, unpinned or mismatched issuers (and unsigned
  v3 revocations) return `revoked_passport` without mutating state. Typed
  errors are `invalid_passport`,
  `tampered_content`, `unknown_issuer` and `revoked_passport`; Ed25519
  verification rejects small-order points. Existing `aerion-passport-v3`
  documents remain accepted as unsigned content-consistency-hash documents and
  are labelled honestly with a re-publish-as-signed offer. No new egress,
  npm dependency, schema/archive change or service-worker version bump. See
  [ADR-0032](docs/adr/0032-signed-passport-v4.md).
- **Durable research runtime (PR-39).** Every research execution now gets a
  fence token, a `research_runs` row and a checkpoint at the evidence stage. A
  cancelled, expired or replaced run cannot publish over the current result;
  a late write is recorded as `discarded`. Retries are bounded by
  `maxAttempts` (1–5) with 5/20/80/300-second backoff and a typed
  `failure_kind` (`timeout`, `internal`, `lease_expired`, `mission`,
  `approval`, `tool_budget`).
- **Bounded tool registry and approval gate.** `server/research_runtime.py`
  allow-lists every tool, records a SHA-256 idempotency key per call, enforces
  the wall-clock and tool-call budgets, and refuses a `write`/`external` tool
  without an approved `research_approvals` record.
- **Scheduled briefs.** `mission.schedule` (`intervalSeconds` 60–86400) runs a
  brief immediately and then on its interval. Selecting a candidate or saving a
  post-flight review pauses the schedule; the dossier shows the next run,
  pauses/re-enables it and exposes run history, events and approvals.
- **Runtime observability.** `GET /api/research/:id/events` and the dossier
  timeline expose run starts, tool calls, retries, discards and schedule
  changes. Events are bounded to the newest 200 per brief.
- **Optional local model drafting (PR-40).** `POST /api/research/draft` asks a
  loopback OpenAI-compatible endpoint to turn a free-text brief into Mission
  DSL fields. The adapter is off by default, sends only user-authored fields
  (never the ledger), accepts a strict JSON schema, and falls back to the
  deterministic compiler on any error. It fills only blank fields: explicit
  origins, distance, aircraft, airline and cabin always win. A draft never
  creates a research row, calls a tool, generates evidence or publishes.
- **Offline draft evaluation.** `npm run plan:eval:check` runs eight scripted
  cases for plan validity, scope preservation, refusal accuracy, unknown
  preservation, evidence provenance and determinism without a network.
- **Flight-facts schema v4 (#85, [ADR-0013](docs/adr/0013-schema-v4-flight-facts.md)).**
  Every leg now separates what happened to the flight (`occurrence`) from
  whether the traveller was on it (`experience`), with `drafts`, `assertions`
  and `artifacts` collections. A planned leg is never a flown leg, and a
  collection lights only from a confirmed passenger experience.
- **Ledger change sets v5 (#86, [ADR-0017](docs/adr/0017-ledger-change-sets.md)).**
  A proposal is not a leg: an ingest writes a `changeSets` document with the
  revisions it was computed against, and approval applies it once or rejects
  it. Imported backups restore drafts, assertions, artifacts and change sets
  (#84).
- **Paste-channel ingestion v6 (#96, [ADR-0019](docs/adr/0019-pasted-itinerary-ingestion.md)).**
  Pasted itinerary text becomes drafts and one reviewed proposal instead of
  rows; a boarding pass read on device (native barcode, never OCR) files a
  redacted proposal (#66).
- **Carrier lifecycle (#98, [ADR-0022](docs/adr/0022-carrier-lifecycle.md)).**
  A carrier that ceased operating stays collectable — a leg flown before the
  last day still lights the collection — and a pasted leg dated after a
  carrier's last day is flagged instead of silently accepted.
- **Leg times v7 (#108, [ADR-0030](docs/adr/0030-leg-times.md)).** A leg states
  the clock someone wrote: `departureTime`, `arrivalTime`, `arrivalDate` and
  optional IANA zones, recorded as local airport times; UTC is derived only
  when both zones are present, never guessed.
- **Personal memory and time-versioned facts v8 (#76).** The `memory` and
  `entityFacts` collections hold the traveller's own authorised preferences
  and dated facts about entities; deleted memory stays out of node snapshots
  and browser backups; a conditional agent team (L0–L4 router, #75) and a
  memory panel load on demand under the first-visit budget.
- **Leg attachments (#116).** Image and PDF evidence attached to a leg with
  device-local bytes (browser) or tenant-scoped artefact storage on a hosted
  node (#73), verified thumbnails, zip export/import, a CSP-bounded preview
  and session-bound saves (#189). The product cap is 25 MB per file
  (413 `too_large`), decided on #116; the schema ceiling is 100 MB.
- **Verification engine (#69, [ADR-0027](docs/adr/0027-flight-verification-engine.md)).**
  A leg is verified against its sources, identity before facts: the engine
  proposes the source answer that states a basis (#140), keeps unknown as
  unknown, and its gold labels come from raw rows, not from planner output.
- **Verification workbench (#70) and workflow runtime (#71).** A durable
  workflow kernel with a verification adapter, and a room that drives it:
  bounded runs, checkpoints, evidence and review, all behind a read-only
  archive posture.
- **Evaluations that can fail.** AviationBench stratified cases with injected
  provider faults (#72), the verify-eval suite (#115), and the agent-team and
  plan evaluations run offline in CI; a `fabricator` baseline must lose.
- **Node report queue (#115, [ADR-0031](docs/adr/0031-node-report-queue.md)).**
  A node with an operator may receive the five words of a data report;
  nothing about the traveller leaves the node otherwise.
- **Hosted-node operations (#112, [ADR-0028](docs/adr/0028-hosted-operations.md)).**
  Metrics, request ids, a scheduled verified backup, the traveller's support
  path and a hardened operator token file with rotation and a
  operator-configured failure threshold (#100).
- **Go-live probe (#130).** `node scripts/go-live.mjs` proves in one command
  whether a public origin actually reaches this Aerion node (8 checks).
- **First-run doors (#111, [ADR-0029](docs/adr/0029-first-run-and-settings.md)).**
  An empty archive offers three honest doors to the first lit collection
  instead of a blank page.
- **Hosted recovery (#101, [ADR-0023](docs/adr/0023-hosted-recovery.md)).** A
  hosted deletion decides twice and a restore leaves no live credential
  behind.

### Changed

- **Passport wording (#174).** The canonical SHA-256 over the public snapshot
  and Circle documents is called a content-consistency hash in the UI, widget,
  server messages and documentation; it proves consistency only, not issuer or
  human identity. The v3 `signature` wire field, error codes and verification
  behaviour are unchanged.
- Research responses add `schedule`, `nextRunAt`, `lastRunAt`, `finishedAt`,
  `failureKind`, `maxAttempts`, `checkpointStage`, `runCount`, `runs`,
  `events` and `approvals`; existing fields are unchanged.
- The add-flight/research form exposes an execution cadence and a retry limit.
  Imported backups continue to require an explicit retry and never restore an
  active schedule.
- `GET /api/session` reports the local-model status. The research form shows a
  draft control only when a loopback endpoint is configured; the deterministic
  create and research paths are unchanged when it is absent.
- **The entry document serves Atelier (#136, #178).** `/` opens the Atelier
  shell when an archive is available; every classic route, the sign-in flow
  and the offline boot keep working, and `classic.html` remains where it was.
  Route aliases are owned by Atelier with an action-ledger ratchet and a
  parity ledger (#200, #136) so a classic exit is never removed without its
  replacement being shipped.
- **The archive schema moved v3 → v8.** Every step is a declared migration
  ([`docs/MIGRATIONS.md`](docs/MIGRATIONS.md)); an older archive upgrades on
  load, a newer one is refused with `unsupported_future_version`, and the
  SQLite `schema_version` row stays authoritative.
- The interface cache moved to `aerion-shell-v47`; a first visit charges
  149.8 KB gzip over 47 files against the 200 KB budget, and the Atelier
  modules load on demand (Settings, passport, annual, share cards,
  attachments, memory). The release branch measured `aerion-shell-v44` and
  144.7 KB gzip over 45 files before #256, #257 and #258 merged into `main`.

### Interface

- **Bounded entity suggestions (#94).** Airport, airline, aircraft and
  wishlist code fields now use a shared ARIA combobox backed by ranked,
  normalised in-memory indexes and render at most 20 rows. The four native
  `<datalist>` elements — including the 9,054-option airport list that froze
  the renderer on focus — are gone. Chinese names, ICAO codes, airline
  reporting codes and aircraft IATA aliases are searched from the existing
  datasets, loaded lazily with a bundled fallback; the airport wishlist now
  offers suggestions while still validating codes on submit.
- **Horizon v2 (PR-41).** The whole interface is replaced by a printed-atlas
  language: warm paper, a permanent ink rail, one vermilion signal, editorial
  serif headings, mono facts and hairline structure. Radii are 2–12 px; the
  design tokens move to `2.0.0` with new `line-strong`, `accent-soft`, `hero-*`
  and `grid` roles. The gap, pattern and contrast rules are unchanged, and no
  route, id or form name moves.
- **Chart table / logbook shell (PR-43).** The sidebar and the KPI-card matrix
  are gone. A numbered masthead index (`01 桌面` … `10 设置`) sits above a paper
  context band; every page shares a kicker, serif title, full-width plate, ruled
  readout and ledger rows. The cover draws the world route plate from the same
  atlas camera, the atlas stacks its layer controls above the map on phones, and
  the annual page auto-frames the year and previews the self-contained share
  card. Existing ids, hash routes, four-state badges, focus rules and the
  skip/no-script fallbacks are unchanged; the visual baseline is regenerated at
  88 snapshots.

### The Atelier shell

The second interface generation: one native document (`next.html`, served at
`/`) bound to the node archive, with the classic document kept as the exit of
record for what Atelier has not replaced. Its routes are owned
(`today`/`flights`/`atlas`/`hangar`/`capture`/`explore`/`passport`/`annual`/
`sync`/`settings`) with aliases that never fall into an unknown-route panel,
an action ledger that ratchets shipped replacements in and a parity ledger
that records which classic capability is still behind the exit.

- **Flight lounge (#123, #122, #118).** The home is the archive: a boarding
  card for the selected next flight, an apron with the aircraft profile and
  operator colours, a research composer and the year's readout — no demo
  flights, no sample data.
- **Next-flight card (#195, #192).** One selected leg drives the boarding
  card, the apron art and the camera; a details dialog shows the leg with its
  provenance, and a leg that changed or vanished closes it with a stated
  reason. Timer delays are capped so a leg far in the future cannot freeze
  the clock.
- **Globe (#120, #134, #183, #193).** The archive projected as a globe with
  terminal lighting, factory profiles and operator liveries as schematic
  colour (never claimed as the real livery), interaction-only guidance and
  scroll-safe touch gestures at every audited width.
- **Home composer and mobile dock (#184, #185, #186).** One composer for
  research and capture with private selection pickers, docked above reserved
  space on phones and kept open while its chips and paste controls activate.
- **Explore inspector (#209).** Research candidates become inspectable
  claims with fact-state views, linked evidence and candidate comparison;
  the plan is reviewed inline before a job exists (#191).
- **Entity details (#201).** Aircraft, airlines and airports open inside the
  Hangar with identifiers, references and the report path, migrating detail
  state under the service worker.
- **Account gate and return (#203).** Atelier serves its own account gate,
  consumes join links and OAuth callbacks, and restores the exact route a
  sign-in interrupted; a revoked passport is refused, not re-asked.
- **Annual review and share cards (#216).** The annual route renders on
  demand from the same deterministic engine, with redaction previews and
  SVG/PNG downloads; the empty year says so.
- **Passport (#176, #216, #175).** An embeddable public passport page, and
  native management of the signed v4 passport: publish, verify, rotate,
  revoke, with pin confirmation on import.
- **Native settings (#214 slice 1).** Account session controls, workspace
  selection, member roster, invitations, active sessions and the identity
  audit render natively for workspace sessions; the module loads on demand
  and never enters the service-worker precache.
- **Archive posture and recovery (#204).** An archive posture resolver, a
  write boundary and a recovery UI: offline the shell renders the mirrored
  single-user archive read-only and refuses writes with a stated banner.
- **Capture (#66).** A boarding-pass barcode read on device files a redacted
  proposal; nothing is uploaded and no OCR is claimed.
- **Gates.** A route matrix (10 routes × 4 widths), an Atelier a11y/visual
  matrix in two locales, an on-demand smoke (`scripts/next-smoke.mjs`) and
  the first-visit budget keep the shell honest; the service worker cache is
  versioned (v47) and the previous cache is deleted on activate.

### Local identity and workspaces (PR-44)

- **Opt-in local tenancy.** `python3 server/service.py --tenancy` (or
  `AERION_TENANCY=1`) adds a control database plus one SQLite file per
  workspace. The default single-user loopback service is unchanged and creates
  no identity tables.
- **Session gate.** The first owner is claimed on loopback; the browser receives
  an HttpOnly, `SameSite=Strict` cookie. CLI and tests receive an opaque bearer
  token (`aer1s_…`) only when the request carries no Fetch Metadata headers. The
  control database stores a SHA-256 digest, never the token.
- **Roles and invites.** `owner > editor > viewer` is enforced per request:
  `GET` needs `viewer`, writes need `editor`, and member/workspace management
  needs `owner`. One-time `aer1i_…` invite links expire after 24 hours. The last
  owner cannot be demoted, removed or leave, and a member cannot change their
  own role.
- **Export-then-delete.** Deleting a workspace requires its exact name, refuses
  the current and last workspace, writes a complete private export to
  `exports/`, then revokes its sessions and removes the database with its
  `-wal`/`-shm` files.
- **Audit and panel.** Workspace, membership, invite, session and deletion
  events are recorded without tokens (bounded to 200 rows). `#/settings` gains
  a workspace panel: role, switcher, roster, pending invites, recent events,
  session rotation/logout/leave, import and export-then-delete. A viewer sees
  the roster and audit with no write controls.
- **Tests and gates.** `server/test_tenancy.py` covers forgery, expiry,
  rotation, the role matrix, one-time invites, cross-workspace refusal and
  deletion; `npm run test:tenancy` drives the real HTTP service and two browser
  contexts. CI runs both.

### Device sync (PR-45)

- **Append-only, file-based sync.** Each workspace now records only the fields a
  save or restore changed in `sync_ops`, keeps one last-writer register per
  field in `sync_fields`, and stores the natural key plus a tombstone in
  `sync_entities`. The first open of a pre-sync database bootstraps one
  operation per existing flight.
- **Bundles.** `GET /api/sync/changes?since=` exports an `aerion-sync-v1` JSON
  file and `POST /api/sync/merge` accepts one. Operations are idempotent by
  `opId`; flights with the same natural identity fold onto one entity even when
  two devices created different ids offline.
- **Conflicts.** Fields resolve last-writer-wins with `(at, deviceId)`; the
  losing value stays in `sync_conflicts` and the settings panel can keep it or
  restore it, which becomes a new local edit. Deletions are tombstones and beat
  older edits. A bundle from another workspace is refused with `409` once the
  node has data.
- **Read-only pairing.** Owners can mint an `aer1p_…` token that can only read
  the changes bundle over loopback. The database stores a SHA-256 digest, the
  token is shown once and revocation applies to the next request.
- **Surface and limits.** `#/settings` gains a sync panel for export, import,
  conflict resolution, pairing and revocation; a viewer sees no write control.
  Clocks are wall clocks and bundles are plaintext, so ordering is not causal
  and the file is not encrypted; both are documented in `docs/THREAT_MODEL.md`.
- **Tests and gates.** `server/test_sync.py` covers field merges, idempotency,
  forced conflicts, tombstone precedence, epoch refusal, duplicate natural
  identity, validation and token scope; `npm run test:sync` drives three real
  services and a browser. CI runs both.

### Circle (PR-46)

- **Passport v3.** `server/circle.py` adds a stable `pp_<32hex>` passport,
  handle, display name, initials avatar and month-level aggregates, embedding
  the existing public snapshot v3 with its content-consistency hash. Months are derived from `flown` and
  `diverted` legs only; dates, routes, flight numbers, registration, seat and
  note never enter the document. Publishing computes its content-consistency hash and serves it at
  `/passport.json`; revoking recomputes it with `revokedAt` and invalidates follows.
  New flown legs mark the panel stale until the passport is republished.
- **Two-sided follows.** A follow is a request and an acceptance, each carrying a content-consistency hash,
  both imported by hand. A pending request grants nothing, and a follow never
  grants ledger access. Blocks remove follows and reject new documents.
- **Allow-listed shared logbooks.** A share contains only the selected legs and
  the documented allow-list plus a user-authored trip report. Importing writes
  only Circle tables, so `/api/state` is unchanged. Revoking a share makes the
  old file unacceptable.
- **Flight twins.** Local comparison intersects an imported shared logbook with
  the local flown legs on the same flight identity. It is bound to one accepted,
  non-blocked, non-revoked peer and never aggregates into a leaderboard.
- **Safety.** Local reports (`spam`, `harassment`, `impersonation`, `privacy`,
  `other`) feed an owner-only moderation queue; `remove` also blocks the peer.
  Documents are capped at 512 KB with per-table row caps; the content-consistency
  hash is a SHA-256 hash, not proof of human identity.
- **Surface and tests.** `#/circle` adds the passport, month aggregates,
  imports, follow states, share builder, trips, twins and safety queue; a
  viewer sees no write control. `server/test_circle.py` covers the protocol and
  abuse cases, `npm run test:circle` drives two real services and Chromium.

### Cloud billing and usage (PR-47, PR-48)

- **Tenant subscription.** A cloud workspace starts on the Free plan; a
  self-hosted node uses the `self_hosted` plan and is not a cloud tenant.
  `server/billing.py` records plan, status, seats, period and a provider-neutral
  link. `--cloud` enables a single-user tenant, `--tenancy` enables one tenant
  per workspace, and `AERION_CLOUD=0` disables quotas for local tests.
- **Quota enforcement.** Free allows 10 new research briefs per natural month.
  The effective limit is the lower of the plan allowance and an optional owner
  self-cap (`0–10000`, off by default). The plan limit returns
  `409 plan_quota_exhausted`; the self-cap returns
  `409 research_budget_exhausted`, both before a row is created. Existing
  research, scheduled runs, the ledger, map and passport are unaffected.
- **Provider-neutral plans.** Pro, Crew and Supporter are listed with their
  entitlements but carry no price (`amount: null`, `pricing: unpublished`) and
  cannot be activated while the provider adapter is disconnected. A paid-plan
  change returns `409 payment_provider_unavailable`; switching back to Free is
  a local downgrade. No checkout, webhook, tax or collection is claimed.
- **Invoices and reconciliation.** A month can be issued once as an immutable
  `aerion-invoice-v1` document with the plan snapshot, line items, a SHA-256
  content hash, `charge: none`, a null amount and
  `collection: not_collected`. The current month is `open`; an older month is
  `closed`. Reconciliation re-checks the hash, quantities and totals, and
  reports usage added after an open invoice without rewriting it. Invoices
  contain no flights, notes or key.
- **Bring your own loopback key.** The owner can store a 16–256 character key
  in a `0600` file beside the workspace database. It is sent only as a Bearer
  header to the loopback model endpoint, never returned by the API, and never
  copied into SQLite, the backup archive, logs or the browser. Rotation
  replaces the file; revocation removes it. A `401`/`403` from the gateway
  falls back to the deterministic compiler with `reason=unauthorized`.
- **Surface and tests.** `#/billing` shows the tenant plan, period, seats, quota,
  usage, invoices and key status; a viewer sees no plan/self-cap/invoice write
  control and no key panel. `server/test_billing.py` covers the catalogue,
  quota, provider refusal, fake-provider activation, invoices, tampering and
  key storage; `npm run test:billing` drives a real cloud service and Chromium.

### Workspace access review (PR-50)

- **Revocable invites.** A pending one-time invite can be revoked by an owner
  before acceptance (`POST /api/workspaces/<id>/invites/<invite>`), which
  invalidates the token immediately and records `invite.revoked`. The control
  database gains an additive `revoked` column on first start; existing installs
  keep their members, sessions and invites.
- **Active-session review.** `GET /api/workspaces/<id>/sessions` lists active
  sessions for the workspace with member, creation, last use and expiry. An
  owner sees every session; any other member sees only their own. Session
  handles are opaque and never contain a token or digest.
- **Per-device revocation.** A member can revoke their own other sessions; an
  owner can revoke any session in the workspace. Revoking the current session is
  refused in favour of logout. Each revocation is audited as `session.revoked`.
- **Explicit ownership transfer.** `action: "transfer"` promotes another member
  and steps the actor down to editor in one transaction instead of asking the
  new owner to demote the old one. The old principal becomes editing-only on its
  next request, and `member.ownership_transferred` is recorded.
- **Surface.** The settings panel lists pending invites with a revoke action and
  active sessions in a new table with per-device revoke; the member roster adds
  an owner-only transfer action. The audit labels cover all three events.
- **Tests.** Four new `server/test_tenancy.py` cases cover invite revocation,
  scoped session review and revocation, atomic ownership transfer and the
  additive migration. `scripts/tenancy-smoke.mjs` exercises the HTTP routes and
  drives the browser through session revoke and invite revoke. Python tests:
  219. JS tests remain 196.

### GitHub sign-in and hosted-node rules (PR-64)

- **Sign in with GitHub (backend only).** With `AERION_GITHUB_CLIENT_ID` and
  `AERION_GITHUB_CLIENT_SECRET`, `GET /api/auth/github/start?intent=link|signin`
  runs an OAuth authorization-code flow with PKCE (S256) and `scope=read:user`;
  `GET /api/auth/github/callback` exchanges the code, reads the account and
  redirects to `/?github=linked`, `/?github=signed_in` or
  `/?github_error=<fixed code>`. The single-use `state` is bound to an HttpOnly
  `SameSite=Lax` cookie, lives ten minutes and is never echoed. No `src/` file
  changes: the sign-in button follows the interface refactor.
- **The account id is the identity.** Only GitHub's numeric id and the login are
  stored. Sign-in resolves an existing binding and never creates a member or
  matches an email; linking needs the live session that started it and replaces
  it. A GitHub session switches only to workspaces bound to the same account.
  The access token is dropped after the callback and is never stored, logged,
  audited or returned.
- **Hosted-node rules.** `AERION_PUBLIC_ORIGIN` requires the identity layer,
  adds `Secure` to cookies and HSTS to responses, refuses owner re-entry by
  email, refuses the first claim unless the node has no owner and the request
  carries a matching `AERION_BOOTSTRAP_TOKEN`, and stops local sessions from
  switching to, listing or deleting another workspace. The last owner of a
  hosted workspace cannot unlink. Bindings are deleted when a member is removed
  or leaves and when a workspace is deleted or discarded.
- **Egress.** Two endpoints only — `github.com/login/oauth/access_token` and
  `api.github.com/user` — checked against a two-host allow-list before DNS,
  with no redirects, no proxy, a five-second timeout and a 64 KB cap.
- **Interface.** `GET /api/session` reports `github` and `hosted`;
  `GET /api/session/identity` lists the caller's bindings and
  `POST /api/session/identity/github/unlink` removes one. A node without the
  identity layer has no GitHub routes; a node without the two client variables
  answers `unconfigured`.
- **Tests and limits.** 277 Python tests: 23 for the client, 19 for the URL
  guard, 29 for tenancy and 16 that drive the real service over HTTP against a
  fake GitHub. `npm run test:tenancy` covers the start redirect and the state
  gate without a network. The real GitHub path is not verified — no OAuth App is
  registered — and a node must be one process, because pending state is in
  memory.

### Hosted node

- **Cloud claim and tenants (#90, [ADR-0018](docs/adr/0018-cloud-sign-up.md)).**
  `--cloud` lets one node claim its owner in the browser and open itself to
  tenants; the single-user default is unchanged. `--tenancy` keeps its
  one-workspace-per-tenant shape.
- **Operator console (#92, [ADR-0020](docs/adr/0020-operator-console.md)).**
  Token-only admin routes let the operator see, stop and remove tenants, with
  export-before-delete and an audit that carries no private detail; the token
  lives in a `0600` file, rotates, and its failure threshold is
  operator-configured (#100).
- **Launch kit (#93, [ADR-0021](docs/adr/0021-hosted-launch-kit.md)).**
  `deploy/hosted/` ships the compose file (image `aerion:1.2.0`, published on
  `127.0.0.1:4174`, read-only root, tmpfs `/tmp`, `no-new-privileges`,
  `cap_drop: ALL`, `/readyz` healthcheck), the nginx example with a 26 MB body
  cap, and backup/restore scripts whose self-tests run in CI. The container
  job in CI builds the image, probes readiness, runs a restore drill inside
  it and scans the logs for private data.
- **First-visit budget (#91).** The product bundle charges the first visit,
  not the whole build: 200 KB gzip for the entry document, its stylesheets,
  statically imported modules and modulepreloads; on-demand modules are
  printed but not charged. The budget is a gate, never raised to fit a
  feature.

### Installable PWA and offline shell (PR-49)

- **Installable interface.** `manifest.webmanifest` declares the product name,
  `/#/overview` start route, standalone display, theme colours, 192/512 PNG
  icons and shortcuts to the ledger, atlas and annual review. `index.html` links
  the manifest, touch icon and theme colours; the static build copies both.
- **Cached shell, never a cached API.** `sw.js` keeps a versioned cache of the
  shell, modules, brand mark and the three runtime data snapshots. `/api/*`,
  `/healthz`, `/readyz` and passport responses stay network-only. HTML, CSS and
  modules are network-first with a cache fallback; data snapshots use
  stale-while-revalidate; the previous cache is deleted on activate.
- **Read-only offline archive.** A single-user node mirrors its last loaded or
  saved archive into `localStorage` (`aerion.server.mirror.v1`) so an offline
  reload still renders the ledger and map. Writes are refused with a visible
  banner rather than queued. The mirror is best-effort, stays on the device and
  never contains a bearer token.
- **Shared workspaces stay server-only.** A workspace flag records mode,
  deployment, workspace identity and role, but the archive is never mirrored.
  Offline, the shell shows the workspace banner and an empty archive until the
  node returns. Static deployments keep their existing editable browser archive.
- **Surface and tests.** `npm run test:pwa` drives a real node and Chromium
  through manifest/icon checks, worker install and control, shell caching, the
  absence of an API cache, a mirrored entry, an offline read-only reload, a
  refused write and reconnection. Evidence screenshots:
  `.tmp/pwa/offline-1440.png` and `offline-390.png`.

### Annual review and sharing

- **Deterministic annual review (PR-43).** A new page derives one year from the
  local ledger. Only `flown` and `diverted` legs enter the headline totals;
  `scheduled`, `cancelled` and `unknown` legs are counted separately and never
  fill a number. It reports distance, reach, firsts against earlier years, the
  monthly distribution and the most-flown airports, airlines and aircraft, all
  bound to the taxonomy version. An empty year says so instead of guessing.
- **Self-contained share cards (PR-43).** `src/share-card.mjs` renders a
  1200×630 SVG for a year or one confirmed flight from design tokens and the
  outlined wordmark. The annual card hides airport codes until the user opts
  in; a flight card omits the full date, registration, seat and note. The
  browser rasterises the same SVG to PNG without a server or a font request,
  and the ledger action reuses the same contract.

### Brand and documentation

- **Brand system v1.0.0 (PR-42).** A route that lands on a horizon is drawn as
  the letter A; the vermilion landing dot becomes the full stop after the
  wordmark. `design/wordmark.json` holds the outlined Instrument Serif
  wordmark (SIL OFL 1.1), and `scripts/brand.mjs` generates the logo, symbol,
  app icon, favicon and social card from the tokens. `npm run brand:check`
  fails on drift.
- **Position rewritten for a hosted, social product.** `docs/PRODUCT.md` now
  states the audience, the competitive frame, the open-core model and the
  multi-tenant and social design; `docs/ARCHITECTURE.md` separates the shipped
  single-user topology from the planned cloud topology; `docs/BRAND.md`
  documents identity, voice, naming and governance.
- **Licence and trademark.** The code is Apache-2.0, documentation is CC BY
  4.0, data keeps its per-source licence, and the name and marks are governed
  by `TRADEMARK.md`. `README.md` and `README.zh.md` are rewritten around the
  released capabilities and the next horizon.

### Known limitations

- **The #4 admission items are open.** Two-reviewer human evidence precision
  and inter-annotator agreement for AviationBench, and the production review,
  were not performed; the official label is a maintainer decision recorded in
  [ADR-0033](docs/adr/0033-official-release-v1-2-0.md), not a claim that they
  passed.
- **No live schedule, fare, seat availability, booking or current operating
  aircraft.** Every such value is `unknown` by design. The observed pack is
  U.S.-touching T-100 data; foreign-to-foreign routes stay `unknown`.
- **The hosted node is implemented and gated in CI, not operated by the
  project.** The live deployment of `aerion.hugoxk.online` runs an older build
  (shell v41, without the native settings and annual routes) and its
  redeployment is the maintainer's step, not this release's. The real GitHub
  sign-in has not been exercised end to end against GitHub from this
  repository; the first live sign-in is the verification step.
- **A shared workspace is never mirrored into browser storage.** Offline, the
  hosted shell shows the banner and an empty archive; there is no offline
  write queue and no background sync. A single-user node mirrors its archive
  read-only.
- **Atelier has not replaced everything.** Full leg editing, attachments
  management, imports, sync packages, device tokens and GitHub identity
  linking remain behind the registered classic exits; the parity and action
  ledgers record exactly which capability is still classic.
- **Local identity is a workflow boundary, not authentication.** No password,
  no OIDC, no hosted identity; the operator console is token-only; the
  optional model endpoint accepts a loopback server only and is off by
  default.
- **The registry denominators are declared, not complete.** 136 airline
  entities and 47 aircraft types from a curated core merged with a fixed
  BTS T-100 window; the taxonomy lists 34 variants (30 included), 27 airlines
  (26 included) and 16 families. Entity artwork is identification-only; a
  missing image never hides an entity.
- **The visual gate on macOS reports eight known `atelier:capture` key
  differences** (issue #243, native `BarcodeDetector` visibility); CI runs the
  gate on Linux where the baseline matches. The browser-gate scroll assertion
  has a known intermittent timing flake (issue #216 record).

## [1.1.0-beta.1] — 2026-12-12

The first tagged beta. It completes the untagged v1.0 foundation work and the
v1.1 experience-intelligence programme. There was no earlier public release, so
this entry covers the whole product.

### Added

- **Observed intelligence.** The BTS T-100 International Segment pack is pinned
  for 12 months (`2025-10` … `2026-09`, 110,494 rows) with per-month SHA-256
  manifests. Passenger eligibility is explicit (`eligible` / `needs_verification`
  / `ineligible`); cargo and zero-seat rows can never support a passenger claim.
- **Typed domain queries.** `GET /api/domain` answers airport, airline and
  aircraft questions for one month with candidates, eligible rows, a 12-month
  series and counterpart groups. Unmapped codes keep their observed rows.
- **Intelligence reports.** Aircraft (ASM, passenger miles, stage length,
  operator and route exposure, family comparison), airline (capacity, fleet mix,
  routes) and airport (both directions counted once, carriers, destinations and
  type mix) reports, each with a named denominator.
- **Observed atlas overlay.** Reported routes for one month, directions merged,
  drawn as a great-circle schematic and kept separate from personal layers.
- **Temporal verdicts.** `current` / `recent` / `historical` / `unknown` are
  relative to an explicit reference month, defaulting to the newest pinned month.
  Source retrieval lag and observation age are reported separately.
- **Adaptive research.** A bounded evidence window checks the six newest months
  first and widens once to the whole pack only when no target evidence exists;
  attempts and a typed stop reason are recorded.
- **Agent evaluation.** Eight frozen briefs score the trajectory (adaptive
  contract, unknown preservation, claim grounding, budget discipline and
  determinism). A `fabricator` baseline must lose on unknown preservation and
  grounding, so the metric is falsifiable.
- **Design language.** `design/language.json` and `docs/DESIGN.md` define
  principles, personal states, reported semantics, typography and scales; the
  gallery renders them and the tests resolve every reference to a real token.
- **Experience shell.** One persistent context band names `本地服务` or
  `静态档案`, the latest observed month with its temporal verdict, source lag and
  refresh time. `unknown` is its own dotted state, not an empty label.
- **Logbook journey.** The ledger is grouped by year as a timeline with a live
  summary and a detail panel; missing fields read `未记录` or `未知`.
- **Coverage console.** Summary metrics, per-capability meters, the list of
  capabilities with no covered region, and a dataset ledger over the coverage
  matrix. The ratio is labelled as declared coverage, not data completeness.
- **Public profile v2.** Snapshot contract version 3 adds taxonomy-scoped
  coverage for airlines, aircraft variants and manufacturer families. The
  workspace preview and the standalone widget render one `snapshotView` with
  coverage meters, privacy notes, a generation time and a short content-consistency hash.

### Changed

- Public profile snapshots move from contract version 2 to 3. This is a breaking
  change: a snapshot published by an older build is refused as an unsupported
  version and must be republished once after upgrading.
- The accessibility matrix grows to nine pages and the visual baseline to 56
  snapshots, covering the profile page at four viewports in both themes.
- User-facing numbers, percentages and timestamps pass through
  `src/i18n.mjs` with an explicit locale instead of reading the host default.
- Documentation now separates feature status from design contracts and records
  each release's evidence and known limitations.

### Fixed

- Product integrity: public export, evidence semantics and claim ranges were
  re-derived from raw observation rows rather than from planner output.
- `AgentResult` v1 is the only rendering contract; the legacy `steps[]` path no
  longer drives any view.
- Local API hardening: host and origin checks, CSP, body limits, path-traversal
  guards, SSRF and DNS-rebinding checks, redirect revalidation and rate limiting.
- CI gold cases are frozen from the pinned pack, so a planner bug cannot become
  a gold label.

### Security

- Bearer-token authentication, loopback-only defaults, strict public-snapshot
  allow-list with a SHA-256 content-consistency hash and revocation, no telemetry and
  no paid API. `npm audit --omit=dev`, `secrets:check` and the container log scan
  run in CI.

### Known limitations

- Not a live flight tracker. The product has no schedules, fares, seat
  availability, current operating aircraft or bookings.
- The observed pack is U.S.-touching T-100 data. Foreign-to-foreign routes remain
  explicitly `unknown`; the pack cannot speak for them.
- No hosted accounts, multi-tenancy or public deployment is claimed. The service
  is single-user and loopback-only.
- No LLM-backed agent. The shipped executor is deterministic and rule-based.
- Human evidence precision and inter-annotator agreement for AviationBench still
  need two independent reviewers; that admission gate is open and is not
  represented as passed.
- The widget UI is zh-CN only. Formatting is locale-safe, but there is no locale
  switch.

[1.2.0]: https://github.com/HugoXK/aerion/releases/tag/v1.2.0
[1.1.0-beta.1]: https://github.com/HugoXK/aerion/releases/tag/v1.1.0-beta.1
