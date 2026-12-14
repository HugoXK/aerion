// Ink tone of a shipped mark. A mark drawn in light ink disappears on a paper
// plate, so the pack records the tone and the UI puts such a mark on the
// inverse plate instead. Nothing here recolours a mark: the tone only decides
// which plate it sits on.
//
//   raster logo       light when at least 95% of the drawn pixels are light
//   vector logo       light when every explicit ink is light
//                     (`currentColor` is ink, not a colour)
//   aircraft picture  light when the drawn picture is light overall
//
// The logo rule is deliberately strict. A colourful wordmark whose average is
// light — a green or an orange logo — still reads on paper and stays dark, so
// the measure is the share of light ink, never the mean.

export const LIGHT_LUMINANCE = 0.82;

export function luminance(r, g, b) {
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
}

const NAMED = {
  white: [255, 255, 255],
  black: [0, 0, 0],
  silver: [192, 192, 192],
  gray: [128, 128, 128],
  grey: [128, 128, 128],
  whitesmoke: [245, 245, 245],
  ivory: [255, 255, 240],
  beige: [245, 245, 220],
  yellow: [255, 255, 0],
  gold: [255, 215, 0],
  lime: [0, 255, 0],
  aqua: [0, 255, 255],
  cyan: [0, 255, 255],
  red: [255, 0, 0],
  orange: [255, 165, 0],
  green: [0, 128, 0],
  blue: [0, 0, 255],
  navy: [0, 0, 128],
  purple: [128, 0, 128],
  magenta: [255, 0, 255],
};

function parseColour(value) {
  if (value.startsWith('#')) {
    const hex = value.slice(1);
    if (hex.length === 3 || hex.length === 4) return [0, 1, 2].map(index => parseInt(hex[index] + hex[index], 16));
    if (hex.length === 6 || hex.length === 8) return [0, 2, 4].map(index => parseInt(hex.slice(index, index + 2), 16));
    return null;
  }
  const rgb = value.match(/^rgba?\(([^)]+)\)$/);
  if (rgb) {
    const parts = rgb[1].split(/[\s,/]+/).filter(Boolean).slice(0, 3).map(Number);
    return parts.length === 3 && parts.every(Number.isFinite) ? parts : null;
  }
  return NAMED[value] || null;
}

const INK = /(?:fill|stroke|stop-color|flood-color)\s*(?:=\s*"([^"]*)"|=\s*'([^']*)'|:\s*([^;}"']+))/gi;
const NOT_INK = new Set(['none', 'transparent', 'currentcolor', 'inherit', 'initial', 'unset']);

/** `light` when every explicit ink in a vector mark is light; `dark` otherwise. */
export function vectorTone(text) {
  let inks = 0;
  let light = 0;
  for (const match of text.matchAll(INK)) {
    const value = (match[1] ?? match[2] ?? match[3] ?? '').trim().toLowerCase();
    if (!value || NOT_INK.has(value) || value.startsWith('url(')) continue;
    const rgb = parseColour(value);
    if (!rgb) continue; // an unknown colour is never guessed
    inks++;
    if (luminance(rgb[0], rgb[1], rgb[2]) >= LIGHT_LUMINANCE) light++;
  }
  // A mark with no explicit ink is drawn in the default fill, which is black.
  return inks > 0 && light === inks ? 'light' : 'dark';
}

/** How much of the drawing is light, and how light the drawing is overall. */
export function rasterStats(image) {
  let drawn = 0;
  let light = 0;
  let sum = 0;
  for (let index = 0; index < image.data.length; index += 4) {
    if (image.data[index + 3] < 128) continue;
    drawn++;
    const value = luminance(image.data[index], image.data[index + 1], image.data[index + 2]);
    sum += value;
    if (value >= LIGHT_LUMINANCE) light++;
  }
  if (!drawn) return { drawn: 0, lightShare: 0, mean: 0 };
  return { drawn, lightShare: light / drawn, mean: sum / drawn };
}

/** Tone of a raster logo: light only when the drawing is almost entirely light ink. */
export function markTone(image) {
  const stats = rasterStats(image);
  return stats.drawn > 0 && stats.lightShare >= 0.95 ? 'light' : 'dark';
}

/** Tone of a picture of an aircraft: a white airframe is a light picture. */
export function pictureTone(image) {
  const stats = rasterStats(image);
  return stats.drawn > 0 && stats.mean >= 0.55 ? 'light' : 'dark';
}
