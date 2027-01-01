import test from 'node:test';
import assert from 'node:assert/strict';
import { scheduledNotices } from '../src/next/flight-alerts.mjs';

test('alerts bind only to the current scheduled revision, in provider priority order', () => {
  const first = { id:'a', revision:2, status:'scheduled' };
  const second = { ...first, id:'b' };
  const alerts = [
    { id:'b', revision:2, disruption:'cancelled' },
    { id:'a', revision:1, disruption:'diverted' },
    { id:'c', revision:2, disruption:'cancelled' },
    { id:'a', revision:2, changes:{ departureTime:'12:00' } },
    { id:'gone', revision:2, disruption:'cancelled' },
  ];
  const flights = [first, second, { ...first, id:'c', status:'flown' }];
  assert.deepEqual(scheduledNotices(flights, alerts), [
    { leg:second, alert:alerts[0] }, { leg:first, alert:alerts[3] },
  ]);
});

test('visible sessions refresh without repainting and discard late replies after teardown', async t => {
  const { watchScheduled } = await import('../src/next/flight-alerts.mjs');
  const { Scope } = await import('../src/next/experience.mjs');
  const scope = new Scope();
  globalThis.document = new EventTarget();
  globalThis.window = new EventTarget();
  t.after(() => { scope.close(); delete globalThis.document; delete globalThis.window; });
  t.mock.timers.enable({ apis:['setTimeout'] });
  const tick = async ms => {
    t.mock.timers.tick(ms);
    await new Promise(resolve => setImmediate(resolve));
  };
  const leg = { id:'f', status:'scheduled', revision:1, flightNumber:'AB1', from:'JFK', to:'LAX' };
  const data = { status:'ok', alerts:[{ id:'f', revision:1, disruption:'cancelled', source:'Operator' }] };
  let calls = 0, draws = 0, release;
  const host = { isConnected:true, replaceChildren() { draws++; }, append() {} };
  const request = async (path, query) => {
    assert.equal(path, 'flights/review');
    assert.deepEqual(query, {alerts:true});
    calls++;
    if (calls === 3) throw Error('offline');
    if (calls === 4) return new Promise(resolve => { release = resolve; });
    return data;
  };
  watchScheduled({ scope, flights:[leg], request, active:()=>true, host, say:(_,en)=>en,
    button:()=>{}, link:()=>{}, el:()=>{} });
  await tick(1000);
  assert.equal(host.hidden, false);
  await tick(300000);
  assert.deepEqual([calls, draws], [2,1]);
  document.hidden = true;
  document.dispatchEvent(new Event('visibilitychange'));
  await tick(300000);
  assert.equal(calls, 2);
  document.hidden = false;
  document.dispatchEvent(new Event('visibilitychange'));
  await tick(1000);
  assert.equal(host.hidden, true);
  window.dispatchEvent(new Event('online'));
  await tick(1000);
  scope.close();
  release(data);
  await tick(300000);
  assert.deepEqual([calls, draws], [4,2]);
  assert.equal(host.hidden, true);
});
