# Archive migrations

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
