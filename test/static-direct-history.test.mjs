import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { buildDirectHistory } from '../scripts/lib/direct-history.mjs';
import { staticHistoryRequest } from '../src/next/route-history.mjs';

const airports = new Map(JSON.parse(await readFile('data/airports.json')).map(row => [row[0], row]));
const goal = { historyOnly: true, origin: 'PVG', destination: 'LAX', dateFrom: '2027-02-01', dateTo: '2027-02-28' };
const snapshot = await buildDirectHistory();

test('static history loads lazily, shares one anonymous download and never transmits search terms', async () => {
  const calls = [];
  const request = staticHistoryRequest(airports, async (...args) => {
    calls.push(args);
    return { ok: true, json: async () => snapshot };
  });
  assert.equal(calls.length, 0);
  const [result, outside] = await Promise.all([request('plan', { goal }),
    request('plan', { goal: { ...goal, destination: 'ICN' } })]);
  assert.deepEqual(calls, [['./direct-history.json', { credentials: 'omit', cache: 'no-cache', referrerPolicy: 'no-referrer', redirect: 'error' }]]);
  assert.equal(result.history.windowCoverage, 'none');
  assert.ok(result.history.segments.length);
  assert.ok(result.history.segments.every(r => r.origin === 'PVG' && r.destination === 'LAX' &&
    r.departuresPerformed > 0 && r.evidenceRef.includes(r.month)));
  assert.deepEqual(result.candidates, []);
  assert.deepEqual(result.offers.items, []);
  assert.equal(outside.history.status, 'outside_us_scope');
  assert.equal(outside.history.segments.length, 0);
  const worker = await readFile('src/sw.js', 'utf8');
  assert.ok(!worker.split('const SHELL = [')[1].split('];')[0].includes('direct-history.json'));
});

test('failed downloads can retry and malformed queries never fetch', async () => {
  let attempts = 0;
  const request = staticHistoryRequest(airports, async () => ({ ok: ++attempts > 1, json: async () => snapshot }));
  await assert.rejects(request('plan', { goal: { ...goal, destination: '???' } }));
  assert.equal(attempts, 0);
  await assert.rejects(request('plan', { goal }), /unavailable/);
  assert.equal((await request('plan', { goal })).history.status, 'observed');
  assert.equal(attempts, 2);
});

test('the build refuses a corrupt source month before projecting any rows', async () => {
  await assert.rejects(buildDirectHistory(path => path.endsWith('/index.json') ? readFile(path) : Buffer.from('{}')), /checksum/);
});
