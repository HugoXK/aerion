# Aerion Studio reconstruction

Status: current for `v1.2.0`. Precedence: [plan/README.md](plan/README.md#0-precedence).

Author: HugoXK.

## Start
Node 18+ and Python 3.11+:
```sh
npm ci
npm run build
npm run workspace
```
Open http://127.0.0.1:4174. The workspace listens on loopback only. This is a single-user local service, not a hosted multi-tenant deployment. Keep it private and do not expose it via an unauthenticated proxy.

The static-only build remains available via npm start; it provides flight archives and a catalogue but research requires the workspace service.

## Local identity and workspaces (opt-in)

The default remains a single-user loopback service with one process token. To share one node between several people on the same machine, start it with identity enabled:

```sh
python3 server/service.py --tenancy
# or: AERION_TENANCY=1 npm run workspace
```

Nothing changes for existing installs: without the flag there is no gate, no account and no cookie. With the flag, the existing database is adopted as the first workspace and the rest of the state lives beside it:

```text
.aerion/workspace.db              # adopted first workspace (unchanged path)
.aerion/workspace.db.control.db   # workspaces, members, sessions, invites, audit
.aerion/workspaces/<id>.db        # every additional workspace
.aerion/exports/workspace-<id>-<time>.private.json
```

- **First owner.** The browser shows a session gate. Claiming asks for a name, an email and a workspace name, is accepted only on loopback and only while the node has no owner. There is no password: this is a workflow boundary for one operating-system account, not authentication against other users of that account. `docs/THREAT_MODEL.md` states the limitation.
- **Sessions.** `aer1s_<id>.<secret>`; the control database stores only a SHA-256 digest. Browsers get an HttpOnly `SameSite=Strict` cookie (7 days). CLI and tests get the bearer token in JSON only when the request carries no Fetch Metadata headers. Rotate, switch and logout revoke the presented session. An owner can review every active session in the workspace and revoke one device; any member can revoke their own other sessions. The current session is ended with logout, not a revoke call.
- **Roles.** `owner > editor > viewer`. `GET` needs `viewer`, ledger/research writes need `editor`, member and workspace management needs `owner`. The last owner cannot be demoted, removed or leave; a member cannot change their own role. An explicit ownership transfer promotes another member and steps the actor down to editor in one audited transaction.
- **Invites.** Owners issue a one-time `aer1i_<id>.<secret>` token with a 24-hour expiry and a `/#/join/<token>` link. No email is sent; hand the token or link to the person. A pending invite can be revoked before acceptance, which invalidates the token immediately. Re-inviting a removed member restores the membership.
- **Isolation.** A session resolves to exactly one workspace, and each workspace is a separate SQLite file, so one tenant's rows are not addressable from another's token. Switching mints a new session and revokes the old one.
- **Deletion.** Deleting a workspace requires the exact name, refuses the current and the last workspace, writes a complete export to `exports/` first, then revokes its sessions and removes the database (including `-wal`/`-shm`).
- **Audit.** Workspace creation, claims, joins, role changes, ownership transfers, removals, invite creation/acceptance/revocation, session creation, revocation, switches, rotations, logouts and deletions are recorded with the actor and a bounded detail object. Tokens never enter the audit table.
- **Re-entry.** After an explicit logout, a loopback owner can re-open a workspace with their email. If the email owns several workspaces the gate asks which one. This convenience is loopback-only and never creates a member.

The surface is deliberately small:

| Route | Method | Role |
|---|---|---|
| `/api/session` | GET | any valid session; `401` with `claim` tells the gate which form to show |
| `/api/session/claim`, `/accept`, `/reenter` | POST | loopback only |
| `/api/session/rotate`, `/switch`, `/logout`, `/leave` | POST | the presented session |
| `/api/workspaces` | GET / POST | member / owner |
| `/api/workspaces/import` | POST | owner |
| `/api/workspaces/<id>/members` | GET / POST | current workspace; owner to change role, remove or transfer |
| `/api/workspaces/<id>/sessions` | GET | current workspace; owner sees all, a member sees their own |
| `/api/workspaces/<id>/sessions/<session>` | POST | revoke another session; owner any, member their own |
| `/api/workspaces/<id>/invites` | POST | owner of that workspace |
| `/api/workspaces/<id>/invites/<invite>` | POST | revoke a pending invite, owner of that workspace |
| `/api/workspaces/<id>/delete` | POST | owner, exact name, not current, not last |
| `/api/audit?limit=` | GET | member (bounded to 200) |

The panel in `#/settings` shows the current role, workspace switcher, member roster, pending invites with a revoke action, active sessions with per-device revoke, recent identity events, session controls and export-then-delete. A viewer sees the roster, their own sessions and audit but no write controls; every write is also refused by the service.

A workspace session in the Atelier shell serves the same account and workspace administration at `#/settings`, loaded on demand and speaking to the same routes: the role, the workspace switcher, the member roster with role change, ownership transfer and removal, invitations whose token is shown once, active sessions with per-device revoke, the recent identity events and the session controls. It uses the same confirmation sentences as the panel above, and a rotate, a switch, a leave or a logout reloads the shell because the shell's workspace and session binding names a session that no longer exists. Workspace create, import and export-then-delete, GitHub linking, sync packages, conflicts, device tokens and backups stay on the classic page behind the registered exit.

**Upgrading.** On first start, an existing control database gains an additive `revoked` column on `invites`; existing members, sessions, invites and workspace files are unchanged.

**Docker note.** Inside a container the client address is the bridge gateway, not `127.0.0.1`, so claiming an owner on a loopback node is refused. Local tenancy targets `python3 server/service.py` on the host; a hosted node in a container belongs to the launch kit (issue #89) and is not verified here.

### GitHub sign-in (opt-in)

A member can bind a GitHub account to their membership. The node is an OAuth web application with PKCE: it keeps the client secret, exchanges the code itself and never gives a token to the browser. Without `AERION_GITHUB_CLIENT_ID` and `AERION_GITHUB_CLIENT_SECRET` (set together) the routes answer `/?github_error=unconfigured` and nothing else changes.

- **The identity is the account id.** Only GitHub's numeric account id and the login are stored (`identities` in the control database). The login is display only, because a user can rename it. The access token exists for one callback and is then dropped; it is never stored, logged or audited.
- **Linking.** `GET /api/auth/github/start?intent=link` with a live session redirects to GitHub; the callback binds the account to that member and replaces the session that started the flow. Linking needs that session to still be alive (`link_session_expired` otherwise), one account per member and one member per account in a workspace.
- **Signing in.** `GET /api/auth/github/start?intent=signin` resolves an existing binding and nothing else. An unbound account gets `/?github_error=identity_unbound`; no member is created and no email is matched.
- **Signing up (hosted node, opt-in).** With `AERION_SIGNUP=open`, an unbound account opens exactly one personal workspace named `<login> 的飞行档案`, becomes its owner and is signed in (`/?github=created`). The member's address is the account's own noreply address, `<id>+<login>@users.noreply.github.com`; nothing is read from the profile beyond the id and the login. A node with no owner refuses (`node_unclaimed`), and `AERION_MAX_WORKSPACES` / `AERION_MAX_TENANTS` bound what one account and one node can hold. The default is `invite`, where nothing changes. [ADR-0018](adr/0018-cloud-sign-up.md).
- **Switching.** A GitHub session switches only to workspaces where the same account is bound, and a workspace created by a GitHub session is bound to it at once. On a loopback node a local session keeps its email-based switch; on a hosted node it cannot switch to, list or delete another workspace.
- **Unlinking.** `POST /api/session/identity/github/unlink` removes the caller's own binding, revokes their other sessions from it and leaves the current session as a local one. The last owner of a hosted workspace is refused (`last_owner_identity`).
- **Bindings do not outlive membership.** Removing a member, a member leaving, and deleting or discarding a workspace all delete the bindings and record it in the audit.

| Route | Method | Role |
|---|---|---|
| `/api/auth/github/start?intent=link\|signin` | GET | browser navigation; `link` needs a live session |
| `/api/auth/github/callback` | GET | browser navigation back from GitHub; always a redirect |
| `/api/session/identity` | GET | the caller's own bindings |
| `/api/session/identity/github/unlink` | POST | the caller's own binding |

**Upgrading.** On first start an existing control database gains the `identities` table and the additive `auth`, `identity_id` and `auth_subject` columns on `sessions`; existing sessions stay local.

**Public origin.** `AERION_PUBLIC_ORIGIN` turns the node into a hosted node with stricter rules — `Secure` cookies, HSTS, no owner re-entry by email, a bootstrap token for the first owner, no email-based switching. The session gate carries the sign-in button, the claim form with its token field and the invite form. `docs/DEPLOY.md` describes the deployment; [ADR-0012](adr/0012-github-identity.md) and [ADR-0018](adr/0018-cloud-sign-up.md) record the decisions.

### Operator console (opt-in)

`AERION_ADMIN_TOKEN` (at least 32 characters) or `AERION_ADMIN_TOKEN_FILE` (mode-checked `0600` token file, re-read on every request for instant two-token rotation and labelled identities; env is the fallback when no file is configured) adds the operator's own routes. Without either they are absent (`404`); with the identity layer off, setting either refuses to start; an unusable file fails closed (refuses to start, or `503 admin_unavailable` if it becomes invalid during rotation). They take `Authorization: Bearer <token>` and nothing else — constant-time comparison, never a session or cookie — refuse a cross-site request and allow 60 requests per minute per client address. Log lines and operator audit entries carry the matched token label (`unidentified` for failed attempts) and never the token; failed attempts are counted and surfaced on `/api/admin/overview` (`admin`) and logs with no new egress. `/admin.html` is a standalone page the app does not link to and the service worker never caches; the token lives in the page's memory only.

| Route | Method | What it does |
|---|---|---|
| `/api/admin/overview` | GET | node counts, the switches the operator set and total size |
| `/api/admin/workspaces` | GET | every workspace, deleted ones included, as metadata |
| `/api/admin/workspaces/<id>` | GET | one workspace with its roster, bindings and live sessions |
| `/api/admin/workspaces/<id>/suspend` | POST | optional reason; revokes every session, deletes nothing |
| `/api/admin/workspaces/<id>/resume` | POST | opens the ways in again; the ended sessions stay ended |
| `/api/admin/workspaces/<id>/delete` | POST | exact name; export first; refuses the last workspace |
| `/api/admin/audit?limit=` | GET | audit events across tenants, newest first, bounded to 500 |

- **Metadata only.** Names, counts, sizes and timestamps. No flight, note, seat, registration, member address or token is returned.
- **Suspension is not deletion.** A suspended workspace refuses every session, sign-in, invite, switch, pairing token and its published `/profile.json` and `/passport.json` until it is resumed, and it still counts against `AERION_MAX_WORKSPACES` and `AERION_MAX_TENANTS`.
- **Upgrading.** On first start an existing control database gains the additive `suspended_at` and `suspended_reason` columns on `workspaces`; existing workspaces, members and sessions are unchanged.

## Private artefact uploads

The node can hold artefact bytes (images, PDFs, text, audio, email) for ledger
evidence. It is not a public file host: no URL is minted, and bytes leave the
node only through an authenticated same-origin route.

- **Storage.** Bytes live at `<artefact root>/<tenant>/<art_<32hex>>`. The root
  is `AERION_ARTEFACT_DIR` when set, otherwise the `artefacts` directory beside
  the database (`.aerion/artefacts` locally, `/data/artefacts` in the hosted
  container). Directories are `0700` and files `0600`, written to a temporary
  name and renamed into place. The tenant is `ws_<32hex>` in a shared node and
  `local` in single-user mode. Metadata is the additive `uploads` table in that
  workspace database.
- **Validation.** `kind` is one of the archive schema kinds except `link` (a
  link has no bytes); `retention` is `session` or `workspace` (`device` is
  refused because device bytes stay on the device); `Content-Type` must match
  the kind. HTML, XHTML, SVG and script media types are refused. The size bound
  for a new upload is the product cap of 25,000,000 bytes (issue #116), below
  the schema `artifact.bytes.max` of 100,000,000 bytes, which stays the ceiling
  for a record; `Content-Length` is required and a short body leaves no row or
  file.
- **Routes.** Every route is scoped to the session's current workspace (or the
  single-user tenant): `401` without a session, `404` for another tenant's id.
  A `viewer` may list, read metadata and download; an `editor` may upload and
  delete.

| Route | Method | Role |
|---|---|---|
| `/api/uploads?kind=&retention=` | POST | editor |
| `/api/uploads` | GET | viewer |
| `/api/uploads/<id>` | GET | viewer |
| `/api/uploads/<id>/content` | GET | viewer |
| `/api/uploads/<id>/delete` | POST | editor |

- **Retention.** `session` expires at the uploading session's expiry;
  `workspace` lasts for the workspace lifetime. Expired rows and bytes are
  removed lazily on list/read. Deleting an upload removes its bytes and row, and
  deleting a workspace purges that tenant's prefix. The metadata answer is the
  schema artifact record plus `contentType` and `expiresAt`; no path or public
  URL is returned.
- **Downloads.** `Content-Disposition: attachment`, `Cache-Control: no-store`
  and `X-Content-Type-Options: nosniff`. The service worker treats `/api/` as
  network-only, and a shared workspace never mirrors its archive into browser
  storage.
- **Upgrading and rollback.** First start creates the `uploads` table with
  `CREATE TABLE IF NOT EXISTS` and creates the artefact root on demand; existing
  databases and archive rows are unchanged. An older build ignores the extra
  table and files; stop the node before switching builds.
- **Limits and open decisions.** No timed workspace retention duration exists
  yet; the schema and [ADR-0013](adr/0013-schema-v4-flight-facts.md) leave "how
  long an artefact is kept" open. The product attachment cap is 25 MB per file
  (Owner decision on issue #116, 2026-12-19 06:34Z), below the 100 MB schema
  bound, which stays the ceiling for a record. Uploaded bytes are not included
  in the JSON workspace export or in the per-collection sync routes (#84); a
  directory backup contains both the SQLite databases and the artefact files.
  The hosted nginx example's `client_max_body_size 26m` passes a file at the
  cap.
  The hosted client uses these routes for image and PDF leg attachments (#116);
  other kinds remain unused by the product UI and archive ingestion.

### Leg attachments in the browser

The attach UI exposes image and PDF only; the other schema kinds stay out of
it. The product attachment size limit is 25 MB per file (Owner decision on
issue #116, 2026-12-19 06:34Z): the save service refuses a larger file before
it is read, hashed or stored, the node refuses a larger upload with 413, and
the attach button states the limit. The schema bound stays the ceiling for a
record, so an attachment saved before the decision is still listed, read and
downloaded.

- **Archive metadata only.** The existing `artifact` record stores `id`, `kind`,
  `origin`, `receivedAt`, `contentSha256`, `bytes` and `retention`; the origin
  is `leg:<flightId>|<media-type>` so a record belongs to one leg and keeps its
  declared type without a schema field change. No byte payload enters the
  archive, so `localStorage` size is flat with respect to the file.
- **Bytes.** Static and local modes store verified bytes in the device-local
  IndexedDB database `aerion-artefacts-v1` (store `blobs`), keyed by artefact
  id. Reading recomputes the SHA-256 and compares it with `contentSha256`; a
  missing or corrupted blob renders `文件缺失` together with that hash, never
  an empty image. In a shared hosted workspace the bytes live in the tenant
  upload store instead, and the client writes no artefact bytes to
  `localStorage`, IndexedDB or the service-worker cache.
- **Export and import.** The JSON backup carries metadata only. "导出（含附件文件）"
  writes a zip with `manifest.json` (artefact id → file name → sha256),
  `archive.json` (metadata only) and `artefacts/<id>.<ext>` files. Importing
  that zip verifies every file hash, writes device blobs locally, or uploads
  them to the hosted tenant store and remaps ids through archive references,
  then restores the archive. A tampered file is refused.
- **Deletion and audit.** Deleting an attachment removes bytes and metadata
  together and records `artifact.delete`; adding records `artifact.add`.
  Deleting a leg removes its attachments with it. Clearing browser site data
  still loses device-local blobs (the zip export is the backup).

## Device sync (local bundles)

Sync is part of the same opt-in workspace service; it never uploads anything and
needs no second process. There is no account, no relay and no background poll:
two copies of one workspace exchange a JSON file, or one copy reads the other
over loopback with a read-only pairing token.

- **What is recorded.** Every save (browser or API) and every backup restore
  appends one operation per changed row in flights, `drafts`, `assertions`,
  `artifacts` and `changeSets` (field lists are derived from the schema). Only
  changed fields are written; deleting a leg, draft, assertion, artifact or
  change set appends a tombstone rather than forgetting it. The first time a
  pre-sync database opens, existing rows are bootstrapped once per collection
  with their own timestamp, so an upgraded database also gains the four newer
  collections without dropping existing flight operations.
- **Bundle.** `GET /api/sync/changes?since=<cursor>` returns
  `aerion-sync-v1`: format, workspace epoch, device id, cursor, `more`,
  `collections` (live counts for the four collections), and the operations after
  `since`. Each operation names its `collection`; flight operations keep
  `flightId`/`flightKey`, the other four use `itemId`/`itemKey`. The settings
  panel exports the same object as a file; `POST /api/sync/merge` accepts
  `{bundle}`.
- **Merge.** Operations are idempotent by `opId`. They apply in collection order
  — artifacts, flights, drafts, assertions, change sets — so a bundle can cite
  an artifact or leg that appears later in the same file. Flights with the same
  natural identity (`date, from, to, marketing carrier, flight number`,
  fallback `date, from, to`) fold onto one entity, even when two devices created
  different ids offline. Fields resolve last-writer-wins with
  `(at, deviceId)`; the losing value is stored as a conflict and can be
  restored for a flight field, which is recorded as a new local edit. Revisions,
  `createdAt`, `updatedAt` and the merge log are rebuilt for flights; the four
  newer collections carry their own timestamps and fields through unchanged.
  Missions, wishes, audit, memory and entity facts are still carried over
  untouched.
- **References and proposals.** A draft's `artifactIds` and provenance spans, an
  assertion's `evidenceIds`, and a change item's `evidenceIds` and `draftId`
  must resolve in the archive. A row whose reference has not arrived is kept in
  the sync store and reported as a `__reference__` conflict; it is left out of
  the materialised archive so the archive still loads, and appears once the
  referenced artifact or draft arrives (the conflict is then marked resolved).
  A change set syncs as a proposal and never writes a leg; each device decides
  it against its own leg revisions. If an arriving open proposal's `base`
  revision differs from the local leg's revision (or the leg is absent), a
  `__base__` conflict is reported and the proposal is kept for a local decision.
  These reference and base conflicts are reported, not auto-restored.
- **Epoch.** A bundle from another workspace is refused with `409` once this
  node has data, so two unrelated archives cannot be mixed by accident. A fresh
  empty node adopts the bundle's epoch.
- **Pairing token.** `POST /api/sync/peers` (owner) returns an
  `aer1p_<id>.<secret>` token once. It can only `GET /api/sync/changes`; it
  cannot read `/api/state`, write, or manage members. The database stores only a
  SHA-256 digest, and revoking it takes effect on the next request.

| Route | Method | Role |
|---|---|---|
| `/api/sync/status` | GET | viewer |
| `/api/sync/changes?since=` | GET | viewer, or `aer1p_` token |
| `/api/sync/merge` | POST | editor |
| `/api/sync/conflicts/<id>` | POST | editor (`keep` or `restore` for flight fields) |
| `/api/sync/peers`, `/api/sync/peers/<id>/revoke` | GET / POST | viewer / owner |

The panel in `#/settings` shows this device id, epoch, cursor, operation count,
the four collection counts, recent conflicts and pairing tokens, with export,
import, keep, restore and revoke actions. A viewer sees the state but no write
control.

**Limits.** Clocks are wall clocks, so a badly skewed device can win a field; the
losing value is preserved but the ordering is not causal. Bundles are capped at
1,000 operations and 5 MB per import; per-field JSON value caps are 4 KiB for
flights and artifacts, 16 KiB for assertions, 64 KiB for drafts and 512 KiB for
change sets. Artifact bytes never cross devices through sync, only artifact
metadata; bytes stay device-local or node-store work (#116 / #73). A backup
restore is recorded as ordinary sync operations, so other devices see it as
edits and tombstones rather than a silent rewrite. This is a workflow boundary
for one person's devices, not an availability, encryption or hosted replication
guarantee.

## Circle (local passports and shared logbooks)

Circle is part of the same opt-in workspace service and shares its database. It
is a file-exchange protocol, not a hosted account system: a passport, a follow
and a shared logbook are JSON documents sealed with a content-consistency hash that the person moves by hand.

- **Passport.** `aerion-passport-v4` embeds the public snapshot v3 (with its
  content-consistency hash) and adds a stable `pp_<32hex>` id, a handle
  (`^[a-z][a-z0-9_-]{2,23}$`, reserved names refused), a display name, an
  initials avatar with a fixed tone and month-level `{month, flights, km}`
  aggregates. It also carries `issuer: {keyId, algorithm: "Ed25519",
  publicKey}` and an Ed25519 `signature` over the canonical content. Existing
  `aerion-passport-v3` documents stay accepted as unsigned
  content-consistency-hash documents, labelled as unsigned; re-publishing an
  own v3 passport produces v4. The server derives months from `flown` and
  `diverted` legs only. A passport carries no date, route, flight number,
  registration, seat or note.
- **Keys, pinning and rotation.** The first publish generates a device-local
  Ed25519 key pair in the workspace Circle metadata; the seed is never exported
  or served. Importing or embedding a v4 passport from an unknown key id fails
  with typed `unknown_issuer` and requires explicit confirmation of the key id
  and fingerprint before pinning (`confirmPin`); a rotated key is flagged
  `rotation`. Pins are written only after every rejection check passes. An
  unsigned v3 document cannot replace a passport id with a pinned v4 key
  (`invalid_passport`, HTTP 409); follow and shared-logbook imports verify the
  embedded sender against any existing pin (a forged issuer is `unknown_issuer`)
  but never create a pin themselves. `POST /api/circle/passport/rotate` creates
  a new key id and re-signs the traveller's own passport; rotation is
  traveller-initiated and there is no automatic period, expiry, escrow or
  recovery. Peers re-pin after rotation or key loss.
- **Publish and revoke.** Publishing signs the document and serves it at
  `GET /passport.json`; exporting downloads the same object. Revoking adds
  `revokedAt` and re-signs the document with the holder's key (or recomputes
  the v3 consistency hash for a legacy own v3 document). A revocation is
  trusted only when signed by a key matching an existing pin for that passport
  id; such a node remembers the revocation locally, rejects re-import of any
  document whose signed `publishedAt` is not later than it with
  `revoked_passport` (so the old file stays unacceptable), and moves every
  existing follow to `revoked`. A revoked document from an unknown, unpinned
  or mismatched key (including an unsigned v3 document) returns
  `revoked_passport` without pinning that key, recording a tombstone,
  replacing a peer row, or changing follows or shares. A node may delist an
  imported passport locally (`POST /api/circle/passports/delist`) without
  forging a revocation; delisting keeps pin history and revocation memory.
  Verification errors are typed: `invalid_passport`, `tampered_content`,
  `unknown_issuer` and `revoked_passport`, in the order structural/signature,
  revocation, then pin state (matching the browser helper). Editing the handle
  after publishing requires a new publish, so an old QR code or file cannot
  silently change identity. Adding a flown leg marks the panel stale until the
  passport is published again; the stored document never changes by itself.
- **Follows.** A follow is two documents sealed with a content-consistency hash, request then accept. Importing
  a request only creates a pending row; accepting generates the second
  document, and importing that completes the handshake. A pending request grants
  no access, and a follow never grants ledger access.
- **Shared logbooks.** A share is an explicit list of chosen legs. Its allow-list
  is `date, from, to, marketingCarrier, operatingCarrier, flightNumber,
  aircraftActual, status` plus an optional trip report the user wrote for that
  leg. Registration, seat, cabin and note are never copied. Importing writes
  only `circle_shares`; `/api/state` is byte-identical before and after.
- **Flight twins.** Local comparison is the intersection of an imported shared
  logbook and this workspace's flown legs on the same natural identity. It is
  shown per accepted peer, requires a non-blocked and non-revoked passport, and
  never aggregates across peers or produces a public count.
- **Blocks, reports and moderation.** Blocking deletes follows, rejects new
  documents from that peer, revokes received shares and outgoing shares whose
  audience contains the peer. A report is a local moderation row (`spam`,
  `harassment`, `impersonation`, `privacy`, `other`); `dismiss` closes it and
  `remove` closes it and blocks the peer. The queue is owner-only.
- **Limits.** The content-consistency hash is a SHA-256 hash: it proves that a document
  was not edited and that it was revoked, not that a handle belongs to a
  person. Trust is the out-of-band exchange. Documents are capped at 512 KB;
  passports, follows, blocks, shares and trips have row caps; no document is
  fetched from the network.

| Route | Method | Role |
|---|---|---|
| `/api/circle/status`, `/api/circle/identity` | GET | viewer |
| `/api/circle/identity` | POST | editor |
| `/api/circle/passport` | GET | viewer |
| `/api/circle/passport/publish`, `/passport/revoke` | POST | editor |
| `/passport.json` | GET | public (published passport only) |
| `/api/circle/passports`, `/passports/import` | GET / POST | viewer / editor |
| `/api/circle/follows`, `/follows/request`, `/follows/import` | GET / POST | viewer / editor |
| `/api/circle/follows/<id>/accept`, `/follows/<id>/revoke` | POST | editor |
| `/api/circle/blocks`, `/blocks/<id>/unblock` | GET / POST | viewer / editor |
| `/api/circle/reports` | POST | editor |
| `/api/circle/moderation`, `/moderation/<id>` | GET / POST | owner |
| `/api/circle/trips`, `/trips/<id>/delete` | GET / POST | viewer / editor |
| `/api/circle/shares`, `/shares/import`, `/shares/<id>/revoke` | GET / POST | viewer / editor |
| `/api/circle/twins` | GET | viewer |

The `#/circle` page shows the passport state, month aggregates, imported
passports, follow states, opt-in share builder, trip reports, twins and the local
safety queue. A viewer sees the state but no write control; only an owner sees
the moderation queue. The default single-user service is unchanged, and the
page has a static empty state when no local service is running.

## Billing (cloud subscriptions and invoices)

Billing is tenant-scoped accounting for the hosted service, not a payment
integration. A cloud workspace is a tenant; a self-hosted node is not.

- **Deployment.** `--cloud` (or `AERION_CLOUD=1`) makes a single-user node a
  cloud tenant. `--tenancy` enables cloud billing too, so every workspace in a
  multi-tenant node starts on the cloud Free plan. `AERION_CLOUD=0` disables
  cloud quotas on a tenancy node for a self-hosted-style test. A node without
  either flag uses the `self_hosted` plan: free, unlimited and not a cloud
  tenant.
- **Plans.** `free` allows 10 new research briefs per natural month and one
  seat. `pro` and `crew` lift the research limit; `supporter` matches Free.
  No plan carries a price: the catalogue returns `amount: null` and
  `pricing: unpublished`. Paid plans are listed but not selectable while the
  provider is disconnected.
- **Subscription.** One row per workspace records `plan`, `status`, `seats`,
  the current period and a provider-neutral link. `GET /api/billing/subscription`
  returns the snapshot; `POST` by an owner changes it. Switching to Free is a
  local downgrade and always allowed. Switching to a paid plan calls the
  provider adapter; the default adapter returns
  `409 payment_provider_unavailable` and leaves the plan unchanged.
- **Usage and quota.** The current month counts new research briefs
  (`research.created`) and successful model drafts (`billing_usage`, kind
  `model.draft`). The effective limit is the lower of the plan allowance and an
  optional owner self-cap (`0–10000`, off by default). Reaching the plan limit
  returns `409 plan_quota_exhausted`; reaching the self-cap returns
  `409 research_budget_exhausted`. Both are checked before a row is created.
  Existing research, scheduled repetitions and the ledger are unaffected.
- **Invoices.** `POST /api/billing/invoices` issues one immutable
  `aerion-invoice-v1` document per month. Line items cover the plan, research
  briefs, model drafts and seats; the body records the plan snapshot, usage,
  `charge: none`, a null amount and a SHA-256 content hash. The current month is
  `open`; an earlier month is `closed`. Reconciliation verifies the hash,
  quantities and totals, and reports later usage on an open invoice without
  rewriting it. `/api/billing/statements` remains an alias.
- **Model key.** `<db-stem>.model.key` (for example `workspace.model.key`) sits
  beside the workspace database with mode `0600`; it is not in SQLite, the
  backup archive, logs or API responses.
  `GET /api/billing/key` returns only a fingerprint and timestamp. The key is
  sent only to the loopback model endpoint as a Bearer header; rotation
  replaces it, revocation removes it, and deleting the workspace removes it with
  the database.
- **Provider spend (operator-only, #81).** Provider calls on the aviation-tool
  provider path are checked and metered before egress. Node-level operator
  configuration (`AERION_PROVIDER_SPEND_QUOTA` and `AERION_PROVIDER_PRICES_FILE`;
  see `docs/DEPLOY.md`) sets a monthly UTC, node-wide quota in the price table's
  single explicit currency, node-wide across every workspace on the node,
  including deleted ones whose usage is carried into the node-level ledger in
  the control database at deletion. Unset or invalid configuration, a missing
  price entry and an exhausted quota all block provider calls before egress
  with typed abstain answers; missing or unreadable stores fail closed and
  unknown provider cost is recorded and reported as `unknown` with a reason,
  never as `0`. Calls are stored additively in `billing_provider_usage`; brief
  counting, model-draft counting, Free 10, the owner self-cap, plans and
  invoices are unchanged. Provider cost is readable only through the
  operator-token route `GET
  /api/admin/provider-cost` or the node-local `python3 server/provider_spend.py
  --db <node-db>` command. It never enters any `/api/billing/*` response, the
  classic `#/billing` page or a workspace session, and there is no admin write
  API.
- **Static fallback.** Without a service the page shows an explicit empty
  state. A viewer can read the subscription, usage and invoices but cannot
  change the plan or self-cap, issue an invoice, or see the key panel.

| Route | Method | Role |
|---|---|---|
| `/api/billing/status`, `/api/billing/plans` | GET | viewer |
| `/api/billing/subscription` | GET / POST | viewer / owner |
| `/api/billing/subscription/cancel` | POST | owner |
| `/api/billing/budget` | GET / POST | viewer / owner |
| `/api/billing/invoices` | GET / POST | viewer / editor |
| `/api/billing/invoices/<month>` | GET | viewer |
| `/api/billing/invoices/<month>/reconcile` | GET | viewer |
| `/api/billing/key`, `/api/billing/key/revoke` | GET / POST | owner |
| `/api/billing/provider/events` | POST | provider only; `409` while disconnected |

The `#/billing` page is `11 结算`; Settings moves to `12 设置`. The page shows
the tenant plan, period, seats, quota and provider state. Invoices can be
downloaded as JSON and reconciled in place; every amount is labelled unpriced
and the page states that no payment provider is connected.

The translation of these routes into a hosted database (Postgres + RLS, an
external provider, webhooks and tax) remains planned; this slice deliberately
stops at a provider-neutral interface.

## Offline shell and installability

The interface is an installable PWA. `manifest.webmanifest` declares the name,
start route, theme colours, 192/512 icons and three shortcuts; `sw.js` owns a
versioned cache. The worker caches the shell, modules, brand mark and
`data/airports.json`, `airports.metadata.json` and `world.json`.

- **Never cached.** `/api/*`, `/healthz`, `/readyz` and passport responses are
  network-only. A live archive, session or token cannot be served from a cache
  to another page.
- **Single-user node.** Successful loads and saves mirror the archive to
  `localStorage` under `aerion.server.mirror.v1`; the node is still the source
  of truth. When unreachable, the shell renders that mirror read-only and
  refuses writes with a banner. The mirror is best-effort and never includes a
  bearer token.
- **Shared workspace.** No archive is mirrored. A small flag
  (`aerion.server.v1`) records mode, deployment, workspace identity and role;
  offline the shell shows the workspace banner and an empty archive until the
  connection returns.
- **Static deployment.** Without a node there is no server archive; the existing
  local `StateStore` remains editable offline.
- **Code freshness.** HTML, CSS and modules are network-first with a cache
  fallback; data snapshots use stale-while-revalidate. Bump `VERSION` in
  `src/sw.js` when shipping a shell change so the old cache is removed on
  activate.

`npm run test:pwa` drives a real node and Chromium: manifest and icons, worker
install and control, shell cache, absence of an API cache, a real entry mirrored,
an offline reload rendering the read-only ledger, a refused offline write, and
reconnection. Screenshots: `.tmp/pwa/offline-1440.png` and `offline-390.png`.
There is no offline write queue or background sync in this release.

## Product surfaces
Navigation is deliberately two-tiered: five primary destinations (Atlas / Ledger / Catalogue / Research / Overview) and six secondary utilities (Desktop / Coverage / Knowledge / Circle / Billing / Settings). Research, coverage, knowledge, Circle and Billing stay one click away without competing with the daily loop.

- Overview: next action, initial journey, recent flights and annual passport.
- Atlas: personal estimated routes on a layered SVG map. Layers distinguish flown (solid), planned (dashed), cancelled/historical (dotted) and unknown (dotted, different colour); every layer also carries a text label and a list row, so colour is never the only encoding. The route table and the map share one filter and selection model: selecting a row highlights the route and vice versa, and a route can be selected with the keyboard. Nearby airports collapse into clusters above a density threshold. Camera, layer set and filters persist across reloads. The page states that paths are great-circle estimates, not actual tracks. A separate observed-network overlay can be switched on: it loads `/api/intelligence/atlas` for the selected month and draws the top reported routes as fine dotted arcs, with its own summary and route table. Observations are never mixed with personal layers; both directions are merged and cargo rows read a 0% load factor because they report passengers but no seats.
- Ledger: validated flight CRUD, status (`flown` / `scheduled` / `cancelled` / `diverted` / `unknown`), marketing vs operating carrier, planned vs actual aircraft, optional cabin and seat, CSV/JSON exchange and pagination. Changing the date only suggests `flown` or `scheduled` until the status is touched; the form never silently rewrites a manual status. Planned and actual aircraft are both kept, and a mismatch is shown as “计划 … → 实际 …” rather than overwritten. Airport, airline and aircraft fields accept a code or a name; an ambiguous name is rejected with the candidate codes instead of guessing. CSV import is preview-first: detect the adapter, adjust column mapping, inspect added/updated/duplicate/invalid counts, then apply once. A downloadable report cites the source SHA-256 and a five-row sample; one click rolls back to the pre-import snapshot. Planned and cancelled legs never count as flown in statistics, gaps, passport or the public profile; their map routes are dashed. A leg with `unknown` status stays visible and counts toward the archive, but is labelled “待确认” and is never used to confirm a research target.
- Catalogue: searchable airports, airlines and aircraft; entity details and personal history. Aircraft and airline views show completion against a versioned denominator, the four states (`flown` / `missing` / `unknown` / `excluded`), exclusion reasons, and unknown codes from older ledgers. A flown card separates confirmed legs from pending ones so an imported archive does not silently claim an experience. Airline counts use the marketing carrier plus the operating carrier, because the experience belongs to both brands and codeshares are common. Model, carrier and equipment-change history is rendered on the detail page, and “开始探索” copies the selected entity into the research brief as a target rather than into free text. Every airport, airline and aircraft detail page also loads its observed archive from `/api/domain`: the latest month totals, load factor, identity status, 12-month coverage and the top counterpart groups, all labelled as historical reports rather than a current schedule.
- Coverage: a console over the region × capability table derived from `data/sources/*.json`. Every cell is `covered`, `unknown` or `not_covered`; the legend and table caption state that coverage is not a live probe. `not_covered` means no dataset exists, while `unknown` means a dataset exists but the capability is unconfirmed. Six summary metrics report the dataset count, the matrix size, the covered/unknown/not-covered cell counts and the declared-coverage ratio, and the ratio is labelled as declared cells rather than data completeness. A per-capability meter shows how many regions declare each capability and names the capabilities with no covered region, so `scheduled` and `price` stay visibly empty instead of being inferred from `observed`. A dataset ledger lists every pinned manifest with its version, declared regions and capabilities, row count, last-success timestamp and licence, including reference datasets that declare no capability at all. The same page renders the BTS T-100 observation panel: month selector, carrier/route/aircraft/class filters, a “passenger only” filter, matched totals, mapping coverage and a bounded row table. Every row shows its observation month, its passenger eligibility (`eligible` / `needs_verification` / `ineligible`) and says “观测” rather than “当前执飞”; unknown aircraft keep the raw BTS code and description. Eligibility is derived in `mission.eligibility`: all-cargo classes (`G`/`P`) or zero seats are ineligible, non-scheduled (`L`/`N`/`Q`/`V`) or unknown classes stay `needs_verification`, and scheduled classes with reported seats are eligible. The passenger filter returns only eligible rows and reports the excluded counts by reason, so a filtered table is never mistaken for the whole dataset. `GET /api/observations/metrics` aggregates the same filtered rows by carrier, route or aircraft and returns load factor, seats and passengers per performed departure, equipment-mapping rate and each group's departure share, plus a 12-month dataset series. Every ratio names its denominator; the UI says the numbers are historical report values, not bookings, fares or a current schedule. `GET /api/observations/coverage` answers the cross-month question for the current filter set: which pinned months contain a matching row, which are explicit gaps, and the per-month counts. The UI labels a missing month as “no matching row in the pack”, never as proof that the route did not operate. `GET /api/temporal?month=...&as_of=...` adds an explicit temporal verdict for the pinned months: `current` is the newest month in the pack, `recent` is one to three months behind the stated reference, `historical` is older, and a reference before an observation or an uncovered month stays `unknown`. The reference defaults to the pack’s latest month, so the answer is deterministic rather than wall-clock dependent, and the page states that `current` does not mean a live feed. Source retrieval lag is reported separately from observation age.

`GET /api/domain?kind=airport|airline|aircraft&code=...` is the typed single-entity view over the same pack. It returns the requested month's candidates, eligible rows, observations, performed departures, seats, passengers and load factor; a 12-month series with covered and missing months; and the top 20 counterpart groups (airport: other endpoint, airline: route, aircraft: operator). Identity resolution is attached when the code matches the pinned entity pack, but an `unmapped` identity never hides the observed rows. An aircraft query accepts a mapped ICAO type or the raw BTS code for unmapped equipment. The `#/coverage` page exposes the same query; every response states that the numbers are historical reports, not a schedule, fare or bookable state.

`GET /api/intelligence/aircraft?code=...` turns the same month into an aircraft report: available seat miles, passenger miles, average stage length, operator concentration and route exposure, each with a named denominator. When the code is in the maintained taxonomy, a family comparison lists every sibling variant and keeps an unobserved sibling at zero instead of dropping it; only rows mapped by the equipment crosswalk are attributed, and unmapped BTS rows are counted separately. The aircraft detail page renders the report above the generic observed archive.

`GET /api/intelligence/airline?code=...` reports one carrier’s observed month: capacity and stage length, airport and type counts, the fleet mix (mapped ICAO types plus raw BTS codes for unmapped equipment) and the top routes, each with departure share. Identity is context only; a BTS reporting code can be `ambiguous` or `unmapped` without hiding the rows. The airline detail page renders the report above the generic archive.

`GET /api/intelligence/airport?code=...` reports one airport’s observed month with both directions counted once per segment: capacity, stage length, carriers, destinations, directional routes and the type mix. Destination totals reconcile with the domain query, and every share uses the airport’s total performed departures. The airport detail page renders carriers and destinations above the generic archive. An absent airport still returns an explicit zero-observation answer.

`GET /api/intelligence/atlas?month=...&limit=...` returns the observed route network for one month. Directions are merged into one route, rows carry the reported endpoint coordinates, and each route reports observations, performed departures, seats, passengers, load factor and the departure-weighted stage distance. Routes with a missing local coordinate stay in the totals but are not drawn. The atlas overlay is a great-circle schematic of reported endpoints, not a flown track or a current schedule.
- Research: a persistent brief with an optional target aircraft, airline and cabin; queued execution; evidence-based limitations; candidate comparison; selection; source notes and post-flight review. Each candidate can carry directional observed evidence: the exact carrier, segment, aircraft variant and month reported by BTS. Cabin remains a personal target because the observation pack has no cabin product data, and the dossier says so.
- Data cutoff and feedback: no surface prints a dataset version as the age of its data. `scripts/build-freshness.mjs` generates `src/freshness-data.mjs` from `data/sources/*.json`, and `src/domain/freshness.mjs` turns it into the cutoff of a registry (the observation window's last month, else the oldest dated input) with its basis. `taxonomyVersion` stays in the snapshot with its content-consistency hash and is mapped to a date in the widget footer, or printed as the version it is. The in-app report of stale or wrong data builds text and a pre-filled issue link; it calls no network, keeps no record and carries no flight data ([ADR-0011](adr/0011-data-cutoff-and-reports.md)).
- Profile: a `ProfileSnapshot` DTO (contract version 3) with `snapshotVersion`, `generatedAt`, `taxonomyVersion`, aggregate counts, collection coverage, a SHA-256 content-consistency hash and `revokedAt`. Two publishing paths are separate: “导出 JSON” always produces a file for a host you control, while “发布到本地服务” stores the same snapshot in SQLite and serves it at `GET /profile.json`. Revoking recomputes the snapshot's content-consistency hash with `revokedAt`, so the widget refuses the old link. Preview and publish render/serialise the same object; extra or private fields are rejected. `coverage` reports seen/total for airlines, aircraft variants and manufacturer families against the versioned taxonomy denominators, so breadth is visible without exposing a route, date or flight number. The workspace preview and the standalone widget render the same `snapshotView` model: five aggregate metrics, three coverage meters, the airline and aircraft lists, the privacy notes, and the taxonomy version, formatted generation time and short content-consistency hash.
- Circle: local passports, month aggregates, two-sided follows, per-leg shared logbooks, flight twins, trip reports, blocks and an owner-only moderation queue. Documents are sealed with a content-consistency hash and no document is uploaded.
- Annual review: `src/annual.mjs` derives one year from the local ledger and keeps the four-state boundary explicit. Only `flown` and `diverted` legs enter the headline totals; `scheduled`, `cancelled` and `unknown` legs are counted separately and never fill a number. New airports, aircraft and airlines are compared with earlier years. `src/share-card.mjs` renders a self-contained 1200×630 SVG for the year or one confirmed flight, using only design tokens and the outlined wordmark. Airport codes are opt-in on the annual card; a flight card omits the full date, registration, seat and note. The browser rasterises the same SVG to PNG without a server or a font request.
- Settings: private backup, restore and workspace recovery; when the node runs with `--tenancy`, also the identity panel (role, members, invites, active sessions, audit, switch, export-then-delete).

## Design system
`design/tokens.json` is the only source for colour, typography (including the CJK stack), spacing, radius, elevation, motion, focus, map and data-visualisation tokens. `npm run tokens:build` generates `src/tokens.css`; `npm run tokens:check` fails CI when the generated file drifts. Page CSS contains no raw hex colour and every `var(--…)` must resolve. Status is never colour-only: each state has a label and a border pattern, and both light and dark pairs meet WCAG AA. `design/surfaces.json` names the six scenario surfaces and the worlds that use them, and `design/motion.json` names the motion roles; `test/design-system.test.mjs` fails when a surface, a motion token or a component drifts from the CSS.

## Brand assets
`brand/` holds the generated identity: the primary wordmark with its vermilion full stop, the inverse and one-colour variants, the A-route symbol, the app icon, the 32 px favicon and the 1200 × 630 social card. `scripts/brand.mjs` derives every file from the mark geometry and `design/tokens.json`; `npm run brand` regenerates them and `npm run brand:check` fails when a committed asset drifts. The interface loads `brand/logo.svg` in the light brand row and `brand/logo-inverse.svg` in dark mode and the gallery, with `brand/favicon.svg` as the tab icon. `docs/BRAND.md` is the normative document for construction, clear space, colourways, voice and naming; `TRADEMARK.md` separates the Apache-2.0 code grant from the marks.

`design/components.json` is the component contract (props, variants, states, accessibility notes). `gallery.html` renders every component in default, loading, empty and error states, plus the token palette. `npm run test:a11y` checks thirteen pages at five viewports (390, 768, 1024, 1440 and 1920) in both themes for landmarks, headings, labels, names, duplicate ids, ARIA references, target size, keyboard focus and token contrast. `npm run test:visual` compares a deterministic style fingerprint for 130 page/theme/viewport snapshots and proves that a one-pixel token mutation is detected while an unrelated text edit is ignored. `npm run test:perf` enforces the bundle, first-contentful-paint, DOM-node and memory budgets, and the 5k-route atlas build/camera budgets when the atlas ships. The visual gate deliberately fingerprints computed tokens and component styles rather than raw pixels, so it is stable across font rendering while still failing on any token change.

## Research semantics
Two evaluation layers keep research behaviour falsifiable. AviationBench v1 scores answers against 48 frozen gold cases with four deterministic baselines. The agent evaluation scores the run that produced an answer: the adaptive window, unknown preservation, claim grounding, tool trajectory, budget discipline and determinism over eight briefs. A `fabricator` baseline rewrites unknown schedule claims into observed facts and must lose on unknown preservation and grounding; if it does not, the decision asks for a revisit rather than keeping the verification layer. Both are local, use the committed pack, and run in CI. A third offline evaluation (`npm run plan:eval:check`) freezes the optional local-model draft contract: eight scripted cases cover field filling, explicit-scope preservation, invalid output, an unknown entity, an unreachable endpoint, the disabled adapter and an injection string. A fourth, stratified evaluation (`npm run aviation:eval:check`) freezes 48 aviation cases across region, year, carrier, source coverage, codeshare, rebooking and diversion; it reports precision and coverage together per stratum with sample sizes, treats the listed acceptable unknowns as unknown unless a claim is fabricated for them, and injects provider timeout, partial response, stale cache, conflicting sources and restart mid-run, requiring that no fault turns an unknown into a fact. Its observed cases come from the BTS pack; codeshare, rebooking and diversion event facts are labelled synthetic fixtures on real routes, carriers and months, and the evaluation runs offline at a local provider boundary.

A research brief is compiled into `MissionSpec` v1 before any work starts: goal kind, entity ids, typed constraints (origin, destination, distance, aircraft, airline, cabin, date, budget), provenance, revision and a bounded research policy (source ids, tool-call, wall-clock, model-token and fetch-byte budgets). The same validator exists in JavaScript (`src/mission.mjs`) and Python (`server/mission.py`); `test/fixtures/mission/basic.json` is the shared corpus and both sides must accept it byte-for-byte. An invalid spec is rejected before a tool call, and unknown codes are surfaced as `unresolvedEntities` rather than guessed.

The shipped executor is deterministic. It reads a captured flight ledger, keeps only airports confirmed by a `flown` or `diverted` leg (a `scheduled`, `cancelled` or `unknown` leg never proves a visit), filters large airports inside the declared distance and plans only tools whose data coverage is met. The plan is a typed list of tool calls: `coverage.read`, `entity.resolve`, `route.observed`, `route.scheduled`, `distance.compute`, `candidate.rank` and `evidence.verify`. If no covered path exists the run ends as `no_covered_path`; if the plan exceeds the tool budget it ends as `budget_exhausted`. Both states are retryable but never silently downgraded. Preference text is preserved in the brief and shown with the report, but it is not used to infer aircraft, schedules or availability. When a target aircraft or airline is set, the observation lookup is adaptive but bounded: it starts with the six most recent months and widens once to the whole pack only if that window has no target evidence, recording both attempts and a typed stop reason (`target_evidence`, `no_target_evidence`, `observation_unavailable` or `no_target`). It never retries per row or widens without limit, and widening to older months is stated in the report because evidence age matters.

Observation rows pass a passenger-eligibility gate before they can support a candidate. Scheduled passenger classes (`A/C/E/F/K/Z`) with reported seats are `eligible`; all-cargo classes (`G/P/R`) and zero-seat rows are `ineligible`; non-scheduled classes (`L/N/Q/V`) and unknown classes are `needs_verification`. `F` is a BTS statistical category, not a first-class cabin. The report shows eligible, needs-verification and ineligible counts plus the exclusion reasons, so a cargo row is never counted as a passenger route. A candidate is `eligible` only when every hard constraint is satisfied; an unknown hard constraint keeps it in `needs_verification`, never in the eligible set.

A target aircraft and airline are matched against the committed BTS T-100 pack only. For each candidate, evidence is directional: it must be an observed segment from a stated origin to that candidate, operated by the target carrier and (when set) the target variant. Observed destinations are added back to the candidate set even when they lie outside the nearest distance band, and ranking puts eligible candidates first, then target evidence, then great-circle distance. The report shows the matching carrier, segment, month, departures, seats and passengers, plus the pack scope and the selected months. It is explicitly historical and U.S.-touching; the pack cannot speak for Asian short-haul routes, current schedules, fares, seat availability or cabin products. When an origin is outside the observed coverage, the report says so instead of extrapolating. Cabin is stored as a personal target and is never presented as observed.

Every candidate carries `EvidenceClaim`s and a verification record. Generation and verification are separate: the verifier re-checks a claim against the stored dataset, and returns `verified`, `unsupported`, `unknown`, `stale` or `conflicted`. A claim whose cited dataset does not match the stored dataset is `unsupported`; two claims with the same subject and predicate but different values are `conflicted`; a claim past `staleAfter` flips to `stale` without a code change. None of these stages can create a current schedule, a fare, a cabin or a future aircraft assignment.

The workspace renders one typed `AgentResult` v1 (`src/agent-result.mjs`, `server/agent_result.py`), never prose. It carries the brief, candidates with constraint checks and evidence badges, claims, flattened constraint checks, map layers, suggested actions, unresolved questions and execution status. The dossier has six tabs: plan, candidates, constraints, evidence, unresolved and map layers. `unknown`, `violated` and `satisfied` have distinct badges; a candidate whose hard constraint is unknown is shown but not selectable. Map layers and their list equivalent come from `mapLayers`, not from a renderer rule. The result is validated as a whole before rendering; an invalid object shows an error state and no partial candidate table. `test/fixtures/agent-result/golden.json` is the shared corpus, and deleting the legacy `steps[]` field does not affect rendering. `server/service.py` still emits the legacy fields for one release so the previous renderer can be restored by flag; the new path does not read them.

A candidate may carry `availability` (version 1, optional): a route-evidence `level` (`published_schedule`, `historical_observation`, `unknown_or_conflicting` or `geographic_candidate`, strongest first), an `evidence` state, `explorationOnly`, the `direction`, `source`, `window` and `operators` the level rests on, `currentService`, `sameCityAsOrigin`, `reasons`, and the facts `service`, `seat`, `fare` and `assignedAircraft`, each `scheduled` only when a valid schedule establishes it and otherwise `unknown`. The node computes it from schedules and observations already stored on the node; it never fetches a timetable. An absent observation is `no_operation_observed` only when the origin is covered by the loaded window and the pair is one the stored pack could hold: both airports listed in the pack, exactly one of them in the United States by the pack's own country columns; any other pair is `not_covered`, as is every pair of a research that states neither a variant nor an airline (such a lookup reads no candidate from the pack). Both validators (`src/agent-result.mjs` and `server/agent_result.py`) apply the same rule: a present `availability` that is not an object is invalid; an object whose `version` is not 1 is skipped; version 1 is checked strictly. The renderers group and label candidates by the level only when the version is 1. `test/fixtures/agent-result/route-evidence.json` is the shared corpus for this field and for the regression evaluation in `bench/route_evidence_eval.py`.

State transitions: queued -> running -> ready -> selected -> reviewed; planned runs may also end as `no_covered_path` or `budget_exhausted`. queued/running/failed and both uncovered states can be cancelled; failed/cancelled/uncovered can retry. Every execution is a `research_runs` row with its own fence token, trigger, attempt and checkpoint. An expired lease is re-queued with a new fence, so a late or zombie worker is recorded as `discarded` and can never publish over the current result. A completed calculation writes only when its fence, `run_id` and `status='running'` still match. Cancelling or retrying increments the fence immediately; a manual retry resets `attempts` to zero.

The evidence stage checkpoints after each observation window. A recovered run resumes from `stage: evidence` with its candidate set, plan, coverage and adaptive history, seeds completed tool calls by idempotency key so they are reported as reused rather than re-executed, and continues at the next window. `timeout`, `internal` and `lease_expired` failures retry within `maxAttempts` (1–5, default 3) using 5/20/80/300-second backoff. A tool-budget exhaustion is terminal `budget_exhausted`; a mission error or a missing approval is terminal `failed` with a typed `failure_kind`. Every run, retry, discard, tool call and schedule change is appended to a bounded event timeline (the latest 200 per brief), and the dossier shows run history, events and approval records.

A brief can carry `mission.schedule` with `intervalSeconds` in 60–86400. A newly created scheduled brief starts immediately; a completed run sets `next_run_at = now + interval`, and a run that ends as `no_covered_path` or `budget_exhausted` is also eligible for the next window. Enabling a schedule on an existing `ready` report waits for the next interval; enabling it on a failed, cancelled or uncovered brief queues one immediate run. Selecting a candidate or saving a post-flight review pauses the schedule so reviewed evidence is never replaced; the user can pause or re-enable it from the dossier, where the next run and the interval are shown. Restoring a workspace backup imports queued/running rows as cancelled and disables scheduling, so an import cannot start an implicit run.

Tool calls go through the allow-list in `server/research_runtime.py`. An unregistered tool is refused. A registered `write` or `external` tool requires an explicit approved `research_approvals` row for that action; the shipped deterministic executor uses read-only tools, so the gate fails closed rather than granting itself a write capability.

An optional local model can draft the brief fields. Set `AERION_LOCAL_MODEL_URL` to a loopback OpenAI-compatible `/v1/chat/completions` endpoint (optionally `AERION_LOCAL_MODEL_NAME` and `AERION_LOCAL_MODEL_TIMEOUT`); with no endpoint the control stays hidden and the deterministic flow is unchanged. The draft endpoint sends only the fields the user typed, never the ledger, and accepts a strict JSON schema. It fills only values the user left empty: explicit origin, distance, target aircraft, airline and cabin always win. The result must pass the same `compile_mission` validator, and any invalid output, unknown entity, timeout or redirect falls back to the deterministic compiler with a typed reason. A draft never creates a research row, calls a tool or publishes anything; the user reviews the fields and presses create. Research execution and every claim remain deterministic.

A post-flight review is evidence-gated. It requires a confirmed ledger leg (`flown` or `diverted`) dated on or after the research job was created, touching the selected airport, and matching the target aircraft and airline when those targets were set. Missing actual aircraft or a mismatched carrier is a typed refusal, not a guess. This links exploration to the personal archive without fabricating completed travel.

## Persistence and recovery
SQLite in .aerion/workspace.db; WAL, revision compare-and-swap, previous ledger snapshots and an audit of state saves/restores. A published public profile is stored in its own single-row table so it survives restart and never shares a transaction with the ledger. Browser and CLI files are separate; use explicit JSON import to move the older browser archive into the service. Nothing is uploaded to third parties.

Security boundaries are documented in `docs/THREAT_MODEL.md`. The local API requires a bearer token, rejects foreign Host/Origin values, caps request bodies at 5 MB, rate-limits each client IP and serves only files inside `dist`. Evidence URLs are validated on write by `server/net_guard.py`: HTTPS only, no credentials, default port, no local names, and every DNS answer must be public. A mixed public/private answer is rejected so DNS rebinding fails closed. The service does not fetch evidence URLs at request time; `validate_redirect_chain` fixes the per-hop contract for any future fetcher. UI text is rendered with `textContent`, never `innerHTML`. CI runs `npm audit --omit=dev` and a tracked-file credential scan (`npm run secrets:check`).

## Operations

The workspace binds its socket, then runs pending schema migrations in a boot thread. `/healthz` means the process is alive; `/readyz` and every API route stay 503 with `stage: migrating` until the schema is current, and a failed migration stops the process with a non-zero exit. Migrations are serialised by `<database>.migration.lock`, a private pre-migration database copy is written first, and successful upgrades record `schema.migrated`. Operational logs are JSON with an allow-listed field set; ledger rows, notes and tokens are never logged. `npm run drill:restore` restores a backup into a clean database and checks integrity, revision, ledger/research rows, the 0600 mode and the recovery file.

`Dockerfile` builds the static bundle with a pinned Node stage and serves it from a stdlib-only Python image as UID 10001. `docker-compose.yml` publishes only `127.0.0.1:4174`, uses a named `/data` volume, a read-only root filesystem and drops all capabilities. `docs/DEPLOY.md` documents the upgrade path and the refusal to open a newer database with an older build.

## Benchmark

`bench/` is AviationBench v1: 48 frozen cases derived from the committed T-100 pack (24 answerable, 8 unanswerable, 8 constraint, 8 recovery). Four local baselines produce answerable accuracy, coverage, evidence precision, unsupported-claim rate, abstention recall, constraint-violation rate, mission success, recovery, retrieval and p50/p95 latency. An always-`unknown` baseline scores zero on accuracy and coverage, which is asserted in `bench/test_bench.py`. Human adjudication and inter-annotator agreement are reported as pending until two reviewers label the sample; see `bench/README.md`. The stratified aviation evaluation (`bench/aviation_eval.py`, fixture version 1.0.0) adds 48 cases in five strata dimensions with a precision-and-coverage report per stratum, sample sizes, three baselines (always-unknown, fabricator, wrong-fact) and five provider-boundary faults; every fault must preserve acceptable unknowns and produce no fabricated or wrong claim. Plan numeric targets are recorded as `targets-not-measured` until measured; only measured values are reported.

`schema/archive.json` is the single contract source. `npm run schema:build` generates the JavaScript and Python validators plus `migrations/manifest.json`; `npm run schema:check` fails CI if they drift. The boot path reads the authoritative `schema_version` row, runs pending migrations, and rejects a database from a newer build with a typed `unsupported_future_version` error instead of guessing. Archive files follow the same rule: v1 files load, migrate to v2, and future versions fail with a link to `docs/MIGRATIONS.md` and `migrations/README.md`.

Ledger reconciliation is deterministic. Identity is `(date, from, to, marketingCarrier, flightNumber)` when a flight number exists, otherwise `(date, from, to)`. Re-importing a corrected aircraft updates the existing leg (bumping `revision` and appending `mergeLog`) instead of adding a duplicate. A later user edit outranks a later import for the same leg, imports never erase a known status with the `unknown` default, and `registration`, `seat` and `note` stay private. Every save appends bounded `audit` entries (`ledger.add/update/delete/import`, `mission.add/update/delete`).

CSV import is a two-step operation. `previewImport` detects `aerion-v2`, `aerion-v1`, `openflights` or `generic-profile`, resolves aliases (including Chinese headers) or accepts an explicit mapping, and returns the planned counts with row/column/reason errors. Nothing is written until the user applies the preview; apply is a single locked save, so a failed save leaves the previous archive byte-identical. The report records the adapters, mapping, counts, warnings, invalid rows and the source SHA-256. Rollback reuses the previous state snapshot.

Collection insights are deterministic and denominator-bound. `data/taxonomy.json` is the single taxonomy dataset (version, scope, exclusions, variants, airlines); `npm run taxonomy:build` generates `src/taxonomy-data.mjs` and `npm run taxonomy:check` fails CI on drift. `src/discovery.mjs` derives completion per family and overall, airport gaps, firsts, the annual passport and rarity. `excluded` entities carry a user-visible reason; unknown flown codes are listed rather than hidden. Rarity below the configured minimum sample is `insufficient_sample`, never a "rare" claim. The same ledger and taxonomy produce byte-identical output.

## Open data registry
Every bundled dataset is described by a manifest in `data/sources/<id>.json`: source URL, licence and licence URL, attribution, granularity, anchor, semantics, latest availability, retrieval time, SHA-256, row count, parse-failure rate, last success, refresh cadence and redistribution. `npm run data:verify` validates the manifests and checks every checksum; `npm run data:check` also fails if `ATTRIBUTION.md` is stale, and `npm run data:attribution` regenerates it. `npm run data:report` prints age and a stale flag per source; `.github/workflows/data-freshness.yml` runs the same check weekly and fails on a stale dataset or a parse-failure rate above 5%.

Airport updates go through `npm run airports -- /path/to/airports.csv`. The adapter keeps ICAO and municipality when present, reports added/removed/changed rows and coverage by type/country, and refuses a removal above 10% unless `--allow-large-removal` is passed. A removed code still referenced by the ledger is written to `data/airports.retired.json` and remains loadable by the service; `npm run airports:restore` merges it back after review. Re-running the same CSV is a no-op. Do not forward-fill missing fields or invent airport data.

`GET /api/coverage` derives the same matrix the `#/coverage` page shows; it reads manifests at request time, so adding or deleting a dataset flips its cells without code changes. Each covered/unknown cell carries `datasetId`, `datasetVersion`, `contentSha256`, `updatedAt` and the manifest row count. The response also carries `summary` (region, capability and cell counts plus the three state totals), `capabilityCoverage` (per-capability totals) and `datasets` (the full manifest ledger, including entries with no declared coverage). The matrix is not a claim that a route, schedule or fare exists, and the declared-coverage ratio is not a completeness score.

`GET /api/observations/months` lists the available observation months, part hashes, exclusion counts and aggregate totals. `GET /api/observations` requires `month=YYYY-MM` and accepts `carrier`, `origin`, `destination`, `variant` (an ICAO designator or `UNKNOWN`) and `class`; `limit` is clamped to 500. Totals are computed over the whole filtered set while `rows` is bounded, and `truncated` tells the UI whether more rows matched. A missing or malformed month is a typed 400, an uncovered month is a 404, and an unreadable pack is a 503. The response names `datasetId`, dataset version, month file hash, source, licence and `semantics: observed`; it never presents an observation as a schedule.

The public profile has a small, explicit service surface. `POST /api/profile/publish` validates the allow-list, the snapshot version, the aggregate shape and the SHA-256 content-consistency hash before writing a single row; `GET /api/profile/snapshot` returns the stored DTO; `GET /profile.json` serves it without authentication for embedding; `GET /api/profile` reports whether anything is published and whether it is revoked. Snapshot payloads over 64 KB and unknown fields are rejected. Contract version 3 is a breaking change: a snapshot published by an older build is rejected as an unsupported version and must be republished once. There is no automatic republishing: a change to the ledger reaches the public link only after the user publishes again.

## Entity identity and equipment crosswalk
`data/entities/query/*.rq` holds the pinned SPARQL text; `npm run entities:fetch` is the only command that touches the network. The cached SPARQL result is committed in `data/entities/raw/` with a `.meta.json` sidecar that binds the query hash, row count and result hash at fetch time. `data/sources/wikidata.json` pins the same values; `entities:build` refuses to run when a query was edited after its fetch. `npm run entities:build` reproduces `data/entities/airlines.json`, `aircraft.json`, `airports.json`, `data/crosswalk/equipment.json` and `data/entities/index.json` byte-for-byte from that cache; `npm run entities:verify` checks the pinned hashes and `npm run entities:check` fails CI on any drift. The app never calls SPARQL at request time.

Every published entity has English and Chinese labels. Wikidata aliases are kept where they exist and the index reports extra-alias coverage separately, so a missing second Chinese name is visible rather than papered over. Historical airlines are retained deliberately: unresolved ledger codes are listed in the resolution report rather than silently dropped. `GET /api/entities` returns the pack counts and the crosswalk rows; the `#/coverage` page renders the same table.

`GET /api/identity?kind=airline|airport|aircraft&code=...` resolves one code or exact name against the same pinned pack. Resolution is ordered and kind-scoped: stable id first, then ICAO, then IATA, then an exact case-folded English/Chinese name or alias. A unique hit returns `resolved` with the canonical QID, labels, codes and Wikidata URL; several exact hits return `ambiguous` with candidates and no canonical id; no hit returns `unmapped` with `not_in_entity_pack`. No fuzzy score or nearest guess is produced, and a 2–3 character BTS DOT carrier code is explicitly noted as not being an ICAO/IATA designator. The `#/settings` page exposes the same lookup and shows the pack version and CC0 licence.

The equipment crosswalk maps Aerion variant ids to ICAO 8643 and IATA type codes, then to a Wikidata identity only when the match is unique. Identity matching is tiered: an exact Wikidata label or manufacturer-prefixed marketed name outranks an alias, and an alias outranks a Wikidata short name; matching stops at the strongest tier with a hit. A Wikidata item whose label is a family aggregate (for example `Airbus A320 family`) is never published as the identity of a specific variant: it can only produce `reason=family_only` with `familyCandidates` pointing at the family QID. An exact marketed type may still be family-class (for example `Airbus A319`), so the class alone is not a gate. `mapped`, `ambiguous` and `unmapped` are distinct states; multiple survivors in the winning tier are `ambiguous`, and neither `ambiguous` nor `family_only` ever receives a concrete QID. Every mapped row records `matchedOn` (`name` / `alias` / `designator`) plus the exact matched value, so a mapping can be audited without re-running SPARQL. A raw equipment string that resolves to multiple variants stays ambiguous. BTS T-100 equipment strings are resolved by `resolveEquipment()` from the same crosswalk, so an unknown code is surfaced as `unknown_equipment`, never coerced to a nearby variant. `npm run entities:report -- --ledger path.json` prints mapped/ambiguous/unmapped counts, label and extra-alias coverage, plus the top unmapped codes with sample volumes. At dataset `2026.12.11` the crosswalk is 21/34 mapped (61.8%), 0 ambiguous, 9 family-only and 4 no-match; `entities:report` is the authoritative published figure.

Workspace export preserves research inputs, reports, evidence and ledger. Restore validates its basic structure in advance, creates a complete private recovery copy beside the DB, then replaces the workspace in a transaction. Imported queued/running tasks become cancelled and require manual retry.

Recovery files contain personal information; protect the .aerion directory. Preserve a whole workspace backup rather than copying an active WAL database file.

## Verification
- Node domain/storage/worker tests: 421 passing, including the reconciliation matrix, status semantics, private-export checks, adapter detection, explicit mapping, import dry-run/apply parity, forced save failure, duplicate ids, taxonomy arithmetic, excluded/unknown states, rarity boundaries, determinism, snapshot allow-list/content-consistency-hash/revocation, manifest validation/checksum failure, freshness, coverage cells, the coverage summary/capability/dataset ledger contract, airport parser/diff/removal guard, a 10k-row preview budget, pinned entity reproducibility, family-aggregate rejection, bilingual alias coverage, the mapped/ambiguous/family-only/unmapped crosswalk matrix, T-100 parsing/exclusion/idempotency, prepared-part tampering, ZIP reading, committed-pack invariants, the shared MissionSpec fixture and the shared AgentResult golden contract (including steps-independent rendering and unknown-vs-violated selectability), the ADR structure guard (numbering, required sections, ADR-0001 supersession and the measured ADR-0005 decision), the experience-shell guard (one persistent context band, a named static and unknown state, disabled refresh while loading, skip navigation and the no-script fallback), the locale-safe formatter contract (numbers, percentages, timestamps and text direction with an explicit locale), the public-profile v3 coverage contract (seen/total validation, rejection of impossible counts, and the same view model for preview and widget), the annual-review contract (confirmed-only totals, explicit pending counts, firsts against prior years, empty years, partial-date exclusion, longest-leg tie-breaking, distance and month arithmetic, self-contained share cards, opt-in airport detail and private-field omission), and the accessibility contract (ten-page audit matrix, live region, one main landmark, named navigation, no positive tabindex, skip-link resolution and forced-colour rules).
- Python service tests: 307 passing, including the operator routes (absent without the token, token-only, suspension on every path, export-before-delete, the last-workspace refusal), the local identity layer (token digest and forgery, expiry, rotation, role matrix, one-time and expired invites, pre-acceptance invite revocation, scoped session listing and revocation, cross-workspace refusal, last-owner guard, explicit ownership transfer, re-entry, removal and re-join, export-then-delete with file cleanup, bounded audit without tokens), the Circle protocol (passport v3 content-consistency hash/allow-lists and month derivation, abuse corpus, two-sided follows and nonce binding, revoked passport/share rejection, block and moderation, trip validation, no-ledger-access share import, per-peer twins), and the loopback-only local-model configuration, strict draft schema, explicit-scope preservation, private-ledger exclusion, malformed/oversized/redirect/timeout fallback and a draft endpoint that never writes a research row, revision conflicts, restart persistence, job cancellation/retry, fence-guarded writes, lease recovery that never duplicates a completed write, scheduled re-runs with pause/resume, checkpoint resume without repeating the evidence query, bounded timeout retries with typed `failure_kind`, unknown-tool refusal, the write/external approval gate, the tool-call budget and deadline, additive upgrades of an old research table, target validation, target-variant observation evidence, explicit coverage gaps, evidence URL rejection, confirmed-and-dated flight-bound review with target aircraft/airline matching, profile publish/snapshot/revoke, backup restore that disables scheduling, the manifest-derived coverage matrix with summary and dataset ledger, the entity summary, kind-scoped identity resolution with ordered code/alias matching, explicit ambiguity and BTS-code non-inference, observation months/totals, unknown-equipment filtering, the per-row passenger verdict and the passenger-only filter with explicit exclusion reasons, the carrier/route/aircraft metric groups with reconciled totals and denominator checks, the cross-month coverage index with explicit gaps and month-query reconciliation, the typed airline/airport/aircraft domain query with reconciled monthly totals, both-direction airport counting, raw-code aircraft matching, explicit gaps and passenger exclusion, the aircraft intelligence report with reconciled operators/routes, month-bound family comparison and unknown-equipment separation, the airline intelligence report with reconciled network/fleet groups and explicit raw equipment codes, the airport intelligence report with both-direction counting and reconciled destination totals, the observed atlas with merged directions and coordinate coverage, deterministic temporal verdicts with explicit references and source lag, bounded adaptive evidence windows with typed stop reasons, typed month errors, the shared MissionSpec contract with non-truncated explicit codes, passenger eligibility, confirmed-visit semantics, coverage-aware planning with `no_covered_path` and `budget_exhausted`, constraint checks, claim verification, conflict and staleness handling, the AgentResult builder/validator golden contract, the invalid-result rejection path, SSRF/DNS-rebinding rejection, redirect-chain revalidation, the API rate limiter, readiness stages, the migration lock/pre-migration backup and the structured-log allow-list.
- Agent evaluation: 8 briefs (5 executable, 3 invalid) pass `adaptiveContract`, `unknownPreservation`, `claimGrounding`, `trajectoryIntegrity`, `budgetDiscipline` and `determinism` at 1.0 with `fabricationRate` 0.0; the fabricator scores 0.0 unknown preservation and 1.0 fabrication. `npm run agent:eval:check` fails if the shipped executor or the fabricator decision regresses. Bench self-tests: 17 passing.
- Aviation agent evaluation: 48 frozen cases (30 observed, 6 uncovered, 6 codeshare, 6 rebooking, 6 diversion) across region, year, carrier, source coverage and scenario. The shipped adapter scores precision 1.000 and coverage 1.000 over 90 expected facts with unknown preservation 1.000 and 0 fabricated claims; always-unknown has null precision, 0.000 coverage and 0.125 mission success; the fabricator has 0.385 precision, 0.000 unknown preservation and 144 fabricated claims; the wrong-fact baseline has 0.533 precision and 0.533 coverage. Five faults (timeout, partial response, stale cache, conflicting sources, restart mid-run) preserve every acceptable unknown with 0 fabricated and 0 wrong claims. `npm run aviation:eval:check` fails on any regression.
- Build passes, `npm run schema:check`, `npm run taxonomy:check`, `npm run data:check`, `npm run observations:verify`, `npm run observations:check`, `npm run entities:verify` and `npm run entities:check` pass locally.
- Browser smoke covers the empty logbook journey, four legs entered through the form, year-grouped records with summary/pagination/detail, the absence of any demo mode, flight CRUD with status badges and cabin/seat, planned-vs-actual aircraft change, catalogue confirmed history, reload persistence, discovery, missions, preview-first CSV import with explicit mapping, report download, rollback, JSON restore, aggregate publish, widget rendering, revocation refusal, taxonomy version/completion, `insufficient_sample` and 375px responsive width.
- Tenancy smoke covers the unclaimed gate, loopback claim, HttpOnly cookie, workspace creation and switching, per-workspace revision isolation, viewer 403s, one-time invites, invite revocation, scoped session listing and per-device revocation, explicit ownership transfer, last-owner and self-role guards, tenant-scoped workspace lists, audit without tokens, export-then-delete, owner re-entry and cross-site refusal.
- Operator smoke (`npm run test:admin`) drives the console in a browser against a node with the token and a node without it: a refused token, the token in memory only, metadata only, suspend and resume, export-before-delete with the name confirmation, the audit trail, the phone layout, the "no console here" answer and the suspended gate.
- Circle smoke covers a real passport publish, month aggregates, browser import, two-sided follow, per-leg share with trip report, twin rendering, unchanged `/api/state`, revoked passport/share refusal and the owner moderation queue across two services.
- Workspace smoke covers onboarding, name-to-code resolution, catalogue detail, queued research with target aircraft/airline, observed evidence, coverage-gap wording, candidate selection, evidence persistence, the coverage matrix, the BTS observation filters/empty state, the entity/crosswalk table, canonical identity lookup with an unmapped BTS code, the domain query for an airline, the airport detail observed archive, the aircraft intelligence and family tables, the airline intelligence and route tables, the airport intelligence and destination tables, local profile publish to `/profile.json` and revoke, the v3 coverage blocks in preview and widget, a scheduled brief with run history and pause/resume, the local-model draft control filling only blank fields while holding the session token, authentication and mobile layout.
- `npm run test:design` passes: 130 visual snapshots plus the mutation self-test, thirteen pages × five viewports × two themes for a11y, and the measured bundle within the perf budget.
- The design language is machine-readable in `design/language.json`: seven principles, five personal states, the four reported semantics plus `unknown`, typography roles, the spacing/radius/elevation/motion/focus scales, the scenario surfaces and seven hard rules. The gallery renders it and the test resolves every reference to a real token, so a label or pattern cannot drift from the token it describes.

The logbook is a year-grouped journey rather than a flat list. Each year reports how many records and how many were flown, each leg is a timeline entry with a status badge and a visible flight/aircraft line, and `详情` opens a definition list for flight, operator, aircraft (including a planned-to-actual change), cabin, seat, registration, distance, source and private note. Missing fields say `未记录` or `未知` instead of disappearing. The page header states totals and flown distance, pagination reports the visible range, the search field is a live status region, and the empty state offers the first-flight and sample-ledger actions. The ledger uses the same explicit-locale formatter as the rest of the workspace.

User-facing numbers, percentages and timestamps go through `src/i18n.mjs` with an explicit locale instead of `toLocaleString()` reading the host. The interface copy is still zh-CN; the formatter contract means a future locale is a copy change, not a rewrite of every render site, and the output no longer drifts between a browser and CI. The accessibility audit now covers research and settings as well as the five main pages and the gallery, and it fails on a missing live region, a second `main`, an unnamed `nav`, a positive `tabindex` or an unresolved skip link. Forced-colour and higher-contrast modes keep the text and border patterns.

The shell names six worlds instead of listing pages. One brand row carries the wordmark, the six worlds (旅程 Journey, 地图 Atlas, 档案 Logbook, 机库 Hangar, 探索 Explore, 护照 Passport), a ⌘K/Ctrl+K search trigger, the record action and an account menu; a world with more than one page shows a sub-tab strip under the context band, and on a phone the brand row keeps wordmark, search, record and account while a five-item tab bar carries the worlds. Explore stays reachable from the Hangar gaps, the command palette and the Journey shortcuts. Coverage, knowledge, billing and settings are not a world: they live in the account menu on the Utility surface. The palette searches airports (the local catalogue plus the lazily fetched CC0 bilingual index `data/search-index.json`), the curated airline and aircraft taxonomy, flight numbers and the user's own flights; a code shared by more than one entity is shown reference-only, with no action. Page bodies follow the chart-table grammar: a kicker and serif title, a full-width plate (map, annual poster or portrait), ruled readout bands and ledger rows, then provenance. The cover pairs a full-bleed route map with a title block and a three-column register; the atlas stacks its layer controls above the map on phones so the map is never buried; the annual page frames a year poster with a live share-card proof.

One persistent shell band sits above every page and names the source of the current view: `本地服务` or `静态档案`, the latest observed month with its temporal verdict, the source search lag and the time the status was last read. It re-reads on `aerion-ready` and on demand, disables its button while loading, and renders `unknown` as its own dotted state rather than an empty label. A `<noscript>` notice states that the archive needs JavaScript. The band never shows a value it cannot source, so a static export cannot look like live research.

ADR-0005 keeps vanilla ESM and the SVG atlas for v1.1. It cites the measured bundle, the visual/a11y gates and the browser/workspace journeys, and it names the thresholds that would force a revisit. A test enforces ADR numbering, required sections and the supersession link, so the decision cannot silently disappear.

Both local browser smoke journeys pass. Remote CI for the latest commit must be checked independently.

## Release status
`v1.2.0` ships the surfaces described in this document. Live schedules, fares and current operated aircraft, model-generated evidence or narrative, full official aircraft/airline registries, hosted authentication (OIDC, passkeys, Postgres + RLS) and production deployment remain open; local multi-workspace identity is opt-in and deliberately not a substitute. The tagged release, its evidence and every known limitation are recorded in [`plan/release-report.md`](plan/release-report.md).

### Research confirmation recovery

A client may supply a fresh canonical lowercase UUIDv4 as `submissionId` in
`POST /api/research`. The accepted job uses that ID in the authenticated
workspace. Repeating the same normalized plan and attempt limit returns its
current state, even after restart or quota exhaustion. A different plan with
the same ID fails with 409. The initial ledger snapshot and generated mission
ID are preserved. No key means a new job per request, as before.

The guarantee lasts while that job exists in the workspace database. Backup
restore or deletion can remove it. The identifier is not an access token.
Atelier uses a fresh key per explicit confirmation when randomUUID is available.
After an ambiguous response it checks the job once by ID with the same session
binding, without another POST. A failed read leaves the outcome unknown. A new
review and confirmation is a new intent. The browser keeps no recovery queue.
