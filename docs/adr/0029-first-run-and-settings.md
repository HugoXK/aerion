# ADR-0029 · The first run opens three real doors, and a dismissal is an optional settings key

Status: accepted
Date: 2026-12-18

## Context

An archive with no flight is a dead end. The overview page answered it with a
single call to action — “点亮第一家航司 · 记录飞行” — which names a result the
traveller cannot yet see and leaves the two other channels undiscoverable.
Measured on `9d10a6f` at 1440×1000 and 390×844: an empty archive showed one
button and one sentence, and no path from zero to the first lit collection.

Three rules constrain the fix.

- **Nothing may be invented to fill the gap.** A sample flight, a placeholder
  number or an invented date on the page would read as data the archive holds.
  A collection still unlocks only from a leg the traveller confirmed
  ([ADR-0013](0013-schema-v4-flight-facts.md)).
- **Every top-level archive key so far came with a schema version**: `wishes`
  in v3, `drafts`, `assertions` and `artifacts` in v4, `changeSets` in v5. A
  dismissal is an interface preference, not a ledger fact, and a version bump
  would migrate every archive in the field for a preference.
- **The first-visit budget is 200 KB gzip** and is never raised to make room for
  a feature. After [ADR-0008](0008-lazy-view-mounting.md) and the on-demand
  annual review the entry graph had 5,679 bytes of headroom.

## Decision

**Three doors, no new flows.** The overview shows three cards — paste, import,
add — while the archive holds no flight of any status, no draft and no proposal
waiting for a decision, and the traveller has not dismissed them. Each card
opens a channel that already exists: the paste panel on the ledger page
(`#ingest`), the file chooser of the import pipeline (`#import`) and the add
route (`#/add`). The cards implement no flow of their own; a door waits for the
router to mount the world it belongs to. While the cards show, the single call
to action they replace is hidden, because it repeats what the third card says.

**The cards carry no data.** `test/first-run.test.mjs` proves that neither the
copy nor the static section in `src/index.html` contains a digit, a date, a
flight number or any Latin word that could be read as a code, so an empty
archive can never be read as one that already holds a leg.

**A read-only archive never sees them.** A viewer in a workspace and an archive
shown offline without write access are read-only; the cards would offer to
write.

**The first confirmed leg is named from its own data.** When a change turns an
archive with no confirmed flight into one that has one, the unlock panel names
that leg — route, date, carrier, aircraft — and states a missing field as
missing. When the operating carrier was never recorded the sentence says that
the marketing carrier is shown and why; it does not promote the marketing
carrier to an operator. The sentence never changes a state, a collection or a
denominator, and it is shown once.

**The dismissal is an optional `settings` key, without a version bump.**
`settings.firstRunDismissedAt` is a datetime. An additive optional key costs an
older build nothing: a build that does not know it ignores it, and a value this
build cannot read is dropped rather than refusing the archive. It is not a
ledger fact — no collection, statistic, passport or share card reads it, and
writing it adds no audit entry. The v3-compatible export drops it. If a setting
ever has to be authoritative, that setting moves to a new version on its own.

## Consequences

- The first-visit set grows by one file. `first-run.mjs` (1,775 B gzip) and the
  entry text it adds measure 50 files and 202,186 gzip bytes against 204,800 —
  2,614 bytes of headroom, down from 5,679.
- `normalizeArchive` and `normalize_archive` return `settings`; the contract
  fixtures, the service, the sync merge and the migration manifest carry it, and
  `docs/MIGRATIONS.md` records why the version did not move.
- The shell precache gains `./first-run.mjs` and moves to `aerion-shell-v22`,
  because the module is part of the first visit and an offline reload must
  still find it.
- A shared workspace stores one dismissal: it lives with the archive, so it
  applies to every member of that workspace, and there is no control that
  brings the cards back.
- The sentence “第一条航线 … 已画在地图上” is true under the default atlas
  filters; a traveller who has hidden flown routes will not see the line.

## Alternatives considered

- **A sample or demo flight.** Rejected: it would be fabricated data on a page
  whose purpose is to say that the archive is empty.
- **Bump the schema to v7 for the setting.** Rejected: the key is optional and
  additive, and a bump would migrate every archive in the field for an
  interface preference — and would push the leg-times work (#108) to v8.
- **Keep the dismissal in `localStorage` outside the archive.** Rejected: in a
  workspace the archive is the unit that follows the traveller, and a second
  store would have to be reconciled with the offline mirror and the export.
- **A modal or a guided tour.** Rejected: a modal blocks the page the traveller
  came to read, and a tour explains buttons instead of opening them.
- **Auto-accept a proposal so the first leg appears sooner.** Rejected: a
  proposal is not a leg until the traveller approves it.

## Known limits

- In a shared workspace the dismissal is archive-wide (see Consequences).
- The cards are Chinese-only; the bilingual palette is separate work (#114).
- The ledger page's own paste copy still says “不联网、不调用模型” while the
  parser loads the search index from the node on a first paste. The card
  written here does not repeat that sentence; the page's wording is unchanged.
- Only Chromium was measured, through the Playwright build the gates use.

## Revisit trigger

Re-open this ADR if a setting has to be authoritative, if a second setting
appears, if the first-visit headroom forces `first-run.mjs` to load on demand,
or if a control that brings the cards back is asked for.
