# ADR-0013 · Schema v4: a draft, an occurrence and a passenger experience are three facts

Status: accepted
Date: 2026-12-16

## Context

`schema/archive.json` is version 3. A leg requires `id`, `date`, `from` and
`to`. Its `status` is `flown | scheduled | cancelled | diverted | unknown`,
with `unknown` as the default. Its identity is date + origin + destination +
marketing carrier + flight number. `source` is a marker on the leg and
`mergeLog` a log on the leg. The collection rule is "a collection unlocks only
from a confirmed leg (`flown` or `diverted`)".

Three things cannot be said in that shape.

- **An incomplete memory.** "2025 国庆去了日本，从杭州飞福冈，回来好像是东航" has no
  flight number, an approximate date and an uncertain return airport. A required
  `date`, `from` and `to` make the traveller invent them or give up.
- **The flight event is not the traveller's presence.** A source that confirms
  a flight operated does not prove that the holder of the ticket boarded. v3
  has one `status` for both.
- **Evidence belongs to a field.** "Booked an A330, flew a 777" is two claims
  with two sources. A leg-level `source` cannot say which source supports
  which field.

The product plan read on 2026-12-16 makes the same diagnosis and warns that
keeping drafts and confirmed flights in one table makes every later agent
feature more expensive. The plan's own example of the failure to avoid is
precise: a flight's operation must never light a collection on its own.

## Decision

### Three records, never merged

| Record | What it states | May unlock a collection |
| --- | --- | --- |
| `FlightDraft` | An unconfirmed memory of a flight the traveller may have taken | No |
| `FlightOccurrence` | What happened to a flight at a time: exists, operated, cancelled, diverted, unknown | No |
| `PassengerExperience` | That the traveller was on it: confirmed by the traveller, evidenced, unconfirmed, disputed | Only when confirmed or evidenced |

A leg is the pairing of one occurrence with one passenger experience.

### Drafts

- Drafts are a separate top-level collection, `drafts`. They are not legs with
  missing fields, and `flights` keeps only legs.
- A draft requires an id and nothing else. It may carry `dateHint` (a year, a
  month, a range, free text), `fromCandidates`, `toCandidates`, carrier and
  type hints, `text`, `artifactIds` and `status`
  (`draft | needs_input | ready | promoted | discarded`).
- A draft is never counted in a hall denominator, a wall tile, a statistic, an
  annual report or a share card.
- Promoting a draft creates a leg through a change set, never by a silent
  write.

### Occurrences and experiences

- The leg keeps `status` as the traveller's own statement, with its meaning
  and values unchanged.
- The occurrence carries its own state, derived at migration and replaceable
  only by evidence: `exists | operated | cancelled | diverted | unknown`.
- The experience carries
  `confirmed_by_traveller | evidenced | unconfirmed | disputed`.
- `evidenced` requires an artefact that names the traveller — a boarding pass,
  an e-ticket, a loyalty statement. A provider's record that a flight operated
  is never evidence of presence.

### Field-level assertions

- `assertions` is a top-level collection of
  `{ subject, field, value, verdict, source, retrievedAt, observedAt?, contentSha256?, supersedes? }`
  using the verdict taxonomy of [ADR-0003](0003-evidence-and-claim.md).
- The leg's flat fields stay the current values. An assertion is the evidence
  trail for one field; it never changes a field by itself.
- A planned and an actual value are separate fields
  (`aircraftPlanned`, `aircraftActual`), each with its own assertions.

### Collection rule

- A collection unlocks only from a passenger experience that is
  `confirmed_by_traveller` or `evidenced`.
- The four collection states, the `unknown` bucket for ledger codes outside
  the registry, and every denominator are unchanged.
- `aircraftActual` and the operating carrier remain the collection
  dimensions. A planned type or a marketing carrier never lights a collection.

### Migration contract

- v3 → v4 is lossless and idempotent. A leg becomes an occurrence whose state
  follows `status` (`flown`/`diverted` → `operated`/`diverted`, `cancelled` →
  `cancelled`, `scheduled`/`unknown` → `unknown`) and an experience that is
  `confirmed_by_traveller` exactly when the v3 rule counted the leg as
  confirmed. Every other field, `mergeLog`, `source` and `revision` are carried
  over unchanged.
- Therefore no collection state, denominator or wall tile changes for an
  existing archive.
- The v3 shape stays exportable, and a v4 archive exported as v3 is lossless
  for v3 fields.
- Raw artefacts are never stored inside the archive JSON. An artefact record
  keeps its kind, origin, received-at, content hash and retention; the bytes
  live on the device or in the upload store.

### What this ADR does not decide

- The change-set, revision and approval mechanics (issue #64).
- How long an artefact is kept.
- The storage engine behind the collections: the existing revision and
  compare-and-swap rules apply to drafts and assertions as they do to legs.

## Consequences

- Readers of `flights` keep every assumption they have today, because a leg
  still requires `id`, `date`, `from` and `to`. The change is additive: three
  collections and one gate.
- The gate moves from `isConfirmed(status)` to the experience state. It is one
  function, and the migration makes it agree with the old rule on every
  existing leg.
- The archive gains `drafts`, `assertions` and `artifacts`, each with a limit
  in `schema.limits`.
- Sync carries the new collections through the same per-field rows. A draft
  never syncs as a leg.
- The interface gains a draft list and an unconfirmed-experience state.
  `Unknown` stays explicit everywhere.
- Verification can fill an occurrence without touching the experience, which
  is the point: "the flight operated" and "I was on it" are different facts.

## Alternatives considered

| Option | Why rejected |
| --- | --- |
| A `draft` flag on a leg with nullable `date`, `from`, `to` | One table and one status enum for two kinds of thing; every reader must handle a leg with no identity. This is the debt the plan warns about. |
| A leg-level `verified` boolean | Cannot say "operated but not flown", "booked type is not flown type", or which source supports which field. |
| Derive the experience from the occurrence (operated ⇒ flew) | The exact error the product exists to avoid. |
| Separate databases for drafts and artefacts | Sync, export, tenancy and backup complexity with no semantic gain. |
| Confidence percentages per field | Fabricated precision; ADR-0003 already rejected it. |

## Revisit trigger

- A traveller needs a leg with no date — a flight they are sure they took and
  whose date is lost. Then `date` becomes optional on a leg with an explicit
  precision, and identity falls back to a generated key. Until then such a
  memory is a draft.
- Calibrated confidence becomes measurable on a large adjudicated corpus
  (the trigger of ADR-0003). The assertion would gain a numeric field; the
  verdict taxonomy stays.
