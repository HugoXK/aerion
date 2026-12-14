# Schema migrations

`migrations/manifest.json` is generated from `schema/archive.json`. Do not edit
it by hand. The runtime engines in `src/schema.mjs` and
`server/schema_runtime.py` apply the declared steps.

## Rules

- `schema/archive.json` is the only source of truth for contract fields and
  migration steps.
- Every migration is declared as `migrations.<fromVersion>.up` and, where a
  reversible path exists, `migrations.<fromVersion>.down`.
- Migration steps must be idempotent. `copy`, `rename`, `default` and
  `statusFromDate` never overwrite an existing value; `drop` is intentional.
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
