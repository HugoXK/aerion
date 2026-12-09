# Aerion / 航空爱好者 Agent

**v0.9.0 · pre-1.0 local-first reference implementation**

Personal flight ledger, route atlas, airline and aircraft collections, and persistent exploration missions. No API key, server database, commercial aviation data, or external runtime JavaScript required.

## Quick start

Node 18+ (22 recommended).

```sh
npm ci --ignore-scripts
npm test
npm run build
npm start
```

Open http://127.0.0.1:4173 . The empty state is intentional. Choose **载入示例** for fictional flights or enter your own. All records remain within this browser origin. Save the private JSON backup periodically. CSV is a flight-only interchange format, JSON is the full-fidelity state and mission backup.

## What ships

- Route atlas with world / regional views, year and airline filters, antimeridian splitting and estimated great-circle distance.
- Validated flight CRUD, aircraft/airline collection counts, search, CSV import preview, duplicate detection, CSV and versioned JSON export/restore.
- Public profile: aggregated stats and collections only. Independent iframe widget, with no access to private flight storage.
- Source-linked aviation notes and an offline airport snapshot updater.
- Deterministic mission agent: create goals, evaluate against flights, retain bounded evidence history; CLI can run on an explicit backup file.
- Build, tests and proposed CI workflow; no third-party runtime dependency.

## Privacy and limitations

Do not upload private backups, raw CSV, or browser storage to source control or a public host. Profile output reveals aggregate travel interests; review before publishing. The included airport snapshot is a **32-airport starter**, not a complete world catalogue. See [data policy](docs/DATA.md) to load OurAirports. Airline and aircraft codes are user-supplied, not verified registries. The map is illustrative, not real airways or live tracking. No PNR, ticket OCR, external LLM, authentication, cross-device sync, notifications, or certified scheduled background service. Browser storage is not encrypted, can be cleared and is single-device; do not trust it as sole backup.

- [Deployment and public homepage integration](docs/DEPLOY.md)
- [Product and architecture](docs/PRODUCT.md)
- [Data sources and licenses](docs/DATA.md)
- [Issue / PR and release checklist](docs/ROADMAP.md)
- [Verification notes](docs/VERIFY.md)
