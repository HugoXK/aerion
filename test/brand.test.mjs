import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile, readdir} from 'node:fs/promises';
import {assets} from '../scripts/brand.mjs';

const tokens = JSON.parse(await readFile('design/tokens.json', 'utf8'));
const wordmark = JSON.parse(await readFile('design/wordmark.json', 'utf8'));
const brand = await readFile('docs/BRAND.md', 'utf8');
const readme = await readFile('README.md', 'utf8');
const readmeZh = await readFile('README.zh.md', 'utf8');
const index = await readFile('test/fixtures/retired/workspace.html.txt', 'utf8');
const gallery = await readFile('src/gallery.html', 'utf8');
const widget = await readFile('src/widget.html', 'utf8');

const tokenColours = new Set();
for (const [name, value] of Object.entries(tokens.color)) {
  assert.match(value, /^#[0-9a-f]{6}$/i, `color.${name} must be a six-digit hex`);
  tokenColours.add(value.toLowerCase());
}
for (const [name, value] of Object.entries(tokens.colorDark)) tokenColours.add(value.toLowerCase());

test('every committed brand asset matches the generator', async () => {
  for (const [path, expected] of Object.entries(assets)) {
    assert.equal(await readFile(path, 'utf8'), expected, `${path} is out of date; run npm run brand`);
  }
  const files = (await readdir('brand')).filter(name => name.endsWith('.svg'));
  assert.deepEqual(files.sort(), Object.keys(assets).map(path => path.replace('brand/', '')).sort());
});

test('brand assets are self-contained vectors', () => {
  for (const [path, svg] of Object.entries(assets)) {
    assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/, `${path} needs an SVG root`);
    assert.match(svg, /viewBox="0 0 [\d ]+"/, `${path} needs a viewBox`);
    assert.match(svg, /role="img" aria-label="[^"]+"/, `${path} needs an accessible name`);
    assert.doesNotMatch(svg, /<script|<image|<foreignObject|xlink:href|href="http/,
                         `${path} must not depend on scripts or external images`);
    if (path !== 'brand/social.svg') {
      assert.doesNotMatch(svg, /<text/, `${path} must not depend on a font`);
    }
    assert.doesNotMatch(svg, /url\(|filter=|mask="/, `${path} must not reference effects`);
    assert.doesNotMatch(svg, /currentColor/, `${path} is an exported asset and needs explicit colour`);
  }
});

test('brand assets only use declared token colours', () => {
  for (const [path, svg] of Object.entries(assets)) {
    for (const [, colour] of svg.matchAll(/(#[0-9a-f]{6})\b/gi)) {
      assert.ok(tokenColours.has(colour.toLowerCase()),
                `${path} uses ${colour}, which is not a design token`);
    }
  }
});

test('the wordmark is outlined and licensed', () => {
  assert.equal(wordmark.text, 'AERION');
  assert.equal(wordmark.font, 'Instrument Serif');
  assert.match(wordmark.licence, /SIL Open Font License/);
  assert.ok(wordmark.capHeight > 0 && wordmark.width > 0);
  assert.ok(wordmark.path.length > 1000, 'the wordmark must be vector outlines');
  const logo = assets['brand/logo.svg'];
  assert.ok(logo.includes(wordmark.path), 'logo.svg must embed the outlined wordmark');
  assert.match(logo, /<circle[^>]+fill="#b23a12"/, 'the primary logo needs the vermilion full stop');
});

test('the symbol keeps its construction and the tiny-size favicon is separate', () => {
  const mark = assets['brand/mark.svg'];
  assert.match(mark, /stroke-width="5.4"/);
  assert.match(mark, /M9\.5 51 L25\.5 13/);
  assert.match(mark, /<circle cx="42" cy="42" r="4"/);
  const favicon = assets['brand/favicon.svg'];
  assert.doesNotMatch(favicon, /<rect x="16\.5"/, 'the favicon drops the crossbar for 16 px');
  assert.match(favicon, /stroke-width="3.4"/);
});

test('documentation states the position, the logo logic and the rules', () => {
  for (const phrase of ['A logbook with a horizon', 'social atlas of flight',
                        'Clear space', 'Misuse', 'Naming architecture', 'Aerion Circle',
                        'Instrument Serif', 'Apache-2.0', 'TRADEMARK.md']) {
    assert.ok(brand.includes(phrase), `BRAND.md must mention: ${phrase}`);
  }
  assert.match(brand, /never placed immediately before the wordmark/i);
  for (const doc of ['docs/PRODUCT.md', 'docs/ARCHITECTURE.md', 'docs/ROADMAP.md',
                     'docs/AUDIT.md', 'docs/BRAND.md', 'docs/DESIGN.md']) {
    assert.ok(readme.includes(doc), `README.md must link ${doc}`);
  }
  assert.ok(readmeZh.includes('docs/BRAND.md'));
  assert.ok(readmeZh.includes('README.md'));
  assert.ok(readme.includes('README.zh.md'));
});

test('the interface uses the generated identity', () => {
  for (const page of [index, gallery, widget]) {
    assert.match(page, /rel="icon" href="brand\/favicon\.svg"/);
  }
  assert.ok(index.includes('brand/logo-inverse.svg'));
  assert.ok(gallery.includes('brand/logo.svg'));
  assert.ok(widget.includes('brand/logo.svg'));
  assert.ok(index.includes('aria-label="Aerion Atelier"'));
});

test('the licence and trademark posture is explicit', async () => {
  const licence = await readFile('LICENSE', 'utf8');
  assert.match(licence, /Apache License/);
  assert.match(licence, /Version 2\.0/);
  const pkg = JSON.parse(await readFile('package.json', 'utf8'));
  assert.equal(pkg.license, 'Apache-2.0');
  const trademark = await readFile('TRADEMARK.md', 'utf8');
  assert.match(trademark, /name, the A-route symbol, the wordmark/);
  assert.match(trademark, /may not/i);
});
