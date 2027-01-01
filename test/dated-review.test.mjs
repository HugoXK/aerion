import assert from 'node:assert/strict';
import test from 'node:test';
import { flight, blank } from '../src/core.mjs';
import { scan, checklist, qualityFlags, fillReviewed, replacementDraft, scheduleEdit, transferPreview } from '../src/next/dated-review.mjs';
import { ArchiveController } from '../src/next/controller.mjs';
import { createDomain } from '../src/next/production-domain.mjs';
const airports = new Map([['JFK', []],['LAX', []]]);
const leg = flight({ date:'2025-05-01', flightNumber:'AA1', status:'flown', from:'JFK', to:'LAX',
  note:'private booking', seat:'32B' }, airports);
const row = { id:leg.id, revision:leg.revision, outcome:'route_matched', source:'BTS', flags:[], conflicts:[],
  suggestions:{ registration:'N117AN' } };
const state = { ...blank(), flights:[leg] };

test('reviewed blanks commit once without replacing facts, travel or private notes', async () => {
  let saves = 0;
  const archive = new ArchiveController({domain:createDomain(airports, {}), canWrite:()=>true,
    repository:{load:async()=>state,saveLocked:async value=>{ saves++; return value; }}});
  await archive.load();
  const epoch = archive.epoch;
  for (const change of [{ flags:['duplicate'] },{ conflicts:['status'] },{ revision:5 },{ suggestions:{status:'unknown'} },
    { suggestions:{seat:'1A'} },{ suggestions:{registration:'N117AN',experience:'disputed'} }])
    assert.throws(() => fillReviewed(state,[{ ...row,...change }],airports));
  await assert.rejects(archive.fillReviewed([row,row],epoch));
  assert.equal(saves,0);
  await archive.fillReviewed([row],epoch);
  await assert.rejects(archive.fillReviewed([row],epoch));
  assert.equal(saves,1);
  const saved = archive.state.flights[0];
  assert.equal(saved.registration,'N117AN');
  for (const key of ['note','seat','experience','status','id']) assert.equal(saved[key],leg[key]);
});

test('overlap, backward time, normalized duplicate and future travel flags never modify the record', () => {
  const timed = { ...leg, id:'a', departureZone:'Etc/UTC', arrivalZone:'Etc/UTC',
    departureTime:'10:00', arrivalDate:leg.date, arrivalTime:'12:00' };
  const flags = qualityFlags([timed,{ ...timed,id:'b',flightNumber:'AA0001',departureTime:'11:00' },
    { ...timed,id:'c',flightNumber:'AA2',arrivalTime:'09:00' },{ ...leg,id:'d',date:'2030-01-01' }],
    Date.parse('2025-05-02T12:00Z'));
  assert.ok(flags.get('a').has('duplicate'));
  assert.ok(flags.get('b').has('overlap'));
  assert.ok(flags.get('c').has('backwards'));
  assert.ok(flags.get('d').has('future'));
});

test('stale or interrupted scans discard results and the export excludes private evidence', async () => {
  const answer = { status:'ok', total:1, reports:[row], next:null };
  const rows = await scan([leg],async()=>answer,()=>true,()=>{});
  assert.equal(rows[0].fill,true);
  assert.doesNotMatch(checklist(rows),/32B|private booking|N117AN/);
  assert.equal(JSON.parse(checklist(rows)).provesTravel,false);
  await assert.rejects(scan([leg],async()=>({...answer,total:2}),()=>true,()=>{}));
  await assert.rejects(scan([leg],async()=>({...answer,reports:[{...row,revision:10}]}),()=>true,()=>{}));
  assert.equal(await scan([leg],async()=>answer,()=>false,()=>{}),null);
});

test('review versions track both archive and reference replacements without retaining reports', async () => {
  const { sameReview } = await import('../src/next/dated-review.mjs');
  const answer = { status:'ok', total:1, reports:[row], next:null, revision:7, index:'first' };
  let token;
  await scan([leg],async()=>answer,()=>true,()=>{},meta=>{ token=meta; });
  assert.deepEqual(token,{status:'ok',total:1,revision:7,index:'first'});
  assert.ok(sameReview(token,answer));
  for (const change of [{status:'unavailable'},{revision:8},{total:2},{index:'second'}])
    assert.equal(sameReview(token,{...answer,...change}),false);
});

test('visible archive refresh skips unchanged lookups and stops on page exit', async t => {
  const { watchReview } = await import('../src/next/dated-review.mjs');
  const { Scope } = await import('../src/next/experience.mjs');
  const scope = new Scope();
  const tab = new EventTarget();
  globalThis.document = tab;
  t.after(() => { scope.close(); delete globalThis.document; });
  t.mock.timers.enable({ apis:['setTimeout'] });
  const tick = async ms => {
    t.mock.timers.tick(ms);
    await new Promise(resolve => setImmediate(resolve));
  };
  let index = 'v1', scans = 0, probes = 0;
  const check = { isConnected:true, textContent:'Check flights' };
  const request = async (path, query) => {
    const meta = { status:'ok', revision:3, index, total:1 };
    if (query.probe) { probes++; return meta; }
    scans++;
    return { ...meta, next:null, reports:[index === 'v1' ? row : {...row,outcome:'conflict'}] };
  };
  watchReview({scope, check, flights:[leg], request, say:(_,en)=>en});
  await tick(1000);
  assert.match(check.textContent,/1 to complete/);
  await tick(300000);
  assert.deepEqual([scans,probes],[1,1]);
  tab.hidden = true;
  tab.dispatchEvent(new Event('visibilitychange'));
  index = 'v2';
  await tick(300000);
  assert.deepEqual([scans,probes],[1,1]);
  tab.hidden = false;
  tab.dispatchEvent(new Event('visibilitychange'));
  await tick(1000);
  assert.match(check.textContent,/1 to review/);
  scope.close();
  await tick(300000);
  assert.deepEqual([scans,probes],[2,2]);
});

test('approved source zones complete a timed calendar leg without changing travel status', async () => {
  const { calendarEntry } = await import('../src/next/flight-calendar.mjs');
  const suggestions = { departureZone:'America/New_York',arrivalZone:'America/Los_Angeles',
    departureTime:'23:00', arrivalTime:'02:00', arrivalDate:'2025-05-02' };
  const updated = fillReviewed(state,[{...row,suggestions}],airports).state.flights[0];
  const entry = calendarEntry(updated);
  assert.equal(entry.start,Date.parse('2025-05-02T03:00Z'));
  assert.equal(entry.end,Date.parse('2025-05-02T09:00Z'));
  assert.equal(updated.status,leg.status);
  assert.equal(updated.experience,leg.experience);
});

test('a disruption precedes ordinary conflicts and cannot enter batch completion', async () => {
  const second = { ...leg, id:'second', flightNumber:'AA2' };
  const reports = [{ ...row, outcome:'conflict' }, { ...row, id:'second', disruption:'diverted' }];
  const rows = await scan([leg, second], async () => ({ status:'ok', total:2, reports, next:null }), () => true, () => {});
  assert.equal(rows[0].id, 'second');
  assert.ok(rows[0].issue);
  assert.equal(rows[0].fill, false);
  assert.equal(JSON.parse(checklist(rows)).flights[0].disruption, 'diverted');
  assert.throws(() => fillReviewed({ flights:[second] }, [rows[0]], airports), /Review required/);
});

test('another flight starts a clean draft and never changes the cancelled leg', () => {
  const before = JSON.stringify(leg);
  const match = { ...leg, operation:'scheduled', flightNumber:'AA3', source:'Operator',
    aircraftPlanned:'A321', registration:'N117AN', experience:'evidenced' };
  assert.deepEqual(replacementDraft(leg, match), {
    date:leg.date, from:'JFK', to:'LAX', flightNumber:'AA3', aircraftPlanned:'A321', registration:'N117AN',
  });
  for (const patch of [{ operation:'cancelled' }, { operation:'diverted' }, { date:'2025-05-02' },
    { flightNumber:leg.flightNumber }, { to:'HKG' }, { source:'' }])
    assert.throws(() => replacementDraft(leg, { ...match, ...patch }));
  assert.equal(JSON.stringify(leg), before);
});

test('schedule changes require the reviewed revision and cannot overwrite passenger facts', async () => {
  const planned = flight({ date:'2025-05-01', flightNumber:'AA1', status:'scheduled', from:'JFK', to:'LAX',
    departureTime:'07:00', aircraftPlanned:'A321', seat:'12C', note:'private' }, airports);
  const report = { id:planned.id, revision:planned.revision, outcome:'conflict', source:'Operator', flags:[],
    leg:planned, scheduleUpdate:true, conflicts:['departureTime','aircraftPlanned'],
    differences:{ departureTime:'07:30', aircraftPlanned:'B789' } };
  for (const patch of [{ revision:0 }, { flags:['overlap'] }, { disruption:'cancelled' }, { source:'' },
    { differences:{...report.differences, status:'flown'} }, { conflicts:['seat'], differences:{seat:'1A'} }])
    assert.equal(scheduleEdit({...report, ...patch}), null);
  const archive = new ArchiveController({ domain:createDomain(airports, {}), canWrite:()=>true,
    repository:{load:async()=>({...blank(), flights:[planned]}),saveLocked:async value=>value} });
  await archive.load();
  const command = scheduleEdit(report);
  await archive.changeFlight(command, archive.epoch);
  const saved = archive.state.flights[0];
  assert.equal(saved.departureTime,'07:30');
  assert.equal(saved.aircraftPlanned,'B789');
  for (const key of ['id','seat','note','status','experience']) assert.equal(saved[key],planned[key]);
  await assert.rejects(archive.changeFlight(command, archive.epoch));
});

test('schedule preview compares both saved connections across midnight without reordering', () => {
  const base = { status:'scheduled', date:'2026-04-01', departureZone:'Etc/UTC', arrivalZone:'Etc/UTC',
    arrivalDate:'2026-04-01' };
  const first = { ...base, id:'a', flightNumber:'AA1', from:'JFK', to:'LAX', departureTime:'16:00', arrivalTime:'19:30' };
  const mid = { ...base, id:'b', flightNumber:'AA2', from:'LAX', to:'SFO', departureTime:'20:00', arrivalTime:'23:30' };
  const last = { ...base, id:'c', flightNumber:'AA3', from:'SFO', to:'JFK', date:'2026-04-02', departureTime:'00:20' };
  const fields = { departureTime:'19:20', arrivalTime:'00:20', arrivalDate:'2026-04-02' };
  const preview = flights => transferPreview(flights, Date.parse('2026-04-01T17:00Z'))(mid, fields);
  assert.deepEqual(preview([last, first, mid]), [
    { airport:'LAX', inbound:'AA1', outbound:'AA2', previous:30, proposed:-10 },
    { airport:'SFO', inbound:'AA2', outbound:'AA3', previous:50, proposed:0 },
  ]);
  assert.deepEqual(preview([{ ...first, arrivalZone:'Asia/Tokyo' },mid,{ ...last, departureZone:'' }]), []);
  assert.deepEqual(preview([{ ...first, arrivalDate:'' },mid,{ ...last, from:'HKG' }]), []);
  assert.equal(mid.arrivalTime,'23:30');
});

test('ambiguous DST arrivals never supply transfer intervals', () => {
  const leg = { status:'scheduled', id:'a', from:'SFO', to:'JFK', date:'2026-10-31', departureTime:'15:00',
    departureZone:'America/Los_Angeles', arrivalZone:'America/New_York', arrivalDate:'2026-11-01', arrivalTime:'01:30' };
  const next = { ...leg, id:'b', from:'JFK', to:'HKG', date:'2026-11-01', departureTime:'03:30',
    departureZone:'America/New_York' };
  const preview = transferPreview([leg,next], Date.parse('2026-10-31T00:00Z'));
  assert.deepEqual(preview(leg, { arrivalTime:'02:45' }), []);
});

test('an omitted same-day arrival uses only matching dated context without mutating the archive', () => {
  const leg = { id:'in', revision:4, flightNumber:'AA1', status:'scheduled', from:'BOS', to:'JFK',
    date:'2026-04-01', departureTime:'09:30', arrivalTime:'11:00',
    departureZone:'America/New_York', arrivalZone:'America/New_York' };
  const next = { ...leg, id:'out', flightNumber:'AA2', from:'JFK', to:'LAX', departureTime:'12:00', arrivalTime:'' };
  const preview = context => transferPreview([leg, next], Date.parse('2026-04-01T00:00Z'), context)(
    next, { departureTime:'13:30' });
  const report = { id:leg.id, revision:4, sameDayArrival:true };
  assert.deepEqual(preview([]), []);
  assert.deepEqual(preview([{...report,revision:3}]), []);
  assert.deepEqual(preview([{...report,disruption:'cancelled'}]), []);
  assert.deepEqual(preview([report]), [{ airport:'JFK', inbound:'AA1', outbound:'AA2', previous:60, proposed:150 }]);
  assert.equal(leg.arrivalDate, undefined);
});
