# Aerion design language

Version 1.1.0. The machine-readable contract is `design/language.json`; values
live in `design/tokens.json`; component states live in
`design/components.json`. The gallery (`gallery.html`) renders the language,
the tokens and every component in default, loading, empty and error states.

## Principles

| Principle | Rule |
|---|---|
| Observed before asserted | A number or route is shown only with its source, month and semantics. |
| Unknown is a state | Unknown is never rendered as empty, zero or an error, and never filled with a guess. |
| Text and pattern carry meaning | Colour is supplementary; every state also has a label and a border pattern. |
| Density follows the task | Daily browsing is comfortable; comparison tables may tighten spacing but never below the target size. |
| Motion is optional | Transitions respect `prefers-reduced-motion` and never carry information alone. |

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

Serif is reserved for display and metric values; body and interface text use
the system sans stack; codes and status labels use the mono stack. The scale is
fixed in `design/tokens.json`; sizes are not chosen per page.

## Space, radius, elevation

- Spacing is a 2px unit scale (`space.1` … `space.12`). Gaps use the scale; a
  one-off value must be justified by an optical adjustment, not habit.
- Radius runs from `radius.xs` (status badges) to `radius.hero` (hero card),
  with `radius.pill` for the space bar in the gallery.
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

`npm run tokens:check` prevents token drift. `npm run test:visual` snapshots 48
pages and runs a mutation self-test; `npm run test:a11y` checks eight pages across
four viewports and two themes for token contrast, keyboard focus, landmarks, live
regions, target size, skip-link resolution and forced-colour support; `npm run
test:perf` enforces the bundle and DOM budget. `test/design-language.test.mjs`
checks that every state, semantic, typography role and scale in the language
resolves to a real token, that labels and patterns match, and that this document
names every principle and state.
