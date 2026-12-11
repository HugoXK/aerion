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
- Atlas: personal estimated routes on a layered SVG map. Layers distinguish flown (solid), planned (dashed), cancelled/historical (dotted) and unknown (dotted, different colour); every layer also carries a text label and a list row, so colour is never the only encoding. The route table and the map share one filter and selection model: selecting a row highlights the route and vice versa, and a route can be selected with the keyboard. Nearby airports collapse into clusters above a density threshold. Camera, layer set and filters persist across reloads. The page states that paths are great-circle estimates, not actual tracks.
- Ledger: validated flight CRUD, status (`flown` / `scheduled` / `cancelled` / `diverted` / `unknown`), marketing vs operating carrier, planned vs actual aircraft, optional cabin and seat, CSV/JSON exchange and pagination. CSV import is preview-first: detect the adapter, adjust column mapping, inspect added/updated/duplicate/invalid counts, then apply once. A downloadable report cites the source SHA-256 and a five-row sample; one click rolls back to the pre-import snapshot. Planned and cancelled legs never count as flown in statistics, gaps, passport or the public profile; their map routes are dashed.
- Catalogue: searchable airports, airlines and aircraft; entity details and personal history. Aircraft and airline views show completion against a versioned denominator, the four states (`flown` / `missing` / `unknown` / `excluded`), exclusion reasons, and unknown codes from older ledgers.
- Coverage: a region × capability table derived from `data/sources/*.json`. Every cell is `covered`, `unknown` or `not_covered`; the legend and table caption state that coverage is not a live probe. `not_covered` means no dataset exists, while `unknown` means a dataset exists but the capability is unconfirmed.
- Research: a persistent brief, queued execution, evidence-based limitations, candidate comparison, selection, source notes and post-flight review.
- Profile: a `ProfileSnapshot` DTO with `snapshotVersion`, `generatedAt`, `taxonomyVersion`, aggregate counts, a SHA-256 content signature and `revokedAt`. Preview and publish render/serialise the same object; published files are immutable, extra or private fields are rejected, and a revocation file makes the widget refuse the old link.
- Settings: private backup, restore and workspace recovery.

## Design system
`design/tokens.json` is the only source for colour, typography (including the CJK stack), spacing, radius, elevation, motion, focus, map and data-visualisation tokens. `npm run tokens:build` generates `src/tokens.css`; `npm run tokens:check` fails CI when the generated file drifts. Page CSS contains no raw hex colour and every `var(--…)` must resolve. Status is never colour-only: each state has a label and a border pattern, and both light and dark pairs meet WCAG AA.

`design/components.json` is the component contract (props, variants, states, accessibility notes). `gallery.html` renders every component in default, loading, empty and error states, plus the token palette. `npm run test:a11y` checks six pages at four viewports in both themes for landmarks, headings, labels, names, duplicate ids, ARIA references, target size, keyboard focus and token contrast. `npm run test:visual` compares a deterministic style fingerprint for 48 page/theme/viewport snapshots and proves that a one-pixel token mutation is detected while an unrelated text edit is ignored. `npm run test:perf` enforces the bundle, first-contentful-paint, DOM-node and memory budgets, and the 5k-route atlas build/camera budgets when the atlas ships. The visual gate deliberately fingerprints computed tokens and component styles rather than raw pixels, so it is stable across font rendering while still failing on any token change.

## Research semantics
The shipped executor is deterministic. It reads a captured flight ledger, filters unvisited large airports, ranks by spherical distance and writes a source-stamped report. Preference text is preserved in the brief and shown with the report, but it is not used to infer aircraft, schedules or availability; the form no longer asks for a target aircraft because the local executor cannot match it. Aircraft, schedules and prices remain unknown. Research evidence is user supplied, not an automatically verified assertion.

State transitions: queued -> running -> ready -> selected -> reviewed. queued/running/failed can be cancelled; failed/cancelled can retry. Expired leases return to the queue. A completed calculation can write only under its original lease, preventing a cancelled or replaced job from publishing stale results.

A post-flight review requires an actual ledger flight involving the selected airport. This links exploration to the personal archive without fabricating completed travel.

## Persistence and recovery
SQLite in .aerion/workspace.db; WAL, revision compare-and-swap, previous ledger snapshots and an audit of state saves/restores. Browser and CLI files are separate; use explicit JSON import to move the older browser archive into the service. Nothing is uploaded to third parties.

`schema/archive.json` is the single contract source. `npm run schema:build` generates the JavaScript and Python validators plus `migrations/manifest.json`; `npm run schema:check` fails CI if they drift. The boot path reads the authoritative `schema_version` row, runs pending migrations, and rejects a database from a newer build with a typed `unsupported_future_version` error instead of guessing. Archive files follow the same rule: v1 files load, migrate to v2, and future versions fail with a link to `docs/MIGRATIONS.md` and `migrations/README.md`.

Ledger reconciliation is deterministic. Identity is `(date, from, to, marketingCarrier, flightNumber)` when a flight number exists, otherwise `(date, from, to)`. Re-importing a corrected aircraft updates the existing leg (bumping `revision` and appending `mergeLog`) instead of adding a duplicate. A later user edit outranks a later import for the same leg, imports never erase a known status with the `unknown` default, and `registration`, `seat` and `note` stay private. Every save appends bounded `audit` entries (`ledger.add/update/delete/import`, `mission.add/update/delete`).

CSV import is a two-step operation. `previewImport` detects `aerion-v2`, `aerion-v1`, `openflights` or `generic-profile`, resolves aliases (including Chinese headers) or accepts an explicit mapping, and returns the planned counts with row/column/reason errors. Nothing is written until the user applies the preview; apply is a single locked save, so a failed save leaves the previous archive byte-identical. The report records the adapters, mapping, counts, warnings, invalid rows and the source SHA-256. Rollback reuses the previous state snapshot.

Collection insights are deterministic and denominator-bound. `data/taxonomy.json` is the single taxonomy dataset (version, scope, exclusions, variants, airlines); `npm run taxonomy:build` generates `src/taxonomy-data.mjs` and `npm run taxonomy:check` fails CI on drift. `src/discovery.mjs` derives completion per family and overall, airport gaps, firsts, the annual passport and rarity. `excluded` entities carry a user-visible reason; unknown flown codes are listed rather than hidden. Rarity below the configured minimum sample is `insufficient_sample`, never a "rare" claim. The same ledger and taxonomy produce byte-identical output.

## Open data registry
Every bundled dataset is described by a manifest in `data/sources/<id>.json`: source URL, licence and licence URL, attribution, granularity, anchor, semantics, latest availability, retrieval time, SHA-256, row count, parse-failure rate, last success, refresh cadence and redistribution. `npm run data:verify` validates the manifests and checks every checksum; `npm run data:check` also fails if `ATTRIBUTION.md` is stale, and `npm run data:attribution` regenerates it. `npm run data:report` prints age and a stale flag per source; `.github/workflows/data-freshness.yml` runs the same check weekly and fails on a stale dataset or a parse-failure rate above 5%.

Airport updates go through `npm run airports -- /path/to/airports.csv`. The adapter keeps ICAO and municipality when present, reports added/removed/changed rows and coverage by type/country, and refuses a removal above 10% unless `--allow-large-removal` is passed. A removed code still referenced by the ledger is written to `data/airports.retired.json` and remains loadable by the service; `npm run airports:restore` merges it back after review. Re-running the same CSV is a no-op. Do not forward-fill missing fields or invent airport data.

`GET /api/coverage` derives the same matrix the `#/coverage` page shows; it reads manifests at request time, so adding or deleting a dataset flips its cells without code changes. Each covered/unknown cell carries `datasetId`, `datasetVersion`, `contentSha256`, `updatedAt` and the manifest row count. The matrix is not a claim that a route, schedule or fare exists.

## Entity identity and equipment crosswalk
`data/entities/query/*.rq` holds the pinned SPARQL text; `npm run entities:fetch` is the only command that touches the network. The cached SPARQL result is committed in `data/entities/raw/` with a `.meta.json` sidecar that binds the query hash, row count and result hash at fetch time. `data/sources/wikidata.json` pins the same values; `entities:build` refuses to run when a query was edited after its fetch. `npm run entities:build` reproduces `data/entities/airlines.json`, `aircraft.json`, `airports.json`, `data/crosswalk/equipment.json` and `data/entities/index.json` byte-for-byte from that cache; `npm run entities:verify` checks the pinned hashes and `npm run entities:check` fails CI on any drift. The app never calls SPARQL at request time.

Every published entity has English and Chinese labels. Wikidata aliases are kept where they exist and the index reports extra-alias coverage separately, so a missing second Chinese name is visible rather than papered over. Historical airlines are retained deliberately: unresolved ledger codes are listed in the resolution report rather than silently dropped. `GET /api/entities` returns the pack counts and the crosswalk rows; the `#/coverage` page renders the same table.

The equipment crosswalk maps Aerion variant ids to ICAO 8643 and IATA type codes, then to a Wikidata identity only when the match is unique. Identity matching is tiered: an exact Wikidata label or manufacturer-prefixed marketed name outranks an alias, and an alias outranks a Wikidata short name; matching stops at the strongest tier with a hit. A Wikidata item whose label is a family aggregate (for example `Airbus A320 family`) is never published as the identity of a specific variant: it can only produce `reason=family_only` with `familyCandidates` pointing at the family QID. An exact marketed type may still be family-class (for example `Airbus A319`), so the class alone is not a gate. `mapped`, `ambiguous` and `unmapped` are distinct states; multiple survivors in the winning tier are `ambiguous`, and neither `ambiguous` nor `family_only` ever receives a concrete QID. Every mapped row records `matchedOn` (`name` / `alias` / `designator`) plus the exact matched value, so a mapping can be audited without re-running SPARQL. A raw equipment string that resolves to multiple variants stays ambiguous. BTS T-100 equipment strings are resolved by `resolveEquipment()` from the same crosswalk, so an unknown code is surfaced as `unknown_equipment`, never coerced to a nearby variant. `npm run entities:report -- --ledger path.json` prints mapped/ambiguous/unmapped counts, label and extra-alias coverage, plus the top unmapped codes with sample volumes. At dataset `2026.12.11` the crosswalk is 21/34 mapped (61.8%), 0 ambiguous, 9 family-only and 4 no-match; `entities:report` is the authoritative published figure.

Workspace export preserves research inputs, reports, evidence and ledger. Restore validates its basic structure in advance, creates a complete private recovery copy beside the DB, then replaces the workspace in a transaction. Imported queued/running tasks become cancelled and require manual retry.

Recovery files contain personal information; protect the .aerion directory. Preserve a whole workspace backup rather than copying an active WAL database file.

## Verification
- Node domain/storage/worker tests: 120 passing, including the reconciliation matrix, status semantics, private-export checks, adapter detection, explicit mapping, import dry-run/apply parity, forced save failure, duplicate ids, taxonomy arithmetic, excluded/unknown states, rarity boundaries, determinism, snapshot allow-list/signature/revocation, manifest validation/checksum failure, freshness, coverage cells, airport parser/diff/removal guard, a 10k-row preview budget, pinned entity reproducibility, family-aggregate rejection, bilingual alias coverage, and the mapped/ambiguous/family-only/unmapped crosswalk matrix.
- Python service tests: 14 passing, including revision conflicts, restart persistence, job cancellation/retry, lease recovery, evidence, flight-bound review, backup restore, the manifest-derived coverage matrix and the entity summary.
- Build passes, `npm run schema:check`, `npm run taxonomy:check`, `npm run data:check`, `npm run entities:verify` and `npm run entities:check` pass locally.
- Browser smoke covers isolated demo, flight CRUD with status badges and cabin/seat, reload persistence, discovery, missions, preview-first CSV import with explicit mapping, report download, rollback, JSON restore, aggregate publish, widget rendering, revocation refusal, taxonomy version/completion, `insufficient_sample` and 375px responsive width.
- Workspace smoke covers onboarding, catalogue detail, queued research, report, candidate selection, evidence persistence, the coverage matrix, the entity/crosswalk table, authentication and mobile layout.

Both local browser smoke journeys pass. Remote CI for the latest commit must be checked independently.

## Still open
Live route/operator research, local-model integration, full official aircraft/airline registries, externally hosted authentication and production deployment need further work. The UI represents that boundary. This document does not declare v1.0 readiness.
