# Aerion Studio reconstruction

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

## Product surfaces
- Overview: next action, initial journey, recent flights and annual passport.
- Atlas: personal estimated routes and filters.
- Ledger: validated flight CRUD, CSV/JSON exchange and pagination.
- Catalogue: searchable airports, airlines and aircraft; entity details and personal history.
- Research: a persistent brief, queued execution, evidence-based limitations, candidate comparison, selection, source notes and post-flight review.
- Profile: aggregate preview and portable public output.
- Settings: private backup, restore and workspace recovery.

## Research semantics
The shipped executor is deterministic. It reads a captured flight ledger, filters unvisited large airports, ranks by spherical distance and writes a source-stamped report. Requested aircraft and preference text are preserved in the brief but are not automatically matched to actual operating flights. Aircraft, schedules and prices remain unknown. Research evidence is user supplied, not an automatically verified assertion.

State transitions: queued -> running -> ready -> selected -> reviewed. queued/running/failed can be cancelled; failed/cancelled can retry. Expired leases return to the queue. A completed calculation can write only under its original lease, preventing a cancelled or replaced job from publishing stale results.

A post-flight review requires an actual ledger flight involving the selected airport. This links exploration to the personal archive without fabricating completed travel.

## Persistence and recovery
SQLite in .aerion/workspace.db; WAL, revision compare-and-swap, previous ledger snapshots and an audit of state saves/restores. Browser and CLI files are separate; use explicit JSON import to move the older browser archive into the service. Nothing is uploaded to third parties.

`schema/archive.json` is the single contract source. `npm run schema:build` generates the JavaScript and Python validators plus `migrations/manifest.json`; `npm run schema:check` fails CI if they drift. The boot path reads the authoritative `schema_version` row, runs pending migrations, and rejects a database from a newer build with a typed `unsupported_future_version` error instead of guessing. Archive files follow the same rule: v1 files load, migrate to v2, and future versions fail with a link to `docs/MIGRATIONS.md` and `migrations/README.md`.

Workspace export preserves research inputs, reports, evidence and ledger. Restore validates its basic structure in advance, creates a complete private recovery copy beside the DB, then replaces the workspace in a transaction. Imported queued/running tasks become cancelled and require manual retry.

Recovery files contain personal information; protect the .aerion directory. Preserve a whole workspace backup rather than copying an active WAL database file.

## Verification
- Node domain/storage/worker tests: 14 passing.
- Python service tests: 8 passing, including revision conflicts, restart persistence, job cancellation/retry, lease recovery, evidence, flight-bound review and backup restore.
- Build passes.
- Updated browser smoke scripts exist for routed archive UI and full service journey.
- Both local browser smoke journeys pass after fixing static JSON delivery and updating routed-page selectors. Remote CI for the latest commit must be checked independently.

## Still open
Live route/operator research, local-model integration, full official aircraft/airline registries, externally hosted authentication and production deployment need further work. The UI represents that boundary. This document does not declare v1.0 readiness.
