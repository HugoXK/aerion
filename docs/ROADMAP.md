# Draft issue backlog and PR plan

Live tracker: https://github.com/HugoXK/aerion/issues. Issues #1–4 were created and draft PR #5 opened. The table below breaks out acceptance areas, not individual remote issue numbers.

| Issue | Scope | Acceptance |
|---|---|---|
| 01 Foundation | independent repo, local-first ledger and validation | CRUD, persistence, unit tests |
| 02 Atlas | projection, antimeridian, filters and stats | polar/long-haul test, source notice |
| 03 Collections | carrier/type codes, counts, public profile | private fields excluded and widget validates |
| 04 Import/export | CSV preview/dedupe and JSON full restore | invalid rows reported, no partial replacement |
| 05 Mission | rule engine, state and CLI | repeat execution, bounded evidence |
| 06 Quality | CI docs and verification | verified build, tests, no claims of unrun CI |
| 07 Global data | versioned verified airport/airline/type catalogues | source and catalogue coverage, license and update checks |
| 08 v1.0 release | test deployment, browser automation, accessibility, durable state, scheduler | security review and release checks accepted |

Proposed PR: `codex/v0.9-foundation -> main` (draft). Include local results, limitations, and review of data rights, persistence and public privacy boundary. Release only after issue 07 and 08.
