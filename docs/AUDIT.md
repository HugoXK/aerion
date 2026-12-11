# Repository audit — evidence matrix

Date: 2026-12-10
Commit audited: `403cebe4512132a45f08235f28b95dce0179ab69`
Branch: `codex/v0.9-foundation` (tracking `origin/codex/v0.9-foundation`)
Remote: `https://www.github.com/HugoXK/aerion`

## 0. Method and limits

This audit is derived from the local checkout only. Every claim below cites a file and line range so it can be re-verified with `git show` and `sed -n`.

Two things could **not** be verified in this pass and are marked `Blocked`:

- Remote GitHub state (open issues, PR #5, CI run status). The shell in this environment has no outbound network. `docs/ROADMAP.md:3` and `docs/VERIFY.md:10` assert that issues #1–4 and draft PR #5 exist; that assertion is **not independently confirmed** here.
- Live behaviour of any external data provider. See `docs/DATA_FEASIBILITY.md` for what was verified through the fetch tool instead.

Terminology: `Done` = implemented and covered by a test in this repo; `Partial` = implemented with a material gap; `Missing` = absent; `Blocked` = cannot be assessed without network or credentials.

## 1. Runtime facts

| Fact | Evidence |
|---|---|
| Node `>=18`, zero runtime npm dependencies | `package.json:17-22`; only `playwright@1.58.2` devDependency |
| Python 3 standard library only | `server/service.py:1-15` |
| 752 lines across `src/` + `server/` | `wc -l src/*.mjs server/*.py` |
| Browser app is hash-routed, vanilla ESM | `src/workspace.mjs:12-24` |
| 9,054 IATA airports bundled with provenance | `data/airports.metadata.json` (`source`, `license`, `retrieved`, `sha256`, `records`, `transform`) |
| Versioned taxonomy dataset (34 aircraft variants, 27 airlines) | `data/taxonomy.json` → generated `src/taxonomy-data.mjs`; `npm run taxonomy:check` fails on drift |
| Canonical flight schema is defined once in `schema/archive.json` (v2) | `schema/archive.json`; generated `src/schema-data.mjs`, `server/schema_data.py` |
| SQLite WAL, single-row state, revision CAS | `server/service.py` |
| 20-snapshot ring and audit table | `server/service.py` |
| Lease-based research worker, 120s stale reclaim | `server/service.py` |
| Tests: 66 JS + 11 Python | `test/*.test.mjs`, `server/test_service.py` |
| CI runs schema drift, unit, service, build, browser, workspace, `npm audit` | `.github/workflows/ci.yml` |

## 2. Capability matrix

| Capability | Status | Evidence and gap |
|---|---|---|
| Flight CRUD with validation | Done | `src/core.mjs:5-15`; `test/core.test.mjs` |
| CSV import with row-level error report | Done | `src/import.mjs` adapter registry, alias/Chinese header resolution, explicit mapping, preview dry-run, single-save apply, downloadable report with source SHA-256 and rollback; `test/import.test.mjs` covers parity, duplicate ids, forced save failure and a 10k-row budget |
| JSON backup / restore | Done (v1 → v2) | `src/core.mjs` delegates to `src/schema.mjs`; unknown versions raise a typed error; `server/service.py` keeps a recovery file and migrates at boot |
| Deduplication on import | Done | Identity is `(date, from, to, marketingCarrier, flightNumber)` with a `(date, from, to)` fallback (`schema/archive.json`). `mergeFlight` reconciles a corrected aircraft into the same leg, bumps `revision`, appends `mergeLog`, preserves later user edits and never erases a known status with the `unknown` default |
| Great-circle distance and antimeridian split | Done | `src/core.mjs:32-39`; covered in `test/core.test.mjs` |
| Atlas rendering | Partial | `src/index.html:9` static SVG; `src/core.mjs:35-39` projection. No clustering, no layer semantics, no list-equivalent for keyboard users, no 5k performance evidence |
| Collection (aircraft / airline / airport) | Done (local scope) | `data/taxonomy.json` + `src/taxonomy.mjs`; `src/discovery.mjs` computes completion, families, gaps, firsts and rarity against the stated denominator. Four states (`flown` / `missing` / `unknown` / `excluded`); excluded entities carry a reason; unknown flown codes are listed, not dropped |
| Deterministic discovery | Done (local scope) | `src/discovery.mjs`: gaps, firsts, completion, passport and rarity are pure functions stamped with `taxonomyVersion`. Rarity below the minimum sample is `insufficient_sample`. Variant/carrier reachability still needs M2 route data, so gaps name airports only and state that reason |
| Annual passport | Done | `src/discovery.mjs`; per-year flights, km, countries, new types and longest leg; byte-identical for the same ledger and taxonomy |
| Mission create / evaluate | Partial | `src/core.mjs:46-59`; deterministic counting only. No DSL, no revision, no constraint solver |
| Persistent research job lifecycle | Partial | `server/service.py:163-263`: `queued/running/ready/selected/reviewed/failed/cancelled` with lease and retry. No checkpoint, fencing token, idempotency key, or outbox |
| Evidence | Partial | `src/core.mjs:48-54` stores `claim` + https `url` + `status`. No `sourceKind`, `retrievedAt`, `hash`, `staleAfter`, `supersedes`, `conflictGroup` |
| Public profile | Done (local scope) | `src/profile.mjs` builds the `ProfileSnapshot` DTO; `src/profile-schema.mjs` holds the declarative allow-list, SHA-256 content signature and strict validator; preview and publish consume the same DTO. Publish is frozen, revocation stamps `revokedAt`, and `src/widget.mjs` refuses revoked or tampered snapshots |
| Widget | Done (local scope) | `src/widget.mjs` validates the DTO before rendering; `scripts/smoke.mjs` covers publish, revoked rejection and the five aggregate metrics |
| Agent output protocol | Missing | No typed `AgentResult`; the UI renders `result.steps[]` strings (`server/service.py:248-255`) |
| Open data ingestion | Missing | No ingest script; `grep -rilE "wikidata|t100|bts|ingest"` returns nothing |
| Coverage / capability matrix | Missing | Coverage is implicit in the candidate filter `server/service.py:240` |
| i18n | Missing | All UI strings are inline Chinese literals, e.g. `src/workspace.mjs:10`, `src/index.html:4` |
| Accessibility baseline | Partial | `aria-live` on `#status` (`src/index.html:8`), `aria-current` on nav (`src/workspace.mjs:17`), focus ring (`src/style.css:1`). No automated a11y gate, no map list-equivalent |
| Dark mode | Partial | `src/style.css:6` via `prefers-color-scheme`; no manual toggle, no contrast verification |
| Schema migration | Done (v1 → v2) | `schema/archive.json`, generated `src/schema-data.mjs` / `server/schema_data.py`, boot migration in `server/service.py`; future versions fail with `unsupported_future_version` |
| Performance budgets | Partial | 10k-row import preview is asserted under a provisional 5s budget (`test/import.test.mjs`). No 5k-flight map benchmark, bundle budget or memory profile yet |
| Deployment / ops | Partial | `npm run start` only; `scripts/serve.mjs`. No container, no migrations-at-boot, no backup drill |
| Security controls | Done (local scope) | Token auth and host check (`server/service.py:287-295`), CSP (`:282`), 5MB body cap (`:302`), path-traversal guard (`:324-326`), CSV-injection escape (`src/core.mjs:31`) |

## 3. Invariants that must not regress

These are real, tested guarantees. Any refactor must keep them and prove it with a test:

1. **Optimistic concurrency**: a stale `revision` is rejected with `409` (`server/service.py:92-93`; `test/storage.test.mjs`, `scripts/smoke.mjs:41`).
2. **Snapshot ring + recovery file**: the last 20 states are retained and a full recovery copy is written before restore (`server/service.py:94-95,140-143`).
3. **No silent data loss on restore**: an imported `queued/running` job is downgraded to `cancelled` and must be retried explicitly (`server/service.py:150-151`).
4. **Public export is an allow-list, not redaction**: `buildSnapshot` copies only the fields declared in `SNAPSHOT_FIELDS` (`src/profile-schema.mjs`); `test/profile.test.mjs` fuzzes private markers and `scripts/smoke.mjs` asserts they never appear in `profile.json` or the widget. Extra fields, tampering, old versions and revoked snapshots are rejected.
5. **Honesty notices**: schedule, equipment, price are always `unknown` (`server/service.py:245,254`); the UI repeats this (`src/index.html:9,16`).
6. **Demo isolation**: demo data never touches the user's ledger (`scripts/smoke.mjs:15-17`).
7. **CSV injection defence**: leading `= + @ -` is neutralised (`src/core.mjs:31`).
8. **No paid API, no telemetry** (`docs/DATA.md:13`).
9. **Planned legs are not flown**: `scheduled` and `cancelled` rows stay in the ledger but are excluded from statistics, discovery gaps, passport and the public profile; their map routes are dashed (`src/core.mjs`, `src/discovery.mjs`; `test/ledger-v2.test.mjs`).
10. **Imports are preview-first and single-save**: nothing writes until `applyImport`; a failed save leaves the previous archive byte-identical, and rollback restores the prior snapshot (`src/import.mjs`, `src/app.mjs`; `test/import.test.mjs`, `scripts/smoke.mjs`).
11. **Taxonomy completion is denominator-bound**: counts come from `data/taxonomy.json`, excluded entities carry a reason and never appear as missing, unknown flown codes are listed, and rarity below the minimum sample is `insufficient_sample` (`src/taxonomy.mjs`, `src/discovery.mjs`; `test/discovery.test.mjs`).
12. **Public snapshots are allow-listed, signed and revocable**: only `SNAPSHOT_FIELDS` are serialised; the signature is a SHA-256 content hash; preview and publish use the same DTO; revoked, tampered, old-version and extra-field payloads are refused by the widget (`src/profile.mjs`, `src/profile-schema.mjs`, `src/widget.mjs`; `test/profile.test.mjs`, `scripts/smoke.mjs`).

## 4. Structural risks

| Risk | Why it matters | Evidence |
|---|---|---|
| Generated-code drift (resolved) | JS and Python consume generated data from one schema; CI fails if generated files drift | `schema/archive.json`, `npm run schema:check` |
| Migration coverage is shallow (resolved for v1 → v2) | Only one forward migration exists; later field additions still need their own fixtures | `test/contracts.test.mjs`, `test/fixtures/contracts/` |
| String-built DOM | Every view rebuilds nodes by hand; no component contract, no state model | `src/workspace.mjs:71-111` |
| Taxonomy is a literal (resolved) | Variants and airlines now come from a versioned dataset; completion has a denominator and `taxonomy:check` gates drift | `data/taxonomy.json`, `npm run taxonomy:check` |
| Map has no list equivalent | Keyboard and low-vision users lose the primary view | `src/index.html:9` `role="img"` only |
| Lease without fencing | A late worker result can overwrite a newer run | `server/service.py:257-258` guards on `lease` but there is no monotonically increasing fence token |
| Import is not transactional (resolved) | Import now previews in memory and applies with one locked save; a failed save leaves the archive unchanged and rollback restores the prior snapshot | `src/import.mjs`, `src/app.mjs`; `test/import.test.mjs` |
| Evidence is a URL | Cannot express "observed vs scheduled", staleness, or conflicting sources | `src/core.mjs:48-54` |
| Single-file views | `workspace.mjs` mixes routing, rendering, and I/O | `src/workspace.mjs:1-134` |

## 5. Reproduction commands

```sh
git rev-parse HEAD                       # 403cebe4512132a45f08235f28b95dce0179ab69
wc -l src/*.mjs server/*.py
npm test                                 # 73 JS tests
npm run test:service                     # 11 Python tests
npm run schema:check                     # generated validator drift gate
npm run taxonomy:check                   # generated taxonomy drift gate
npm run build
node -e 'console.log(require("./data/airports.metadata.json"))'
grep -rilE "wikidata|t100|bts|ingest" --include=*.mjs --include=*.py . | grep -v .tmp
```

## 6. Conclusion

The repository is a **well-disciplined single-user prototype** with unusually good data hygiene (provenance, checksums, honesty notices) and several production-grade invariants (CAS, recovery, allow-list export). It now has a single generated contract and a v1 → v2 migration, but it is **not** a v1.0 product: the domain contract is still too thin for real aviation semantics, there is no open-data ingestion, no typed agent protocol, and no a11y/i18n/performance gates.

Any plan that assumes "greenfield rewrite" wastes the invariants above. Any plan that assumes "add a few features" understates the contract work by an order of magnitude. The issue backlog in `docs/plan/` is built to preserve the first and pay for the second.
