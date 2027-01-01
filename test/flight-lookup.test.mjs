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

test('multiple segments need the same flight and cannot certify travel or duplicate an existing leg', async () => {
  const { addOccurrences } = await import('../src/next/flight-lookup.mjs');
  const airports = new Map([['JFK',[]],['LAX',[]],['SFO',[]]]);
  const first = { flightNumber:'AA1', from:'JFK', to:'LAX', date:'2025-05-01', source:'Operator', operation:'operated',
    aircraftActual:'A321', experience:'confirmed_by_traveller', status:'flown' };
  const second = { ...first,from:'LAX',to:'SFO' };
  const initial = {flights:[]};
  const result = addOccurrences(initial,[first,second],airports);
  assert.equal(result.state.flights.length,2);
  assert.equal(initial.flights.length,0);
  for (const leg of result.state.flights) {
    assert.equal(leg.experience,'unconfirmed');
    assert.equal(leg.status,'unknown');
    assert.equal(leg.aircraftActual,'A321');
  }
  assert.throws(()=>addOccurrences(result.state,[first,second],airports));
  assert.throws(()=>addOccurrences(initial,[first,first],airports));
  assert.throws(()=>addOccurrences(initial,[first,{...second,operation:'cancelled'}],airports));
  assert.throws(()=>addOccurrences(initial,[first,{...second,date:'2025-05-02'}],airports));
});

test('airport zone shortcuts require consistent personal evidence across both directions', async () => {
  const { previousZones } = await import('../src/next/flight-lookup.mjs');
  const saved = { from:'JFK', departureZone:'America/New_York', to:'LAX', arrivalZone:'America/Los_Angeles' };
  const result = previousZones([saved,
    { to:'JFK', arrivalZone:'America/New_York' },
    { from:'LAX', departureZone:'Asia/Shanghai' }, saved,
    { from:'HKG', departureZone:'Asia/Hong_Kong', experience:'disputed' },
    { from:'PVG', departureZone:'Asia/Shanghai', status:'cancelled' },
    { to:'SFO', arrivalZone:'Earth/Missing' },
  ]);
  assert.deepEqual([...result],[['JFK','America/New_York']]);
});
