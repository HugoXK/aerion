# Schema migrations

`migrations/manifest.json` is generated from `schema/archive.json`. Do not edit
it by hand. The runtime engines in `src/schema.mjs` and
`server/schema_runtime.py` apply the declared steps.

## Rules

- `schema/archive.json` is the only source of truth for contract fields and
  migration steps.
- Every migration is declared as `migrations.<fromVersion>.up` and, where a
  reversible path exists, `migrations.<fromVersion>.down`.
- Migration steps must be idempotent. `copy`, `rename`, `default`,
  `statusFromDate` and `factsFromStatus` never overwrite an existing value;
  `drop` is intentional.
- Forward migration is automatic on load. A newer archive than the running
  build fails with `SchemaError` code `unsupported_future_version` and points
  here.
- `npm run schema:build` regenerates `src/schema-data.mjs`,
  `server/schema_data.py` and this manifest. `npm run schema:check` fails CI
  when the generated files drift.

## v1 → v2

The v1 ledger used `airline`, `aircraft` and `number`. v2 names the marketing
carrier, the observed aircraft and the flight number explicitly, and adds
`status` plus `revision`:

- `airline` is copied to `operatingCarrier`, then renamed to
  `marketingCarrier`. This preserves the old carrier as a provisional
  operating carrier without claiming the two are verified to differ.
- `aircraft` becomes `aircraftActual`; `number` becomes `flightNumber`.
- `status` is derived from the date only for migration: a past record becomes
  `flown`, a future record becomes `scheduled`. The original ledger could not
  express cancellations or diversions; later edits can correct the value.
- `revision` starts at `1`, and migrated rows get
  `source: {kind: "import", ref: "migration:v1->v2"}` so the provenance is
  explicit rather than pretending the user entered them.
- v2 also adds `aircraftPlanned`, `cabin`, `seat`, per-flight `mergeLog` and a
  bounded archive-level `audit` list. New saves append audit entries; historical
  rows without those fields remain valid.

## v2 → v3

v3 adds the wishlist as an archive-level collection. A wish is a goal, never a
collection: it never unlocks an entity and never enters a denominator
([ADR-0010](../docs/adr/0010-wishlist-goals.md)).

- `wishes` is added with `archiveDefault: {"wishes": []}`, so an archive that
  never had a wish list loads unchanged and normalises to an empty list.
- A wish is `{id, kind, code, note?, createdAt, updatedAt}`. `kind` is one of
  `aircraft`, `airline`, `airport`, `cabin`; `code` is the `code` type, 1–12
  letters or digits. The archive is limited to 500 wishes.
- The state of a wish is **derived at read time** from the ledger and is never
  stored: `achieved` from a confirmed leg, `pending` from an unconfirmed leg,
  `open` otherwise. Editing or deleting a leg therefore changes a wish without
  a migration.
- New audit kinds `wish.add` and `wish.delete` record who changed the list.
- The `down` path drops the `wishes` key; no ledger field is touched, so the
  step is lossless for flights.

## v3 → v4

v4 separates three facts that v3 kept in one status: a draft (a memory that is
not yet a leg), a flight occurrence (what happened to the flight) and a
passenger experience (whether the traveller was on it). Evidence attaches to a
field through an assertion that cites an artefact
([ADR-0013](../docs/adr/0013-schema-v4-flight-facts.md)).

- `factsFromStatus` reads `derived.statusFacts` and fills `occurrence` and
  `experience` only on a leg that does not state them. `flown` →
  `operated` + `confirmed_by_traveller`; `diverted` → `diverted` +
  `confirmed_by_traveller`; `cancelled` → `cancelled` + `unconfirmed`;
  `scheduled` and `unknown` → `unknown` + `unconfirmed`. The table is the only
  place the mapping exists, so the migration, the runtime and the Python mirror
  cannot disagree. No collection state, denominator or wall tile changes.
- Three collections are added with `archiveDefault`: `drafts` (≤ 5000),
  `assertions` (≤ 20000) and `artifacts` (≤ 2000). A draft needs only an `id`;
  an assertion needs `id`, `subject`, `field`, `value`, `verdict` and at least
  one `evidenceIds` entry that resolves to an `artifacts[].id` in the same
  archive; an assertion with verdict `source_verified` also needs
  `contentSha256`. Raw bytes are never stored inside the archive JSON.
- New audit kinds `draft.add`, `draft.update` and `draft.delete` record that a
  memory was written, changed or dropped — never that anything was experienced.
- A collection unlocks from `experience` (`confirmed_by_traveller` or
  `evidenced`), not from `status`. A leg with no `experience` — a v3 row read
  before the migration — still answers to the status, which is exactly what the
  migration derives the experience from.
- The `down` path drops `occurrence` and `experience` and the three collections.
  It is lossless for every v3 field; a fact that evidence set and the status
  does not imply is lost, which is why the export asks first.

## v4 → v5

v5 adds the approval queue: a proposal is not a leg
([ADR-0017](../docs/adr/0017-ledger-change-sets.md)).

- `changeSets` is added with `archiveDefault: {"changeSets": []}`, so a v4
  archive loads unchanged and normalises to an empty queue. The archive holds
  at most 2000 sets, a set at most 50000 items — the leg limit, so a whole
  import is one transaction — an item at most 30 changes and 20 evidence ids,
  and a set at most 2000 conflicts (the first ones are kept).
- A set needs `id`, `author` (`traveller | import | agent`), `status`,
  `idempotencyKey` (16–128 chars), `createdAt` and at least one item. An item
  needs at least one change; an item that names a `legId` also needs the `base`
  revision it was computed against; every `evidenceIds` entry must resolve to
  an `artifacts[].id` in the same archive. Ids and keys must be unique.
- A change may name a flight field only: `revision`, `updatedAt`, `mergeLog`,
  `source` and `createdAt` are the engine's bookkeeping and are refused with
  `invalid_field`. `edited` is the new `boolean` field type.
- New audit kinds `change.propose`, `change.approve`, `change.reject`,
  `change.conflict`, `change.rebase`, `change.clear`, `change.exclude`,
  `change.include` and `change.edit` record the decision, never the content of
  a note.
- The `down` path drops `changeSets`. It is lossless for every v4 field, and a
  v4 build can therefore never write a proposal it cannot read.

## v5 → v6

v6 gives a draft the fields the paste channel writes
([ADR-0019](../docs/adr/0019-pasted-itinerary-ingestion.md)).

- `up` is empty: the new draft fields — `operatingCarrierHints`, `cabin`,
  `bookingClass`, `seat`, `registration`, `proposedStatus`, `changeSetId`,
  `provenance` — are optional, so a draft written before v6 normalises
  unchanged and a v6 archive normalises with the fields absent when they were
  never written.
- The `down` path drops those draft fields from every draft; no leg, fact or
  collection is touched.

## v6 → v7

v7 adds the clock of a leg ([ADR-0030](../docs/adr/0030-leg-times.md)).

- Five optional flight fields: `departureTime`, `arrivalTime`, `arrivalDate`,
  `departureZone`, `arrivalZone`, and two new field types. `time` accepts
  `H:MM` and `HH:MM` and stores `HH:MM`; seconds, a 24th hour, a meridiem
  word and a zone offset are refused. `zone` accepts an IANA-shaped name — at
  most three segments, each starting with a letter, with a `+` only where the
  IANA database writes one (`Etc/GMT+8`) — and never looks it up, so an offset
  such as `UTC+8` is refused rather than stored as a zone.
- `up` is empty: the fields are optional, so a v6 archive needs no data step
  and a v6 leg normalises with all five absent. The identity key stays
  `date|from|to|marketingCarrier|flightNumber`, so `flightKey` is byte-identical
  with and without a clock and a leg that gains a time stays the same leg.
- An `arrivalDate` that precedes `date` is refused (`before_departure`); one
  equal to `date` is dropped, because it says nothing a missing field does not.
- The CSV contract gains the five columns at the end, so an old CSV imports
  unchanged and a new export round-trips.
- The `down` path drops the five fields. It is lossless for every v6 field, and
  a v6 build reads a v7 file by dropping the keys it cannot place.
- Nothing else moves: no collection, denominator, wall tile, passport or share
  field reads a clock, and a time never confirms a leg.
