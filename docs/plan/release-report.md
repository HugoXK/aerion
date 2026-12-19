# Release report — v1.1.0-beta.1

| Field | Value |
|---|---|
| Release | `v1.1.0-beta.1` |
| Type | Public beta; local-first single-user software |
| Date | 2026-12-12 |
| Branch | `release/v1.1-beta` |
| Tag | `v1.1.0-beta.1`, created on the merge commit of PR-38 |
| Previous release | None. `main` carried untagged v1.0 foundation work. |
| Release notes | [`CHANGELOG.md`](../../CHANGELOG.md) |

The release commit, CI run and container job are linked from PR-38 and from the
GitHub release page. The evidence below was produced on the release branch with
the tree that the tag points at; every command is reproducible from a checkout.

## 1. What this release is

Aerion is a local-first aviation experience archive. It records flown legs,
draws an estimated atlas, keeps a collection with an explicit denominator, and
answers bounded questions from a pinned open-data pack. It is not a live flight
tracker, a booking engine or a hosted multi-tenant service.

The beta ships the eight surfaces that the v1.1 programme planned: the flight
journal, the atlas and passport, the catalogue and collection, observed
intelligence, the research workspace, the coverage console, the public profile with a
content-consistency hash, and the experience/accessibility shell.

## 2. Shipped capabilities

| Capability | State | Boundary |
|---|---|---|
| Flight journal | Shipped | Validated CRUD, status semantics, year-grouped journey, CSV/JSON exchange, import preview and rollback |
| Atlas and passport | Shipped | Great-circle estimates, personal layers plus a separate observed overlay; not a flown track |
| Catalogue and collection | Shipped | 30 included variants, 26 included airlines, 16 families; gaps and exclusions have a stated denominator |
| Observed intelligence | Shipped | 12 pinned months, 110,494 T-100 rows, passenger eligibility, typed domain and intelligence reports |
| Research workspace | Shipped | Deterministic bounded executor, typed `AgentResult` v1, adaptive evidence window, evidence-gated review |
| Coverage console | Shipped | 2 regions × 4 capabilities, 6 datasets; `covered` / `unknown` / `not_covered` only |
| Public profile | Shipped | Contract version 3, allow-list, SHA-256 content-consistency hash, revocation, standalone widget |
| Experience shell | Shipped | Persistent source/time band, nine-page a11y matrix, locale-safe formatting, no-script fallback |

## 3. Verification evidence

Environment: macOS 15.7.3, arm64, Node 22.23.2, Python 3.9.13 for the local run.
CI runs the same commands on Ubuntu 24.04 with Node 22 and Python 3.11.

| Gate | Command | Result |
|---|---|---|
| JavaScript tests | `npm test` | 173 / 173 pass |
| Python service tests | `npm run test:service` | 118 / 118 pass |
| Bench self-tests | `npm run test:bench` | 17 / 17 pass |
| Workspace journey | `npm run test:workspace` | PASS |
| Browser journey | `npm run test:browser` | PASS |
| Accessibility | `npm run test:a11y` | PASS, 9 pages × 4 viewports × 2 themes |
| Visual contract | `npm run test:visual` | PASS, 56 snapshots + mutation self-test |
| Performance | `npm run test:perf` | PASS, 328.2 KB raw → 96.3 KB gzip; 5,000-route atlas budget |
| Static build | `npm run build` | PASS |
| Schema drift | `npm run schema:check` | PASS |
| Taxonomy drift | `npm run taxonomy:check` | PASS |
| Data registry | `npm run data:check` | PASS |
| Observation pack | `npm run observations:verify` and `observations:check` | PASS |
| Entity pack | `npm run entities:verify` and `entities:check` | PASS |
| Tokens | `npm run tokens:check` | PASS |
| Secrets | `npm run secrets:check` | PASS |
| Restore drill | `npm run drill:restore` | PASS |
| Dependency audit | `npm audit --omit=dev` | PASS in CI |
| Container | CI `container` job | Build, `/readyz`, restore drill and private-log scan pass |

### AviationBench v1

48 frozen cases derived from the pinned `2026-09` pack; four deterministic
baselines. Gold labels come from raw rows, not from the planner.

| Baseline | Mission success | Answer accuracy | Abstention recall | Constraint violations | Evidence precision |
|---|---|---|---|---|---|
| A_abstain | 0.17 | 0.00 | 1.00 | 0.00 | n/a |
| B_tools_only | 0.54 | 0.92 | 0.00 | 0.50 | 0.00 |
| C_planner_only | 0.94 | 0.92 | 1.00 | 0.00 | 0.00 |
| D_aerion | 1.00 | 1.00 | 1.00 | 0.00 | 1.00 |

Decision: keep the verification layer.

### Agent evaluation

Eight frozen briefs (five executable, three invalid) score the run, not only
the answer. The `fabricator` baseline rewrites unknown schedule claims into
observed facts and must lose.

| Metric | Shipped | Fabricator |
|---|---|---|
| Adaptive contract | 1.000 | 1.000 |
| Unknown preservation | 1.000 | 0.000 |
| Claim grounding | 1.000 | 0.048 |
| Trajectory integrity | 1.000 | 1.000 |
| Budget discipline | 1.000 | 1.000 |
| Determinism | 1.000 | 1.000 |
| Fabrication rate | 0.000 | 1.000 |
| Mission success | 1.000 | 0.375 |

Decision: keep the unknown-preserving executor.

### Data inventory

| Dataset | Version | Size | Licence |
|---|---|---|---|
| OurAirports airports | `2026.12.10` | 9,054 airports | Public domain |
| Wikidata entity pack | `2026.12.11` | 6,208 entities | CC0 |
| BTS T-100 International Segment | `2026-09` | 12 months, 110,494 rows | Public domain |
| Taxonomy | `2026.12.1` | 30 included variants, 26 included airlines, 16 families | Project data |

The panel's `2026-09` slice reports 8,455 rows, 192 carriers, 3,840 routes,
135,455 performed departures, 24,109,726 seats, 19,491,449 passengers and a
passenger load factor of 80.8%. The 12-month pack totals 110,494 rows, 95,883
mapped equipment rows (86.8%) and a passenger load factor of 86.8%. These are
historical report values, not current schedules or bookings.

Coverage console: 2 regions × 4 capabilities = 8 cells; 2 covered, 0 unknown,
6 not covered (declared coverage 25.0%). Capability coverage is 1/2 entities,
1/2 observed, 0/2 scheduled and 0/2 price. Declared coverage is not data
completeness.

## 4. Release gate

This is a beta gate, not the stable v1.1 gate. It applies the release rules in
[`v1-scope.md`](v1-scope.md) with the version and the open gates stated
explicitly.

- [x] Product-integrity reset (PR-13) merged; no known fabricated claim path.
- [x] CI green on the release commit, including a11y, visual, perf, browser,
      workspace and the container job.
- [x] Fresh-environment container build, readiness probe, migration, restore
      drill and private-log scan pass in CI.
- [x] AviationBench 48-case report with all four baselines is recorded above.
- [x] Security checklist has no open release-blocking finding; the threat model
      and its tests are in [`THREAT_MODEL.md`](../THREAT_MODEL.md).
- [x] Known limitations list every `unknown`, `not covered` and deferred
      capability below.
- [ ] Two-reviewer human evidence precision and inter-annotator agreement are
      **not done**. This is an admission gate for a stable release and blocks
      `v1.1.0`, not the beta label. It is not simulated or marked as passed.
- [ ] Stable v1.1 promotion: issue #4 (security, accessibility and production
      deployment review) remains open.
- [ ] Issues #2 (full catalogues) and #3 (durable scheduler and local
      inference) remain open and are not claimed by this release.

## 5. Known limitations

- No live schedule, fare, seat availability, booking or current operating
  aircraft. Every such field is `unknown` by design.
- The observed pack is U.S.-touching T-100 data. Foreign-to-foreign routes stay
  `unknown`; the product does not extrapolate them.
- Observation months are reports, not a feed. `current` means the newest month
  in the pinned pack, not real time. Source retrieval lag is shown separately.
- Coverage is declared, not measured completeness. `scheduled` and `price` have
  no covered region; this is visible rather than inferred.
- Identity and equipment mapping are incomplete. Unmapped BTS codes keep their
  observed rows but are not attributed to a variant; the crosswalk is 21/34
  mapped at dataset `2026.12.11` (61.8%).
- The collection denominators cover included taxonomy entries only; excluded or
  retired types are not silently counted as missing.
- No hosted authentication, multi-tenancy or public deployment is claimed. The
  service is single-user and loopback-only.
- No LLM-backed agent and no durable scheduler. The executor is deterministic.
- The widget is zh-CN only. There is no locale switch, although formatting is
  locale-safe.
- No paid API, telemetry or external runtime dependency is used.
- The container image is built and exercised in CI; it is not published to a
  public registry as part of this release.

## 6. Upgrade and rollback

- Upgrade: rebuild or pull the image, restart, and let boot migrations run. A
  private pre-migration database copy is written first; `/readyz` stays 503
  until the migration finishes.
- Public profile: contract version 3 is breaking. Republish from the new build;
  a version 2 snapshot is refused as an unsupported version.
- Rollback: restore the previous image and its matching `/data` volume or the
  pre-migration backup. An older build refuses a newer schema with
  `unsupported_future_version` rather than serving partial data.
- The release is a tag, not a moving branch. To withdraw it, delete the release
  and tag and keep the previous tag as the supported version.

## 7. What the beta is for

The beta is for verifying the loop on real personal archives: record a flight,
see it in the atlas and collection, ask one bounded observed question, review the
evidence, and publish only an aggregate profile. The stable release is gated on
the open admission and production-review items above, not on adding more
surfaces.
