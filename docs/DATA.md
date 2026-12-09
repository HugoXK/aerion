# Data policy

| Dataset | Source | Status |
|---|---|---|
| World polygons | Natural Earth / world.geo.json, as derived in the existing HugoXK homepage countries-geo.js | Reused polygons only; no personal travel data. Natural Earth public domain: https://www.naturalearthdata.com/about/terms-of-use/ |
| Airports | OurAirports official CSV | 9,054 unique IATA-coded non-closed entries; checksum and transformation in data/airports.metadata.json. |
| Airport source | https://ourairports.com/data/ | Public domain, no accuracy warranty; snapshot downloaded 2026-12-10. |
| Flight ledger | User entry or user-owned CSV | Never sent to external services. |
| Aircraft/airline | User-entered codes plus curated common model/airline labels | No logos, fleet photos or unlicensed scraped flight history. |

Download airports.csv from OurAirports, then run `npm run airports -- /path/to/airports.csv` (Python 3 required). Inspect the diff, verify count and duplicates, retain source timestamp/hash (generated automatically) and review current ledger compatibility before committing a data update. The transformed data excludes missing IATA codes and closed airports and retains the first record for duplicate IATA codes. This is not a complete directory of all aerodromes. The script rejects snapshots with fewer than 1000 valid airport codes. Rebuild. A removed code in an existing log triggers safe recovery rather than overwriting its data.

Great-circle distances use a spherical Earth radius of 6371 km. Paths are an estimate, not actual tracks or flight navigation instructions. External live data sources are out of scope unless their licensing and rate limits accommodate intended use; zero paid API is a hard constraint.
