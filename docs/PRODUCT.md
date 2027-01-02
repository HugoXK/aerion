# Product position

Status: current for `v1.2.0`. The product described here runs locally
today. The hosted multi-tenant node is merged and is not deployed
([#106](https://github.com/HugoXK/aerion/issues/106)); the social layer is a
local file exchange, not a hosted network. Architecture details live in
[`ARCHITECTURE.md`](ARCHITECTURE.md); identity rules in [`BRAND.md`](BRAND.md).
Precedence: [plan/README.md](plan/README.md#0-precedence).

## 1. The problem

Commercial flying produces a strange asymmetry. The industry records every leg
in enormous detail, while the passenger keeps a handful of boarding passes and a
memory. Existing software addresses the trip, not the traveller:

- **Trackers** (Flighty, Flightradar24, 飞常准, 航旅纵横) answer “where is the
  aircraft now?”. Once the aircraft parks, the value ends.
- **Spreadsheets and notebooks** answer “what did I fly?” but never compare,
  never visualise and never survive a lost file gracefully.
- **Social travel apps** (Polarsteps, Wanderlog) tell the story of a holiday,
  not the structure of an aviation life: airports, variants, carriers, cabins,
  first visits, gaps.
- **Pilot networks** (Hangar, Flyout) are built for people who fly the aircraft,
  not for the much larger group that flies in them.

The result: enthusiasts keep private lists, compare them in group chats, and
lose the record when a device changes. There is no durable, evidence-first,
social place for the passenger's side of aviation.

## 2. The thesis

**A flight is an identity event, not a transaction.**

People who care about aviation remember the aircraft type, the registration, the
first airport, the airline they finally flew. That memory is the raw material
for a collection, a map and a story. Aerion turns it into a record that is:

1. **Durable** — owned by the user, exportable, versioned and restorable.
2. **Honest** — every observed value carries a source and a month; unknown is a
   visible state, never a zero.
3. **Comparable** — airports, variants, carriers and families share one
   denominator, so two logbooks can be compared without inventing a score.
4. **Shareable** — a passport and a trip report that a friend can open without
   installing anything.

The loop is closed: record a real flight → explore the atlas and collection →
research the next airport → fly it → write the review → record the real flight.

## 3. Surfaces

| Surface | Job | State |
| --- | --- | --- |
| Journal | Validated CRUD, status semantics, year-grouped journey, CSV import/export | Shipped |
| Verification workbench | Review persisted verification findings for the archive in a keyboard-first room; accept, edit, reject or bulk-decide each finding, and every action becomes a persisted change set with evidence ids, base revision and audit through the existing proposal path; supplied reports are read locally and evidence is text-only | Shipped (local; no network fetch) |
| Atlas | Great-circle routes, personal layers, observed-network overlay | Shipped |
| Hangar | The entity library, the collection and the picture coverage kept apart; six rooms — aircraft, airlines, airports, families, mark wall, whole-library search — with four states, explicit gaps and a gap strip that hands a goal to the agent | Shipped |
| Conditional agent team | Deterministic L0-L4 routing: complete drafts go direct, images/incomplete drafts use one agent, codeshares/duplicates use parallel sources, years-old fuzzy memory uses the team, and conflicts/gaps stop for human confirmation or unknown; every run records its level and reason, and per-level budgets refuse when unset | Shipped locally (server routing contract; no autonomous action) |
| Research | Aviation goals (a wishlist whose state is derived from confirmed legs), research briefs, phases derived from the validated result, deterministic candidates, observed evidence, review gate | Shipped |
| Experience-goal planner | Search by an experience goal over the pinned BTS T-100 observation pack: hard constraints (dates, budget, connection time) first, segment combination, cost only from re-priced offers, and the Pareto front rather than one "best"; the research page panel is lazily imported and says plainly when no offer provider is configured | Shipped locally (no offer provider; no price invented; see [ADR-0026](adr/0026-aviation-tool-gateway.md)) |
| Coverage | Region × capability matrix derived from source manifests | Shipped |
| Passport | Public profile with a content-consistency hash, signed Ed25519 v4 documents with revocation and aggregates only; the embeddable `passport.html` page verifies signature and revocation client-side, labels unsigned v3 documents honestly, withholds content until an unpinned issuer key is explicitly confirmed, and renders only allow-listed fields | Shipped (local publish; embed page is non-precached) |
| Accounts and sync | Local identity/workspaces with invite and session revocation and ownership transfer; file-based device sync shipped; hosted identity and sharing scopes | Hosted planned |
| Circle | Passport v3, two-sided follows, per-leg shared logbooks, trip reports, flight twins, blocks and moderation queue | Shipped locally (content-consistency-hash JSON files) |
| Offline shell | Installable PWA, cached classic and Atelier interfaces, editable static browser archive, read-only single-user mirror, no workspace mirror, recovery panel with protected original export and previous-copy restore, explicit retry/reconnect | Shipped; background sync and an offline write queue are planned |
| First run | Three doors from an empty archive to the first lit collection — paste, import, add — and a first confirmed leg named from its own data | Shipped ([ADR-0029](adr/0029-first-run-and-settings.md)) |
| Personal memory and temporal facts | Settings holds a traveller-owned personal aviation memory (home airports, preferences, budget, holidays, connection time, trade-offs, past research) where every item records its source and updated time, can be edited, exported locally or deleted, and a one-off trip request never becomes a permanent preference. Entity facts carry valid-from/valid-to windows, so an old flight resolves against its own year rather than today's data. Ten collection dimensions (maker, family, sub-type, individual aircraft, livery, alliance, cabin product, airport experience, special route, milestone) report `not_assessed` when the sample is below the floor and record their sample source | Shipped (local; schema v8) |
| Sentinel watches | Long-lived watches over the pinned BTS T-100 observation pack (observed aircraft type on a route/airport, new carrier on a route/airport) and re-priced real offers via the offer gateway. A deterministic change detector uses stable de-duplication keys, so repeated identical results never re-notify; the notification policy is immediate, opt-in daily digest at a local time, or ignore, with quiet hours (22:00–08:00 local, editable and disableable), 6-hour cooldown (changes during cooldown coalesce into the next notification), 24-hour TTL, 3 notifications per watch per local day, and offer revalidation before delivery (expired, unavailable or un-repriced offers are dropped). The node scheduler runs watches with leases/fences, bounded runs and failure backoff. Self-hosted Web Push only: the node generates its own VAPID key pair and posts encrypted payloads directly to the browser subscription endpoint; the browser selects the push service. No email is sent. Settings has a lazily loaded watch and push subscription panel | Shipped locally for the first three watch types; remaining target types are tracked on #78. Workspace JSON export/import does not carry sentinel tables; use the whole-node backup. A target de-duplicates for the lifetime of its watch |

## 4. Who it is for

| Segment | Size signal | Job to be done | Why Aerion |
| --- | --- | --- | --- |
| **Collectors** | Thousands of logged legs; spreadsheets, Flighty, JetItUp | “Show me what I have and what is missing.” | One denominator, four states, gaps and rarity with a sample floor |
| **Enthusiasts** | 10–100 legs a year; aviation media, registration spotting | “Keep the detail that airlines discard.” | Aircraft, carrier, cabin, registration, notes, first visits |
| **Storytellers** | Write trip reports on blogs, Zhihu, Reddit | “Make the report belong to the flight.” | Review gate tied to a confirmed leg; shareable card |
| **Planners** | Choose the next trip by route or aircraft | “Find a plausible next airport, not a fare.” | Observed evidence, coverage boundaries, explicit unknown |
| **Friends** | Follow one enthusiast | “Show me their map.” | Public passport that needs no account |

The first two segments create content; the last two consume it. The social layer
exists to turn a private utility into a network without turning the archive into
a feed.

## 5. Competitive frame

| Product | Strength | What we do not copy | What we take |
| --- | --- | --- | --- |
| Flighty | Live status, disruption UX, passport | Paid live feed; no collection depth | Clarity about data provenance |
| Flightradar24 | Global aircraft tracking | Hardware/feed economics | Map craft |
| 航旅纵横 / 飞常准 | Itinerary, airport services, Chinese market | Transactional travel utility | Local-market fluency |
| FlightConnections | Route network exploration | Commercial route data | Network thinking |
| Polarsteps | Journey storytelling and sharing | Holiday-first structure | Warmth of a shared map |
| Strava / Letterboxd | Identity through recorded activity/taste | Feed pressure, streaks, public ranking | Profile and comparison |
| Hangar / Flyout | Pilot social network | GA-only audience | Community norms |
| Spreadsheets | Total control | Setup cost, no visualisation | Ownership and export |

Aerion's defensible position is the **combination**: evidence-first personal
archive + aviation-specific collection model + a social layer that is optional.
Any one of those is copyable; the data model and the honesty rules are not
cheap to replicate.

## 6. Business model

Open core, hosted service.

| Layer | Licence | Revenue |
| --- | --- | --- |
| Aerion Local (single-user node) | Apache-2.0 | Free forever |
| Aerion Cloud (hosted, multi-tenant) | Proprietary service | Subscription |
| Data packs | Public domain / ODbL / CC-BY as declared per source | Free |
| Brand | Trademark | Not licensed for forks |

Planned tiers, deliberately simple:

- **Free** — personal logbook, atlas, passport, 10 research runs per month.
- **Pro** — unlimited research, advanced coverage reports, custom passport
  domain, API tokens, longer history exports.
- **Crew** — a shared workspace for a club or a group of friends, with roles and
  a shared map.
- **Supporter** — optional, no extra feature; funds open-data work.

No advertising, no data resale, no paywalled export. The local node remains a
complete product; the cloud sells convenience, sync and social reach.

Cloud billing is tenant-scoped accounting with provider-neutral subscriptions,
not a payment integration. A cloud workspace starts on **Free**, whose natural
month allows 10 new research briefs; the quota is checked before a brief is
inserted and fails with `409 plan_quota_exhausted`. Pro, Crew and Supporter are
listed with their entitlements but cannot be activated while no payment provider
is connected (`409 payment_provider_unavailable`), and no price is invented.
An owner may add a narrower self-cap, which only tightens the plan quota.

`#/billing` shows the subscription period, seats, plan allowance, actual usage
and monthly invoices. An invoice is issued once per month, records the plan
snapshot, usage quantities and a SHA-256 content hash, and carries
`charge: none`, a null amount, `pricing: unpublished` and
`collection: not_collected`. Reconciliation verifies the hash, quantities and
totals, and reports later usage on an open invoice without rewriting it. A
self-hosted node uses the `self_hosted` plan: free, unlimited and not a cloud
tenant. The provider adapter is an interface only; no checkout, webhook, tax,
currency or automatic collection exists yet. An owner may also store a loopback
model key in a `0600` file beside the workspace database; it is never returned by
the API and never enters a backup.

Provider calls on the aviation-tool provider path are metered per call and per
terminal workflow task before egress. The node operator configures a monthly
UTC provider-spend quota, node-wide across all workspaces including deleted
ones, and a price table with one explicit currency; there is no built-in
default quota, so an unset or invalid configuration, a missing price entry or
an exhausted quota blocks provider calls fail-closed while research briefs,
model drafts, Free 10 and the owner self-cap keep working. Unknown provider
cost or an unreadable store is recorded and reported as unknown with a reason,
never as zero. Provider cost is operator-only (`GET /api/admin/provider-cost`
with the operator token, or the node-local `server/provider_spend.py` report);
it never appears in `/api/billing/*` responses or the classic `#/billing`
page, and no subscription price is added.

## 7. Multi-tenant model

The current service is local: by default it is single-user and stores one SQLite
file; with `--tenancy` it stores one workspace file per workspace plus an
identity control database on the same machine. The hosted node adds GitHub
sign-in, an operator console, a launch kit and export-then-delete recovery; it
is merged and not deployed. The cloud changes the deployment, not the domain:

- **Workspace is the tenant.** A personal workspace by default; a crew workspace
  is shared. Every row carries `workspace_id`; Postgres row-level security is the
  second line of defence behind application scoping.
- **Access is reviewable.** An owner can revoke a pending invite, inspect active
  sessions and revoke one without rotating everyone, or transfer ownership
  explicitly; each action is written to the bounded audit trail.
- **The audit trail names who did what.** Every row of the control database and
  of a workspace names an actor, a target, an outcome (`ok`, `denied`, `failed`)
  and the request it belonged to, each from a closed vocabulary; a row written
  before those columns existed reads as unknown, never as `ok`. An attempt that
  did not happen — a role refusal, a refused operator action, a save that lost
  its revision check — is recorded after the transaction it failed in rolled
  back, and a row that cannot be written never replaces the error the caller
  receives. A viewer reads one page at a time (`GET /api/audit`) or exports the
  same rows as one bounded attachment that says when it is not whole
  (`GET /api/audit/export`); the operator reads metadata across tenants. No row
  carries a leg, a note, a seat, a registration, a member address or a token,
  and nothing leaves the node. Retention is a maintainer decision: until it is
  taken the node deletes nothing
  ([#371](https://github.com/HugoXK/aerion/issues/371)).
- **The local node stays.** It is the offline edge, the export path and the
  open-source guarantee. It syncs an append-only operation log to the cloud;
  conflicts resolve per field with an audit trail, never by silently dropping a
  leg.
- **Private by default.** Flights, dates and registrations are private. A
  passport exposes aggregates and a handle; a shared logbook is opt-in per
  flight and allow-listed; a trip report travels only with its own leg.
- **Social is a layer, not the product.** Following someone never grants access
  to their ledger. There are no direct messages in the first release, which
  removes the main harassment surface.
- **Deletion is export-then-delete.** An owner exports the workspace and then
  deletes it: the decision is taken twice, the export is written without
  overwriting anything, every session of the workspace is revoked, its
  identities are unbound, the workspace file and its model key are removed and
  the control database keeps a tombstone with the export path. The export
  written before the deletion carries the attachments the archive still names:
  beside the JSON export the node writes a companion package with a SHA-256
  manifest for every file, and the deletion response states how many
  attachments it carried and how many it left out. Uploads the archive no
  longer names are not exported and are counted in the response. An attachment
  whose bytes on disk no longer match their recorded hash is not exported
  either: the deletion is not refused, the bytes are removed with the
  workspace, and the response counts it in `unexportedIntegrityFailedUploads`.
  Leaving those bytes out and counting them is a proposed default, pending Owner sign-off (issue #336).
  An export is restored with its attachments through the API. The browser
  import does not send the companion package: an export that names
  attachments is refused there with the typed error `artefacts_required` and
  a readable explanation, and nothing is changed. Until the import carries
  the package, such an export can be restored only through the API; that
  message is a proposed default, pending Owner sign-off (issue #336). There is no
  per-workspace encryption in this release, and a backup that already holds the
  workspace keeps it until the operator prunes it. Per-tenant envelope
  encryption is planned; see the target topology in
  [`ARCHITECTURE.md`](ARCHITECTURE.md).

Attachment writes follow the same boundary. The classic page sends the
workspace and session identifiers on hosted upload, content read and delete
requests; the node validates the pair before reading, writing or deleting bytes
and refuses a stale pair with `409 session_binding_changed`, while callers that
send no pair keep working. The shared lazy attachment service
(`src/attachment-save.mjs`) validates that the target leg still exists and the
caller may write, checks the schema bound and the upload bound the node
advertises, hashes the selected bytes, stores hosted content on the node or an
eligible device blob in IndexedDB, and keeps the committed revision and audit
path. A definite refusal never reports success; a possible commit is reconciled
against the archive before cleanup; an unclear outcome retains the object and
asks for a reload instead of deleting a blob that already existed or was
deduplicated.

## 8. Success metrics

| Stage | Metric | Target |
| --- | --- | --- |
| Activation | First 10 flights recorded in the first session | ≥ 40% of sign-ups |
| Habit | A flight recorded within 7 days of a new observed flight | ≥ 30% |
| Depth | Median airports per active workspace after 90 days | ≥ 12 |
| Social | Active workspaces with ≥ 1 follower or followee | ≥ 25% |
| Trust | Public passports revoked after publishing | < 2% |
| Quality | p95 API latency, error rate, restore success | 300 ms, < 1%, 100% |

Vanity metrics (page views, follower counts, time in feed) are not targets.

The three quality targets are measured by the node itself, and none of them has
been measured in production yet. `GET /api/admin/metrics` (operator token)
reports p95 latency — as the upper bound of a latency bucket — and the 5xx rate
since the process started; `GET /api/admin/metrics/history?window=<seconds>`
answers the same two numbers over a window the operator names, from a bounded
history the node keeps beside its database, and says whether that window met
the targets ([SLO.md](SLO.md)). `deploy/hosted/hosted-check.sh` verifies the
newest backup archive on a timer, which is what "restore success" can mean
before a restore is needed; the history does not judge it. No hosted node has
run long enough to report a number, so they are still targets
([ADR-0028](adr/0028-hosted-operations.md)).

The seven acceptance metrics the node can compute are defined in
[METRICS.md](METRICS.md). They are local and aggregate and are reported to the
operator only, which keeps them separate from the hosted operational metrics
that `GET /api/admin/metrics` reports (#112,
[ADR-0028](adr/0028-hosted-operations.md)). They do not cover every row and
criterion above: the coverage map in
[METRICS.md](METRICS.md#2-coverage-map) lists which are measured by one of the
seven, which stay `unmeasured` and which are measured elsewhere. The table and
the targets above are unchanged by it.

## 9. Non-goals

- Live flight status, fares, availability or booking.
- Predicting delays or recommending purchases.
- Selling, ranking or inferring a person's travel from third-party data.
- Replacing airline apps for check-in or disruption handling.
- A public leaderboard of people; comparison is a tool, not a sport.

## 10. Risks

| Risk | Response |
| --- | --- |
| “Another logbook nobody fills in.” | Import from CSV/Flighty exports, a 60-second first-run, and a passport worth sharing |
| Social layer invites abuse. | No DMs, block/report, private by default, moderation queue |
| Data licences block a feature. | Manifests and the coverage matrix make the boundary explicit |
| Cloud cost outruns revenue. | Local node remains free; quotas on research runs; BYO model key |
| Brand looks like an airline. | No livery pastiche, no plane/globe glyph, one signal colour |
| Single-founder bus factor. | Apache-2.0 core, documented contracts, generated artefacts, CI gates |

## 11. Evidence

The current capability matrix, test counts and known limitations are recorded in
[`AUDIT.md`](AUDIT.md) and [`VERIFY.md`](VERIFY.md). Market observations above
are hypotheses to test with real enthusiasts, not proven facts.

### Atelier on a running node

Open `/next.html` on the same origin after signing in. The entry is optional.
It uses the node archive and approval queue. A pasted itinerary produces a
masked draft with inspectable source spans. Approval writes the proposed legs
without certifying boarding. Research plans require separate confirmation.
The timeline reads node events. A changed session or uncertain save calls for
a fresh load. The root application remains the entry for full editing,
publishing and account management.

Atelier and the classic application share one side-effect-free archive
posture resolver and one write boundary around the existing browser and server
stores, so validation, `navigator.locks`, revision checks, the previous-copy
backup, session binding, audit and multi-tab conflicts stay in one place. The
resolved mode exposes independent capabilities for archive edits, research,
attachments and sync. On a static host the browser archive stays editable,
including offline. A single-user node mirrors its archive for read-only
offline reading; the mirror is marked stale and offers no edit controls. A
shared workspace is never mirrored: when its node is unreachable, the shell
shows the node requirement and refuses local edits, and a prior workspace flag
never authorizes the writable browser archive. A failed or malformed health
response, 401/403/5xx, revoked or suspended session, or damaged browser archive
never falls back to blank data; Atelier mounts an archive recovery panel with
a safe retry, protected download of the damaged original and previous-copy
restore with confirmation. The damaged original is preserved in
`aerion.v1.recovery-original` before replacement. The service worker caches
only the interface and public shell assets: no API response, private upload,
published profile/passport, operator console, workspace archive or token enters
the cache, and reconnecting never replays an offline change. Background sync
and queued offline writes remain out of scope.

The built root `/` opens Atelier for every route and classic-world alias it
already serves (`#/today` through `#/settings`, including `#/ledger`, `#/add`
and `#/profile`), keeping the shared alias in the fragment; the two home
aliases and the bare root keep their existing strip-to-home behaviour.
Classic-only pages, account and invitation returns, and unknown or malformed
root fragments keep the classic fallback. Atelier Settings keeps a visible
**Account and sync** link through the registered `settings.account` classic
exit, and Atelier Sync keeps **Manage bundles, conflicts and device tokens**
through `settings.device-tokens`, so the classic sync panel stays reachable
from the new frontend. A direct or shared `/next.html`
fragment opens its Atelier route, reload and history restore it, and an
unknown Atelier fragment shows a not-found panel with a link back to the
overview. Fragments are decoded once; malformed percent escapes, encoded path
separators and unknown detail kinds are rejected without redirecting
off-origin, and no personal payload is placed in a URL. Route ownership and
every remaining classic exit are recorded in the action ledger
(`schema/action-ledger.json`); an unregistered new classic reference fails the
test suite. Atelier has one visible h1 for the current route, a skip link to
its main content, and keyboard focus rings of at least 2 px; its accessibility
and visual baselines run against an isolated local node in CI.

Atelier centres its globe on the next scheduled departure or most recent
confirmed arrival with coordinates. Home resets the camera. The land layer
uses the shipped world polygons and illustrative lighting from the device
clock or the selected scene. Only confirmed routes appear on the globe.

The next flight is selected by one rule for the boarding card, the apron and
the camera. Cancelled legs and confirmed passenger experiences are excluded.
A scheduled leg with a stated date, departure time and valid IANA departure
zone is compared by its resolved local departure instant; a date without a
time, a time without a zone, or a local time that does not exist in that zone
keeps the earlier day-only rule (today or later on the device's local day).
A repeated local time in a DST fall-back uses the earlier occurrence. Missing
times stay unknown and are never inferred from arrival times. When the
selected leg has no airport coordinates, the camera does not substitute
another upcoming leg; the most recent confirmed arrival remains a separate
fallback labelled by its source. Date-only selection is shown as date-only on
the card, not as a precise departure.

The selection is reevaluated on its next departure boundary, at local date
rollover, on returning to a visible tab and when the archive refreshes. Only a
changed selection or changed rendered facts updates the card, apron and
camera; unchanged reevaluations perform no DOM write and no paint fetch. The
update cancels a stale apron request, keeps the research question, input
focus and globe interaction, and writes no archive state. With no next flight
the apron is empty and no aircraft is shown.

The home boarding card has separate empty and scheduled layouts. With no
selected leg it shows **Where to next?** with only **Record or import**
(`#/capture`) and **Explore** (`#/explore`) actions and an empty apron. A
scheduled leg shows the saved route, flight label or pending flight number,
departure date, available local departure and arrival clocks with their stated
dates, zones and a day gap printed as `(+N)` only when two dates were stated,
the booked cabin and the planned type. The operating carrier is shown only
when it differs from the marketing carrier. Missing fields stay unknown or
omitted: an arrival date is never inferred from an arrival clock that reads
earlier than departure, and a missing arrival date leaves its date and
rollover unknown. Its actions are **View details**, **Add trip** and
**Explore**. The details control re-resolves the saved leg by stable id
before opening a native modal dialog; the flight id is never placed in the
URL. The dialog shows status, route, date, available clocks, cabin, planned
type, operating carrier when different, the side-view provenance (factory
profile, operator colour study with the fleet/paint notice, or missing art),
the recorded source and a link to the existing full ledger editor. Evidence
URLs are rendered as external links only for `http(s)` references; other
references stay text. If an archive refresh removes or changes the featured
leg while the dialog is open, the dialog closes safely and the status area
says so; otherwise the dialog re-renders with the latest record. Closing
restores focus to the details control. No check-in or seat action is shown
because no trusted capability exists. The card never introduces a private
flight id in the URL, writes archive state, adds a vendor integration,
purchase, itinerary mutation, guessed livery or automatic dispatch, and its
content remains unclipped at supported widths and low heights.

In Hangar, entity detail opens at `#/detail/{aircraft|airline|airport}/{code}`
as a native modal sheet in the same Atelier document; no iframe, classic
document or hidden classic boot is used. The sheet resolves library-backed
aircraft and airlines by Wikidata Q id or catalogue code and airports by
OurAirports code, keeping shared codes unresolvable instead of guessing.
Airports carry no Q-id index in the shipped data, so an airport Q-id route
shows the requested id with "name unavailable" instead of inventing a match.
The sheet lists identifiers (Q id, designator or candidate designators and
reason, IATA/ICAO, makers, aliases, catalogue/reporting codes, country,
coordinates), the asset figure, and references: library source link, licence,
retrieval date and rule, Wikidata link, registry cutoff and sources,
observation evidence, OurAirports/BTS source notes and artwork credit. Missing
artwork removes only the figure and never hides the entity or changes
collections; unavailable intelligence shows its own fallback message while
identifiers, references and reports remain. Reports are native: problem type,
note, live preview, copy, GitHub prefill link and an operator submit button
only on a workspace node whose session reports an operator, with the same
no-flight-record boundary as classic and a clearly labelled "Advanced report
(Classic)" bridge for the classic advanced report; nothing is uploaded
automatically. The sheet is right-aligned at `min(100%, 540px)` (full width on
phones), keeps the Hangar query, page, focus and Back/Forward history, and
closing restores Hangar. Opening the detail sheet or the colour study writes
no archive state and leaves collection counts unchanged; the colour study
stays a separate Hangar dialog from the detail sheet.

The date-only clock resolution is deterministic but not a policy decision
about DST overlaps: the earlier occurrence is used so a leg stops being
upcoming after the first stated minute.

**Import CSV** opens a local file review in Flights, Capture and Settings.
Map date, origin and destination, then inspect duplicates and excluded rows.
Dated Flighty CSV exports require Date, From and To. Aerion recognizes gate
timestamps with cabin, tail, aircraft name or reason headers. It prefers
scheduled local gate columns, using actual columns only if scheduled headers
are absent. Check the selected columns and overnight arrival dates in the
preview. PNR, aircraft names and flight reasons are excluded by default.
Cancellation is preserved. Other rows remain unconfirmed by default.
Only proposing changes writes a pending set. Review the items in Capture
before approval. The browser archive also accepts a private JSON backup
with a replacement summary and separate confirmation. The limit is 5 MiB.
In a browser archive, **Files** on a flight accepts images and PDFs up to
25 MB each. Use **Export private ZIP with files** to include their bytes.
The ZIP contains private history and settings. Store it privately. Both
the input and expanded contents are limited to 128 MiB in this dialog.
Missing or unverifiable files are listed before export. Their metadata
survives the round trip. Restore verifies checksums, assigns fresh device
IDs and stages files before replacing the archive. An interrupted restore
can leave unreferenced bytes. Older files are retained across replacement.
Workspace replacement remains outside this dialog.

In Atelier Flights, **Add flight** and **Edit** open the native flight editor.
Capture also offers manual entry when there is no review in progress.
The editor uses the archive schema, revision checks and the same write
boundary as approvals. It keeps the scheduled aircraft separate from the
actual aircraft. Confirming travel is explicit. Read-only archives allow
inspection. A flight with linked files must still be deleted through the
full editor so its files are handled together with the record.

Each flight also has a read-only detail page at `#/flights/<leg id>`. In a
read-only session **Details** on a Flights row opens it; in any session a
shared link does, and it survives a reload. The page says that it is
read-only. It shows the editor's fields, the confirmation state, any recorded
aircraft change and the number of linked files, and it offers no edit or
delete control in any session. A link whose flight no longer exists shows a
not-found page with a link back to Flights. The Flights search and page are
kept when the traveller returns from the detail.

In Atelier Capture, choose one boarding-pass image on a device that supports
native barcode detection. Supply each departure year from the ticket. The
review shows the operating designator, flight, airports, seat and coded
compartment and sequence where present. The compartment is not converted
to a flown cabin. Only the selected fields and supplied years enter the
proposal. No photo, raw barcode, name or record locator is uploaded.
Use pasted text or the ledger form when detection is unavailable.

The same scan surface runs from home: choosing a boarding-pass image in
the composer opens the itinerary disclosure on the scan, keeps the image
chip visible while the detection runs, and holds the year confirmation,
review, proposal and approval in that disclosure. Removing the image from
the surface clears the chip. The Capture file input is the single picker
on that page and hands a boarding-pass image to the same surface next to
the calendar and pass files, with the image size and media rule of the
scanner (8 MB, PNG/JPEG/WebP) in place of the 5 MB file rule. A device
without the detector keeps the image useful on both surfaces: a local
preview with retry, removal and manual entry, and nothing is sent.

### Flight Lounge

Atelier's overview combines the device clock, upcoming flight, globe,
collection rooms and one research composer beneath the collections. The
displayed time zone is the device setting. Gold points mark catalogue
airports. Toggle the layer to isolate personal routes. A scheduled flight can
position the camera but cannot unlock an exhibit. The aircraft and airline
cover images are illustrative examples. Only confirmed legs populate the
airport and cabin rooms. The composer is a single labelled form with one
research input (160-character limit) and one submit control. Two
non-submitting buttons open native single-file pickers for PNG/JPEG/WebP
images (8 MiB scan limit) and UTF-8 `.txt` (20,000 characters, excess
truncated) or PDF documents (the existing attachment schema byte bound,
never parsed); each picker calls `input.click()` synchronously and `accept`
is only a hint. A separate Paste or load itinerary text control opens the inline itinerary disclosure below the composer (Home itinerary review, #187). A picked
file stays private in memory: validation rejects empty, oversized, unsupported,
mismatched MIME/extension/signature, binary or non-UTF-8 input before replacing
the prior selection; cancel preserves the selection, focus and question; the
same file can be picked twice; escaped, truncated filenames and a local preview
are the only display; image blob URLs are revoked on replace/remove/leaving
home/pagehide/logout/workspace change; sending is disabled while unconsumed
evidence is selected; and a locale rerender keeps the selection and preview. Cmd/Ctrl+K focuses and
scrolls to the field once per home view, ignoring composition, key repeat,
conflicting modifiers, open dialogs/popovers and unrelated editable elements.
Enter and the send control use the same submit handler; whitespace keeps
focus and IME composition never submits. The question state survives language
and route rerenders; submitting opens the inline research plan editor on home
with the text intact and without a hash change. Opening or cancelling that
editor creates no job, and cancelling returns focus to the composer input.
Read-only
members see why submission is unavailable and cannot submit; the static
browser archive keeps its working local-workspace link in the local tools
section. Favorites reads the archive wishes and Sync reads node status.

On compact home widths (up to 940 CSS px) the single composer dock stays
reachable at the bottom of the viewport without duplicating the form. The
mounted `form.composer` stays in its original DOM position and in the flow of
the dock; at compact widths the enclosing copilot becomes the fixed bottom
dock. Collapsed, it is one row with the two attachment buttons, the research
input and Send. Focusing the research input expands it without reparenting or
rebuilding the input, its buttons or the form, keeping focus, text and caret;
attachment buttons do not shift under a tap. The selected-evidence chip,
validation feedback and Paste itinerary link remain part of the dock; Paste
appears when the dock is expanded or a selection is present. The dock stays
expanded while focus or pointer interaction remains within the dock, so Paste
and the chip remove control stay visible through mouse, touch and keyboard
activation instead of collapsing before the click or tap completes. The dock reserves
its measured height plus `env(safe-area-inset-bottom)` once in the scrolling
content and scroll padding, so the last collection card and last flight action
can scroll above it. Layout viewport height (`dvh`) comes first; a scoped
`visualViewport` resize/scroll adjustment supplies only the unpinched keyboard
gap without global viewport changes. A ResizeObserver tracks the dock only
while the home view is mounted and disconnects on leaving home; the measured
CSS custom properties are cleared on exit. Rotate, resize, keyboard shrink and
restore, blur and reopen keep the input, Send, text, focus and caret usable;
launch and route return do not auto-focus the input, and Cmd/Ctrl+K still
focuses it on tablet widths. Action targets are at least 44 CSS px, 320 px
layouts do not overflow horizontally, and the globe keeps its touch area and
scrollable gutters. Open modal dialogs hide and suspend the dock. At desktop
widths the composer remains in normal flow. Local-workspace and read-only
semantics are unchanged: read-only members still see why submission is
unavailable, and the static browser archive keeps the local tools link.

The home globe keeps one Atlas link in its camera controls; the floating
hint is non-interactive guidance and is hidden at rest. A fine pointer reveals
it over the globe canvas on hover, explaining that a click enables wheel zoom.
After pointer focus it explains drag and wheel; keyboard focus explains the
arrow keys, plus and minus, and Home. Escape dismisses the hint until the next
pointer entry or focus. Touch shows a one-time brief tip with horizontal drag
and the zoom buttons, never wheel instructions. The canvas refers to the hint
through aria-describedby. The full Atlas page keeps its own separate help and
no persistent onboarding preference is stored.

The globe owns at most one pointer at a time. Mouse and pen drag rotate
immediately; touch waits for a 10 px horizontal threshold and then rotates
longitude only. A tap or a vertical touch swipe never moves the camera, and a
vertical swipe that starts on the globe scrolls the page to the collections.
Touch keeps `pan-y pinch-zoom`, so browser pinch zoom and the zoom controls
remain available and no gesture locks page scrolling globally. Wheel zoom
applies only while the canvas is focused and Ctrl/Meta is not held; unfocused
wheel events and Ctrl/Meta+wheel stay with the browser. Keyboard focus supports
arrows, plus/minus, Home reset and Tab exit. Zoom clamps to 0.7–1.6 and Home
restores the initial camera. Pointer cancel, lost capture, canvas or window
blur, a hidden tab and route change cancel an active drag; at most one
animation frame is pending and navigation disposes it. The home and Atlas
pages use the same scroll-safe globe and preserve the selected camera focus
across remounts.

The background is decorative, generated for this interface. It depicts no
specific airport, carrier or aircraft. The globe uses the supplied Flight
Studio conversion of NASA Blue Marble via basemap_data. Imagery credit
[NASA Earth Observatory, Reto Stöckli](https://science.nasa.gov/earth/earth-observatory/blue-marble-next-generation/).
Lighting and airport overlay are local visual treatments. No endorsement
or current weather is implied.

Room covers are decorative AI illustrations. Aircraft exhibits show
manufacturer profiles from the source manifest with mild edge enhancement.
The original image, dimensions and markings are retained. Paint studies use
the same silhouette and independent operator marks and colours. These
previews say nothing about fleet membership or the actual paint on a leg.

Atelier uses the browser language by default (Chinese for zh locales,
English otherwise). The language control changes the interface in place.
An explicit language is stored on this device under aerion.language;
returning to the browser setting clears it. If storage is unavailable the
selection lasts for the page. The setting is independent of archive data.
Source quotations, registry names and user input retain their own language.

The factory profile filter narrows the catalogue without changing its
denominator. The apron uses only the scheduled type and stated operating
carrier. Missing paint or carrier falls back to the factory profile.
Missing geometry leaves the flight visible with no substitute aircraft.
The apron records whether it shows a factory profile, an operator colour
study or missing art, and labels the factory profile and colour study
distinctly. The card does not repeat the terminal photograph inside its own
panel.

The clock chooses day, dusk or night in device time. The scene button
stores an override in aerion.scene until Auto is selected. Three decorative
AI lounge backgrounds share the same viewpoint. These are independent of
airport identity, current weather and scheduled aircraft.

### Reviewing research plans in Atelier

Home and Explore share one inline plan editor backed by the single
`ResearchController`. The editor owns the title (160-character limit), up to
five known origin airports and a 100–20000 km range. A missing or unknown
origin prompts for input at the field instead of choosing an airport; no file is
reinterpreted as a research question. Preview alone calls `research.preview`,
and every edit clears the reviewed draft and disables confirmation. Unresolved
entities are listed explicitly and block confirmation; unknowns and source
metadata are shown without inventing values. Fields, constraints, source and
unresolved items are human-readable, while the escaped structured payload stays
behind a closed disclosure rather than being the primary UI.

Confirmation is an explicit accessible button, not a browser confirm dialog.
Confirm alone calls `submit()`, consumes the draft before the request leaves the
client, and disables while busy, read-only or unresolved. Repeated Enter or
clicks and refreshes cannot replay the POST; session and operation epochs drop
late responses. A created job shows its real id and status plus an optional link
to the existing Explore timeline. When the submission outcome is uncertain the
editable brief is preserved and the user is directed to the real job list
before any retry; only cancel and retry actions exist. A language change keeps
the brief and a revoked session or sign-out clears it. Explore deep links and
its job, timeline, evidence and comparison coverage remain intact.

### The agent's model boundary

The research worker is deterministic: it produces its report from stored rows
and calls no model unless the user sets one up. A user who runs an
OpenAI-compatible model on their own machine may let the agent use it by
setting the model's loopback address for the node and setting
`AERION_AGENT_ADAPTER` to `1` (default signed off by Chief acting for Owner,
2026-12-30: [record](https://github.com/HugoXK/aerion/issues/165#issuecomment-8205084138),
[appendix](https://github.com/HugoXK/aerion/issues/165#issuecomment-8205260180),
[decision](https://github.com/HugoXK/aerion/pull/318#issuecomment-8194424781)). The
model then receives only the text of the research request and the names and
descriptions of the read-only tools it may choose from. It never receives the
flight ledger, and nothing is sent to another machine. The model can only
propose read-only steps, each tool at most once; an unknown tool, a write tool
or a malformed answer is refused and recorded, and the worker stays
deterministic. The proposal is kept in the history and is not carried out: the
agent runs the same tools in the same order as without a model (default
signed off by Chief acting for Owner, 2026-12-30:
[record](https://github.com/HugoXK/aerion/issues/165#issuecomment-8205084138),
[appendix](https://github.com/HugoXK/aerion/issues/165#issuecomment-8205260180),
[decision](https://github.com/HugoXK/aerion/pull/318#issuecomment-8194424781)). To turn the model off for the agent, unset
`AERION_AGENT_ADAPTER` or set it to any other value; drafting and flight
recognition keep using the same local model.

An action that writes, reaches another system, or changes scope, spend or
publication needs an explicit approval each time. An approval covers exactly
the content that was approved: once it is used, or once the proposal or its
inputs change, it no longer applies and the action is refused until it is
approved again. A missing or refused approval never runs the action. This
release gives the agent only read-only tools, so it asks for no approval yet.

The node keeps a history of the agent's allow-list decisions, tool calls,
approvals, failure reasons and the model's answers. The history belongs to the
workspace, holds no flight ledger rows, stays on the node where it was
recorded, and is kept until the owner deletes it. The owner can delete it
through the node's API (`POST /api/agent/history/delete`, all of it or one run
at a time); on a hosted workspace only the owner may. A deletion and its audit
record are written together, so the history is never removed without one. The
workspace's own record does not name who asked; on a hosted workspace the
hosted node's registry audit log also records the deletion against the owner
who asked. This release has no screen for the history and no way to read it
back.

### Comparing research candidates in Atelier

Explore compares two candidate airports against the same research brief.
The comparison is local to the report. Switching either column or showing
only differences does not select a candidate or send another research job.
A criteria match can be based on geography alone. Current service requires
separate evidence. Expand an airport pair to inspect its constraints,
historical observations, source identifiers, time bounds and missing facts.
Unchanged polls preserve the open evidence and comparison. Older or
invalid reports without a usable AgentResult cannot support comparison.

#### Re-plan after consent (#230)

A traveller who faces a distance blocker can raise their own distance limit.
The control shows the single change and the exact next brief. The planner
runs only after a confirmation that carries that exact brief. The report
the traveller was reading is never rewritten.

- The `replan` action on a report records one `replan.consent` event and
  starts a preview job, both in one database transaction. The event holds the
  canonical JSON text of the brief, its SHA-256, the run it belongs to
  (`runId`) and the preview job's id (`previewId`). The canonical text sorts
  keys, uses compact separators and leaves non-ASCII characters unescaped;
  the field values are kept as sent, without trimming or defaults. The
  server and the browser write it the same way, and the consent is bound to
  that text: another text needs another consent.
- The brief of a re-plan has seven fields: `title`, `origins`, `maxKm`,
  `notes`, `targetVariant`, `targetAirline` and `cabin`. Any other key, or a
  missing one, is refused (422). A research brief has no budget. The brief
  does not carry a destination, a category, free text or a research policy:
  the preview runs with the default policy. A report whose distance change
  would alter more than that one limit, for example one created with a
  destination, shows no next brief, so no suggestion and no re-plan.
- A preview job is not a research job. The research list leaves it out, and
  `select`, `review`, `evidence` and `schedule` answer 409 until the traveller
  submits it with the `submit` action, a decision of its own. `cancel` and
  `retry` work on it. It inherits no schedule, no approval and no tool
  consent from the report it came from; it takes the report's attempt limit.
- A report has at most one unfinished preview (`queued`, `running` or
  `ready`). A repeated confirmation with the same text returns that preview.
  Other text answers 409 with that preview's id in `previewId`; it must be
  submitted or cancelled first. A stopped preview (`failed`, `cancelled`,
  `budget_exhausted` or `no_covered_path`) is not started again for the same
  text: the traveller retries it. Other text starts a new preview.
- Each run of a preview has exactly one consent event on the report it came
  from. A retry writes its event when the new run starts. An automatic retry
  and a scheduled run after `submit` write none.
- The report keeps its newest 200 events. Once the consent event is trimmed,
  the re-plan counts as not consented. The preview still carries the blocked
  check and the brief text it was created from, so the comparison and the
  repeated confirmation keep working.
- When the preview is ready, its result carries `replanComparison`: the
  blocked check before and after, one of four outcomes (`qualifies`,
  `still_blocked`, `needs_verification`, `not_in_new_plan`), and two counts:
  `total` is the number of candidates stored with the preview, `eligible`
  the number of them whose verdict is `eligible`. `after` is null exactly
  when the outcome is `not_in_new_plan`. The report of a re-plan carries no
  further suggestion.
- A request that creates research cannot set `preview`, `derivedFrom`,
  `blocked` or `briefSha256`. The server writes them.

#### Route evidence level (#229)

A criteria match can rest on geography alone, so the research report
grades what is actually known about each airport pair separately from
whether the airport satisfies the constraints. Every candidate carries a
versioned `availability` assessment beside its eligibility. Its level is
one of, strongest first:

| Level | Meaning |
|---|---|
| `published_schedule` | A valid schedule for the requested date names a carrier for the pair. |
| `historical_observation` | A passenger segment for the pair was observed in the covered window. |
| `unknown_or_conflicting` | Evidence exists but cannot be read as a route: valid schedules disagree on whether the pair is operated. |
| `geographic_candidate` | Only geography is known: no evidence, evidence outside the requested date or carrier, a window that does not cover the pair, or a valid schedule that says the pair is not operated. |

An absent observation is read as evidence of no operation (`no_operation_observed`)
only when the origin is covered by the loaded window and the pair is one the
stored observation pack could hold: both airports appear in the pack and exactly
one of them is in the United States by the pack's own country columns. Any other
pair is `not_covered` and stays unknown: a domestic U.S. pair, a pair between the
mainland and a territory the pack counts as the United States, or an airport the
pack has never listed. A research that states neither a variant nor an airline
reads no candidate from the pack, so every pair of it is `not_covered`.
The judgment depends on the pack loaded on the node.

Only the first two levels say anything about current service, and then
only `service: "scheduled"`. `seat`, `fare` and `assignedAircraft` stay
`unknown`; whether the candidate shares a city with the origin is
`unknown`, because the airport registry holds no city or metro relation.
The Explore decision view groups candidates by this level, strongest
first, names the level on each card and states the reason when the level
is weaker than the evidence suggests. A `geographic_candidate` is marked
as exploration only and can be hidden by a switch in the filter row; the
switch changes the view, never the report, and it is reversed by
switching it back. Ranking never excludes a candidate for its geography:
a pair may be ruled out by a hard constraint or by evidence that it is
not operated, not by distance. An `availability` object whose version
this build does not understand is skipped rather than rejecting the
report. The ranking rule and the level order are proposed defaults,
pending Owner sign-off.

### Keyboard-only release journey and accessibility gate (#161)

A traveller who never touches a pointer can complete the whole research
flow: the home composer question (flight), the plan review sheet (brief),
the decision option cards (select) and the comparison table with its
review gate (review). Confirming the plan closes the sheet and shows the
job card; the card's timeline link is the keyboard path to the Explore
timeline where the decision renders. The comparison section sits earlier
in the tab order than the candidate cards, so from an open candidate the
keyboard path to it runs backwards with Shift+Tab; both directions keep
the visible focus ring asserted at every stop. This mapping of the
release journey onto the Atelier surfaces is signed off by Chief acting
for Owner, 2026-12-30
(https://github.com/HugoXK/aerion/pull/355#issuecomment-8205258218). The
gate runs as `node scripts/keyboard-journey.mjs`
with `AERION_ENGINE` selecting the browser engine, alongside the
parameterized route audit `node scripts/a11y.mjs --routes …` and the
Atelier smoke gates, on every engine of the browser CI matrix
(chromium, firefox, webkit); engines not installed on a host are
reported as skips, never as passes.

### Explore claim inspector and fact-state views (#209)

Each fact in an Explore report opens a local inspector without a page reload.
It shows the supporting span with its quoted source text, source identity and
dataset version, observation time, valid period, confidence, conflict group,
and the claim semantics when present; `announced`, `inferred`, `scheduled`,
`historical` and `observed` stay distinct. "Source verified" wording appears
only when the verification verdict is `source_verified`, verification status
is `verified`, and the required evidence is present (dataset id, version and
content hash for an open dataset; source URL and retrieval time for user
supplied data). An empty report, a stale job and conflicting claims each have
their own view instead of falling back to the last good content. Optional
diagnostics stay behind a closed disclosure, list whitelisted fields only and
never render private payloads. Opening an inspector writes candidate, fact and
brief state to history; Back closes the inspector, restores the candidate and
query, and returns focus to the same fact control. Reload keeps that state.
Research-plan structured JSON remains inside a closed disclosure, as introduced
for home and Explore by #191; #209 does not re-open it as the primary view.

### Atelier passport preview (#216)

The private passport reports confirmed journeys, pending records and missing
distance or equipment data. The collapsed public preview and local JSON download
use one validated v3 aggregate snapshot. Its hash checks content consistency.
Opening or downloading this preview publishes nothing.

The signed public passport panel manages the Circle signed-v4 passport
(`/api/circle/passport/*`) natively: publish, download, read-only local
verification and revoke, with status derived from the node's GET responses
after reload. Publishing requires an explicit inline confirmation that lists
the real public allow-list fields (handle, display name, avatar tone, monthly
flight counts and estimated km, totals, coverage and aircraft/operator code
lists), states that individual dates, seats, registrations and notes are not
included, and states that the document is signed by a device-local Ed25519 key
whose loss cannot be recovered (ADR-0032 §3 lines 51–58, §5 lines 77–83).
Revocation requires an explicit inline confirmation that keeps the classic
meaning plus the accurate qualification that previously shared files are only
rejected after the other party has seen the revocation, that follow
relationships stop working, and that this node's `/passport.json` and embed
page show the revocation immediately (ADR-0032 §6 lines 84–99). Verification is
local and read-only: it never auto-pins and maps documents to the typed
`passport-view.mjs` states (`valid`, `unsigned`, `tampered_content`,
`revoked_passport`, `unknown_issuer`, `invalid_passport`); without WebCrypto
Ed25519, server-signed publish and revoke remain available while verification
is shown as unavailable and never as a verified badge. Failed or cancelled
publish/revoke keeps the prior node state, announces the error in a live region
and offers Retry; viewers (read-only members) can preview, download and verify
but cannot publish or revoke.

Identity and handle setup stays in classic Circle: the panel shows a read-only
notice with a clearly labelled "(Classic)" link and disables signed publishing
until a handle exists (the server remains authoritative). Legacy v3 public
profile management (`/api/profile/*`) stays classic-only and is recorded as
retained gaps `profile.publication` and `profile.revocation` (owner #136),
reachable through a clearly labelled "(Classic)" legacy v3 bridge; re-publishing
upgrades an own v3 passport to signed v4. Native key rotation and peer
pin-import UI are out of scope for this slice (import/embed and widget paths
keep pinning, rotation and revocation checks), and no server contract,
dependency, telemetry or egress is added. Unsupported nodes (404/405/501 on the
status probe) show an honest unavailable state with no fabricated signature and
no fallback to unsigned publishing; offline, static and mirror states keep
local preview and download.

### Atelier annual review (#216 Scope 3)

Atelier serves `#/annual` natively with no classic document request and retires
the `page.annual` classic exit. The route imports `src/next/annual.mjs` on
demand; that module statically imports `src/annual.mjs` and
`src/share-card.mjs`, so a cold unrelated visit fetches none of them and the
first-visit bundle is unchanged. The page preserves the classic annual review:
year selection, confirmed-only metrics, firsts (new airports, aircraft types and
airlines; diverted, pending and missing-aircraft counts), the 12-month
distribution, top airports/operators/aircraft, notes, a 1200 × 630 sharing
preview and SVG/PNG downloads. Empty years (for example, a year with only
scheduled or unconfirmed legs) disable both exports and never fill the card with
planned, cancelled or unconfirmed records; all totals come from
`src/annual.mjs` only. Airport codes stay hidden by default: the "Include
airport codes" control starts off on every load, and the preview and both
downloads omit airport codes (and never include per-leg dates, flight numbers,
seats, registrations or private notes) unless the visitor explicitly opts in.
The preview and downloads write no archive or cloud state, and the page is
bilingual zh/en at 390, 768, 1024 and 1440 widths.

For #135 the route keeps supported extension seams rather than a film surface:
`src/next/annual.mjs` exports the pure `annualYears`, `annualStory` and
`annualCardSvg` functions and the `mountAnnual` renderer mount separately, so a
future story surface can reuse the same year list, review model and card SVG
without changing the route or storage contract. No film UI, placeholder,
promised feature or new runtime dependency ships in this scope. `annual.story`
and `annual.exports` now map to `atelier: ["annual"]` with no retained gap, and
`page.annual` moves to the shipped action-ledger entry as the classic exit
registry drops the annual page.

### Home itinerary review (#187)

Below the home composer, Paste or load itinerary text opens an inline
disclosure. It takes text pasted into it or a complete UTF-8 TXT selection
from the composer; the original file stays on the device. A selection the
owner had to cut short at 20,000 characters is refused as a whole and never
parsed in part, and a paste over the limit is refused without replacing the
text. Preview and save apply to the itinerary text only; they never start
research.

Preview shares the Capture parser, redaction, source excerpts, candidate
resolution and change planner through one review panel and one archive
controller per session. Editing the text invalidates the previous preview
and its Save. A preview result is applied only when the selection
generation and the archive revision are both the ones it started with.

An existing Capture draft takes precedence over a new import, as in the
earlier review window. The home disclosure is blocked while Capture holds
unsaved text, or while the archive controller holds a preview the home draft
did not produce itself, such as a file or barcode preview of Capture's. It
then says so, previews and saves nothing, accepts no document and hands
nothing over to Capture. The rule is read each time the disclosure is drawn,
again as each action runs and again when the controller changes, so it holds
even when a preview of Capture's lands after home was drawn. A preview the
home draft produced itself does not block it.

Only an explicit save files drafts and proposes changes, once per reviewed
preview. A failed validation, a revision conflict or a repeated click
creates no duplicate and loses no text: the text stays, the stale preview
is withdrawn and the traveller previews again; nothing is retried on its
own. After a save the review shows the returned proposal status and an
Open approvals link that the traveller follows. Nothing is approved or
navigated automatically, and a saved proposal is not a flown leg.

The disclosure stays open, with its text, through a re-render or an
interface-language change, and focus returns to the control last used.
Cancel discards the text and returns focus. Leaving home discards the draft,
as it did before: its raw text goes and its own preview is withdrawn from the
controller, while a preview Capture produced itself stays. Signing out or
changing the workspace purges the raw text the same way; it never enters
storage, history or the archive. Static and viewer sessions never show the
form. PDFs and pictures retain their existing paths.

The home disclosure keeps the link to Capture that the earlier review
window had. A plain click hands the draft over in memory and opens Capture
with the same text and preview. Nothing is written to storage or history,
and nothing is handed over by a click with a modifier key, by a draft that
is saved or being saved, by a blocked disclosure, or by an automatic
navigation. The Capture panel itself offers only the Open approvals link.

### Review several recognized flights

When recognition returns multiple flights on Today or Capture, choose
**Review flights together**. The batch opens with those suggestions and
their missing-field notices. No second upload or model request is needed.
Nothing is selected by default. Review conflicts and select the flights
to save in one write. Unselected suggestions keep their original values
for this visit. Closing the batch discards edits made inside it.

### Review cabin suggestions

When two tickets have the same dated flight number and airport pair,
**Fill from matching tickets** previews missing fields on the selected
copy or the first copy. Check the combined details and select the row
again before saving. Different seat, cabin or schedule values block this
shortcut. Original ticket rows remain available until closing the batch.

In batch import the cabin is editable for each leg. Clear the suggestion
to leave it unknown. A different cabin on an existing record requires an
explicit choice. Comparison ignores flight number padding and understands
full-width digits and a separator after the airline code. The stored number
keeps its original padding when adding details to an existing flight.

With model recognition enabled, Capture shows a proposed cabin before
opening the editor. For pasted text the cabin must match an explicit name
on the same flight. Booking letters alone do not qualify. Ambiguous or
unsupported suggestions stay blank. For images and PDFs only the returned
code is validated. Check it against the document before saving. A cabin
suggestion never confirms passenger travel.

### Checking a boarding pass

Capture reads PNG, JPEG and WebP boarding pass barcodes on device, up to
8 MiB. The browser must support the barcode format. When recognition is
unavailable, enter the itinerary manually. Each leg shows its route and
flight number. Enter the departure year printed on the ticket and check
the resulting date, especially for December connections and leap years.
Two different passes require cropping. A scan never proves travel.

## Attach a document from Today

Choose an image or PDF and use **Attach to flight**. Search by date, flight
number or airport code, select a record and check the destination before
saving. Search results include the archive row number to distinguish similar
flights. PDFs are stored without parsing. Attaching an image retains the
original, including any personal data. The local barcode reader is separate.

Workspace saves upload the file to the current workspace. In static and
single-user mode the file stays in this browser, even when metadata lives
on a local node. Open **Flights → Files** to download a verified copy.
Cancelling keeps the selection on Today. Leaving Today clears it. If a save
cannot be confirmed, reload and check the selected flight before retrying.

## Flight drafts

Open **Frequent routes and returns** in a new entry before filling the
flight number or airports. Choose a direction or continue from the last
arrival airport. Only airport codes are filled. The picker shows up to
five airport pairs from this archive, with the latest first, excluding
future dates, cancelled flights and disputed entries. Offline drafts can
use the same shortcuts.

A blank flight starts on the device’s local date. Pick Yesterday, Today or
Tomorrow, or enter the departure date directly. Future dates default to
Scheduled until you choose a status. Open **More details** to review or
change airlines, times, aircraft, seat and notes. Resumed drafts, edits
and capture results open with those fields visible.

In Flights, open Add flight and save a partial entry with **Save device
draft**. A single-user offline mirror offers **New offline draft** while
its archive stays read-only. These drafts include private details in this
browser. Browser-only and single-user archives have separate inboxes.
Delete unwanted drafts in Flights. Clearing site data also removes them.

In a shared workspace, **Keep in tab** keeps a draft only in the current
session's memory. Reloading or closing the tab loses it. No shared draft
goes to browser storage.

When adding an existing flight, review each proposed change and select only
the details to update. Flight identity and status stay intact. If multiple
records match, check the list before editing. A successful update removes
the resumed draft, including changes left unchecked.

Resume a draft in Flights. Check the fields and save explicitly. The app
checks for an existing leg and removes the reviewed draft only after a
successful save. Reconnection never submits drafts. A claimed past trip
requires fresh confirmation.

## Quick entry on Today

With an editable archive and no upcoming flight, choose Add flight on
Today. In the assistant, a flight number with an optional full date or
relative day such as tomorrow shows an explicit Add flight button with
the resolved local date. Opening it uses the editor without submitting a
research request. Clicking the suggestion does not save the flight.
Questions and ambiguous dates stay in the assistant.

## Upcoming tickets

When adding a new ticket through recognition, batch review or a multi-leg
lookup, a departure after the device's local day starts as Scheduled.
Today and earlier dates stay unconfirmed. An explicit editor choice,
a resumed draft or an existing record keeps its status. A plan can appear
on Today without counting as a passenger experience.

## Trip timeline

Open Trip timeline in Flights to browse your whole archive by departure
day, review a leg or select flights from one trip for calendar export.
The suggested groups connect adjacent flights at the same airport with
up to seven days between them by default. Change the gap in the view.
A return to the starting airport ends a group. Times without sufficient
zone information cannot establish a same-day connection. These suggestions
do not establish ticketing, transfer feasibility or travel confirmation.
Changing the view never writes to your archive.

Once all legs in a group are confirmed, expand it and choose Create trip
card. The 1200 × 630 PNG and SVG show flight and airport counts and
great-circle distance when available. The line is a schematic with long
routes shortened. Airport codes are opt-in. Preview and download are local
and exclude dates, flight numbers, notes, seat and registration.

## Trips to review

Open **Trips to review** in Flights to add an older unconfirmed booking
to your plans or confirm a past flight individually. For a same-day flight,
the shortcut requires an explicit arrival date, time and zone with a past
arrival. Otherwise check the record directly. Dismiss the confirmation to
leave it unchanged. Disputed, cancelled and diverted records are excluded.
The confirmation records your statement, never independent evidence.

## Scheduled flight alerts

With a writable connection to the node, Aerion checks the first 250
scheduled flights with numbers in departure-date order, starting two UTC
calendar days ago to include recent journeys. The check runs while the
app is visible, every five minutes and on return or reconnection.
A unique dated route match can show a cancellation, diversion, changed
schedule or aircraft difference above the current page. Review the saved
flight before editing. A missing or ambiguous record cannot trigger an
alert. Notices disappear when a fresh check no longer supports them.

These in-app notices use the installed index. They cannot guarantee live
coverage or reach a closed browser. Check the whole archive for older trips.

## Check an archive against dated records

In **Flights → Check flights**, select **Check entire archive**. This reads
the saved workspace in pages of 250 flights. Changes to the workspace or
reference snapshot invalidate a scan. The traveller can stop between pages.
Without a dated index the check still highlights possible duplicate numbers,
future journeys marked flown, reversed times and overlapping journeys. Only
unambiguous clocks with a dated arrival and time zones are used for overlaps.

When a unique dated match reports a cancellation or diversion not reflected
in the archive, Flights highlights it and puts it first in Check flights.
These rows are excluded from batch completion. Filter Aircraft changes to
compare planned and actual equipment from the same dated match. These
notices depend on the installed index and do not send push notifications.

For a cancellation notice, choose **Find other flights that day** to
check a rebooking against other scheduled or operated flights on the same
route. The list does not establish seat availability. Select a flight to
review a new draft. Saving it keeps the original record and leaves travel
unconfirmed. The original seat and notes stay with the original flight.

Compare the saved and dated values side by side. When both records are
scheduled and differences are limited to scheduled clocks, arrival date
and planned aircraft, **Apply schedule update** previews the changes for
one flight. For adjacent scheduled legs with exact times and matching
airport zones, the preview and confirmation show how that one change
affects the saved transfer intervals. When the archive omits a same-day
arrival date, the preview can use a unique dated match that explicitly
states that date and agrees with the saved arrival clock. Overlaps are highlighted. These
intervals do not establish a protected connection or minimum transfer time.
A change that places arrival at or before departure requires manual review.
Confirm to replace the displayed values together. If other
conflicts or local anomalies are present, use the editor instead.

Review differences first. The editor shows the dated source and lets the
traveller correct one value at a time. For matching routes, select up to 250
non-conflicting records to fill missing scheduled times, equipment and
registration together. No status or passenger claim changes. A conflicting
record or a local anomaly is excluded from that batch.

The private checklist is JSON. It includes dates, routes, flight numbers,
field names and source labels, so share it only with an intended recipient.
It omits seat, tail number, notes, archive identifiers and proposed values.
It is an unsigned checklist and cannot serve as a boarding certificate.

### Check a different airline code

When the exact number has no dated record, the flight editor checks the
local airline catalogue for a unique IATA and ICAO pair. If the other number
has records on the same date, review the proposed routes and choose Look up
to run a fresh search. A current code pairing cannot establish historical
identity. The archive checker never uses it to corroborate a flight.

### Find a flight without a number

In Add flight, leave the number empty and enter departure date, origin and
destination. Search the route to see ten flights at a time in scheduled order.
Choosing a row fills missing details. A cancelled result remains visible for
reference. When the data includes a marketing and operating number, either
number can locate the flight.

When one number on one date has several distinct routes, the empty Add flight
form offers individual checkboxes. Confirm the exact segments to add together.
The multi-segment action uses the selected records only, discards other draft
edits after confirmation, and leaves passenger travel unconfirmed. An existing
duplicate or a failed validation stops the entire batch.
