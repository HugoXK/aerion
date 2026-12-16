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
  assert.deepEqual(index.airline.get('NH'), { experienced: 1, booked: 0, pending: 0, first: '2025-01-01' });
  // MU: booked on the codeshare, the operator on two legs, pending on the scheduled one.
  assert.deepEqual(index.airline.get('MU'), { experienced: 2, booked: 1, pending: 1, first: '2025-02-01', firstBooked: '2025-01-01' });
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
  assert.deepEqual([untouched.badge, untouched.counted, untouched.text], ['missing', false, '尚未乘坐']);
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
  // The catalogue ranked the rows; `rank` must not reorder them.
  const rows = [{ code: 'AA', name: 'American' }, { code: 'MU', name: 'China Eastern' }, { code: 'CA', name: 'Air China' }, { code: 'ZZ', name: 'Library only' }];
  const ranked = selectWall(rows, index, [], { sort: 'rank' });
  assert.deepEqual(ranked.tiles.map(tile => tile.row.code), ['AA', 'MU', 'CA', 'ZZ']);
  assert.deepEqual(ranked.tally, { all: 4, flown: 1, pending: 1, missing: 2, excluded: 0 });

  const flownOnly = selectWall(rows, index, [], { state: 'flown', sort: 'rank' });
  assert.deepEqual(flownOnly.tiles.map(tile => tile.row.code), ['MU']);
  // The tally is taken before the filter, so a chip still says what it would give.
  assert.deepEqual(flownOnly.tally, ranked.tally);

  assert.deepEqual(selectWall(rows, index, [], { sort: 'code' }).tiles.map(tile => tile.row.code), ['AA', 'CA', 'MU', 'ZZ']);
  assert.deepEqual(selectWall(rows, index, [], { sort: 'name' }).tiles.map(tile => tile.row.code), ['CA', 'AA', 'MU', 'ZZ']);
  assert.deepEqual(selectWall(rows, index, [], { sort: 'lit' }).tiles.map(tile => tile.row.code), ['MU', 'CA', 'AA', 'ZZ']);
  // Every catalogue entry has a flight status, regardless of registry membership.
  assert.equal(ranked.tiles[3].experience.badge, 'missing');
});

test('the wall keeps the registry verdict: counted, reason, and booked-only brands', () => {
  const index = experienceIndex([
    leg({ marketingCarrier: 'MU' }),
    leg({ date: '2025-03-01', marketingCarrier: 'NH', operatingCarrier: 'MU' }),
    leg({ date: '2025-04-01', marketingCarrier: '5Y', operatingCarrier: '5Y' }),
  ]);
  const states = [
    { code: 'MU', name: 'China Eastern', state: 'flown' },
    { code: 'CA', name: 'Air China', state: 'missing' },
    { code: '5Y', name: 'Atlas Air', state: 'excluded', reason: 'reported as all-cargo service' },
  ];
  const rows = [{ code: 'MU', name: 'China Eastern' }, { code: 'CA', name: 'Air China' }, { code: 'NH', name: 'ANA' }, { code: '5Y', name: 'Atlas Air' }, { code: 'ZZ', name: 'Library only' }];
  const wall = selectWall(rows, index, states, { sort: 'rank' });
  const by = code => wall.tiles.find(tile => tile.row.code === code).experience;

  // In the registry and flown: counted, lit, and the first confirmed leg is dated.
  assert.deepEqual([by('MU').badge, by('MU').counted, by('MU').first], ['flown', true, '2025-01-01']);
  // In the registry and not flown: counted, with the registry's own state.
  assert.deepEqual([by('CA').badge, by('CA').counted, by('CA').text], ['missing', true, '尚未乘坐']);
  // A confirmed leg that only carries the brand: booked, never lit.
  assert.deepEqual([by('NH').badge, by('NH').counted, isLit(by('NH').badge)], ['missing', false, false]);
  assert.match(by('NH').text, /1 段仅作为营销方/);
  // Flown but outside the figure: lit, with the registry's reason kept as the
  // dataset wrote it.
  assert.deepEqual([by('5Y').badge, by('5Y').counted, isLit(by('5Y').badge)], ['flown', false, true]);
  assert.match(by('5Y').text, /不计入完成度：reported as all-cargo service/);
  // A library entry the registry does not know is neither counted nor hidden.
  assert.deepEqual([by('ZZ').badge, by('ZZ').counted], ['missing', false]);

  assert.deepEqual(wall.tally, { all: 5, flown: 2, pending: 0, missing: 3, excluded: 0 });
  const excludedOnly = selectWall(rows, index, [{ code: 'CA', name: 'Air China', state: 'excluded', reason: 'reported as all-cargo service' }], { state: 'excluded', sort: 'rank' });
  assert.deepEqual(excludedOnly.tiles.map(tile => tile.row.code), ['CA']);
  assert.deepEqual(excludedOnly.tally, { all: 5, flown: 2, pending: 0, missing: 2, excluded: 1 });

  // The marketing-brand dimension: the same codeshare lights the brand, and the
  // text still says how many of those legs were only the brand on the ticket.
  const byBrand = selectWall(rows, index, states, { sort: 'rank', brand: true });
  const branded = code => byBrand.tiles.find(tile => tile.row.code === code).experience;
  assert.deepEqual([branded('NH').badge, branded('NH').first, branded('NH').experienced], ['flown', '2025-03-01', 1]);
  assert.match(branded('NH').text, /其中 1 段仅作为营销方/);
  assert.deepEqual([branded('MU').badge, branded('MU').experienced, branded('MU').first], ['flown', 2, '2025-01-01']);
  assert.deepEqual(byBrand.tally, { all: 5, flown: 3, pending: 0, missing: 2, excluded: 0 });
});
