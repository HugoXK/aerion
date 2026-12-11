# Data policy

| Dataset | Source | Status |
|---|---|---|
| World polygons | Natural Earth / world.geo.json, as derived in the existing HugoXK homepage countries-geo.js | Reused polygons only; no personal travel data. Natural Earth public domain: https://www.naturalearthdata.com/about/terms-of-use/. Manifest: data/sources/natural-earth-world.json. |
| Airports | OurAirports official CSV | 9,054 unique IATA-coded non-closed entries; checksum and transformation in data/airports.metadata.json. |
| Airport source | https://ourairports.com/data/ | Public domain, no accuracy warranty; snapshot downloaded 2026-12-10. Manifest: data/sources/ourairports.json. |
| Aircraft/airline taxonomy | Aerion curated dataset | CC0-1.0; in-service passenger variants and active scheduled passenger airlines. Manifest: data/sources/aerion-taxonomy.json. |
| Flight ledger | User entry or user-owned CSV | Never sent to external services. |
| Aircraft/airline | User-entered codes plus curated common model/airline labels | No logos, fleet photos or unlicensed scraped flight history. |

Every bundled dataset has a manifest in `data/sources/`. `npm run data:verify` validates fields and checksums; `npm run data:check` also fails when `ATTRIBUTION.md` drifts; `npm run data:attribution` regenerates the attribution file; `npm run data:report` prints `lastSuccessAt`, cadence, age and a stale flag per source. The weekly workflow runs the same checks. No script fetches data automatically: a human downloads or reviews the source, then commits the result.

Download airports.csv from OurAirports, then run `npm run airports -- /path/to/airports.csv` (Python 3 required). The command prints added, removed, changed and coverage counts, retains ICAO and municipality where available, and writes source timestamp/hash and dataset provenance automatically. A removal above 10% is refused unless `--allow-large-removal` is explicit. A removed code still referenced by the ledger is retained in `data/airports.retired.json` and remains loadable; `npm run airports:restore` merges it back after review. Re-running the same CSV is a no-op. The transformed data excludes missing IATA codes and closed airports and retains the first record for duplicate IATA codes. This is not a complete directory of all aerodromes. The script rejects snapshots with fewer than 1000 valid airport codes.

The coverage matrix is generated from the same manifests. A matrix cell is `covered`, `unknown` or `not_covered`; `unknown` is not a synonym for missing data and `not_covered` is never filled with an estimate. `GET /api/coverage` is the only source of the matrix; the UI does not duplicate it.

Great-circle distances use a spherical Earth radius of 6371 km. Paths are an estimate, not actual tracks or flight navigation instructions. External live data sources are out of scope unless their licensing and rate limits accommodate intended use; zero paid API is a hard constraint.
