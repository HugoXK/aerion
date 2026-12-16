import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  LIBRARY_FORMAT,
  libraryAddresses,
  libraryAircraft,
  libraryAirlines,
  libraryByCode,
  libraryEntity,
  libraryExcluded,
  libraryLabel,
  libraryOutOfScope,
  libraryState,
  loadLibrary,
  resetLibrary,
  searchLibrary,
  validateLibrary,
} from '../src/domain/library.mjs';

const realPack = JSON.parse(await readFile('data/library/passenger-library.json', 'utf8'));

const aircraftRow = (over = {}) => ({
  id: 'Q1',
  names: { en: 'Test Type' },
  aliases: { en: [], zh: [] },
  makers: [],
  description: null,
  designator: null,
  designatorState: 'none',
  designators: [],
  ...over,
});
const airlineRow = (over = {}) => ({
  id: 'Q2',
  iata: ['TT'],
  icao: ['TST'],
  names: { en: 'Test Air' },
  aliases: { en: [], zh: [] },
  countries: [],
  dissolved: null,
  description: null,
  ...over,
});
const smallPack = (over = {}) => ({
  format: LIBRARY_FORMAT,
  version: '2026.12.15',
  retrievedAt: '2026-12-15',
  counts: { aircraft: 1, airlines: 1, excludedAircraft: 0, excludedAirlines: 0, outOfScopeAirlines: 0 },
  aircraft: [aircraftRow()],
  airlines: [airlineRow()],
  excluded: { aircraft: [], airlines: [] },
  outOfScope: { airlines: [] },
  ...over,
});

const withFetch = async (handler, run) => {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async (url, options) => {
    calls += 1;
    return handler(url, options, calls);
  };
  try {
    return await run(() => calls);
  } finally {
    globalThis.fetch = original;
    resetLibrary();
  }
};
const ok = body => ({ ok: true, status: 200, json: async () => body });
const missing = { ok: false, status: 404, json: async () => ({}) };

test('the pinned pack is what the runtime tier accepts', () => {
  assert.equal(validateLibrary(realPack), true);
  assert.equal(realPack.format, LIBRARY_FORMAT);
  assert.equal(realPack.aircraft.length, 985);
  assert.equal(realPack.airlines.length, 2569);
  assert.equal(realPack.counts.aircraft, realPack.aircraft.length);
  assert.equal(realPack.counts.airlines, realPack.airlines.length);
});

test('a pack that disagrees with itself is refused', () => {
  assert.equal(validateLibrary(smallPack()), true);
  assert.equal(validateLibrary(null), false);
  assert.equal(validateLibrary(smallPack({ format: 'aerion-passenger-library-v2' })), false);
  assert.equal(validateLibrary(smallPack({ version: '' })), false);
  assert.equal(validateLibrary(smallPack({ counts: { aircraft: 2, airlines: 1, excludedAircraft: 0, excludedAirlines: 0, outOfScopeAirlines: 0 } })), false);
  assert.equal(validateLibrary(smallPack({ aircraft: [aircraftRow(), aircraftRow()] })), false, 'two rows may not share an id');
  assert.equal(validateLibrary(smallPack({ aircraft: [aircraftRow({ names: {} })] })), false);
  assert.equal(validateLibrary(smallPack({ aircraft: [aircraftRow({ designatorState: 'registry' })] })), false, 'a registry row without a designator is not addressable');
  assert.equal(validateLibrary(smallPack({ aircraft: [aircraftRow({ designator: 'B38M' })] })), false, 'only a registry row publishes a designator');
  assert.equal(validateLibrary(smallPack({ aircraft: [aircraftRow({ designatorState: 'guessed' })] })), false);
  assert.equal(validateLibrary(smallPack({ airlines: [airlineRow({ iata: [] })] })), false);
  assert.equal(validateLibrary(smallPack({ airlines: [airlineRow({ icao: 'TST' })] })), false);
  assert.equal(validateLibrary(smallPack({ airlines: [airlineRow({ dissolved: 1999 })] })), false);
  const excluded = { aircraft: [{ id: 'Q9', name: 'Freighter', kind: 'freighter', via: 'name', reason: 'F' }], airlines: [] };
  assert.equal(validateLibrary(smallPack({ excluded, counts: { aircraft: 1, airlines: 1, excludedAircraft: 1, excludedAirlines: 0, outOfScopeAirlines: 0 } })), true);
  const withoutReason = { aircraft: [{ id: 'Q9', name: 'Freighter', kind: 'freighter', via: 'name' }], airlines: [] };
  assert.equal(validateLibrary(smallPack({ excluded: withoutReason, counts: { aircraft: 1, airlines: 1, excludedAircraft: 1, excludedAirlines: 0, outOfScopeAirlines: 0 } })), false);
  const outOfScope = { airlines: [{ id: 'Q8', name: 'No code' }] };
  assert.equal(validateLibrary(smallPack({ outOfScope, counts: { aircraft: 1, airlines: 1, excludedAircraft: 0, excludedAirlines: 0, outOfScopeAirlines: 1 } })), false);
});

test('a missing file, a broken file and a refused file are three different states', async () => {
  await withFetch(() => missing, async () => {
    assert.deepEqual(await loadLibrary(), { state: 'missing', count: 0, failure: 'missing' });
    assert.equal(libraryState().state, 'missing');
    assert.deepEqual(libraryAircraft(), []);
  });
  await withFetch(() => ok({ format: 'something-else' }), async () => {
    const result = await loadLibrary();
    assert.equal(result.state, 'error');
    assert.equal(result.failure, 'format');
  });
  await withFetch(() => { throw new Error('offline'); }, async () => {
    const result = await loadLibrary();
    assert.equal(result.state, 'error');
    assert.equal(result.failure, 'offline');
  });
  await withFetch(() => ok(realPack), async () => {
    const result = await loadLibrary();
    assert.equal(result.state, 'ready');
    assert.equal(result.count, 985 + 2569);
    const status = libraryState();
    assert.equal(status.version, realPack.version);
    assert.equal(status.retrievedAt, realPack.retrievedAt);
    assert.equal(status.licence, 'CC0-1.0');
    assert.equal(status.counts.airlines, 2569);
  });
});

test('a failed read is not retried until it is asked for', async () => {
  await withFetch(() => missing, async calls => {
    await loadLibrary();
    await loadLibrary();
    await loadLibrary();
    assert.equal(calls(), 1, 'the throttle keeps a broken node from becoming a request loop');
    await loadLibrary(undefined, { force: true });
    assert.equal(calls(), 2, 'an explicit retry reads again');
  });
});

test('nothing answers before the library is loaded', () => {
  resetLibrary();
  assert.equal(libraryState().state, 'idle');
  assert.deepEqual(libraryAircraft(), []);
  assert.deepEqual(libraryAirlines(), []);
  assert.deepEqual(libraryByCode('airline', 'CA'), []);
  assert.deepEqual(libraryAddresses('airline', realPack.airlines[0]), []);
  assert.deepEqual(searchLibrary('airline', 'air'), []);
  assert.equal(libraryEntity('airline', 'Q1001052'), null);
  assert.deepEqual(libraryExcluded('aircraft'), []);
  assert.deepEqual(libraryOutOfScope(), []);
});

test('a shared code answers with every airline that claims it', async () => {
  await withFetch(() => ok(realPack), async () => {
    await loadLibrary();
    const claims = new Map();
    for (const row of realPack.airlines) for (const code of row.iata) claims.set(code, (claims.get(code) || 0) + 1);
    const shared = [...claims].find(([, count]) => count > 1);
    const unique = [...claims].find(([, count]) => count === 1);
    assert.ok(shared, 'the pack has a code claimed by more than one airline');
    assert.equal(libraryByCode('airline', shared[0]).length, shared[1]);
    assert.equal(libraryByCode('airline', shared[0].toLowerCase()).length, shared[1], 'a code is matched without regard to case');
    const one = libraryByCode('airline', unique[0]);
    assert.equal(one.length, 1);
    assert.ok(one[0].iata.includes(unique[0]));
    assert.deepEqual(libraryByCode('airline', 'ZZ9'), []);
    assert.deepEqual(libraryByCode('airport', 'CA'), []);
  });
});

test('a type is addressed only by a designator the registry knows', async () => {
  await withFetch(() => ok(realPack), async () => {
    await loadLibrary();
    const published = realPack.aircraft.find(row => row.designatorState === 'registry');
    assert.deepEqual(libraryByCode('aircraft', published.designator), [published]);
    const publishedCodes = new Set(realPack.aircraft.map(row => row.designator).filter(Boolean));
    const ambiguous = realPack.aircraft.find(row => row.designatorState === 'ambiguous' && row.designators.some(code => !publishedCodes.has(code)));
    assert.ok(ambiguous, 'an ambiguous row carries a candidate the pack does not publish');
    const candidate = ambiguous.designators.find(code => !publishedCodes.has(code));
    assert.deepEqual(libraryByCode('aircraft', candidate), [], 'a candidate designator never addresses a row');
    assert.equal(ambiguous.designator, null);
  });
});

test('a row is addressed only by a code nothing else claims', async () => {
  await withFetch(() => ok(realPack), async () => {
    await loadLibrary();
    const claims = new Map();
    for (const row of realPack.airlines) for (const code of [...row.iata, ...row.icao]) claims.set(code.toUpperCase(), (claims.get(code.toUpperCase()) || 0) + 1);
    let addressed = 0;
    for (const row of realPack.airlines) {
      const expected = [...row.iata, ...row.icao].filter(code => claims.get(code.toUpperCase()) === 1);
      assert.deepEqual(libraryAddresses('airline', row), expected);
      if (expected.length) addressed += 1;
    }
    assert.ok(addressed > 0 && addressed < realPack.airlines.length, 'some rows are addressable and some are not');
    const shared = realPack.airlines.find(row => !libraryAddresses('airline', row).length);
    assert.ok(shared.iata.length > 0, 'a row without an addressing code still carries codes');
    for (const row of realPack.aircraft) {
      assert.deepEqual(libraryAddresses('aircraft', row), row.designator ? [row.designator] : []);
    }
    assert.deepEqual(libraryAddresses('airport', realPack.airlines[0]), []);
    assert.deepEqual(libraryAddresses('airline', null), []);
  });
});

test('one row by id, and nothing for a kind that does not hold it', async () => {
  await withFetch(() => ok(realPack), async () => {
    await loadLibrary();
    const airline = realPack.airlines[0];
    const aircraft = realPack.aircraft[0];
    assert.equal(libraryEntity('airline', airline.id), airline);
    assert.equal(libraryEntity('aircraft', aircraft.id), aircraft);
    assert.equal(libraryEntity('airline', aircraft.id), null);
    assert.equal(libraryEntity('aircraft', 'Q0'), null);
    assert.equal(libraryEntity('airport', airline.id), null);
  });
});

test('search ranks an exact code first and honours its limit', async () => {
  await withFetch(() => ok(realPack), async () => {
    await loadLibrary();
    const published = realPack.aircraft.find(row => row.designatorState === 'registry');
    const byCode = searchLibrary('aircraft', published.designator);
    assert.equal(byCode[0], published);
    const byName = searchLibrary('aircraft', published.names.en.toLowerCase());
    assert.ok(byName.includes(published));
    const alias = published.aliases.en[0];
    if (alias) assert.ok(searchLibrary('aircraft', alias.toLowerCase()).includes(published), 'an alias finds the row');
    assert.equal(searchLibrary('airline', 'a', 5).length, 5);
    assert.deepEqual(searchLibrary('airline', ''), []);
    assert.deepEqual(searchLibrary('airline', 'zzzzzz'), []);
  });
});

test('the label is the Chinese name when the pack carries one', () => {
  assert.equal(libraryLabel({ names: { en: 'Boeing 737 MAX 8', zh: '波音737 MAX 8' } }), '波音737 MAX 8');
  assert.equal(libraryLabel({ names: { en: 'CB-16' } }), 'CB-16');
  assert.equal(libraryLabel({ names: { en: 'X', zh: '' } }), 'X');
  assert.equal(libraryLabel(null), '');
});

test('everything the rule left out says what it is and why', async () => {
  await withFetch(() => ok(realPack), async () => {
    await loadLibrary();
    for (const kind of ['aircraft', 'airline']) {
      const rows = libraryExcluded(kind);
      assert.ok(rows.length > 0);
      for (const row of rows) {
        assert.equal(typeof row.id, 'string');
        assert.equal(typeof row.kind, 'string');
        assert.equal(typeof row.via, 'string');
        assert.equal(typeof row.reason, 'string');
      }
    }
    assert.equal(libraryExcluded('aircraft').length, realPack.counts.excludedAircraft);
    assert.equal(libraryExcluded('airline').length, realPack.counts.excludedAirlines);
    const outOfScope = libraryOutOfScope();
    assert.equal(outOfScope.length, realPack.counts.outOfScopeAirlines);
    for (const row of outOfScope) {
      assert.equal(typeof row.reason, 'string');
      assert.equal(row.kind, undefined, 'an out-of-scope row was never classified');
    }
  });
});
