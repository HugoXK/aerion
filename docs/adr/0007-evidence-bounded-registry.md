# ADR-0007 · Evidence-bounded entity registry

Status: accepted
Date: 2026-12-13

## Context

The collection denominators came from a curated core (`data/taxonomy.json`:
34 aircraft variants of which 30 are included, 27 airlines of which 26 are
included). A ledger regularly contains types and carriers outside that core.
They were shown as `unknown` and could not be collected, so a traveller who
flew a 757-300 or Porter could never light it up.

Widening the denominator by hand would assert coverage nobody verified.
Widening it from an unreviewed source would import that source's errors into
the one number the product is judged by. The programme's veto conditions make
a wrongly unlocked collection a release blocker, so the denominator may only
grow from evidence that is pinned, reviewable and reproducible.

The evidence available on 2026-12-13:

- the pinned BTS T-100 international pack, 12 months (2025-10 … 2026-09),
  service class F, at least one U.S. endpoint per segment;
- a human-reviewed crosswalk from BTS type codes to ICAO Doc 8643 designators
  (`mapped`, `ambiguous`, `unclassified`);
- the pinned CC0 Wikidata entity pack (1,595 airlines with labels, aliases and
  codes).

## Decision

The denominator is the curated core **united with what the pinned window
proves**, and nothing else.

1. **Aircraft admission.** A designator enters the denominator when the
   crosswalk maps its BTS code to exactly one designator, its observed average
   is at least 30 seats per departure, and that average does not exceed a
   curated, sourced `maxSeats` — the largest seating certified in the type's
   *standard* exit arrangement. An optional arrangement that raises the limit is
   recorded in the entry note and deliberately not used.
2. **No guessed metadata.** Every admitted designator needs a curated facts
   entry (`data/curation/aircraft-facts.json`) with manufacturer, family, name,
   engines, widebody, `maxSeats` and `maxSeatsSource`. A designator that passes
   the rules without one fails the build; a facts entry the evidence does not
   admit also fails the build.
3. **Reference entries.** Everything the evidence cannot resolve is published
   as a named reference entry with its reason: an ambiguous BTS bundle, a
   generic label, an observation below the seat threshold, an observation above
   the certified capacity. A bundle whose candidates are all counted through
   their own codes is one bundle-level entry, never a second "not counted" type.
4. **Airline admission and naming.** Every class-F carrier code observed in the
   window enters the denominator. Its name is curated, or the pinned Wikidata
   label when the BTS-reported name resolves to exactly one entity that shares
   a significant word or number with it, or the BTS name verbatim;
   `nameSource` records which. Two entities that share a name are never
   collapsed. A curated pointer (`iata`, `icao` or `entity`) must be
   corroborated by the reported name unless `allowMismatch` carries a basis.
5. **Reporting-code merges.** One carrier can report under several BTS codes.
   A curated `sameAs` folds a reporting code into the collected carrier,
   keeps every reporting code addressable (`reportingCodes`, `mergedFrom`),
   recomputes evidence from the union, and refuses to merge into the curated
   core.
6. **Alternative codes are unique.** IATA, ICAO, BTS and reporting codes must
   each address exactly one entity. The build and the runtime both refuse a
   collision.
7. **Generated, pinned, lazy.** `npm run registry:build` writes
   `data/registry/{aircraft,airlines,index}.json`; the index pins 18 inputs
   with SHA-256, the window and both pack hashes. `npm run registry:check`
   runs in CI. The runtime loads a pack on first use, never precaches it in the
   service worker, and keeps the curated core when a pack is missing or
   invalid.
8. **Scope is stated.** Each pack carries a scope string naming the window and
   the U.S.-endpoint bias, and an exclusions list.

## Consequences

- Aircraft pack: 47 types, 43 in the denominator (30 core + 13 observed), 24
  reference entries. Airline pack: 136 carriers, 135 in the denominator
  (26 core + 109 observed); names 43 curated, 91 Wikidata, 2 BTS.
- The 767-200 stays out. Its only class-F evidence is Air India at 288 seats
  per departure against 255 in the standard exit arrangement (290 with a second
  overwing exit door), and the same carrier reports 340 seats for the 767-300
  while operating neither type, so its type reporting is not trustworthy.
- Porter's two certificates (PD, P3) are one carrier with 23,839 departures;
  both codes resolve to it.
- The denominator is biased toward U.S.-touching international service. A
  carrier that flies only foreign domestic routes is absent, and the scope
  string says so instead of implying global coverage.
- The build fails rather than guesses: missing facts, orphan facts, a model
  number that contradicts the BTS description, an unsourced capacity, an
  unreviewed type code, one code reported under two names, an alias collision,
  a merge with nothing in common, curation the evidence never uses.
- The packs are not activated by the app in this PR. A surface that shows a
  wider denominator must also show its scope; that surface is the Hangar
  (PR-53). Until then the app collects against the curated core.

## Alternatives considered

| Option | Why not chosen |
| --- | --- |
| Curated core only | A traveller who flew a type outside the core can never collect it |
| Hand-extend the core | Asserts coverage without evidence and drifts from the data |
| OpenSky aircraft database | No seat configuration, empty status, free-text operator, CC BY-SA 4.0; a registration is not operating evidence |
| Every Wikidata entity with a code | Codes are not unique and a label is not evidence of operation |
| All BTS designators including bundles | A bundle cannot say which type was flown |
| Seat threshold without a capacity ceiling | An implausible seat count is a reporting error, not proof of the type |
| Drop the curated core | The window is U.S.-biased; the core is the only global part of the denominator |

## Revisit trigger

- A source with global, dated, carrier-and-equipment-level coverage and a
  compatible licence appears.
- The window is refreshed or the crosswalk changes; every admission is
  recomputed from the new inputs.
- A surface needs a denominator the window cannot support, for example a type
  that flies only foreign domestic routes.
- The maintainer decides whether share-alike data may be isolated for an
  airframe census (see `.tmp/opensky/EVALUATION.md`, not committed).
