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
4. **Artwork ships with provenance, and the checksums live beside it.**
   `assets/manifest.json` records, per asset, its source, its attribution, its
   licence note, its variants and — for aircraft — its orientation, whether it
   may be mirrored and its tone. `assets/manifest.sha256.json` records the
   SHA-256 and the size of every file the manifest names. `npm run data:verify`
   refuses a pack whose files do not match their checksums, whose entries lack a
   source, an attribution or a licence note, or whose directory holds a file
   nobody can attribute. The product shows the attribution on the entity detail
   page, and `ATTRIBUTION.md` carries the credits and the removal path. Marks
   are used for identification only; no endorsement is claimed or implied.
5. **An asset that fails its own gate is not shown.** An entry without a
   source or a licence note, and an aircraft profile that faces the wrong way
   and is not declared mirrorable, are reported as pending with the reason. A
   file that draws almost nothing is refused when the pack is built, so an
   empty plate is never published as artwork.
6. **The plate follows the ink; the mark is never recoloured.** The pack
   measures the tone of every mark. A mark drawn in light ink is placed on the
   inverse plate, a mark drawn in ink on a paper plate that stays light in both
   themes, and a typographic stand-in keeps the surface it is printed on. The
   tone decides the plate and nothing else.
7. **Greyscale is rendering, not a second asset, and one predicate decides
   it.** `isLit(state)` in `src/domain/experience.mjs` is the only place that
   says what "unlocked" means: a confirmed leg. Every plate, exhibit, wall tile,
   stage figure and detail plate takes `data-lit` from that predicate, and the
   stylesheet filters **the picture only** — the `img` and the decorative
   stand-in — in greyscale at half opacity. A filter on the plate itself would
   also dim the 素材待补 note printed beside a stand-in and take it below the
   contrast ratio the audit requires (measured 6.20:1 → 3.61:1 with
   `brightness(.55)` on the plate). A lit plate is keyed with the accent line.
   The code, the name and the state word are never filtered, and every tile
   prints its state as a word, so a grey picture is never the only signal.

   **A confirmed leg lights an entity the registry does not count.** The
   registry decides what enters a completion figure; it does not decide what a
   traveller flew. A type or airline the registry keeps out of the figure is
   drawn lit when a confirmed leg carries it, in a group of its own
   (`已飞 · 不计入完成度`), on the stage shelf, on the wall and on the detail
   page, with the dataset's reason beside it. Completion figures stay
   counted-only, so the ratio never changes because of this rule.
8. **A vector mark is framed to what it draws, and only the frame changes.**
   The supplied vector marks are drawn on a square artboard while the wordmark
   occupies a thin band of it, so a plate that shows the whole artboard shows a
   mark a few pixels tall. The pack rewrites the root `viewBox` to the box the
   geometry occupies, with a margin that follows the shorter side and never
   leaves the artboard. No coordinate, path, colour or attribute other than
   `viewBox` changes, the original artboard is recorded as `sourceViewBox`, and
   a file whose geometry cannot be measured exactly — a transform, a stroke, a
   shape other than a path, a path the parser does not understand — is shipped
   untouched. `scripts/lib/svg.mjs` measures the geometry without a renderer; a
   browser pass only confirms that each file still draws and fills its frame.
9. **A picture fills its plate, and a raster file is never enlarged beyond
   twice its own pixels.** The image takes the plate's content box with
   `object-fit: contain`. A `.png` carries an inline `max-width`/`max-height` of
   twice its recorded pixel size, so a small file stays crisp instead of being
   blown up; a vector has no pixel size and fills freely; the detail plate stops
   a picture at 560 px, because a detail page is a display case and not a
   billboard.
10. **The library is a passenger library.** A traveller collects the airlines
    they have flown, so a cargo-only operator is neither listed nor shipped:
    the mark wall must not show an integrator nobody can board. Neither source
    archive carries a cargo flag, so the list is curated in
    `scripts/lib/cargo.mjs` and every entry records its reason. Two rules bound
    it: a code the active registry lists as an observed passenger carrier is
    never excluded, whatever the list says; and a name that says cargo or
    freight is excluded on its own, because a directory of sellable flights is
    not an authority on what an operator is. Nothing is excluded for a vague
    name — an airline called "Express" may well carry passengers — and a code
    that two operators share keeps the passenger one. The catalogue records
    what was kept out, with the reason, so the decision is reviewable rather
    than hidden.
11. **The library is built by a versioned rule, and every entry it leaves out
    is published with the signal that left it out.** The rule lives in
    `scripts/lib/passenger.mjs` (version `2026.12.15`) and reads a pinned
    Wikidata extract: 12 queries in `data/library/query`, cached in
    `data/library/raw` with the endpoint, the fetch time and the hash of each
    result. The scope is the whole subclass tree of "airliner" with a label,
    and every airline with an IATA designator and a label; the rule then lists
    civil airliner types and civil passenger airlines. The pack
    `data/library/passenger-library.json` carries the listed entries, the
    excluded ones with `kind`, `via` and `reason`, and the airlines that are
    out of scope because a flight record cannot name them. The pack is
    reproducible from the pinned results and the two registries alone:
    `npm run library:check` fails when the pack, the manifest or a hash drifts.
12. **Signals have weights, and the weights are part of the rule.** A canonical
    name or designator that says freighter, military, private or
    special-purpose is hard, and so is a type nobody built. A class, a use, an
    operator, a description, an alias and a parent are soft, in that order, and
    a statement that the type carries passengers overrides all of them. A
    commercial use or a civil operator overrides a soft signal except a
    description, because "commercial aviation" is true of a freighter too. A
    description that names an armed force as the type's user is read as
    military; an alias never carries a military signal; an operator the library
    itself lists as a passenger airline is never a military operator; and a
    parent passes its verdict on only when the rule excluded the parent as
    military on the parent's own statements. A class of airliner is in the
    scope and is left out as "not a type", so the scope query stays the only
    thing that decides what exists.
13. **A designator is published only when the product's own aircraft registry
    knows the code and exactly one listed type claims it.** Wikidata does not
    model ICAO 8643 on aircraft items, and an alias of the right shape is not a
    designator: "C-32A" is the US Army's name for the DC-2. Every candidate
    stays in the pack with its state — `registry`, `ambiguous`, `unverified`
    or `none` — so a reader can see why no designator was published.
14. **A listing that overrode something is published as well.** An airline the
    rule lists although the curated list would have left it out, and an airline
    listed because the active registry lists its code as an observed passenger
    carrier, are published under `listed`, with the reason. A wrong curated
    line is otherwise invisible, because the listing looks like any other.
15. **The library states the date its source can stand behind, and no later
    one.** The mirror publishes no dump date, so `latestAvailable` is the day
    the pinned extract was retrieved; `data/sources/library.json` records the
    endpoint, the per-query hashes and the fetch times, and the generated date
    table carries the row. A unit test fails when the extract is older than the
    cadence the manifest declares.

## Consequences

- `src/hangar.mjs` owns the Hangar; `src/domain/registry.mjs` exposes
  `useCoreRegistries()`, `registryStatus()` with source, state, scope,
  exclusions, sources and window, and the packs stay out of the service-worker
  shell.
- The three concepts are staged, never merged. The Hangar entrance states the
  entity library, the collection and the picture coverage as three figures,
  each with its own scope line; the rooms are aircraft, airlines, airports,
  families, the mark wall and the catalogue; and the family room shows a
  variant outside the denominator with its own stamp instead of dropping it.
  A room regroups the same state rows — it never recomputes a state.
- The catalogue is a **library tier**, never a denominator:
  `data/catalogue/airlines.json` lists every airline the product can name and
  show a mark for, and the Hangar shows it as a paged mark wall. A collected
  catalogue airline is shown as collected and outside the active denominator;
  its detail page states the tier and loads no intelligence, because a mark is
  an identity and never evidence of current service.
- `scripts/build-assets.mjs` generates the pack from the two source archives
  and enforces the gates: identity match, opacity, tone, orientation, framing,
  and the passenger-library rule. The archives are not in the repository; the
  generated pack is.
- 635 of the 731 vector variants are reframed; the rest already fill their
  artboard. Every shipped frame contains everything its source artboard showed
  (worst crop 0.000000 units), and the smallest share of a frame that a drawing
  fills is 96.9%. `test/asset-pack.test.mjs` asserts both, and that the manifest
  records the frame that ships.
- 83 source entries are kept out of the library as cargo-only or not an
  airline; four IATA codes are shared with a passenger operator, which is the
  one the library keeps. The catalogue states the scope, the count and the
  reasons, and `test/asset-pack.test.mjs` asserts that no shipped entry names a
  freight operator and that registry evidence always wins.
- `test/domain.test.mjs` keeps asserting the status fields that existed before
  the extension; the new fields are additive.
- `src/domain/experience.mjs` is the single source of the lit state, of the
  experience sentence and of the wall's view (tally before filter, state filter,
  code / name / experienced-first / relevance order). `src/style.css`
  implements §7 on `img` and `.plate-mark` only, and the visual baseline
  records the Hangar components in their current state.
- An entity the registry keeps out of the completion figure is drawn lit when a
  confirmed leg carries it, and the family room marks that variant `已飞 ·
  不计入`. `test/experience.test.mjs` asserts the rule: flown, lit, `counted:
  false`, with the reason.
- The visual baseline gains the Hangar components (strip plate, denominator
  switch, chip, exhibit, collection states, folded list) through the design
  gallery, so a token regression in the Hangar fails the same gate as any
  other component.
- Shipping marks means the repository carries third-party trademarks. The
  manifest, the credits and the removal path exist so a rights holder can ask
  for a change and get it; the licence note states plainly that the marks
  belong to their owners. The raster archive records an identity match only:
  its upstream licence statement was not verified, and the manifest says so.
- Coverage will be partial for a long time: the pack carries 12 aircraft
  profiles and 593 airline marks against a denominator of 43 types and 135
  carriers. The product states the ratio instead of hiding the gap.
- The library knows 985 aircraft types and 2,569 airlines. Of 1,816 types in
  scope, 831 are left out (557 military, 85 freighter, 61 not built, 57 classes
  of airliner, 50 private, 21 special-purpose); of 2,781 airlines in scope, 212
  are left out (195 cargo, 9 helicopter, 8 private) and 5 are out of scope for
  want of a valid IATA designator. Every one carries the signal that left it
  out. The widened scope added 178 types the old two-class scope did not
  return (99 of them listed), among them the Tu-104, the 747-100, the A320, the
  A330neo and the Superjet 100.
- 28 listed types carry a designator the registry knows; 9 are ambiguous, 119
  are unverified and 829 have no alias of that shape. Seven registry types
  (A388, BCS1, BCS3, E290, E295, DH8D, E175) are named by no listed item: the
  mirror files them under another name or not at all, which is not the same as
  absent. One registry airline code (4C) has no listed item, because the mirror
  files LATAM Colombia under LA.
- The curated list changed with the rule: the Aero K line (RF) was wrong and is
  gone, 748 Air Services was added under the code the mirror gives it (H4), and
  two DHL cargo subsidiaries the mirror files as plain airlines (D5, L3) were
  added. A curated line names its operator, so the other airlines that share
  those codes stay listed. The committed catalogue still records RF as kept out
  as cargo; the next asset build drops that line.
- Known limits of the rule, measured: it reads English labels and descriptions,
  and one item's only description is Czech text tagged `en`; 719 types and 1,061
  airlines have no Chinese label, and 6 types and 129 airlines have no
  description; 11 listed types share an English name with another listed item;
  IATA codes are shared by several items in the mirror; a helicopter airline is
  left out as a policy choice, not as a fact (9 items); and an operator the
  mirror files as a plain airline with no cargo statement is listed unless a
  curated line names it.

## Alternatives considered

| Option | Why not chosen |
| --- | --- |
| One "completion" number on the page | Conflates the library with the collection and hides the denominator's scope |
| Hide entities without artwork | Image coverage would decide what can be collected |
| Ship only public-domain data and no marks | The product cannot identify an airline visually; the user asked for the supplied marks to be used |
| Redraw or recolour the marks | Does not change ownership and can make a mark misleading |
| Put every mark on one plate | A white airframe or a pale logo disappears on paper, and an ink logo disappears on midnight |
| Reframe a vector mark in the browser, with `object-view-box` or a wrapper | The frame would depend on the browser, and Safari support on a phone is not certain enough to ship |
| Leave the artboard and letterbox it in CSS | The plate shows the artboard instead of the mark: 439 of the 755 supplied variants draw in less than 60% of the artboard's height |
| Crop the raster files to their ink | It would resample or rewrite third-party pixels; the plate caps the upscale instead |
| Activate the evidence pack by default | The wider denominator is U.S.-biased and would be read as global coverage |
| Bundle artwork into the app shell | The shell budget and the first paint would pay for assets most sessions never show |
| List every operator the archives carry, cargo included | A traveller cannot board an integrator, so the wall would show operators nobody can collect |
| Derive "cargo" from a directory of sellable flights | That directory is not an authority on what an operator is (Cargolux appears in one), and a name is not evidence in the other direction either — the list is curated, reasoned and reviewable |
| Query Wikidata at request time | The app must work offline, and a SPARQL endpoint is not a reproducibility boundary |
| Keep the two-class scope (`aircraft family`, `aircraft model`) | The mirror files types outside both classes — Tu-104, 747-100, Superjet 100, A330neo, A320 — so the library was missing types a traveller has flown |
| Publish an alias of the right shape as the designator | "C-32A" is the US Army's name for the DC-2 and "UC-85" a military name for the Lockheed Orion; an alias is not an ICAO 8643 designator |
| Leave classes of airliner out of the scope query | The scope query is the reproducibility boundary; a class that is in scope and left out with a reason is reviewable, a class nobody sees is not |
| Read "air taxi", "express" or a military-looking alias as an exclusion | Maldivian Air Taxi and 联合航空快运 carry passengers, and Wikidata lists military designations of civil types among their aliases |
| Infer the dump date from the fetch date | The mirror publishes no dump date; the pack prints the retrieval day and says what that date is based on |

## Revisit trigger

- A rights holder asks for a mark to be changed or removed.
- A source with a compatible licence offers aircraft profiles for the types
  that are still pending.
- The evidence window is refreshed, or a second denominator (for example a
  global airframe census) becomes available.
- A surface needs artwork that the orientation gate rejects, which would mean
  the gate is too strict rather than the asset wrong.
- A pack ships a mark whose ink the tone measure cannot decide, which would
  mean the plate rule needs a second measurement rather than a guess.
- A source ships a vector mark that uses a construct `scripts/lib/svg.mjs` does
  not measure, so the unmeasured counter is no longer zero and the frame has
  to be measured by a renderer.
- A source with an authoritative cargo or passenger flag appears, so the
  curated list can be replaced by evidence.
- Vector aircraft artwork arrives. The 2× raster cap and the 560 px detail
  plate in §9 are rules for files that have pixels; a vector profile needs its
  own rule, and the stage credit that states a pixel count must not print one.
- A traveller logs a leg on an operator the curated list keeps out, or a
  rights holder says a mark is misattributed.
- A source states an authoritative cargo or passenger flag, or an ICAO 8643
  designator on aircraft items, so the rule can read instead of curate.
- The mirror publishes a dump date, so the pack can state how current the
  extract is instead of the day it was retrieved.
- A traveller reports a listed operator that carries no passengers, or a type
  that is left out although it is a civil airliner.
- Helicopter airlines are to be listed: the rule leaves them out as a policy,
  and the switch is one kind in `scripts/lib/passenger.mjs`.
