# Deployment

Aerion runs in three shapes, and all three are in this repository:

| Shape | What it is | Start |
| --- | --- | --- |
| Single user (default) | one archive, one process token, loopback only | `npm start`, or the container |
| Local identity | several workspaces on one machine, claimed on loopback | `python3 server/service.py --tenancy` |
| Hosted node | the same service behind a TLS proxy on a public origin, GitHub sign-in, optional self-service tenants | `AERION_PUBLIC_ORIGIN=… python3 server/service.py --tenancy` |

A hosted node is a node you operate: the project runs no service for you. The
operator console exists ([ADR-0020](adr/0020-operator-console.md)), there is no
packaged hosted deployment yet (issue #89), and the real GitHub path has not
been run against GitHub because no OAuth App is registered. What a hosted node
does and does not promise is recorded in
[ADR-0012](adr/0012-github-identity.md) and
[ADR-0018](adr/0018-cloud-sign-up.md).

## Container (recommended for a long-running local workspace)

`Dockerfile` builds the static bundle with a pinned Node runtime and serves it
from a stdlib-only Python image as UID 10001. The image is labelled
`org.opencontainers.image.version=1.1.0-beta.1`; `docker-compose.yml` tags it
`aerion:1.1.0-beta.1`, publishes the service only on `127.0.0.1:4174`, keeps
`/data` in a named volume, runs with a read-only root filesystem, drops all
capabilities and probes `/readyz`.

```sh
docker compose up --build -d
curl -fsS http://127.0.0.1:4174/readyz
docker compose exec aerion python3 scripts/restore_drill.py --self-test
```

The database lives in the `aerion-data` volume at `/data/workspace.db`. Back it
up with `GET /api/backup` (bearer token from `/api/session`) or by copying the
volume; both are private files. `docker compose config --quiet` and the
container job in CI build the image, wait for readiness, run the restore drill
and scan the logs for private markers.

If you publish a different host port, pass the matching `Host` value with
`--allow-host` (for example `--allow-host localhost:8080`); the API rejects any
Host header it was not explicitly configured to accept.

### Upgrade and downgrade

- Pull/rebuild the image and restart. Pending schema migrations run at boot and
  are serialised with a lock; a private pre-migration database copy is written
  first.
- `/readyz` stays 503 until the migration finishes. A failed migration stops the
  process instead of serving a partial schema.
- Downgrading to an image with an older schema is refused with
  `unsupported_future_version`. Restore the matching pre-migration backup or the
  previous image and its `/data` volume; never point an older build at a newer
  database.

## Local
`npm ci --ignore-scripts && npm test && npm run build && npm start`. Open localhost:4173. The included server is for local verification, not hardened internet hosting.

### Local identity (opt-in)
To share one machine's node between several people, enable the local identity layer:

```sh
python3 server/service.py --tenancy
# or
AERION_TENANCY=1 npm run workspace
```

The first visit shows the session gate; the first owner is claimed on loopback only. Workspaces are separate SQLite files:

```text
<db>.control.db                  # workspaces, members, sessions, invites, audit
<db-parent>/workspaces/<id>.db   # one database per workspace
<db-parent>/exports/             # full export written before a workspace is deleted
```

Back up the **whole directory**, not only `workspace.db`: a backup that omits the control database loses memberships and sessions, and a backup that omits a workspace file loses that archive. `GET /api/backup` still returns one workspace's complete archive; use the settings panel's “下载工作区备份” per workspace.

Operational notes:

- The default remains single-user: without the flag there is no gate and no identity tables.
- The layer has no password. It separates workspaces for people who already share the operating-system account; it is not authentication and must not be exposed beyond loopback.
- Owners can revoke a pending invite, review active sessions and revoke one device, and transfer ownership explicitly. Each action is audited. Revocation takes effect on the next request; it is not remote device erasure. An existing control database gains the additive `invites.revoked` column on first start, and a whole-directory backup remains the safe rollback.
- In the container the client address is the bridge gateway, so `claim` is refused. Keep the container on the single-user token model, or run the service directly on the host for local tenancy. Hosted OIDC and Postgres RLS are still planned.

### GitHub sign-in and a public origin

The identity layer can bind a member to a GitHub account. The node is an OAuth
web application: it keeps a client secret, exchanges the authorization code
itself and never gives a token to the browser. Until an OAuth App is
registered, the two navigations answer `/?github_error=unconfigured` and
nothing else changes. This is a node you operate; the project runs no hosted
service for you.

1. Register an OAuth App in the GitHub account's developer settings. The
   callback URL must be exactly `<origin>/api/auth/github/callback`: a loopback
   node uses `http://127.0.0.1:<port>/api/auth/github/callback` with the port
   the service actually binds, a node behind a public origin uses
   `https://<public-host>/api/auth/github/callback`.
2. Start the node with the identity layer and the two variables, which must be
   set together:

```sh
export AERION_GITHUB_CLIENT_ID=Iv1.…   # public; reported by GET /api/session
export AERION_GITHUB_CLIENT_SECRET=…   # never leaves the process
python3 server/service.py --tenancy
```

3. Linking is a browser navigation: open `/api/auth/github/start?intent=link`
   while signed in. The callback replaces the session that started it. Signing
   in later (`intent=signin`) resolves the binding and nothing else: an account
   that is not bound to a member gets `/?github_error=identity_unbound` and no
   session. `GET /api/session/identity` lists the caller's bindings and
   `POST /api/session/identity/github/unlink` removes one.

A node behind a public origin is a **hosted node** and behaves differently on
purpose:

```sh
export AERION_PUBLIC_ORIGIN=https://aerion.example        # https, no path, not private
export AERION_BOOTSTRAP_TOKEN="$(openssl rand -hex 32)"   # only while there is no owner
python3 server/service.py --tenancy
```

- The service still binds loopback. Terminate TLS in a reverse proxy that
  forwards to it, preserves the original `Host` header, overwrites
  `X-Forwarded-For` and is the only proxy hop; anything else defeats the Host
  check and the per-IP limits.
- Cookies gain `Secure` and responses gain `Strict-Transport-Security`. The
  public host becomes a trusted `Host` and the public origin an accepted
  `Origin`.
- Owner re-entry by email is refused. The first owner is claimed in the browser
  — the claim form of an unclaimed hosted node asks for the token, keeps it in
  the form alone and drops it from the page on any failure — or with
  `POST /api/session/claim` carrying `bootstrapToken`. The token only works
  while the node has no owner and should be removed from the environment
  afterwards. Without it the node starts and nobody can claim it.
- A local session cannot switch to, list or delete another workspace. A GitHub
  session can, and only to workspaces bound to the same account.
- The last owner of a workspace cannot unlink their account.
- Pending sign-in state is in memory: run one process. One browser tab at a time
  can finish a flow.

#### Self-service tenants (opt-in)

`AERION_SIGNUP=open` lets a GitHub account that is not bound to any member open
a personal workspace of its own and sign in. The default is `invite`: an unbound
account is refused with `identity_unbound`, exactly as before.

```sh
export AERION_SIGNUP=open
export AERION_MAX_WORKSPACES=5     # per account; default 5
export AERION_MAX_TENANTS=0        # per node; 0 = unlimited (default)
```

- An account that is already bound signs in and creates nothing, whatever the
  switch says. A node with no owner refuses every sign-up (`node_unclaimed`):
  claim the first owner first.
- Sign-up creates exactly one personal workspace named `<login> 的飞行档案`,
  one owner member and one binding, in one transaction. The member's address is
  the account's own noreply address, `<id>+<login>@users.noreply.github.com`;
  no address is read from the GitHub profile and none is invented. Aerion sends
  no mail.
- The caps are enforced where an account can reach them —
  `POST /api/workspaces` — and again in sign-up. The refusals are 403
  `workspace_limit` and `node_full`. Accepting an invite adds a membership and
  no workspace, so it is exempt. A suspended workspace still counts against
  both caps: suspension is an operator action, not a way to gain room.
- Both variables are read only when the identity layer is on. A value that is
  not a whole number, or is negative, refuses to start.
- The only rate bound on sign-up is the existing per-IP limit on the two GitHub
  navigations (20 per minute). `AERION_MAX_TENANTS` is the only bound on how
  many tenants a node accumulates, and it is unlimited by default. The
  operator suspends, resumes, exports and deletes tenants with the console
  below.
- The gate says what a first sign-in will do, and its button reads 使用 GitHub
  登录或注册 when the node is open.

#### Operator console (opt-in)

`AERION_ADMIN_TOKEN` (at least 32 characters) enables the operator's own
routes. Without it those routes do not exist and answer `404`; with the
identity layer off, setting it refuses to start.

```sh
export AERION_ADMIN_TOKEN="$(openssl rand -hex 32)"
python3 server/service.py --tenancy
```

- The routes take the token as `Authorization: Bearer <token>` and nothing
  else: the comparison is constant-time, a member session or cookie is refused
  with 401 `admin_unauthorized`, a cross-site request with 403, and one client
  address is limited to 60 requests per minute (429).
- Open `/admin.html`. It is a standalone page: the app does not link to it and
  the service worker never caches it. The token stays in the page's memory —
  not in storage, a cookie or the address bar — the input is cleared on every
  attempt, and closing the page ends the session.
- The console shows metadata only: node counts, every workspace with its state,
  member / session / binding / pending-invite counts, size and timestamps, one
  workspace's roster, bindings and live sessions, and the audit trail. No
  flight, note, seat, registration or member address is returned.
- **Suspend** (optional reason) revokes every session of the workspace and
  refuses sign-in, invites, switching, pairing tokens and the published
  `/profile.json` and `/passport.json` until it is resumed. Nothing is deleted
  and the workspace keeps counting against both caps.
- **Resume** opens the ways in again; the sessions the suspension ended stay
  ended and members sign in again.
- **Delete** needs the exact workspace name, writes the full export to
  `exports/` first and refuses the last workspace (409).
- The log records one coarse line per request with a fixed route label and
  status. The token never reaches a log line, the audit table or a response.
- A traveller whose workspace is suspended is told so on the gate
  (`workspace_suspended`) instead of being asked for a sign-in that would be
  refused.

The real GitHub path has not been run against GitHub from this repository — no
OAuth App is registered — so treat the first live sign-in as the verification
step. `docs/THREAT_MODEL.md` lists the assets, the two egress endpoints and the
limits; [ADR-0012](adr/0012-github-identity.md) records the decision.

### Device sync (local bundles)

Device sync is built into the workspace service and works in both the default single-user mode and the opt-in identity mode. Nothing is uploaded.

1. On device A open `#/settings` and choose **导出同步包**. The file is `aerion-sync-v1` JSON containing the operations after cursor 0.
2. Copy it to device B by any means you already trust, then choose **导入同步包** in the same panel. B merges, materialises only the touched flights and lists any field conflicts with both values.
3. Keep the newer value or restore the losing one. Restoring is a normal local edit, so the next export carries it back to A.
4. Optionally create a read-only pairing token (`aer1p_…`) on the serving device and read `GET /api/sync/changes?since=<cursor>` over loopback from the other device. The token cannot write; revoke it in the same panel.

Operational notes:

- Sync history lives in the workspace database (`sync_*` tables). A directory backup already contains it; a `GET /api/backup` archive contains the ledger, not the pairing tokens.
- A bundle from a different workspace is refused once the target has data (`409`). Start from an empty workspace to adopt another archive's epoch.
- Bundles are capped at 1,000 operations and 5 MB. There is no scheduler or background replication: exchanging the file is the sync step.
- Clocks are wall clocks and bundles are plaintext. Do not treat the token or the file as encryption; see `docs/THREAT_MODEL.md`.
- Sessions live in the control database; deleting a workspace revokes its sessions and removes its `-wal`/`-shm` files after the export succeeds.

### Circle (local passports and shared logbooks)

Circle is built into the same service and needs no extra process or account.
Nothing is uploaded or fetched; exchange the JSON files by a channel you already
trust.

1. On each side open `#/circle`, set a handle and display name, then choose
   **发布护照**. The service signs the passport and serves it at
   `/passport.json`; **导出护照** downloads the same object.
2. Import the other passport with **导入护照 / 关注文件**. Send a follow
   request; the peer imports it, accepts, and returns the signed acceptance.
   Import that file to complete the two-sided handshake.
3. Select individual flown legs and **生成共享包**. The peer imports the
   `aerion-logbook-v1` file; it appears in their twins and never changes their
   ledger.
4. Block a passport to remove follows and invalidate shares. Reports stay in the
   local owner-only moderation queue.

Operational notes:

- The passport document contains only handle, display name, initials avatar,
  month aggregates and the signed public snapshot. Shared legs contain only the
  documented allow-list plus an explicit trip report; registration, seat and
  note are never copied.
- Revoking a passport re-signs it with `revokedAt`; importing that file is
  refused (`410`) and existing follows become `revoked`. Re-publish to create a
  new valid passport.
- Documents are capped at 512 KB, and each table has a row cap. There is no
  background sync, discovery server or push notification.
- The signature is a content hash, not proof of human identity. Trust comes from
  the out-of-band exchange; see `docs/THREAT_MODEL.md`.
- In a multi-workspace node, `/passport.json` needs `?workspace=<id>` unless the
  node has exactly one live workspace; a suspended workspace is not served.

### Cloud billing and model key

Billing is tenant-scoped accounting for a cloud deployment. There is no payment
processor, checkout, price, currency or automatic collection yet; the provider
adapter is an interface only. A self-hosted node is not a cloud tenant.

1. Start the hosted shape with `--cloud` for one workspace or `--tenancy` for a
   multi-workspace node. Neither flag uses the self-hosted plan.
2. Open `#/billing` to read the tenant plan, period, seats, research quota and
   the month's research-brief and model-draft usage.
3. A Free tenant gets 10 new research briefs per month. An owner may add a
   tighter self-cap (`0–10000`); leave it empty or choose **关闭自限** to fall
   back to the plan allowance. The lower limit is enforced before insertion.
4. Paid plans are listed but cannot be activated: `POST
   /api/billing/subscription` returns `409 payment_provider_unavailable` while
   no adapter is configured. Switching back to Free is a local downgrade.
5. Choose a month and **签发账单** to write one immutable
   `aerion-invoice-v1` document. **下载** exports the JSON; **对账** re-checks
   the content hash, plan snapshot, line quantities and totals. The invoice is
   explicitly unpriced (`charge: none`, `amountMinor: null`,
   `collection: not_collected`).
6. If the loopback model gateway requires a Bearer key, enter it under
   **模型 key** and save. The key is written to `<db-stem>.model.key` beside the
   workspace database with mode `0600`.

Operational notes:

- `<db-stem>.model.key` is outside SQLite and outside `GET /api/backup`. A
  directory backup should include it only if you intend the restored node to
  keep using the same gateway credential; otherwise restore the node without it
  and rotate.
- The key is returned only as a `sha256:` fingerprint. Rotation atomically
  replaces the file; revocation deletes it, and deleting a workspace removes its
  key file with its database. A gateway `401`/`403` falls back to the
  deterministic compiler, so research still works.
- Invoices contain the plan snapshot, usage and a content hash, never flights,
  notes or the key. The current month is `open`; an earlier month is `closed`.
  Reconciliation reports later usage on an open invoice without rewriting it.
- `AERION_CLOUD=0` disables cloud quotas on a tenancy node for local testing.
  `AERION_CLOUD=1` enables them on a single-user node. The default is cloud when
  tenancy is enabled, otherwise self-hosted.
- The provider adapter is deliberately disconnected. Wiring Stripe, Paddle or an
  internal billing service must add checkout, webhook verification, tax and
  collection before any paid plan is offered; none of that is claimed here.

### Installable shell and offline reading

`manifest.webmanifest` and `sw.js` ship with the static build, so any HTTPS
deployment (including `localhost`) can be installed from the browser menu. The
service worker caches the shell, modules, brand mark and the three runtime data
snapshots. It never caches `/api/`, `/healthz`, `/readyz`, `/profile.json`,
`/passport.json` or the operator console, so a session or an operator's token
cannot outlive itself in a cache.

- **Single-user node.** After a successful load or save, the last archive is
  mirrored into `localStorage` under `aerion.server.mirror.v1`. If the node is
  unreachable, the shell renders that mirror read-only with a visible banner;
  save attempts are refused instead of queued.
- **Shared workspace.** The archive is server-only. A flag records mode,
  deployment and workspace identity, but no state, flight, note or token is
  mirrored. Offline, the shell shows the workspace banner and an empty archive
  until the connection returns.
- **Static deployment.** There is no node, so the existing browser archive stays
  editable offline; the banner says so.
- **Deploying a shell change.** Bump `VERSION` in `src/sw.js`; the previous cache
  is deleted on activate. HTML, CSS and modules are network-first (cache
  fallback), data snapshots are stale-while-revalidate. Clearing site data also
  removes the mirror and any installed worker.
- **Updating.** On reconnect, choose **重新载入** in the banner or reload the
  page. There is no background sync and no offline write queue in this release.


## Independent static production
Publish **dist/** only to a static host that supports HTTPS and JavaScript modules (e.g. a self-hosted Caddy/Nginx site). Set correct MIME types for .mjs and .json, compression, and `X-Content-Type-Options: nosniff`. The source repository is public; never publish a workspace backup or `.private.json` file. GitHub Pages can serve `dist/` from a public repository; a private repository would need a paid plan. No hosting deployment is claimed. `dist/` also contains `admin.html`; it only ever talks to its own origin and refuses to send a token to a host that does not answer `/healthz` like a node, so a static publication may keep or delete it.

## I am an aviation enthusiast on hugoxk.github.io
1. In Aerion choose **导出公开档案 JSON**. The downloaded snapshot contains only aggregate counts, collection coverage, airline/aircraft code counts, the taxonomy version, a generation time and a content signature; no date, route, flight number, seat, registration or note. In the local workspace service, **发布到本地服务** instead stores the same snapshot and serves it at `/profile.json`; both paths produce the same signed bytes.
2. Place the reviewed profile.json alongside widget.html, widget.mjs, profile-schema.mjs, i18n.mjs, style.css, tokens.css and brand/logo.svg + brand/favicon.svg on the static host. Re-publish after each update. The widget validates the snapshot version, allow-list and signature before rendering. A contract version 3 snapshot is required; a version 2 file is refused and must be republished from the current build.
3. To withdraw a published identity, choose **撤销发布** and replace the hosted profile.json with the newly downloaded revoked file (or publish the revoked snapshot through the local service). The widget then refuses the snapshot with the revocation time. Revocation is local: the old file remains readable if it is still hosted, so overwrite or remove it on the static host.
4. After verifying the widget URL, add the following separately to the homepage (not modified in this work):

```html
<iframe src="https://YOUR-AERION-HOST/widget.html"
        title="我是飞友 · Aerion"
        width="100%" height="420"
        loading="lazy" referrerpolicy="no-referrer"
        style="border:0;border-radius:14px"></iframe>
```

Use a separate origin to isolate browser storage; configure frame-ancestors on the widget to permit the homepage. Production should set security headers independently of the development server. Keep the private app separate from the widget's public deployment if desired; publish only widget.html, widget.mjs, profile-schema.mjs, i18n.mjs, style.css, tokens.css, brand/logo.svg, brand/favicon.svg and approved profile.json.

## Optional local model drafting
The workspace can ask a local OpenAI-compatible endpoint to turn a free-text brief into a Mission DSL draft. It is off by default and never used for evidence, claims or narrative.

```sh
export AERION_LOCAL_MODEL_URL=http://127.0.0.1:11434/v1/chat/completions
export AERION_LOCAL_MODEL_NAME=qwen-local
export AERION_LOCAL_MODEL_TIMEOUT=5
npm run workspace
```

The URL must use `http` and loopback (`127.0.0.1` or `::1`); `localhost` is rewritten to `127.0.0.1`. Credentials, queries, fragments, redirects, arbitrary paths and non-loopback hosts are refused. `GET /api/session` reports whether the adapter is enabled, and the draft control stays hidden when it is not. Only fields the user typed are sent; the ledger, profile, flight numbers, dates, registrations and row notes are never part of the request. The model response must match a strict JSON schema and still pass `compile_mission`; any error falls back to the deterministic compiler with a typed reason. The repository bundles no weights and downloads no runtime. If the service runs in the container, the model must be reachable on the container's loopback; publishing a host endpoint is not supported by the default Compose file.

## Long-lived mission worker
Export private JSON, store locally with restricted permissions, run `npm run mission -- /absolute/path/to/state.private.json`. Writes via restricted temporary file + rename with an exclusive lock. For a persistent process run `npm run mission -- /absolute/path/to/state.private.json --interval 3600` (seconds 60–86400; Ctrl-C to stop). After a crash a stale .lock file must be inspected and removed only when the original process is confirmed absent. A local scheduler can also invoke the one-shot command; set working directory to repository root. Import the resulting file into Aerion after backing up existing state. No continuous service or scheduler is installed by default, and browser and CLI do not automatically synchronize.
