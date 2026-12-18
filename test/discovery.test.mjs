import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { flight } from '../src/core.mjs';
import {
  collection,
  airlineCollection,
  collectionGaps,
  firsts,
  passport,
  rarity,
  gaps,
  dimensions,
} from '../src/discovery.mjs';
import data from '../src/taxonomy-data.mjs';

const airports = new Map(JSON.parse(readFileSync('data/airports.json')).map(row => [row[0], row]));
// A row is only ever confirmed when it says so: the helper defaults to `flown`
// so a test has to opt out explicitly to build a pending leg.
const row = (date, from, to, aircraftActual, marketingCarrier = 'MU', extra = {}) =>
  flight({ date, from, to, aircraftActual, marketingCarrier, status: 'flown', ...extra }, airports);
const rows = list => list.map(([date, from, to, code, carrier]) => row(date, from, to, code, carrier));

test('taxonomy dataset is versioned, scoped and every exclusion names a reason', () => {
  assert.match(data.version, /^\d{4}\.\d+\.\d+$/);
  assert.ok(data.scope.length > 0);
  assert.ok(data.exclusions.length > 0);
  assert.ok(data.variants.length > 0);
  assert.ok(data.airlines.length > 0);
  for (const variant of data.variants) {
    assert.ok(variant.id && variant.code && variant.manufacturer && variant.family && variant.name, variant.code);
    if (variant.included === false) assert.ok(variant.excludedReason, `excluded ${variant.code} needs a reason`);
  }
  for (const airline of data.airlines) {
    assert.ok(airline.id && airline.iata && airline.name, airline.iata);
    if (airline.included === false) assert.ok(airline.excludedReason, `excluded ${airline.iata} needs a reason`);
  }
});

test('completion is computed against the included denominator, not a literal', () => {
  const ledger = rows([['2024-01-01', 'PVG', 'SFO', 'A359', 'MU']]);
  const view = collection(ledger);
  const included = data.variants.filter(variant => variant.included !== false);
  assert.equal(view.denominator, included.length);
  assert.equal(view.flown, 1);
  assert.equal(view.completion.denominator, included.length);
  assert.equal(view.completion.flown, 1);
  assert.equal(view.completion.percent, Math.round((1 / included.length) * 1000) / 10);
  assert.equal(view.missing.length, included.length - 1);
  assert.equal(view.missing.some(item => item.code === 'A359'), false);
  const familyTotal = view.families.reduce((sum, family) => sum + family.denominator, 0);
  assert.equal(familyTotal, view.denominator);
  assert.ok(view.families.every(family => family.flown + family.missing.length === family.denominator));
  assert.ok(view.missing.every(item => item.reason));
});

test('excluded entities are excluded with a reason, never silently missing', () => {
  const view = collection([]);
  const concorde = view.states.find(state => state.code === 'CONC');
  assert.equal(concorde.state, 'excluded');
  assert.equal(concorde.included, false);
  assert.ok(view.excluded.some(item => item.code === 'CONC' && /退出/.test(item.reason)));
  assert.equal(view.missing.some(item => item.code === 'CONC'), false);
  assert.ok(view.exclusions.length > 0);
});

test('unknown flown codes are listed and never dropped', () => {
  const ledger = rows([['2024-01-01', 'PVG', 'SFO', 'ZZZZ']]);
  const view = collection(ledger);
  assert.deepEqual(view.unknown.map(item => item.code), ['ZZZZ']);
  assert.equal(view.unknown[0].state, 'unknown');
  assert.equal(view.unknown[0].legs, 1);
  assert.equal(view.unknown[0].pendingLegs, 0);
  // The reason names the cutoff of the data, never a version label, and never
  // a date the product cannot stand behind.
  assert.match(view.unknown[0].reason, /^不在当前机库范围内（数据截止 \d{4}-\d{2}-\d{2}）$/);
  assert.equal(view.flown, 0);
  assert.equal(view.missing.some(item => item.code === 'ZZZZ'), false);
});

test('airline completion uses the same four states and denominator', () => {
  const view = airlineCollection(rows([['2024-01-01', 'PVG', 'SFO', 'A359', 'MU']]));
  const included = data.airlines.filter(airline => airline.included !== false);
  assert.equal(view.denominator, included.length);
  assert.equal(view.flown, 1);
  assert.deepEqual(view.unknown, []);
  assert.equal(view.missing.some(item => item.code === 'MU'), false);
  assert.ok(view.excluded.every(item => item.reason));
});

test('the operator is the collected airline; a codeshare brand does not unlock', () => {
  const codeshare = row('2024-01-01', 'PVG', 'SFO', 'A359', 'MU', { operatingCarrier: 'FM' });
  const view = airlineCollection([codeshare]);
  // FM is outside the curated core, so it is reported as an unknown code and
  // never added to the denominator; MU only marketed the leg.
  assert.equal(view.flown, 0);
  assert.deepEqual(view.unknown.map(item => item.code), ['FM']);
  assert.equal(view.unknown[0].legs, 1);
  assert.equal(view.states.find(state => state.code === 'MU').state, 'missing');
  assert.equal(view.missing.some(item => item.code === 'FM'), false);
  // The same leg without an operator falls back to the marketing brand.
  const assumed = airlineCollection([row('2024-01-01', 'PVG', 'SFO', 'A359', 'MU')]);
  assert.equal(assumed.flown, 1);
  assert.equal(assumed.states.find(state => state.code === 'MU').state, 'flown');
});

test('an operator that was never recorded is assumed from the marketing brand and says so', () => {
  const view = airlineCollection(rows([['2024-01-01', 'PVG', 'SFO', 'A359', 'MU']]));
  const state = view.states.find(item => item.code === 'MU');
  assert.equal(state.state, 'flown');
  assert.equal(state.legs, 1);
  assert.equal(state.assumedLegs, 1);
});

test('a pending leg never unlocks an entity but is reported as pending', () => {
  const pending = row('2024-01-01', 'PVG', 'SFO', 'A359', 'MU', { status: 'unknown' });
  const view = collection([pending]);
  assert.equal(view.flown, 0);
  assert.equal(view.legs.pending, 1);
  const state = view.states.find(item => item.code === 'A359');
  assert.equal(state.state, 'pending');
  assert.equal(state.legs, 0);
  assert.equal(state.pendingLegs, 1);
  assert.ok(view.pending.some(item => item.code === 'A359'));
  assert.equal(view.missing.some(item => item.code === 'A359'), false);
  // Confirming the leg is the only thing that unlocks it.
  const confirmed = collection([row('2024-01-01', 'PVG', 'SFO', 'A359', 'MU')]);
  assert.equal(confirmed.states.find(item => item.code === 'A359').state, 'flown');
});

test('collection gaps list unflown entities with an explicit reason', () => {
  const found = collectionGaps(rows([['2024-01-01', 'PVG', 'SFO', 'A359', 'MU']]));
  assert.ok(found.variants.every(item => item.reason));
  assert.ok(found.airlines.every(item => item.reason));
  assert.equal(found.variants.some(item => item.code === 'A359'), false);
  assert.equal(found.airlines.some(item => item.code === 'MU'), false);
});

test('rarity is insufficient_sample below the threshold and never says rare', () => {
  const below = rows(Array.from({ length: 19 }, (_, i) => [`2024-01-${String(i + 1).padStart(2, '0')}`, 'PVG', 'SFO', 'A359']));
  const low = rarity(below, { minSample: 20 });
  assert.equal(low.state, 'insufficient_sample');
  assert.equal(low.denominator, 19);
  assert.deepEqual(low.items, []);
  assert.match(low.reason, /19/);
  assert.doesNotMatch(JSON.stringify(low), /"rare"|globally rare/i);
  const atThreshold = rarity([...below, row('2024-02-01', 'PVG', 'SFO', 'A359')], { minSample: 20 });
  assert.equal(atThreshold.state, 'ok');
  assert.equal(atThreshold.denominator, 20);
  assert.equal(atThreshold.items[0].code, 'A359');
  assert.equal(atThreshold.items.reduce((sum, item) => sum + item.count, 0), 20);
});

test('rarity shares are taken over typed confirmed legs and add up to 100 %', () => {
  const ledger = [
    ...rows(Array.from({ length: 12 }, (_, i) => [`2024-01-${String(i + 1).padStart(2, '0')}`, 'PVG', 'SFO', 'A359'])),
    ...rows(Array.from({ length: 8 }, (_, i) => [`2024-02-${String(i + 1).padStart(2, '0')}`, 'PVG', 'SFO', 'B789'])),
    row('2024-03-01', 'PVG', 'SFO', '', 'MU'),
    row('2024-03-02', 'PVG', 'SFO', 'B789', 'MU', { status: 'scheduled' }),
  ];
  const view = rarity(ledger, { minSample: 20 });
  assert.equal(view.state, 'ok');
  assert.equal(view.denominator, 20);
  assert.equal(view.untyped, 1);
  const total = view.items.reduce((sum, item) => sum + item.share, 0);
  assert.ok(Math.abs(total - 100) < 0.2, `shares sum to ${total}`);
  assert.deepEqual(view.items.map(item => item.code), ['B789', 'A359']);
});

test('scheduled and cancelled legs never count as collection experience', () => {
  const ledger = [
    flight({ date: '2024-01-01', from: 'PVG', to: 'SFO', aircraftActual: 'A359', status: 'scheduled' }, airports),
    flight({ date: '2024-02-01', from: 'PVG', to: 'SFO', aircraftActual: 'B789', status: 'cancelled' }, airports),
  ];
  const view = collection(ledger);
  assert.equal(view.flown, 0);
  assert.deepEqual(view.unknown, []);
  assert.equal(view.pending.length, 2);
});

test('firsts and passport are deterministic and stamped with the taxonomy version', () => {
  const ledger = rows([
    ['2023-03-01', 'PVG', 'SFO', 'A359', 'MU'],
    ['2024-05-01', 'SFO', 'PVG', 'A388', 'MU'],
    ['2024-06-01', 'PVG', 'HND', 'B789', 'NH'],
  ]);
  const a = JSON.stringify(passport(ledger, airports));
  const b = JSON.stringify(passport(ledger, airports));
  assert.equal(a, b);
  const years = passport(ledger, airports);
  assert.equal(years.length, 2);
  assert.ok(years.every(year => year.taxonomyVersion === data.version));
  assert.equal(JSON.stringify(firsts(ledger, airports)), JSON.stringify(firsts(ledger, airports)));
  const first = firsts(ledger, airports);
  assert.equal(first.taxonomyVersion, data.version);
  assert.equal(first.widebody.code, 'A359');
  assert.equal(first.fourEngine.code, 'A388');
});

test('a first country counts at either endpoint of the leg', () => {
  const ledger = rows([
    ['2023-03-01', 'PVG', 'SFO', 'A359', 'MU'],
    ['2024-05-01', 'HND', 'PVG', 'B789', 'NH'],
  ]);
  const first = firsts(ledger, airports);
  assert.equal(first.newCountry.country, 'CN');
  assert.equal(first.newCountry.airport, 'PVG');
  assert.equal(first.newCountry.flight, ledger[0].id);
});

test('identical ledgers produce byte-identical collection output', () => {
  const ledger = rows([['2024-01-01', 'PVG', 'SFO', 'A359', 'MU'], ['2024-02-01', 'PVG', 'SFO', 'B789', 'MU']]);
  assert.equal(JSON.stringify(collection(ledger)), JSON.stringify(collection(ledger)));
  assert.equal(JSON.stringify(airlineCollection(ledger)), JSON.stringify(airlineCollection(ledger)));
});

test('airport gaps are distance-sorted with deterministic tie-breaking', () => {
  const result = gaps(rows([['2024-01-01', 'PVG', 'SFO', 'A359']]), airports, 'PVG', 2500, 8);
  assert.ok(result.length > 0);
  assert.equal(result.length, 8);
  for (let i = 1; i < result.length; i++) {
    const previous = result[i - 1];
    const current = result[i];
    assert.ok(previous.km < current.km || (previous.km === current.km && previous.code.localeCompare(current.code) <= 0));
  }
  assert.equal(result.some(item => ['PVG', 'SFO'].includes(item.code)), false);
});

test('new collection dimensions state their sample source and never score rarity without one', async () => {
  const day = (year, i) => `${year}-01-${String(i + 1).padStart(2, '0')}`;
  const nineteen = Array.from({ length: 19 }, (_, i) => row(day(2024, i), 'PVG', 'SFO', 'A359', 'MU'));
  const low = await dimensions(nineteen);
  assert.deepEqual(low.dimensions.map(item => item.id), ['maker', 'family', 'sub_type', 'individual_aircraft', 'livery', 'alliance', 'cabin_product', 'airport_experience', 'special_route', 'milestone']);
  for (const item of low.dimensions) {
    assert.ok(item.sample.source && item.sample.source.length > 0, `${item.id} has no sample source`);
    assert.equal(item.rarity.state, 'not_assessed', `${item.id} should not be assessed at 19 legs`);
    assert.deepEqual(item.rarity.items, []);
    assert.doesNotMatch(JSON.stringify(item), /"rare"|globally rare|"share"/i);
  }
  const twenty = Array.from({ length: 20 }, (_, i) => row(day(2024, i), 'PVG', 'SFO', 'A359', 'MU'));
  const full = await dimensions(twenty);
  const byId = Object.fromEntries(full.dimensions.map(item => [item.id, item]));
  for (const id of ['maker', 'family', 'sub_type']) {
    assert.equal(byId[id].rarity.state, 'assessed', id);
    assert.equal(byId[id].sample.denominator, 20);
    assert.equal(byId[id].rarity.items[0].count, 20);
    assert.equal(byId[id].rarity.items[0].share, 100);
  }
  assert.equal(byId.maker.rarity.items[0].key, 'Airbus');
  assert.equal(byId.family.rarity.items[0].key, 'A350');
  assert.equal(byId.sub_type.rarity.items[0].key, 'A359');
  assert.equal(byId.individual_aircraft.rarity.state, 'not_assessed');
  assert.equal(byId.individual_aircraft.sample.denominator, 0);
  for (const id of ['livery', 'alliance', 'cabin_product', 'airport_experience', 'special_route', 'milestone']) {
    assert.equal(byId[id].rarity.state, 'not_assessed', `${id} needs dated facts`);
    assert.equal(byId[id].sample.denominator, 0);
  }
});

test('fact-backed dimensions resolve on the leg date and keep the sample source', async () => {
  const facts = [
    { id: 'al-old', kind: 'airline', entity: 'MU', field: 'alliance', value: 'SkyTeam', validFrom: '2010-01-01', validTo: '2019-12-31', source: { kind: 'evidence', ref: 'https://example.test/al-old' } },
    { id: 'al-new', kind: 'airline', entity: 'MU', field: 'alliance', value: 'Oneworld', validFrom: '2020-01-01', source: { kind: 'evidence', ref: 'https://example.test/al-new' } },
    { id: 'lv-old', kind: 'aircraft', entity: 'A359', field: 'livery', value: 'Old livery', validFrom: '2010-01-01', validTo: '2019-12-31', source: { kind: 'evidence', ref: 'https://example.test/lv-old' } },
    { id: 'cp-old', kind: 'airline', entity: 'MU', field: 'cabinProduct', value: 'Business 2015', validFrom: '2010-01-01', validTo: '2019-12-31', source: { kind: 'evidence', ref: 'https://example.test/cp-old' } },
    { id: 'ap-old', kind: 'airport', entity: 'PVG', field: 'experience', value: 'Old terminal', validFrom: '2010-01-01', validTo: '2019-12-31', source: { kind: 'evidence', ref: 'https://example.test/ap-old' } },
    { id: 'ap-old-sfo', kind: 'airport', entity: 'SFO', field: 'experience', value: 'Old terminal', validFrom: '2010-01-01', validTo: '2019-12-31', source: { kind: 'evidence', ref: 'https://example.test/ap-old-sfo' } },
    { id: 'sr-old', kind: 'route', entity: 'PVG-SFO', field: 'specialRoute', value: 'Transpacific', validFrom: '2010-01-01', validTo: '2019-12-31', source: { kind: 'evidence', ref: 'https://example.test/sr-old' } },
    { id: 'ms-old', kind: 'milestone', entity: 'A359', field: 'milestone', value: 'A350 milestone', validFrom: '2010-01-01', validTo: '2019-12-31', source: { kind: 'evidence', ref: 'https://example.test/ms-old' } },
  ];
  const oldLegs = Array.from({ length: 20 }, (_, i) => row(`2015-01-${String(i + 1).padStart(2, '0')}`, 'PVG', 'SFO', 'A359', 'MU'));
  const oldView = await dimensions(oldLegs, { facts });
  const oldIds = Object.fromEntries(oldView.dimensions.map(item => [item.id, item]));
  for (const [id, value] of [
    ['livery', 'Old livery'],
    ['alliance', 'SkyTeam'],
    ['cabin_product', 'Business 2015'],
    ['airport_experience', 'Old terminal'],
    ['special_route', 'Transpacific'],
    ['milestone', 'A350 milestone'],
  ]) {
    assert.equal(oldIds[id].rarity.state, 'assessed', `${id} should be assessed with dated facts`);
    assert.equal(oldIds[id].rarity.items[0].key, value, id);
    assert.equal(oldIds[id].sample.denominator, id === 'airport_experience' ? 40 : 20, id);
    assert.match(oldIds[id].sample.source, /time-versioned entity facts/);
    assert.ok(oldIds[id].sample.evidence.length > 0, id + ' records its evidence');
  }
  assert.equal(oldIds.alliance.rarity.items.some(item => item.key === 'Oneworld'), false);
  const newLegs = Array.from({ length: 20 }, (_, i) => row(`2024-01-${String(i + 1).padStart(2, '0')}`, 'PVG', 'SFO', 'A359', 'MU'));
  const newView = await dimensions(newLegs, { facts });
  const newAlliance = newView.dimensions.find(item => item.id === 'alliance');
  assert.equal(newAlliance.rarity.items[0].key, 'Oneworld');
  // Newer facts must not be used to assess an old leg.
  const emptyOld = await dimensions(oldLegs, { facts: facts.filter(fact => fact.validFrom >= '2020-01-01') });
  assert.equal(emptyOld.dimensions.find(item => item.id === 'alliance').rarity.state, 'not_assessed');
  // Pending/scheduled legs never count toward a dimension sample.
  const pending = Array.from({ length: 20 }, (_, i) => flight({ date: `2015-02-${String(i + 1).padStart(2, '0')}`, from: 'PVG', to: 'SFO', aircraftActual: 'A359', marketingCarrier: 'MU', status: 'scheduled' }, airports));
  const none = await dimensions(pending, { facts });
  assert.equal(none.confirmedLegs, 0);
  assert.ok(none.dimensions.every(item => item.rarity.state === 'not_assessed'));
});
