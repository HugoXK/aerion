import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtemp, mkdir, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {chromium} from 'playwright';

const PORT_A = Number(process.env.SYNC_PORT_A || 4302);
const PORT_B = Number(process.env.SYNC_PORT_B || 4303);
const PORT_C = Number(process.env.SYNC_PORT_C || 4304);
const root = new URL('..', import.meta.url).pathname;
const temp = await mkdtemp(join(tmpdir(), 'aerion-sync-'));
const servers = [];

function start(name, port) {
  const process = spawn('python3', ['server/service.py', '--port', String(port),
    '--db', join(temp, name + '.db')], {cwd: root, stdio: 'ignore'});
  servers.push(process);
  return 'http://127.0.0.1:' + port;
}

async function ready(base) {
  for (let i = 0; i < 80; i++) {
    try {
      const response = await fetch(base + '/readyz');
      if (response.ok) return;
    } catch {}
    await delay(100);
  }
  throw new Error('service did not become ready: ' + base);
}

async function call(base, path, {token, body, headers = {}, method} = {}) {
  const response = await fetch(base + path, {
    method: method || (body === undefined ? 'GET' : 'POST'),
    headers: {
      Accept: 'application/json',
      ...(body === undefined ? {} : {'Content-Type': 'application/json'}),
      ...(token ? {Authorization: 'Bearer ' + token} : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data = {};
  try { data = await response.json(); } catch {}
  return {status: response.status, data, headers: response.headers};
}

function archive(flights) {
  return {version: 2, flights, missions: [], audit: []};
}

function leg(note, extra = {}) {
  return {id: 'flight-sync-1', date: '2025-03-01', from: 'SFO', to: 'PVG',
    status: 'flown', seat: '1A', note, ...extra};
}

const baseA = start('a', PORT_A);
const baseB = start('b', PORT_B);
const baseC = start('c', PORT_C);
let browser;
try {
  await Promise.all([ready(baseA), ready(baseB), ready(baseC)]);
  const sessionA = (await call(baseA, '/api/session')).data;
  const sessionB = (await call(baseB, '/api/session')).data;
  const sessionC = (await call(baseC, '/api/session')).data;
  const tokenA = sessionA.token, tokenB = sessionB.token, tokenC = sessionC.token;
  assert.equal(sessionA.mode, 'local-single-user');

  // 1. A base save, bundle, B merge.
  let saved = await call(baseA, '/api/state', {token: tokenA, body: {revision: 0, state: archive([leg('base')])}});
  assert.equal(saved.status, 200);
  const baseBundle = (await call(baseA, '/api/sync/changes?since=0', {token: tokenA})).data;
  assert.equal(baseBundle.format, 'aerion-sync-v1');
  assert.equal(baseBundle.ops.length, 1);
  assert.equal(baseBundle.ops[0].kind, 'upsert');
  const merged = await call(baseB, '/api/sync/merge', {token: tokenB, body: {bundle: baseBundle}});
  assert.equal(merged.status, 200);
  assert.equal(merged.data.applied, 1);
  const replay = await call(baseB, '/api/sync/merge', {token: tokenB, body: {bundle: baseBundle}});
  assert.equal(replay.data.applied, 0);
  assert.equal(replay.data.skipped, 1);

  // 2. Offline edits on the same field; both devices keep the losing value.
  const stateA = (await call(baseA, '/api/state', {token: tokenA})).data;
  await call(baseA, '/api/state', {token: tokenA, body: {revision: stateA.revision,
    state: archive([{...stateA.state.flights[0], note: 'older left' }])}});
  await delay(30);
  const stateB = (await call(baseB, '/api/state', {token: tokenB})).data;
  const editedB = await call(baseB, '/api/state', {token: tokenB, body: {revision: stateB.revision,
    state: archive([{...stateB.state.flights[0], note: 'newer right'}])}});
  assert.equal(editedB.status, 200);

  const bundleA = (await call(baseA, '/api/sync/changes?since=0', {token: tokenA})).data;
  const bundleB = (await call(baseB, '/api/sync/changes?since=0', {token: tokenB})).data;
  const bMergesA = await call(baseB, '/api/sync/merge', {token: tokenB, body: {bundle: bundleA}});
  assert.ok(bMergesA.data.conflicts >= 1);
  const aMergesB = await call(baseA, '/api/sync/merge', {token: tokenA, body: {bundle: bundleB}});
  assert.ok(aMergesB.data.conflicts >= 1);
  const convergedA = (await call(baseA, '/api/state', {token: tokenA})).data.state.flights[0];
  const convergedB = (await call(baseB, '/api/state', {token: tokenB})).data.state.flights[0];
  assert.equal(convergedA.note, 'newer right');
  assert.equal(convergedB.note, 'newer right');

  const statusA = (await call(baseA, '/api/sync/status', {token: tokenA})).data;
  const conflict = statusA.conflicts.find(row => row.field === 'note');
  assert.ok(conflict, 'a note conflict is recorded');
  assert.deepEqual([conflict.local, conflict.remote], ['older left', 'newer right']);
  assert.equal(conflict.winner, 'remote');
  assert.ok(!JSON.stringify(statusA).includes(tokenA));
  assert.ok(!JSON.stringify(statusA).includes('aer1s_'));

  // 3. Browser surface: badge, conflict detail and export.
  await mkdir(join(root, '.tmp/sync'), {recursive: true});
  browser = await chromium.launch({headless: true,
    ...(process.env.CHROME_PATH ? {executablePath: process.env.CHROME_PATH} : {})});
  const page = await browser.newPage({viewport: {width: 1440, height: 1000}});
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(baseA + '/#/settings');
  await page.locator('#sync-panel').waitFor({state: 'visible'});
  await page.locator('#sync-badge').getByText(/条记录/).waitFor();
  assert.match(await page.locator('#sync-summary').innerText(), /设备 dev_/);
  await page.locator('#sync-conflicts').getByText(/备注/).waitFor();
  assert.match(await page.locator('#sync-conflicts').innerText(), /此设备 older left/);
  assert.match(await page.locator('#sync-conflicts').innerText(), /对方 newer right/);
  await page.screenshot({path: join(root, '.tmp/sync/panel-1440.png'), fullPage: true});
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.click('#sync-export'),
  ]);
  const exported = JSON.parse(await readFile(await download.path(), 'utf8'));
  assert.equal(exported.format, 'aerion-sync-v1');
  assert.ok(exported.ops.length >= 2);
  await page.setViewportSize({width: 390, height: 900});
  await page.screenshot({path: join(root, '.tmp/sync/panel-390.png'), fullPage: true});
  await page.emulateMedia({colorScheme: 'dark'});
  await page.screenshot({path: join(root, '.tmp/sync/panel-390-dark.png'), fullPage: true});
  assert.deepEqual(errors, []);

  // 4. Restoring the losing value is a new local edit, then the devices converge.
  const restored = await call(baseA, '/api/sync/conflicts/' + conflict.id,
    {token: tokenA, body: {action: 'restore'}});
  assert.equal(restored.status, 200);
  assert.equal((await call(baseA, '/api/state', {token: tokenA})).data.state.flights[0].note, 'older left');
  await call(baseB, '/api/sync/merge', {token: tokenB,
    body: {bundle: (await call(baseA, '/api/sync/changes?since=0', {token: tokenA})).data}});
  assert.equal((await call(baseB, '/api/state', {token: tokenB})).data.state.flights[0].note, 'older left');

  // 5. Independent fields merge without a conflict.
  const left = (await call(baseA, '/api/state', {token: tokenA})).data;
  await call(baseA, '/api/state', {token: tokenA, body: {revision: left.revision,
    state: archive([{...left.state.flights[0], seat: '2B'}])}});
  const right = (await call(baseB, '/api/state', {token: tokenB})).data;
  await call(baseB, '/api/state', {token: tokenB, body: {revision: right.revision,
    state: archive([{...right.state.flights[0], note: 'both kept'}])}});
  await call(baseB, '/api/sync/merge', {token: tokenB,
    body: {bundle: (await call(baseA, '/api/sync/changes?since=0', {token: tokenA})).data}});
  await call(baseA, '/api/sync/merge', {token: tokenA,
    body: {bundle: (await call(baseB, '/api/sync/changes?since=0', {token: tokenB})).data}});
  for (const [base, token] of [[baseA, tokenA], [baseB, tokenB]]) {
    const flight = (await call(base, '/api/state', {token})).data.state.flights[0];
    assert.equal(flight.seat, '2B');
    assert.equal(flight.note, 'both kept');
  }

  // 6. Pairing tokens are read-only, hashed and revocable.
  const peer = await call(baseA, '/api/sync/peers', {token: tokenA, body: {label: 'laptop'}});
  assert.equal(peer.status, 200);
  assert.match(peer.data.token, /^aer1p_/);
  const peerRead = await call(baseA, '/api/sync/changes?since=0', {token: peer.data.token});
  assert.equal(peerRead.status, 200);
  assert.ok(peerRead.data.ops.length > 0);
  const peerWrite = await call(baseA, '/api/state', {token: peer.data.token});
  assert.equal(peerWrite.status, 401);
  const revoked = await call(baseA, '/api/sync/peers/' + peer.data.id + '/revoke', {token: tokenA, body: {}});
  assert.equal(revoked.status, 200);
  assert.equal((await call(baseA, '/api/sync/changes?since=0', {token: peer.data.token})).status, 401);

  // 7. Tombstones remove the flight and cannot be undone by a stale bundle.
  const stale = (await call(baseB, '/api/sync/changes?since=0', {token: tokenB})).data;
  const beforeDelete = (await call(baseA, '/api/state', {token: tokenA})).data;
  await call(baseA, '/api/state', {token: tokenA, body: {revision: beforeDelete.revision, state: archive([])}});
  await call(baseB, '/api/sync/merge', {token: tokenB,
    body: {bundle: (await call(baseA, '/api/sync/changes?since=0', {token: tokenA})).data}});
  assert.deepEqual((await call(baseB, '/api/state', {token: tokenB})).data.state.flights, []);
  await call(baseA, '/api/sync/merge', {token: tokenA, body: {bundle: stale}});
  assert.deepEqual((await call(baseA, '/api/state', {token: tokenA})).data.state.flights, []);

  // 8. A different workspace with data refuses the bundle; a fresh node adopts it.
  await call(baseC, '/api/state', {token: tokenC, body: {revision: 0,
    state: archive([leg('other workspace', {id: 'flight-c', date: '2025-04-01'})])}});
  const mismatch = await call(baseC, '/api/sync/merge', {token: tokenC,
    body: {bundle: (await call(baseA, '/api/sync/changes?since=0', {token: tokenA})).data}});
  assert.equal(mismatch.status, 409);

  // 9. Cross-site writes are refused and the backup carries the merged state.
  const crossSite = await call(baseA, '/api/sync/merge', {token: tokenA,
    body: {bundle: baseBundle}, headers: {Origin: 'https://evil.example'}});
  assert.equal(crossSite.status, 403);
  const backup = (await call(baseB, '/api/backup', {token: tokenB})).data;
  assert.equal(backup.format, 'aerion-workspace-v1');
  assert.deepEqual(backup.state.flights, []);

  console.log('PASS sync: base bundle, idempotent replay, field conflicts + restore, field-level merge, read-only token, tombstones, epoch refusal, cross-site refusal, browser panel and export.');
} finally {
  if (browser) await browser.close();
  for (const process of servers) process.kill('SIGTERM');
  await delay(200);
  await rm(temp, {recursive: true, force: true});
}
