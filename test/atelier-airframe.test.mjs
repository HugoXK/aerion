import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { planFor, flightLabel, hasMask } from '../src/next/airframe.mjs';
import { compareDepartures } from '../src/next/earth.mjs';

test('a codeshare does not determine paint and an unavailable finish retains the planned type', () => {
  const leg = { status:'scheduled', aircraftPlanned:'B789', marketingCarrier:'MU' };
  assert.deepEqual(planFor(leg), { type:'B789', finish:'' });
  assert.deepEqual(planFor({...leg, operatingCarrier:'CZ'}), { type:'B789', finish:'CZ' });
  assert.deepEqual(planFor({...leg, operatingCarrier:'UA'}), { type:'B789', finish:'' });
  assert.equal(planFor({...leg, aircraftPlanned:''}), null);
  assert.equal(planFor({...leg, status:'cancelled'}), null);
  assert.equal(planFor(null), null);
  assert.deepEqual(planFor({...leg, aircraftPlanned:'789', operatingCarrier:'CES'}), {type:'B789', finish:'MU'});
  assert.deepEqual(planFor({...leg, aircraftPlanned:'', aircraftActual:'359'}), {type:'A359', finish:''});
  assert.equal(planFor({...leg, aircraftActual:'A359'}).type, 'B789');
  assert.equal(flightLabel({...leg,flightNumber:'MU'}), 'MU');
  assert.ok(compareDepartures({date:'',departureTime:'08:00'},{date:'',departureTime:'11:00'}) < 0);
});

test('every manufacturer profile has an independent paint mask', async () => {
  const {assets} = JSON.parse(await readFile('assets/manifest.json','utf8'));
  for (const entry of Object.values(assets)) if (entry.kind === 'aircraft') assert.ok(hasMask(entry.code),entry.code);
});
