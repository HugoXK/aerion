# Service level objectives

Status: current for `v1.2.0`. Two of the three quality targets in
[PRODUCT.md](PRODUCT.md#8-success-metrics) are measured by the node itself, from
its own counters, over a window the operator names. A number that was not
measured is `unknown` with its reason, never a zero. Precedence:
[plan/README.md](plan/README.md#0-precedence).

## 1. What is measured

| Target | Limit | Measured from |
| --- | --- | --- |
| p95 API latency | ≤ 300 ms | the API group of the node's request metrics |
| 5xx rate | < 1% | the API group of the node's request metrics |
| Restore success | 100% | the backup check; not this document |

`GET /api/admin/metrics` (operator token) answers both numbers **since the
process started**. `GET /api/admin/metrics/history?window=<seconds>` answers
them over a window, from a bounded history the node keeps beside its database
([#310](https://github.com/HugoXK/aerion/issues/310)).

- **p95** is the upper bound of the latency bucket that contains it, so it is
  never smaller than the true value; the last bucket is open and its upper bound
  is the largest duration observed.
- **The 5xx rate names its denominator.** A window with no request reports no
  rate and no percentile rather than a zero.
- **Restore success is not judged here.** `deploy/hosted/hosted-check.sh`
  verifies the newest backup archive on a timer, which is what "restore
  success" can mean before a restore is needed.

## 2. The window

The node harvests one interval every `AERION_METRICS_INTERVAL` seconds and
keeps a ring of them, bounded by a count and by a byte cap. A window is answered
from the ring alone, so the answer always names the span it actually covers:

| Field | Meaning |
| --- | --- |
| `requestedSeconds` | the window the operator asked for |
| `resolutionSeconds` | the interval this node harvests |
| `from`, `to` | the span of the intervals that were merged |
| `intervals` | how many intervals were merged |
| `coveredSeconds` | how much of the requested window the ring covers |
| `complete` | whether the ring reached back to the start of the window |
| `staleSeconds` | how long ago the newest interval was harvested |

- A window **shorter than the interval** is refused with 400 rather than
  answered from a coarser span than the caller asked about.
- A window that is **not a whole number of seconds** is refused with 400.
- A window the ring does not reach back over is answered with `complete: false`
  and the span it covers; it is never presented as whole.
- An interval in which the node answered nothing is **kept**, so "the node
  measured nothing" stays distinguishable from "the node was not measured".

## 3. The verdict

`verdict.state` is one of three words, and the two targets are compared with the
API group only:

| State | When |
| --- | --- |
| `met` | p95 ≤ 300 ms **and** the 5xx rate < 1%, over at least `targets.minSamples` requests |
| `unmet` | at least one target failed; `failed[]` names every one that did |
| `unknown` | the window holds no request (`no_requests`) or fewer than the minimum sample (`insufficient_samples`) |

Each entry of `failed[]` carries the `target`, the `limit`, the `measured` value
and the `denominator` it was measured over. The verdict never turns an
unmeasured window into a number: below the minimum sample it is `unknown` and
keeps the count it saw.

`AERION_SLO_MIN_SAMPLES` is the minimum sample. Its default (100) is a
provisional value that the maintainer has not yet decided; it is reported in
`targets.minSamples` on every answer, so nothing is hidden by it.

## 4. What is stored

An interval is the node's own arithmetic and nothing else: a request count, five
status classes, seventeen latency buckets, a total and a maximum, for the API
group and for the whole node, under one stamp — the moment it was harvested. No
route label, no workspace id, no member id, no path and no stamp of any request
is in the file or in any response.

- The file is written `0600` beside the database, complete before it has its
  final name, and is rewritten from the ring on every interval, so it never
  exceeds the configured count or byte cap. The cost is one rewrite of at most
  the byte cap per interval.
- A line that is not exactly that shape, or whose classes and buckets do not add
  up to its count, is **skipped** when the file is read and counted in
  `history.skipped`.
- A file that cannot be read or written leaves the ring **in memory** and is
  reported as `persisted: false` with a reason code — never a path. The node
  keeps serving and the live counters keep counting.

## 5. Configuration

| Variable | Default | Refuses to start on |
| --- | --- | --- |
| `AERION_METRICS_INTERVAL` | `300` seconds | not a number, or below 1 |
| `AERION_METRICS_HISTORY_INTERVALS` | `2016` (seven days at five minutes) | not a whole number, or below 1 |
| `AERION_METRICS_HISTORY_BYTES` | `2097152` (2 MiB) | not a whole number, or below 65536 |
| `AERION_SLO_MIN_SAMPLES` | `100` | not a whole number, or below 1 |
| `AERION_METRICS_HISTORY_FILE` | `<data dir>/metrics-history.jsonl` | — |
| `AERION_METRICS_HISTORY` | on | `off` keeps the ring in memory only |

A value the node cannot use is a refusal **before the database is opened**, so a
node never starts half-configured.

## 6. Known limits

- No alerting and no egress: the node never sends a metric anywhere
  ([ADR-0015](adr/0015-tool-egress.md)). An operator reads the route or the
  file.
- No per-route history. The interval is aggregate-only, which keeps the record
  small and keeps the label table out of the file.
- The verdict is the node's own arithmetic over its own counters. It says
  nothing about a proxy, a database lock, a client or a clock.
- The history is bounded: a window longer than the retention is answered as
  `complete: false`.
- No hosted node has run long enough to report a production number, so the
  targets are still targets ([PRODUCT.md](PRODUCT.md#8-success-metrics)).
