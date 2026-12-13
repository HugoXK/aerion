# Horizon 3.0 — product experience overhaul

Programme plan for turning Aerion from an aviation archive with a dashboard
shell into a personal aviation museum, flight atlas, logbook and exploration
companion. Each phase is one reviewable PR with its own evidence; nothing here
is a single "rewrite everything" change.

Baseline: `main` at `87e2b5e` (PR-50 merged as #47). Before-state screenshots of
all 13 routes at 1440/1024/768/390 in light and dark are in
`.tmp/horizon3/before/` (104 PNGs, evidence only).

## Principles

1. Aviation entities first, geography first, personal experience first.
2. Evidence before assertions. Unknown stays unknown and is never filled in.
3. A collection unlocks only from a confirmed leg (`flown` or `diverted`).
4. Privacy by design: sharing never leaks dates, seats, registrations or future
   trips by default; no network egress; the PWA never caches private API data.
5. No generic SaaS dashboard, no uniform card grid, no decorative gradients,
   glassmorphism or neon. Precision comes from proportion and real assets.

## Decisions

| Topic | Decision | Why |
| --- | --- | --- |
| Information architecture | Six worlds: Journey, Atlas, Logbook, Hangar, Explore, Passport. Coverage, Knowledge, Billing, Settings, Workspace and Sync move under an account menu and a settings centre. | Twelve primary entries mixed user tasks with infrastructure. |
| Routes | Every existing hash keeps working (`#/overview`, `#/ledger`, `#/collections`, `#/research`, `#/profile`, `#/annual`, `#/circle`, `#/coverage`, `#/knowledge`, `#/billing`, `#/settings`, `#/detail/...`). Worlds are canonical; old hashes are aliases. | Deep links, browser history and shared links must not break. |
| Palette | Midnight Aviation: Midnight `#0B1524`, Hangar `#132235`, Flight Deck `#1B3047`, Champagne `#D6B47A`, Runway Cyan `#60D6E8`, Signal Amber `#F2AD52`, Porcelain `#F5F4EF`, Titanium `#99AABD`, Ink `#142232`. Scenario surfaces are semantic roles with light and dark values, not per-page themes. | The warm paper/ink/vermilion system reads as an archive publication and resembles the other products in the portfolio. |
| Typography | Sans for brand and interface, mono for IATA/ICAO/flight numbers/times/parameters, serif only for commemorative surfaces (annual, passport). System stacks only; no webfont download. | No network egress, and the offline shell must not depend on a CDN. |
| Aircraft orientation | Side profile, nose to the right, transparent background. | Matches the house-livery artwork already collected; mirroring would flip logos and titles. |
| Collection semantics | Airline = operating carrier; aircraft = `aircraftActual`; marketing carrier, registration and livery are separate dimensions; denominators are versioned. | `isFlown()` counts `unknown` as flown and `airlineCodesOf()` merges marketing and operating carriers; both would mis-light a collection. |
| Framework | Native ESM and the Python service stay. Split the shell, router, views, aviation components, domain and styles progressively; add `mount/update/unmount` view lifecycles. | No evidence that the current stack cannot deliver the design. |

## Asset and trademark policy

- The repository ships **no third-party airline marks and no manufacturer
  artwork**. Soaring Symbols licenses its catalogue data under MIT but states
  that the marks are unlicensed trademarks; `rcemu/airline-logos` and
  `sexym0nk3y/airline-logos` have no licence; the Boeing reference images were
  extracted from a conference PDF at 245–448 px wide.
- Licensed **data** may be used: the Soaring Symbols catalogue (MIT), Wikidata
  (CC0, already pinned) and OurAirports (public domain).
- Marks and artwork load from a local, git-ignored asset pack with a provenance
  manifest, per-asset attribution and a removal path. A missing asset shows an
  honest "no artwork" state or a typographic monogram; it never removes the
  entity and never blocks a collection.
- Aircraft artwork must be a verified side profile of the exact variant.
  Photographs, white templates, generic silhouettes and stretched variants are
  rejected. Catalogue, asset and collection coverage are reported separately.

## Generated imagery

Image generation is used only where it asserts no aviation fact: commemorative
covers, empty-state atmosphere, share-card backgrounds and editorial headers.
Every generated file is labelled as an illustration in the asset manifest. It is
never used as type-specific aircraft artwork, an airline mark or research
evidence.

## PR stack

| PR | Branch | Scope | State |
| --- | --- | --- | --- |
| PR-51 | `feat/horizon-foundation` | Tokens 3.0 (Midnight Aviation, scenario surfaces, type roles), six-world navigation with route aliases, account menu, command palette, shell modules | Planned |
| PR-52 | `feat/collection-domain` | Entity registry (licensed data only), asset registry, `collection-state` module, versioned denominators, corrected collection statistics | Planned |
| PR-53 | `feat/hangar` | Aircraft, airline and airport halls; collection states; exhibit detail; fleet compare; family tree; local asset-pack loader | Planned |
| PR-54 | `feat/explore` | Aviation-native research entry, Aviation Brief, wishlist, collection-driven discovery, Research Inspector | Planned |
| PR-55 | `feat/journey-atlas` | Journey home with route hero and next departure, Flight Replay, Atlas workspace modes, timeline and drawers | Planned |
| PR-56 | `feat/logbook` | Timeline, boarding pass and table views, trips, progressive quick entry | Planned |
| PR-57 | `feat/passport` | Aviation Passport, milestones, annual story chapters, Circle by aviation identity | Planned |
| PR-58 | `feat/utility-release` | Settings centre, PWA and offline compatibility, performance and accessibility pass | Planned |

Explore moves ahead of Journey and Logbook because the agent surface is the
stated goal; it depends only on the collection domain, not on the new home.

## Gates for every PR

`npm test`, `npm run build`, `tokens:check`, `taxonomy:check`, `brand:check`,
`schema:check`, `data:check`, `test:service`, `test:browser`, `test:workspace`,
`test:tenancy`, `test:sync`, `test:circle`, `test:billing`, `test:pwa`,
`test:a11y`, `test:visual`, `test:perf`, `secrets:check`.

The visual baseline (`test/fixtures/design/visual-baseline.json`) is updated only
after the before/after screenshots have been reviewed; refreshing it is not a
way to hide a defect.

Veto conditions: a collection unlocked by an unconfirmed leg, fabricated
aircraft artwork, loss of user data, a primary page unusable on mobile, or a
regression in an existing feature.
