import test from 'node:test';
import assert from 'node:assert/strict';
import { searchArchive } from '../src/domain/semantics.mjs';

const leg = Object.freeze({ from: 'PVG', to: 'ICN', status: 'flown', date: '2026-09-01',
  flightNumber: 'AB123', marketingCarrier: 'AB', operatingCarrier: 'CD',
  aircraftPlanned: 'A359', aircraftActual: 'B77W' });

test('search is directional, preserves ordinary queries and never mutates the archive', () => {
  const back = { ...leg, from: 'ICN', to: 'PVG', date: '2026-09-10' };
  const flights = Object.freeze([leg, back]);
  for (const q of [' pvg-icn ', 'PVG → ICN', 'PVG->ICN', 'PVG–ICN'])
    assert.deepEqual(searchArchive(flights, q).rows, [leg]);
  assert.deepEqual(searchArchive(flights, 'ICN-PVG').rows, [back]);
  for (const q of ['', '2026-09', 'ab123', 'pvg', '77w', 'CD', 'AB']) {
    const { rows, route } = searchArchive(flights, q);
    assert.equal(route, null);
    assert.deepEqual(rows, [back, leg]);
  }
  assert.equal(searchArchive(flights, 'PVG-LAX').route.confirmed, 0);
});

test('confirmed route facts span every page and exclude ticket-only and disputed evidence', () => {
  const flights = Array.from({ length: 31 }, () => ({ ...leg, aircraftPlanned: 'B77W' }));
  flights.push(leg, { ...leg, status: 'diverted', operatingCarrier: '', aircraftActual: '' });
  for (const status of ['scheduled', 'cancelled', 'unknown'])
    flights.push({ ...leg, status, operatingCarrier: 'EF', aircraftActual: 'A388' });
  flights.push({ ...leg, experience: 'disputed', operatingCarrier: 'GH', aircraftActual: 'A320' });
  const { rows, route } = searchArchive(flights, 'PVG-ICN');
  assert.equal(rows.length, 37);
  assert.deepEqual(route, { from: 'PVG', to: 'ICN', confirmed: 33, changes: 1,
    unknownOperator: 1, unknownType: 1, operators: ['CD'], types: ['B77W'] });
});
