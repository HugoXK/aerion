# ADR-0028 · Operating a hosted node: a scheduled verified backup, a readiness check, request ids and the operator's own support links

Status: accepted
Date: 2026-12-18

## Context

Issue #112 asks for what an operator needs to run the hosted node after it is
deployed: backups that happen, a check that says whether the node and its newest
backup are sound, a console that shows the node's health, and a way for a
traveller who hits a failure to reach the operator with something the operator
can look up. The node itself is merged and is not deployed
([#106](https://github.com/HugoXK/aerion/issues/106)); this decision is about
operating it, not about deploying it.

What existed before this change:

- [ADR-0020](0020-operator-console.md): the operator console shows metadata
  only — workspaces, members, sessions, identities, the audit trail — behind
  the operator token.
- [ADR-0021](0021-hosted-launch-kit.md): `deploy/hosted/` holds the compose
  file, the environment example, the nginx example and `backup.sh`.
- [ADR-0023](0023-hosted-recovery.md): an archive carries a manifest, a restore
  is staged and every credential is revoked on the restored node.
- [ADR-0015](0015-tool-egress.md): nothing leaves the node that is not a
  declared tool capability, and no egress host is added without a decision.

Measured on `main` (`4d9f738`) before this change: `deploy/hosted/` held four
files — `aerion.env.example`, `backup.sh`, `docker-compose.yml`,
`nginx.conf.example` — and nothing ran `backup.sh` on a schedule; `server/service.py`
contained no `X-Request-Id`, no `AERION_SUPPORT_URL` and no `/api/admin/metrics`;
`/healthz` answered `{"status":"ok","author":"HugoXK","schema":…}`; the 401 and
403 gate answers carried `hosted`, `claim`, `signup` and `github` and no
address a traveller could turn to. A traveller who met a 5xx saw the message;
an operator reading the log had nothing the traveller could quote.

## Decision

1. **The host runs the schedule; the node only reads.** Two commands in
   `deploy/hosted/` — `scheduled-backup.sh` and `hosted-check.sh`, both
   `#!/bin/sh` around Python 3 standard library — run on the machine that
   operates the node, never inside the container. With `--compose` they pipe
   `backup.sh` into the running container, so the image needs no copy of it and
   the node keeps serving while its data is read; without it the data directory
   is on the host. The node schedules nothing and writes nothing into the
   backup directory.

2. **The scheduled backup verifies what it wrote and records one result file.**
   `scheduled-backup.sh` archives, then runs `backup.sh --verify` on the new
   archive, and writes `last-backup.json` beside the archives — atomically,
   mode `0600` — with a fixed vocabulary: `result` (`ok` or `failed`),
   `verified`, `at` (UTC, seconds), `archive` (the name `backup.sh` writes),
   `bytes`, and `error` (`backup_failed`, `no_new_archive` or `verify_failed`).
   It exits non-zero unless the result is `ok` and verified, so a timer unit
   that runs it reports the failure. `hosted-check.sh` asks four questions and
   exits 0 only when all four pass: `/readyz` answered 200 with a readable
   readiness body, the newest archive verifies, it is younger than `--max-age`
   (48 hours by default), and the recorded result is `ok` and verified. It
   sends no credential and follows no redirect, so a proxy that answers instead
   of the node is a failure.

3. **The node reports the result it reads, and says unknown when it cannot.**
   `GET /api/admin/metrics`, behind the operator token, includes `backup`: the
   scheduler's result with its age, or `known: false` with a reason
   (`no_result`, `result_unreadable`, `directory_not_readable`). A directory
   that does not exist yet is `no_result` with `archives: 0` — the scheduler has
   not run — and `directory_not_readable` is kept for a path that exists and
   cannot be listed. A file that is missing, unreadable or not the shape the
   scheduler writes is never a success and never "no backup". The archive name,
   the error code and the byte count are matched against the node's own
   patterns, so nothing a file contains can reach the operator as a path.

4. **Metrics are counts, classes and buckets — never a traveller's value.**
   `server/metrics.py` keeps, in memory since the process started, one row per
   route label: requests, status classes, and seventeen fixed latency buckets.
   A route label is `/api` followed by at most three words of the node's own
   route tree (`server/metrics.py: ROUTES`); the walk stops at the first
   segment that is not a word of the route it is on, so a workspace id, a
   member id, a name or any string a caller made up ends the label instead of
   entering it, and the table cannot grow past the routes the node has. A
   percentile is the upper bound of the bucket that contains it; the open
   bucket reports the largest duration observed. A node that has answered
   nothing reports no rate and no percentile rather than a zero.

5. **Every response carries a request id the node made.** `Handler.begin`
   generates sixteen hexadecimal characters per request; `end_headers` writes
   it as `X-Request-Id` on every response, including a protocol-level refusal
   from the standard library; `send` drops any `X-Request-Id` a caller passed
   in a route's headers; `settle` records one metric and one `request` log line
   per request, with `requestId` in the `oplog.py` allow-list. An id in a log
   line can therefore never be a string somebody sent.

6. **The product shows the operator's own links and the id of the request that
   failed, and nothing else.** `AERION_SUPPORT_URL` and `AERION_STATUS_URL` are
   each one `https` or `mailto` link of at most 200 characters, without
   credentials or a fragment; any other value stops the node at start. `/healthz`
   and the 401 and 403 gate answers carry them. `src/support.mjs` renders a link
   only for those two schemes, whatever a node answered. A request that failed
   with a 5xx or never reached the node shows the id beside the links; a node
   without links says that it has none instead of naming a contact nobody set;
   a gate that only asks for a sign-in shows the links alone; a GitHub sign-in
   that came back as a redirect shows its reason and no id, because the request
   that failed is one the page never saw and the routine answer of
   `/api/session` is not it. The line is loaded by dynamic `import()` — an
   error is rare, and the first paint does not wait for it — and is in the
   service worker's shell list so it still renders offline. Only a request that
   began after the failure clears the line: requests are numbered as they
   start, a failure is numbered again when it is announced, and a request that
   was already on its way proves nothing about the node.

7. **The console has a health panel.** `#admin-health` shows readiness, uptime,
   requests, the 5xx rate, p95 and storage, the backup sentence, the operator's
   links, a table per route and the note that percentiles are bucket upper
   bounds. A 404 from the route says that the node is older; a 401 ends the
   session as everywhere else; `forget` hides the panel with the rest.

8. **The status page is the operator's, and static.** `deploy/hosted/status.html`
   is a page the operator publishes — 【】 placeholders, no script, no external
   resource, no live data — and the node never serves it.

## Consequences

- Measured on this branch (2026-12-18, macOS, Node 22.23.2, Python 3.9.13):
  `server/test_metrics.py` 17 tests and `server/test_hosted_ops.py` 15 tests
  over a real loopback node; `npm run test:service` 480 / 480;
  `test/hosted-ops.test.mjs` 10 / 10; both scripts' `--self-test` pass, and
  `hosted-check.sh --origin ftp://x` exits 2. The browser gate
  `scripts/admin-smoke.mjs` covers the health panel, the links on a gate and in
  the app, and the server-error line.
- The metrics live in the process. A restart clears them, nothing is written to
  disk, and there is no history: the operator sees the node as it is now, not a
  trend.
- A response is flushed before the node records it, so a client that has just
  read a response can be a moment ahead of the log line and of the counters.
  The tests wait for the line of the ids they read instead of assuming it.
- A p95 from the node is an upper bound of a bucket, never smaller than the true
  value and up to one bucket larger.
- A route added later is counted under its parent until it is added to
  `ROUTES`; `test_metrics.py` fails when the service grows a route literal the
  vocabulary does not name.
- A GitHub sign-in failure has no request id to quote. The reason is shown and
  the node's `auth.github` log line has the rest; putting the id into the
  redirect URL would fix it and is listed as a revisit trigger.
- The support line is not on `next.html` (Atelier), which has its own shell.
- `hosted-check.sh` asks the node one question. It does not sign in, does not
  read through the proxy's TLS and does not tell the operator anything about
  the edge.
- The units in `deploy/hosted/` have not been loaded by systemd anywhere, and
  `status.html` has not been published. CI runs the scripts — the self-tests on
  a throwaway node, the `--compose` path against the restored node — not the
  units.
- The product remembers the node's links in memory only. A page loaded offline
  from the shell shows whatever the node said when it was last reached.

## Alternatives considered

| Option | Why rejected |
| --- | --- |
| A cron entry calling `backup.sh` | A cron job that fails writes mail nobody reads; the timer unit reports a failure in `systemctl status`, and the result file lets the node show it in the console. |
| The node scheduling its own backups | A scheduler inside the process dies with the process it is meant to protect, and a backup the node itself starts is not independent of the node. The data also lives in a volume the node's read-only root cannot write outside `/data`. |
| Write the result file from inside the container | The image would need a copy of the scheduler, and the operator could not run the check without the node. |
| Prometheus, OpenTelemetry or a metrics file | A dependency, a second port or a file that grows; the operator needs four numbers and a route table, and the label table is bounded by the node's own routes. |
| Log lines only, no counters | An operator would have to aggregate JSON lines by hand to answer "is the node slow, and which route". |
| A contact form, a ticket system or an operator mailbox in the product | The repository supplies no address and no egress (ADR-0015). The operator sets two links; the node refuses anything that is not `https` or `mailto`. |
| An invented support address when none is configured | The product would name a contact nobody set. It says that the node has no support link. |
| Put the request id in the GitHub redirect URL | It would give a failed sign-in an id, and it changes every redirect the GitHub tests pin. The reason code is shown instead; see the revisit trigger. |
| Show the id of `/api/session` when a GitHub sign-in failed | That id belongs to a routine 401, not to the request that failed; the operator would look up the wrong line. |
| Let any later successful request clear the support line | A request that was already on its way when another failed proves nothing about the node; the line would disappear while the node was still failing. |

## Revisit trigger

- The first hosted node has run for a week. What the console shows then decides
  whether seventeen buckets and no history are enough for an operator.
- An operator needs history across restarts, or an alert when a timer fails:
  both need a durable store or a notification channel, and a decision on what
  may leave the node.
- An operator wants the request id of a failed GitHub sign-in: the redirect
  would carry it, and the GitHub route tests would be updated in the same
  change.
- The operator token gets an identity, a lifetime or rotation (#100), or a
  second operator exists.
- The status page is to be served by the node, or to show live data: that needs
  a route, a cache policy and a decision on what is public.
- A traveller needs help from a page that is not the app shell (`next.html`).
