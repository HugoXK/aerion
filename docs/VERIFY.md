# Verification (2026-12-10)

- Original /mnt/data/aerion-v0.1.zip not found; prior chat summary reviewed, no original source diff possible.
- Homepage source reviewed locally; live homepage and OurAirports/Natural Earth terms consulted.
- OurAirports raw CSV downloaded; SHA-256 recorded; transformed dataset contains 9,054 unique IATA-coded non-closed airports.
- npm test: 11/11 pass (schema, validation, import, CSV, geodesic, public confidentiality, mission lifecycle, discovery, specific targets, evidence, worker concurrency).
- npm run build: pass.
- Chromium real browser smoke: isolated demo, flight create/edit/delete, reload persistence, discovery, mission, CSV import, JSON restore, aggregate export, widget and 375px responsive width. Initial restricted shell blocked browser launch; verified through permitted local execution.
- Playwright pinned development-only; zero runtime npm dependencies.
- Private GitHub repository HugoXK/aerion confirmed. Issues #1–4, draft PR #5; inspect Actions for current CI status.
- No real flights, credentials, live flight sources or payment service included.

CI compatibility: the first browser-CI run failed at Playwright installation because ubuntu-latest resolved to Ubuntu 26.04, unsupported by the pinned Playwright release. CI is pinned to Ubuntu 24.04; inspect the rerun for the final outcome. Unit tests and build passed even on the failed run.

Reliability update: 14 unit/integration tests pass. Added previous-snapshot recovery, original-corrupt-data preservation, stale-tab write rejection and backup-quota failure coverage. Flight mutations recompute mission progress. Storage comparison is optimistic detection, not a transactional cross-tab lock; simultaneous writes still require an IndexedDB/Web Locks migration for full concurrency guarantees.

Cross-tab reliability upgrade: browser saves and recovery now use an exclusive Web Lock plus snapshot comparison. The UI refuses writes on unsupported contexts rather than silently using unsafe concurrency. Added a data center with reload, backup download and previous-save recovery, and 20-row ledger pagination. The browser smoke test races two independent tabs and requires exactly one winner.

Reconstructed Studio: local workspace browser journey and archive browser journey passed. Initial workpace browser run exposed static JSON response failure, which was fixed and retested. Remote CI must be checked for the latest commit.

Contract v2 update: `npm test` passes 32/32, `npm run test:service` passes 11/11, and `npm run schema:check` reports no drift. The fixture corpus under `test/fixtures/contracts/` is run through both the JavaScript and Python validators; the 50k-flight migration is checked in both runtimes. Both local browser smoke journeys pass after the canonical field rename.

Ledger v2 update: `npm test` passes 44/44 (the new `test/ledger-v2.test.mjs` covers the reconciliation matrix, user-edit precedence, status semantics, v1 round-trip, CSV round-trip, private-field export and audit bounds), `npm run test:service` passes 11/11, `npm run schema:check` reports no drift and `npm run build` passes. The browser smoke now asserts `已飞` / `计划` badges, cabin/seat persistence and that private seat values never appear in `profile.json`; both browser smoke journeys pass locally.

Import v2 update: `npm test` passes 55/55, including `test/import.test.mjs` (adapter detection, Chinese/aliased and explicit mapping, dry-run/apply parity, duplicate ids, forced save failure, report hash/sample and a 10k-row preview under a provisional 5s budget). `npm run test:service` passes 11/11, `npm run schema:check` reports no drift and `npm run build` passes. The browser smoke imports a custom-header CSV through the explicit mapping panel, downloads the report, rolls back to the prior snapshot and re-imports; both browser smoke journeys pass locally.

Collection discovery update: `npm test` passes 66/66, including `test/discovery.test.mjs` (taxonomy dataset integrity, completion arithmetic and family invariants, excluded-with-reason, unknown codes, airline states, rarity threshold, deterministic passport/firsts/collection output, scheduled/cancelled exclusion and distance-sorted gaps). `npm run taxonomy:check` reports no drift for `2026.12.1` (34 variants, 27 airlines). `npm run test:service` passes 11/11, `npm run schema:check` reports no drift and `npm run build` passes. The browser smoke asserts the taxonomy version and completion denominator in the catalogue and the `insufficient_sample` rarity state; both browser smoke journeys pass locally.

Profile snapshot update: `npm test` passes 73/73, including `test/profile.test.mjs` (SHA-256 vectors, allow-list equality, preview/publish byte equality and freezing, private-marker fuzz, revocation refusal, tamper/extra-field/old-version rejection and flown-only aggregation). The widget smoke publishes `profile.json`, renders five aggregate metrics, revokes it, and asserts the widget refuses the revoked snapshot with `revoked_snapshot`. `npm run test:service` passes 11/11, both generated-data checks report no drift and `npm run build` passes.

Data registry update: `npm test` passes 83/83, including `test/data-registry.test.mjs` (valid manifest, missing licence, checksum mismatch, validation matrix, freshness, one code per coverage cell, dataset-removal flip, airport parser with ICAO/municipality, no-op re-parse, referenced-removal guard and recovery, large-removal guard and coverage scope). `npm run data:check` validates both manifests and generated `ATTRIBUTION.md`; `npm run data:report` reports freshness. `npm run test:service` passes 12/12, including the manifest-derived coverage matrix. `npm run schema:check`, `npm run taxonomy:check` and `npm run build` pass. The workspace smoke checks `#/coverage`, the table legend and the per-cell dataset version; both browser smoke journeys pass locally.
