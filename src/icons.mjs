// The interface's line icons.
//
// A character is not an icon. The north east arrow (U+2197), the south west
// arrow (U+2199) and the airplane (U+2708) are emoji-capable code points: a
// browser whose text font has no glyph for them paints them from the colour
// emoji font, so on a phone the arrow after a link is a blue emoji tile. A
// glyph such as U+2315 or U+25CE is not an icon either — it is whatever the
// platform font happens to contain. Every affordance in the
// chrome is therefore an inline SVG from this set: it takes the colour of its
// text, scales with it, and is the same on every device.
//
// The paths are drawn by hand on the 24×24 grid of the navigation sprite in
// `src/index.html`. `test/icons.test.mjs` keeps the sprite and this table in
// agreement and refuses any symbol in `src/` that is not on its allow-list, so
// a character cannot come back as an icon.

export const ICONS = Object.freeze({
  'arrow-right': 'M4 12H20M14 6L20 12L14 18',
  'arrow-up-right': 'M7 17L17 7M8 7H17V16',
  'arrow-left': 'M20 12H4M10 6L4 12L10 18',
  'arrow-down': 'M12 4V20M6 14L12 20L18 14',
  'arrow-down-left': 'M17 7L7 17M16 17H7V8',
  plane: 'M21 3Q19 1 15 6L12 9L3 7L2 9L9 13L6 17L3 17L2 18L6 20L8 23L9 22L9 19L13 16L17 22L19 21L16 12L20 8Q23 5 21 3Z',
  search: 'M18 10.5A7.5 7.5 0 1 1 3 10.5A7.5 7.5 0 1 1 18 10.5ZM15.8 15.8L21 21',
  check: 'M5 12.5L10 17.5L19 7',
  circle: 'M21 12A9 9 0 1 1 3 12A9 9 0 1 1 21 12Z',
  plus: 'M12 5V19M5 12H19',
  minus: 'M5 12H19',
  close: 'M6 6L18 18M18 6L6 18',
  target: 'M21 12A9 9 0 1 1 3 12A9 9 0 1 1 21 12ZM15 12A3 3 0 1 1 9 12A3 3 0 1 1 15 12Z',
});

const NS = 'http://www.w3.org/2000/svg';

// `cls` is added to `glyph`, the class the stylesheet draws: `glyph-em` for an
// icon that fills its font size, `glyph-lead` / `glyph-trail` / `glyph-sep` for
// one that sits inside a line of text.
export function icon(name, cls) {
  const d = ICONS[name];
  if (!d) throw new Error(`unknown icon: ${name}`);
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('class', cls ? `glyph ${cls}` : 'glyph');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  const path = document.createElementNS(NS, 'path');
  path.setAttribute('d', d);
  svg.append(path);
  return svg;
}
