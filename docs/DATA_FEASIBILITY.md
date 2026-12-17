# Open data feasibility and coverage

Date: 2026-12-10 (T-100 status updated 2026-12-12)
Status: snapshot dated 2026-12-10 (the T-100 row was updated 2026-12-12); a feasibility assessment with one implemented source, the BTS T-100 observed pack (AER-025); other rows remain pre-ingestion. Precedence: [plan/README.md](plan/README.md#0-precedence).

## 0. Verification legend

| Mark | Meaning |
|---|---|
| **V** | Verified in this pass through the fetch tool against the provider's own page |
| **S** | Stated by the product brief; not independently verified here |
| **U** | Unknown / must be confirmed before any ingestion |

`docs/AUDIT.md` §0 records why some checks are `Blocked` (no shell network).

## 1. Source inventory

| Source | Licence | Granularity | Anchor | Latest known | Verify |
|---|---|---|---|---|---|
| OurAirports | Public domain | Airport, runway, coordinates | Global (airports) | Snapshot 2026-12-10 | **V** (`data/airports.metadata.json`) |
| Natural Earth | Public domain | Country polygons | Global (geometry) | Bundled | **V** (`docs/DATA.md:5`) |
| Wikidata | CC0 (structured data) | Entity graph, aliases, relations | Global (entities) | Live | **V** (scope known; query not run here) |
| OpenFlights routes | ODbL 1.0 + DbCL | Airline–airport pairs, equipment codes | Global (historical) | **Frozen June 2014** | **V** (`openflights.org/data`) |
| BTS T-100 International Segment | US Government open data | Carrier, origin, destination, aircraft type/config, departures performed, seats, passengers, class, distance, month | **US-touching only** | **September 2026**, monthly, 16 requested fields; 12 months ingested | **V** (transtats table page and committed pack) |
| BTS T-100 Segment (all carriers, D/I) | US Government open data | Same as above plus domestic | US | August 2026 | **V** (transtats table page) |
| BTS On-Time Performance | US Government open data | Flight-level, tail number, actual times | US domestic reporting carriers | Monthly | **S** |
| Taiwan CAA «國際及兩岸定期班表» (data.gov.tw 9973) | OGDL v1 | Airline, flight number, codeshare, airports, schedule start/end, weekday, aircraft type | **Taiwan-touching only** | Monthly | **V** (dataset page, all fields listed) |
| HKIA flight information (data.gov.hk) | Government open data | Airport flight movements | **HKG only** | Live | **S** |
| Incheon Airport API (data.go.kr 15140153) | Government open data, key required | Flight number, carrier, codeshare, aircraft, registration, times, status | **ICN only** | D−3 to D+6 | **S** (rate limit 500/day claimed) |
| Korea Airports Corp schedule API (data.go.kr 15158949) | Government open data, key required | Schedule | **14 Korean airports** | Live | **S** |
| CAAC statistics | Government publication | Industry totals, airport throughput, route appendix | China (aggregate) | Annual/monthly | **S** |
| adsb.lol historical | ODbL 1.0 | Per-aircraft daily traces: callsign, hex, type, position, altitude, squawk | Global, sparse | Daily GitHub releases | **V** (`adsb.lol/docs/open-data/historical`) |
| OpenSky | Mixed / permission | Trajectories, metadata, live | Global | Live | **S** (commercial terms differ) |
| Aviationstack / AeroDataBox / AirLabs / Duffel / Skyscanner | Commercial | Schedules / fares | Global | — | **S** — excluded from the zero-paid path |

## 2. The structural finding: these are anchor networks, not a global network

Every "real operations" dataset is **anchored to one country or airport**. None of them publishes global route–aircraft coverage.

The authoritative statement is on the BTS page itself:

> Flights with both origin and destination in a foreign country are **not included**.

Consequences for the target user (a China-based enthusiast):

| Route | Covered by | Answer available in v1.0 |
|---|---|---|
| PVG–LAX, PEK–JFK, HKG–SFO | BTS T-100 | Which carrier, which aircraft type, which month, how many departures performed |
| TPE–PVG, TPE–NRT | Taiwan CAA schedule | Which carrier, which aircraft type, within which validity window |
| HKG–SIN | HKIA | Movement-level only |
| ICN–NRT | Incheon API | Near-term schedule only |
| **PEK–CTU, HGH–SZX, PVG–CAN** | **nothing** | **Unknown by construction** |
| PVG–NRT (non-Taiwan, non-Korea, non-HK) | **nothing** | **Unknown by construction** |

This is the single most important product constraint. It does **not** make the Agent useless; it makes **coverage-aware planning** mandatory. It also means Aerion must never promise "which airline flies X–Y" globally.

### 2.1 The personal ledger is the join key

The datasets are patches. The ledger tells you which patches are relevant:

> **researchable gap = personal gap ∩ covered fan**

If a user flies PVG–LAX and has never flown a 787-10, the gap is researchable (T-100 has equipment by month). If the user wants a 787-10 on PVG–NRT, there is no anchored evidence and the honest answer is "not covered". That distinction is the product's credibility — and it is also the natural UI of the coverage matrix (§4).

## 3. Semantic model (non-negotiable)

Four kinds of route fact must never collapse into one object:

| Kind | Definition | Producer in scope | Expresses |
|---|---|---|---|
| `OBSERVED` | A carrier actually operated this segment with this equipment in this month | BTS T-100, BTS On-Time, adsb.lol (after reconstruction) | What happened |
| `SCHEDULED` | A carrier is scheduled within a validity window | Taiwan CAA, HKIA, Incheon | What is planned, may still change |
| `ANNOUNCED` | An operator or authority publicly announced an intention | Curated knowledge base (press releases, CAAC bulletins) | What has been declared, not yet flown |
| `INFERRED` | Derived from fleet/network knowledge and awaiting verification | Planner | A hypothesis, never evidence |

A public page that renders a `SCHEDULED` item must not label it "verified flight". A `candidate` may be `INFERRED`; an `evidence claim` may not.

## 4. Capability matrix

This table is both an assessment and a proposed product surface. Symbols: `●` covered, `◐` partial or needs validation, `○` not covered, `—` not applicable.

| Region | Entities | Observed ops | Scheduled | Price / inventory |
|---|---|---|---|---|
| Global | ● OurAirports, Wikidata | ○ | ○ | ○ |
| US-touching | ● | ● T-100 (+ On-Time, S) | ◐ via carriers | ○ |
| Taiwan-touching | ● | ◐ via T-100 for US legs | ● CAA 9973 | ○ |
| Hong Kong | ● | ○ | ◐ HKIA (S) | ○ |
| Korea | ● | ○ | ◐ Incheon / KAC (S) | ○ |
| Europe | ● | ◐ Eurostat aggregates (S) | ○ | ○ |
| Mainland China | ● entities | ○ | ○ | ○ |

**Verdict for v1.0:** the defensible research surface is *long-haul international from a user's home hub, plus Taiwan/HK/Korea regional fans*. Mainland domestic route–aircraft research is out of scope and must be shown as `not covered`.

## 5. What v1.0 can and cannot answer

Must be written into the product, not just the docs.

**Can answer (with source and month/window):**
1. Which carriers operated a given US-touching segment, with which aircraft type, in which month, and how many departures were performed.
2. Which carrier is scheduled on a Taiwan-touching segment, with which aircraft type, inside a stated validity window.
3. Which aircraft families a user has and has not flown, against a versioned taxonomy.
4. Which of the user's gaps fall inside a covered fan, and which do not.
5. Deterministic passport, completion, firsts, and coverage statistics.
6. For an uncovered gap: "no public evidence available; here are the official entry points".

**Cannot answer (must render as `unknown`, never as a guess):**
1. Any mainland-domestic route–aircraft fact.
2. Any fare, availability, or bookability.
3. Any future-date equipment guarantee.
4. Any global route network claim.
5. Any visa/immigration legality conclusion.

## 6. Ingestion contract (must be identical for every adapter)

Each adapter produces the same envelope so the pipeline and the UI never branch on provider:

```jsonc
{
  "datasetId": "bts_t100_intl",
  "datasetVersion": "2026-08",
  "sourceId": "bts_t100_intl",
  "retrievedAt": "2026-12-10T00:00:00Z",
  "contentSha256": "…",
  "licence": "us-government-open-data",
  "rowCount": 0,
  "rejectedRows": 0,
  "records": []
}
```

**Manifest** (`data/manifests/<id>.json`) must carry: `sourceUrl`, `licence`, `licenceUrl`, `attribution`, `granularity`, `anchor`, `semantics` (`OBSERVED|SCHEDULED|ANNOUNCED|INFERRED`), `latestAvailable`, `retrievedAt`, `contentSha256`, `rowCount`, `parseFailureRate`, `lastSuccessAt`, `refreshCadence`, `redistribution`.

**Rules:**
- Ingest is **idempotent** on `(datasetId, datasetVersion, naturalKey)`.
- A dataset version is **immutable** once written; corrections produce a new version.
- Any claim that cites an observation must reference `datasetId + datasetVersion + contentSha256`.
- A failed parse never partially replaces a good dataset; it records `lastSuccessAt` unchanged and increments `parseFailureRate`.
- `parseFailureRate` above a threshold (proposed 2%) opens an issue automatically in the weekly freshness report.

## 7. Licence policy

| Licence | Policy |
|---|---|
| Public domain (OurAirports, Natural Earth) | Ingest and redistribute freely; keep attribution |
| CC0 (Wikidata) | Ingest; attribution in `ATTRIBUTION.md` |
| OGDL v1 (Taiwan) | Ingest; display attribution and licence link |
| US Government open data (BTS) | Ingest; keep source and retrieval date on every derived claim |
| ODbL 1.0 (OpenFlights, adsb.lol) | **Isolate.** Store in a separate database file. Do **not** ship ODbL-derived rows inside the public profile snapshot. If ever exposed publicly, publish the derived database under ODbL with attribution |
| Unclear / no licence | **Do not ingest.** Record in `docs/DATA_FEASIBILITY.md` as blocked |

`buildSnapshot` must be built from CC0/public-domain/own-data aggregates only. This is an architectural boundary, not a documentation note.

## 8. Feasibility verdicts

| Source | Verdict | Blocker before ingestion |
|---|---|---|
| OurAirports | Ready | None; already used |
| Natural Earth | Ready | None |
| Wikidata | Ready for a spike | Need to measure entity resolution rate against `src/discovery.mjs` codes |
| BTS T-100 | Implemented (AER-025) | None for US-touching observed segments; the 129-code crosswalk resolves 86.8% of observations and leaves the rest explicit `unknown_equipment` |
| Taiwan CAA 9973 | Ready for a spike | File is served from `caa.gov.tw`; portal metadata says 2023 while cadence says monthly — must read the file's own date |
| HKIA | Needs a spike | Licence and rate limits for automated retrieval |
| Incheon / KAC | Needs a key | Requires a `data.go.kr` service key; do not assume the 100k/day tier |
| CAAC | Partial only | Aggregate, not route–aircraft; usable for context, not for evidence |
| adsb.lol | Deferred to v1.1 | Volume (hundreds of GB/day) and segment reconstruction; ODbL isolation required |
| Commercial APIs | Excluded | Violates the zero-paid constraint |

## 9. Open questions to close before M2 sign-off

1. BTS aircraft-type codes → ICAO Doc 8643 → Aerion variant: **closed for the 12 committed months** — 98 of 129 observed BTS codes map to one ICAO designator (86.8% of observations), 15 stay ambiguous, 16 stay unclassified, and 14,611 observations remain `unknown_equipment`; a new code fails `observations:check` until it is reviewed.
2. Does the Taiwan file's internal date match the portal's "monthly" cadence?
3. What is the actual entity-resolution rate for Wikidata airline/aircraft labels in Chinese?
4. Which regions does the target user actually fly, and therefore which fans matter most?
5. Is ODbL-derived data needed in the public profile at all? (Proposed answer: no.)
