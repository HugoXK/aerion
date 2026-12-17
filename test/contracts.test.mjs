import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { SchemaError, downgradeArchive, normalizeArchive } from '../src/schema.mjs';

const root = new URL('..', import.meta.url);
const fixtures = new URL('fixtures/contracts/', import.meta.url);
const airports = new Map(JSON.parse(readFileSync(new URL('data/airports.json', root))).map(row => [row[0], row]));
const python = process.env.PYTHON || 'python3';

function validatePython(file) {
  const result = spawnSync(python, ['server/validate_cli.py', file], {
    cwd: new URL('.', root).pathname,
    encoding: 'utf8',
    timeout: 60000,
    maxBuffer: 256 * 1024 * 1024,
  });
  assert.equal(result.error, undefined, result.error?.message);
  assert.notEqual(result.status, null, result.stderr);
  return { status: result.status, output: JSON.parse(result.stdout) };
}

for (const file of readdirSync(fixtures).filter(name => name.endsWith('.json')).sort()) {
  const fixture = JSON.parse(readFileSync(new URL(file, fixtures), 'utf8'));
  test(`contract fixture ${fixture.name}`, () => {
    let js;
    try {
      js = { ok: true, state: normalizeArchive(fixture.archive, airports) };
    } catch (error) {
      assert.ok(error instanceof SchemaError, error.stack);
      js = { ok: false, code: error.code };
    }
    const pythonResult = validatePython(new URL(file, fixtures).pathname);
    const py = pythonResult.output;

    assert.equal(js.ok, py.ok, `${fixture.name}: JS and Python disagree on acceptance`);
    assert.equal(js.ok, fixture.expect === 'accept', `${fixture.name}: expected ${fixture.expect}`);
    if (js.ok) {
      assert.equal(pythonResult.status, 0);
      if (fixture.normalized) assert.deepEqual(js.state, fixture.normalized);
      assert.deepEqual(py.state, js.state, `${fixture.name}: normalized output differs`);
    } else {
      assert.equal(pythonResult.status, 1);
      assert.equal(js.code, fixture.code);
      assert.equal(py.code, fixture.code);
    }
  });
}

function randomSeed(seed) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const codes = ['PVG', 'SFO', 'HKG', 'SIN', 'HND', 'JFK', 'LHR', 'SYD'];
const carriers = ['MU', 'UA', 'CX', 'SQ', 'NH', 'AA', 'BA', 'QF'];

test('random v1 archives migrate idempotently', () => {
  const random = randomSeed(20261210);
  const pick = rows => rows[Math.floor(random() * rows.length)];
  for (let round = 0; round < 40; round++) {
    const flights = [];
    for (let i = 0; i < 1 + Math.floor(random() * 20); i++) {
      const from = pick(codes);
      let to = pick(codes);
      while (to === from) to = pick(codes);
      const date = `20${10 + Math.floor(random() * 10)}-${String(1 + Math.floor(random() * 12)).padStart(2, '0')}-${String(1 + Math.floor(random() * 28)).padStart(2, '0')}`;
      flights.push({
        id: `f-${round}-${i}`,
        date,
        from,
        to,
        airline: pick(carriers),
        aircraft: pick(['B789', 'A359', 'B77W']),
        number: `FL${round}${i}`,
      });
    }
    const archive = { version: 1, flights, missions: [] };
    const once = normalizeArchive(archive, airports);
    const twice = normalizeArchive(once, airports);
    assert.deepEqual(twice, once);
  }
});

test('v3 can downgrade to v1 and migrate back', () => {
  const archive = {
    version: 3,
    flights: [
      {
        id: 'f1',
        date: '2020-01-01',
        status: 'flown',
        from: 'PVG',
        to: 'SFO',
        marketingCarrier: 'MU',
        operatingCarrier: 'MU',
        flightNumber: 'MU1',
        aircraftActual: 'B789',
        source: { kind: 'import', ref: 'migration:v1->v2' },
        revision: 1,
      },
    ],
    missions: [],
    wishes: [{ id: 'w1', kind: 'aircraft', code: 'B78X', createdAt: '2026-01-01T00:00:00Z' }],
    audit: [],
  };
  const old = downgradeArchive(archive);
  assert.equal(old.version, 1);
  assert.equal(old.flights[0].airline, 'MU');
  assert.equal(old.flights[0].aircraft, 'B789');
  assert.equal(old.flights[0].number, 'MU1');
  // Downgrading to v2 is a lossy operation by design: a v2 build has no
  // wishlist, so the collection is dropped instead of being guessed at.
  assert.equal(old.wishes, undefined);
  // Going back up lands on the same v4 archive the v3 row migrates to, minus
  // the wishlist the v1 shape has no place for.
  assert.deepEqual(normalizeArchive(old, airports), { ...normalizeArchive(archive, airports), wishes: [] });
});

test('a v4 archive exports a v3 shape, and the export is lossless for v3 fields', () => {
  const v4 = normalizeArchive({
    version: 4,
    flights: [
      { id: 'f1', date: '2025-01-01', status: 'flown', from: 'PVG', to: 'SFO', marketingCarrier: 'MU', flightNumber: 'MU1', aircraftActual: 'B789', seat: '12A' },
      { id: 'f2', date: '2025-02-01', status: 'unknown', from: 'PVG', to: 'HND', marketingCarrier: 'MU', flightNumber: 'MU2' },
    ],
    missions: [],
    wishes: [{ id: 'w1', kind: 'aircraft', code: 'B78X', createdAt: '2026-01-01T00:00:00Z' }],
    drafts: [{ id: 'd1', carrierHints: ['MU'] }],
    artifacts: [{ id: 'art1', kind: 'image', receivedAt: '2026-01-01T00:00:00Z' }],
    assertions: [{ id: 'as1', subject: 'f1', field: 'aircraftActual', value: 'B789', verdict: 'user_confirmed', evidenceIds: ['art1'], retrievedAt: '2026-01-01T00:00:00Z' }],
  }, airports);
  const v3 = downgradeArchive(v4, { to: 3 });
  assert.equal(v3.version, 3);
  assert.equal(v3.drafts, undefined);
  assert.equal(v3.assertions, undefined);
  assert.equal(v3.artifacts, undefined);
  for (const flight of v3.flights) {
    assert.equal('occurrence' in flight, false);
    assert.equal('experience' in flight, false);
  }
  // Every v3 field survives the export and the re-import. The v4-only
  // collections have no place in a v3 file, so the export leaves them out
  // instead of smuggling them past a build that would drop them silently.
  const back = normalizeArchive(v3, airports);
  assert.deepEqual(back.flights, v4.flights);
  assert.deepEqual(back.missions, v4.missions);
  assert.deepEqual(back.wishes, v4.wishes);
  assert.deepEqual(back.audit, v4.audit);
  assert.deepEqual([back.drafts, back.assertions, back.artifacts], [[], [], []]);
  // The projection is honest about its one loss: a fact that evidence set and
  // the status does not imply has no place in a v3 file.
  const evidenced = normalizeArchive({
    version: 4,
    flights: [{ id: 'f1', date: '2025-01-01', status: 'scheduled', occurrence: 'operated', experience: 'evidenced', from: 'PVG', to: 'SFO' }],
    missions: [],
  }, airports);
  assert.equal(evidenced.flights[0].experience, 'evidenced');
  assert.equal(normalizeArchive(downgradeArchive(evidenced, { to: 3 }), airports).flights[0].experience, 'unconfirmed');
  assert.throws(() => downgradeArchive(v4, { to: 7 }), error => error.code === 'invalid_version');
});

test('migration handles 50k flights in JS and Python', async () => {
  const flights = [];
  for (let i = 0; i < 50000; i++) {
    flights.push({
      id: `bulk-${i}`,
      date: '2020-01-01',
      from: 'PVG',
      to: 'SFO',
      airline: 'MU',
      aircraft: 'B789',
      number: `MU${i}`,
    });
  }
  const archive = { version: 1, flights, missions: [] };
  const js = normalizeArchive(archive, airports);
  assert.equal(js.flights.length, 50000);
  assert.equal(js.flights[49999].flightNumber, 'MU49999');

  const dir = await mkdtemp(join(tmpdir(), 'aerion-contract-'));
  try {
    const file = join(dir, 'bulk-v1.json');
    await writeFile(file, JSON.stringify(archive));
    const result = validatePython(file);
    assert.equal(result.status, 0);
    assert.equal(result.output.ok, true);
    assert.equal(result.output.state.flights.length, 50000);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
