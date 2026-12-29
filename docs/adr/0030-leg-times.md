# ADR-0030 · A leg states the clock someone wrote: local times, an optional arrival date and optional zone names, and nothing derived from them

Status: accepted
Date: 2026-12-18
Amended: 2026-12-29 (#145 an edit to a proposal for a new leg is checked in the queue, Known limits)

## Context

A boarding pass states when a leg left and when it landed, and a traveller who
pastes an itinerary or fills the form has those numbers in front of them. The
archive had nowhere to put them: `date` is a day, and between a day and
"departed at 08:30" there was nothing. Issue #108 asks for the clock of a leg.

Two shapes were available, and only one is a fact the traveller stated:

- **An instant** (`2025-03-01T00:30:00Z`) needs a zone, an offset and a
  conversion. The repository has no zone table, the airport table carries no
  zone, and a conversion would be this build inventing a fact the traveller
  never wrote. It would also make a leg's identity depend on a derived value.
- **A local clock reading** — "08:30, at the airport it belongs to" — is what a
  boarding pass, a confirmation e-mail and a traveller's memory actually hold.
  It needs no conversion, no table and no network.

Three rules of the product constrain the design more than the parsing does:

- A collection unlocks only from a confirmed passenger experience
  ([ADR-0013](0013-schema-v4-flight-facts.md)). A time must not be able to
  move a state, a denominator or a tile.
- The identity key (`date|from|to|marketingCarrier|flightNumber`) decides what
  "the same leg" means. A leg with a clock and the same leg without one must
  stay one leg.
- Nothing pasted leaves the device, and a parser that cannot read a field with
  certainty must say so rather than fill it
  ([ADR-0019](0019-pasted-itinerary-ingestion.md)).

## Decision

### Schema v7: five optional fields and two new types

`flight` gains `departureTime`, `arrivalTime`, `arrivalDate`, `departureZone`
and `arrivalZone`. Every one is optional; a v6 archive normalises with all five
absent, and a leg that states none renders exactly as it did before.

- `time` accepts `H:MM` and `HH:MM` and stores `HH:MM`. Seconds, a 24th hour, a
  meridiem word and a zone offset are refused with `invalid_field`, reason
  `time`: the archive holds a clock reading to the minute, and nothing else.
- `zone` accepts an IANA-shaped name — at most three `/`-separated segments,
  each starting with a letter — and stores it as written. A `+` is allowed only
  where the IANA database itself writes one (`Etc/GMT+8`), so `UTC+8` and
  `+08:00` are refused: an offset is not a zone name. The name is never looked
  up, because there is no zone table and nothing in this build derives an
  instant.
- `arrivalDate` is a `date` that must not precede `date` (refused, reason
  `before_departure`); an arrival date equal to the departure date says nothing
  a missing field does not, so it is dropped rather than stored.

`identity`, `identityFallback` and `conflictFields` are untouched, so
`flightKey` is byte-identical with and without a clock.

### The migration is empty on the way up

`migrations["6"]` declares `up: []` — the fields are optional, so a v6 archive
needs no data step — and `down: [{ op: "drop", keys: [the five fields] }]`. A
v7 archive therefore exports a v6 shape that is lossless for every v6 field, and
a v6 build reads a v7 file it does not understand by dropping the five keys it
cannot place.

### The paste channel reads a clock only where a clock can be written

`findTimes` reads `H:MM`/`HH:MM` where a time can be written — never glued to a
word or a number, the one exception being an ISO date followed by `T`. It
converts an `am`/`pm` marker, and it reports rather than guesses:

- a reading with a zone offset (`08:30+08:00`, `08:30Z`) is not proposed;
- a reading with seconds (`08:30:00`) is not proposed;
- a reading behind a duration or boarding label (`飞行时间 2:30`,
  `boarding 08:30`) is not proposed;
- a clock inside an offset (`+08:00`) is never a second time.

`assignTimes` gives each time its role from the words around it: a time written
right after a date belongs to that date (departure for the first date, arrival
for a later one), a time behind a departure or arrival label belongs to that
label, and anything else is read in the order it was written — with a warning
that says the parser chose. An arrival date is proposed only when the text
states a second date after the departure date and the arrival time is anchored
to it. A time with no anchor, a second departure or arrival time, and an
arrival that precedes the departure without an arrival date each produce a
warning; none of them is silently resolved.

Every proposed time carries a span — the field, the value and the words it was
read from — so the preview shows what was read, and nothing is written until
the traveller approves the proposal. Times count as `detail` facts for line
grouping, and the draft contract gains no field: a clock lives in the proposal
and in the leg, never in a draft of its own.

### CSV, import and the change queue

The five columns are appended to the end of the CSV contract, so an old CSV
imports unchanged and a new export round-trips. The import aliases never use a
bare `departure` or `arrival` — those already mean the airports — and a column
that is present is validated by the schema, never guessed. `CHANGED_FIELDS`
gains the five fields, so a proposal can carry a clock and a traveller can edit
one in the queue.

### What the ledger shows, and what stays out

The leg details show a `时刻` row only when the leg states a time or an arrival
date; a missing half reads `时间未记录`, and a day gap is printed as `(+N)` from
the two stated dates. A `时区` row appears only when a zone was stated. The
form gains two `type=time` inputs, an arrival date and two zone text inputs, and
says that times are airport-local and that no UTC is computed.

Circle's `SHARE_FIELDS` and the verification engine's proposable fields are
unchanged, so a time never leaves the node through a share or a verification
proposal. Device sync derives its content fields from the schema, so the five
fields merge field by field like any other, and the conflict list labels them.

## Consequences

- New: `time` and `zone` in both runtimes, the five fields, `migrations["6"]`,
  `test/leg-times.test.mjs`, four contract fixtures, the clock rows in the
  ledger, the form inputs and the paste-channel reading.
- A traveller can now record when a leg left and landed without the archive
  pretending to know an instant.
- A pasted clock is traceable to the words it came from, and a time the parser
  cannot place is reported instead of written.
- The first-visit bundle is charged only for what the entry document,
  `app.mjs`, `schema.mjs`, `schema-data.mjs`, `changes.mjs` and `workspace.mjs`
  carry, because `ingest.mjs` and `import.mjs` are loaded on demand. The
  measured figure is recorded in [VERIFY.md](../VERIFY.md) and in
  [horizon-3.md](../plan/horizon-3.md).

## Alternatives considered

| Option | Why not chosen |
| --- | --- |
| Store a UTC instant | It needs a zone the archive does not have, and it makes a derived value part of the leg |
| Derive the zone from the airport table | The table carries no zone; a derived zone would be this build's fact, not the traveller's |
| Store a duration | A duration is arithmetic on two times, and a stated duration is not a clock reading; it would be a second source of truth |
| Make the times required | A leg without a clock is a complete leg; the archive must not demand what a traveller may not have |
| Add the clock to the identity key | Two records of the same leg would stop being one leg, and every existing key would change |
| Let the parser resolve an unanchored time silently | The order it was written in is a reading, not a fact; the warning is the honest outcome |
| Round a reading with seconds to the minute | It would store a value the traveller did not write; the archive says what it can hold instead |
| Let the paste channel propose a zone | A zone is a name someone stated, and a paste rarely states one; the form is where it is typed |

## Known limits

- A zone name is checked for shape only. `Asia/Shangai` is accepted and means
  nothing; nothing in this build resolves a zone.
- A time is a clock reading, not an instant: two legs cannot be compared across
  zones, and no duration is computed anywhere.
- The paste channel proposes no zone, and a time written before the date on a
  line is read in the order it was written, with a warning.
- An edit to a value in a proposal for a leg that does not exist yet is checked
  in the queue against the same rules the approval applies, and is refused there
  with its field and its reason (#145, 2026-12-29). An error the item already
  carries — a required field the traveller is not editing, or a value the
  proposal itself states badly — is not the traveller's and is still reported at
  approval.
- The clock is shown in the ledger details and the form; the workspace shell's
  journal row and the share card do not show it.

## Revisit trigger

- A traveller asks for durations, a timeline or a comparison across zones: that
  needs an instant, which needs a zone table with provenance.
- A source states a time with seconds and the archive wants it: the `time`
  type would then carry seconds, and the migration would be a version of its
  own.
- The verification engine (#69) can verify a departure or arrival time: the
  proposable set would gain the clock, and the same "identity before facts"
  rule applies.
- Boarding-pass images (#66) arrive: an image states a clock in a place a text
  parser cannot read, and the same span and warning rules must cover it.
