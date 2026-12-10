# M1 — Deterministic core

Outcome: a real logbook, real import, a real map, a real collection, and real discovery. No agent yet. This milestone must be independently useful; if M3 were cancelled, M1 would still ship.

## AER-010 · Flight ledger v2: status, carrier split, planned vs actual
<!-- meta
milestone: M1
labels: type/feature, area/ledger, P0
deps: AER-004
pr: 5
-->

### Context

A flight record has nine fields (`src/core.mjs:2`). It cannot express whether a leg was flown or only planned, whether the marketing carrier differs from the operator, whether the aircraft was the one scheduled, or which cabin was experienced. Deduplication keys on `aircraft` too (`src/core.mjs:16`), so correcting a type creates a duplicate leg.

### Scope

Record v2:

```jsonc
{
  "id": "uuid",
  "date": "2026-03-14",
  "status": "flown | scheduled | cancelled | diverted | unknown",
  "from": "PVG",
  "to": "LAX",
  "marketingCarrier": "MU",
  "operatingCarrier": "MU",
  "flightNumber": "MU583",
  "aircraftPlanned": "A359",
  "aircraftActual": "A359",
  "registration": null,
  "cabin": "F | J | W | Y | null",
  "seat": null,
  "source": { "kind": "user | import | evidence", "ref": "import:batch-7" },
  "note": "",
  "revision": 1,
  "createdAt": "…",
  "updatedAt": "…"
}
```

- Identity for reconciliation: `(date, from, to, marketingCarrier, flightNumber)` when `flightNumber` exists, else `(date, from, to)`.
- Merge precedence: `actual` over `planned`, non-empty over empty, later user edit over import, and every merge appends to a `mergeLog`.
- `registration`, `seat`, `note` are private: never in the public export.

### Out of scope

- PNR or boarding-pass parsing.
- Automatic evidence matching between a scheduled flight and an observed record; that is AER-032.

### Acceptance criteria

- [ ] Re-importing the same leg with a corrected aircraft updates one record instead of adding a second.
- [ ] A `scheduled` leg is visually and semantically distinct everywhere it appears.
- [ ] `cabin` and `seat` are optional and never block an import.
- [ ] Every mutation increments `revision` and writes an audit entry.
- [ ] Private fields are absent from `publicProfile` output by construction.
- [ ] v1 records migrate without loss; `airline` maps to both carrier fields, `aircraft` maps to `aircraftActual`, and a past date defaults to `flown`.

### Test plan

- Reconciliation matrix: identical, aircraft-changed, carrier-changed, number-changed, date-changed.
- Round-trip: v1 → v2 → export → import → identical normalised ledger.
- Privacy: marker strings in every private field must not appear in the export.

### Risks and rollback

Schema churn breaks user archives. Mitigation: AER-004 lands first, migration is tested against 50k rows, and the old reader stays for one release.

---

## AER-011 · Import and export v2: mapping, dry-run, transaction, rollback
<!-- meta
milestone: M1
labels: type/feature, area/ledger, P0
deps: AER-010
pr: 6
-->

### Context

`parseCSV` requires `date,from,to` and rejects unknown columns (`src/core.mjs:22-30`). There is no mapping, no dry-run diff, and the merge happens in memory before a single save, so a failure can leave the UI and the ledger disagreeing.

### Scope

- Adapter registry with a common interface: `detect(headers)`, `map(row, context)`, `version`.
- Adapters: `aerion-v1`, `aerion-v2`, `openflights`, `generic-profile` (date / from / to / carrier / flight / aircraft aliases).
- Dry-run returns `{ accepted, duplicates, conflicts, invalid[], warnings[] }` before any write.
- Apply is one transaction: either the whole batch lands or none does.
- Rollback to the pre-import revision in one action.
- Report is downloadable and cites the source file hash.
- 10k rows must parse and validate within the budget agreed in AER-042.

### Out of scope

- BCBP / PDF / email parsing.
- Fuzzy airport matching beyond a reviewed alias table.

### Acceptance criteria

- [ ] A CSV with different column names imports via an explicit mapping without code changes.
- [ ] Dry-run counts equal the applied counts.
- [ ] A forced mid-apply failure leaves the ledger byte-identical to before.
- [ ] Rollback restores the exact prior revision.
- [ ] Invalid rows are reported with row number, column, and reason; zero silent drops.
- [ ] The same file imported twice adds zero rows.
- [ ] 10k-row fixture completes within budget and is asserted in CI.

### Test plan

- Golden fixtures per adapter, including: BOM, CRLF, quoted commas, Chinese headers, duplicate ids, invalid airport, unknown status.
- Fault injection between validation and commit.

### Risks and rollback

Mapping errors can corrupt data. Mitigation: dry-run is mandatory, the report shows a 5-row sample, and rollback is one click.

---

## AER-012 · Atlas v1: layers, list equivalence, camera, 5k performance
<!-- meta
milestone: M1
labels: type/feature, area/atlas, area/ui, P0
deps: AER-003, AER-005
pr: 7
-->

### Context

The atlas is an SVG with a static projection (`src/index.html:9`, `src/core.mjs:35-39`). There are no layers, no clustering, no selection model, no keyboard route into the map, and no evidence it holds 5k flights at 60fps.

### Scope

- Layer semantics: `flown` solid, `planned` dashed, `historical` grey dots, `verified` teal, `research` copper — colour never the only encoding.
- Map engine chosen by AER-003 (MapLibre + PMTiles expected; the ADR may choose otherwise).
- Selection model shared with a list view: selecting a row highlights the route and vice versa.
- A keyboard-navigable list equivalent that carries the same information as the map.
- Camera state (center, zoom, layer set, filters) restored across reloads.
- Clustering above a density threshold; no per-frame DOM writes.
- Antimeridian correctness preserved from `src/core.mjs:35-39`.

### Out of scope

- 3D globe.
- ADS-B actual tracks; the map shows great-circle estimates and says so.
- Real-time positions.

### Acceptance criteria

- [ ] 5k flights render and pan at the target frame budget on the reference machine.
- [ ] The list view exposes every route in the current view, with the same filters.
- [ ] A keyboard-only user can select a route, open its detail, and read its evidence.
- [ ] A route crossing the antimeridian renders as one continuous path, not a wrap artefact.
- [ ] Reload restores camera and filters.
- [ ] The "great-circle estimate, not a track" notice is present and testable.

### Test plan

- Performance harness with 5k synthetic legs and a recorded budget.
- Antimeridian cases: PVG–LAX, NRT–SFO, SYD–SCL.
- keyboard-only Playwright journey.
- Colour-blind simulation screenshot check.

### Risks and rollback

Map engine migration is the riskiest frontend change. Mitigation: ADR-0001 spike precedes it, and the SVG path stays behind a feature flag for one release.

---

## AER-013 · Collection taxonomy v1: versioned entities and four states
<!-- meta
milestone: M1
labels: type/feature, area/collection, P0
deps: AER-004
pr: 8
-->

### Context

Aircraft, airlines, and families are hardcoded literals (`src/discovery.mjs:2-7`), and the file itself says it is illustrative. "Completion" therefore has no denominator and no scope, so the number is not meaningful.

### Scope

- Entity tables with stable IDs and version:
  - `aircraft_variant`: ICAO code, IATA code, manufacturer, family, variant name, in-service flag.
  - `airline`: IATA, ICAO, name, country, active flag.
  - `airport`: IATA, ICAO, name, country, type, coordinates.
- `taxonomyVersion` stamped on every derived view.
- Explicit scope: e.g. "civil passenger variants in service", with exclusions listed.
- Four states per entity: `flown`, `missing`, `unknown`, `excluded`; `excluded` requires a reason and is user-visible.
- Completion is computed against the stated denominator only.

### Out of scope

- Airframe-level registry (registration → airframe history).
- Photographic assets.

### Acceptance criteria

- [ ] The count of "all variants" is derived from the dataset, not a literal.
- [ ] Changing `taxonomyVersion` is visible in the UI and in exports.
- [ ] An entity that is out of scope is `excluded`, never silently `missing`.
- [ ] A user can see why a variant is considered missing.
- [ ] The old 28/26 literals are removed or generated from the dataset.

### Test plan

- Fixture taxonomy with a deliberate gap; assert completion arithmetic.
- Migration: existing ledger codes resolve to the new entity IDs; unresolved codes are listed, not dropped.

### Risks and rollback

A taxonomy is a long-lived asset; a bad classification is expensive. Mitigation: version it, allow `excluded` with a reason, and never delete a version. Rollback: pin the previous version.

---

## AER-014 · Deterministic discovery: gaps, firsts, completion, passport, rarity
<!-- meta
milestone: M1
labels: type/feature, area/collection, P0
deps: AER-013
pr: 8
-->

### Context

Discovery is "unvisited airport within a radius, sorted by distance" (`src/discovery.mjs:9-14`). `aircraft` and `notes` are accepted by the form but ignored (`server/service.py:174`). This is the part of the product that must work without any agent.

### Scope

- `gaps`: unflown variants and carriers reachable inside a covered fan, with an explicit reason.
- `firsts`: first widebody, first four-engine, first new country, first new manufacturer.
- `completion`: per family and overall, against `taxonomyVersion`, with the denominator shown.
- `passport`: per-year flights, km, countries, new types, longest leg.
- `rarity`: only with an explicit denominator and a minimum sample. Below the minimum the result is `insufficient_sample`, never "rare".
- Every result is pure, deterministic, and unit-tested.

### Out of scope

- Any LLM or network call.
- Route-level recommendations; that requires M2 data and M3 planning.

### Acceptance criteria

- [ ] Each insight names its denominator and taxonomy version.
- [ ] `insufficient_sample` is a first-class state in the UI.
- [ ] No insight calls a route "rare" when the sample is below the threshold.
- [ ] The same ledger and taxonomy always produce byte-identical output.
- [ ] The form no longer accepts inputs that are ignored.

### Test plan

- Property test: invariant "sum of per-family counted ≤ total variants".
- Boundary fixtures for the rarity threshold.
- Snapshot tests for the passport.

### Risks and rollback

Rarity invites false claims. Mitigation: the threshold is a config value, the state is explicit, and the copy never says "globally rare".

---

## AER-015 · Public profile v1: snapshot DTO, preview equals publish, revocation
<!-- meta
milestone: M1
labels: type/feature, area/privacy, P0
deps: AER-013
pr: 9
-->

### Context

`publicProfile` emits aggregate counts (`src/core.mjs:45`), which is a good allow-list, but there is no snapshot version, no revocation, and preview is a separate hand-built view (`src/workspace.mjs:112-117`). Preview and publish can drift.

### Scope

- `ProfileSnapshot` DTO: `snapshotVersion`, `generatedAt`, `taxonomyVersion`, `aggregates`, `revokedAt`, `signature` (content hash).
- Preview renders from the same DTO the publish step serialises.
- Publish writes an immutable snapshot; revoke stamps `revokedAt` and the widget refuses it.
- Widget validates the DTO schema before rendering.
- Explicit list of allowed fields, checked in a test.

### Out of scope

- Hosted public pages, OG images, custom slugs.
- Social features.

### Acceptance criteria

- [ ] Preview and published output are the same bytes for the same DTO.
- [ ] A revoked snapshot is rejected by the widget with a clear message.
- [ ] Private markers in `note`, `seat`, `registration`, dates, routes, and flight numbers never appear.
- [ ] A schema change produces a new `snapshotVersion`.
- [ ] The allow-list is one declarative object, not scattered field picks.

### Test plan

- Privacy fuzz: fill every private field with a unique marker; assert absence in output and in the rendered widget.
- Revocation test: publish, revoke, load widget, expect refusal.

### Risks and rollback

A leak here is unrecoverable. Mitigation: allow-list, immutable snapshots, revocation, and a privacy test that runs on every PR.
