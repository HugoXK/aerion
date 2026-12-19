# Data policy

Status: current for `v1.1.0-beta.1`. Precedence: [plan/README.md](plan/README.md#0-precedence).

| Dataset | Source | Status |
|---|---|---|
| World polygons | Natural Earth / world.geo.json, as derived in the existing HugoXK homepage countries-geo.js | Reused polygons only; no personal travel data. Natural Earth public domain: https://www.naturalearthdata.com/about/terms-of-use/. Manifest: data/sources/natural-earth-world.json. |
| Airports | OurAirports official CSV | 9,054 unique IATA-coded non-closed entries; checksum and transformation in data/airports.metadata.json. |
| Airport source | https://ourairports.com/data/ | Public domain, no accuracy warranty; snapshot downloaded 2026-12-10. Manifest: data/sources/ourairports.json. |
| Aircraft/airline taxonomy | Aerion curated dataset | CC0-1.0; in-service passenger variants and active scheduled passenger airlines. Manifest: data/sources/aerion-taxonomy.json. |
| Entity identities | Wikidata via the QLever Wikidata index | CC0-1.0; pinned SPARQL results for airlines, airports and aircraft labels/aliases, plus IATA/ICAO designators. Manifest: data/sources/wikidata.json. Never queried at request time. |
| Equipment crosswalk | Generated from the Aerion taxonomy and the Wikidata entity pack | CC0-1.0; one row per taxonomy variant with `mapped` / `ambiguous` / `unmapped`. Manifest: data/sources/equipment-crosswalk.json. |
| Passenger library | Wikidata via the OpenLink Wikidata mirror | CC0-1.0; pinned SPARQL results for every airliner type and every airline with an IATA designator, read by a versioned passenger rule. Manifest: data/sources/library.json. Never queried at request time. |
| Observed international segments | U.S. Bureau of Transportation Statistics, T-100 International Segment | Public domain (U.S. Government work); 12 monthly partitions (2025-10 … 2026-09), route-month observations with at least one U.S. endpoint. Manifest: data/sources/bts-t100-intl.json. |
| Flight ledger | User entry or user-owned CSV | Never sent to external services. |
| Aircraft/airline | User-entered codes plus curated common model/airline labels | No logos, fleet photos or unlicensed scraped flight history. |

Every bundled dataset has a manifest in `data/sources/`. `npm run data:verify` validates fields and checksums; `npm run data:check` also fails when `ATTRIBUTION.md` drifts; `npm run data:attribution` regenerates the attribution file; `npm run data:report` prints `lastSuccessAt`, cadence, age and a stale flag per source. The weekly workflow runs the same checks. No script fetches data automatically: a human downloads or reviews the source, then commits the result.

Download airports.csv from OurAirports, then run `npm run airports -- /path/to/airports.csv` (Python 3 required). The command prints added, removed, changed and coverage counts, retains ICAO and municipality where available, and writes source timestamp/hash and dataset provenance automatically. A removal above 10% is refused unless `--allow-large-removal` is explicit. A removed code still referenced by the ledger is retained in `data/airports.retired.json` and remains loadable; `npm run airports:restore` merges it back after review. Re-running the same CSV is a no-op. The transformed data excludes missing IATA codes and closed airports and retains the first record for duplicate IATA codes. This is not a complete directory of all aerodromes. The script rejects snapshots with fewer than 1000 valid airport codes.

The coverage matrix is generated from the same manifests. A matrix cell is `covered`, `unknown` or `not_covered`; `unknown` is not a synonym for missing data and `not_covered` is never filled with an estimate. `GET /api/coverage` is the only source of the matrix; the UI does not duplicate it.

Entity identity is also pinned. `data/entities/query/*.rq` contains the exact SPARQL text; `npm run entities:fetch` is the only network command, and its output is committed under `data/entities/raw/`. Eight pinned queries cover airlines, airline aliases, the manufacturer-based aircraft extract, taxonomy variant labels, variant aliases, aircraft aliases, airports and airport aliases. The QLever index exceeds its 30 s limit on the label/alias UNION, so variant labels and variant aliases are two separate queries generated from the same `VALUES ?match` vocabulary; splitting them keeps each query fast without changing what is matched. The source manifest pins a SHA-256 for every query and cached result. Each cache file has a `<name>.meta.json` sidecar written only by `entities:fetch`; it binds the query hash, row count, byte count and result hash at fetch time. `retrievedAt` and `lastSuccessAt` in both generated manifests are derived from the newest sidecar timestamp rather than typed by hand, so a partial refresh reports the real newest evidence and a stale cache cannot inherit a future date. `entities:build` refuses to run when a `.rq` file was edited after the fetch, so a query change can never inherit stale rows. `npm run entities:build` regenerates `data/entities/{airlines,aircraft,airports,index}.json` and `data/crosswalk/equipment.json`; `npm run entities:verify` checks the pinned hashes plus every generated output, and `npm run entities:check` fails on drift. Every published entity has English and Chinese labels. Wikidata aliases are kept where they exist; `data/entities/index.json` reports label coverage and extra-alias coverage separately instead of claiming every entity has a second name. A Wikidata match is an identity, not evidence of a flight, route, current fleet or schedule.

Great-circle distances use a spherical Earth radius of 6371 km. Paths are an estimate, not actual tracks or flight navigation instructions. External live data sources are out of scope unless their licensing and rate limits accommodate intended use; zero paid API is a hard constraint.

## Observed flights (BTS T-100)

`data/observations/bts-t100-intl/` is a partitioned observation pack. Each `YYYY-MM.json` file is one month of route segments that a carrier reported as performed, with `OBSERVED` semantics: it describes a past month, never a current schedule, a bookable flight or a claim that an aircraft still operates the route. Only segments with at least one endpoint in the United States are published by BTS; the adapter still rejects and counts foreign-to-foreign rows defensively. Rows with zero departures performed are reported segments without operations and are excluded rather than presented as flown.

The adapter is `scripts/observations.mjs`; the pure parsing and verification code is `scripts/lib/observations.mjs`. `npm run observations:fetch -- --latest 12` is the only network command. It re-reads the BTS form state before every POST, requests the 16 fields the pack needs, unzips the response, and caches the CSV under the git-ignored `data/observations/raw/<month>/` with a `meta.json` sidecar. The raw zip is not committed because BTS regenerates the archive; the SHA-256 of the decompressed CSV is the stable upstream identity. `npm run observations:build -- --all` rebuilds the pack deterministically; rebuilding an unchanged month is a byte-identical no-op. A later upstream revision is refused unless `--accept-revision` is explicit, so a changed month is always reviewed before it enters history.

Each part stores its month, column contract, carrier names, BTS type descriptions, exclusion counts, rollups and compact rows. The row does not repeat the month or an equipment-status string: the partition names the month, and a non-null `variantId` is the only way to claim mapped equipment. `distanceKm` is derived from the published miles at read time. `data/observations/bts-t100-intl/index.json` pins every part's SHA-256, row count and upstream CSV hash; the manifest pins the index hash and the aggregate row count.

BTS aircraft type codes are not ICAO designators. `data/crosswalk/bts-aircraft-types.json` is a versioned, human-reviewed interpretation of the pinned BTS descriptions. `mapped` means the description identifies exactly one ICAO 8643 designator; `ambiguous` keeps the candidate designators for a bundled label; `unclassified` records why a generic, waivered or unclear label cannot be resolved. `catalogue` marks whether the designator is included in `data/taxonomy.json`. An undecided observed code fails `observations:check`; it is never guessed. Unknown equipment stays in the pack with its raw BTS code and description and is surfaced as `unknown_equipment`.

The official BTS lookups for aircraft types, aircraft configuration and service class are pinned under `data/observations/lookup/` with their own index. `npm run observations:verify` checks the manifest, index, every part hash, row shape, counts, geography, derived distance, lookup descriptions and crosswalk decisions. `npm run observations:check` additionally checks the crosswalk against the current taxonomy. `npm run observations:report` prints per-month observations, carriers, routes, mapping coverage, departures, seats, passengers and fetch times.

## Experience-goal planner and offers

`server/goal_planner.py` reads only the pinned BTS T-100 observation pack (`data/observations/bts-t100-intl/`) for route-graph search: scheduled passenger rows are combined into itineraries up to the goal's connection limit, one observed month per itinerary, with each segment carrying its month, carrier, observed aircraft type, departures and seats. The observation pack is historical monthly evidence, not a live schedule; a date window only selects overlapping observed months, and a goal outside the pack returns no candidates rather than a guess. The planner applies hard constraints first (date coverage, avoided or non-preferred carriers, connection limit, budget, connection time) and returns `needs_verification` whenever a hard constraint cannot be decided from stored evidence. Because the pack has no clock times, connection time stays `unknown`; because no offer provider is configured, price and budget stay `unknown`. It returns the Pareto front (price, connections, observed departures, new-carrier preference) and a weighted ordering inside the front instead of one "best" itinerary. `#76` permanent memory supplies home airport, cabin, budget/currency, holiday window, connection time, carrier preference and trade-off weights; trip-scoped memory is ignored.

`server/offer_gateway.py` is the provider-neutral offer adapter over the existing `search_flight_offers` and `reprice_offer` contracts in `server/aviation_tools.py`; the product registers no provider. A search result is never shown as available: every quote is re-priced before display and carries `source`, `retrievedAt`, `expiresAt`/`validUntil` and availability; an expired or unavailable quote is not available, a missing provenance is refused, and a price change is returned as a new quote. The node exposes `POST /api/plan` for the local-data-only planner; per [ADR-0026](adr/0026-aviation-tool-gateway.md) no HTTP route invokes offer tools or can cause egress, so without a configured provider the route returns `offers.status = not_configured`, an empty offer list and local observation candidates only. The fixture provider used to test the adapter exists only in tests and the planner evaluation; no live schedules, prices, paid API or egress host were added.

## Entity registry packs

`data/registry/{aircraft,airlines,index}.json` are generated packs that extend the curated taxonomy with what the pinned BTS window proves, so a traveller who flew a type or carrier outside the curated core can collect it without the product asserting coverage nobody verified. The rule set is recorded in [ADR-0007](adr/0007-evidence-bounded-registry.md); `src/domain/registry.mjs` is the runtime contract.

An aircraft designator enters the denominator when the reviewed crosswalk maps its BTS code to exactly one ICAO 8643 designator, its observed average is at least 30 seats per departure, and that average does not exceed the largest seating certified in the type's standard exit arrangement. Every admitted designator needs a curated facts entry in `data/curation/aircraft-facts.json` with a sourced `maxSeats`; a designator that passes the rules without one fails the build, and a facts entry the evidence does not admit fails it too. An ambiguous BTS bundle, a generic label, an observation below the threshold and an observation above the certified capacity are published as named reference entries with their reason, never as counted types.

Every carrier code observed in scheduled passenger service (class F) enters the denominator. Its name is curated, or the pinned Wikidata label when the BTS-reported name resolves to exactly one entity that shares a significant word or number with it, or the BTS name verbatim; `nameSource` records which. `data/curation/airlines.json` holds display names, identity pointers (`iata`, `icao`, `entity`) and reporting-code merges (`sameAs`), each with a `basis`. Two entities that share a name are never collapsed, an uncorroborated pointer is refused unless `allowMismatch` carries a basis, and a merge into the curated core is refused. IATA, ICAO, BTS and reporting codes must each address exactly one entity; the build and the runtime both refuse a collision.

A carrier that operated inside the window and then ceased operating under its own name keeps its place in the denominator. `lifecycle` on its curation entry records `status: ceased`, the last `date` it operated under its own name, the successor code `into` when there is one, a `basis` and `sources`; the pack copies the fact, resolves `intoName` from the carrier it publishes under `into`, and sets `active: false` while `included` stays `true`. The build refuses a fact it cannot read — a status other than `ceased`, a date that is not a real calendar day, a missing basis, a source that is not an https URL, a successor the pack does not publish — and `validatePack` refuses such a pack at runtime, so the curated core stays in place instead of a surface printing a guess. A lifecycle fact changes a sentence and nothing else: a confirmed leg flown before that date lights the carrier exactly as before, every count and the denominator are unchanged, and only the reason of a carrier that is not lit says what happened. The same facts are generated into `src/lifecycle-data.mjs`, compared by `registry:check` like the packs, so the sentence shows under the curated core and in the asset catalogue too; `parseItinerary` takes them as `options.ceased` and warns about a pasted leg dated after the last day without changing it. Asiana Airlines (OZ) is the first: its last passenger flight under its own name landed on 2026-12-16 and its flights carry Korean Air (KE) numbers from 2026-12-17 ([ADR-0022](adr/0022-carrier-lifecycle.md)).

`npm run registry:build` regenerates the packs and `data/registry/index.json`, which pins 18 inputs with SHA-256, the window (2025-10 … 2026-09, class F) and both pack hashes; `npm run registry:check` fails on drift and runs in CI; `--report` prints every admission decision with its evidence. The current packs hold 47 aircraft types (43 in the denominator, 24 reference entries) and 136 carriers (135 in the denominator). The packs ship as `dist/data/registry/*.json`, are fetched on first use, are never precached by the service worker, and leave the curated core in place when a pack is missing or invalid. They are not activated by the app until a surface shows their scope and U.S.-endpoint bias. The OpenSky aircraft database was evaluated for this purpose and is not ingested: it has no seat configuration, no operating evidence, free-text operators and a CC BY-SA 4.0 licence.

## Passenger library

`data/library/passenger-library.json` is the passenger library: the civil airliner types and civil passenger airlines the pinned extract knows, and every type and operator the rule left out with the signal that left it out. The decision of record is [ADR-0009](adr/0009-library-collection-artwork.md) §11–§15; the rule is `scripts/lib/passenger.mjs` and the pure build is `scripts/lib/library.mjs`.

`data/library/query/*.rq` contains the exact SPARQL text and `npm run library:fetch` is the only network command; its output is committed under `data/library/raw/` with a `.meta.json` sidecar per result that binds the endpoint, the query hash, the fetch time, the row count and the result hash. The scope is the whole subclass tree of "airliner" with a label, and every airline with an IATA designator and a label. `npm run library:build` writes the pack and `data/sources/library.json`; `npm run library:verify` recomputes the query, cache and pack hashes; `npm run library:check` fails when the committed pack differs from a rebuild; `npm run library:report` prints the counts and the known gaps. The pack is data only: it is not copied into `dist/`, and no surface reads it yet.

The extract retrieved 2026-12-15 lists 985 aircraft types and 2,569 airlines, and leaves out 831 types (557 military, 85 freighter, 61 not built, 57 classes of airliner, 50 private, 21 special-purpose) and 212 airlines (195 cargo, 9 helicopter, 8 private) with a kind, a signal and a reason each; 5 airlines are out of scope for want of a valid IATA designator. The mirror publishes no dump date, so the pack's date is the retrieval day and nothing claims a newer one.

## Personal aviation memory

Personal aviation memory is traveller-owned data. It lives in the archive's
`memory` collection (schema v8) and therefore in the node's SQLite archive
storage only: there is no archive full-text index, graph database, embedding
service or model call, and no memory item is sent off the node by default (the
airport search uses a separate static `data/search-index.json`, not an archive
index). Every item records `kind`, `value`, `source` and `updatedAt`; the
fifteen kinds cover home airports, positioning range,
cabin/seat/alliance/carrier preferences, experienced and wished types and
cabins, budget, holidays, connection time, trade-offs and past research
(including whether its result was adopted). Each item is editable, exportable
as `aerion-memory-v1` and deletable; deletion removes it from the archive, node
snapshots (`GET /api/previous`) and the browser's `.previous` backup retain no
memory or entity facts, and no residual copy is kept apart from explicit
backups or exports the traveller makes or requests. Items are `permanent` by
default; an item imported with `scope: trip` is excluded from preferences, and
the API refuses a one-off trip request (`oneOff: true`) so a single trip never
becomes a permanent preference.

## Time-versioned entity facts

Entity facts are dated claims, not timeless attributes. A fact has an entity
(`airline`, `aircraft`, `airport`, `route` or `milestone`), a `field`, a
`value`, `validFrom`, an optional `validTo` and a `source`; `validTo` before
`validFrom` is rejected. Resolution at a date picks the latest `validFrom`
inside the window and returns `unknown` when no fact covers it, so a 2015 leg
resolves against the facts valid in 2015 and today's value never explains an
old flight.

Curated facts are pinned in `data/curation/temporal.json`
(`aerion-temporal-facts-v1`, version `2026.12.18`) with an HTTP(S) source and
basis per fact; `src/temporal-data.mjs` is the generated runtime mirror checked
by the test suite. The first facts record Asiana Airlines' cessation of
operating under its own name and its alliance exit, both valid from 2026-12-17.
Archive-specific `entityFacts` (schema v8) are added on top; an archive fact
wins a same-day tie on the same `validFrom` (curated facts come first, archive
facts after them). Facts are evidence only and do not change
collection denominators or the confirmed-experience rule. New collections over
these facts (maker, family, sub-type, individual aircraft, livery, alliance,
cabin product, airport experience, special route, milestone) record their
sample source and sample floor; rarity is reported as `not_assessed` when the
sample is below the floor or no dated fact resolves, and no share or rare label
is fabricated.


## Private artefact attachments

Private attachments reuse the existing `artifact` schema record and add no
collection, kind or field. The archive stores metadata only; the existing
`origin` field binds an attachment to its leg and media type as
`leg:<flightId>|<media-type>`. Image and PDF are the only kinds the attach UI
exposes; the product size limit remains a pending Owner decision and only the
schema `artifact.bytes.max` bound is enforced. In static and local modes the
bytes live in device-local IndexedDB keyed by artefact id and are verified
against `contentSha256` on every read; in a hosted workspace they live in the
tenant upload store and are never written to browser storage. The audit kinds
`artifact.add` and `artifact.delete` are additive enum values: an older build
ignores them on load, and no migration is needed for existing archives. The
export-with-files zip carries `manifest.json` (artefact id → file name →
sha256), `archive.json` (metadata only) and `artefacts/<id>.<ext>`; import
verifies hashes before restoring metadata and files.
