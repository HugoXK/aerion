# ADR-0022 · A carrier that ceased operating stays collectable: a lifecycle fact that changes a sentence, never a state or a denominator

Status: accepted
Date: 2026-12-17

## Context

Asiana Airlines (OZ) flew its last passenger flight under its own name on
2026-12-16: OZ1073, Tokyo Narita to Seoul Incheon, landed at 22:30. From
2026-12-17 every flight takes a Korean Air (KE) number and the OZ code
disappears; Asiana leaves Star Alliance the same day. Two independent reports
say so — The Korea Herald and RTHK, both dated 2026-12-16 — and both were
checked on 2026-12-17.

OZ is an observed carrier in the pinned airline pack: tier `observed`,
`included: true`, 3,344 departures over the ten months to 2026-07. A traveller
who flew Asiana before that date must still light it, and the entry must still
count. The product had no way to say that a carrier ceased. That leaves two bad
answers:

- Say nothing. A carrier that no longer sells a seat looks exactly like one
  that does, and the pack's own `active` flag — which nothing reads — is the
  only trace of the change.
- Switch `included` to `false`. This is worse than saying nothing.
  `shownState` draws an excluded row with confirmed legs as lit but not
  counted, so a traveller who already flew Asiana would watch a lit, counted
  entry become "lit but not counted", and the denominator would shrink from
  135 to 134. A registry version that changes what a past flight is worth is a
  data-loss event for the collection.

The registry is a pinned window (2025-10 … 2026-09) and the carrier's evidence
is inside it. What happened after the window is a curated fact, not an
observation, and it belongs with the other curated facts in
`data/curation/airlines.json`.

The curated core is the default registry and the packs are fetched on demand,
so a fact that lived only in the pack would be invisible to every traveller
who never switched to the extended catalogue — the default experience.

## Decision

### A curated `lifecycle` fact

A carrier entry in `data/curation/airlines.json` may carry `lifecycle`:
`status: "ceased"`, `date` — the last day the carrier operated under its own
name —, `into` — the code of the carrier that took over, when there is one —,
`basis` and `sources`. The build refuses a lifecycle it cannot read: a status
other than `ceased`, a date that is not a real calendar day (the day is
round-tripped through UTC, so 2026-02-30 is refused), a missing basis, a source
that is not an https URL, an unknown field, and a successor the pack does not
publish or that is the carrier itself. `sameAs` cannot be combined with it,
because a merge folds a reporting code into another carrier and a lifecycle
fact belongs to the published carrier.

### The pack copies the fact and changes nothing else

The pack entity keeps `included: true` and gains `active: false` and
`lifecycle`, with `intoName` resolved from the carrier the pack publishes under
`into`, so a surface prints the sentence without a second lookup. The
denominator, the evidence and every state are what they were. `active` is
published for readers of the file; no product rule reads it.

### The same facts ship as a generated module

`scripts/build-registry.mjs` writes `src/lifecycle-data.mjs` from the validated
pack: `LIFECYCLE`, keyed by the published carrier code. `registry:check` and
the registry test compare it like the packs, so it cannot drift.
`lifecycleFor(code)` in `src/domain/registry.mjs` answers from the active
registry's own copy when there is one and from the module otherwise, so the
fact shows under the curated core, in the asset catalogue and under the pack
alike.

### The runtime refuses a fact it cannot read

`validatePack` in `src/domain/registry.mjs` applies the same checks, so a pack
that carries a malformed lifecycle is rejected as a whole and the curated core
stays in place, rather than a surface printing a guess.

### One sentence, in one place

`lifecycleSentence()` in `src/domain/collection.mjs` turns the fact into
`已停止运营：2026-12-16 之后并入 Korean Air（KE）`, or
`已停止运营：2026-12-16 之后不再以本名承运` when there is no successor. The date
is the last day under the carrier's own name, so the sentence says what
happened after it. It is used in three places and nowhere else:

- the `reason` of a `missing` row in a collection — the only thing in the
  collection model that a lifecycle fact changes;
- the mark-wall tile, under the state chip, so a lit tile is never read as a
  flight still on sale;
- the airline detail page, with the basis and the source hosts printed beside
  it.

### The paste channel flags a leg dated after the cease date

`parseItinerary` takes the facts as `options.ceased` — the parser reads no
file for them — and adds one warning to a segment whose date is after the
carrier's last day: `航司 OZ 在 2026-12-16 之后已停止以本名运营，已并入
Korean Air（KE）；这一段的日期是 2026-12-20，请确认日期或承运人。` A leg that
names an operating carrier is checked under both codes. The warning appears in
the preview and in the report, and changes nothing else: the draft, the
proposal and the leg are exactly what was read. A leg dated on or before the last day is
not flagged, and a carrier the caller does not know is not flagged either.

## Consequences

- `data/curation/airlines.json` 2026.12.13 → 2026.12.17: one `lifecycle` entry,
  for OZ, with both source URLs. `data/registry/airlines.json`,
  `data/registry/index.json` and `src/lifecycle-data.mjs` are regenerated; the
  airline pack still holds 136 carriers, 135 in the denominator, and exactly
  one lifecycle fact.
- Tests: `test/registry.test.mjs` gains five tests (the fact is published and
  the denominator is the same as a build without it; a malformed fact fails the
  build; the successor must be published and cannot be the carrier itself; the
  generated pack carries OZ with `into: KE` and still validates; the generated
  module carries exactly the pack's facts). `test/domain.test.mjs` gains three
  (a leg flown before the date lights the carrier and every state, count and
  percentage equals the control pack without the fact; a malformed lifecycle
  makes `validatePack` false; the fact answers under the curated core and is
  the pack's own fact). `test/ingest.test.mjs` gains three (the warning and an
  unchanged proposal; no warning on or before the last day; no warning without
  the fact, one warning for a leg with two carriers, and nothing for a fact the
  parser cannot read).
- A ceased carrier is collectable forever, and the fact is visible wherever the
  carrier is: the wall, the detail page, and the reason of an unlit row —
  under either registry.
- A carrier that ceased and was never flown stays in the denominator as an
  entry nobody can light. That is a product question, not a data question, and
  it is open; see the revisit trigger.
- The first-visit bundle grows by the generated module and the one lookup:
  `npm run test:perf` measures 195.6 KB → 196.9 KB gzip (49 → 50 files), which
  leaves 3.1 KB under the 200.0 KB budget. The fact's `basis` and `sources` are
  in that module because the detail page prints them under the curated core
  too; a later version may split them out if the budget needs the room.

## Alternatives considered

| Option | Why not chosen |
| --- | --- |
| Set `included: false` for a ceased carrier | An already-lit, counted entry would become "lit but not counted" and the denominator would shrink; a past flight would change worth |
| Leave the carrier out at the next registry version | The window is pinned; a carrier that operated inside it is evidence, and dropping it would erase a collection entry for anyone who flew it |
| Publish the fact only in the curation file | The runtime reads the pack, not the curation; a surface could not print it without a second fetch |
| Publish the fact only in the pack | The curated core is the default; a traveller who never switched to the extended catalogue would see a carrier that looks as if it still flies |
| Hard-code the sentence in the Hangar | A second source of truth that drifts from the pack, and a typo would be invisible |
| Re-date or re-attribute legs flown after the cease date | That is the traveller's record; the product would be inventing a flight it did not see |
| Make the paste warning a blocker | A curated fact about a carrier is not evidence about a leg; the traveller decides |
| Give a ceased carrier a new state (`retired`) | A fifth collection state changes every filter, chip and denominator rule; the fact is a sentence on an existing state |
| Mark the carrier `active: false` and nothing else | `active` is published and unread; a traveller would see no difference at all |

## Known limits

- Only observed carriers can carry a lifecycle fact, because curation is keyed
  by the BTS reporting code. A curated-core carrier that ceases needs a
  curation entry for its code first; the core has none today.
- `into` must be a code the pack publishes. A successor that is not in the
  pack — a carrier with no U.S.-endpoint service in the window — cannot be
  named yet.
- The date is the last day under the carrier's own name, not the day the
  corporate entity dissolved, the day the certificate was surrendered or the
  day the brand stopped being sold. Those are different facts and this one
  says which it is.
- The fact is checked by hand against two news reports. There is no feed: a
  carrier that ceases is added by a curation edit with its sources, like every
  other curated statement.
- A leg dated after the cease date is accepted as written. The paste warning
  keys on the published IATA code, so a paste that names the carrier by its
  ICAO code is not flagged.
- The warning shows only when the paste is parsed. A leg already in the
  archive is not re-examined, and nothing is shown on the record card.

## Revisit trigger

- The product decides what a ceased carrier that was never flown is worth in
  the denominator: keep it as a historical entry, or let it leave with a
  registry version whose window no longer observes it. That decision changes
  this ADR's "changes a sentence, never a denominator" rule for the
  never-flown case only.
- A second carrier ceases, or a carrier returns under its own name: the
  `status` enum is `ceased` alone today and would need a second value with its
  own sentence.
- A successor is not in the pack: either admit it or record the fact without
  `into`.
- A paste names a ceased carrier by an ICAO or reporting code: the warning
  needs the alias table the registry already builds.
- The registry gains a lifecycle feed instead of curation edits: the build's
  hand-checked `basis` and `sources` would become a pinned input like the
  others.
