# Verification (2026-12-10)

This record separates what the v0.9 review actually ran from what remains open. It is not a v1.0 readiness claim.

## Current status

| Check | Result |
| --- | --- |
| CI `verification` (Ubuntu 24.04, Node 22, Python 3.11) | Pass |
| `npm test` — JavaScript domain, storage and worker | 14/14 pass |
| `npm run test:service` — Python service | 8/8 pass |
| `npm run build` — static Studio | Pass |
| `npm run test:browser` — Playwright archive journey | Pass |
| `npm run test:workspace` — Playwright workspace journey | Pass |
| `npm audit --omit=dev` | Pass |
| Airport snapshot | 9,054 unique IATA-coded, non-closed entries; source date and SHA-256 recorded |

CI runs the same suites on every push and pull request. See [Actions](https://github.com/HugoXK/aerion/actions/workflows/ci.yml) for the run at the current tip.

## What the browser checks cover

- Isolated demo flights; create, edit, delete and reload persistence.
- Discovery, mission progression, CSV import, JSON restore and aggregate export.
- Public widget rendering and a 375px responsive width.
- Two tabs racing for the same write; exactly one write is accepted.
- The routed workspace journey: brief creation, candidate report, selection, evidence, flight-bound review and recovery.

## Data review

- OurAirports raw CSV downloaded; SHA-256 recorded; transformed dataset contains 9,054 unique IATA-coded, non-closed airports.
- Natural Earth geometry reused; no personal travel data is bundled.
- The original `/mnt/data/aerion-v0.1.zip` was not available, so no source diff against that archive is claimed.
- No real flights, credentials, live flight sources or payment service are included.

## What is not verified

- A hosted deployment, public API exposure or multi-tenant isolation.
- A real-device matrix, screen-reader pass or external beta.
- Live schedules, fares or operating-aircraft data.
- Long-running scheduler behaviour across process restarts (see #3).
- A full official airline and aircraft registry (see #2).

## History

- The first browser-CI run failed at Playwright installation because `ubuntu-latest` resolved to Ubuntu 26.04, unsupported by the pinned Playwright release. CI is now pinned to Ubuntu 24.04.
- An earlier workspace browser run exposed a static JSON response failure; the delivery was fixed and the journey re-run.
- The unit suite grew from 11 to 14 checks as revision, recovery and concurrency coverage was added.
