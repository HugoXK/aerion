# ADR-0009 · The library, the collection and the artwork are three things

Status: accepted
Date: 2026-12-14

## Context

The Hangar shows three numbers that used to be one: what the active registry
knows, what the traveller's confirmed legs unlock, and which entities have a
usable picture. Collapsing them produces the two failures the programme treats
as veto conditions:

- a traveller sees "30 / 34" and reads it as "I have flown 30 of the 34 types
  that exist", when the denominator is a curated window that cannot say that;
- an entity without artwork disappears from the collection, so image coverage
  silently decides what can be collected.

The entity packs also changed what "the registry" means: the curated core and
the evidence pack are different denominators with different scope, and a
surface that shows one while implying the other is wrong even when both
numbers are correct.

Separately, the product now ships third-party marks. Airline logos and
manufacturer side profiles are trademarks and, where applicable, copyrighted
works of their owners; they are used to identify the airline or the aircraft,
never to imply endorsement. That is a different kind of statement from the
registry's evidence claims, and it needs its own provenance, its own
attribution and its own removal path.

## Decision

1. **Three concepts, three surfaces.** The Hangar states them separately and
   never merges them: the *library* (entities in the active registry, with
   version and scope), the *collection* (entities unlocked by confirmed legs,
   with the denominator that produced the number) and the *artwork coverage*
   (entities with a usable mark or profile).
2. **A missing picture never hides an entity and never blocks a collection.**
   An entity without artwork is shown with a typographic stand-in that says
   the artwork is pending. Image coverage is reported as its own ratio.
3. **The denominator is a choice, and the choice is visible.** The curated
   core is the default. The evidence pack is activated by an explicit,
   persisted switch, and the scope, the observation window, the exclusions,
   the sources and the U.S.-endpoint bias are shown next to the switch. A pack
   that cannot be loaded leaves the core in place and says so.
4. **Artwork ships with provenance.** `assets/manifest.json` records, per
   asset, its source, its SHA-256, its attribution, its licence note and — for
   aircraft — its orientation and whether it may be mirrored. The product
   shows the attribution on the entity detail page and lists the sources in
   the credits. Marks are used for identification only; no endorsement is
   claimed or implied.
5. **An asset that fails its own gate is not shown.** An entry without a
   source or a licence note, or an aircraft profile that faces the wrong way
   and is not declared mirrorable, is reported as pending with the reason.
6. **Greyscale is rendering, not a second asset.** A not-yet-flown entity uses
   the same file as the flown one, filtered in CSS, so a state can never
   disagree with the picture.

## Consequences

- `src/hangar.mjs` owns the Hangar; `src/domain/registry.mjs` exposes
  `useCoreRegistries()`, `registryStatus()` with source, state, scope,
  exclusions, sources and window, and the packs stay out of the service-worker
  shell.
- `test/domain.test.mjs` keeps asserting the status fields that existed before
  the extension; the new fields are additive.
- The visual baseline gains the Hangar components (strip plate, denominator
  switch, chip, exhibit, collection states, folded list) through the design
  gallery, so a token regression in the Hangar fails the same gate as any
  other component.
- Shipping marks means the repository carries third-party trademarks. The
  manifest, the credits and the removal path exist so a rights holder can ask
  for a change and get it; the licence note states plainly that the marks
  belong to their owners.
- Coverage will be partial for a long time: the archive carries 12 aircraft
  profiles and 230 airline marks against a denominator of 43 types and 135
  carriers. The product states the ratio instead of hiding the gap.

## Alternatives considered

| Option | Why not chosen |
| --- | --- |
| One "completion" number on the page | Conflates the library with the collection and hides the denominator's scope |
| Hide entities without artwork | Image coverage would decide what can be collected |
| Ship only public-domain data and no marks | The product cannot identify an airline visually; the user asked for the supplied marks to be used |
| Redraw or recolour the marks | Does not change ownership and can make a mark misleading |
| Activate the evidence pack by default | The wider denominator is U.S.-biased and would be read as global coverage |
| Bundle artwork into the app shell | The shell budget and the first paint would pay for assets most sessions never show |

## Revisit trigger

- A rights holder asks for a mark to be changed or removed.
- A source with a compatible licence offers aircraft profiles for the types
  that are still pending.
- The evidence window is refreshed, or a second denominator (for example a
  global airframe census) becomes available.
- A surface needs artwork that the orientation gate rejects, which would mean
  the gate is too strict rather than the asset wrong.
