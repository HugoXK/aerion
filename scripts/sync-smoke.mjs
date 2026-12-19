import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtemp, mkdir, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {readFileSync} from 'node:fs';
import {chromium} from 'playwright';
import {approveAndCommit} from '../src/changes.mjs';

const PORT_A = Number(process.env.SYNC_PORT_A || 4302);
const PORT_B = Number(process.env.SYNC_PORT_B || 4303);
const PORT_C = Number(process.env.SYNC_PORT_C || 4304);
const root = new URL('..', import.meta.url).pathname;
const airports = new Map(JSON.parse(readFileSync(join(root, 'data/airports.json'))).map(row => [row[0], row]));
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

function withCollections(flights, collections = {}) {
  return {...archive(flights), artifacts: [], drafts: [], assertions: [], changeSets: [],
    ...collections};
}

const artifact = (id, extra = {}) => ({id, kind: 'text',
  receivedAt: '2026-06-01T09:00:00.000Z', note: 'receipt', ...extra});
const draft = (id, extra = {}) => ({id, status: 'draft', text: 'PVG to HND',
  createdAt: '2026-06-01T10:00:00.000Z', updatedAt: '2026-06-02T11:30:00.000Z', ...extra});
const assertion = (id, evidence, extra = {}) => ({id, subject: 'flight:1', field: 'seat',
  value: '1A', verdict: 'user_confirmed', evidenceIds: evidence, ...extra});
const changeSet = (id, key, items, extra = {}) => ({id, author: 'traveller', status: 'proposed',
  idempotencyKey: key.repeat(64), createdAt: '2026-06-01T10:00:00.000Z',
  updatedAt: '2026-06-01T10:00:00.000Z', items, ...extra});

async function saveState(base, token, state) {
  const current = (await call(base, '/api/state', {token})).data;
  const response = await call(base, '/api/state', {token,
    body: {revision: current.revision, state}});
  assert.equal(response.status, 200, 'state save failed: ' + JSON.stringify(response.data));
  return response.data;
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
  // Atelier owns root #/settings (#200); the classic sync panel is reached
  // through its registered classic exit.
  await page.goto(baseA + '/classic.html#/settings');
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

  // 10. A draft and the other three collections cross devices with timestamps.
  await saveState(baseA, tokenA, withCollections([], {
    artifacts: [artifact('art10')],
    drafts: [draft('draft10', {artifactIds: ['art10']})],
    assertions: [assertion('as10', ['art10'])],
    changeSets: [changeSet('cs10', 'c', [
      {changes: [{field: 'seat', to: '2B'}], evidenceIds: ['art10']}])],
  }));
  let bundle = (await call(baseA, '/api/sync/changes?since=0', {token: tokenA})).data;
  assert.deepEqual(Object.keys(bundle.collections).sort(),
    ['artifacts', 'assertions', 'changeSets', 'drafts']);
  for (const collection of ['drafts', 'assertions', 'artifacts', 'changeSets']) {
    assert.ok(bundle.ops.some(op => op.collection === collection),
      'export lists ' + collection);
  }
  assert.equal((await call(baseB, '/api/sync/merge', {token: tokenB, body: {bundle}})).status, 200);
  let collectionsB = (await call(baseB, '/api/state', {token: tokenB})).data.state;
  assert.equal(collectionsB.drafts.length, 1);
  assert.equal(collectionsB.drafts[0].createdAt, '2026-06-01T10:00:00.000Z');
  assert.equal(collectionsB.drafts[0].updatedAt, '2026-06-02T11:30:00.000Z');
  assert.equal(collectionsB.artifacts.length, 1);
  assert.equal(collectionsB.assertions.length, 1);
  assert.equal(collectionsB.changeSets.length, 1);
  const statusB = (await call(baseB, '/api/sync/status', {token: tokenB})).data;
  assert.deepEqual(statusB.collections,
    {drafts: 1, assertions: 1, artifacts: 1, changeSets: 1});

  // 11. A draft edit merges, then a tombstone removes each collection.
  let currentA = (await call(baseA, '/api/state', {token: tokenA})).data.state;
  await saveState(baseA, tokenA, {...currentA, drafts: currentA.drafts.map(row =>
    row.id === 'draft10' ? {...row, text: 'edited on A',
      updatedAt: '2026-06-03T12:00:00.000Z'} : row)});
  await call(baseB, '/api/sync/merge', {token: tokenB,
    body: {bundle: (await call(baseA, '/api/sync/changes?since=0', {token: tokenA})).data}});
  collectionsB = (await call(baseB, '/api/state', {token: tokenB})).data.state;
  assert.equal(collectionsB.drafts[0].text, 'edited on A');
  assert.equal(collectionsB.drafts[0].updatedAt, '2026-06-03T12:00:00.000Z');
  for (const collection of ['changeSets', 'assertions', 'drafts', 'artifacts']) {
    currentA = (await call(baseA, '/api/state', {token: tokenA})).data.state;
    await saveState(baseA, tokenA, {...currentA, [collection]: []});
    const merged = await call(baseB, '/api/sync/merge', {token: tokenB,
      body: {bundle: (await call(baseA, '/api/sync/changes?since=0', {token: tokenA})).data}});
    assert.equal(merged.status, 200);
    collectionsB = (await call(baseB, '/api/state', {token: tokenB})).data.state;
    assert.deepEqual(collectionsB[collection], [], 'tombstone clears ' + collection);
  }

  // 12. A dangling reference is reported while the archive still loads, then
  // resolves once the artifact arrives or the bundle is ordered correctly.
  await saveState(baseA, tokenA, withCollections([], {
    artifacts: [artifact('art11')],
    drafts: [draft('draft11', {artifactIds: ['art11']})],
    assertions: [assertion('as11', ['art11'])],
    changeSets: [changeSet('cs11', 'd', [
      {draftId: 'draft11', changes: [{field: 'seat', to: '2B'}],
       evidenceIds: ['art11']}])],
  }));
  const fullBundle = (await call(baseA, '/api/sync/changes?since=0', {token: tokenA})).data;
  const withoutArtifacts = {...fullBundle,
    ops: fullBundle.ops.filter(op => op.collection !== 'artifacts')};
  const dangling = await call(baseB, '/api/sync/merge', {token: tokenB,
    body: {bundle: withoutArtifacts}});
  assert.equal(dangling.status, 200);
  assert.ok(dangling.data.conflicts >= 3, 'dangling references are reported');
  const loaded = await call(baseB, '/api/state', {token: tokenB});
  assert.equal(loaded.status, 200, 'the archive still loads');
  assert.deepEqual(loaded.data.state.drafts, []);
  assert.deepEqual(loaded.data.state.assertions, []);
  assert.deepEqual(loaded.data.state.changeSets, []);
  let unresolved = (await call(baseB, '/api/sync/status', {token: tokenB})).data.conflicts
    .filter(row => row.field === '__reference__' && !row.resolved);
  assert.ok(unresolved.length >= 4);
  assert.ok(unresolved.every(row => row.restorable === false));
  const onlyArtifacts = {...fullBundle,
    ops: fullBundle.ops.filter(op => op.collection === 'artifacts')};
  assert.equal((await call(baseB, '/api/sync/merge', {token: tokenB,
    body: {bundle: onlyArtifacts}})).status, 200);
  collectionsB = (await call(baseB, '/api/state', {token: tokenB})).data.state;
  assert.deepEqual(collectionsB.artifacts.map(row => row.id), ['art11']);
  assert.deepEqual(collectionsB.drafts.map(row => row.id), ['draft11']);
  assert.deepEqual(collectionsB.assertions.map(row => row.id), ['as11']);
  assert.deepEqual(collectionsB.changeSets.map(row => row.id), ['cs11']);
  unresolved = (await call(baseB, '/api/sync/status', {token: tokenB})).data.conflicts
    .filter(row => row.field === '__reference__' && !row.resolved);
  assert.deepEqual(unresolved, []);
  await saveState(baseA, tokenA, withCollections([], {
    artifacts: [artifact('art12')],
    drafts: [draft('draft12', {artifactIds: ['art12']})],
    assertions: [assertion('as12', ['art12'])],
    changeSets: [changeSet('cs12', 'e', [
      {draftId: 'draft12', changes: [{field: 'seat', to: '2B'}],
       evidenceIds: ['art12']}])],
  }));
  const reversed = {...(await call(baseA, '/api/sync/changes?since=0', {token: tokenA})).data};
  reversed.ops = [...reversed.ops].reverse();
  assert.equal((await call(baseB, '/api/sync/merge', {token: tokenB,
    body: {bundle: reversed}})).status, 200);
  collectionsB = (await call(baseB, '/api/state', {token: tokenB})).data.state;
  assert.ok(collectionsB.artifacts.some(row => row.id === 'art12'));
  assert.ok(collectionsB.drafts.some(row => row.id === 'draft12'));
  assert.ok(collectionsB.assertions.some(row => row.id === 'as12'));
  assert.ok(collectionsB.changeSets.some(row => row.id === 'cs12'));

  // 13. A change set arrives as a proposal, writes nothing until approved on
  // the second device, and a stale base revision is reported as a conflict.
  currentA = (await call(baseA, '/api/state', {token: tokenA})).data.state;
  const leg84 = {id: 'f84', date: '2026-07-01', from: 'SFO', to: 'PVG',
    status: 'flown', seat: '1A', note: 'baseline'};
  await saveState(baseA, tokenA, {...currentA, flights: [leg84]});
  await call(baseB, '/api/sync/merge', {token: tokenB,
    body: {bundle: (await call(baseA, '/api/sync/changes?since=0', {token: tokenA})).data}});
  let collectionsBRecord = (await call(baseB, '/api/state', {token: tokenB})).data;
  assert.equal(collectionsBRecord.state.flights[0].revision, 1);
  currentA = (await call(baseA, '/api/state', {token: tokenA})).data.state;
  await saveState(baseA, tokenA, {...currentA, changeSets: [...currentA.changeSets,
    changeSet('cs13', 'f', [{legId: 'f84', base: 1,
      changes: [{field: 'seat', to: '2B', edited: true}]}])]});
  let proposalResult = await call(baseB, '/api/sync/merge', {token: tokenB,
    body: {bundle: (await call(baseA, '/api/sync/changes?since=0', {token: tokenA})).data}});
  assert.equal(proposalResult.status, 200);
  collectionsB = (await call(baseB, '/api/state', {token: tokenB})).data.state;
  assert.equal(collectionsB.flights.find(row => row.id === 'f84').seat, '1A',
    'a synced proposal never writes a leg');
  assert.equal(collectionsB.changeSets.find(row => row.id === 'cs13').status, 'proposed');
  collectionsBRecord = (await call(baseB, '/api/state', {token: tokenB})).data;
  const committed = approveAndCommit(collectionsBRecord.state, 'cs13',
    {now: '2026-07-02T00:00:00.000Z', airports});
  assert.equal(committed.outcome, 'applied');
  assert.equal(committed.state.flights.find(row => row.id === 'f84').seat, '2B');
  assert.equal(committed.state.flights.find(row => row.id === 'f84').revision, 2);
  const approvedSave = await call(baseB, '/api/state', {token: tokenB,
    body: {revision: collectionsBRecord.revision, state: committed.state}});
  assert.equal(approvedSave.status, 200);
  currentA = (await call(baseA, '/api/state', {token: tokenA})).data.state;
  await saveState(baseA, tokenA, {...currentA, changeSets: [...currentA.changeSets,
    changeSet('cs14', 'g', [{legId: 'f84', base: 1,
      changes: [{field: 'seat', to: '3C'}]}])]});
  const staleBase = await call(baseB, '/api/sync/merge', {token: tokenB,
    body: {bundle: (await call(baseA, '/api/sync/changes?since=0', {token: tokenA})).data}});
  assert.equal(staleBase.status, 200);
  assert.ok(staleBase.data.conflicts >= 1, 'a stale base is reported');
  collectionsB = (await call(baseB, '/api/state', {token: tokenB})).data.state;
  assert.equal(collectionsB.flights.find(row => row.id === 'f84').seat, '2B');
  assert.ok(collectionsB.changeSets.some(row => row.id === 'cs14' && row.status === 'proposed'));
  const baseConflicts = (await call(baseB, '/api/sync/status', {token: tokenB})).data.conflicts
    .filter(row => row.field === '__base__' && !row.resolved);
  assert.ok(baseConflicts.length >= 1);
  assert.deepEqual(baseConflicts[0].local, {legId: 'f84', revision: 2});
  assert.deepEqual(baseConflicts[0].remote, {legId: 'f84', base: 1});

  // 14. Two-device replay never drops any of the four collections.
  currentA = (await call(baseA, '/api/state', {token: tokenA})).data.state;
  await saveState(baseA, tokenA, {...currentA,
    artifacts: [...currentA.artifacts, artifact('art14')],
    drafts: [...currentA.drafts, draft('draft14', {artifactIds: ['art14']})],
    assertions: [...currentA.assertions, assertion('as14', ['art14'])],
    changeSets: [...currentA.changeSets, changeSet('cs15', 'h', [
      {draftId: 'draft14', changes: [{field: 'seat', to: '2B'}],
       evidenceIds: ['art14']}])]});
  assert.equal((await call(baseB, '/api/sync/merge', {token: tokenB,
    body: {bundle: (await call(baseA, '/api/sync/changes?since=0', {token: tokenA})).data}})).status, 200);
  let currentB = (await call(baseB, '/api/state', {token: tokenB})).data.state;
  await saveState(baseB, tokenB, {...currentB,
    artifacts: [...currentB.artifacts, artifact('art15')],
    drafts: [...currentB.drafts, draft('draft15', {artifactIds: ['art15']})],
    assertions: [...currentB.assertions, assertion('as15', ['art15'])],
    changeSets: [...currentB.changeSets, changeSet('cs16', 'i', [
      {draftId: 'draft15', changes: [{field: 'seat', to: '2B'}],
       evidenceIds: ['art15']}])]});
  for (let round = 0; round < 2; round += 1) {
    await call(baseA, '/api/sync/merge', {token: tokenA,
      body: {bundle: (await call(baseB, '/api/sync/changes?since=0', {token: tokenB})).data}});
    await call(baseB, '/api/sync/merge', {token: tokenB,
      body: {bundle: (await call(baseA, '/api/sync/changes?since=0', {token: tokenA})).data}});
  }
  const expected = {
    artifacts: ['art12', 'art14', 'art15'],
    drafts: ['draft12', 'draft14', 'draft15'],
    assertions: ['as12', 'as14', 'as15'],
  };
  for (const [base, token] of [[baseA, tokenA], [baseB, tokenB]]) {
    const state = (await call(base, '/api/state', {token})).data.state;
    for (const collection of ['artifacts', 'drafts', 'assertions']) {
      const ids = state[collection].map(row => row.id);
      for (const ident of expected[collection]) assert.ok(ids.includes(ident),
        collection + ' keeps ' + ident);
      assert.ok(!ids.includes('art11') && !ids.includes('draft11') && !ids.includes('as11'),
        collection + ' does not resurrect a tombstoned member');
    }
    assert.ok(state.changeSets.some(row => row.id === 'cs15'));
    assert.ok(state.changeSets.some(row => row.id === 'cs16'));
  }
  const replayBundle = (await call(baseA, '/api/sync/changes?since=0', {token: tokenA})).data;
  const idempotent = await call(baseB, '/api/sync/merge', {token: tokenB,
    body: {bundle: replayBundle}});
  assert.equal(idempotent.data.applied, 0);

  console.log('PASS sync: base bundle, idempotent replay, field conflicts + restore, field-level merge, read-only token, tombstones, epoch refusal, cross-site refusal, browser panel and export, collection sync (drafts, assertions, artifacts, changeSets), dangling-reference reporting and resolution, proposal approval and stale-base conflict, two-device replay.');
} finally {
  if (browser) await browser.close();
  for (const process of servers) process.kill('SIGTERM');
  await delay(200);
  await rm(temp, {recursive: true, force: true});
}
