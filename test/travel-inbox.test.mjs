import test from 'node:test';
import assert from 'node:assert/strict';
import { blank, flight } from '../src/core.mjs';
import { ArchiveController } from '../src/next/controller.mjs';
import { createDomain } from '../src/next/production-domain.mjs';
import { applyBatch, inspect, planTickets } from '../src/next/inbox-plan.mjs';

const airports = new Map([['PVG', []], ['HKG', []]]);
const outbound = { date: '2025-05-01', from: 'PVG', to: 'HKG', flightNumber: 'CX367' };
const inbound = { date: '2025-05-02', from: 'HKG', to: 'PVG', flightNumber: 'CX368' };
const row = (values, checked = true) => ({ values, checked });
const issues = (rows, flights = []) => inspect(rows, flights, airports).map(p => p.kind);

test('batch checks airport, calendar date, number, seat and intent independently', () => {
  for (const [patch, reason] of [
    [{ to: '' }, 'incomplete'], [{ from: 'HKG' }, 'airport'], [{ date: '2025-02-30' }, 'invalid'],
    [{ flightNumber: '1234' }, 'number'], [{ seat: 'A' }, 'seat'],
  ]) assert.deepEqual(issues([row({ ...outbound, ...patch })]), [reason]);
  assert.deepEqual(issues([row(outbound), row(outbound)]), ['create', 'repeated']);
  assert.deepEqual(issues([row(outbound, false), row(outbound)]), ['create', 'create']);
  assert.throws(() => applyBatch(blank(), [row(outbound, false)], airports));
  assert.throws(() => applyBatch(blank(), Array(129).fill(row(outbound)), airports));
});

test('the same flight with an operator is enriched without rewriting evidence or accepting conflicts', () => {
  const existing = flight({ ...outbound, operatingCarrier: 'CX', status: 'flown', seat: '14C' }, airports);
  const state = { ...blank(), flights: [existing] };
  assert.deepEqual(issues([row(outbound)], state.flights), ['duplicate']);
  assert.deepEqual(issues([row({ ...outbound, flightNumber: '' })], state.flights), ['ambiguous']);
  assert.deepEqual(issues([row({ ...outbound, seat: '12A' })], state.flights), ['conflict']);
  const result = applyBatch(state, [row({ ...outbound, departureTime: '08:45', status: 'cancelled' })], airports);
  const edited = result.state.flights[0];
  assert.equal(edited.id, existing.id);
  assert.equal(edited.revision, existing.revision + 1);
  assert.equal(edited.departureTime, '08:45');
  for (const key of ['status', 'seat', 'experience', 'occurrence', 'operatingCarrier'])
    assert.equal(edited[key], existing[key]);
  assert.equal(existing.departureTime, undefined);
});

test('batch commit revalidates the entire selection, writes once and never infers flown', async () => {
  let writes = 0, access = true;
  const archive = new ArchiveController({
    domain: createDomain(airports, {}), canWrite: () => access,
    repository: { load: async () => blank(), saveLocked: async state => { writes++; return state; } },
  });
  await archive.load();
  const epoch = archive.epoch;
  await assert.rejects(archive.saveTickets([row(outbound), row(outbound)], epoch));
  await assert.rejects(archive.saveTickets([row(outbound), row({})], epoch));
  access = false;
  await assert.rejects(archive.saveTickets([row(outbound)], epoch));
  access = true;
  assert.equal(writes, 0);
  await archive.saveTickets([row({ ...outbound, status: 'flown', experience: 'confirmed', note: 'secret' }),
    row(inbound), row({}, false)], epoch);
  assert.equal(writes, 1);
  assert.equal(archive.state.flights.length, 2);
  assert.equal(archive.state.flights[0].status, 'unknown');
  assert.equal(archive.state.flights[0].experience, 'unconfirmed');
  assert.equal(archive.state.flights[0].note, undefined);
  await assert.rejects(archive.saveTickets([row(outbound)], epoch));
  assert.equal(writes, 1);
});

test('ambiguous network failure invalidates the visit and never retries', async () => {
  let attempts = 0;
  const archive = new ArchiveController({
    domain: createDomain(airports, {}), canWrite: () => true,
    repository: { load: async () => blank(), saveLocked: async () => { attempts++; throw Error(); } },
  });
  await archive.load();
  await assert.rejects(archive.saveTickets([row(outbound)], archive.epoch));
  assert.equal(attempts, 1);
  assert.equal(archive.state, null);
});

test('each conflicting value requires a fresh decision for the exact saved revision', () => {
  const existing = flight({ ...outbound, status: 'flown', departureTime: '08:10', seat: '14C' }, airports);
  const state = { ...blank(), flights: [existing] };
  const change = row({ ...outbound, departureTime: '09:10', seat: '12A', arrivalTime: '13:40' });
  const [plan] = inspect([change], state.flights, airports);
  assert.deepEqual(plan.conflicts, ['departureTime', 'seat']);
  change.review = { pair: plan.pair, choices: { departureTime: 'replace' } };
  assert.throws(() => applyBatch(state, [change], airports));
  change.review.choices.seat = 'keep';
  const result = applyBatch(state, [change], airports);
  assert.equal(result.updated, 1);
  const [saved] = result.state.flights;
  assert.equal(saved.id, existing.id);
  assert.equal(saved.seat, '14C');
  assert.equal(saved.departureTime, '09:10');
  assert.equal(saved.arrivalTime, '13:40');
  assert.equal(saved.experience, existing.experience);
  assert.equal(existing.departureTime, '08:10');
  assert.throws(() => applyBatch(blank(), [change], airports));
  assert.throws(() => applyBatch({ ...state, flights: [{ ...existing, revision: existing.revision + 1 }] }, [change], airports));
  change.values.seat = '28C';
  assert.throws(() => applyBatch(state, [change], airports));
});

test('batch number comparison preserves display padding and handles numeric airline codes', () => {
  for (const carrier of ['CX', 'AAL', '9C', 'B6']) {
    const padded = row({...outbound, flightNumber: carrier + '－００１２'});
    const short = row({...outbound, flightNumber: carrier + '12'});
    const saved = applyBatch(blank(), [padded], airports).state.flights;
    assert.equal(saved[0].flightNumber, carrier + '0012');
    assert.deepEqual(issues([short], saved), ['duplicate']);
    assert.deepEqual(issues([short, padded]), ['create', 'repeated']);
    assert.throws(() => applyBatch(blank(), [short, padded], airports), /review_required/);
    assert.deepEqual(issues([short], [...saved, {...saved[0], flightNumber:carrier+'12'}]), ['ambiguous']);
  }
  assert.deepEqual(issues([row({...outbound, flightNumber:'CX3-67'})]), ['number']);
});

test('batch cabin proposals are editable and conflicting classes require a current decision', () => {
  const original = flight({...outbound, cabin:'W', status:'flown'}, airports);
  const state = {...blank(), flights:[original]};
  const ticket = row({...outbound, flightNumber:'CX0367', cabin:'J', status:'cancelled'});
  const [plan] = inspect([ticket], state.flights, airports);
  assert.deepEqual(plan.conflicts, ['cabin']);
  assert.throws(() => applyBatch(state, [ticket], airports), /review_required/);
  ticket.review = { pair: plan.pair, choices:{ cabin:'replace' } };
  const result = applyBatch(state, [ticket], airports);
  assert.equal(result.created, 0);
  assert.equal(result.updated, 1);
  const [updated] = result.state.flights;
  assert.equal(updated.cabin,'J');
  for (const key of ['id','flightNumber','status','experience','occurrence']) assert.equal(updated[key], original[key]);
  ticket.values.cabin = 'F';
  assert.throws(() => applyBatch(state, [ticket], airports), /review_required/);
  assert.deepEqual(issues([row({...outbound,cabin:'Z'})]), ['invalid']);
});

test('complementary tickets offer only blank details to the selected copy, without writing or selecting', () => {
  const first = row({...outbound, cabin:'J', seat:'12C', status:'flown'}, false);
  const second = row({...outbound, flightNumber:'CX0367', departureTime:'09:30'});
  const third = row({...outbound, arrivalTime:'12:10'}, false);
  const rows = [first,second,third];
  const before = structuredClone(rows);
  const old = flight({...outbound, cabin:'W', arrivalDate:'2025-05-03'}, airports);
  const plans = planTickets(rows, [old], airports);
  assert.deepEqual(plans[1].completion, {cabin:'J',seat:'12C',arrivalTime:'12:10'});
  assert.equal(plans[0].completion, undefined);
  assert.equal(plans[2].completion, undefined);
  assert.deepEqual(rows, before);
  const reviewed = row({...second.values,...plans[1].completion});
  assert.deepEqual(issues([reviewed],[old]), ['conflict']);
  assert.throws(() => applyBatch({...blank(), flights:[old]},[reviewed],airports), /review_required/);
  assert.equal(old.cabin,'W');
});

test('ticket disagreements, missing identities and distinct segments never supply a combined update', () => {
  const first = row({...outbound, seat:'12C'});
  const other = {...outbound, cabin:'W'};
  for (const change of [{seat:'9D'}, {from:'HKG',to:'PVG'}, {date:'2025-05-02'}, {flightNumber:''},
    {flightNumber:'CX368'}, {seat:'not a seat'}]) {
    const [plan] = planTickets([first,row({...other,...change},false)],[],airports);
    assert.equal(plan.completion, undefined);
  }
  const [conflict] = planTickets([first,row({...other,seat:'9D'},false)],[],airports);
  assert.deepEqual(conflict.disagreements,['seat']);
  const [ambiguous] = planTickets([first,row(other,false)],[{...outbound,flightNumber:''}],airports);
  assert.equal(ambiguous.completion, undefined);
});

test('future ticket reaches Today and alert matching without claiming passenger travel', async () => {
  const { bookingStatus, selectNextFlight } = await import('../src/next/next-flight.mjs');
  const { scheduledNotices } = await import('../src/next/flight-alerts.mjs');
  const { isConfirmed } = await import('../src/domain/semantics.mjs');
  assert.equal(bookingStatus('2030-02-01','2030-02-01'), 'unknown');
  assert.equal(bookingStatus('','2030-02-01'), 'unknown');
  assert.equal(bookingStatus('2030-02-02','2030-02-01'), 'scheduled');
  const values = {...outbound, date:'2090-05-02', status:'flown', experience:'evidenced'};
  const {state} = applyBatch(blank(), [row(values)], airports);
  const [leg] = state.flights;
  assert.equal(leg.status,'scheduled');
  assert.equal(isConfirmed(leg),false);
  assert.equal(selectNextFlight(state.flights,{now:new Date('2090-05-01T00:00Z'),localDay:'2090-05-01'}).id,leg.id);
  assert.equal(scheduledNotices([leg],[{id:leg.id,revision:leg.revision}]).length,1);
  const existing = flight({...values, status:'cancelled', experience:undefined}, airports);
  const updated = applyBatch({...blank(),flights:[existing]},[row({...values,seat:'2A'})],airports);
  assert.equal(updated.state.flights[0].status,'cancelled');
});
