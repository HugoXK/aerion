import test from 'node:test';
import assert from 'node:assert/strict';
import { quickFlight } from '../src/next/flight-number.mjs';

test('Today suggests a local date without accepting ambiguous questions', () => {
  const now = new Date(2027,11,31,23,58);
  for (const [input, flightNumber, date] of [
    ['cx 0367','CX0367','2027-12-31'],['明天 MU5101','MU5101','2028-01-01'],
    ['B6-0002 yesterday','B60002','2027-12-30'], ['添加航班 9C12 后天','9C12','2028-01-02'],
    ['add flight AA1 2028/2/29','AA1','2028-02-29'],['２０２８年２月２９日 ＣＸ－３６７','CX367','2028-02-29'],
  ]) assert.deepEqual(quickFlight(input,now),{flightNumber,date});
  for (const input of ['CX367 2/5','CX367 2027-02-29','AA1 AA2','compare AA1','PVG-HKG',
    '2028-12-25', 'CX3明天67','明天 CX367 昨天','CX367 from PVG']) assert.equal(quickFlight(input,now),undefined);
});
