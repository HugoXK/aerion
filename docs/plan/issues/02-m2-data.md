# M2 — Open aviation data

Outcome: Aerion can answer a bounded set of route questions from public data, and it can say precisely which questions it cannot answer. Every dataset is versioned, licensed, checksummed, and attributed.

Read `docs/DATA_FEASIBILITY.md` first. The central constraint is that all operational data is **anchor-based** (US-touching, Taiwan-touching, HK, Korea). There is no global route–aircraft source.

## AER-020 · Source registry, manifests, provenance, freshness telemetry
<!-- meta
milestone: M2
labels: type/data, area/data, P0
deps: AER-004
pr: 10
-->

### Context

`data/airports.metadata.json` is the only provenance record in the repo, and it is excellent. There is no general mechanism, so a second dataset would invent its own conventions.

### Scope

- `data/sources/<id>.json` manifest schema: `sourceUrl`, `licence`, `licenceUrl`, `attribution`, `granularity`, `anchor`, `semantics`, `latestAvailable`, `retrievedAt`, `contentSha256`, `rowCount`, `parseFailureRate`, `lastSuccessAt`, `refreshCadence`, `redistribution`.
- `ATTRIBUTION.md` generated from manifests.
- `npm run data:verify`: validates every dataset against its manifest and checks checksums.
- Weekly freshness report: stale dataset, parse failure above threshold, missing attribution.
- Every derived record carries `datasetId`, `datasetVersion`, `contentSha256`.

### Out of scope

- Fetching anything. This issue is the contract and the verifier.

### Acceptance criteria

- [ ] Adding a new source requires only a manifest and an adapter, no pipeline change.
- [ ] `data:verify` fails on a checksum mismatch and on a missing licence.
- [ ] The freshness report lists `lastSuccessAt` per source.
- [ ] Attribution is generated, not hand-maintained.

### Test plan

- Fixture manifests: valid, missing licence, checksum mismatch, stale `latestAvailable`.
- Report snapshot test.

### Risks and rollback

Manifests drift from reality. Mitigation: `data:verify` runs in CI and weekly.

---

## AER-021 · OurAirports ingestion hardening
<!-- meta
milestone: M2
labels: type/data, area/data, P0
deps: AER-020
pr: 10
-->

### Context

`scripts/airports.mjs` transforms the raw CSV and writes 9,054 entries with a metadata record. It rejects snapshots below 1,000 codes. It does not diff, does not report coverage, and does not protect a ledger that references a code that disappeared.

### Scope

- Incremental diff: added, removed, changed coordinates, changed type.
- Coverage report: counts by type, by country, top missing regions.
- Removal safety: an airport referenced by a flight is never silently dropped; it is flagged and recoverable.
- Retain ICAO and municipality where available.
- Golden test against a fixed snapshot.

### Out of scope

- Runways and navaids.
- Non-IATA aerodromes.

### Acceptance criteria

- [ ] Diff report is produced on every update and attached to the data PR.
- [ ] A removed code referenced by the ledger triggers a visible recovery path.
- [ ] Coverage report states explicitly that this is IATA-coded, non-closed airports only.
- [ ] Re-running on the same CSV is a no-op.

### Test plan

- Fixture: same CSV twice (no-op), one removed code (flagged), one coordinate change (reported).

### Risks and rollback

A bad upstream snapshot can delete codes. Mitigation: the <1,000 guard already exists; add a relative-change guard (e.g. reject >10% removal without an explicit flag).

---

## AER-022 · Coverage matrix service and UI
<!-- meta
milestone: M2
labels: type/feature, area/data, area/ui, P0
deps: AER-020
pr: 10
-->

### Context

Coverage is implicit in a filter (`server/service.py:240`). Neither the user nor the planner can see what the system actually knows. `docs/DATA_FEASIBILITY.md` §4 defines the matrix; it must become a real product surface.

### Scope

- Derive the matrix from manifests and dataset statistics: region × {entities, observed, scheduled, price}.
- `GET /api/coverage` returns counts, `lastUpdated`, and a machine-readable capability code per cell.
- A page (`#/coverage`) renders the matrix with an explicit legend and no false precision.
- The planner consumes the same API (AER-031); no duplicated truth.

### Out of scope

- Real-time coverage probing.
- Any claim of coverage without a dataset behind it.

### Acceptance criteria

- [ ] Every cell resolves to a dataset or to `not_covered`, with no third state.
- [ ] The UI distinguishes `not_covered` from `unknown`.
- [ ] Removing a dataset flips its cells without code changes.
- [ ] The matrix is keyboard-readable and has a table equivalent.

### Test plan

- Fixture with two datasets; assert cell codes.
- Snapshot of the rendered matrix.

### Risks and rollback

A coverage UI can imply more than it knows. Mitigation: one code per cell, legend enforced by type, and a test that no cell renders without a code.

---

## AER-023 · Wikidata entity pack and aliases
<!-- meta
milestone: M2
labels: type/data, area/data, P0
deps: AER-020
pr: 11
-->

### Context

Entities are literals (`src/discovery.mjs:2-7`). There is no canonical airline or manufacturer identity, no Chinese aliases, and no relation between a family and its variants that survives a version bump.

### Scope

- Pinned SPARQL queries (or a dump extract) producing: airlines with IATA/ICAO/country, manufacturers, aircraft families and variants, airports with cross-references.
- Chinese and English aliases.
- Pinned query text and result hash stored in the manifest; the dataset is reproducible offline from the cached result.
- Entity resolution report against the existing ledger codes.

### Out of scope

- Live SPARQL at request time.
- Wikipedia article text; structured data only.

### Acceptance criteria

- [ ] The same query and hash reproduce the dataset byte-for-byte.
- [ ] Unresolved ledger codes are listed, not dropped.
- [ ] Every entity has at least one alias in each supported language.
- [ ] Licence and attribution are in the manifest and `ATTRIBUTION.md`.

### Test plan

- Reproducibility: re-run the extract from the cached response, compare hashes.
- Resolution fixture: known codes resolve, unknown codes are reported.

### Risks and rollback

Wikidata is editable. Mitigation: pin the dataset version, never query live, and keep the hash.

---

## AER-024 · Equipment code crosswalk and resolution report
<!-- meta
milestone: M2
labels: type/data, area/data, P0
deps: AER-023
pr: 11
-->

### Context

BTS uses its own `AircraftType` / `AircraftConfig` codes; IATA uses three-letter codes; ICAO uses four-letter designators; manufacturers use marketing variant names. `ObservedRoute.aircraftVariantId` is therefore an entity-resolution task, not a field. Getting it wrong produces evidence that looks correct and is not.

### Scope

- Crosswalk table: `bts_aircraft_type` ↔ `iata` ↔ `icao_8643` ↔ `aerion_variant_id`.
- Resolution report: mapped, ambiguous, unmapped counts; the top unmapped codes with sample volumes.
- Ambiguous mappings are marked `ambiguous`, never guessed.
- Unmapped codes are preserved raw and surfaced as `unknown_equipment`.

### Out of scope

- Airframe-level (registration) resolution.
- Military or discontinued types.

### Acceptance criteria

- [ ] Every BTS code used by the T-100 extract is either mapped, ambiguous, or explicitly unmapped.
- [ ] The report is regenerated on every dataset update and attached to the PR.
- [ ] No code is silently coerced to a nearby variant.
- [ ] Coverage of mapping is a published percentage, not an assumption.

### Test plan

- Unit tests for: exact match, alias match, ambiguous pair, unknown code.
- Assert that an ambiguous code never yields a concrete `aircraftVariantId`.

### Risks and rollback

A wrong crosswalk silently corrupts research. Mitigation: the three-way state, the report, and a rule that ambiguity blocks `verified` status.

---

## AER-025 · BTS T-100 observed-route adapter
<!-- meta
milestone: M2
labels: type/data, area/data, P0
deps: AER-024
pr: 12
-->

### Context

BTS T-100 International Segment is the strongest free operational dataset: monthly, 43 fields, carrier, origin, destination, aircraft type and configuration, departures performed, seats, passengers, class, distance. It is US-anchored: routes with both endpoints outside the US are excluded by the publisher.

### Scope

- Ingest one month at a time; immutable dataset version.
- Record type:

```jsonc
{
  "operatingCarrier": "MU",
  "origin": "PVG",
  "destination": "LAX",
  "aircraftTypeRaw": "…",
  "aircraftConfigRaw": "…",
  "aircraftVariantId": "A359 | null",
  "observationMonth": "2026-08",
  "departuresPerformed": 31,
  "departuresScheduled": 31,
  "seats": 9000,
  "passengers": 8100,
  "serviceClass": "…",
  "distanceKm": 10400,
  "datasetId": "bts_t100_intl",
  "datasetVersion": "2026-08",
  "contentSha256": "…"
}
```

- Query API: by carrier, by route, by month, by variant.
- Assert the foreign-to-foreign exclusion in tests.

### Out of scope

- Treating observations as schedules or as availability.
- Predicting future equipment.

### Acceptance criteria

- [ ] Re-ingesting the same month is a no-op.
- [ ] A route with both endpoints outside the US is absent, and a test asserts it.
- [ ] Every observation carries month, dataset version, and hash.
- [ ] Unmapped equipment is `unknown_equipment`, not dropped.
- [ ] The UI always shows the observation month next to the fact.

### Test plan

- Fixture month with known US-touching and non-US routes.
- Idempotency test.
- Query tests: route, carrier, month.

### Risks and rollback

Users may read a past observation as current reality. Mitigation: month is mandatory in the API and the UI; copy says "observed in", never "operates now".

---

## AER-026 · Taiwan CAA schedule adapter (validity windows)
<!-- meta
milestone: M2
labels: type/data, area/data, P0
deps: AER-024
pr: 13
-->

### Context

The Taiwan CAA «國際及兩岸定期班表» dataset provides airline, flight number, codeshare, airports, schedule start/end, weekday, and aircraft type, updated monthly. It is the clearest free `SCHEDULED` source for the target user's region, and it is Taiwan-anchored.

### Scope

- Ingest the CSV; parse the file's own date and compare it with the portal metadata.
- Record type:

```jsonc
{
  "marketingCarrier": "BR",
  "flightNumber": "BR712",
  "codeshare": "…",
  "origin": "TPE",
  "destination": "PVG",
  "scheduleStart": "2026-10-25",
  "scheduleEnd": "2027-03-27",
  "weekdays": [1,2,3,4,5,6,7],
  "aircraftTypeRaw": "…",
  "aircraftVariantId": "… | null",
  "datasetId": "tw_caa_schedule",
  "datasetVersion": "2026-12",
  "contentSha256": "…"
}
```

- A window is `current` only inside `[scheduleStart, scheduleEnd]`; expired windows are retained historically, never shown as current.
- Portal-metadata drift is reported, not hidden.

### Out of scope

- Real-time status or delays.
- Mainland domestic schedules.

### Acceptance criteria

- [ ] An expired window is never labelled current.
- [ ] The file's internal date is recorded and compared; a mismatch fails `data:verify`.
- [ ] Weekday semantics are explicit and tested (e.g. day 7 = Sunday).
- [ ] The dataset is reproducible from the cached file and hash.

### Test plan

- Fixture with an in-window, an out-of-window, and a cross-strait row.
- Date-drift fixture.

### Risks and rollback

Schedule data changes weekly. Mitigation: validity windows are first-class, and the UI shows the window, not "now".
