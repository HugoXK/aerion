import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { applyUserEdit, blank, flight, mergeFlights, parseCSV, restore, stats, toCSV } from '../src/core.mjs';
import { buildSnapshot } from '../src/profile.mjs';
import { auditEntry, flightKey, normalizeArchive } from '../src/schema.mjs';
import { gaps, passport } from '../src/discovery.mjs';

const airports = new Map(JSON.parse(readFileSync('data/airports.json')).map(row => [row[0], row]));
const base = { date: '2025-01-01', from: 'PVG', to: 'SFO', airline: 'MU', aircraft: 'B789', number: 'MU1', status: 'flown' };
const source = ref => ({ source: { kind: 'import', ref } });
const importRows = (rows, ref = 'batch-1') => mergeFlights([], rows, airports, source(ref));

test('reconciliation keeps one leg when the aircraft is corrected', () => {
  const first = importRows([base]);
  assert.equal(first.added, 1);
  const second = mergeFlights(first.flights, [{ ...base, aircraft: 'A359' }], airports, source('batch-2'));
  assert.equal(second.added, 0);
  assert.equal(second.updated, 1);
  assert.equal(second.duplicates, 0);
  assert.equal(second.flights.length, 1);
  assert.equal(second.flights[0].aircraftActual, 'A359');
  assert.equal(second.flights[0].aircraftPlanned, undefined);
  assert.equal(second.flights[0].revision, 2);
  assert.equal(second.flights[0].mergeLog.length, 1);
  assert.equal(second.flights[0].mergeLog[0].kind, 'import');
  assert.deepEqual(second.flights[0].mergeLog[0].changed, ['aircraftActual']);
});

test('identical re-import is a duplicate, not a revision', () => {
  const first = importRows([base]);
  const second = mergeFlights(first.flights, [base], airports, source('batch-2'));
  assert.equal(second.updated, 0);
  assert.equal(second.duplicates, 1);
  assert.equal(second.flights[0].revision, 1);
  assert.equal(second.flights[0].mergeLog, undefined);
});

test('carrier, flight number and date changes are identity changes', () => {
  const first = importRows([base]);
  for (const change of [{ airline: 'UA' }, { number: 'MU2' }, { date: '2025-01-02' }]) {
    const result = mergeFlights(first.flights, [{ ...base, ...change }], airports, source('batch-2'));
    assert.equal(result.added, 1, JSON.stringify(change));
    assert.equal(result.updated, 0, JSON.stringify(change));
    assert.equal(result.flights.length, 2, JSON.stringify(change));
  }
});

test('flight-number-less rows reconcile on date and airports only', () => {
  const bare = { ...base, number: undefined };
  const first = importRows([bare]);
  const second = mergeFlights(first.flights, [{ ...bare, aircraft: 'A359' }], airports, source('batch-2'));
  assert.equal(second.flights.length, 1);
  assert.equal(second.updated, 1);
  assert.equal(second.flights[0].aircraftActual, 'A359');
  assert.equal(flightKey({ ...first.flights[0], marketingCarrier: 'CX' }), flightKey(first.flights[0]));
});

test('a row that contradicts a recorded fact is a conflict, never a silent merge', () => {
  const first = importRows([{ ...base, operatingCarrier: 'MU' }]);
  const second = mergeFlights(first.flights, [{ ...base, operatingCarrier: 'FM' }], airports, source('batch-2'));
  assert.equal(second.flights.length, 1);
  assert.equal(second.flights[0].operatingCarrier, 'MU');
  assert.equal(second.flights[0].revision, 1);
  assert.equal(second.added, 0);
  assert.equal(second.updated, 0);
  assert.equal(second.duplicates, 0);
  assert.equal(second.conflicts.length, 1);
  assert.equal(second.conflicts[0].code, 'flight_conflict');
  assert.equal(second.conflicts[0].column, 'operatingCarrier');
  assert.equal(second.conflicts[0].existingValue, 'MU');
  assert.equal(second.conflicts[0].incomingValue, 'FM');
  assert.equal(second.results[0].outcome, 'conflict');
  assert.equal(second.errors.length, 0);
  // A row that merely omits the operator is poorer, not contradictory: it still enriches.
  const third = mergeFlights(second.flights, [{ ...base, seat: '12A' }], airports, source('batch-3'));
  assert.equal(third.conflicts.length, 0);
  assert.equal(third.updated, 1);
  assert.equal(third.flights[0].operatingCarrier, 'MU');
});

test('a flight-number-less row that names another carrier is a conflict', () => {
  const bare = { ...base, number: undefined };
  const first = importRows([bare]);
  const second = mergeFlights(first.flights, [{ ...bare, airline: 'UA' }], airports, source('batch-2'));
  assert.equal(second.flights.length, 1);
  assert.equal(second.flights[0].marketingCarrier, 'MU');
  assert.equal(second.conflicts.length, 1);
  assert.equal(second.conflicts[0].column, 'marketingCarrier');
});

test('a later user edit outranks a later import', () => {
  const imported = importRows([base]).flights[0];
  const edited = applyUserEdit(imported, { ...imported, aircraftActual: 'A359', cabin: 'J', seat: '12A' }, airports);
  assert.equal(edited.revision, 2);
  assert.equal(edited.source.kind, 'user');
  assert.deepEqual(edited.mergeLog.at(-1).changed.sort(), ['aircraftActual', 'cabin', 'seat']);
  const reimport = mergeFlights([edited], [{ ...base, aircraft: 'B77W' }], airports, source('batch-3'));
  assert.equal(reimport.flights[0].aircraftActual, 'A359');
  assert.equal(reimport.flights[0].cabin, 'J');
  assert.equal(reimport.flights[0].seat, '12A');
  assert.equal(reimport.updated, 0);
});

test('imports never erase a known status with the unknown default', () => {
  const imported = importRows([base]).flights[0];
  const result = mergeFlights([imported], [{ ...base, status: undefined }], airports, source('batch-2'));
  assert.equal(result.flights[0].status, 'flown');
  assert.equal(result.updated, 0);
});

test('v1 archives migrate without loss and source is recorded', () => {
  const archive = {
    version: 1,
    flights: [{ id: 'old', date: '2020-01-01', from: 'PVG', to: 'SFO', airline: 'MU', aircraft: 'B789', number: 'MU1' }],
    missions: [],
  };
  const migrated = normalizeArchive(archive, airports);
  const row = migrated.flights[0];
  assert.equal(row.marketingCarrier, 'MU');
  assert.equal(row.operatingCarrier, 'MU');
  assert.equal(row.aircraftActual, 'B789');
  assert.equal(row.flightNumber, 'MU1');
  assert.equal(row.status, 'flown');
  assert.equal(row.revision, 1);
  assert.deepEqual(row.source, { kind: 'import', ref: 'migration:v1->v2' });
  assert.equal(row.aircraft, undefined);
});

test('v1 to v2 archive round-trip is byte-stable at the normalised layer', () => {
  const archive = {
    version: 1,
    flights: [
      { id: 'a', date: '2020-01-01', from: 'PVG', to: 'SFO', airline: 'MU', aircraft: 'B789', number: 'MU1', note: 'window seat' },
      { id: 'b', date: '2030-01-01', from: 'HKG', to: 'SIN', airline: 'CX', aircraft: 'A359', number: 'CX1', registration: 'B-LXX' },
    ],
    missions: [{ id: 'm', title: 'Airports', category: 'airports', target: 5 }],
  };
  const once = normalizeArchive(archive, airports);
  const twice = normalizeArchive(JSON.parse(JSON.stringify(once)), airports);
  assert.deepEqual(twice, once);
  assert.equal(once.flights[1].status, 'scheduled');
});

test('CSV export and re-import preserves recorded public and private fields', () => {
  const row = flight({ ...base, cabin: 'J', seat: '12A', registration: 'B-1234', note: 'aisle' }, airports);
  const csv = toCSV([row]);
  assert.match(csv, /"12A"/);
  const imported = mergeFlights([], parseCSV(csv), airports, source('roundtrip'));
  assert.equal(imported.added, 1);
  const restored = imported.flights[0];
  for (const key of ['date', 'from', 'to', 'marketingCarrier', 'flightNumber', 'aircraftActual', 'cabin', 'seat', 'registration', 'note', 'status']) {
    assert.equal(restored[key], row[key], key);
  }
});

test('private fields never reach the public profile', () => {
  const markers = ['PVT-REG', 'PVT-SEAT', 'PVT-NOTE'];
  const row = flight({ ...base, registration: markers[0], seat: markers[1], note: markers[2] }, airports);
  const exported = JSON.stringify(buildSnapshot([row], airports, { now: '2026-01-01T00:00:00.000Z' }));
  for (const marker of markers) assert.ok(!exported.includes(marker), marker);
  for (const marker of ['PVG', 'SFO', 'MU1']) assert.ok(!exported.includes(marker), marker);
});

test('planned and cancelled legs never count as flown', () => {
  const flown = flight(base, airports);
  const planned = flight({ ...base, number: 'MU2', date: '2030-01-01', status: 'scheduled' }, airports);
  const cancelled = flight({ ...base, number: 'MU3', status: 'cancelled' }, airports);
  const s = stats([flown, planned, cancelled], airports);
  assert.equal(s.flights, 1);
  assert.equal(s.airlines, 1);
  assert.equal(buildSnapshot([flown, planned, cancelled], airports, { now: '2026-01-01T00:00:00.000Z' }).aggregates.flights, 1);
  assert.equal(passport([flown, planned, cancelled], airports).length, 1);
  const suggestions = gaps([flown, planned], airports, 'PVG', 20000, 1000);
  assert.ok(suggestions.some(row => row.code === 'HKG'), 'a planned leg must not mark an airport visited');
});

test('audit entries are bounded and malformed history is dropped', () => {
  const entry = auditEntry('ledger.add', 'f-1', '2026-01-01T00:00:00.000Z');
  assert.deepEqual(entry, { at: '2026-01-01T00:00:00.000Z', kind: 'ledger.add', ref: 'f-1' });
  const archive = { ...blank(), audit: [entry, { kind: 'not-a-kind', at: entry.at }, { kind: 'ledger.delete', at: 'bad' }] };
  const restored = restore(archive, airports);
  assert.deepEqual(restored.audit, [entry]);
});
