# Position and architecture

## Brand

**AERION · 飞行图鉴** — *A logbook with a horizon.* / *一本有地平线的飞行日志。*

The voice is quiet, precise and a little literary. Short declarative sentences; concrete detail — airport codes, counts, dates — instead of adjectives. State the limit in the same breath as the capability. Aerion is a personal record, not a travel agency: it collects, remembers and asks; it does not sell, predict or book.

## Product thesis

Airline-trip tools (Flighty, 飞常准, 航旅纵横) chiefly solve travel operations: departure and arrival, disruptions and trip convenience. Aerion is not attempting to compete on live tracking without a licensed reliable feed. It serves aviation enthusiasts after and between journeys: build a durable, user-owned history, visualize the world flown, collect aircraft and airlines, surface evidence-driven goals, and publish an intentionally small personal identity card. Repeat value comes from the personal data and missions, not proprietary flight status.

Visual direction: the homepage palette and typography (off-white `#f6f6f2`, pine `#24564b`, serif headings, thin borders, a 1160px content width and restrained data visualisation). The reference was read locally; no homepage files or personal travel data were copied.

## Modules
- core.mjs: pure validation facade over `schema.mjs`, canonical schema v2, CSV parsing, identity-aware reconciliation (`mergeFlights`), distance, antimeridian projection segments, statistics, mission evaluation, public-data allow-list, and shared entity helpers (`isConfirmed`, `airlineCodesOf`, `aircraftOf`, `equipmentChanged`, `matchesEntity`) so the catalogue, atlas and detail views use one definition.
- schema.mjs / schema-data.mjs: generic runtime for `schema/archive.json`, generated validators and forward migrations shared with `server/schema_runtime.py`, plus merge/audit primitives (`mergeFlight`, `applyUserEdit`, `auditEntry`).
- app.mjs: browser interactions, state storage, filters, preview-first import with explicit mapping, text-safe SVG/DOM rendering.
- atlas.mjs: pure atlas projection, layer and status mapping, antimeridian-safe path building, camera zoom/pan/restore, route aggregation and airport clustering. `app.mjs` only renders its output; the 5k-leg budget and keyboard/list equivalence are tested in `test/atlas.test.mjs`.
- import.mjs: adapter registry (`aerion-v2`, `aerion-v1`, `openflights`, `generic-profile`), alias/Chinese header resolution, explicit mapping, dry-run planning, apply and downloadable import reports.
- taxonomy.mjs / taxonomy-data.mjs: versioned aircraft and airline dataset (`data/taxonomy.json`), entity lookups and the four-state resolver; generated file checked by `npm run taxonomy:check`.
- discovery.mjs: deterministic completion, family rollup, gap, first, passport and rarity functions, each stamped with `taxonomyVersion` and an explicit denominator.
- profile.mjs / profile-schema.mjs: `ProfileSnapshot` builder, declarative allow-list, SHA-256 content signature, strict validator, publish freeze and revocation. Contract version 3 adds `coverage` (airlines, aircraft variants and families seen against taxonomy denominators) so the public page can show breadth without exposing a route or date. `profile-schema.mjs` has no domain imports so the widget can validate without loading the ledger.
- widget.mjs: reads a separately published aggregate file, validates before display, no private data access.
- mission.mjs: offline rule-based execution over explicit backup, optional interval mode, exclusive lock, atomic replacement. Evidence is reproducible and bounded; goal evaluation is deterministic, not LLM inference.
- scripts/data.mjs, scripts/airports.mjs, scripts/lib/*: source-manifest verifier, freshness/attribution generators, OurAirports diff and removal guard, and the manifest-derived coverage parser shared by the registry and the service.
- scripts/wikidata.mjs, scripts/lib/entities.mjs: pinned Wikidata query runner, cached entity-pack builder, deterministic alias/identity output and the three-state equipment crosswalk (`mapped` / `ambiguous` / `unmapped`) used by later observed-route adapters. Family aggregates are never published as specific identities; they produce `family_only` with an explicit family QID. `data/entities/*` and `data/crosswalk/equipment.json` are generated; `npm run entities:check` prevents drift.
- scripts/observations.mjs, scripts/lib/observations.mjs: the BTS T-100 International Segment adapter. `observations:fetch` is the only network command; it caches the decompressed CSV with request metadata, refuses an unreviewed upstream revision, and `observations:build` writes deterministic monthly partitions. `observations:verify` checks every part hash, row shape, geography and count; `observations:check` validates the curated BTS-to-ICAO crosswalk against the current taxonomy. The pack is `OBSERVED`: a past month's executed segments, never a schedule.
- design/tokens.json, design/components.json: single sources for the token system and the component contract. `scripts/build-tokens.mjs` generates `src/tokens.css`; `src/gallery.mjs` renders the gallery from the contract. `scripts/a11y.mjs`, `scripts/visual.mjs` and `scripts/perf.mjs` are the CI quality gates.
- scripts: package-free build and local server, airport snapshot transformation.
- data: static polygons, versioned airport snapshot, pinned Wikidata entity packs, the equipment crosswalk and per-source manifests.

## Agent lifecycle
Goal category + threshold (or exact airport) -> read validated ledger -> compute unique counts -> compare threshold -> persist progress/evidence/status -> review. A later run can reopen a goal after edits/deletion. User-entered HTTPS evidence can be saved with pending/user-verified claims, never falsely marked automatically verified. No agent writes flight data, purchases anything, or speaks on behalf of a user.

## Research targets and observed evidence
A research brief can name a target aircraft, airline and cabin. The deterministic executor matches the aircraft and airline against the committed BTS T-100 month pack and attaches directional evidence to each candidate: origin → candidate airport, carrier, variant, month, performed departures, seats and passengers. The dossier states the pack scope (segments with a U.S. endpoint), the selected months and the historical semantics on every view. A target outside that coverage gets an explicit “未覆盖” result, never an extrapolated route. Cabin stays a personal target because the pack carries no cabin product. A post-flight review only succeeds when the ledger contains a confirmed leg, dated on or after the job was created, touching the selected airport, and matching the target aircraft and airline when set. This is the product’s core honesty loop: collect a real experience, then update the archive.

## Ledger semantics
A flight records `status` (`flown` / `scheduled` / `cancelled` / `diverted` / `unknown`), marketing and operating carriers separately, planned and actual aircraft, optional cabin/seat, a `source`, a monotonically increasing `revision`, and a bounded `mergeLog`. Status is never inferred from the date behind the user's back: editing the date only offers a default until the status control is touched. `flown` and `diverted` are “confirmed”; `unknown` remains visible and counts toward the archive but is shown as “待确认” and cannot confirm a research target. Airline experience counts both marketing and operating carriers, and the aircraft experienced is the actual type; a planned type is kept as booking context and a mismatch is labelled, not overwritten. Identity is `(date, from, to, marketingCarrier, flightNumber)`; without a flight number it falls back to `(date, from, to)`. Correcting the aircraft on re-import updates the same leg instead of duplicating it. Scheduled and cancelled legs remain visible in the ledger but are excluded from flown statistics, gaps, passport and the public profile; their map routes use a dashed style. `registration`, `seat` and `note` are private and never enter the aggregate export.

## Import semantics
CSV import never writes before showing a dry-run. The adapter registry recognizes Aerion v1/v2, OpenFlights-style and generic profile headers; aliases include Chinese column names, and unresolved headers can be mapped explicitly in the UI without code changes. The preview reports added, updated, duplicate and invalid counts, with the row, column and reason for every rejection. Apply is a single locked save: a failed save leaves the previous archive untouched. A report containing the source SHA-256, mapping and a five-row sample can be downloaded, and one click restores the pre-import snapshot. Re-importing the same file adds zero rows.

## Collection semantics
Completion is computed only against the stated denominator in `data/taxonomy.json`: in-service civil passenger variants and active scheduled passenger airlines. Every entity has one of four states. `flown` means the ledger records it; `missing` means it belongs to the denominator but is not recorded; `unknown` means a ledger code is outside the current taxonomy version; `excluded` means it is intentionally out of scope and always carries a reason. Excluded entities never appear as missing, and unknown codes are listed rather than dropped. Across the catalogue, a card separates confirmed legs from legs still marked `unknown`, so importing an archive without statuses does not silently claim the experience. Airline counts and states include both marketing and operating carriers. The taxonomy version is visible in the catalogue, passport and exports. Rarity requires an explicit minimum sample; below it the result is `insufficient_sample`, never a global rarity claim.

## Coverage semantics
Coverage is a first-class, manifest-derived surface. Each bundled dataset declares its region and capabilities in `data/sources/<id>.json`; `GET /api/coverage` fills a region × {entities, observed, scheduled, price} matrix. A cell is exactly one of `covered` (a dataset backs it), `unknown` (the dataset exists but the capability is unconfirmed) or `not_covered` (no dataset). There is no silent fourth state and no inference from an unrelated dataset. Removing a manifest flips its cells to `not_covered` without code changes. The UI renders the same matrix as a table with an explicit legend, so `unknown` and `not_covered` are visibly different, and adds summary metrics, a per-capability meter and a dataset ledger with version, row count, last-success timestamp and licence. The coverage surface never claims that a route, schedule or fare is available, and the declared-coverage ratio is not presented as data completeness.

The BTS T-100 pack backs exactly the `observed` cell for the United States. `GET /api/observations/months` lists the 12 committed months; `GET /api/observations?month=YYYY-MM` returns a filtered, bounded page plus totals over the whole filtered set. The page shows the month on every row, labels the data as observed, preserves unknown equipment as `unknown_equipment` with the raw BTS code and description, and never turns a past segment into a current schedule or bookable flight.

## Public snapshot
The public profile is a DTO, not a view over the ledger. `SNAPSHOT_FIELDS` in `src/profile-schema.mjs` is the single allow-list: `snapshotVersion`, `kind`, `generatedAt`, `taxonomyVersion`, `aggregates`, `coverage`, `airlines`, `aircraft`, `revokedAt` and `signature`. Anything else is rejected. `coverage` is an object of `{seen, total}` entries for `airlines`, `aircraft` and `families`; the validator rejects a missing key, a non-integer, or `seen > total`. The signature is a synchronous SHA-256 content hash over the canonical allow-listed payload, so preview, publish and widget can verify the same bytes in Node and the browser. Publishing freezes the object; revoking stamps `revokedAt` and re-signs, and the widget refuses a revoked snapshot with a clear message. A shape change must bump `SNAPSHOT_VERSION`; old versions are rejected rather than coerced.

Two publishing paths are deliberately distinct. “导出 JSON” always works, including in the static build, and leaves hosting to the user. “发布到本地服务” writes the same snapshot into SQLite and serves it at `GET /profile.json`; `POST /api/profile/publish` re-validates everything and a revoke is another signed publish. Nothing is republished automatically when the ledger changes.

## Privacy model
Local-first, no telemetry and no runtime call to paid API. Storage write failures reported; malformed persisted snapshots remain untouched. JSON restore is replacement and requires confirmation. Public export is a separate whitelist, not redaction of raw ledger. No user data is bundled; demo is expressly fictional.

## Upgrade path
1. Expand curated airline and aircraft registries, source entity data and resolve aliases. Global IATA airport catalogue already bundled.
2. IndexedDB migration and multi-tab concurrency handling, audit events and stable identity across imports.
3. Local model or user-provided compliant inference adapter, restricted tool permissions, retry/timeout policy and evaluation datasets, managed scheduler with stale-lock recovery and checkpoints.
4. Optional self-hosted encrypted accounts and synchronization.
5. Promote `v1.1.0-beta.1` to a stable release only after two independent reviewers complete the evidence precision and inter-annotator agreement admission, the production security review closes issue #4, and cross-browser/device and load tests are recorded. The beta already gates accessibility, visual, performance, data freshness, container readiness and restore drills in CI; see `docs/plan/release-report.md`.

## Competitive evidence (reviewed 2026-12-10)

- [Flighty official site](https://flighty.com/): live alerts, disruption handling and passport. Aerion does not claim a data-speed advantage.
- [FlightConnections](https://www.flightconnections.com/): network and commercial route filtering. Aerion uses open airport geometry without pretending to know scheduled connections.
- The distinct loop is **ledger → aircraft family / annual passport → geographic collection gap → durable mission → source evidence → future ledger update**. The hypothesis should be verified with actual enthusiasts; this is not a proven market moat.
