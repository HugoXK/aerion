# Aerion design language

Status: current for `v1.1.0-beta.1`; the design language version is 3.0.0. Precedence: [plan/README.md](plan/README.md#0-precedence).

Version 3.0.0 — **Midnight Aviation**. The machine-readable contracts are
`design/language.json` (meaning and rules), `design/tokens.json` (values),
`design/surfaces.json` (scenario surfaces), `design/motion.json` (motion) and
`design/components.json` (component states). The gallery (`gallery.html`)
renders the language, the tokens and every component in default, loading,
empty and error states.

Identity — the mark, the wordmark, clear space, naming and voice — lives in
[`BRAND.md`](BRAND.md). This document governs the interface that surrounds it.

## Six worlds, six surfaces

A world is what the product *is* at a moment; a surface is the scenario that
world is staged in. The two are declared once and never per page.

| World | Canonical route | Surface | What it is for |
| --- | --- | --- | --- |
| 旅程 Journey | `#/journey` | Flight Deck | The record at a glance and the next thing to do |
| 地图 Atlas | `#/atlas` | Navigation | The chart; the map is the page |
| 档案 Logbook | `#/logbook` | Archive | The flights, read as a publication |
| 机库 Hangar | `#/hangar` | Hangar | What you collect: airlines and aircraft |
| 探索 Explore | `#/explore` | Flight Deck | Research for the next flight, with evidence |
| 护照 Passport | `#/passport` | Passport | The commemorative public record |

Utility routes — `#/coverage`, `#/knowledge`, `#/billing`, `#/settings` — live
behind the account menu on the Utility surface. Every route that existed before
3.0 still resolves to the same page: `#/overview`, `#/ledger`, `#/collections`,
`#/research`, `#/profile`, `#/annual`, `#/circle` and `#/detail/<kind>/<code>`
are aliases, not redirects, so a bookmark, a share link or a test written
against the old shell keeps working. The internal page keys and DOM ids are
unchanged for the same reason.

## Page grammar

The product is a console with a publication inside it, not a dashboard. Every
page shares the same moves:

1. **Brand row.** One row carries the wordmark, the six worlds, the search
   trigger, the record action and the account menu. On a phone the row keeps
   the wordmark, search and account, and a five-item tab bar (旅程, 地图,
   档案, 机库, 护照) carries the worlds; Explore is reached from the Hangar
   gaps, the command palette and the Journey shortcuts.
2. **Context band.** One line states which workspace is open, which month is
   observed and how stale the source is. It has three honest modes and three
   border patterns; it never shows a number it does not have.
3. **Sub-tabs.** A world with more than one page (Passport: 主页, 年度, 圈子)
   shows a sub-tab strip. A world with one page shows none.
4. **Sheet and register.** A page is a field of paper sheets: a sheet is a
   card with `radius.lg`, `elevation.1` and a hairline, and it carries one
   subject — a hall, a register, a form, a table. Maps and annual plates are
   full plates that break the grid on purpose. Numbers sit in readout bands;
   records sit in their sheet as boarding passes — a date stub, the route with
   its flight path and a tear-off stub of actions, cut at the perforation. The Journey readout is one
   instrument strip under the cover: the lead figure is the largest number on
   the page, the supporting figures share one baseline, and a unit is a mono
   parameter beside the numeral rather than part of its label.
5. **Provenance.** Source lines, versions and limits close the page in the
   same mono voice as the table headers.

The visual temperature is one cool Sky field, Midnight ink and one Runway
Cyan action colour. In light mode every world is the same pale blue under white
sheets, so moving between worlds never changes the temperature of the page. A sheet is carried by its radius and its soft elevation;
rules stay where density needs them — tables, registers and the readout band.
Titles are set in the serif stack, body copy in the sans stack and every code,
time and parameter in mono. **The chart follows the theme** — a paper chart by
day, a night chart on request — and every overlay on the chart reads its
colours from the map family. A page that could belong to any admin template
has failed this grammar.

### The Hangar is a museum

The Hangar is staged as a building, not a list. The entrance sheet states the
data cutoff and the three figures that must never be merged — the entity
library, the collection and the picture coverage — and a legend teaches the
five collection states in the same words the filter chips use. A **room
index** of numbered buttons moves the viewport and the focus to a room; it is
never a set of hash anchors, because the router would read a hash as a route
and leave the page. Each room opens with a **room header**: a kicker with the
room number, a serif title that can take focus, one mono line of counts and
the room's own filters.

Exhibits are cards with a plate, a code, a name, one line of metadata, one line
of state and a state stamp; a plate without artwork says 素材待补 and never
hides the exhibit. **Lit and unlit** are one language: a confirmed leg lights
the picture, everything else is drawn from the same file in greyscale, and the
picture alone is filtered so the words beside it keep their contrast. A lit
plate is keyed with the accent line, and every tile prints its state as a word,
so colour is never the only signal. An entity the registry does not count is
still lit by a leg that carried it; only the caption says it stays out of the
completion figure ([ADR-0009](adr/0009-library-collection-artwork.md) §7).

The **family room** answers a different question from the aircraft hall — not
"what have I flown" but "how complete is each family" — and a variant outside
the denominator keeps its own stamp instead of disappearing. The aircraft and
airline halls take a search over the whole registry, and a hall that finds
more in the library says so and offers the wall. The mark wall is a wall of
paper plates and stays a library tier: it is not a denominator and never enters
a completion figure; it takes a search, four state filters with their tallies
and four orders (code, name, experienced first, and relevance while a query is
present). The catalogue closes the building with a search over the whole
registry.

No room prints a dataset version. The entrance, the scope disclosure, the
catalogue and the detail page print the cutoff date of the data with its basis,
and the disclosure ends with a disclosure of its own: a report of stale or
wrong data that the traveller copies or opens as a pre-filled issue, and that
the page never uploads ([ADR-0011](adr/0011-data-cutoff-and-reports.md)).

## Principles

| Principle | Rule |
| --- | --- |
| Observed before asserted | A number or route is shown only with its source, month and semantics. |
| Unknown is a state | Unknown is never rendered as empty, zero or an error, and never filled with a guess. |
| Text and pattern carry meaning | Colour is supplementary; every state also has a label and a border pattern. |
| Density follows the task | Daily browsing is comfortable; comparison tables may tighten spacing but never below the target size. |
| Motion is optional | Transitions respect prefers-reduced-motion and never carry information alone. |
| Entities before infrastructure | Aircraft, airlines and airports are the subject; coverage, billing and diagnostics live behind the account menu. |
| A surface names the task | Each world uses the scenario surface that fits its task; the product opens on the paper theme and the night flight theme is an explicit choice. |

## Colour and surface

Midnight Aviation names nine brand colours once, in `tokens.palette`: Midnight
`#0B1524`, Hangar `#132235`, Flight Deck `#1B3047`, Champagne `#D6B47A`, Runway
Cyan `#60D6E8`, Signal Amber `#F2AD52`, Sky `#E2EDFA`, Titanium `#99AABD`
and Ink `#142232`. Every semantic role in `color` and `colorDark` is a tuned
value of those colours chosen for contrast, and `test/design-system.test.mjs`
fails if a named colour is declared but unused.

The roles are: `color.bg` and `color.surface` for the field and the page,
`color.ink` and `color.muted` for text, `color.line` and `color.line-strong`
for every rule, `color.accent` for the action colour (deep cyan in light, Runway
Cyan in dark), `color.champagne` for collection and brand moments,
`color.signal` for attention, `color.brand-dot` for the vermilion full stop of
the logo, `color.plate` for the paper a third-party mark is printed on, and the
`inverse-*` roles for dark plates. The vermilion dot is the one colour that
belongs to the mark rather than to the interface.

A **surface** is a scenario, not a page theme: `surface.flight-deck`,
`surface.navigation`, `surface.hangar`, `surface.archive`, `surface.passport`
and `surface.utility` each declare a `bg` and a `panel` for light and for dark.
`design/surfaces.json` says which worlds use which surface and what the surface
may not do. A surface never overrides the theme preference — the product
opens on the paper theme; a night flight is asked for, never imposed — and
never changes the status vocabulary. Hairlines stay on `color.line` and
`color.line-strong` in every surface, so a rule never changes meaning between
worlds and a weak rule can never outrank a strong one.

**The chart.** `map.ocean`, `map.country`, `map.route*`, `map.airport*`,
`map.cluster-label` and `map.panel*` are the paper chart; `mapDark.*` carries
the same keys as the night chart. The map is a stage, not a page background:
by day it is paper, and a traveller who wants the night chart asks for it. A
route, an airport and a selected leg keep one colour inside a theme, and the
atlas still encodes a state with a dash pattern as well as a colour. Every
overlay on the chart — the title panel, the tools, the filters and the scale —
reads its colours from the map family, so an overlay never depends on the page
behind it.

Every foreground/background pair used for text or graphics is listed in
`design/tokens.json` under `contrast` and enforced in both themes; a new colour
without a pair fails the audit. Page CSS may only reference the generated
variables — a raw colour in `src/style.css` or `src/gallery.css` is rejected by
`test/design-system.test.mjs`.

**Artwork plates.** A third-party mark is drawn for one background, so the
plate follows the ink: `color.plate` is paper in both themes and carries a
mark drawn in ink, `color.inverse-bg` carries a mark drawn in light ink — a
white airframe, a pale logo — and a typographic stand-in keeps the surface it
is printed on. The plate is the only thing the tone changes. A mark is never
recoloured, and no text sits on a plate, so the contrast audit does not cover
it: the pack measures the ink instead ([ADR-0009](adr/0009-library-collection-artwork.md)).

The picture fills the plate's content box with `object-fit: contain`, so the
plate decides the size and the mark keeps its proportions. A raster file is
capped at twice its own pixels, so a small file is never blown up; a vector
mark has no pixel size and fills freely; the detail plate stops a picture at
560 px, because a detail page is a display case and not a billboard.

## Personal flight states

| State | Label | Token | Pattern | Meaning |
| --- | --- | --- | --- | --- |
| Flown | 已飞 | `status.flown` | solid | A completed personal flight |
| Scheduled | 计划 | `status.scheduled` | dashed | A future or planned leg |
| Cancelled | 取消 | `status.cancelled` | solid | A cancelled or removed leg |
| Diverted | 备降 | `status.diverted` | solid | A leg that landed elsewhere |
| Unknown | 待确认 | `status.unknown` | dotted | Status not confirmed |

Every state carries the label and the pattern in addition to colour. The atlas
adds its own dash pattern to cancelled and historical routes, and the ledger
keeps the text badge, so a grayscale print or a colour-blind reader loses no
meaning.

## Data semantics

| Id | Label | Meaning |
| --- | --- | --- |
| `observed` | OBSERVED | A reported historical row from a pinned dataset |
| `scheduled` | SCHEDULED | A published future plan, not a report of execution |
| `announced` | ANNOUNCED | A public intention that is not yet scheduled |
| `inferred` | INFERRED | Derived by the product and awaiting evidence |
| `unknown` | UNKNOWN | No trustworthy source answers the question |

The four reported states are never merged. `unknown` is a first-class answer:
it is not an empty list, not zero and not an error.

## Typography

| Role | Token | Use |
| --- | --- | --- |
| Display | `text.display` | World title and brand heading |
| Title | `text.2xl` | Panel and section title |
| Body | `text.base` | Body copy and navigation |
| Meta | `text.sm` | Captions, table notes and provenance |
| Code | `text.xs` | IATA and ICAO codes, flight numbers, times and parameters |

Six type roles sit on top of the scale: **brand** and **title** use the serif
stack (`font.serif`), **interface** uses the system sans stack (`font.body`),
**data** uses the same sans with tabular numerals, **code** uses `font.mono`,
and **commemorative** uses `font.serif`. Serif carries titles and
commemorative surfaces — a world title, a section title, an exhibit name, the
Passport world and the annual story — and mono is reserved for codes, times and
parameters. No webfont is downloaded: Inter, Manrope and IBM Plex Mono may be
named first in the stack, but the product never fetches them, so a CJK host
resolves to its own faces and the first paint stays fast.

## Space, radius, elevation

- Spacing is a 2px unit scale (`space.1` … `space.15`). Gaps use the scale; a
  one-off value must be justified by an optical adjustment, not habit.
- Radius runs from `radius.xs` (status badges) to `radius.hero` (hero card),
  with `radius.pill` for pills. A card uses `radius.lg` to `radius.xl`; an
  interactive container and a control use `radius.md`.
- Elevation has three levels: a card carries `elevation.1`, a floating surface
  carries `elevation.2`, and `elevation.0` is a flat sheet. Elevation never
  substitutes for a border in a dense table.

## Components

`design/components.json` is the contract and `src/gallery.mjs` renders it; the
two are checked one-to-one, and every component is rendered in default,
loading, empty and error states. A layout component carries `"wide": true`
and takes a whole gallery row, because a state cell is narrower than a phone
column.

| Family | Components |
| --- | --- |
| Shell | brand, world-nav, tabbar, account-menu, command-palette, context-bar, footer |
| Page | page-header, sheet, panel, hero-card, stat-bar, cover, empty-state, pagination |
| Controls | button-primary, button-secondary, text-input, select, textarea, checkbox, filters, filter-chip, room-index, denominator-switch |
| States | status-* (five), state-* (five), state-legend, badge, eyebrow, metric |
| Records | record-row, boarding-pass, table, evidence-item, observed-block, coverage-cell, coverage-meter, registry-detail |
| Hangar | hangar-plate, hangar-strip, room-header, exhibit, family-card, mark-wall, folded-list, collection-tile, entity-card |
| Agent | mission-card, progress, agent-panel, agent-error, import-panel, onboarding-step |
| Chart | map-legend |

## Motion, focus and targets

- `motion.fast` is for control feedback, `motion.base` for panels, tiles and a
  world change, `motion.slow` for drawers, exhibit hover and a sheet reveal.
  `motion.camera`, `motion.reveal` and `motion.story` are reserved for the map
  camera, a collection unlock, a readout count and an annual chapter.
  `motion.easing` is shared. `design/motion.json` states the permitted range
  and requirement of every entry.
- Four entries ship: `route` cross-fades a world change through the View
  Transitions API, `count` brings a readout from its previous value to the new
  one, `scroll` lets a sheet rise into place as it enters the viewport, and
  `stamp` marks a collection that has just been unlocked. A browser without the
  feature shows the settled state, so nothing is hidden by a script that did
  not run.
- `prefers-reduced-motion: reduce` collapses transitions and animations to 1ms.
  The state change still happens and is still written in text.
- No motion carries information on its own; no coin, particle burst, sound or
  full-screen celebration; an aircraft never tilts, rotates or flips; a route
  keeps its line pattern while it moves.
- Focus uses `focus.width` and `focus.offset` in both themes. The ring is never
  removed; native date/time controls keep it on the host via `:focus-within`.
- Interactive targets are at least `size.target` (24px) everywhere and primary
  mobile targets are `size.touch` (44px). State is never encoded by colour or
  grayscale alone, and forced-colour mode keeps every border.

## Hard rules

1. Never encode a state with colour alone.
2. Never render unknown as an empty list or zero.
3. Never show a percentage without naming its denominator.
4. Always show the source, month and semantics next to an observed value.
5. Prefer a direct label over an icon-only control.
6. Never ship a placeholder asset, a blank button or unlabelled demo data.
7. Serif carries titles and commemorative surfaces; mono is reserved for codes, times and parameters.
8. A card is a paper sheet with radius and elevation; a rule stays for dense tables and registers.
9. The chart follows the theme — a paper chart by day, a night chart on request — and every overlay on the chart reads its colours from the map family.
10. The product opens on the paper theme; a night flight is asked for, never imposed.
11. A readout that counts to its value always ends on the exact number, and the state it shows is written in text.
12. A character is never an icon: every affordance in the chrome is an inline SVG from `src/icons.mjs`; a route such as `PVG → SFO` and a key cap stay text.

## Verification

`npm run tokens:check` prevents token drift and `npm run brand:check` prevents
brand drift. `npm run test:visual` snapshots every page at 390, 768, 1024 and
1440 in both themes and runs a mutation self-test; `npm run test:a11y` checks
every page at the same four viewports in both themes for token contrast,
keyboard focus, landmarks, live regions, target size, skip-link resolution and
forced-colour support; `npm run test:perf` enforces the bundle and DOM budget.
`test/design-system.test.mjs` checks that the generated stylesheet is the token
source, that light and dark cover the same groups, that every surface and
motion entry resolves to a token, and that every component contract has a
gallery renderer. `test/design-language.test.mjs` checks that every state,
semantic, typography role and scale in the language resolves to a real token,
that labels and patterns match, and that this document names every principle,
rule and state. `test/icons.test.mjs` keeps rule 12 true: no symbol outside a
written allow-list may appear in `src/`, every icon is a drawable path inside
the 24 grid, every icon is used, the sprite and `src/icons.mjs` draw the same
paths, and no path is drawn by hand outside that table.

The verification room (`#/verify`) keeps the dense-register grammar at 390 px:
findings are grouped by kind (missing date, unknown type, codeshare conflict,
unconfirmed experience), ten items per page, with every evidence entry shown
as text only — no links, remote images or HTML. A bulk action appears only when
every item in a group cites the same single evidence kind. The room is listed
in `scripts/design-matrix.mjs` with ready selector
`#verify-summary[data-ready=true]`, so its visual snapshots and accessibility
audits are part of the gates, and opening or navigating to it writes nothing.
