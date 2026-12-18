# ADR-0026 · The aviation tool gateway: one contract, no provider, and every answer is evidence

Status: accepted
Date: 2026-12-18

## Context

Issue #67 asks for an aviation tool registry: twelve tools, one contract,
capability discovery, budgets and an evidence record for every result. It is
the first engineering step of the data programme, because everything behind it
— verification (#69), the workbench (#70), Discover (#77), Sentinel (#78) —
needs facts the project is not licensed to invent.

What existed before this change:

- [ADR-0014](0014-agent-boundary.md): a model drafts, plans and explains; a
  fact enters the archive only with re-derived evidence.
- [ADR-0015](0015-tool-egress.md): egress is a tool capability, from the
  service, through an allow-list checked before DNS, off by default per
  traveller and per provider, and everything that comes back is evidence.
- `server/net_guard.py`: `validate_allowed_url` (allow-list before DNS),
  `RateLimiter`, redirect-chain validation.
- `server/research_runtime.py`: an internal registry of deterministic tools
  (`ledger.read`, `mission.plan`, …) with approvals, deadlines and retries.
  These are not aviation tools and are not merged into this one.
- The archive's own evidence model: an `artifact` (id, kind, origin,
  `receivedAt`, `contentSha256`, `bytes`, `retention`), an `evidence` record
  (claim, url, at, status, source) and an `assertion` that must cite an
  artefact the same archive holds. `schema_runtime` refuses an assertion
  without evidence, an assertion citing an unknown artefact, and a
  `source_verified` assertion without a content digest.

Measured on `main` (`c4c7127`) before this change: no tool registry, no
capability declaration and no `not_configured` answer anywhere in `server/`;
the word `capability` appeared only as evaluation coverage in `agent_result.py`
and `mission.py`.

## Decision

1. **One contract, twelve tools, declared in code.** `server/aviation_tools.py`
   declares `search_flight_candidates`, `get_flight_occurrence`,
   `resolve_codeshare`, `get_actual_aircraft`, `get_aircraft_registration`,
   `get_aircraft_history`, `get_flight_track`, `search_route_network`,
   `search_flight_offers`, `reprice_offer`, `get_cabin_product` and
   `search_aviation_evidence`. Each states an input schema, an output schema,
   what it needs from a provider (regions, history depth, fields), a cost
   model, a rate limit, a cache policy and the error taxonomy. The product
   registers **no provider**: every tool answers `not_configured` and the
   caller abstains.

2. **The input schema is the contract for what may leave the machine.** An
   unknown field is refused before anything is sent, and an adapter only ever
   receives the validated request — so it cannot send a note, a passenger name,
   a booking reference or a frequent-flyer number it was never given. Field
   shapes follow the archive's own rules (a carrier is 2–3 characters, an
   airport 3–4, an aircraft type 2–4, a flight number 2–10), so a value that
   passes the contract is a value the archive can hold. The contract is copied
   on the way out: a caller may read a tool's schema and cannot change what the
   registry enforces.

3. **`call` always answers.** Twelve codes — `not_configured`, `not_enabled`,
   `unsupported`, `unknown_tool`, `invalid_input`, `invalid_output`,
   `budget_exceeded`, `rate_limited`, `provider_unavailable`, `timeout`,
   `egress_refused`, `response_too_large` — each stating whether a later
   attempt may succeed and that the caller must abstain. A tool name that is
   not in the contract, a malformed request and an exception inside an adapter
   are answers, never an exception that takes the node down.

4. **Coverage is checked before egress.** The provider must declare the fields
   the tool needs, and enough history depth to reach the date the request
   names. A provider whose coverage is not `*` must implement
   `covers(request)`; without it the registry refuses rather than let a partial
   provider answer outside its coverage. A provider's tool list is read once, at
   registration, because a consent record names tools and a capability that
   changed afterwards would make the record lie; a change is reported through
   `health()`. When several providers implement a tool, the call goes to the
   first provider by id that this traveller has enabled for that tool, and to
   the first by id when none is; discovery names every provider that implements
   it. There is no fallback: a request the chosen provider does not cover is
   `unsupported`, not an attempt on another provider.

5. **Budgets and the cache are per traveller and per workspace.** A budget is
   reserved under one lock before egress, so concurrent callers cannot
   overspend; a call that leaves the machine is charged even when the provider
   fails, and a call refused before egress is refunded. A budget the registry
   does not understand — an unknown scope, a task budget without a task id, a
   limit that is not a whole number — is refused as `invalid_input` before
   anything leaves the machine; a limit is never silently ignored. A cached
   answer costs nothing and is returned before any budget or rate limit is
   touched. One traveller's answer is never served to another, and revocation
   deletes that provider's cached results. Backoff is bounded (5/20/80/300
   seconds) and comes from the research runtime.

6. **Everything that comes back is evidence.** A result carries an archive
   artefact (a link, the content hash, the byte count and the retention the
   tool's cache policy declares) and an archive evidence record (claim, URL,
   retrieval time, `pending`, source). `to_assertion` refuses to build an
   assertion without one, and `commit` writes the artefact and the assertion and
   runs the archive's own normaliser, so an assertion that cites an artefact
   the archive does not hold, a duplicate id or a verified verdict without a
   digest is refused exactly as it would be on save. The evidence record is
   returned rather than stored: the archive keeps evidence inside the mission
   that made the claim. Request headers are never stored, and credential-shaped
   query parameters are redacted from everything the archive keeps.

7. **The node exposes discovery and consent, not invocation.** `GET /api/tools`
   reports the contract, the providers that exist and what this traveller has
   enabled; `POST /api/tools/enable` and `POST /api/tools/revoke` are owner-only
   and write an audit row. There is no HTTP route that calls a tool: a route
   that can cause egress needs a server-side budget policy, and none exists yet.

8. **In memory, failing closed.** Consent, budgets, the cache and the trace
   live in the process. A restart leaves every provider disabled.

## Consequences

- Measured on this branch: `server/test_aviation_tools.py` 57 tests (no
  network, a fixture provider that exists only in that file) and
  `server/test_tool_routes.py` 12 tests over a real loopback node;
  `npm run test:service` 392 / 392.
- The node's egress surface is unchanged today: no adapter is registered, so
  the only outbound hosts remain the two GitHub endpoints.
- No real aviation data reaches the product with this change. Verification,
  Discover and Sentinel stay blocked on licences and accounts (#68), and they
  now have a contract to build against instead of a vendor's API shape.
- Consent is not durable. The first adapter must add a durable consent record
  and its audit test before it ships; until then a restart is a revocation,
  which is the safe direction.
- The trace keeps the last 500 calls in memory and is not written to disk.
- With several providers for one tool there is no fallback and no per-tool
  preference: the first enabled provider by id answers, and a request it does
  not cover is `unsupported`. A traveller who wants the other provider revokes
  the first.
- `server/` now holds two registries. The research runtime's internal tools
  stay where they are; a future planner may read this contract, but it may not
  widen it.

## Alternatives considered

| Option | Why rejected |
| --- | --- |
| Bind agents directly to a vendor's API shape | Every agent then re-implements the vendor's errors, and a provider change breaks all of them; #67 asks for the opposite. |
| A general "fetch this URL" tool | [ADR-0015](0015-tool-egress.md) already rejected it: any page becomes an egress target and an agent's inputs are untrusted. |
| Ship a mock provider so the product looks alive | The product would answer with invented flights, aircraft and fares. The repository's rule is the opposite, and a fixture belongs in tests. |
| An HTTP route that calls a tool | It would be a second egress surface with no budget policy behind it. Invocation stays in-process until a provider and a budget policy exist. |
| Persist consent in SQLite now | No provider exists, so nothing would ever write the table. The in-memory default fails closed, and the limit is recorded here. |
| Trust a provider's coverage declaration for a single request | A provider covering one region would answer for the world. `covers(request)` is required from a partial provider. |
| Charge a cached answer to the budget | A cache hit costs nothing; refusing it because a budget is spent would break a workbench that only re-reads. |
| Ignore a budget scope or limit the registry does not know | A limit that is silently dropped is a limit that does not exist; the call is refused as `invalid_input` before egress. |
| Let the first registered provider shadow the others | A traveller who enabled the second provider would still be answered by the first, or refused by it. The enabled provider answers, and discovery names every provider that implements a tool. |

## Revisit trigger

- The first provider adapter is written (#68). Its terms — coverage,
  retention, caching and redistribution — must be recorded before the code,
  and a provider whose terms forbid a long-lived personal archive is not
  integrated at all.
- A task needs a field that is not in a tool's input schema.
- A hosted node needs per-tenant provider credentials or durable consent.
- A traveller needs to choose between two providers for one tool, or a fallback
  when the chosen provider does not cover a request.
- A caller needs an HTTP route that invokes a tool; that needs a server-side
  budget policy first.
- The archive's evidence model changes, or a new error code is needed.
