# ADR-0019 · Pasted itinerary text becomes drafts and a proposal: masked first, resolved only on a code or a full name, and written by the approval queue alone

Status: accepted
Date: 2026-12-17

## Context

[ADR-0017](0017-ledger-change-sets.md) made the approval queue the only writer
of a leg, and schema v6 gave a draft the fields a capture pipeline needs: the
hints it may carry, the artefact it came from and the span every field was read
from. What did not exist was the first capture channel: a traveller who has a
confirmation e-mail, a text message or a screenshot's text has no way in except
the form, one leg at a time.

A paste is also the first place where the product reads text the traveller did
not type field by field. Three things follow, and none of them is negotiable:

- The text carries identifiers that must never enter the archive: a name, a
  booking reference, a ticket number, a frequent-flyer number.
- A field the parser cannot read with certainty must not be guessed. The
  archive's four-state semantics and its `Unknown` are the product's honesty
  contract; a parser that fills a blank silently breaks it.
- Nothing the parser reads may light a collection, move a denominator or change
  a passport. A collection unlocks only from a confirmed passenger experience.

The product already ships what a parser needs: `data/airports.json` (the airport
table every code resolves against) and `data/search-index.json` (4,437 rows of
`[iata, icao, zh, en, flag]`, fetched on demand by the command palette).

## Decision

### The pipeline, and who writes

`src/ingest.mjs` is one module, loaded on demand, that runs
raw text → privacy filter → format detection → segments → fields with spans →
plan against the archive → file. It writes drafts, one artefact and one
proposal. It never writes a leg: the proposal goes through `planChanges` and
`proposeChangeSet`, and a leg exists only after `approveAndCommit`. After the
commit, `markPromoted` names on each draft the leg it became; a draft whose item
was excluded stays as it is, and a proposal that was never applied promotes
nothing.

### The artefact is the digest of the masked text

Redaction runs first and preserves every offset: a masked span is replaced by
as many `•` as it had characters, so a span recorded later still points at the
words that were written. The artefact id is `text-<sha256(masked text)[0..32]>`,
draft ids are `ingest-<sha256[0..12]>-<n>`, and only the masked text is ever
stored — in the draft's own `text`, never in the artefact and never in the
report. The preview states how many spans were removed and of what kind, and
the traveller can clear the paste.

Redaction is label-driven plus the ticket-number shape: booking reference,
ticket number, frequent-flyer number and a name after a name label. A name is
read as up to three Latin words or one Chinese run, and it never takes a token
that is a place, a connector or part of a flight number. Where a decision cannot
be made — a Chinese run that is one token with no fact in it — the whole token
is masked: privacy beats facts.

### Only a code or the airport's own full name resolves

A place resolves automatically when the token is an IATA or ICAO code the
airport table carries, or the airport's own full name in the bilingual index.
Everything else stays a candidate the traveller chooses, even when exactly one
airport carries the words: `placeMatch` returns `{codes, exact, count, how}`,
and `parseSegment` records the candidates with the reason they were offered
(`substring`, `words`, `words-minus-one`). A token that matches more airports
than a draft may hold (10) is a blocker that says how many matched — not a list
of noise and not a silent pick.

A Chinese token that matches nothing falls back to its longest prefix that names
airports, and an English phrase to the intersection with one word dropped; both
produce candidates only. There is no simplified/traditional conversion table
and no new data file: 2,975 of the 4,437 primary Chinese names in the index
carry traditional-only characters, and a table would be one more thing to keep
true. The tail of a long Chinese name that is left after such a token — the
"国际机场" of a simplified paste — matches hundreds of airports; it is dropped
rather than read as a second place, and reported only when a run holds nothing
else.

### A hint is not a fact

A bare equipment token (`A359`, or a single letter and three or four digits
under no airline code) is a hint the traveller confirms in the proposal. Only
explicit 计划/实际 wording sets `aircraftPlanned` or `aircraftActual`. A bare
English cabin word is not read on its own — "First" also begins an airport name
— so a cabin needs a label or a phrase that can only be a cabin. A status comes
only from an explicit word: a future date proposes `scheduled`, a past date with
no status word stays `unknown`, and an approved leg in that state counts for
nothing until the traveller confirms it.

### What the plan refuses

Two routes in one line are a blocker, not a pick. A line with no flight fact in
it — a greeting, a name — never joins a draft. A leg already in the archive
becomes a change to that leg, never a second leg; two rows for one leg propose
one leg. A paste over 20,000 characters is refused before anything is parsed; a
segment is capped at 2,000 characters and 40 spans; the archive limits (2,000
artefacts, 5,000 drafts) are enforced before anything is filed.

### The same text twice

The artefact id is the digest, so the same text is the same artefact and the
same proposal: filing it again while the proposal is pending files nothing, and
once the leg is written the same text proposes nothing at all. A draft whose leg
was already written stays written — a re-paste never turns a promoted memory
back into an open one.

### The surface

`src/index.html` gains one `<details>` under the ledger's drafts: a textarea,
parse, file, download report, clear. The preview shows the masked text, the
fields with the words each was read from, the candidate buttons, and the
problems and warnings of every segment. The module is imported on demand and
precached in the shell (`aerion-shell-v19`) so parsing works offline; the name
index is fetched on demand and the parser still reads codes without it. The
panel is hidden for a viewer. The report carries counts, the digest, the
warnings and a five-segment sample of the fields that were read — never the
pasted text.

A draft that came from a paste is not editable in the hand-written form: that
form has no field for provenance or for the leg a draft became, and saving it
would drop both. A promoted draft says which leg it became.

### Two new refusals in the contract

Schema v6 checks that a provenance span points at an artefact the archive holds
(`draft_span_unknown_artifact`) and that a change item's `draftId` names a draft
that exists (`change_draft_unknown`). Both have a fixture, and
`server/validate_cli.py` answers the same code as the JavaScript.

## Consequences

- New: `src/ingest.mjs`, `test/ingest.test.mjs`, the two contract fixtures, the
  paste panel in `src/index.html` and `src/app.mjs`, `./ingest.mjs` in the
  service-worker shell.
- Tests: `npm test` 426 → 453. The contracts suite is 45 with the two new
  fixtures. `scripts/smoke.mjs` now drives paste → masked preview → proposal →
  report → approval → promoted draft → replay, and checks the panel at 375 px.
- The first-visit bundle is unchanged at 190.1 KB gzip of a 200 KB budget;
  `ingest.mjs` (13.1 KB) and `data/search-index.json` (298,824 B) are on
  demand. The 2.5 MB `data/entities/airports.json` is not loaded.
- A traveller can now bring a whole itinerary in at once, and every leg it
  produces is traceable to the words it was read from.
- The parser needs no model and no network, so it works offline and in a
  static deployment; nothing it reads leaves the device.
- An approved paste can write a leg with status `unknown`. That is the honest
  state for a past date with no status word, and it means the leg does not count
  until the traveller confirms it.
- A hand-written draft and a pasted draft now differ in one visible way: the
  pasted one says where it came from and, once written, which leg it became.

## Alternatives considered

| Option | Why not chosen |
| --- | --- |
| A model extracts the flights | Not deterministic, needs egress and a key, and it fills blanks the product must leave empty ([ADR-0006](0006-local-inference-boundary.md)) |
| Let the parser write legs directly | The approval queue is the only writer; a parser that writes is a second writer with no compare-and-swap |
| Resolve any match that leaves one candidate | A single candidate is still a guess about what the traveller wrote; the choice is one click and it is recorded |
| A simplified/traditional conversion table, or a new alias data file | One more artefact to keep true; the entity pack's 8,651 aliases do not cover it either (PEK has none in simplified) |
| Store the raw paste as the artefact | The artefact would then hold the identifiers the filter exists to remove; the digest of the masked text identifies the same paste |
| Load `data/entities/airports.json` for name matching | 2.5 MB for names the search index already carries, filtered by the airport table the product resolves codes against |
| A server endpoint that parses | Local-first: nothing pasted leaves the device, and the static deployment keeps working |
| Auto-approve a paste whose fields all resolved | "Resolved" is the parser's reading, not the traveller's; the queue is where a human says yes |
| Redact by removing the whole line that holds an identifier | It would delete the facts on the same line; masking the span keeps the leg and loses the identifier |

## Known limits

- Redaction removes what it is told to look for. A name with no label and no
  ticket shape is not masked, and the preview says how many spans were removed
  rather than promising that none is left.
- The parser reads only what the airport table, the bilingual index and the
  active registries carry. An unknown carrier is reported, never dropped; an
  unknown airport code is not resolved.
- Chinese text has no word boundary. A long Chinese name may be split at the
  first fact, and a fragment that matches hundreds of airports is dropped rather
  than offered.
- Two legs on one line, or a route with more than one connector pair, is a
  blocker: the traveller splits the line.
- A paste is text. A CSV export or a JSON document is refused with a pointer to
  the file import; images, boarding passes (#66), mailbox and voice (#74) are
  not part of this channel.
- The spans are offsets into the masked text, which is not stored. A traveller
  who wants to re-read the words behind a draft has the draft's own masked text.
- A re-paste of text whose leg was written proposes nothing; changing a written
  leg is the ledger's edit, not the parser's.

## Revisit trigger

- Boarding-pass images (#66) or a mailbox (#74) arrive: artefacts of another
  kind must carry the same provenance rules, and the same two contract codes
  must cover them.
- A traveller asks for single-candidate partial names to resolve on their own:
  that needs an explicit opt-in and a visible record of what was assumed.
- The airport index gains aliases the product can trust, or a script-conversion
  source with provenance exists: then exactness can be defined on it.
- Real pastes exceed 20,000 characters, 40 spans per segment or 10 candidates:
  the limits are numbers chosen before any evidence, and evidence should move
  them.
- A provider (#68) can verify a parsed leg: verification attaches to the draft
  and the proposal, and must not change what the parser read.
