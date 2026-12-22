import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { assetCredits, verifyAssetPack } from '../scripts/data.mjs';
import { curatedEntry, exclusionFor, nameSaysCargo } from '../scripts/lib/cargo.mjs';
import { decodePng, opaqueShare } from '../scripts/lib/png.mjs';
import { drawnBox, fillsArtboard, framedBox, pathBox, reframe, viewBoxOf } from '../scripts/lib/svg.mjs';
import { markTone, pictureTone, vectorTone } from '../scripts/lib/tone.mjs';
import {
  catalogueAirline,
  catalogueAirlines,
  catalogueState,
  loadCatalogue,
  resetCatalogue,
  searchCatalogue,
  validateCatalogue,
} from '../src/domain/catalogue.mjs';

const manifest = JSON.parse(await readFile('assets/manifest.json', 'utf8'));
const catalogue = JSON.parse(await readFile('data/catalogue/airlines.json', 'utf8'));
const assets = Object.values(manifest.assets);
const airlines = assets.filter(asset => asset.kind === 'airline');
const aircraft = assets.filter(asset => asset.kind === 'aircraft');

test('the shipped pack verifies: every file exists, matches its checksum and is listed', async () => {
  const { errors } = await verifyAssetPack();
  assert.deepEqual(errors, []);
});

test('every asset names a source, an attribution and a licence', () => {
  const sources = new Set(manifest.sources.map(source => source.id));
  assert.ok(manifest.policy, 'the pack states its policy');
  for (const asset of assets) {
    assert.ok(asset.attribution, `${asset.code} needs an attribution`);
    assert.ok(asset.licence, `${asset.code} needs a licence note`);
    assert.ok(sources.has(asset.source), `${asset.code} names an unknown source`);
  }
});

test('aircraft profiles are uniform side views that face right and are never mirrored', () => {
  assert.ok(aircraft.length > 0, 'the pack ships aircraft profiles');
  for (const entry of aircraft) {
    assert.equal(entry.orientation, 'nose-right', `${entry.code} must face right`);
    assert.equal(entry.mirrorable, false, `${entry.code} carries titles and cannot be mirrored`);
    assert.equal(entry.transparent, true, `${entry.code} must have a transparent background`);
    assert.ok(entry.w > 0 && entry.h > 0, `${entry.code} needs its size`);
    // A side profile is longer than it is tall; a stretched or squashed image
    // is a false picture of the type.
    const ratio = entry.w / entry.h;
    assert.ok(ratio > 2.8 && ratio < 4.8, `${entry.code} aspect ratio ${ratio.toFixed(2)} is not a side profile`);
    assert.match(entry.src, /^assets\/aircraft\/[A-Z0-9]+\.png$/);
  }
});

test('airline marks are vector or raster files with a recorded size', () => {
  for (const entry of airlines) {
    const variants = Object.entries(entry.variants || {});
    assert.ok(variants.length > 0, `${entry.code} needs a variant`);
    assert.ok(variants.some(([name]) => name === 'logo' || name === 'icon'), `${entry.code} needs a logo or an icon`);
    for (const [name, variant] of variants) {
      assert.match(variant.src, /^assets\/airlines\/[A-Z0-9]+\/[a-z-]+\.(svg|png)$/, `${entry.code} ${name} path`);
      assert.ok(variant.w > 0 && variant.h > 0, `${entry.code} ${name} needs its size`);
      assert.equal(typeof variant.transparent, 'boolean', `${entry.code} ${name} records its background`);
    }
  }
});

test('every shipped file draws something, and its recorded tone is the measured one', async () => {
  // An empty plate is not artwork, and a plate chosen by guess is a plate that
  // can hide the mark it is meant to show.
  for (const entry of assets) {
    const variants = entry.kind === 'aircraft' ? [['', { src: entry.src, tone: entry.tone }]] : Object.entries(entry.variants || {});
    for (const [name, variant] of variants) {
      const buffer = await readFile(variant.src);
      let measured;
      if (variant.src.endsWith('.png')) {
        const image = decodePng(buffer);
        assert.ok(image, `${entry.code} ${name} must decode`);
        assert.ok(opaqueShare(image) >= 0.02, `${entry.code} ${name} draws almost nothing`);
        measured = entry.kind === 'aircraft' ? pictureTone(image) : markTone(image);
      } else {
        measured = vectorTone(buffer.toString('utf8'));
      }
      assert.equal(variant.tone === 'light' ? 'light' : 'dark', measured, `${entry.code} ${name} tone`);
    }
  }
});

test('reviewed manufacturer profiles ship at source scale with explicit plate tones', async () => {
  const approved = JSON.parse(await readFile('scripts/lib/reviewed-art.json'));
  for (const code of Object.keys(approved.profiles)) {
    const entry = manifest.assets['aircraft:' + code];
    assert.equal(entry.source, 'planeimgs');
    assert.ok(entry.w >= 840);
    assert.equal(entry.tone, ['E290', 'E295'].includes(code) ? 'dark' : 'light');
  }
  for (const [code, mark] of Object.entries(approved.logos)) {
    const entry = catalogue.rows.find(row => row.code === code);
    assert.equal(entry.name, mark.name);
    assert.equal(entry.icao, mark.icao);
    assert.equal(entry.source, 'airlines-logos-dataset');
  }
});

test('registry identities outrank reused designators and misleading image filenames', async () => {
  const registry = JSON.parse(await readFile('data/registry/airlines.json'));
  for (const row of catalogue.rows) {
    const owner = registry.airlines.find(entry => entry.code === row.code);
    if (owner?.icao && row.icao) assert.equal(row.icao, owner.icao, row.code);
  }
  for (const code of ['R4', 'GP', 'S9', 'TI', 'WU', 'PA', 'P3', 'C4']) assert.equal(manifest.assets['airline:' + code], undefined);
  assert.equal(manifest.assets['airline:AZ'].name, 'ITA Airways');
});

const parseBox = value => {
  const numbers = String(value).trim().split(/[\s,]+/).map(Number);
  return numbers.length === 4 && numbers.every(Number.isFinite) ? { x: numbers[0], y: numbers[1], width: numbers[2], height: numbers[3] } : null;
};

test('a vector mark is framed to what it draws, and the frame never hides part of the source', async () => {
  // The renderer clips an SVG to its viewBox, so a frame that is too tight
  // hides part of the mark and nothing on screen can reveal it.
  let framed = 0;
  for (const entry of airlines) {
    for (const [name, variant] of Object.entries(entry.variants || {})) {
      if (!variant.src.endsWith('.svg')) continue;
      const text = await readFile(variant.src, 'utf8');
      const frame = viewBoxOf(text);
      const drawn = drawnBox(text);
      assert.ok(frame, `${entry.code} ${name} needs a viewBox`);
      assert.ok(drawn, `${entry.code} ${name} must be measurable`);
      assert.ok(Math.abs(variant.w - frame.width) < 1e-3 && Math.abs(variant.h - frame.height) < 1e-3, `${entry.code} ${name} records the frame that ships`);
      const source = variant.sourceViewBox ? parseBox(variant.sourceViewBox) : frame;
      assert.ok(source, `${entry.code} ${name} records a readable source artboard`);
      // Everything the source artboard showed is still inside the frame.
      const shown = {
        x0: Math.max(drawn.x0, source.x),
        y0: Math.max(drawn.y0, source.y),
        x1: Math.min(drawn.x1, source.x + source.width),
        y1: Math.min(drawn.y1, source.y + source.height),
      };
      assert.ok(
        frame.x <= shown.x0 + 1e-6 && frame.y <= shown.y0 + 1e-6 && frame.x + frame.width >= shown.x1 - 1e-6 && frame.y + frame.height >= shown.y1 - 1e-6,
        `${entry.code} ${name} is cropped by its frame`,
      );
      if (variant.framed) {
        framed++;
        // A framed mark fills its frame; a loose frame is a smaller picture.
        assert.ok((drawn.x1 - drawn.x0) / frame.width >= 0.9 && (drawn.y1 - drawn.y0) / frame.height >= 0.9, `${entry.code} ${name} is framed too loosely`);
      } else {
        assert.ok(fillsArtboard(drawn, frame), `${entry.code} ${name} was left unframed although its artboard is mostly empty`);
      }
    }
  }
  assert.ok(framed > 0, 'the pack reframes vector marks');
});

test('path geometry is measured exactly, and anything uncertain is refused', () => {
  const near = (box, expected) => {
    for (const key of ['x0', 'y0', 'x1', 'y1']) assert.ok(Math.abs(box[key] - expected[key]) < 1e-6, `${key}: ${box[key]} is not ${expected[key]}`);
  };
  near(pathBox('M0 0 L10 0 L10 5 Z'), { x0: 0, y0: 0, x1: 10, y1: 5 });
  near(pathBox('M0 0 h10 v5 h-10 z'), { x0: 0, y0: 0, x1: 10, y1: 5 });
  // A cubic's extreme is inside the curve, not at a control point.
  near(pathBox('M0 0 C0 10 10 10 10 0'), { x0: 0, y0: 0, x1: 10, y1: 7.5 });
  near(pathBox('M0 0 Q5 10 10 0'), { x0: 0, y0: 0, x1: 10, y1: 5 });
  // A half circle from left to right, clockwise: the top of the circle.
  near(pathBox('M0 0 A5 5 0 0 1 10 0'), { x0: 0, y0: -5, x1: 10, y1: 0 });
  near(pathBox('M0 0 A5 5 0 0 0 10 0'), { x0: 0, y0: 0, x1: 10, y1: 5 });
  // Arc flags may be written without a separator.
  near(pathBox('M0 0a5 5 0 0110 0'), { x0: 0, y0: -5, x1: 10, y1: 0 });
  // A smooth curve reflects the previous control point.
  near(pathBox('M0 0 C0 10 10 10 10 0 S20 -10 20 0'), { x0: 0, y0: -7.5, x1: 20, y1: 7.5 });
  // A clip path is not drawn; a transform, a stroke or an unknown command is not measured.
  assert.equal(pathBox('M0 0 X 5'), null);
  assert.equal(pathBox('5 5'), null);
  assert.equal(drawnBox('<svg viewBox="0 0 10 10"><path transform="translate(2)" d="M0 0h4v4z"/></svg>'), null);
  assert.equal(drawnBox('<svg viewBox="0 0 10 10"><path stroke="#000" d="M0 0h4v4z"/></svg>'), null);
  assert.equal(drawnBox('<svg viewBox="0 0 10 10"><rect width="4" height="4"/></svg>'), null);
  assert.equal(drawnBox('<svg viewBox="0 0 10 10"><title>none</title></svg>'), null);
  const clipped = drawnBox('<svg viewBox="0 0 10 10"><clipPath id="c"><path d="M0 0h2v2z"/></clipPath><path clip-path="url(#c)" d="M0 0h8v8z"/></svg>');
  near(clipped, { x0: 0, y0: 0, x1: 8, y1: 8 });
  // The frame adds a small margin and never leaves the artboard.
  const frame = framedBox({ x0: 0, y0: 20, x1: 64, y1: 30 }, { x: 0, y: 0, width: 64, height: 64 });
  assert.ok(frame.x === 0 && frame.x + frame.width === 64, 'the frame stays inside the artboard');
  assert.ok(frame.y < 20 && frame.y + frame.height > 30, 'the frame covers the drawing');
  assert.equal(fillsArtboard({ x0: 0, y0: 20, x1: 64, y1: 30 }, { x: 0, y: 0, width: 64, height: 64 }), false);
  assert.equal(reframe('<svg viewBox="0 0 64 64"><path d="M0 0h1v1z"/></svg>', { x: 1, y: 2, width: 3, height: 4 }), '<svg viewBox="1 2 3 4"><path d="M0 0h1v1z"/></svg>');
  assert.equal(viewBoxOf('<svg viewBox="0 0 0 10"></svg>'), null);
});

test('the catalogue is a library and never a denominator', () => {
  assert.equal(validateCatalogue(catalogue), true);
  assert.match(catalogue.scope, /不是完成度分母/);
  assert.ok(catalogue.notices.some(notice => /unverified|未验证/.test(notice)), 'the catalogue says operating status is unverified');
  const codes = airlines.map(asset => asset.code).sort();
  assert.deepEqual(catalogue.rows.map(row => row.code).sort(), codes, 'the catalogue and the pack list the same airlines');
  for (const row of catalogue.rows) assert.equal(row.mark, true, `${row.code} has no mark`);
});

test('the credits name every source and the removal path', () => {
  const credits = assetCredits(manifest).join('\n');
  for (const source of manifest.sources) assert.ok(credits.includes(source.name), `${source.name} is credited`);
  assert.match(credits, /github\.com\/HugoXK\/aerion\/issues/);
  assert.match(credits, /assets\/manifest\.sha256\.json/);
});

test('the library is a passenger library: no cargo-only operator is listed or shipped', () => {
  const keptOut = catalogue.exclusions.entries;
  assert.equal(catalogue.exclusions.count, keptOut.length, 'the exclusion count matches the entries it lists');
  assert.ok(keptOut.length > 0, 'the catalogue says what it kept out');
  assert.equal(catalogue.exclusions.codes.length, new Set(keptOut.map(entry => entry.code)).size);
  assert.match(catalogue.scope, /纯货运承运人/);
  for (const entry of keptOut) {
    assert.ok(entry.code && entry.name, 'an excluded entry names its operator');
    assert.ok(['cargo', 'non-airline'].includes(entry.kind), `${entry.code} has a kind`);
    assert.ok(entry.reason, `${entry.code} has a reason`);
  }
  const excludedPairs = new Set(keptOut.map(entry => entry.code + ' ' + entry.name.toLowerCase()));
  for (const row of catalogue.rows) {
    assert.equal(excludedPairs.has(row.code + ' ' + row.name.toLowerCase()), false, `${row.code} ${row.name} was kept out`);
    assert.equal(nameSaysCargo(row.name), false, `${row.code} ${row.name} names a freight operator`);
  }
  for (const asset of airlines) {
    const row = catalogue.rows.find(entry => entry.code === asset.code);
    assert.ok(row, `${asset.code} is in the catalogue`);
    assert.equal(excludedPairs.has(asset.code + ' ' + row.name.toLowerCase()), false, `${asset.code} was kept out`);
  }
  // The pack and the catalogue still describe the same airlines.
  assert.equal(catalogue.rows.length, airlines.length);
});

test('a curated exclusion never removes a code the active registry lists as an observed carrier', async () => {
  const registry = JSON.parse(await readFile('data/registry/airlines.json', 'utf8'));
  const evidence = new Set(
    registry.airlines
      .filter(airline => airline.included !== false)
      .map(airline => String(airline.iata || airline.code || '').toUpperCase())
      .filter(Boolean),
  );
  for (const code of evidence) {
    const curated = curatedEntry(code);
    assert.equal(exclusionFor(code, curated ? curated[0] : code, evidence), null, `${code} has registry evidence`);
  }
  // Without evidence the curated line applies, and a name that says freight
  // applies on its own; a code the sources name differently is not excluded on
  // a stale line.
  assert.equal(exclusionFor('5X', 'UPS Airlines').kind, 'cargo');
  assert.equal(exclusionFor('0Q', 'Hydro Quebec').kind, 'non-airline');
  assert.equal(exclusionFor('3S', 'Air Antilles'), null);
  assert.equal(exclusionFor('NC', 'Northern Air Cargo').kind, 'cargo');
  assert.equal(exclusionFor('MU', 'China Eastern Airlines'), null);
});

async function withCatalogue(run) {
  resetCatalogue();
  const original = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => catalogue });
  try {
    const loaded = await loadCatalogue();
    assert.equal(loaded.state, 'ready');
    return run();
  } finally {
    globalThis.fetch = original;
    resetCatalogue();
  }
}

test('a catalogue entry resolves by IATA and by ICAO, and search ranks the exact code first', async () => {
  await withCatalogue(() => {
    assert.equal(catalogueState().state, 'ready');
    assert.equal(catalogueAirlines().length, catalogue.rows.length);
    const first = catalogue.rows[0];
    assert.equal(catalogueAirline(first.code), first);
    assert.equal(catalogueAirline(first.code.toLowerCase()), first);
    assert.equal(catalogueAirline('ZZZZ'), null);
    const hits = searchCatalogue(first.code);
    assert.equal(hits[0].code, first.code);
    assert.deepEqual(searchCatalogue(''), []);
  });
});

test('the Hangar can state how many operators the library kept out', async () => {
  await withCatalogue(() => {
    assert.equal(catalogueState().exclusions.count, catalogue.exclusions.count);
    assert.equal(catalogueState().count, catalogue.rows.length);
  });
});

test('an invalid catalogue is refused instead of being half-loaded', () => {
  assert.equal(validateCatalogue(null), false);
  assert.equal(validateCatalogue({ format: 'aerion-catalogue-v1', rows: [] }), false);
  assert.equal(validateCatalogue({ format: 'aerion-catalogue-v1', rows: [{ code: 'MU', name: 'A' }, { code: 'MU', name: 'B' }] }), false);
  assert.equal(validateCatalogue({ format: 'aerion-catalogue-v1', rows: [{ code: 'MU' }] }), false);
});

test('a catalogue that cannot be read leaves the Hangar working', async () => {
  resetCatalogue();
  const original = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: false, status: 404 });
  try {
    const loaded = await loadCatalogue();
    assert.equal(loaded.state, 'missing');
    assert.equal(catalogueAirline('MU'), null);
    assert.deepEqual(catalogueAirlines(), []);
  } finally {
    globalThis.fetch = original;
    resetCatalogue();
  }
});
