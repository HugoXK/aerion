import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtemp, mkdir, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {chromium} from 'playwright';
import {sealSnapshot} from '../src/profile-schema.mjs';

const PORT_A = Number(process.env.CIRCLE_PORT_A || 4312);
const PORT_B = Number(process.env.CIRCLE_PORT_B || 4313);
const root = new URL('..', import.meta.url).pathname;
const temp = await mkdtemp(join(tmpdir(), 'aerion-circle-'));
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

function leg(ident, note) {
  return {id: ident, date: '2025-03-01', from: 'SFO', to: 'PVG', status: 'flown',
    marketingCarrier: 'MU', flightNumber: 'MU588', aircraftActual: 'B77W',
    seat: '12A', registration: 'B-2022', note};
}

function snapshot(flights) {
  return sealSnapshot({
    snapshotVersion: 3,
    kind: 'aerion-public',
    generatedAt: '2026-01-01T00:00:00.000Z',
    taxonomyVersion: '2026.12.1',
    aggregates: {flights, airports: 2, airlines: 1, aircraft: 1, km: 9877},
    coverage: {airlines: {seen: 1, total: 100}, aircraft: {seen: 1, total: 100}, families: {seen: 1, total: 20}},
    airlines: [['MU', flights]],
    aircraft: [['B77W', flights]],
    revokedAt: null,
  });
}

const baseA = start('a', PORT_A);
const baseB = start('b', PORT_B);
let browser;
try {
  await Promise.all([ready(baseA), ready(baseB)]);
  const tokenA = (await call(baseA, '/api/session')).data.token;
  const tokenB = (await call(baseB, '/api/session')).data.token;
  await call(baseA, '/api/state', {token: tokenA, body: {revision: 0, state: archive([leg('a1', 'private A')])}});
  await call(baseB, '/api/state', {token: tokenB, body: {revision: 0, state: archive([leg('b1', 'private B')])}});

  // 1. Local identity and signed v4 passport.
  const unpublished = await call(baseA, '/passport.json');
  assert.equal(unpublished.status, 404, 'an unpublished passport must not be served');
  await call(baseA, '/api/circle/identity', {token: tokenA,
    body: {handle: 'northwind', displayName: 'North Wind', avatarTone: 'signal'}});
  await call(baseB, '/api/circle/identity', {token: tokenB,
    body: {handle: 'southstar', displayName: 'South Star', avatarTone: 'sky'}});
  const publishedA = await call(baseA, '/api/circle/passport/publish', {token: tokenA,
    body: {snapshot: snapshot(1)}});
  assert.equal(publishedA.status, 200, JSON.stringify(publishedA.data));
  const publishedB = await call(baseB, '/api/circle/passport/publish', {token: tokenB,
    body: {snapshot: snapshot(1)}});
  assert.equal(publishedB.status, 200, JSON.stringify(publishedB.data));
  const passportB = (await call(baseB, '/api/circle/passport', {token: tokenB})).data;
  const publicPassportB = await call(baseB, '/passport.json');
  assert.equal(publicPassportB.status, 200, JSON.stringify(publicPassportB.data));
  assert.equal(publicPassportB.data.handle, 'southstar');
  assert.ok(!JSON.stringify(publicPassportB.data).includes('private B'));
  assert.equal(passportB.handle, 'southstar');
  assert.equal(passportB.format, 'aerion-passport-v4');
  assert.equal(passportB.issuer.algorithm, 'Ed25519');
  assert.deepEqual(passportB.months, [{month: '2025-03', flights: 1, km: 9877}]);
  assert.ok(!JSON.stringify(passportB).includes('private B'));
  assert.ok(!JSON.stringify(passportB).includes('B-2022'));

  // 2. Browser shows the passport and imports the peer passport.
  await mkdir(join(root, '.tmp/circle'), {recursive: true});
  browser = await chromium.launch({headless: true,
    ...(process.env.CHROME_PATH ? {executablePath: process.env.CHROME_PATH} : {})});
  const page = await browser.newPage({viewport: {width: 1440, height: 1000}});
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('dialog', dialog => dialog.accept());
  await page.goto(baseA + '/classic.html#/circle');
  await page.locator('#circle-passport-badge').getByText('已发布').waitFor();
  await page.locator('#circle-months').getByText(/2025-03/).waitFor();
  await page.setInputFiles('#circle-import', {name: 'passport-southstar.json',
    mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(passportB))});
  await page.locator('#circle-passports').getByText('South Star').waitFor();
  const [requestDownload] = await Promise.all([
    page.waitForEvent('download'),
    page.locator('#circle-passports').getByRole('button', {name: '请求关注'}).click(),
  ]);
  const request = JSON.parse(await readFile(await requestDownload.path(), 'utf8'));
  assert.equal(request.format, 'aerion-follow-v1');
  assert.equal(request.kind, 'request');

  // 2b. The public embed page on the real node: explicit issuer confirmation first,
  // then the allow-listed profile; private ledger fields never reach the page.
  const embed = await browser.newPage({viewport: {width: 1440, height: 1000}});
  embed.on('pageerror', error => errors.push(error.message));
  await embed.goto(baseA + '/passport.html');
  await embed.locator('#passport-main[data-state=unknown_issuer]').waitFor();
  assert.equal(await embed.locator('#passport-body').isVisible(), false, 'unconfirmed issuer shows no profile');
  await embed.getByRole('button', {name: '确认并记住此密钥'}).click();
  await embed.locator('#passport-main[data-state=valid]').waitFor();
  assert.equal(await embed.locator('#passport-title').innerText(), 'North Wind');
  assert.equal(await embed.locator('#passport-handle').innerText(), '@northwind');
  assert.match(await embed.locator('#passport-body').innerText(), /2025-03/);
  const embedHtml = await embed.content();
  assert.ok(!embedHtml.includes('private A'), 'no private ledger note on the embed page');
  assert.ok(!embedHtml.includes('B-2022'), 'no registration on the embed page');
  await embed.close();

  // 3. B receives and accepts through the API, then A imports the acceptance.
  const imported = await call(baseB, '/api/circle/follows/import', {token: tokenB, body: {document: request}});
  assert.equal(imported.status, 200, JSON.stringify(imported.data));
  assert.equal(imported.data.state, 'pending');
  const accept = await call(baseB, '/api/circle/follows/' + request.fromPassport.passportId + '/accept', {token: tokenB, body: {}});
  assert.equal(accept.status, 200, JSON.stringify(accept.data));
  await page.setInputFiles('#circle-import', {name: 'follow-accept.json',
    mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(accept.data))});
  await page.locator('#circle-follow-badge').getByText(/1 个互相关注/).waitFor();
  await page.locator('#circle-follows').getByText(/已互相关注/).waitFor();

  // 4. B shares one selected leg; A imports it and sees a twin, not the ledger.
  const stateB = (await call(baseB, '/api/state', {token: tokenB})).data;
  const beforeA = (await call(baseA, '/api/state', {token: tokenA})).data;
  await call(baseB, '/api/circle/trips', {token: tokenB,
    body: {flightId: stateB.state.flights[0].id, title: 'Pacific morning', body: 'Clear sky all the way.'}});
  const share = (await call(baseB, '/api/circle/shares', {token: tokenB,
    body: {flightIds: [stateB.state.flights[0].id]}})).data;
  assert.equal(share.format, 'aerion-logbook-v1');
  assert.ok(!JSON.stringify(share).includes('private B'));
  assert.ok(!JSON.stringify(share).includes('B-2022'));
  assert.ok(!JSON.stringify(share).includes('12A'));
  await page.setInputFiles('#circle-import', {name: 'logbook-share.json',
    mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(share))});
  await page.locator('#circle-twins').getByText('South Star').waitFor();
  await page.locator('#circle-twins').getByText(/Pacific morning/).waitFor();
  assert.ok(!(await page.locator('#circle-shares').innerText()).includes('已撤销'),
    'an imported active share must not render as revoked');
  const afterA = (await call(baseA, '/api/state', {token: tokenA})).data;
  assert.deepEqual(afterA, beforeA);
  await page.evaluate(() => { const status = document.getElementById('status'); if (status) status.textContent = ''; });
  await page.screenshot({path: join(root, '.tmp/circle/panel-1440.png'), fullPage: true});
  await page.setViewportSize({width: 390, height: 900});
  await page.screenshot({path: join(root, '.tmp/circle/panel-390.png'), fullPage: true});
  await page.emulateMedia({colorScheme: 'dark'});
  await page.screenshot({path: join(root, '.tmp/circle/panel-390-dark.png'), fullPage: true});
  assert.deepEqual(errors, []);

  // 5. Revocation is rejected and invalidates the follow.
  const revoked = (await call(baseB, '/api/circle/passport/revoke', {token: tokenB, body: {}})).data;
  const rejected = await call(baseA, '/api/circle/passports/import', {token: tokenA, body: {document: revoked.passport}});
  assert.equal(rejected.status, 410, JSON.stringify(rejected.data));
  const statusA = (await call(baseA, '/api/circle/status', {token: tokenA})).data;
  assert.equal(statusA.follows.find(row => row.direction === 'out').state, 'revoked');
  const revokedEmbed = await browser.newPage({viewport: {width: 1440, height: 1000}});
  revokedEmbed.on('pageerror', error => errors.push(error.message));
  await revokedEmbed.goto(baseB + '/passport.html');
  await revokedEmbed.locator('#passport-main[data-state=revoked_passport]').waitFor();
  assert.equal(await revokedEmbed.locator('#passport-body').isVisible(), false, 'a revoked passport renders no profile');
  await revokedEmbed.close();

  // 6. Blocking hides comparisons; reports stay in the local queue.
  const report = await call(baseA, '/api/circle/reports', {token: tokenA,
    body: {peerId: passportB.passportId, reason: 'spam', detail: 'example report'}});
  assert.equal(report.status, 200, JSON.stringify(report.data));
  const moderation = await call(baseA, '/api/circle/moderation', {token: tokenA});
  assert.equal(moderation.data.open, 1);
  const removed = await call(baseA, '/api/circle/moderation/' + report.data.id, {token: tokenA, body: {action: 'remove'}});
  assert.equal(removed.data.status, 'removed');
  const blocked = (await call(baseA, '/api/circle/status', {token: tokenA})).data;
  assert.equal(blocked.counts.blocks, 1);

  console.log('PASS circle: passport, month aggregates, browser import, two-sided follow, opt-in share, twin, no ledger copy, revocation, moderation.');
} finally {
  await browser?.close();
  for (const process of servers) process.kill('SIGTERM');
  await delay(100);
  for (const process of servers) process.kill('SIGKILL');
  await rm(temp, {recursive: true, force: true});
}
