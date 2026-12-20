import test from 'node:test';
import assert from 'node:assert/strict';
import { exhibitHistory } from '../src/next/exhibit-detail.mjs';

test('exhibit history uses actual equipment, not the original booking, for confirmed legs', () => {
  const booking = { status: 'scheduled', aircraftPlanned: '789' };
  const swap = { ...booking, status: 'flown', aircraftActual: 'A359' };
  const legs = [booking, swap, { ...booking, status: 'flown' }];
  assert.deepEqual(exhibitHistory('aircraft', ['B789'], legs), [{ f: booking, confirmed: false, role: '' }]);
  assert.equal(exhibitHistory('aircraft', ['A359'], legs)[0].f, swap);
});

test('exhibit history resolves aliases, labels inferred carriers and does not duplicate a leg', () => {
  const f = { marketingCarrier: 'MU', operatingCarrier: 'CZ', experience: 'evidenced', from: 'PVG', to: 'PVG' };
  assert.equal(exhibitHistory('airline', ['MU'], [f])[0].role, 'marketing');
  assert.equal(exhibitHistory('airline', ['CZ'], [f])[0].role, 'operator');
  assert.equal(exhibitHistory('airline', ['CES'], [{ ...f, operatingCarrier: '' }])[0].role, 'assumed');
  assert.equal(exhibitHistory('airport', ['PVG'], [f]).length, 1);
  assert.equal(exhibitHistory('airline', [], [f]).length, 0);
});
