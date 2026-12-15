import test from 'node:test';
import assert from 'node:assert/strict';
import {
  EXPERIENCE_LABELS,
  WALL_ORDER,
  experienceFor,
  experienceIndex,
  isLit,
  isLitRow,
  selectWall,
  shownState,
} from '../src/domain/experience.mjs';

// Plain ledger rows: the index reads only the fields a leg carries, so a test
// never has to build a whole flight to say what it means.
const leg = (over = {}) => ({
  status: 'flown',
  date: '2025-01-01',
  from: 'PVG',
  to: 'HND',
  aircraftActual: 'A359',
  marketingCarrier: 'MU',
  ...over,
});

const REGISTRY = [
  { code: 'A359', state: 'flown' },
  { code: 'A320', state: 'missing' },
  { code: 'B741', state: 'excluded', reason: '已退出主流民用客运服务' },
];

test('only a confirmed leg lights an entity', () => {
  assert.equal(isLit('flown'), true);
  for (const state of ['pending', 'missing', 'excluded', 'unknown', '', undefined]) assert.equal(isLit(state), false, String(state));
  assert.equal(Object.keys(EXPERIENCE_LABELS).join(','), 'flown,pending,missing,excluded,unknown');
  assert.equal(WALL_ORDER.flown < WALL_ORDER.pending && WALL_ORDER.pending < WALL_ORDER.missing, true);
});

test('a confirmed leg lights an entity the registry does not count', () => {
  assert.equal(shownState({ state: 'excluded', legs: 1 }), 'flown');
  assert.equal(shownState({ state: 'excluded', legs: 0, pendingLegs: 2 }), 'excluded');
  assert.equal(shownState({ state: 'pending', legs: 0, pendingLegs: 1 }), 'pending');
  assert.equal(shownState({ state: 'missing', legs: 0 }), 'missing');
  assert.equal(shownState({ state: 'unknown', legs: 3 }), 'unknown');
  assert.equal(shownState(undefined), 'unknown');
  assert.equal(isLitRow({ state: 'excluded', legs: 2 }), true);
  assert.equal(isLitRow({ state: 'excluded', legs: 0 }), false);
});

test('the index counts one leg once per entity and keeps the three kinds apart', () => {
  const index = experienceIndex([
    leg({ marketingCarrier: 'MU', operatingCarrier: 'NH' }),
    leg({ date: '2025-02-01', aircraftActual: 'A359' }),
    leg({ date: '2025-03-01', status: 'scheduled', aircraftActual: 'B738' }),
    leg({ date: '2025-04-01', aircraftActual: '', marketingCarrier: 'MU', operatingCarrier: 'MU' }),
  ]);
  assert.deepEqual(index.aircraft.get('A359'), { experienced: 2, booked: 0, pending: 0 });
  assert.deepEqual(index.aircraft.get('B738'), { experienced: 0, booked: 0, pending: 1 });
  // The operating carrier is the one experienced; the marketing brand is only booked.
  assert.deepEqual(index.airline.get('NH'), { experienced: 1, booked: 0, pending: 0 });
  // MU: booked on the codeshare, the operator on two legs, pending on the scheduled one.
  assert.deepEqual(index.airline.get('MU'), { experienced: 2, booked: 1, pending: 1 });
  assert.deepEqual(index.airport.get('PVG'), { experienced: 3, booked: 0, pending: 1 });
  assert.deepEqual(index.airport.get('HND'), { experienced: 3, booked: 0, pending: 1 });
  assert.equal(index.aircraft.has(''), false, 'a leg without a type touches no aircraft');
});

test('an entity the registry does not count is flown, lit and uncounted', () => {
  const index = experienceIndex([leg({ aircraftActual: 'B741' })]);
  const flown = experienceFor(index, 'aircraft', 'B741', REGISTRY);
  assert.equal(flown.badge, 'flown');
  assert.equal(flown.counted, false);
  assert.equal(flown.reason, '已退出主流民用客运服务');
  assert.match(flown.text, /1 次飞行经历/);
  assert.match(flown.text, /不计入完成度：已退出主流民用客运服务/);

  const untouched = experienceFor(experienceIndex([]), 'aircraft', 'B741', REGISTRY);
  assert.equal(untouched.badge, 'excluded');
  assert.equal(untouched.counted, false);
  assert.match(untouched.text, /不计入完成度/);

  const counted = experienceFor(index, 'aircraft', 'A359', REGISTRY);
  assert.deepEqual([counted.badge, counted.counted, counted.reason], ['flown', true, '']);

  const missing = experienceFor(index, 'aircraft', 'A320', REGISTRY);
  assert.deepEqual([missing.badge, missing.counted, missing.text], ['missing', true, '尚未体验']);
});

test('a library entry with no registry row is flown by its own experience', () => {
  const index = experienceIndex([leg({ marketingCarrier: 'XX' })]);
  const flown = experienceFor(index, 'airline', 'XX', null);
  assert.deepEqual([flown.badge, flown.counted, flown.reason], ['flown', false, '']);
  assert.match(flown.text, /不在当前机库范围内/);
  const untouched = experienceFor(index, 'airline', 'YY', null);
  assert.deepEqual([untouched.badge, untouched.counted, untouched.text], ['missing', false, '尚未体验']);
});

test('a pending leg never lights and a marketing-only brand is never experienced', () => {
  const pending = experienceFor(experienceIndex([leg({ status: 'scheduled' })]), 'aircraft', 'A359', REGISTRY);
  assert.equal(pending.badge, 'pending');
  assert.equal(isLit(pending.badge), false);
  assert.match(pending.text, /1 段待确认/);

  const booked = experienceFor(experienceIndex([leg({ marketingCarrier: 'MU', operatingCarrier: 'NH' })]), 'airline', 'MU', [
    { code: 'MU', state: 'missing' },
  ]);
  assert.equal(booked.badge, 'missing');
  assert.match(booked.text, /1 段仅作为营销方/);
});

test('the wall tallies before it filters and keeps the ranking it was given', () => {
  const index = experienceIndex([leg({ marketingCarrier: 'MU' }), leg({ date: '2025-02-01', status: 'scheduled', marketingCarrier: 'CA' })]);
  const states = [
    { code: 'MU', state: 'flown' },
    { code: 'CA', state: 'pending' },
    { code: 'AA', state: 'missing' },
  ];
  // The catalogue ranked the rows; `rank` must not reorder them.
  const rows = [{ code: 'AA', name: 'American' }, { code: 'MU', name: 'China Eastern' }, { code: 'CA', name: 'Air China' }, { code: 'ZZ', name: 'Library only' }];
  const ranked = selectWall(rows, index, states, { sort: 'rank' });
  assert.deepEqual(ranked.tiles.map(tile => tile.row.code), ['AA', 'MU', 'CA', 'ZZ']);
  assert.deepEqual(ranked.tally, { all: 4, flown: 1, pending: 1, missing: 2 });

  const flownOnly = selectWall(rows, index, states, { state: 'flown', sort: 'rank' });
  assert.deepEqual(flownOnly.tiles.map(tile => tile.row.code), ['MU']);
  // The tally is taken before the filter, so a chip still says what it would give.
  assert.deepEqual(flownOnly.tally, ranked.tally);

  assert.deepEqual(selectWall(rows, index, states, { sort: 'code' }).tiles.map(tile => tile.row.code), ['AA', 'CA', 'MU', 'ZZ']);
  assert.deepEqual(selectWall(rows, index, states, { sort: 'name' }).tiles.map(tile => tile.row.code), ['CA', 'AA', 'MU', 'ZZ']);
  assert.deepEqual(selectWall(rows, index, states, { sort: 'lit' }).tiles.map(tile => tile.row.code), ['MU', 'CA', 'AA', 'ZZ']);
  // A row the registry does not know is never dropped and never counted.
  assert.equal(ranked.tiles[3].experience.counted, false);
});
