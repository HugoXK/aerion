// Generates every committed brand asset from one geometry and the design
// tokens. Run `npm run brand` after editing this file or `design/tokens.json`;
// `npm run brand:check` fails when a committed asset has drifted.
import {mkdir, readFile, writeFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {dirname, join} from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const tokens = JSON.parse(await readFile(join(root, 'design/tokens.json'), 'utf8'));
const wordmark = JSON.parse(await readFile(join(root, 'design/wordmark.json'), 'utf8'));

const ink = tokens.color.ink;
const accent = tokens.color['brand-dot'];
const inverseInk = tokens.color['inverse-ink'];
const inverseBg = tokens.color['inverse-bg'];
const inverseLine = tokens.color['inverse-line'];
const inverseMuted = tokens.color['inverse-muted'];

// The mark is drawn on a 64-unit optical grid and centred there. The left leg
// is the letter's spine; the right leg lands on the baseline and continues as
// a horizon. The vermilion dot marks the landing point.
const MARK = {
  viewBox: 64,
  stroke: 5.4,
  left: 'M9.5 51 L25.5 13',
  right: 'M25.5 13 C31.5 21 37.5 36 41.5 42 L54.5 42',
  crossbar: {x: 16.5, y: 33.5, width: 17, height: 2.6},
  dot: {cx: 42, cy: 42, r: 4},
};

const GAP = 6; // optical space between the wordmark and its full stop
const WORD_WIDTH = wordmark.width;
const DOT_R = 58;
const LOGO_WIDTH = WORD_WIDTH + GAP + DOT_R * 2 + 12;
const PAD = 12;

const markPath = (fg, dot = accent) => `<path d="${MARK.left}" stroke="${fg}" stroke-width="${MARK.stroke}" stroke-linecap="square" fill="none"/>
  <path d="${MARK.right}" stroke="${fg}" stroke-width="${MARK.stroke}" stroke-linecap="square" stroke-linejoin="miter" fill="none"/>
  <rect x="${MARK.crossbar.x}" y="${MARK.crossbar.y}" width="${MARK.crossbar.width}" height="${MARK.crossbar.height}" fill="${fg}"/>
  <circle cx="${MARK.dot.cx}" cy="${MARK.dot.cy}" r="${MARK.dot.r}" fill="${dot}"/>`;

const svg = (width, height, body, title) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="${title}">
${body}
</svg>
`;

// Primary logo: the wordmark and one vermilion full stop. No icon, no second
// "A" — the name is the identity at this size.
const logo = fg =>
  svg(LOGO_WIDTH, wordmark.capHeight, `  <g transform="translate(${PAD} 0)"><path d="${wordmark.path}" fill="${fg}"/></g>
  <circle cx="${PAD + WORD_WIDTH + GAP + DOT_R}" cy="${wordmark.capHeight - DOT_R}" r="${DOT_R}" fill="${accent}"/>`, 'Aerion');

const mark = fg =>
  svg(MARK.viewBox, MARK.viewBox, `  ${markPath(fg)}`, 'Aerion mark');

const appIcon = () =>
  svg(512, 512, `  <rect width="512" height="512" rx="112" fill="${inverseBg}"/>
  <g transform="translate(57.6 57.6) scale(6.2)">${markPath(inverseInk)}</g>`, 'Aerion app icon');

// A favicon has one job: survive 16 pixels. The crossbar is dropped and the
// stroke is thickened; the landing dot stays.
const favicon = () =>
  svg(32, 32, `  <rect width="32" height="32" rx="7" fill="${inverseBg}"/>
  <path d="M7.5 26 L15.5 6" stroke="${inverseInk}" stroke-width="3.4" stroke-linecap="square" fill="none"/>
  <path d="M15.5 6 C19 11 21.5 18 23.5 21 L28 21" stroke="${inverseInk}" stroke-width="3.4" stroke-linecap="square" stroke-linejoin="miter" fill="none"/>
  <circle cx="23.5" cy="21" r="2.7" fill="${accent}"/>`, 'Aerion');

// The social card is a Midnight field with a chart grid, the logo top-left and
// the brand line in the interface sans. Serif stays reserved for commemorative
// surfaces, so the card does not use it.
const social = () =>
  svg(1200, 630, `  <rect width="1200" height="630" fill="${inverseBg}"/>
  <g stroke="${inverseLine}" stroke-width="1">
    ${Array.from({length: 26}, (_, i) => `<line x1="${i * 48}" y1="0" x2="${i * 48}" y2="630"/>`).join('\n    ')}
    ${Array.from({length: 14}, (_, i) => `<line x1="0" y1="${i * 48}" x2="1200" y2="${i * 48}"/>`).join('\n    ')}
  </g>
  <g transform="translate(72 60) scale(${(56 / wordmark.capHeight).toFixed(5)})">
    <g transform="translate(${PAD} 0)"><path d="${wordmark.path}" fill="${inverseInk}"/></g>
    <circle cx="${PAD + WORD_WIDTH + GAP + DOT_R}" cy="${wordmark.capHeight - DOT_R}" r="${DOT_R}" fill="${accent}"/>
  </g>
  <text x="1128" y="104" text-anchor="end" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="12" letter-spacing="3" fill="${inverseMuted}">PERSONAL FLIGHT RECORD</text>
  <text x="72" y="330" font-family="Inter, Manrope, system-ui, -apple-system, 'PingFang SC', 'Microsoft YaHei', sans-serif" font-size="78" font-weight="600" fill="${inverseInk}">A logbook</text>
  <text x="72" y="418" font-family="Inter, Manrope, system-ui, -apple-system, 'PingFang SC', 'Microsoft YaHei', sans-serif" font-size="78" font-weight="600" fill="${inverseInk}">with a horizon<tspan fill="${accent}">.</tspan></text>
  <rect x="72" y="520" width="1056" height="2" fill="${inverseInk}"/>
  <text x="72" y="566" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="13" letter-spacing="2" fill="${inverseMuted}">AERION · 飞行图鉴　/　OPEN SOURCE CORE　/　LOCAL-FIRST, MULTI-TENANT NEXT</text>`, 'Aerion — a logbook with a horizon');

export const assets = {
  'brand/logo.svg': logo(ink),
  'brand/logo-inverse.svg': logo(inverseInk),
  'brand/mark.svg': mark(ink),
  'brand/mark-inverse.svg': mark(inverseInk),
  'brand/mark-mono.svg': mark(ink, ink),
  'brand/app-icon.svg': appIcon(),
  'brand/favicon.svg': favicon(),
  'brand/social.svg': social(),
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const check = process.argv.includes('--check');
  let drift = 0;
  for (const [path, body] of Object.entries(assets)) {
    const target = join(root, path);
    if (check) {
      const current = await readFile(target, 'utf8').catch(() => null);
      if (current !== body) {
        console.error(`drift: ${path}`);
        drift++;
      }
    } else {
      await mkdir(join(root, 'brand'), {recursive: true});
      await writeFile(target, body);
      console.log(`wrote ${path}`);
    }
  }
  if (check) {
    if (drift) {
      console.error(`${drift} brand asset(s) out of date; run npm run brand`);
      process.exit(1);
    }
    console.log(`brand:check: ${Object.keys(assets).length} assets match the generator and tokens`);
  }
}
