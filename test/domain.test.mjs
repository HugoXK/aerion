import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { flight } from '../src/core.mjs';
import {
  FLIGHT_STATUSES,
  FLIGHT_STATUS_LABELS,
  bookedCarriers,
  carriersOf,
  equipmentChanged,
  experiencedAircraft,
  experiencedCarrier,
  experiencedEntity,
  isConfirmed,
  isPending,
  isUnknownStatus,
  matchesEntity,
  plannedAircraft,
} from '../src/domain/semantics.mjs';
import { arc, distance, legCountry, legDistance } from '../src/domain/geo.mjs';
import { HEADLINE_FIELDS, collection, firsts, groupStates, headline, lifecycleSentence, passport, rarity, stats, tally } from '../src/domain/collection.mjs';
import {
  PACK_FORMAT,
  activeAircraftRegistry,
  activeAirlineRegistry,
  aircraftRegistry,
  airlineRegistry,
  airportRegistry,
  coreRegistry,
  lifecycleFacts,
  lifecycleFor,
  loadRegistries,
  registryStatus,
  resetRegistryCache,
  searchEntities,
  setActivePacks,
  validatePack,
} from '../src/domain/registry.mjs';
import { ASSET_ORIENTATION, ASSET_REASONS, assetFor, assetManifestState, dimensionPlate, loadAssetManifest, monogram, resetAssetManifest } from '../src/domain/assets.mjs';
import core from '../src/taxonomy-data.mjs';

const airports = new Map(JSON.parse(readFileSync('data/airports.json')).map(row => [row[0], row]));
const leg = (extra = {}) => flight({ date: '2025-01-01', from: 'PVG', to: 'SFO', marketingCarrier: 'MU', aircraftActual: 'B789', status: 'flown', ...extra }, airports);

const aircraftPack = {
  format: PACK_FORMAT,
  kind: 'aircraft',
  version: '2026.12.1-test.1',
  scope: '测试分母',
  sources: [{ id: 'fixture', version: '1', role: 'test' }],
  types: [
    { code: 'A359', name: 'A350-900', manufacturer: 'Airbus', family: 'A350', included: true },
    { code: 'B738', name: '737-800', manufacturer: 'Boeing', family: '737', included: true },
    { code: 'CONC', name: 'Concorde', manufacturer: 'Aérospatiale', family: 'Concorde', included: false, excludedReason: '已退出民用客运服务' },
  ],
  reference: [{ code: 'ZZZZ', name: 'Unknown Type', reason: '测试参考条目' }],
};
const airlinePack = {
  format: PACK_FORMAT,
  kind: 'airlines',
  version: '2026.12.1-test.1',
  scope: '测试分母',
  sources: [{ id: 'fixture', version: '1', role: 'test' }],
  airlines: [
    { code: 'MU', name: 'China Eastern', icao: 'CES', country: 'China', included: true },
    { code: 'FM', name: 'Shanghai Airlines', icao: 'CSH', country: 'China', included: true },
  ],
};

// ------------------------------------------------------------------ semantics
test('only flown and diverted legs are confirmed; everything else is pending', () => {
  for (const status of FLIGHT_STATUSES) {
    const row = leg({ status });
    assert.equal(isConfirmed(row), status === 'flown' || status === 'diverted', status);
    assert.equal(isPending(row), !(status === 'flown' || status === 'diverted'), status);
  }
  assert.equal(Object.keys(FLIGHT_STATUS_LABELS).sort().join(','), [...FLIGHT_STATUSES].sort().join(','));
  assert.equal(isUnknownStatus(leg({ status: 'unknown' })), true);
  assert.equal(isUnknownStatus(leg()), false);
});

test('the experienced carrier is the operator and the assumption is visible', () => {
  const codeshare = leg({ operatingCarrier: 'FM' });
  assert.deepEqual(experiencedCarrier(codeshare), { code: 'FM', assumed: false });
  assert.deepEqual(carriersOf(codeshare), ['MU', 'FM']);
  assert.deepEqual(bookedCarriers(codeshare), ['MU']);
  assert.equal(experiencedEntity(codeshare, 'airline', 'FM'), true);
  assert.equal(experiencedEntity(codeshare, 'airline', 'MU'), false);
  assert.equal(experiencedEntity(codeshare, 'marketing', 'MU'), true);
  assert.equal(matchesEntity(codeshare, 'airline', 'MU'), true);
  const same = leg({ operatingCarrier: 'MU' });
  assert.deepEqual(experiencedCarrier(same), { code: 'MU', assumed: false });
  assert.deepEqual(carriersOf(same), ['MU']);
  assert.deepEqual(experiencedCarrier(leg()), { code: 'MU', assumed: true });
  assert.deepEqual(experiencedCarrier(leg({ marketingCarrier: undefined })), { code: '', assumed: false });
});

test('the experienced aircraft is the one that flew, not the one that was planned', () => {
  const swapped = leg({ aircraftPlanned: 'B77W' });
  assert.equal(experiencedAircraft(swapped), 'B789');
  assert.equal(plannedAircraft(swapped), 'B77W');
  assert.equal(equipmentChanged(swapped), true);
  assert.equal(experiencedEntity(swapped, 'aircraft', 'B789'), true);
  assert.equal(experiencedEntity(swapped, 'aircraft', 'B77W'), false);
  assert.equal(matchesEntity(swapped, 'aircraft', 'B77W'), false);
  assert.equal(equipmentChanged(leg()), false);
  assert.equal(equipmentChanged(leg({ aircraftPlanned: 'B789' })), false);
});

// ----------------------------------------------------------------------- geo
test('a leg with an endpoint outside the table has no distance and no country', () => {
  const known = legDistance(airports, { from: 'PVG', to: 'SFO' });
  assert.ok(known > 9000 && known < 11000);
  assert.equal(legDistance(airports, { from: 'PVG', to: 'ZZZ' }), null);
  assert.equal(legDistance(undefined, { from: 'PVG', to: 'SFO' }), null);
  assert.equal(legCountry(airports, 'PVG'), 'CN');
  assert.equal(legCountry(airports, 'ZZZ'), '');
  assert.equal(distance(airports.get('PVG'), airports.get('PVG')), 0);
});

test('a trans-Pacific arc splits at the antimeridian without a wrap segment', () => {
  const segments = arc(airports.get('PVG'), airports.get('LAX'), 8);
  assert.equal(segments.length, 2);
  for (const segment of segments) {
    for (let i = 1; i < segment.length; i++) {
      assert.ok(Math.abs(segment[i][0] - segment[i - 1][0]) <= 180.0001);
    }
  }
});

// ----------------------------------------------------------------- collection
test('the headline projection is exactly the five published keys', () => {
  const detail = stats([leg(), leg({ status: 'unknown' }), leg({ operatingCarrier: 'FM', date: '2025-02-01', flightNumber: 'MU2' })], airports);
  assert.equal(detail.flights, 2);
  assert.equal(detail.airports, 2);
  assert.equal(detail.airlines, 2);
  assert.equal(detail.aircraft, 1);
  assert.equal(detail.km, Math.round(2 * legDistance(airports, { from: 'PVG', to: 'SFO' })));
  const published = headline(detail);
  assert.deepEqual(Object.keys(published).sort(), [...HEADLINE_FIELDS].sort());
  assert.deepEqual(published, { flights: 2, airports: 2, airlines: 2, aircraft: 1, km: detail.km });
  assert.deepEqual([...HEADLINE_FIELDS], ['flights', 'airports', 'airlines', 'aircraft', 'km']);
});

test('the detail totals report what could not be counted', () => {
  // A stored row can name a code the current table no longer has: it stays a
  // distinct endpoint in the ledger, but it has no distance and no country.
  const orphan = { ...leg(), id: 'orphan', to: 'ZZZ', date: '2025-03-01', flightNumber: 'MU3' };
  const detail = stats([leg(), leg({ status: 'unknown' }), orphan], airports);
  assert.equal(detail.records, 3);
  assert.equal(detail.flights, 2);
  assert.equal(detail.pending, 1);
  assert.equal(detail.unlocated, 1);
  assert.equal(detail.airports, 3);
  assert.equal(detail.marketingAirlines, 1);
  assert.equal(detail.countries, 2);
  // An unlocated leg contributes no kilometres, never a zero-filled distance.
  assert.equal(detail.km, Math.round(legDistance(airports, { from: 'PVG', to: 'SFO' })));
});

test('collection states carry the denominator, the reason and the leg evidence', () => {
  const registry = aircraftRegistry(aircraftPack);
  const view = collection([leg({ aircraftActual: 'A359' }), leg({ aircraftActual: 'B738', status: 'unknown', date: '2025-02-01', flightNumber: 'MU2' })], registry);
  assert.equal(view.kind, 'aircraft');
  assert.equal(view.version, aircraftPack.version);
  assert.equal(view.denominator, 2);
  assert.equal(view.flown, 1);
  assert.equal(view.completion.state, 'in_progress');
  assert.equal(view.completion.percent, 50);
  assert.deepEqual(view.missing.map(state => state.code), []);
  assert.deepEqual(view.pending.map(state => state.code), ['B738']);
  assert.deepEqual(view.excluded.map(state => state.code), ['CONC']);
  assert.equal(view.excluded[0].reason, '已退出民用客运服务');
  assert.deepEqual(view.legs, { confirmed: 1, pending: 1 });
  assert.equal(view.states.find(state => state.code === 'A359').firstDate, '2025-01-01');
});

test('a code outside the registry is reported with its reference entry, never added to the denominator', () => {
  const view = collection([leg({ aircraftActual: 'ZZZZ' })], aircraftRegistry(aircraftPack));
  assert.equal(view.denominator, 2);
  assert.equal(view.flown, 0);
  assert.equal(view.unknown.length, 1);
  assert.equal(view.unknown[0].code, 'ZZZZ');
  assert.equal(view.unknown[0].name, 'Unknown Type');
  assert.equal(view.unknown[0].reference, true);
  assert.equal(view.unknown[0].reason, '测试参考条目');
  assert.equal(view.unknown[0].legs, 1);
});

test('an empty denominator reports an empty collection instead of dividing by zero', () => {
  const view = collection([leg()], aircraftRegistry({ ...aircraftPack, types: [] }));
  // An invalid pack is refused, so the curated core is used instead.
  assert.equal(view.version, core.version);
  const empty = collection([], { ...aircraftRegistry(aircraftPack), entities: [] });
  assert.equal(empty.denominator, 0);
  assert.equal(empty.completion.state, 'empty');
  assert.equal(empty.completion.percent, 0);
});

test('the airline registry can count the operator or the booked brand, never both at once', () => {
  const codeshare = leg({ operatingCarrier: 'FM' });
  const operating = collection([codeshare], airlineRegistry(airlinePack));
  const marketing = collection([codeshare], airlineRegistry(airlinePack, { dimension: 'marketing' }));
  assert.deepEqual(operating.states.filter(state => state.state === 'flown').map(state => state.code), ['FM']);
  assert.deepEqual(marketing.states.filter(state => state.state === 'flown').map(state => state.code), ['MU']);
  assert.equal(operating.kind, 'airline');
  assert.equal(marketing.kind, 'marketing');
  assert.equal(operating.states.find(state => state.code === 'MU').state, 'missing');
});

// A carrier that ceased operating after the window stays collectable: the
// state, the denominator and the leg evidence are exactly what they were.
const ceasedPack = {
  ...airlinePack,
  airlines: [
    ...airlinePack.airlines,
    {
      code: 'OZ',
      name: 'Asiana Airlines',
      icao: 'AAR',
      country: 'South Korea',
      included: true,
      lifecycle: { status: 'ceased', date: '2026-12-16', into: 'MU', intoName: 'China Eastern', basis: '测试依据', sources: ['https://example.test/news'] },
    },
  ],
};

test('a carrier that ceased operating stays in the denominator and a leg flown before that date still lights it', () => {
  assert.equal(validatePack(ceasedPack, 'airlines'), true);
  const registry = airlineRegistry(ceasedPack);
  // The same carrier without the fact is the control: the fact may only change
  // a sentence, never a state, a count or the denominator.
  const withoutFact = { ...ceasedPack, airlines: ceasedPack.airlines.map(airline => (airline.code === 'OZ' ? { code: 'OZ', name: 'Asiana Airlines', icao: 'AAR', country: 'South Korea', included: true } : airline)) };
  const control = airlineRegistry(withoutFact);
  const shape = view => view.states.map(state => [state.code, state.state, state.legs, state.firstDate]);
  const before = collection([leg({ operatingCarrier: 'OZ', date: '2026-12-10' })], registry);
  assert.equal(before.denominator, 3);
  assert.equal(before.flown, 1);
  assert.deepEqual(shape(before), shape(collection([leg({ operatingCarrier: 'OZ', date: '2026-12-10' })], control)));
  assert.equal(before.completion.percent, collection([leg({ operatingCarrier: 'OZ', date: '2026-12-10' })], control).completion.percent);
  const flown = before.states.find(state => state.code === 'OZ');
  assert.equal(flown.state, 'flown');
  assert.equal(flown.reason, '');
  assert.equal(flown.legs, 1);
  assert.equal(flown.firstDate, '2026-12-10');
  assert.equal(flown.lifecycle.status, 'ceased');
  // A leg dated after the cease date is still the traveller's record; nothing
  // here re-judges it, and the pending state is the same as for any carrier.
  const after = collection([leg({ operatingCarrier: 'OZ', date: '2026-12-20', status: 'unknown' })], registry);
  assert.equal(after.states.find(state => state.code === 'OZ').state, 'pending');
  assert.equal(after.denominator, 3);
  assert.deepEqual(shape(after), shape(collection([leg({ operatingCarrier: 'OZ', date: '2026-12-20', status: 'unknown' })], control)));
  const missing = collection([], registry).states.find(state => state.code === 'OZ');
  assert.equal(missing.state, 'missing');
  assert.equal(missing.reason, '已停止运营：2026-12-16 之后并入 China Eastern（MU）；历史航段仍可点亮');
  assert.equal(collection([], control).states.find(state => state.code === 'OZ').reason, '属于当前机库范围但尚未记录');
  assert.equal(lifecycleSentence({ status: 'ceased', date: '2026-12-16' }), '已停止运营：2026-12-16 之后不再以本名承运');
  assert.equal(lifecycleSentence(undefined), '');
});

test('a pack whose lifecycle fact cannot be read is refused instead of being shown with a guess', () => {
  const withLifecycle = lifecycle => ({ ...airlinePack, airlines: [{ code: 'OZ', name: 'Asiana Airlines', included: true, lifecycle }] });
  const valid = { status: 'ceased', date: '2026-12-16', basis: '测试依据', sources: ['https://example.test/news'] };
  assert.equal(validatePack(withLifecycle(valid), 'airlines'), true);
  assert.equal(validatePack(withLifecycle({ ...valid, status: 'merged' }), 'airlines'), false);
  assert.equal(validatePack(withLifecycle({ ...valid, date: '2026-13-01' }), 'airlines'), false);
  assert.equal(validatePack(withLifecycle({ ...valid, basis: '' }), 'airlines'), false);
  assert.equal(validatePack(withLifecycle({ ...valid, sources: [] }), 'airlines'), false);
  assert.equal(validatePack(withLifecycle({ ...valid, sources: ['http://example.test'] }), 'airlines'), false);
  assert.equal(validatePack(withLifecycle({ ...valid, into: 'Korean Air' }), 'airlines'), false);
  assert.equal(validatePack(withLifecycle('ceased'), 'airlines'), false);
});

test('group states ignore excluded entities and sort by what was flown', () => {
  const view = collection([leg({ aircraftActual: 'A359' })], aircraftRegistry(aircraftPack));
  const families = groupStates(view.states, state => state.manufacturer);
  assert.deepEqual(families.map(group => group.key), ['Airbus', 'Boeing']);
  assert.equal(families[0].flown, 1);
  assert.equal(families[1].flown, 0);
  assert.equal(families.reduce((sum, group) => sum + group.denominator, 0), view.denominator);
});

test('tally counts confirmed legs only, by field or by picker', () => {
  const ledger = [leg(), leg({ status: 'scheduled', date: '2025-02-01', flightNumber: 'MU2' }), leg({ operatingCarrier: 'FM', date: '2025-03-01', flightNumber: 'MU3' })];
  assert.deepEqual(tally(ledger, 'aircraftActual'), [['B789', 2]]);
  assert.deepEqual(tally(ledger, row => experiencedCarrier(row).code), [['FM', 1], ['MU', 1]]);
});

test('rarest types come first and an insufficient sample says so', () => {
  const ledger = [];
  for (let i = 0; i < 12; i++) ledger.push(leg({ date: `2025-01-${String(i + 1).padStart(2, '0')}`, flightNumber: `A${i}` }));
  for (let i = 0; i < 8; i++) ledger.push(leg({ date: `2025-02-${String(i + 1).padStart(2, '0')}`, flightNumber: `B${i}`, aircraftActual: 'A359' }));
  const view = rarity(ledger, { minSample: 20 });
  assert.equal(view.state, 'ok');
  assert.deepEqual(view.items.map(item => item.code), ['A359', 'B789']);
  assert.equal(view.items[0].share, 40);
  assert.equal(view.items[1].share, 60);
  const small = rarity(ledger.slice(0, 5), { minSample: 20 });
  assert.equal(small.state, 'insufficient_sample');
  assert.equal(small.items.length, 0);
});

test('passport and firsts survive an airport that is missing from the table', () => {
  const registry = aircraftRegistry(aircraftPack);
  const orphan = { ...leg(), id: 'orphan', from: 'PVG', to: 'ZZZ', flightNumber: 'MU9', date: '2024-06-01' };
  const years = passport([orphan], airports, registry);
  assert.equal(years.length, 1);
  assert.equal(years[0].flights, 1);
  assert.equal(years[0].km, 0);
  assert.equal(years[0].unlocated, 1);
  assert.equal(years[0].longest, null);
  const first = firsts([orphan], airports, registry);
  assert.equal(first.newCountry.country, 'CN');
});

// ------------------------------------------------------------------- registry
test('a pack is accepted only when its format, kind and every entity check out', () => {
  assert.equal(validatePack(aircraftPack, 'aircraft'), true);
  assert.equal(validatePack(airlinePack, 'airlines'), true);
  assert.equal(validatePack(aircraftPack, 'airlines'), false);
  assert.equal(validatePack({ ...aircraftPack, format: 'other' }, 'aircraft'), false);
  assert.equal(validatePack({ ...aircraftPack, version: '' }, 'aircraft'), false);
  assert.equal(validatePack({ ...aircraftPack, types: [] }, 'aircraft'), false);
  assert.equal(validatePack({ ...aircraftPack, types: [{ code: 'A359' }, { code: 'A359' }] }, 'aircraft'), false);
  // An entity outside the denominator must say why.
  assert.equal(validatePack({ ...aircraftPack, types: [{ code: 'CONC', included: false }] }, 'aircraft'), false);
  assert.equal(validatePack({ ...aircraftPack, types: [{ code: 'CONC', included: false, excludedReason: 'why' }] }, 'aircraft'), true);
});

test('an invalid pack falls back to the curated core instead of guessing', () => {
  const registry = aircraftRegistry({ ...aircraftPack, types: [{ code: '' }] });
  assert.equal(registry.version, core.version);
  assert.equal(registry.complete, false);
  assert.equal(registry.type('A359').name, 'A350-900');
  assert.equal(coreRegistry.airline('MU').name, 'China Eastern');
  assert.equal(coreRegistry.type('nope'), null);
});

test('the airport registry is built from the airport table and counts both endpoints', () => {
  const registry = airportRegistry(airports, { datasetVersion: 'test' });
  const view = collection([leg()], registry);
  assert.equal(view.denominator, airports.size);
  assert.equal(view.flown, 2);
  assert.equal(view.states.find(state => state.code === 'PVG').country, 'CN');
  assert.equal(view.states.find(state => state.code === 'SFO').country, 'US');
});

test('entity search ranks exact codes, then prefixes, then names', () => {
  assert.deepEqual(searchEntities(aircraftPack.types, 'a359').map(entity => entity.code), ['A359']);
  assert.deepEqual(searchEntities(aircraftPack.types, 'b73').map(entity => entity.code), ['B738']);
  assert.deepEqual(searchEntities(aircraftPack.types, 'boeing').map(entity => entity.code), ['B738']);
  assert.deepEqual(searchEntities(airlinePack.airlines, 'ces').map(entity => entity.code), ['MU']);
  assert.deepEqual(searchEntities(aircraftPack.types, ''), []);
  assert.equal(searchEntities(aircraftPack.types, 'a', 1).length, 1);
});

test('active registries can be installed and reset', () => {
  resetRegistryCache();
  const installed = setActivePacks({ aircraft: aircraftPack, airlines: airlinePack });
  assert.equal(installed.aircraft.complete, true);
  assert.equal(installed.aircraft.denominator, 2);
  assert.equal(installed.airlines.denominator, 2);
  assert.equal(activeAircraftRegistry().version, aircraftPack.version);
  assert.equal(activeAirlineRegistry('marketing').kind, 'marketing');
  assert.equal(registryStatus().airlines.version, airlinePack.version);
  // An invalid pack is refused and the curated core stays active.
  setActivePacks({ aircraft: { format: 'nope' } });
  assert.equal(activeAircraftRegistry().version, core.version);
  resetRegistryCache();
  assert.equal(registryStatus().aircraft.complete, false);
});

test('a pack that cannot be fetched leaves the curated core and says it is incomplete', async () => {
  resetRegistryCache();
  const original = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: false, status: 404, json: async () => ({}) });
  try {
    const status = await loadRegistries();
    assert.equal(status.aircraft.complete, false);
    assert.equal(status.airlines.complete, false);
    assert.equal(activeAircraftRegistry().version, core.version);
  } finally {
    globalThis.fetch = original;
    resetRegistryCache();
  }
});

test('a fetched pack becomes the active registry', async () => {
  resetRegistryCache();
  const original = globalThis.fetch;
  globalThis.fetch = async url => ({ ok: true, status: 200, json: async () => (String(url).includes('airlines') ? airlinePack : aircraftPack) });
  try {
    const status = await loadRegistries();
    assert.equal(status.aircraft.complete, true);
    assert.equal(activeAircraftRegistry().type('B738').name, '737-800');
    assert.equal(activeAirlineRegistry().airline('FM').name, 'Shanghai Airlines');
  } finally {
    globalThis.fetch = original;
    resetRegistryCache();
  }
});

test('the lifecycle fact is available under the curated core and is the pack\'s own fact', () => {
  resetRegistryCache();
  try {
    // The curated core is the default registry and does not carry OZ, so the
    // fact comes from the generated curation module.
    assert.equal(activeAirlineRegistry().airline('OZ'), null);
    const fact = lifecycleFor('OZ');
    assert.equal(fact.status, 'ceased');
    assert.equal(fact.date, '2026-12-16');
    assert.equal(fact.into, 'KE');
    assert.equal(fact.intoName, 'Korean Air');
    assert.deepEqual(Object.keys(lifecycleFacts()), ['OZ']);
    assert.equal(lifecycleFor('MU'), null);
    assert.equal(lifecycleFor(''), null);
    assert.equal(lifecycleFor('constructor'), null);
    const pack = JSON.parse(readFileSync('data/registry/airlines.json', 'utf8'));
    assert.deepEqual(pack.airlines.find(airline => airline.code === 'OZ').lifecycle, { ...fact });
    // With the pack active the registry's own copy is the one that answers.
    setActivePacks({ airlines: pack });
    assert.equal(lifecycleFor('OZ'), activeAirlineRegistry().airline('OZ').lifecycle);
  } finally {
    resetRegistryCache();
  }
});

// --------------------------------------------------------------------- assets
const manifest = {
  format: 'aerion-asset-pack-v1',
  policy: 'Marks are trademarks of their owners and are shown for identification only.',
  sources: [{ id: 'test', name: 'Test source', version: '1', url: '', licence: 'CC0-1.0', note: '' }],
  assets: {
    'airline:MU': {
      kind: 'airline',
      code: 'MU',
      name: 'China Eastern',
      source: 'test',
      attribution: 'Test',
      licence: 'CC0-1.0',
      variants: {
        logo: { src: 'assets/marks/mu.svg', transparent: true, w: 120, h: 40 },
        logoMono: { src: 'assets/marks/mu-mono.svg', transparent: true, w: 120, h: 40, tone: 'light' },
      },
    },
    'airline:FM': { kind: 'airline', code: 'FM', attribution: 'Test', licence: 'CC0-1.0' },
    'aircraft:A359': { kind: 'aircraft', code: 'A359', src: 'assets/types/a359.svg', attribution: 'Test', licence: 'CC0-1.0', orientation: 'nose-right', transparent: true, w: 506, h: 124, tone: 'light' },
    'aircraft:B738': { kind: 'aircraft', code: 'B738', src: 'assets/types/b738.svg', attribution: 'Test', licence: 'CC0-1.0', orientation: 'nose-left' },
    'aircraft:B789': { kind: 'aircraft', code: 'B789', src: 'assets/types/b789.svg', attribution: 'Test', licence: 'CC0-1.0', orientation: 'nose-left', mirrorable: true },
    'aircraft:A320': { kind: 'aircraft', code: 'A320', src: 'assets/types/a320.svg' },
  },
};

async function withManifest(run) {
  resetAssetManifest();
  const original = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => manifest });
  try {
    const loaded = await loadAssetManifest();
    assert.equal(loaded.state, 'ready');
    assert.equal(loaded.count, 6);
    return run();
  } finally {
    globalThis.fetch = original;
    resetAssetManifest();
  }
}

test('without a pack every entity is pending with a reason and no source', () => {
  resetAssetManifest();
  const asset = assetFor('airline', 'MU');
  assert.equal(asset.state, 'pending');
  assert.equal(asset.reason, ASSET_REASONS.noPack);
  assert.equal(asset.src, '');
  assert.equal(assetManifestState().state, 'idle');
});

test('a 404 pack is a missing pack, not an error, and never blocks a collection', async () => {
  resetAssetManifest();
  const original = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: false, status: 404 });
  try {
    const loaded = await loadAssetManifest();
    assert.equal(loaded.state, 'missing');
    assert.equal(assetFor('aircraft', 'A359').reason, ASSET_REASONS.noPack);
  } finally {
    globalThis.fetch = original;
    resetAssetManifest();
  }
});

test('aircraft artwork must face the declared way, carry provenance and never impersonate', async () => {
  await withManifest(() => {
    assert.equal(assetFor('airline', 'MU').state, 'ready');
    assert.equal(assetFor('airline', 'MU').licence, 'CC0-1.0');
    assert.equal(assetFor('aircraft', 'A359').state, 'ready');
    assert.equal(assetFor('aircraft', 'A359').mirror, false);
    assert.equal(assetFor('aircraft', 'A359').transparent, true);
    assert.equal(assetFor('aircraft', 'A359').width, 506);
    // Nose-left artwork with lettering cannot be mirrored into a false image.
    const left = assetFor('aircraft', 'B738');
    assert.equal(left.state, 'pending');
    assert.equal(left.reason, ASSET_REASONS.orientation);
    assert.equal(left.src, 'assets/types/b738.svg');
    const mirrorable = assetFor('aircraft', 'B789');
    assert.equal(mirrorable.state, 'ready');
    assert.equal(mirrorable.mirror, true);
    assert.equal(assetFor('aircraft', 'A320').reason, ASSET_REASONS.invalid);
    assert.equal(assetFor('aircraft', 'ZZZZ').reason, ASSET_REASONS.missing);
    assert.equal(ASSET_ORIENTATION.noseRight, 'nose-right');
  });
});

test('an airline mark is picked by variant and falls back to a usable one', async () => {
  await withManifest(() => {
    const logo = assetFor('airline', 'MU');
    assert.equal(logo.variant, 'logo');
    assert.equal(logo.src, 'assets/marks/mu.svg');
    assert.equal(logo.width, 120);
    assert.equal(logo.height, 40);
    // The tone is the plate, never the mark: a variant without a tone is ink.
    assert.equal(logo.tone, 'dark');
    const mono = assetFor('airline', 'MU', { variant: 'logoMono' });
    assert.equal(mono.variant, 'logoMono');
    assert.equal(mono.src, 'assets/marks/mu-mono.svg');
    assert.equal(mono.tone, 'light');
    // A variant the entry does not ship falls back instead of failing.
    const icon = assetFor('airline', 'MU', { variant: 'icon' });
    assert.equal(icon.state, 'ready');
    assert.equal(icon.variant, 'logo');
    assert.equal(icon.tone, 'dark');
    // An entry without a usable file is pending with a reason, never a broken image.
    assert.equal(assetFor('airline', 'FM').reason, ASSET_REASONS.invalid);
    assert.equal(assetManifestState().sources.length, 1);
    assert.match(assetManifestState().policy, /trademarks/);
  });
});

test('a light aircraft picture is recorded as light, and a pending asset has no ink', async () => {
  await withManifest(() => {
    assert.equal(assetFor('aircraft', 'A359').tone, 'light');
    assert.equal(assetFor('aircraft', 'B738').tone, 'dark');
    assert.equal(assetFor('aircraft', 'ZZZZ').tone, 'dark');
  });
});

test('the typographic stand-in and the dimension plate never invent a picture', () => {
  assert.deepEqual(monogram('airline', { code: 'MU', name: 'China Eastern' }), { text: 'MU', label: 'China Eastern' });
  assert.deepEqual(monogram('aircraft', { code: 'A359', name: 'A350-900' }), { text: 'A359', label: 'A350-900' });
  assert.deepEqual(monogram('airport', { code: 'PVG', name: 'Shanghai Pudong' }), { text: 'PVG', label: 'Shanghai Pudong' });
  assert.deepEqual(monogram('mission', { name: 'Collect two airports' }), { text: 'CT', label: 'Collect two airports' });
  assert.deepEqual(monogram('airline', null), { text: '—', label: '未知' });
  assert.equal(dimensionPlate({ code: 'A359' }), null);
  assert.equal(dimensionPlate({ code: 'A359', dims: { length: 0, span: 64.75 } }), null);
  assert.deepEqual(dimensionPlate({ code: 'A359', dims: { length: 66.8, span: 64.75, height: 17.05, source: 'test' } }), {
    length: 66.8,
    span: 64.75,
    height: 17.05,
    unit: 'm',
    source: 'test',
  });
});
