# ADR-0010 · A wish is a goal, never a collection

Status: accepted
Date: 2026-12-14

## Context

The Hangar answers "what have I unlocked" with a denominator and four states
([ADR-0009](0009-library-collection-artwork.md)). Travellers also plan: an
aircraft, an airline, an airport or a cabin they want to experience next. The
product needs a place to keep those goals and to hand them to the research
agent, and the obvious shortcut — a fifth collection state, or a flag on an
entity — would break the rule that a collection unlocks only from a confirmed
leg.

Two failures are possible and both are veto conditions:

- a wish that unlocks something produces a wrongly unlocked collection;
- a wish that disagrees with the Hangar (the wish says `A321neo`, the ledger
  records `A21N`) makes the product contradict itself in two places at once.

A wish also has to survive an archive that never had one, because a traveller
who upgrades must not lose a ledger to a missing field.

## Decision

1. **A wish is a goal.** It is stored as its own collection, `wishes`, in
   archive schema v3, with a `kind` (`aircraft`, `airline`, `airport`,
   `cabin`), a `code` and an optional `note`. It never unlocks a collection,
   never changes a state and never enters a denominator.
2. **The state of a wish is derived, never stored.** `achieved` comes from a
   confirmed leg, `pending` from an unconfirmed leg, `open` otherwise. Editing
   or deleting a leg changes the wish; nothing has to be migrated when a leg
   changes.
3. **Matching resolves aliases on both sides through the active registry.**
   `canonicalWishCode` maps what the traveller typed and what the ledger
   recorded onto the same canonical code, so a wish and the Hangar can never
   disagree. Aircraft matches on `aircraftActual` only — the same field the
   collection uses; an airline matches the experienced (operating) carrier, and
   a leg whose operating carrier was assumed is reported as assumed.
4. **The collection is optional.** An archive without `wishes` normalises to
   `[]`, and the v2 → v3 migration adds it with `archiveDefault`. A wish list is
   a planning aid, not a ledger field.
5. **A goal reaches the agent through one path.** The Hangar gap strip and the
   gap finder write the *canonical* code into the research brief, append an
   airport to the origins the form already uses, and never submit the form: the
   traveller reviews the brief before a mission is created.
6. **A wish never hides an entity and never blocks anything.** A code the
   active registry does not know keeps the wish and says so, exactly like an
   unknown entity in the Hangar.

## Consequences

- `schema/archive.json` is v3: the `wish` contract, `archive.fields.wishes`,
  `limits.wishes: 500`, the audit kinds `wish.add` and `wish.delete`, and the
  `2` migration. `src/schema.mjs` and `server/schema_runtime.py` stay in parity
  and `test/contracts.test.mjs` covers a valid v3 archive, a duplicate wish id,
  an invalid kind and an archive without wishes.
- `src/domain/wishes.mjs` is the only place that decides a wish state, resolves
  a wish code or writes a wish sentence. The Hangar, the Explore world and the
  agent brief all read from it.
- The Explore world shows the wishlist with its derived state; the Hangar shows
  a gap strip that hands a goal to the agent or adds it to the wishlist, and
  says plainly that a gap only means the archive has no record.
- The research phases shown in the agent panel are derived from the validated
  result (`executionStatus.plan.steps` and `toolResults`), so the server
  contract does not change and an unvalidated or discarded run shows no phase.
- A wish is not evidence: nothing in the product claims that a wished-for route,
  aircraft or fare exists.

## Alternatives considered

| Option | Why not chosen |
| --- | --- |
| A fifth collection state, "wanted" | A wish would then read as a collection state and could be counted in a denominator |
| Store `achieved` on the wish | Editing or deleting a leg would leave a stale state that contradicts the ledger |
| Match on the raw string the traveller typed | `A321neo` and `A21N` would disagree with the Hangar |
| Make `wishes` a required field | An older archive would fail to load instead of normalising to an empty list |
| Let the gap strip create the mission directly | The traveller would lose the review step that keeps a mission a decision |
| Put wishes in browser storage only | A wish would not survive a device change and would not be part of the archive the traveller backs up |

## Revisit trigger

- A traveller asks for a wish to remind them (a date, a route, a price ceiling),
  which would make a wish more than a goal and would need its own evidence
  rules.
- A wish becomes shareable, which would make it a social object and put it
  under the Circle's privacy rules.
- The registry gains an alias source that cannot resolve a code both sides
  agree on, so the canonical mapping needs a second source.
