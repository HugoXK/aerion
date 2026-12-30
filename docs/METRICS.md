# Acceptance metrics

Status: current for `v1.2.0`. The seven acceptance metrics are computed on
the node from its own records and are reported to the operator only. A number
that was not measured is written as `unmeasured` with its reason, never as
zero. Precedence: [docs/plan/README.md](plan/README.md#0-precedence).

The seven metrics answer one question each: did a new archive reach ten
flights, how often verification was right, how often a traveller corrected a
proposal, what became of an offer after revalidation, whether a notification
was useful, what a task cost, and how fast the first visit is. They do not
replace the success targets in [ROADMAP.md](ROADMAP.md#4-success-and-kill-criteria)
or [PRODUCT.md](PRODUCT.md#8-success-metrics); section 2 says which of those
targets they do not touch.

## 1. Contract rules

### Status and unknown

Every measurement carries a `status`, and the status is one of two words.

| Status | Meaning | Fields |
| --- | --- | --- |
| `measured` | The value was computed from records that exist | `value`, `numerator`, `denominator` are numbers |
| `unmeasured` | There is nothing to compute from | `value`, `numerator` and `denominator` are `null`, and `reason` is a non-empty text |

- A measured zero is valid only when the denominator exists. Zero of five
  legs inside the window is `status: "measured"`, `value: 0.0`,
  `numerator: 0`, `denominator: 5`.
- Zero samples is `unmeasured`, never `0`.
- `unknown` is never a number inside a measured value. A cost that cannot be
  known is a typed field, `externalProviderCost`, with `status: "unknown"`,
  `value: null` and a `reason` (metric 6).
- A missing, unreadable, invalid or SHA-mismatched report is `unmeasured`
  with a reason that names the standard command which produces the report.
  It is never `0`.

### Measurement rules and boundaries

- Metrics are computed locally on the node. No third-party analytics,
  telemetry, tracking or egress ([ADR-0015](adr/0015-tool-egress.md)), and no
  new runtime npm or Python dependency.
- Output is aggregate only: no workspace id, name or path, no email, no
  ledger values, no tokens.
- Reporting is for the operator. There is no traveller UI for these numbers,
  and the product shows no price.
- Every target quotes its source or says `unset`. The only stated target is
  the 40% activation target in [ROADMAP.md](ROADMAP.md#4-success-and-kill-criteria)
  section 4. No other target or denominator is invented here.
- The 204,800-byte first-visit bundle budget is a regression gate, not a
  success target.
- A value computed on one node is a local sample. It is never presented as
  the sign-up rate behind the 40% target.

### Owner decisions of record

Each decision is recorded against the metric it governs.

| Decision | Metric | Date |
| --- | --- | --- |
| The session boundary is the first 24 hours after archive creation | 1 | 2026-12-19 03:55Z |
| `workspace_meta` records the creation time of a new empty local archive, and only then | 1 | 2026-12-24 |
| "Ten flight legs" means confirmed or flown legs only | 1 | 2026-12-24 |
| A rejected item stays counted as a correction until a rejection reason is captured | 3 | 2026-12-19 03:55Z |
| No offer provider is configured | 4 | 2026-12-19 03:55Z |
| Relevance feedback on a notification is positive or negative only | 5 | 2026-12-19 03:55Z |
| Cost per traveller means cost per workspace or tenant | 6 | 2026-12-19 03:55Z |
| The mobile profile of the performance report: 390×800, 4× CPU, a named slow network, five cold runs, p75 | 7 | 2026-12-19 03:55Z |
| The performance report is written on request and the mobile profile is opt-in | 7 | 2026-12-24 |

The decisions dated 2026-12-19 are in the #137 decision comment of that date;
the two dated 2026-12-24 are in the #137 decision record of that date. Both are
on the issue and are adjustable later.

## 2. Coverage map

The seven metrics do not cover every criterion in
[ROADMAP.md](ROADMAP.md#4-success-and-kill-criteria) section 4 or
[PRODUCT.md](PRODUCT.md#8-success-metrics) section 8.

| Criterion (source) | Status |
| --- | --- |
| Activation — first 10 flights in the first session, ≥ 40% of sign-ups (`ROADMAP` section 4, `PRODUCT` section 8) | Covered by metric 1, as a local sample; hosted `unmeasured` until #106 |
| Habit — a new flight within 7 days of an observed flight, ≥ 30% | `unmeasured` — no event or retention data; outside #137 |
| Two-device sync conflict rate below 1% with no data loss in replay (`ROADMAP` section 4) | Measured elsewhere by the replay suite and bench; the production conflict rate is not collected |
| Depth — median airports per active workspace after 90 days, ≥ 12 | `unmeasured` — needs a 90-day cohort, and none exists |
| Social — active workspaces with at least one follow edge, ≥ 25% | `unmeasured` — the follow graph is outside #137 |
| Trust — published passports revoked, < 2% | `unmeasured` — no production publish or revocation population exists |
| H2 — moderation load per 1,000 active users against support capacity | `unmeasured` — a hosted moderation population; #112 operational metrics |
| H3 — research states an honest unknown for more than 20% of briefs | `unmeasured` — a research quality evaluation, not one of these seven |
| Quality — p95 API latency 300 ms, 5xx error rate below 1%, restore success 100% (`PRODUCT` section 8) | Measured elsewhere by `GET /api/admin/metrics` and `deploy/hosted/hosted-check.sh` ([ADR-0028](adr/0028-hosted-operations.md)); none measured in production yet |

## 3. The seven metrics

### 1. Onboarding activation

The share of new empty archives that record ten flight legs inside the
session window.

- Numerator: new empty archives with ten or more confirmed or flown flight
  legs recorded inside the window.
- Denominator: new empty archives with at least one save or import attempt
  inside the window.
- Session boundary: the first 24 hours after archive creation (Owner
  decision 2026-12-19 03:55Z). The same decision allows a shorter continuous
  authenticated session instead; session-end data does not exist, so that
  rule is a recorded limit and is not applied. A local single-user node
  without an authenticated session uses the 24-hour window.
- Empty archive: an archive created with zero flights. A restored or imported
  archive that already holds flights is excluded.
- Ten flight legs: only confirmed or flown legs count (Owner decision
  2026-12-24). Suggested or otherwise unconfirmed flight records do not. A
  ledger flight record counts when either rule holds. The rule is a
  proposed default on #137 pending the Owner's sign-off:
  - its `experience` is `confirmed_by_traveller` or `evidenced`, whatever
    its `status`; or
  - its `status` is `flown` and its `experience` is not `disputed`.

  A record whose `experience` is `unconfirmed` and whose status is not
  `flown` does not count. A record with status `scheduled`, `cancelled`,
  `diverted` or `unknown` and no confirmed or evidenced experience does not
  count. A disputed record never counts.
- A measured result also reports the leg breakdown, counted at the end of
  the window over the archives in the denominator. `confirmedOrEvidenced`
  and `flownUnconfirmed` are the two counted groups and add up to the
  count. A flown leg whose experience is `unconfirmed` or missing is counted
  in `flownUnconfirmed` on its own and is never merged into the confirmed
  numbers; a missing `experience` reads as `unconfirmed`, never as confirmed.
  `excludedDisputed` is the number of disputed records, and
  `confirmedNotFlown` the number of counted records whose status is not
  `flown`. Three points stay open pending the Owner's sign-off: a confirmed
  experience on a leg that did not fly, `evidenced` counting as confirmed,
  and a flown leg whose experience is `unconfirmed`.
- Inside the window: the window starts at the creation time and ends 24
  hours later; a save made exactly at the end is outside it. A save or
  import attempt is a `state.saved` audit row inside the window.
- The legs are counted as the archive stood at the end of the window. When
  later writes replaced that state, it is read from the snapshot the first
  later write left. Only the last twenty snapshots are kept, so an archive
  with more than twenty later writes leaves the metric `unmeasured`, with
  the reason "the state at the end of the window is no longer retained".
- An archive whose window has not closed yet is in neither number.
- Creation time (Owner decision 2026-12-24): a new empty local archive
  records `createdAt` in the additive local `workspace_meta(key, value)`
  table. The value is written only when such an archive is created, never on
  open, upgrade, restore or import. An archive without a recorded creation
  time is `unmeasured` with the reason "archive creation time not recorded";
  there is no backfill and no substitute value. The earliest audit row or
  snapshot may be shown as a separately labelled hint; it never stands in for
  the creation time, never decides the window and is never the metric value.
  A hosted workspace uses the `created` time of its control-database record.
- Restore marker (implemented; read-only check on 2026-12-30):
  every successful restore into a local archive writes `restoredAt` in
  `workspace_meta`, including a restore of an empty backup, and leaves
  `createdAt` as it is. A failed restore writes no marker and no database
  row. A restore that fails after its transaction has begun leaves on disk
  the `before-restore-*.private.json` recovery copy it has already written,
  with mode 0600; that copy is kept on purpose. An archive that has
  `restoredAt` is `unmeasured`, with the reason "archive restored from a
  backup, so it is not counted as created empty". One with neither row keeps
  the reason above. The acceptance wording excludes only a restored populated
  archive; limiting the marker to populated archives would need a definition
  of populated that nobody has picked yet.
- Limits: hosted sign-up is `unmeasured` until #106. Browser-only static mode
  has no node and reports `unmeasured`. The value is a local sample and is
  not the sign-up rate behind the 40% target, which is quoted as its source
  only.
- Target: the 40% activation target of `ROADMAP` section 4 is quoted for
  context. It is not a target for the local sample, which is `unset`.

### 2. Verification precision

How often an automatically accepted verification answer named the truth.

- Precision is `correct / named`, reported with its one-sided 95% Wilson
  lower bound; the point and the bound are both in the report.
- Coverage is `matched / resolvable`. Both counts are in the report.
- The report keeps its companion dimensions: suggestions, conflicts, values,
  unknown preservation and determinism.
- Source: `python3 bench/verify_eval.py --out .aerion/metrics/verify-report.json`.
  The report carries a `fixture` block with the fixture's `path`, `format`,
  `sha256`, `bytes` and `cases`, so a number can be tied to the exact cases
  it was computed from.
- Limits: the fixtures are synthetic. The 20 `not_listed_sibling` cases are
  excluded and reported separately. The flight facts cover U.S.-endpoint
  flights in BTS T-100 only. Human adjudication of the cases is pending.
- Numbers are measured again on the commit that implements this document,
  with the fixture SHA of that commit; earlier figures are not reused.
- A missing, invalid or SHA-mismatched report is `unmeasured` with a reason.
- Target: `unset`.

### 3. Manual corrections

The share of proposed field changes that a traveller corrected before or
instead of accepting them.

- Denominator: every proposed field change in a change set whose state is
  `applied` or `rejected`. Change sets that are `proposed`, `approved` or
  `conflicted` are excluded.
- Numerator: field changes with `edited` set to `true`, and every field
  change in a rejected item, including all items of a change set that was
  rejected as a whole. A rejected item stays counted as a correction until a
  rejection reason is captured (Owner decision 2026-12-19 03:55Z).
- Limits: `clearResolvedChangeSets` in `src/changes.mjs` removes decided
  change sets, so a count covers retained state only. The audit trail has no
  per-field edits. No rejection-reason field exists, and none is added here.
- Target: `unset`.

### 4. Offer revalidation

What became of a recorded offer after its price and availability were checked
again.

- Status: `unmeasured`, never `0`. #77 is closed and shipped provider-neutral
  plumbing only. No offer provider is configured (Owner decision 2026-12-19
  03:55Z), so no revalidation outcome is persisted and there is nothing to
  count.
- No placeholder table is added for this metric.
- Target: `unset`.

### 5. Notification precision

The share of delivered notifications a traveller marked as useful.

- Status: `unmeasured`, never `0`. The node has no notifications table and no
  delivery log (#78 is open; PR #172 is an external pull request and is not
  touched here).
- No placeholder table and no instrumentation are added.
- Once real records exist: precision is
  `positive / (positive + negative)`, and the response rate is
  `rated / delivered`. Feedback is positive or negative only (Owner decision
  2026-12-19 03:55Z).
- Target: `unset`.

### 6. Cost per task and per workspace or tenant

What the external providers charged for one finished task, and for a
workspace or tenant over time. The wiring is a proposed default on #137
pending the Owner's sign-off.

- Source: the provider ledger of #263. Every provider call is recorded with
  the price that applied when it was made, so the metric reads stored costs
  and never prices a call again. The monthly quota is not part of this
  metric.
- Unit: one terminal task is one row of `workflow_tasks` (`run_id` plus
  `task_key`) whose status is
  `succeeded`, `failed` or `skipped`. Every ledger row of that task belongs
  to it, however many calls or retries it took. A `pending` or `running`
  task is not included, and an attempt is never counted as a task.
- Window: all time, written as `"window": "all-time"`. `workflow_tasks`
  has no `finished_at` column and its rows do not join to research records,
  so a 24-hour window would need a stand-in and is not derived.
- Refused calls: a refused ledger row with a known cost status is a
  measured zero. A refused row with an unknown cost status stays `unknown`,
  never 0, as in `server/provider_spend.py`: a task whose only rows are such
  calls is `unknown`, and such a row beside a priced call does not change a
  known cost.
- Per workspace: a row belongs to the workspace named in its own `workspace`
  column, whichever database holds it. A row of a workspace the node still
  lists as active is that workspace's own row, in its own database as much as
  in the control database. Only a row of a workspace that is no longer active,
  carried into the control database at deletion, is reported separately, as
  deleted, and never added to a task's cost.
- The active set must be read before any row is called deleted. "The control
  database could not be read" (not a database, an error on reading, no
  `workspaces` table) is not the same as "read, and it lists nothing". When
  the node has a control database and its workspace records cannot be read,
  the attribution is unknown: no row is booked as carried from a deleted
  workspace, every row booked for a workspace is counted under
  `callsWithUnknownWorkspaceState`, and the node figure is `unknown` with
  the reason "the node's active workspace set could not be read". A node
  with no control database reports its rows without a workspace and its
  `local` rows as its own, as before; a row booked there for another
  workspace is counted under the same bucket and gives the node figure the
  same reason, because nothing on that node can say whether that workspace
  is active or deleted.
- `externalProviderCost` is the typed field `{status, value, reason}` for
  the node, with `currency`, `tasks`, `calls`, `pricedCalls`,
  `unpricedCalls` and `refusedCalls`. Each workspace has a figure of the
  same shape.
  - `measured` only when at least one task is included, every ledger was
    read and every included task has a known cost in one currency. `value`
    is the sum in minor units. Zero is valid only in this case.
  - `unknown` when a task is included but one of its calls is unpriced or
    its priced calls name more than one currency, when a ledger could not
    be read, or when the active workspace set could not be read. `value`
    is `null`, and the reason says which. The node figure is also `unknown`,
    with the reason `mixed_currencies`, when the included workspaces do not
    share one currency; costs in different currencies are never summed.
  - `unmeasured`, with the reason "no terminal workflow task with a recorded
    provider call", when no task is included.
- The node's `externalProviderCost` is the cost of the included terminal
  tasks only, not the node's total spend. Next to it, `buckets` carries
  `carriedFromDeletedWorkspaces`, `callsWithUnknownWorkspaceState`,
  `unattributedCalls`, `callsOutsideWorkflowTasks` and
  `excludedNonTerminalCalls`, each with its priced and unpriced call counts.
  The metric divides by task, workspace or tenant and never by traveller:
  there is no traveller denominator.
- The node figure is all or nothing: it is a number only when every
  workspace with an included task has a number, no ledger failed to read and
  the active workspace set was read.
- Rows outside an included task are counted in their own buckets and never
  dropped: `carriedFromDeletedWorkspaces`, `callsWithUnknownWorkspaceState`,
  `excludedNonTerminalCalls`, `unattributedCalls`, `callsOutsideWorkflowTasks`
  and `tasksWithoutRecordedCalls`. A task with no ledger row is not assumed
  to cost zero.
- No cost per task is derived, because that denominator is the Owner's to
  define.
- The figures name no workspace, traveller, run or task; a per-workspace
  figure is one item of a list, without the workspace id. The output is for
  the operator only, and the product shows no price.
- Usage recorded under other names — `billing_usage`, research and agent
  counts — is reported under those names and is never relabelled as cost.
- Limits: this unit differs from the acceptance text of record, which names
  one terminal research record with its `finished_at`. That wording is
  superseded by the unit, the terminal set, the window and the carried-row
  rule above (proposed default on #137, pending the Owner's sign-off).
- Target: `unset`.

### 7. First visit and mobile performance

How much a first visit downloads, and how long a cold mobile visit takes to
paint.

- The first-visit bundle has no denominator. The report carries its raw
  bytes, gzip bytes and file count. The 204,800-byte budget is a regression
  gate, not a target.
- Source: `npm run test:perf -- --mobile --out .aerion/metrics/perf-report.json`.
  The report is `aerion-perf-report-v1` and holds `commit`, `browser`,
  `firstVisit` (`gzipBytes`, `rawBytes`, `files`, `budgetBytes`) and
  `mobile`.
- The mobile profile is opt-in. The default `npm run test:perf` gate collects
  no mobile data and is otherwise unchanged. Without a `--mobile` run the
  mobile metric is `unmeasured`, never `0`.
- Mobile profile (Owner decision 2026-12-19 03:55Z, confirmed 2026-12-24):
  Chromium, viewport 390×800, 4× CPU throttling, and the Slow 4G network of
  1.6 Mbps down, 750 kbps up and 150 ms round-trip time. The rates are
  decimal: 1 Mbps is 1,000,000 bit/s and 1 kbps is 1,000 bit/s, and the
  browser receives each as bit/s ÷ 8, which is 200,000 bytes/s down and
  93,750 bytes/s up. A cold run is a fresh browser context, with no reused
  cache and no service worker. There are five cold runs.
- `mobile` holds `runs`, `profile`, `viewport`, `cpuThrottlingRate`,
  `network` (`name`, `downloadMbps`, `uploadKbps`, `latencyMs`), `rawRuns`,
  `p75` and `target`. `runs` is the count of cold runs, 5. `rawRuns` holds
  the five raw runs, each with `fcpMs` and `atlasBuildMs`. `p75` holds the
  nearest-rank p75 of each: the fourth value after sorting the five. If any
  of the five values of a key is `null`, the p75 of that key is `null` and
  the count stays 5. `target` is `null`: it stays unset until a baseline is
  measured and the Owner sets one.
- Limits: the profile is an emulation, Chromium only, from a small sample.
  Work on real devices belongs to #4.
- Target: `unset`.

## 4. Reports, paths and standard commands

The two file-based metrics read a report from the node data directory.

| Report | Path | Standard command |
| --- | --- | --- |
| Verification precision | `.aerion/metrics/verify-report.json` | `python3 bench/verify_eval.py --out .aerion/metrics/verify-report.json` |
| First visit and mobile performance | `.aerion/metrics/perf-report.json` | `npm run test:perf -- --mobile --out .aerion/metrics/perf-report.json` |

- Paths resolve to `<db directory>/metrics/`. With the default local
  database `.aerion/workspace.db` they are the two paths in the table.
- Reports are local runtime artifacts of the node and are never committed.
  Only measured numbers go into [VERIFY.md](VERIFY.md).
- The verification report's `format` field equals the format of the fixture
  it ran. The report has no format name of its own: its additive `fixture`
  block is what tells the report and the fixture apart.
- The acceptance report never reads `.tmp/`. Test fixtures may live there. A
  run that wrote its reports elsewhere is made available by copying them to
  `<db directory>/metrics/`; [DEPLOY.md](DEPLOY.md) gives the step.
- A missing, unreadable, invalid or SHA-mismatched report leaves its metric
  `unmeasured`, with a reason that names the standard command.

### The acceptance report

The seven metrics come together in one operator-only report, as aggregates
that name no workspace, traveller, run or task. Its keys are
`generatedAt`, `workspaces` (`read` and `unreadable` counts) and `metrics`,
with `onboardingActivation`, `manualCorrections`, `verificationPrecision`,
`offerRevalidation`, `notificationPrecision`, `externalProviderCost` (which
holds the node's `externalProviderCost` figure, the per-workspace list
without ids, the buckets and `window`) and `firstVisitAndMobile`.

- `GET /api/admin/metrics/acceptance` answers the operator token only, with
  GET only, and is never cached. `docs/DEPLOY.md` describes the operator
  surface; there is no admin UI.
- `python3 server/acceptance_report.py --db <node-db> [--json]` prints the
  same report from the node's databases, each opened read-only.
- A database that cannot be read is counted in `workspaces.unreadable`; the
  metrics it feeds are then `unmeasured` or `unknown` with the reason, never
  zero.
