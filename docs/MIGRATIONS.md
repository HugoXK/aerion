# Archive migrations

Status: current for `v1.2.0`. Precedence: [plan/README.md](plan/README.md#0-precedence).

Aerion stores a versioned archive in JSON and in the local SQLite workspace.
`schema/archive.json` is the single source of truth; the runtimes in
`src/schema.mjs` and `server/schema_runtime.py` consume generated data and
apply the declared migration steps.

## What happens on load

1. The archive declares `version`.
2. A version older than the build runs each declared `up` migration in order.
3. A version newer than the build fails with `SchemaError` code
   `unsupported_future_version`; Aerion never guesses at future fields.
4. The normalized archive is checked for duplicate ids, duplicate identities,
   invalid airports, invalid dates and capacity limits.

The SQLite `schema_version` row is authoritative. Boot runs pending migrations
once and records `schema.migrated` in the audit table. A database written by a
newer build is rejected before it can be modified.

## Archive versions

| Version | What it adds |
| --- | --- |
| 1 | The original ledger: `airline`, `aircraft`, `number` |
| 2 | Explicit `marketingCarrier`, `operatingCarrier`, `aircraftActual`, `flightNumber`, `status`, `revision`, `cabin`, `seat`, `mergeLog`, archive `audit` |
| 3 | The `wishes` collection — a goal, never a collection ([ADR-0010](adr/0010-wishlist-goals.md)) |
| 4 | Two facts on every leg — `occurrence` (what happened to the flight) and `experience` (whether the traveller was on it) — plus the `drafts`, `assertions` and `artifacts` collections ([ADR-0013](adr/0013-schema-v4-flight-facts.md)) |
| 5 | The `changeSets` collection — a proposal with the leg revisions it was computed against — plus the `boolean` field type and the `change.*` audit kinds ([ADR-0017](adr/0017-ledger-change-sets.md)) |
| 6 | The draft fields the paste channel writes — `operatingCarrierHints`, `cabin`, `bookingClass`, `seat`, `registration`, `proposedStatus`, `changeSetId`, `provenance` ([ADR-0019](adr/0019-pasted-itinerary-ingestion.md)) — and the optional archive `settings` key |
| 7 | The clock of a leg — `departureTime`, `arrivalTime`, `arrivalDate`, `departureZone`, `arrivalZone`, and the `time` and `zone` field types ([ADR-0030](adr/0030-leg-times.md)) |
| 8 | The `memory` and `entityFacts` collections — personal memory and time-versioned entity facts, defaulted to empty on load ([#76](https://github.com/HugoXK/aerion/issues/76)) |

A v2 archive migrates to v3 by adding an empty wishlist; no ledger row changes.
An archive without `wishes` normalises to an empty list, so a v3 build reads a
v2 file even before the migration runs.

A v3 archive migrates to v4 by adding three empty collections and by deriving
the two facts from the traveller's own status: `flown` becomes `operated` +
`confirmed_by_traveller`, `diverted` becomes `diverted` +
`confirmed_by_traveller`, `cancelled` becomes `cancelled` + `unconfirmed`, and
`scheduled` and `unknown` become `unknown` + `unconfirmed`. The step never
overwrites a stated fact, so it is idempotent, and no collection state,
denominator or wall tile changes. From v4 on, a collection unlocks from a
confirmed or evidenced passenger experience rather than from the status.

The `down` path drops the two fields and the three collections; that is what the
"JSON 备份（v3 兼容）" export writes, after telling the traveller how many
records the file will not carry. A fact that evidence set and the status does
not imply has no place in a v3 file, so it does not survive the round trip.

A v4 archive migrates to v5 by adding one empty collection, `changeSets`. No
leg, fact or collection state changes, and a v5 build reads a v4 file unchanged
before the migration runs. A change set is a proposal — an author
(`traveller | import | agent`), an idempotency key, items that name the leg and
the revision they were computed against, per-field `from`/`to` values and an
`edited` flag for a value the traveller typed in the queue — and it never
writes a leg by itself: the commit is a compare-and-swap on every named leg's
revision, so a set that has gone stale cannot overwrite a newer manual edit.

The `down` path drops `changeSets`, so a v4 file exported from a v5 archive
carries no queue at all.

A v5 archive migrates to v6 without a data step: the new draft fields are
optional, so a draft written before v6 normalises unchanged and a v6 archive
normalises with the fields absent when they were never written. The `down` path
drops those draft fields.

`settings` is an optional top-level key that holds the traveller's own
interface choices — today only `firstRunDismissedAt`, the moment the first-run
cards were dismissed. It is not a ledger fact: no collection, statistic,
passport or share card reads it, and writing it adds no audit entry. The key
was added to v6 without a version bump, because an additive optional key costs
an older build nothing: a build that does not know it ignores it, and a value
this build cannot read is dropped rather than refusing the archive. The v3
compatible export drops it, so a v3 file carries no interface preference. If a
later contract ever needs a setting to be authoritative, that setting moves to
a new version on its own.

A v6 archive migrates to v7 without a data step: the five clock fields are
optional, so a v6 leg normalises with all five absent and a leg that never
stated a clock renders exactly as it did before. The identity key stays
`date|from|to|marketingCarrier|flightNumber`, so `flightKey` is byte-identical
with and without a clock and a leg that gains a time stays the same leg. A
`time` is a clock reading to the minute — `H:MM` or `HH:MM`, stored as `HH:MM`;
seconds, a 24th hour, a meridiem word and a zone offset are refused — and a
`zone` is an IANA-shaped name that is never looked up, so an offset such as
`UTC+8` is refused rather than stored. An `arrivalDate` that precedes `date` is
refused (`before_departure`); one equal to `date` is dropped, because it says
nothing a missing field does not. The CSV contract gains the five columns at
the end, so an old CSV imports unchanged and a new export round-trips. The
`down` path drops the five fields: it is lossless for every v6 field, and a v6
build reads a v7 file by dropping the keys it cannot place. No collection,
denominator, wall tile, passport or share field reads a clock, and a time never
confirms a leg.

## Boot, lock and readiness

The service binds its socket first, then runs migrations in a boot thread:

1. `/healthz` answers 200 as soon as the process is listening.
2. `/readyz` answers 503 with `stage: migrating` until the schema is current and
   the database is writable. API routes return the same 503 body.
3. The upgrade path is serialised with an exclusive lock on
   `<database>.migration.lock` (mode 0600), so two containers cannot apply the
   same migration concurrently.
4. Before an existing database is changed, a private copy is written next to
   it as `<database>.pre-migration-v<from>-<timestamp>.db` with mode 0600.
5. A failed migration sets `stage: failed`, logs a typed code without any user
   data and stops the process with a non-zero exit; the service never serves a
   half-migrated database.
6. A successful upgrade increments `state.revision` once, records
   `schema.migrated`, and sets `migrationsApplied` in `/readyz`.

Operational logs are JSON lines with an allow-listed field set (`event`,
`status`, `stage`, `route`, `schema`, ...). Ledger rows, research text, notes and
tokens are never logged. Telemetry is off by default.

`npm run drill:restore` writes a backup, restores it into a clean database and
checks integrity, revision, ledger rows, research rows, the 0600 mode and the
pre-restore recovery file. The container job in CI runs the same drill inside
the published image.


## Audit columns (additive, no archive version)

The audit trail of [#371](https://github.com/HugoXK/aerion/issues/371) changes
two SQLite tables and no archive version. The JSON archive, the CSV contract,
the export and sync are untouched, so `schema/archive.json`,
`src/schema-data.mjs`, `server/schema_data.py` and `migrations/manifest.json`
are unchanged and `npm run schema:check` still passes.

| Table | What this change adds |
|---|---|
| control database `audit` (`server/tenancy.py`) | `actor_kind`, `actor_id`, `target_kind`, `target_id`, `outcome`, `request_id` |
| workspace `audit` (`server/service.py`) | `actor_kind`, `actor_id`, `target_kind`, `target_id`, `outcome`, `request_id`, `detail TEXT NOT NULL DEFAULT '{}'` |
| workspace `workspace_meta` | one key, `auditOldestRetained`, written only by a prune that deleted rows |

- The columns are added at start-up with `ALTER TABLE … ADD COLUMN`, guarded by
  `PRAGMA table_info`, so the step is idempotent and runs the same way on an
  old database and on a new one. Nothing is rewritten and no row is dropped: a
  row written before the columns existed carries `NULL`, which a reader shows
  as unknown — never as `ok`.
- The step is not part of the versioned migration chain: it does not touch
  `schema_version`, writes no pre-migration copy, and does nothing at all on a
  database that already has the columns.
- An older build keeps working on a newer database. Its
  `INSERT INTO audit(event,created)` statements name their columns, so the new
  columns take their defaults; downgrading loses no row and only means the rows
  an older build writes carry no outcome.
- `workspace_meta` stays local bookkeeping: it is never part of the state body,
  the export, the backup state or sync. The table is now created before the
  first audit row, so a prune that runs early can record what it kept.

## The `oauth_states` table (additive, no archive version)

The pending sign-in state of [#380](https://github.com/HugoXK/aerion/issues/380)
adds one table to the control database and no archive version. The JSON archive,
the CSV contract, the export and sync are untouched, so `schema/archive.json`,
`src/schema-data.mjs`, `server/schema_data.py` and `migrations/manifest.json`
are unchanged and `npm run schema:check` still passes.

| Table | What this change adds |
|---|---|
| control database `oauth_states` (`server/oauth_state.py`) | the whole table, and the indexes `oauth_states_expiry` and `oauth_states_owner` |

```sql
CREATE TABLE IF NOT EXISTS oauth_states(
  state_hash TEXT PRIMARY KEY, owner TEXT, nonce_hash TEXT NOT NULL,
  verifier TEXT NOT NULL, issued REAL NOT NULL, expires REAL NOT NULL,
  fields TEXT NOT NULL DEFAULT '{}');
CREATE INDEX IF NOT EXISTS oauth_states_expiry ON oauth_states(expires);
CREATE INDEX IF NOT EXISTS oauth_states_owner ON oauth_states(owner);
```

- The table is created when a node with a control database builds its state
  store, with `CREATE TABLE IF NOT EXISTS`, so the step is idempotent and runs
  the same way on an old database and on a new one. It is not part of the
  versioned migration chain: it does not touch `schema_version`, writes no
  pre-migration copy and copies no file.
- No row is rewritten and no existing table changes. An older build never reads
  the table, so a node that runs the older code on a database that has it keeps
  serving and loses no row; its own pending state simply stays in memory, as it
  was.
- A row lives until it is consumed or swept: `consume` deletes the row it read,
  and `issue` deletes every row whose `expires` has passed. At most `capacity`
  (256) rows exist at a time, because the cap is counted in the same write
  transaction as the insert. A node that issues nothing keeps at most the cap in
  expired rows until its next issue.
- `state_hash` and `nonce_hash` are SHA-256 digests: the state and the nonce
  are never stored as they are. `verifier` is the PKCE verifier of the pending
  exchange, in the clear, because the code exchange needs it. No access token,
  client secret, authorization code or traveller data is written, and a pending
  sign-in writes no audit row.

## Operator credential record (additive, no archive version)

The operator credential record of
[#381](https://github.com/HugoXK/aerion/issues/381) adds one table to the
control database and no archive version. The JSON archive, the CSV contract,
the export, sync and every workspace database are untouched, so
`schema/archive.json`, `src/schema-data.mjs`, `server/schema_data.py` and
`migrations/manifest.json` are unchanged and `npm run schema:check` still
passes.

| Table | What this change adds |
|---|---|
| control database `operator_credentials` (`server/operator_credentials.py`) | `digest TEXT PRIMARY KEY`, `label`, `source`, `created`, `expires`, `expired_at`, `revoked`, `revoked_reason`, and the index `operator_credentials_label` on `label` |

- The table is created at start-up with `CREATE TABLE IF NOT EXISTS` when the
  operator console is enabled, so the step is idempotent and runs the same way
  on an old control database and on a new one. No existing table is read or
  rewritten and no row is dropped.
- The step is not part of the versioned migration chain: it does not touch
  `schema_version`, writes no pre-migration copy, and does nothing at all on a
  database that already has the table.
- An older build keeps working on a newer database. It never reads the table,
  so a downgrade loses no row and only means the older build records nothing
  about its credentials.
- What the table holds is the SHA-256 digest of a credential, its label and the
  moments of its life — never the secret. It is local bookkeeping: it is never
  part of the state body, the export, the backup state or sync, and it travels
  with the control database the backup archive already holds.
- A row is written when the node first reads a credential from its source
  (`file` or `env`) and updated when that source stops holding it (`revoked`)
  or when its deadline has passed (`expired`). Nothing is written when nothing
  changed.

## Rate-limit counters (additive, no archive version)

The rate limits of [#383](https://github.com/HugoXK/aerion/issues/383) add one
table to the control database and no archive version. `schema/archive.json`,
`src/schema-data.mjs`, `server/schema_data.py` and `migrations/manifest.json`
are unchanged, the JSON archive, the CSV contract, the export, the backup state
and sync are untouched, and `npm run schema:check` still passes.

| Table | What it holds |
| --- | --- |
| control database `rate_limit_hits` (`server/rate_limits.py`) | `dimension`, `budget`, `subject`, `at` — one row per request an enforced budget allowed |

- The table is created at start-up with `CREATE TABLE IF NOT EXISTS` plus one
  index, so the step is idempotent and runs the same way on an old control
  database and on a new one. It is not part of the versioned migration chain:
  it does not touch `schema_version` and writes no pre-migration copy.
- `subject` is a SHA-256 digest of the client address for the `ip` dimension
  and the workspace id the node made for the `workspace` dimension. No raw
  address, no token, no flight value and no traveller's data is stored.
- An older build keeps working on a newer control database: it never reads the
  table. Downgrading loses nothing but the memory of a spent window.
- A node without the identity layer has no control database, so it creates no
  table and counts its budgets in the process; see `docs/DEPLOY.md`.
- The rows are disposable bookkeeping: a row older than the longest configured
  window is swept at most once a minute, and a refused request writes nothing.

## Changing the contract

1. Edit `schema/archive.json`.
2. Add the `up` steps (and a `down` path where it is reversible).
3. Run `npm run schema:build`.
4. Commit the generated `src/schema-data.mjs`, `server/schema_data.py` and
   `migrations/manifest.json`.
5. Add a fixture to `test/fixtures/contracts/` and run `npm test` plus
   `npm run test:service`.

`npm run schema:check` fails CI when the generated files no longer match the
JSON source. See `migrations/README.md` for the v1 → v2 field mapping and
`migrations/manifest.json` for the generated step list.
