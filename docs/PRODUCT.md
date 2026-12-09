# Position and architecture

## Product thesis

Airline-trip tools (Flighty, 飞常准, 航旅纵横) chiefly solve travel operations: departure and arrival, disruptions and trip convenience. Aerion is not attempting to compete on live tracking without a licensed reliable feed. It serves aviation enthusiasts after and between journeys: build a durable, user-owned history, visualize the world flown, collect aircraft and airlines, surface evidence-driven goals, and publish an intentionally small personal identity card. Repeat value comes from the personal data and missions, not proprietary flight status.

Design reference: local read-only review of hugoxk.github.io css/portfolio.css (off-white #f6f6f2, pine #24564b, serif headings, thin borders, 1160px content width and restrained data visualizations), plus published homepage. No changes to homepage or copy of personal travel data.

## Modules
- core.mjs: pure validation, canonical schema v1, CSV parsing, merge, distance, antimeridian projection segments, statistics, mission evaluation, public-data allow-list.
- app.mjs: browser interactions, state storage, filters, text-safe SVG/DOM rendering, explicit import confirmation.
- widget.mjs: reads a separately published aggregate file, validates before display, no private data access.
- mission.mjs: offline rule-based execution over explicit backup. Evidence is reproducible and bounded; goal evaluation is deterministic, not LLM inference.
- scripts: package-free build and local server, airport snapshot transformation.
- data: static polygons and starter airports.

## Agent lifecycle
Goal category + threshold -> read validated ledger -> compute unique counts -> compare threshold -> persist progress/evidence/status -> review. A later run can reopen a goal after edits/deletion. No agent writes flight data, purchases anything, or speaks on behalf of a user.

## Privacy model
Local-first, no telemetry and no runtime call to paid API. Storage write failures reported; malformed persisted snapshots remain untouched. JSON restore is replacement and requires confirmation. Public export is a separate whitelist, not redaction of raw ledger. No user data is bundled; demo is expressly fictional.

## Upgrade path
1. Sourced and versioned global airport, airline and aircraft registries.
2. IndexedDB migration and multi-tab concurrency handling, audit events and stable identity across imports.
3. Local model or user-provided compliant inference adapter, restricted tool permissions, retry/timeout policy and evaluation datasets, scheduled worker with locking/checkpoints.
4. Optional self-hosted encrypted accounts and synchronization.
5. Browser and accessibility CI, load tests, verified data freshness, static host deployment, actual user beta and security review before v1.0.
