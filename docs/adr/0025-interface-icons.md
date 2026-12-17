# ADR-0025 · A character is never an icon: the chrome's affordances are inline SVG from one table

Status: accepted
Date: 2026-12-17

## Context

Issue #104 is a report from a phone: the arrows in the interface are colour
emoji. They are, because the chrome drew its affordances with characters, and
four of those characters are emoji-capable code points. U+2197 NORTH EAST ARROW
and U+2199 SOUTH WEST ARROW are `Emoji=Yes` with no variation selector, U+2708
AIRPLANE is `Emoji=Yes` even with U+FE0E, and U+2733 EIGHT SPOKED ASTERISK is
`Emoji=Yes`. A browser whose text font has no glyph for them paints them from
the colour emoji font: on a phone the arrow after a link is a blue tile of a
different size and baseline, on a desktop the same character falls back to a
thin text arrow. The other pseudo-icons — U+2315, U+25CE, U+FF0B, U+2212,
U+00D7, U+25CB, U+2713 — are not emoji, but they are still whatever the
platform font happens to contain.

Measured on `230211a` over the 67 files of `src/`: `↗` ×25 (`index.html` ×13,
`workspace.mjs` ×8, `app.mjs` ×2, `report.mjs`, `gallery.mjs`), `↙` ×1 (the
Circle twin direction avatar), `✈` ×3 (the journey route arrow), `✳` ×1 (the
gallery brand mark) and fifteen platform glyphs — the search mark, the three
map tools, four record buttons, the journey details mark, two close marks, the
two checklist marks and the edition check.

The navigation already had the right answer. `src/index.html` carries an inline
sprite of hand-drawn 24×24 line icons drawn with `stroke-width: 1.65` and round
caps, and `.glyph` in `src/style.css` paints them in `currentColor`. Everything
else in the chrome was a character.

Two constraints shape the fix. The first-visit budget is 200 KB gzip and counts
the entry document, so an icon font is not an option: it is a second request, a
flash of unstyled text and bytes the product does not need for thirteen paths.
And the product is local-first — the static build must keep working from
`dist/` with no network — so icons cannot be fetched at runtime.

## Decision

### One table, one drawing style

`src/icons.mjs` exports `ICONS`, thirteen paths on the 24×24 grid drawn by hand
in the style of the navigation sprite, and `icon(name, cls)`, which returns
`<svg class="glyph …" viewBox="0 0 24 24" aria-hidden="true" focusable="false">`
with a single `<path>`. An unknown name throws: a missing icon is a bug, not an
empty box.

### The document, the modules and the stylesheet ask for the same paths

- `src/index.html` gained eight `<symbol>`s — arrow-right, arrow-up-right,
  arrow-down, search, plus, minus, close, target — and references them with
  `<use href="#i-…">`. The three map tools gained the `aria-label` their
  character used to provide as an accessible name.
- The element helpers take the icon name as a fourth argument: `el` and `link`
  in `app.mjs`, `node` and `link` in `workspace.mjs`, `hangar.mjs` and
  `report.mjs`, `el`, `link` and `button` in `gallery.mjs`. No label ends in a
  character any more.
- A pseudo-element cannot hold an element, so the two marks that are CSS — the
  plus and minus of the journey details and the check of the selected edition —
  paint the same path through `mask-image` with `background: currentColor`.
  `.journey-details` hides the platform's own triangle: its plus and minus are
  the mark, and a second, different affordance beside them says nothing.
- An icon is `1em` in both directions with `stroke-width: 2`, so it takes the
  size and the colour of the text it sits in. `.glyph-lead`, `.glyph-trail` and
  `.glyph-sep` only add the margin a character used to get from a space.

### What stays a character, and why

A route (`PVG → SFO`), a period, a mapping, the quote marker (`← “…”`) and the
key caps (`↑ ↓ ⌘`) are data a traveller copies, searches and reads aloud.
U+2192 is not an emoji code point. They stay text, and the gate's allow-list
gives the reason for each one.

### The gate

`test/icons.test.mjs` holds five tests: no symbol outside a written allow-list
may appear in `src/`; every icon is a drawable path that stays inside the 24
grid; every icon is used and every name the interface asks for exists; the
sprite and the table draw the same paths and every `<use>` has a symbol; no
path is drawn by hand in HTML or CSS outside the table.

`scripts/smoke.mjs` asserts the product, not the source: the unlock toast draws
its arrow and its close mark as icons, and at 375×800 no emoji-capable
character is in the rendered text while every drawn `svg.glyph` has a non-zero
box.

## Consequences

Measured on the branch, at 1440×1000 unless stated: 0 emoji-capable characters
in `src/`; 26 icons drawn on the overview, 13 on the ledger, 15 on the atlas, 29
on the journey after four records, 10 on the annual page, 12 on a detail page
and 11 on the ledger at 375×800, none broken; `document.documentElement.scrollWidth`
375 on the phone; zero page errors.

The gate is strict on purpose. A symbol that is not on the allow-list fails
`npm test` with the file, the line and the code point, so a character cannot
come back as an icon without a written reason.

The change adds `src/icons.mjs` to the first-visit bundle and eight symbols to
the document. `npm run test:perf` keeps the first visit within 200 KB gzip; the
measured figure is recorded in the pull request.

The Circle twin direction avatar is covered by the icon gate and by code, not
by a screenshot: it needs a hosted service with twins.

## Alternatives considered

**An icon webfont.** Rejected: a second request on the first visit, a flash of
unstyled text, and bytes for thirteen paths. The sprite is already in the
document.

**Keep the characters and force text presentation with U+FE0E.** Rejected: it
was already tried for the airplane and did not help. A platform that ignores
the selector, or a font without the glyph, still paints the emoji, and it cannot
be verified on every device.

**Replace `↗` with `→`.** Rejected: U+2192 is not emoji-capable, but it is
still a font glyph that differs per platform, and it loses the meaning of
"leaves this page".

**CSS `mask-image` everywhere instead of inline SVG.** Rejected for the
document and the modules: an inline SVG is inspectable, takes `currentColor`
through `stroke` in forced-colour mode, and can be measured in a browser test.
Masks are used only where a pseudo-element cannot hold an element.

**A third-party icon set.** Rejected: a dependency and a licence for thirteen
paths, when the product already draws its own.

## Revisit trigger

- A new affordance needs a glyph: add it to `ICONS` and, if the document uses
  it, to the sprite. The gate refuses anything else.
- A device or a mode is found where an inline SVG icon renders differently —
  forced colour, print, reduced data.
- The set grows past about forty icons and the sprite starts to cost first-visit
  bytes; then the sprite would move to its own cached file.
