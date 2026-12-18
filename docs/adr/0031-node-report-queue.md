# ADR-0031 · A node with an operator may receive the five words of a data report, and nothing else

Status: accepted
Date: 2026-12-18

## Context

[ADR-0011](0011-data-cutoff-and-reports.md) decision 6 made a data report text
the traveller sends and nothing else: the in-app block builds a title, a body
and a pre-filled issue link, calls no network, keeps no local record and
carries no flight data. Its revisit trigger named the condition that would
change it: “The hosted multi-tenant service exists and has an operator who can
act on a report: then the issue link becomes an endpoint, with the same text,
the same absence of flight data and an explicit receipt.”

That condition now holds in the product. A hosted node has an identity layer
([ADR-0018](0018-cloud-sign-up.md)), an operator console behind a token of its
own ([ADR-0020](0020-operator-console.md)) and hosted operations
([ADR-0028](0028-hosted-operations.md)). What the deployed origin runs, and
whether anyone reads its queue, is not something this repository can verify.

Four rules constrain the endpoint.

- **No egress.** A traveller's data never leaves the node
  ([ADR-0015](0015-tool-egress.md)). A report goes from the page to its own
  node and nowhere else.
- **A report is not a ledger fact.** It is about the catalogue, not about the
  archive: it changes no flight, no collection, no denominator and no state.
- **The console was metadata-only.** ADR-0020: “Every answer is metadata …
  No archive row, note, seat, registration, member address or token is read or
  returned.” A queue of travellers' words is not metadata.
- **The first-visit budget is 200 KB gzip** and is never raised to make room for
  a feature.

## Decision

**1. The page offers the node the same five words, and only where an operator
exists.** `buildReport` also returns `parts` — `subject`, `reason`, `note`,
`asOf`, `tier` — exactly the fields the preview was written from. The block
shows a third button, 提交给节点运营方, only when the session says
`mode === 'workspace'` and `operator === true`; a static build, a single-user
node and a tenancy node without an operator console keep the two ways out they
always had (copy, GitHub issue). The block says what happens next before the
click — the node hands what you wrote to its operator, and it carries no flight
record — and shows the receipt after it.

**2. The node stores the five words and nothing else.** `POST /api/reports`
takes a JSON object with exactly those five keys; any other key, or a missing
one, is refused whole rather than filtered. The row has no member id, no
address, no session id and no token: the queue says what was reported, never
who reported it. Lengths are the page's own (`subject` ≤ 160, `note` ≤ 500,
`tier` ≤ 40 characters, counted per code point), and the page clips to them, so
what the preview shows is what the node can store.

**3. The answer is an explicit receipt** — `id`, `receivedAt`, `status: "open"`
— which is what ADR-0011's trigger asks for. The page shows the id only when it
has the shape the node makes.

**4. Any member may file, including a viewer**, because a report writes no
archive state. This is a decision, not an oversight; see the revisit trigger.

**5. The queue is bounded by refusing, never by dropping.** At most 500 open
reports and 5,000 in all. A full queue answers 409 `report_queue_full`, and the
traveller keeps the two ways out. Triage appends to a report's history and never
deletes a row.

**6. The limit is per session, and the key is a digest.** Five reports a minute
from one session; the limiter's key is a SHA-256 digest of the session id, so
even the in-memory window holds no session identifier. The words are validated
before the limiter, so a report the node refuses does not use up the allowance.

**7. The operator reads the words only on request.** The overview carries a
count — `reports: {open, stored, maxOpen, max}` — and the console shows it with
a 读取报告 button. The travellers' words are fetched only when the operator asks
for them, and from then on are kept current with the rest of the console. This
amends ADR-0020's “every answer is metadata”: the queue's answers carry the
traveller's own report text, read on request; no archive row is read or
returned by any route. The console's header says so, and the words leave the
page with the token.

**8. Triage is append-only and audited without text.**
`POST /api/admin/reports/<id>/resolve` takes `accepted`, `rejected` or
`duplicate` and an optional note. The node records `report.triaged` in its own
audit with the report id and the status, and no word of the report.

**9. A node that cannot receive a report has no route.** Without the identity
layer, and without the operator's token, `POST /api/reports` is 404 like every
other route that does not exist there: a node with nobody to hand a report to
must not collect reports nobody can read.

**10. No egress.** The report goes from the page to its own node and nowhere
else.

## Consequences

- `server/reports.py` holds the queue: two tables in the control database
  (`reports`, `report_events`), created with `CREATE TABLE IF NOT EXISTS`, with
  no change to the archive contract. `server/service.py` gains the traveller's
  route, the operator's three routes, the count in the overview and the
  `operator` flag in the session payload; `server/metrics.py` gains the
  `reports` and `admin.reports` labels.
- A stored report is the traveller's own text in the operator's hands. It is
  not linked to a member, so the node cannot tell a traveller which reports they
  filed, and deleting a workspace does not delete the reports it filed: they are
  the node's record of what was said about its catalogue.
- The console's request budget is unchanged: the queue is not read on a refresh
  until the operator has asked for it. `scripts/admin-smoke.mjs` reads it after
  restarting the node, which also shows that the queue survives a restart.
- The gate `test/report.test.mjs` holds the page and the node to the same
  reasons, the same lengths and the same five keys.
- The traveller is told that the report was received, and is not told what was
  decided about it: the queue has no way to reach the person who filed it.

## Alternatives considered

| Option | Why not chosen |
| --- | --- |
| Store reports in the tenant's archive | A report about the catalogue is not a ledger fact; it would be exported, synced and counted as archive data, and a viewer could not file one |
| Keep the member id with the report | The queue would become a record of who said what; the node needs to know what was reported, not who reported it |
| Let the node forward a report to an issue tracker or a mailbox | Egress from a traveller's node without a decision (ADR-0015) |
| Accept any keys and keep the five | A stored row must be exactly what the page previewed; filtering would let a future page store more than the node says it does |
| Read the queue on every console refresh | The console would pull travellers' words the operator did not ask for, and its request budget would grow with every panel |
| Raise the admin rate limit so the console can poll the queue | A guard changed to make a gate pass; the console's budget is unchanged instead |
| Delete a report when it is triaged | The operator's decision is a record; a rejected or duplicated report is still what a traveller wrote |
| Let a node without an operator collect reports anyway | A form that silently fails is worse than a link the traveller controls — the reason ADR-0011 deferred the endpoint |

## Revisit trigger

- The maintainer decides that a viewer may not file a report, or that a report
  must be attributable: then the role check changes, or an identity column is
  added with a stated retention.
- A traveller asks to be told the outcome of a report, or to delete one: the
  queue has no way to reach the person who filed it, and that is deliberate.
- The open backlog or the table's size proves too small or too large in
  operation.
- A second destination for a report is proposed: that is egress and needs its
  own decision.
- The first-visit bundle's headroom is exhausted: the submit path moves on
  demand rather than raising the budget.
