# Aerion design language

Version 2.1.0 — **Aerion Horizon**, a chart table and a logbook. The
machine-readable contract is `design/language.json`; values live in
`design/tokens.json`; component states live in `design/components.json`. The
gallery (`gallery.html`) renders the language, the tokens and every component in
default, loading, empty and error states.

Identity — the mark, the wordmark, clear space, naming and voice — lives in
[`BRAND.md`](BRAND.md). This document governs the interface that surrounds it.

## Page grammar

The product is one continuous publication, not a dashboard. Every page shares
the same four moves:

1. **Masthead and index.** A single top rule carries the wordmark, the issue line
   (`VOL. 01 · LOCAL`), the numbered page index (`01 桌面` … `10 设置`) and the
   current context. There is no sidebar; navigation is a printed contents strip.
2. **Title block.** A kicker (`03 / LOGBOOK`), a serif page title and one short
   claim. The title block is a caption for the plate below it, not a hero card.
3. **Plate and register.** Maps, annual posters and entity portraits are full
   plates with hairline framing. Numbers sit in ruled readout bands; records sit
   in ledger rows with ruled columns. Cards are used only for repeatable,
   self-contained items.
4. **Footnotes and provenance.** Source lines, versions and limits close the
   page, in the same mono voice as the table headers.

The visual temperature is warm paper, near-black ink and one vermilion signal.
Rules do the structural work; radii stay tight; shadows are reserved for
floating status messages. A page that could belong to any admin template has
failed this grammar.

## Principles

| Principle | Rule |
|---|---|
| Observed before asserted | A number or route is shown only with its source, month and semantics. |
| Unknown is a state | Unknown is never rendered as empty, zero or an error, and never filled with a guess. |
| Text and pattern carry meaning | Colour is supplementary; every state also has a label and a border pattern. |
| Density follows the task | Daily browsing is comfortable; comparison tables may tighten spacing but never below the target size. |
| Motion is optional | Transitions respect `prefers-reduced-motion` and never carry information alone. |

## Colour and surface

The palette is paper, ink and one signal colour. `color.bg` is warm paper,
`color.surface` is the slightly lighter page, `color.ink` is near-black text
and `color.accent` is vermilion. `color.grid` draws the faint graph-paper field,
and `color.line` / `color.line-strong` carry every rule, border and table
header. Dark fields are rare and deliberate: inverse logo applications and the
floating status message. The cover, the atlas and the annual plate are paper
plates framed by hairlines, not dark hero panels.

The dark theme inverts paper and ink while keeping the same roles, so a
component never needs a theme-specific rule. Every foreground/background pair
used for text or graphics is listed in `design/tokens.json` under `contrast`
and enforced by `npm run test:a11y`; a new colour without a pair fails the
audit. Page CSS may only reference the generated variables — a raw colour in
`src/style.css` or `src/gallery.css` is rejected by
`test/design-system.test.mjs`.

## Personal flight states

| State | Label | Token | Pattern | Meaning |
|---|---|---|---|---|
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
|---|---|---|
| `observed` | OBSERVED | A reported historical row from a pinned dataset |
| `scheduled` | SCHEDULED | A published future plan, not a report of execution |
| `announced` | ANNOUNCED | A public intention that is not yet scheduled |
| `inferred` | INFERRED | Derived by the product and awaiting evidence |
| `unknown` | UNKNOWN | No trustworthy source answers the question |

The four reported states are never merged. `unknown` is a first-class answer:
it is not an empty list, not zero and not an error.

## Typography

| Role | Token | Use |
|---|---|---|
| Display | `text.display` | Page title |
| Title | `text.2xl` | Panel title |
| Body | `text.base` | Body copy |
| Meta | `text.sm` | Captions and table notes |
| Code | `text.xs` | Codes, ids and status labels |

Serif carries display, panel titles, metric values and entity/journey headings;
body and interface text use the system sans stack; codes, months, counts,
folio numbers and status labels use the mono stack. The scale is fixed in
`design/tokens.json`;
sizes are not chosen per page. No webfont is downloaded, so the serif resolves
to the platform CJK serif when one is present.

## Space, radius, elevation

- Spacing is a 2px unit scale (`space.1` … `space.12`). Gaps use the scale; a
  one-off value must be justified by an optical adjustment, not habit.
- Radius runs from `radius.xs` (status badges) to `radius.hero` (hero card),
  with `radius.pill` for the space bar in the gallery. The Horizon system keeps
  radii tight (2–12px) so the page reads as a ruled atlas rather than a card
  wall.
- Elevation has three levels. It separates floating surfaces and never
  substitutes for a border in a dense table.

## Motion and focus

- `motion.fast` is for state feedback, `motion.base` for panels and
  `motion.slow` only for map camera changes. `motion.easing` is shared.
- `prefers-reduced-motion: reduce` collapses transitions and animations to 1ms.
- Focus uses `focus.width` and `focus.offset` in both themes. The ring is never
  removed; native date/time controls keep it on the host via `:focus-within`.
- Interactive targets are at least `size.target` (24px); primary actions aim
  for 32px.

## Hard rules

1. Never encode a state with colour alone.
2. Never render unknown as an empty list or zero.
3. Never show a percentage without naming its denominator.
4. Always show the source, month and semantics next to an observed value.
5. Prefer a direct label over an icon-only control.

## Verification

`npm run tokens:check` prevents token drift. `npm run test:visual` snapshots 88
page snapshots and runs a mutation self-test; `npm run test:a11y` checks eleven pages across
four viewports and two themes for token contrast, keyboard focus, landmarks, live
regions, target size, skip-link resolution and forced-colour support; `npm run
test:perf` enforces the bundle and DOM budget. `test/design-language.test.mjs`
checks that every state, semantic, typography role and scale in the language
resolves to a real token, that labels and patterns match, and that this document
names every principle and state.
