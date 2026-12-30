import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { ICONS } from '../src/icons.mjs';

// The interface's icons are inline SVG. A character is never an icon: the
// north east arrow and its neighbours are emoji-capable code points that a
// phone paints from its colour emoji font, and a glyph such as the search mark
// is whatever the platform font happens to contain. These tests keep that
// true: `src/` may only contain ASCII, CJK, Latin letters and the symbols on
// the allow-list below, and every path drawn by hand in HTML or CSS must be
// one of the icons in `src/icons.mjs`.

const EXTENSIONS = ['.mjs', '.js', '.css', '.html', '.json', '.svg', '.webmanifest'];

async function* walk(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = `${directory}/${entry.name}`;
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules') yield* walk(path);
    } else if (EXTENSIONS.some(extension => entry.name.endsWith(extension))) {
      yield path;
    }
  }
}

const paths = [];
for await (const path of walk('src')) paths.push(path);
paths.push('test/fixtures/retired/workspace.html.txt');
paths.sort();
const sources = await Promise.all(paths.map(async path => ({ path, text: await readFile(path, 'utf8') })));
const index = sources.find(source => source.path === 'test/fixtures/retired/workspace.html.txt').text;

const CJK = [[0x3000, 0x303f], [0x3400, 0x4dbf], [0x4e00, 0x9fff], [0xf900, 0xfaff], [0x20000, 0x2fa1f]];
const isCjk = code => CJK.some(([low, high]) => code >= low && code <= high);
const isLatinLetter = code => (code >= 0x00c0 && code <= 0x024f && code !== 0x00d7 && code !== 0x00f7);

// Every other symbol that is allowed, and why. A symbol that is not here has
// to be drawn as an icon, or added here with its reason.
const ALLOWED = new Map([
  ['\u00a7', 'section sign, in a comment'],
  ['\u00b0', 'degree'],
  ['\u00b7', 'middle dot'],
  ['\u00d7', 'multiplication sign'],
  ['\u2013', 'en dash'],
  ['\u2014', 'em dash'],
  ['\u201c', 'left double quotation mark'],
  ['\u201d', 'right double quotation mark'],
  ['\u2026', 'ellipsis'],
  ['\u2190', 'leftwards arrow: the quote marker of a change field'],
  ['\u2191', 'upwards arrow: a key cap'],
  ['\u2192', 'rightwards arrow: inside data — a route, a period, a mapping — never at the end of a label'],
  ['\u2193', 'downwards arrow: a key cap'],
  ['\u2318', 'place of interest sign: the Command key cap'],
  ['\u30fb', 'katakana middle dot: an ingestion connector'],
  ['\uff08', 'fullwidth left parenthesis'],
  ['\uff09', 'fullwidth right parenthesis'],
  ['\uff0c', 'fullwidth comma'],
  ['\uff1a', 'fullwidth colon'],
  ['\uff1b', 'fullwidth semicolon'],
  ['\uff1e', 'fullwidth greater-than sign: an ingestion connector'],
  ['\uff1f', 'fullwidth question mark'],
]);

test('src/ contains no symbol outside the allow-list', () => {
  const offenders = [];
  for (const { path, text } of sources) {
    text.split('\n').forEach((line, index) => {
      for (const character of line) {
        const code = character.codePointAt(0);
        if (code < 128 || isCjk(code) || isLatinLetter(code) || ALLOWED.has(character)) continue;
        offenders.push(`${path}:${index + 1} U+${code.toString(16).toUpperCase().padStart(4, '0')}`);
      }
    });
  }
  assert.deepEqual(offenders, [],
    'a symbol that is not on the allow-list is in src/ — draw it with icon() from src/icons.mjs, or add it to ALLOWED with the reason');
});

test('every icon is a drawable path on the 24 grid', () => {
  for (const [name, d] of Object.entries(ICONS)) {
    assert.match(name, /^[a-z]+(-[a-z]+)*$/, `icon name ${name}`);
    assert.ok(d.length > 0, `${name} has a path`);
    assert.match(d, /^[MmLlHhVvCcSsQqTtAaZz0-9eE., -]+$/, `${name} uses only path commands and numbers`);
    for (const number of d.match(/-?\d+(\.\d+)?/g)) {
      assert.ok(Math.abs(Number(number)) <= 24, `${name} stays inside the 24×24 viewBox (${number})`);
    }
  }
});

test('every icon is used, and every name the interface asks for exists', () => {
  const others = sources.filter(source => source.path !== 'src/icons.mjs');
  const asked = new Set();
  for (const { text } of sources) {
    for (const match of text.matchAll(/\bicon\('([a-z-]+)'/g)) asked.add(match[1]);
  }
  for (const name of asked) assert.ok(ICONS[name], `icon('${name}') needs an entry in ICONS`);
  for (const [name, d] of Object.entries(ICONS)) {
    // A module asks for it by name, the document by sprite symbol, a stylesheet
    // by its path.
    const used = others.some(source => source.text.includes(`'${name}'`) || source.text.includes(`#i-${name}"`) || source.text.includes(d));
    assert.ok(used, `${name} is never used — remove it from ICONS or use it`);
  }
});

test('the navigation sprite and the icon table draw the same paths', () => {
  const symbols = new Map([...index.matchAll(/<symbol id="i-([a-z-]+)" viewBox="0 0 24 24"><path d="([^"]+)"\/><\/symbol>/g)]
    .map(match => [match[1], match[2]]));
  assert.ok(symbols.size >= 10, 'the sprite still carries the navigation glyphs');
  for (const [name, d] of symbols) {
    if (ICONS[name]) assert.equal(d, ICONS[name], `sprite symbol i-${name} must match ICONS['${name}']`);
  }
  const used = [...index.matchAll(/<use href="#i-([a-z-]+)"\/>/g)].map(match => match[1]);
  assert.ok(used.length > 0);
  for (const name of used) assert.ok(symbols.has(name), `<use href="#i-${name}"> needs a symbol in the sprite`);
});

test('every path drawn by hand in HTML or CSS is one of the icons', () => {
  const known = new Set(Object.values(ICONS));
  const offenders = [];
  for (const { path, text } of sources) {
    if (path.endsWith('.html')) {
      for (const match of text.matchAll(/<svg class="glyph[^"]*"[^>]*><path d="([^"]+)"\/><\/svg>/g)) {
        if (!known.has(match[1])) offenders.push(`${path}: ${match[1]}`);
      }
    }
    if (path.endsWith('.css')) {
      for (const match of text.matchAll(/d='([^']+)'/g)) {
        if (!known.has(match[1])) offenders.push(`${path}: ${match[1]}`);
      }
    }
  }
  assert.deepEqual(offenders, [], 'a path that is not in ICONS is drawn by hand — add it to src/icons.mjs and reference it');
});
