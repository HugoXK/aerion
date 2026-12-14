# Aerion design language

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
4. **Plate and register.** Maps, annual plates and entity portraits are full
   plates with hairline framing. Numbers sit in ruled readout bands; records
   sit in ledger rows. Cards are used only for repeatable, self-contained
   items.
5. **Provenance.** Source lines, versions and limits close the page in the
   same mono voice as the table headers.

The visual temperature is cool Midnight ink, Porcelain paper and one Runway
Cyan action colour. Rules do the structural work; radii stay tight; shadows are
reserved for floating surfaces. A page that could belong to any admin template
has failed this grammar.

## Principles

| Principle | Rule |
| --- | --- |
| Observed before asserted | A number or route is shown only with its source, month and semantics. |
| Unknown is a state | Unknown is never rendered as empty, zero or an error, and never filled with a guess. |
| Text and pattern carry meaning | Colour is supplementary; every state also has a label and a border pattern. |
| Density follows the task | Daily browsing is comfortable; comparison tables may tighten spacing but never below the target size. |
| Motion is optional | Transitions respect prefers-reduced-motion and never carry information alone. |
| Entities before infrastructure | Aircraft, airlines and airports are the subject; coverage, billing and diagnostics live behind the account menu. |
| A surface names the task | Each world uses the scenario surface that fits its task and still follows the system light and dark preference. |

## Colour and surface

Midnight Aviation names nine brand colours once, in `tokens.palette`: Midnight
`#0B1524`, Hangar `#132235`, Flight Deck `#1B3047`, Champagne `#D6B47A`, Runway
Cyan `#60D6E8`, Signal Amber `#F2AD52`, Porcelain `#F5F4EF`, Titanium `#99AABD`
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
may not do. A surface never overrides the system light/dark preference and
never changes the status vocabulary. Hairlines stay on `color.line` and
`color.line-strong` in every surface, so a rule never changes meaning between
worlds and a weak rule can never outrank a strong one.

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

Five type roles sit on top of the scale: **brand** and **interface** use the
system sans stack (`font.body`), **data** uses the same sans with tabular
numerals, **code** uses `font.mono`, and **commemorative** uses `font.serif`.
Serif is reserved for commemorative surfaces — the Passport world and the
annual story — and mono is reserved for codes, times and parameters. No
webfont is downloaded: Inter, Manrope and IBM Plex Mono may be named first in
the stack, but the product never fetches them, so a CJK host resolves to its
own faces and the first paint stays fast.

## Space, radius, elevation

- Spacing is a 2px unit scale (`space.1` … `space.15`). Gaps use the scale; a
  one-off value must be justified by an optical adjustment, not habit.
- Radius runs from `radius.xs` (status badges) to `radius.hero` (hero card),
  with `radius.pill` for pills. An exhibit card uses `radius.xl`; an
  interactive container and a control use `radius.md` to `radius.lg`.
- Elevation has three levels. It separates floating surfaces and never
  substitutes for a border in a dense table.

## Motion, focus and targets

- `motion.fast` is for control feedback, `motion.base` for panels, tiles and
  page changes, `motion.slow` for drawers and exhibit hover. `motion.camera`,
  `motion.reveal` and `motion.story` are reserved for the map camera, a
  collection unlock and an annual chapter. `motion.easing` is shared.
  `design/motion.json` states the permitted range and requirement of every
  entry.
- `prefers-reduced-motion: reduce` collapses transitions and animations to 1ms.
  The state change still happens and is still written in text.
- No motion carries information on its own; no coin, particle burst, sound or
  full-screen celebration; an aircraft never tilts, rotates or flips.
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
7. Serif is reserved for commemorative surfaces; mono is reserved for codes, times and parameters.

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
rule and state.
