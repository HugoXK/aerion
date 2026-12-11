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
} from '../src/discovery.mjs';
import data from '../src/taxonomy-data.mjs';

const airports = new Map(JSON.parse(readFileSync('data/airports.json')).map(row => [row[0], row]));
const row = (date, from, to, aircraftActual, marketingCarrier = 'MU') => flight({ date, from, to, aircraftActual, marketingCarrier }, airports);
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
  assert.equal(concorde, undefined);
  assert.ok(view.excluded.some(item => item.code === 'CONC' && /退出/.test(item.reason)));
  assert.equal(view.missing.some(item => item.code === 'CONC'), false);
  assert.ok(view.exclusions.length > 0);
});

test('unknown flown codes are listed and never dropped', () => {
  const ledger = rows([['2024-01-01', 'PVG', 'SFO', 'ZZZZ']]);
  const view = collection(ledger);
  assert.deepEqual(view.unknown, ['ZZZZ']);
  assert.equal(view.flown, 0);
  assert.equal(view.missing.some(item => item.code === 'ZZZZ'), false);
});

test('airline completion uses the same four states and denominator', () => {
  const view = airlineCollection(rows([['2024-01-01', 'PVG', 'SFO', 'A359', 'MU']]));
  const included = data.airlines.filter(airline => airline.included !== false);
  assert.equal(view.denominator, included.length);
  assert.equal(view.flown, 1);
  assert.deepEqual(view.unknown, []);
  assert.equal(view.missing.includes('MU'), false);
  assert.ok(view.excluded.every(item => item.reason));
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

test('scheduled and cancelled legs never count as collection experience', () => {
  const ledger = [
    flight({ date: '2024-01-01', from: 'PVG', to: 'SFO', aircraftActual: 'A359', status: 'scheduled' }, airports),
    flight({ date: '2024-02-01', from: 'PVG', to: 'SFO', aircraftActual: 'B789', status: 'cancelled' }, airports),
  ];
  const view = collection(ledger);
  assert.equal(view.flown, 0);
  assert.deepEqual(view.unknown, []);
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
