// Deterministic unit tests for #192's pure next-flight selector.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  collectionPreview,
  selectNextFlight,
  upcomingDepartures,
  scheduleMinutes,
  resolveDeparture,
  localDayOf,
  nextFlightFacts,
  nextFlightCard,
  timerDelayFor,
  MAX_TIMER_DELAY,
} from '../src/next/next-flight.mjs';
import { focusForSelection, journeyCamera } from '../src/next/earth.mjs';

const leg = (over = {}) => ({
  id: 'f1',
  date: '2025-03-01',
  from: 'PVG',
  to: 'HKG',
  status: 'scheduled',
  experience: 'unconfirmed',
  ...over,
});

const booking = leg({ marketingCarrier: 'MU', operatingCarrier: 'CX', aircraftPlanned: 'B789', cabin: 'Y' });
const history = (id, fields = {}) => Object.freeze(leg({ id, status: 'flown',
  experience: 'confirmed_by_traveller', date: '2024-03-01', ...fields }));

test('a new pairing is distinct from two familiar items and wish matching is private', () => {
  const flights = Object.freeze([booking,
    history('a', { operatingCarrier: 'CX', aircraftActual: 'A359', aircraftPlanned: 'B789' }),
    history('b', { operatingCarrier: 'MU', aircraftActual: 'B789', from: 'HKG', to: 'PVG' })]);
  const wishes = [{ kind: 'airline', code: 'MU' }, { kind: 'airline', code: 'CX', note: 'private' },
    { kind: 'aircraft', code: 'B789' }, { kind: 'airport', code: 'HKG' }, { kind: 'cabin', code: 'Y' }];
  const result = collectionPreview(booking, { flights, wishes });
  assert.deepEqual(result.facts.map(f => f.state), ['repeat', 'repeat', 'possible']);
  assert.deepEqual(result.wishes.map(w => w.code), ['CX', 'B789', 'HKG', 'Y']);
  assert.ok(!JSON.stringify(result).includes('private'));
  assert.equal(result.routeCount, 1);
  assert.equal(result.latest.aircraft, 'A359');
  assert.equal(result.confirmed, 2);
});

test('unknown facts only block firsts that they could change', () => {
  const past = history('a', { marketingCarrier: 'CX', aircraftActual: 'A359' });
  const result = collectionPreview(booking, { flights: [past] });
  assert.deepEqual(result.facts.map(f => f.state), ['incomplete', 'possible', 'possible']);
  const incomplete = history('b', { operatingCarrier: 'CX', aircraftPlanned: 'B789' });
  const next = collectionPreview(booking, { flights: [past, incomplete] });
  assert.deepEqual(next.facts.map(f => f.state), ['repeat', 'incomplete', 'incomplete']);
  assert.equal(next.facts[2].gaps, 1);
  const missing = collectionPreview(leg({ marketingCarrier: 'MU', aircraftActual: 'B789' }), { flights: [past] });
  assert.ok(missing.facts.every(f => f.state === 'missing'));
});

test('only passenger evidence counts, and a plan never unlocks anything', () => {
  const ignored = [booking, history('a', { experience: 'disputed' }),
    history('b', { status: 'cancelled', experience: 'unconfirmed' })];
  assert.ok(collectionPreview(booking, { flights: ignored }).facts.every(f => f.state === 'empty'));
  const confirmed = history('c', { operatingCarrier: 'CX', aircraftActual: 'B789', experience: 'evidenced' });
  assert.ok(collectionPreview(booking, { flights: [...ignored, confirmed] }).facts.every(f => f.count === 1));
  assert.equal(collectionPreview(confirmed), null);
  assert.equal(collectionPreview({ ...booking, experience: 'disputed' }), null);
});

test('two same-day timed legs in known zones advance after the earlier scheduled instant', () => {
  const a = leg({ id: 'a', departureTime: '08:00', departureZone: 'Asia/Shanghai' });
  const b = leg({ id: 'b', departureTime: '10:00', departureZone: 'Asia/Shanghai' });
  const before = selectNextFlight([b, a], { now: '2025-02-28T23:59:00Z', localDay: '2025-02-28' });
  assert.equal(before.id, 'a');
  assert.equal(before.precision, 'minute');
  assert.equal(before.reason, 'instant');
  assert.equal(before.nextReevaluation, Date.parse('2025-03-01T00:00:00Z'));
  const after = selectNextFlight([b, a], { now: '2025-03-01T00:00:00Z', localDay: '2025-03-01' });
  assert.equal(after.id, 'b', 'the earlier leg is no longer upcoming at its stated instant');
  assert.equal(after.nextReevaluation, Date.parse('2025-03-01T02:00:00Z'));
});

test('resolved instants compare across zones, not by floating local time strings', () => {
  const tokyo = leg({ id: 'tokyo', date: '2025-03-01', departureTime: '08:00', departureZone: 'Asia/Tokyo' });
  const la = leg({ id: 'la', date: '2025-03-01', departureTime: '00:30', departureZone: 'America/Los_Angeles' });
  // 08:00 in Tokyo is 2025-02-28T23:00Z; 00:30 in Los Angeles is 2025-03-01T08:30Z.
  const selection = selectNextFlight([la, tokyo], { now: '2025-02-28T22:00:00Z', localDay: '2025-02-28' });
  assert.equal(selection.id, 'tokyo');
  assert.equal(selection.nextReevaluation, Date.parse('2025-02-28T23:00:00Z'));
});

test('a date-only leg keeps day eligibility and rolls over at local midnight', () => {
  const only = leg({ id: 'date-only' });
  const before = new Date(2025, 2, 1, 23, 59, 0, 0);
  const selection = selectNextFlight([only], { now: before });
  assert.equal(selection.id, 'date-only');
  assert.equal(selection.precision, 'day');
  assert.equal(selection.reason, 'date-only');
  assert.equal(selection.nextReevaluation, new Date(2025, 2, 2, 0, 0, 0, 0).getTime());
  const after = new Date(2025, 2, 2, 0, 0, 0, 0);
  const next = selectNextFlight([only], { now: after });
  assert.equal(next.leg, null);
  assert.equal(next.precision, null);
  assert.equal(next.reason, 'no-scheduled-flight');
  assert.equal(next.nextReevaluation, null);
  assert.equal(localDayOf(before), '2025-03-01');
  assert.equal(localDayOf(after), '2025-03-02');
});

test('missing time or zone remains unknown and day-only', () => {
  const noTime = leg({ id: 'no-time' });
  const noZone = leg({ id: 'no-zone', departureTime: '08:00' });
  const early = new Date(2025, 2, 1, 0, 30, 0, 0);
  const late = new Date(2025, 2, 1, 23, 30, 0, 0);
  assert.equal(selectNextFlight([noTime], { now: late }).reason, 'date-only');
  const zoned = selectNextFlight([noZone], { now: late });
  assert.equal(zoned.id, 'no-zone');
  assert.equal(zoned.precision, 'day');
  assert.equal(zoned.reason, 'missing-zone');
  assert.equal(zoned.nextReevaluation, new Date(2025, 2, 2, 0, 0, 0, 0).getTime());
  assert.equal(selectNextFlight([noZone], { now: early }).id, 'no-zone');
  const offset = leg({ id: 'offset-zone', departureTime: '08:00', departureZone: '+08:00' });
  const invalid = selectNextFlight([offset], { now: late });
  assert.equal(invalid.precision, 'day');
  assert.equal(invalid.reason, 'invalid-zone');
});

test('DST fall-back is ambiguous and resolves deterministically to the earlier instant', () => {
  const ny = leg({
    id: 'ny',
    date: '2025-11-02',
    departureTime: '01:30',
    departureZone: 'America/New_York',
  });
  const resolved = resolveDeparture(ny);
  assert.equal(resolved.precision, 'minute');
  assert.equal(resolved.ambiguous, true);
  assert.deepEqual(resolved.instants, [
    Date.parse('2025-11-02T05:30:00Z'),
    Date.parse('2025-11-02T06:30:00Z'),
  ]);
  assert.equal(resolved.instant, Date.parse('2025-11-02T05:30:00Z'));
  // The earlier occurrence is the boundary: after the first 01:30 the leg is
  // no longer upcoming, so it is not selected a second time.
  assert.equal(selectNextFlight([ny], { now: '2025-11-02T05:29:00Z', localDay: '2025-11-02' }).id, 'ny');
  assert.equal(selectNextFlight([ny], { now: '2025-11-02T05:30:00Z', localDay: '2025-11-02' }).leg, null);
  assert.equal(selectNextFlight([ny], { now: '2025-11-02T06:00:00Z', localDay: '2025-11-02' }).leg, null);
  // The schema stores HH:MM; a single-digit hour is still read as its contract.
  assert.equal(resolveDeparture({ ...ny, departureTime: '1:30' }).instant, resolved.instant);
});

test('DST spring-forward gap has no instant and falls back to day precision', () => {
  const gap = leg({
    id: 'gap',
    date: '2025-03-09',
    departureTime: '02:30',
    departureZone: 'America/New_York',
  });
  const resolved = resolveDeparture(gap);
  assert.equal(resolved.instants.length, 0);
  assert.equal(resolved.precision, 'day');
  const selection = selectNextFlight([gap], { now: '2025-03-09T12:00:00Z', localDay: '2025-03-09' });
  assert.equal(selection.id, 'gap');
  assert.equal(selection.precision, 'day');
  assert.equal(selection.reason, 'unresolved-local-time');
});

test('cancelled, confirmed and malformed legs are excluded; empty has no plane', () => {
  const confirmed = leg({ id: 'confirmed', experience: 'confirmed_by_traveller' });
  const flown = leg({ id: 'flown', status: 'flown', experience: 'evidenced' });
  const cancelled = leg({ id: 'cancelled', status: 'cancelled' });
  const unknown = leg({ id: 'unknown', status: 'unknown' });
  const badDate = leg({ id: 'bad-date', date: '2025-02-30' });
  const selection = selectNextFlight([confirmed, flown, cancelled, unknown, badDate], {
    now: new Date(2025, 2, 1, 12, 0, 0, 0),
  });
  assert.equal(selection.leg, null);
  assert.equal(selection.id, null);
  assert.equal(selection.reason, 'no-scheduled-flight');
  assert.deepEqual(selectNextFlight([], { now: new Date() }), {
    leg: null,
    id: null,
    precision: null,
    reason: 'no-scheduled-flight',
    nextReevaluation: null,
    ambiguous: false,
  });
});

test('incomparable candidates have a deterministic order and ties keep input order', () => {
  const timed = leg({ id: 'timed', departureTime: '08:00', departureZone: 'Asia/Shanghai' });
  const untimed = leg({ id: 'untimed', departureTime: '08:00' });
  const dayOnly = leg({ id: 'day-only' });
  const now = '2025-02-28T20:00:00Z';
  // Same stated date and clock: the incomparable pair keeps archive order.
  assert.equal(selectNextFlight([timed, untimed], { now, localDay: '2025-02-28' }).id, 'timed');
  assert.equal(selectNextFlight([untimed, timed], { now, localDay: '2025-02-28' }).id, 'untimed');
  // Earlier stated date wins between incomparable candidates.
  const tomorrow = leg({ id: 'tomorrow', date: '2025-03-02' });
  assert.equal(
    selectNextFlight([untimed, tomorrow], { now, localDay: '2025-02-28' }).id,
    'untimed',
  );
  // Earlier stated clock wins on the same day when neither resolves an instant.
  const later = leg({ id: 'later', date: '2025-03-01' });
  assert.equal(
    selectNextFlight([dayOnly, later], { now, localDay: '2025-02-28' }).id,
    'day-only',
  );
});

test('rendered facts carry only the selected leg fields', () => {
  const selection = selectNextFlight(
    [leg({ id: 'a', departureTime: '08:00', departureZone: 'Asia/Shanghai' })],
    { now: '2025-02-28T23:00:00Z', localDay: '2025-02-28' },
  );
  assert.deepEqual(nextFlightFacts(selection), {
    id: 'a',
    from: 'PVG',
    to: 'HKG',
    date: '2025-03-01',
    departureTime: '08:00',
    departureZone: 'Asia/Shanghai',
    arrivalTime: '',
    arrivalDate: '',
    arrivalZone: '',
    status: 'scheduled',
    flightNumber: '',
    marketingCarrier: '',
    operatingCarrier: '',
    aircraftPlanned: '',
    aircraftActual: '',
    cabin: '',
    sourceKind: '',
    sourceRef: '',
    precision: 'minute',
    reason: 'instant',
  });
  assert.equal(nextFlightFacts({ leg: null }), null);
});

test('camera feeds from the selected leg and never substitutes another upcoming leg', () => {
  const airports = new Map(
    JSON.parse(readFileSync('data/airports.json', 'utf8')).map((row) => [row[0], row]),
  );
  const now = '2025-02-28T20:00:00Z';
  const missing = leg({ id: 'missing', from: 'ZZZ', to: 'HKG', date: '2025-03-01' });
  const other = leg({ id: 'other', from: 'PVG', to: 'PEK', date: '2025-03-02' });
  const past = {
    id: 'past',
    from: 'PVG',
    to: 'HKG',
    date: '2024-01-01',
    status: 'flown',
    experience: 'evidenced',
  };
  const selection = selectNextFlight([missing, other], { now, localDay: '2025-02-28' });
  assert.equal(selection.id, 'missing');
  assert.equal(focusForSelection(selection, [missing, other], airports, () => false), null);
  const fallback = focusForSelection(selection, [missing, other, past], airports, (row) => row === past);
  assert.equal(fallback.code, 'HKG');
  assert.equal(fallback.source, 'last-confirmed');
  assert.equal(fallback.legId, 'past');
  const located = { ...missing, from: 'PVG' };
  const locatedSelection = selectNextFlight([located], { now, localDay: '2025-02-28' });
  const focus = focusForSelection(locatedSelection, [located, past], airports, (row) => row === past);
  assert.equal(focus.code, 'PVG');
  assert.equal(focus.source, 'next-flight');
  assert.equal(focus.legId, 'missing');
  // The compatibility wrapper accepts the same selection.
  assert.equal(
    journeyCamera([located, past], airports, '2025-02-28', (row) => row === past, locatedSelection).code,
    'PVG',
  );
});

test('long-horizon date-only and timed legs cap timer delays above 2^31-1 ms', () => {
  const now = new Date('2026-12-19T12:00:00Z');
  const dateOnly = leg({ id: 'far-day', date: '2027-01-18' });
  const timed = leg({
    id: 'far-time',
    date: '2027-01-18',
    departureTime: '12:00',
    departureZone: 'Asia/Shanghai',
  });
  const daySelection = selectNextFlight([dateOnly], { now, localDay: '2026-12-19' });
  assert.equal(daySelection.id, 'far-day');
  assert.ok(daySelection.nextReevaluation - now.getTime() > MAX_TIMER_DELAY);
  assert.equal(timerDelayFor(daySelection.nextReevaluation, now.getTime()), MAX_TIMER_DELAY);
  const timedSelection = selectNextFlight([timed], { now, localDay: '2026-12-19' });
  assert.equal(timedSelection.id, 'far-time');
  assert.ok(timedSelection.nextReevaluation - now.getTime() > MAX_TIMER_DELAY);
  assert.equal(timerDelayFor(timedSelection.nextReevaluation, now.getTime()), MAX_TIMER_DELAY);
  assert.equal(timerDelayFor(now.getTime() + 5000, now.getTime()), 5000);
  assert.equal(timerDelayFor(now.getTime() - 1, now.getTime()), 0);
});

test('card formatter reads stated clocks, arrival date rollover and differences without guessing', () => {
  const full = selectNextFlight(
    [
      leg({
        id: 'rollover',
        departureTime: '23:40',
        departureZone: 'Asia/Shanghai',
        arrivalTime: '01:05',
        arrivalDate: '2025-03-02',
        arrivalZone: 'Asia/Hong_Kong',
        marketingCarrier: 'MU',
        operatingCarrier: 'CX',
        flightNumber: '5201',
        aircraftPlanned: 'B789',
        cabin: 'Y',
        source: { kind: 'import', ref: 'https://example.test/trip' },
      }),
    ],
    { now: '2025-03-01T12:00:00Z', localDay: '2025-03-01' },
  );
  assert.deepEqual(nextFlightCard(full), {
    id: 'rollover',
    status: 'scheduled',
    from: 'PVG',
    to: 'HKG',
    flightNumber: '5201',
    marketingCarrier: 'MU',
    operatingCarrier: 'CX',
    aircraftPlanned: 'B789',
    cabin: 'Y',
    departure: { date: '2025-03-01', time: '23:40', zone: 'Asia/Shanghai' },
    arrival: { date: '2025-03-02', time: '01:05', zone: 'Asia/Hong_Kong', rolloverDays: 1 },
    source: { kind: 'import', ref: 'https://example.test/trip' },
  });
  assert.equal(nextFlightCard({ leg: null }), null);
});

test('card formatter keeps missing and invalid fields unknown and never infers arrival', () => {
  const missing = selectNextFlight(
    [leg({ id: 'missing', departureTime: '23:40', departureZone: 'Asia/Shanghai', arrivalTime: '01:05' })],
    { now: '2025-03-01T12:00:00Z', localDay: '2025-03-01' },
  );
  const card = nextFlightCard(missing);
  assert.equal(card.arrival.date, null, 'no arrivalDate is not turned into the departure date');
  assert.equal(card.arrival.rolloverDays, null, 'no rollover is inferred from an earlier arrival clock');
  assert.equal(card.arrival.time, '01:05');
  assert.equal(card.operatingCarrier, null);
  assert.equal(card.cabin, null);
  assert.equal(card.source, null);

  const invalid = selectNextFlight(
    [
      leg({
        id: 'invalid',
        departureTime: '25:00',
        arrivalTime: '09:99',
        arrivalDate: '2025-02-28',
        marketingCarrier: 'MU',
        operatingCarrier: 'MU',
        cabin: 'X',
        aircraftPlanned: '',
        aircraftActual: 'A359',
        source: { kind: '', ref: '' },
      }),
    ],
    { now: '2025-03-01T12:00:00Z', localDay: '2025-03-01' },
  );
  const cleaned = nextFlightCard(invalid);
  assert.equal(cleaned.departure.time, null);
  assert.equal(cleaned.arrival.time, null);
  assert.equal(cleaned.arrival.date, null, 'an arrival date before departure is discarded');
  assert.equal(cleaned.operatingCarrier, null, 'the marketing carrier is not repeated as operator');
  assert.equal(cleaned.cabin, null);
  assert.equal(cleaned.aircraftPlanned, 'A359', 'legacy explicit equipment remains the recorded plan');
  assert.deepEqual(cleaned.source, { kind: null, ref: null });
});

test('board follows Today across departures without altering the archive', () => {
  const first = leg({ departureTime: '08:00', departureZone: 'Asia/Shanghai' });
  const later = leg({ id: 'later', date: '2025-03-02' });
  const rows = Object.freeze([later, leg({ status: 'cancelled' }), first,
    leg({ experience: 'confirmed_by_traveller' }), leg({ status: 'unknown' })]);
  const options = { now: '2025-02-28T23:59:01Z', localDay: '2025-03-01' };
  const board = upcomingDepartures(rows, options);
  assert.deepEqual(board.map(x => x.leg), [first, later]);
  assert.equal(selectNextFlight(rows, options).leg, board[0].leg);
  assert.equal(scheduleMinutes(board[0], Date.parse(options.now)).remaining, 1);
  assert.deepEqual(upcomingDepartures(rows, { ...options, now: '2025-03-01T00:00Z' }).map(x => x.leg), [later]);
});

test('duration uses both local dates and zones and never guesses missing or repeated clocks', () => {
  const now = Date.parse('2025-02-28T00:00:00Z');
  const facts = fields => scheduleMinutes(upcomingDepartures([leg({
    departureZone: 'Asia/Shanghai', departureTime: '23:30',
    arrivalDate: '2025-03-02', arrivalTime: '03:00', arrivalZone: 'Asia/Tokyo', ...fields,
  })], { now })[0], now);
  assert.equal(facts({}).duration, 150);
  assert.equal(facts({ arrivalDate: '' }).duration, null);
  assert.equal(facts({ arrivalZone: '' }).duration, null);
  assert.equal(facts({ arrivalDate: '2025-03-01' }).inconsistent, true);
  assert.equal(facts({ arrivalDate: '2025-11-02', arrivalZone: 'America/New_York', arrivalTime: '01:30' }).duration, null);
  assert.equal(facts({ date: '2025-11-02', departureZone: 'America/New_York', departureTime: '01:30' }).remaining, null);
  assert.equal(facts({ departureZone: '' }).remaining, null);
});

function boardGap(inbound = {}, outbound = {}) {
  const now = Date.parse('2025-02-28T00:00Z');
  const first = Object.freeze(leg({ departureTime: '20:00', departureZone: 'Asia/Shanghai',
    arrivalDate: '2025-03-01', arrivalTime: '23:50', arrivalZone: 'Asia/Hong_Kong', ...inbound }));
  const second = Object.freeze(leg({ id: 'f2', from: 'HKG', to: 'SIN', date: '2025-03-02',
    departureTime: '01:05', departureZone: 'Asia/Hong_Kong', ...outbound }));
  const rows = upcomingDepartures(Object.freeze([second, first]), { now });
  return scheduleMinutes(rows[0], now, rows[1]).gap;
}

test('adjacent same-airport schedules distinguish overnight gaps, zero and overlaps', () => {
  assert.equal(boardGap(), 75);
  assert.equal(boardGap({ arrivalDate: '2025-03-02', arrivalTime: '01:05' }), 0);
  assert.equal(boardGap({ arrivalDate: '2025-03-02', arrivalTime: '01:30' }), -25);
  assert.equal(boardGap({}, { status: 'cancelled' }), null);
  assert.equal(boardGap({}, { from: 'SZX' }), null);
  assert.equal(boardGap({}, { experience: 'disputed' }), null);
  assert.equal(boardGap({ experience: 'disputed' }), null);
});

test('gaps need a consistent inbound and matching explicit airport zones', () => {
  for (const fields of [{ arrivalDate: '' }, { arrivalTime: '' }, { departureZone: '' },
    { arrivalTime: '19:00' }, { arrivalZone: 'Asia/Tokyo' }]) assert.equal(boardGap(fields), null);
  for (const fields of [{ departureZone: '' }, { departureTime: '' },
    { departureZone: 'Asia/Tokyo' }]) assert.equal(boardGap({}, fields), null);
});

test('scheduled gaps count elapsed minutes across DST and reject skipped or repeated clocks', () => {
  const gap = (date, arrivalTime, departureTime) => boardGap({
    date, from: 'BOS', to: 'JFK', departureTime: '00:05', departureZone: 'America/New_York',
    arrivalDate: date, arrivalTime, arrivalZone: 'America/New_York',
  }, { date, from: 'JFK', departureZone: 'America/New_York', departureTime });
  assert.equal(gap('2025-03-09', '01:30', '03:30'), 60);
  assert.equal(gap('2025-03-09', '01:30', '02:30'), null);
  assert.equal(gap('2025-11-02', '00:55', '01:30'), null);
  assert.equal(gap('2025-11-02', '01:30', '02:30'), null);
});
