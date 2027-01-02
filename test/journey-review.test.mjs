import test from 'node:test';
import assert from 'node:assert/strict';
import { blank, flight, isConfirmed } from '../src/core.mjs';
import { createDomain } from '../src/next/production-domain.mjs';
import { reviewAction, reviewCommand } from '../src/next/journey-review.mjs';

const airports = new Map([['PVG', []], ['HKG', []]]);
const now = new Date('2030-05-01T12:00:00Z');
const saved = flight({date:'2030-04-28', from:'PVG', to:'HKG', seat:'8C', status:'unknown'},airports);

test('quick decisions preserve identity, require the right action and check revision', () => {
  const domain = createDomain(airports,{});
  const state = {...blank(),flights:[saved]};
  const cmd = reviewCommand(saved, 'flown', now);
  const {leg, state:next} = domain.changeFlight(state,cmd);
  assert.equal(leg.id,saved.id);
  assert.equal(leg.seat,'8C');
  assert.equal(leg.experience,'confirmed_by_traveller');
  assert.equal(isConfirmed(leg),true);
  assert.equal(reviewAction(leg,now),null);
  assert.throws(()=>domain.changeFlight(next,cmd),/stale_flight/);
  const future = {...saved, date:'2030-05-04'};
  assert.throws(()=>reviewCommand(future,'flown',now),/stale/);
  const plan = domain.changeFlight({...blank(),flights:[future]},reviewCommand(future,'scheduled',now)).leg;
  assert.equal(isConfirmed(plan),false);
  assert.equal(reviewAction(plan,now),null);
});

test('disputes, cancellations, future arrivals and unresolved clocks require separate review', () => {
  for (const patch of [{status:'cancelled'}, {occurrence:'cancelled'}, {occurrence:'diverted'},
    {experience:'evidenced'}, {experience:'disputed'}, {arrivalDate:'2030-05-04'},
    {arrivalDate:'2030-05-01',arrivalZone:'UTC',arrivalTime:'12:01'},
    {arrivalDate:'2030-05-01',arrivalZone:'Invalid/Zone',arrivalTime:'01:00'}])
    assert.equal(reviewAction({...saved,...patch},now), null);
  assert.equal(reviewAction({...saved,arrivalDate:'2030-05-01',arrivalZone:'UTC',arrivalTime:'10:30'},now),'flown');
});
