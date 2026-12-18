# ADR-0020 · The operator of a node manages tenants with a token of its own: `/api/admin/*` exists only when it is set, answers with metadata and never tenant data, and suspension stops a workspace without deleting it

Status: accepted
Date: 2026-12-16
Amended by: [ADR-0031](0031-node-report-queue.md) (the queue of data reports: the traveller's own words, read on request)

## Context

[ADR-0018](0018-cloud-sign-up.md) made a hosted node able to create tenants by
itself: with `AERION_SIGNUP=open` any GitHub account opens a personal workspace
and signs in. It also recorded what was missing — "No operator view of tenants,
no suspension and no deletion: that is issue #88." A public service that can
create tenants and can neither stop nor remove one is not operable: an abusive
tenant cannot be made to stop, a departed tenant cannot be removed, and the
operator cannot even see what the node holds.

What the node already had:

- Sessions, invites, roles, an audit table and export-then-delete, all reached
  through a member session. An owner can delete their own workspace; nobody can
  touch a workspace they are not a member of.
- `AERION_BOOTSTRAP_TOKEN`: a secret in the environment, compared in constant
  time, that works only while the node has no owner.
- Serving paths that iterate the workspace table: the background worker, the
  sync peer and the published `/profile.json` and `/passport.json`.
- A service worker that treats `/api/*`, `/healthz`, `/readyz` and
  `/profile.json` as network-only, and a build step with a list of files it
  must not precache.

Constraints this decision must respect:

- **The operator is not a member.** The operator's power must not arrive
  through a session: a session is scoped to one workspace, is revocable and can
  be minted by an invite, and an owner could otherwise promote themselves into
  other tenants.
- **A tenant's archive is not the operator's data.** The operator needs to know
  that a workspace exists, how big it is and when it was used. It does not need
  a flight, a note, a seat or a registration, and showing one would turn an
  abuse tool into a reading tool.
- **Stopping is not deleting.** The common case is "this tenant must stop now";
  the destructive case must be deliberate and recoverable.
- **Nothing is invented.** No plan, no price, no mail, and no reason the
  operator did not type.
- **No secret in a browser, a log or a cache.** The existing gates already
  refuse a token in a log line and a private response in the service-worker
  cache.

## Decision

### The switch

`AERION_ADMIN_TOKEN` (at least 32 characters, surrounding whitespace ignored)
enables `/api/admin/*`. Without it those paths answer `404`: the routes do not
exist, so a node that was never configured has no operator surface to probe.
With the identity layer off, setting it refuses to start, before the database
is opened.

### The credential

The routes accept `Authorization: Bearer <token>` and nothing else: no session,
no cookie, no query parameter. The comparison is `secrets.compare_digest` on
bytes. A wrong or missing token is `401 admin_unauthorized`; a request with
`Sec-Fetch-Site: cross-site` is `403`; one client address may make 60 requests
per minute before `429`. Each request writes one log line with a fixed route
label (`overview`, `workspaces`, `audit`, `other`) and a fixed status (`ok`,
`unauthorized`, `rate_limited`, `cross_site`, `suspend`, `resume`, `delete`) —
never a caller-supplied string, never the token.

### The routes

| Route | Method | Answer |
| --- | --- | --- |
| `/api/admin/overview` | GET | counts, the switches, total size |
| `/api/admin/workspaces` | GET | every workspace, deleted ones included |
| `/api/admin/workspaces/<id>` | GET | roster, bindings, live sessions |
| `/api/admin/workspaces/<id>/suspend` | POST | optional reason |
| `/api/admin/workspaces/<id>/resume` | POST | — |
| `/api/admin/workspaces/<id>/delete` | POST | exact name, export first |
| `/api/admin/audit?limit=&workspace=` | GET | bounded to 500, newest first |

Every answer is metadata: names, counts, sizes, timestamps, ids and audit
actions. No archive row, note, seat, registration, member address or token is
read or returned. Deletion answers with the export's file name, not a server
path. The queue of data reports is the one exception, and it is read only when
the operator asks for it ([ADR-0031](0031-node-report-queue.md)): its answers
carry the words a traveller wrote about the catalogue, and nothing from any
archive.

### Suspension

`workspaces.suspended_at` and `suspended_reason` are additive columns.
Suspending is one transaction: it revokes every session of the workspace and
writes one audit row. From then on the workspace is refused on every way in —
`authenticate`, `switch`, `workspaces_for`, `link_identity`, `sign_in`,
`sign_up`, `invite`, `accept`, `reenter` — and it leaves the serving paths
(worker, sync peer, `/profile.json`, `/passport.json`) without a deletion.
`GET /api/session` answers `403 workspace_suspended` instead of the generic
`401`, so a traveller is told what happened rather than being asked for a
sign-in that would be refused. A switch resolves membership first and the
suspension second, so a non-member cannot learn that a workspace exists.

Suspending frees nothing: a suspended workspace still counts against
`AERION_MAX_WORKSPACES` and `AERION_MAX_TENANTS`. Only the operator can
suspend, so suspension must not become a way for a tenant to gain room. A
hosted node keeps the ADR-0018 rule that an address is not an identity: an
unlinked session there counts the one workspace it is in.

Resuming clears the columns. The sessions the suspension ended stay ended.

### Deletion

The operator types the workspace's exact name. The full export is written to
`exports/` before anything is marked; a failed export leaves the workspace as it
was. Then sessions are revoked, bindings dropped, the row marked and the
database files removed. The last workspace is refused with `409`, before any
export is written.

### The console

`admin.html`, `admin.mjs` and `admin.css` are a standalone page. The app does
not link to it, the build does not precache it, and the service worker never
stores it or an `/api/admin/*` answer. The token lives in the module's memory:
the input is cleared on every attempt, nothing is written to storage, a cookie
or the address bar, and a reload asks again. `/passport.json` joins
`/profile.json` as network-only, because a cached copy would keep serving a
suspended tenant's document.

The page has its own stylesheet because the app's CSP forbids an inline
`<style>`, and its own script because it must not depend on the app shell. It
renders every value as text. Before it sends anything it asks `/healthz` and
refuses to send the token to an origin that does not answer like a node, so a
copy of the page on a static host cannot leak it.

### What this does not do

- No operator account, no second factor, no rotation or expiry of the token, no
  per-operator identity and no scope.
- No mail, no notification to a suspended tenant, no appeal.
- No plan, price, quota or payment.
- No bulk action, no search and no pagination: the list is the node's whole
  table.
- No change to what a member can do: an owner still deletes their own workspace
  the same way.

## Consequences

- New: `Registry.suspend`, `resume`, `admin_overview`, `admin_workspaces`,
  `admin_workspace`, `admin_delete`, `admin_audit`, `live_workspaces`,
  `_account_workspace_count` and `suspended_error`; the admin branch in
  `serve`; `admin.html`, `admin.mjs`, `admin.css`; `scripts/admin-smoke.mjs`;
  `WorkspaceSuspendedError` and the gate's suspended message.
- Tests: `server/test_tenancy.py` 35 → 43 (`SuspensionTests`, `OperatorTests`
  and the slot test), new `server/test_admin_routes.py` with 9 tests,
  `npm run test:service` 290 → 307, `npm test` 421 unchanged.
  `scripts/pwa-smoke.mjs` gains the never-cached assertions and
  `npm run test:admin` joins CI after `test:tenancy`.
- `npm run test:admin` drives the console in a real browser against two nodes,
  one with the token and one without, and asserts that the token is in no
  storage, cookie, URL or markup, that no request carries a session cookie, that
  no private marker from a tenant's archive reaches the page, that suspension
  ends every session and deletes nothing, that deletion needs the exact name and
  writes an export first, and that a node without the token says so.
- The first-visit bundle is unchanged in kind: the console is not imported by
  the entry document and is not precached. `npm run test:perf` measures the
  first visit at 187.4 KB gzip of 200.0 KB (47 files); the console's three
  files are printed with the other standalone pages and are not charged.
- A node with the token set is a node whose operator can read every tenant's
  metadata and remove any tenant. That is the point, and it is why the token
  must live in the environment of the process and nowhere else.
- A suspended tenant's sessions are gone for good: resuming does not restore
  them, and members sign in again.
- The operator's own actions are audited in the tenant's audit trail
  (`workspace.suspended`, `workspace.resumed`, `workspace.deleted`), with no
  actor, so a tenant's owner can see that the operator acted.

## Alternatives considered

| Option | Why not chosen |
| --- | --- |
| An operator role inside the identity layer | A session is scoped to one workspace and can be minted by an invite; an operator would need a membership in every tenant, and an owner could promote themselves |
| Reuse `AERION_BOOTSTRAP_TOKEN` | It is a one-time claim secret that is meant to be removed once the first owner exists; the operator's credential must outlive it |
| A separate operator process or port | A second listener is a second attack surface and a second thing to deploy; the routes can simply be absent when unconfigured |
| Show the operator the tenant's flights to judge abuse | The operator's question is "is this tenant behaving", which counts and sizes answer; the archive is the traveller's |
| Delete instead of suspend | The common case is reversible and a deletion is not, even with an export |
| Let a suspended workspace stop counting against the caps | Suspension is an operator action; it must not give a tenant room |
| Put the console inside the app shell | The shell is cached, linked and themed for travellers; an operator page a traveller's browser can prefetch is a page that should not exist |
| Keep the token in `sessionStorage` so a reload does not ask again | A token in storage outlives the tab, is readable by any script on the origin and is copied by "export site data" |
| A second factor or per-operator tokens | Nothing is registered and no second factor exists; one static token is the honest version of what is verified today |

## Known limits

- One static token: no rotation, expiry, scope or per-operator identity.
  Compromise means changing the environment and restarting.
- The console shares the node's origin and has no authentication beyond the
  token; it should be reachable only from the operator's network.
- Metadata is not nothing: workspace names, member display names, GitHub logins,
  sizes and timestamps are visible to the operator.
- `AERION_ADMIN_TOKEN` with the identity layer off refuses to start. There is
  no single-user operator mode.
- The audit view is bounded to 500 rows and has no filter beyond one workspace.

## Revisit trigger

- More than one operator, or a requirement to know which operator acted: add
  per-operator credentials and an actor to the operator's audit rows.
- A token is exposed, or a rotation policy is required: accept a second token
  with a not-after time, then expire the first.
- The operator needs to answer an abuse report with evidence from a tenant's
  archive: that is a deliberate, audited, per-incident read, not a console
  feature.
- A tenant needs to be told why it was suspended, or to appeal.
- The node runs more than one process or replica: the limiter is per process.
