# Aerion / 航空爱好者 Agent

**Product reconstruction in progress · Author: HugoXK**

The new routed Studio and persistent research service are documented in [WORKSPACE.md](docs/WORKSPACE.md). Start with `npm run build && npm run workspace` at localhost:4174. The older static mode remains available. Browser revalidation and remote publication of this reconstruction are pending; prior CI results do not cover it.

Personal flight ledger, route atlas, airline and aircraft collections, and persistent exploration missions. No API key, server database, commercial aviation data, or external runtime JavaScript required. The pinned Playwright package is development-only.

## Quick start

Node 18+ (22 recommended).

```sh
npm ci --ignore-scripts
npm test
npm run build
npm start
```

Open http://127.0.0.1:4173 . The empty state is intentional. Choose **载入示例** for an isolated fictional session or enter your own; demo mode never writes to private storage and disables export. All records remain within this browser origin. Save the private JSON backup periodically. CSV is a flight-only interchange format, JSON is the full-fidelity state and mission backup.

## What ships

- Route atlas with world / regional views, year, airline and aircraft filters, antimeridian splitting and estimated great-circle distance.
- Validated flight CRUD, aircraft family / airline collection counts, annual passport, search, CSV import preview, duplicate detection, CSV and versioned JSON export/restore.
- Public profile: aggregated stats and collections only. Independent iframe widget, with no access to private flight storage.
- Source-linked aviation notes and an offline airport snapshot updater.
- Deterministic mission agent: discover unseen airports by distance, create exact-airport or count goals, evaluate against flights, retain bounded run history and manually supplied HTTPS research evidence; CLI can execute once or periodically on an explicit backup file with locking.
- Build, tests and CI workflow; no third-party runtime dependency.

## Privacy and limitations

Do not upload private backups, raw CSV, or browser storage to source control or a public host. Profile output reveals aggregate travel interests; review before publishing. The included OurAirports snapshot includes **9,054 non-closed airports with valid IATA codes**. See [data policy](docs/DATA.md) for source and update instructions. The airline and aircraft taxonomy is a curated common subset, not a comprehensive registry. The map is illustrative, not real airways or live tracking. No PNR, ticket OCR, external LLM, authentication, cross-device sync, notifications, or managed scheduled background service. The optional local CLI worker must be running on a device to evaluate periodically. Browser storage is not encrypted, can be cleared and is single-device; do not trust it as sole backup.

- [Deployment and public homepage integration](docs/DEPLOY.md)
- [Product and architecture](docs/PRODUCT.md)
- [Data sources and licenses](docs/DATA.md)
- [Issue / PR and release checklist](docs/ROADMAP.md)
- [Verification notes](docs/VERIFY.md)

## Browser verification

`npx playwright install chromium` then `npm run build && npm run test:browser`. On macOS a locally installed Chrome may be selected with `CHROME_PATH`. The smoke test runs on localhost port 4197 and uses only fictional fixtures.
