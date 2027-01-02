import test from 'node:test';
import assert from 'node:assert/strict';
import { tripTimeline } from '../src/next/trip-timeline.mjs';

const out = {id:'a',from:'PVG',to:'HKG',date:'2027-01-02'};
const back = {id:'b',from:'HKG',to:'PVG',date:'2027-01-05'};
test('round trips end at origin and changing the gap never mutates an archive', () => {
  const third = {...out,id:'c',date:'2027-01-06'};
  const rows = [back, third, out];
  const before = structuredClone(rows);
  assert.deepEqual(tripTimeline(rows), [{closed:true,legs:[out,back]}, {closed:false,legs:[third]}]);
  assert.deepEqual(tripTimeline(rows,1), [{closed:false,legs:[out]}, {closed:true,legs:[back,third]}]);
  assert.deepEqual(rows,before);
  for (const change of [{status:'cancelled'},{occurrence:'cancelled'},{experience:'disputed'}])
    assert.deepEqual(tripTimeline([out,{...back,...change}])[0].legs,[out]);
  assert.equal(tripTimeline([out,{...back,from:'CAN'}]).length,2);
});

test('same-day connections require precise, nonoverlapping local clocks and a consistent transfer zone', () => {
  const first = {...out,departureZone:'Asia/Shanghai',departureTime:'08:00',
    arrivalZone:'Asia/Hong_Kong',arrivalTime:'11:00',arrivalDate:out.date};
  const next = {...back, date:out.date, departureTime:'13:00',departureZone:'Asia/Hong_Kong',to:'SIN'};
  assert.equal(tripTimeline([next,first]).length,1);
  for (const change of [{departureTime:'10:00'}, {departureZone:'Asia/Shanghai'}, {departureZone:undefined}])
    assert.equal(tripTimeline([first,{...next,...change}]).length,2);
  assert.equal(tripTimeline([out,next]).length,2);
  assert.equal(tripTimeline([first,next,{...out,id:'d'}]).length,3);
  assert.equal(tripTimeline([{...first,arrivalDate:'2027-01-06'},back]).length,2);
});
