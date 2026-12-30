import test from 'node:test';
import assert from 'node:assert/strict';
import { previousRoutes } from '../src/next/flight-lookup.mjs';

test('personal history suggests a route only and never supplies equipment or proof', () => {
  const flight = { date: '2025-01-03', flightNumber: 'CX 0367', from: 'PVG', to: 'HKG',
    status: 'flown', aircraftActual: 'A359', registration: 'B-TEST', seat: '1A' };
  assert.deepEqual(previousRoutes([flight, { ...flight, date: '2025-01-04', status: 'cancelled' },
    { ...flight, date: '2024-12-25' }, { ...flight, flightNumber: 'CX368', from: 'HKG' }], 'cx367'),
  [{ date: '2025-01-03', from: 'PVG', to: 'HKG' }]);
});
