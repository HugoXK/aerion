import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdir, mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {chromium} from 'playwright';

const PORT = Number(process.env.PWA_PORT || 4321);
const root = new URL('..', import.meta.url).pathname;
const temp = await mkdtemp(join(tmpdir(), 'aerion-pwa-'));
const server = spawn('python3', ['server/service.py', '--port', String(PORT),
  '--db', join(temp, 'workspace.db')], {cwd: root, stdio: 'ignore'});
const base = 'http://127.0.0.1:' + PORT;

async function ready() {
  for (let i = 0; i < 80; i++) {
    try {
      const response = await fetch(base + '/readyz');
      if (response.ok) return;
    } catch {}
    await delay(100);
  }
  throw new Error('service did not become ready');
}

async function addFlight(page, flight, expectSaved = true) {
  await page.goto(base + '/#/ledger');
  await page.locator('#flight-form [name=date]').fill(flight.date);
  await page.locator('#flight-form [name=from]').fill(flight.from);
  await page.locator('#flight-form [name=to]').fill(flight.to);
  await page.locator('#flight-form [name=number]').fill(flight.number);
  await page.locator('#flight-form button[type=submit]').click();
  if (expectSaved) {
    await page.waitForFunction(
      expected => window.aerionState().flights.some(f => f.flightNumber === expected),
      flight.number);
  }
}

let browser;
try {
  await ready();
  browser = await chromium.launch({headless: true,
    ...(process.env.CHROME_PATH ? {executablePath: process.env.CHROME_PATH} : {})});
  const context = await browser.newContext({viewport: {width: 1440, height: 1000}});
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));

  await page.goto(base + '/', {waitUntil: 'load'});
  await page.waitForFunction(() => window.aerionService === true);

  // 1. The shell is installable: manifest, icons, display mode, shortcuts.
  const manifest = await page.evaluate(async () => {
    const response = await fetch('/manifest.webmanifest');
    return {type: response.headers.get('content-type'), body: await response.json()};
  });
  assert.match(manifest.type, /application\/manifest\+json/);
  assert.equal(manifest.body.name, 'Aerion · 飞行图鉴');
  assert.equal(manifest.body.display, 'standalone');
  assert.equal(manifest.body.scope, '/');
  assert.ok(manifest.body.icons.some(icon => icon.sizes === '192x192'));
  assert.ok(manifest.body.icons.some(icon => icon.sizes === '512x512'));
  assert.ok(manifest.body.shortcuts.length >= 2);
  const iconStatus = await page.evaluate(async () =>
    (await fetch('/brand/icon-512.png')).status);
  assert.equal(iconStatus, 200);

  // 2. The worker installs, controls the page and caches only the shell.
  await page.evaluate(() => navigator.serviceWorker.ready.then(() => true));
  await page.reload({waitUntil: 'load'});
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
  const cacheState = await page.evaluate(async () => ({
    keys: await caches.keys(),
    shell: Boolean(await caches.match('/index.html')),
    api: Boolean(await caches.match('/api/state')),
  }));
  // The cache name is the worker's own VERSION, so a shell bump can never
  // leave this smoke asserting a generation that no longer ships.
  const worker = await readFile(join(root, 'src/sw.js'), 'utf8');
  const version = worker.match(/const VERSION = '([^']+)'/)?.[1];
  assert.ok(version, 'the service worker must declare a VERSION');
  assert.ok(cacheState.keys.includes(version), JSON.stringify(cacheState));
  assert.equal(cacheState.shell, true);
  assert.equal(cacheState.api, false, 'API responses must never be cached');

  // 3. A real entry is mirrored for offline reading.
  await addFlight(page, {date: '2026-01-05', from: 'PVG', to: 'SZX', number: 'MU0001'});
  await page.evaluate(() => {
    const raw = localStorage.getItem('aerion.server.mirror.v1');
    if (!raw) throw new Error('server state was not mirrored');
    if (raw.includes('"token"')) throw new Error('bearer token leaked into the mirror');
  });

  // 4. Offline reload serves the cached shell and the read-only mirror.
  await context.setOffline(true);
  await page.reload({waitUntil: 'load'});
  await page.locator('#offline-banner:not([hidden])').waitFor();
  await page.locator('#offline-text').getByText(/离线只读/).waitFor();
  await page.waitForFunction(() => window.aerionOffline === true && window.aerionService === false);
  assert.ok((await page.locator('#flights').innerText()).includes('PVG'), 'cached ledger should render');
  await mkdir(join(root, '.tmp/pwa'), {recursive: true});
  await page.screenshot({path: join(root, '.tmp/pwa/offline-1440.png'), fullPage: true});
  await page.setViewportSize({width: 390, height: 900});
  await page.screenshot({path: join(root, '.tmp/pwa/offline-390.png'), fullPage: true});
  await page.setViewportSize({width: 1440, height: 1000});
  const apiOffline = await page.evaluate(() =>
    fetch('/api/state').then(() => 'ok').catch(() => 'blocked'));
  assert.equal(apiOffline, 'blocked', 'live state must not be served from cache');

  const before = await page.evaluate(() => window.aerionState().flights.length);
  await addFlight(page, {date: '2026-02-05', from: 'SZX', to: 'SIN', number: 'SQ0001'}, false);
  await page.locator('#status').getByText(/离线只读/).waitFor();
  const after = await page.evaluate(() => window.aerionState().flights.length);
  assert.equal(after, before, 'offline writes must not mutate the mirrored archive');

  // 5. Reconnecting restores the live node and its authoritative state.
  await context.setOffline(false);
  await page.reload({waitUntil: 'load'});
  await page.waitForFunction(() => window.aerionService === true);
  assert.equal(await page.locator('#offline-banner').isVisible(), false);
  assert.equal(await page.evaluate(() => window.aerionState().flights.length), 1);

  // 6. A published profile is signed and revocable, so the worker must never
  // answer it from the shell cache: a cached copy would keep showing a snapshot
  // the traveller has already withdrawn.
  await page.goto(base + '/#/profile');
  await page.click('#publish-profile');
  await page.locator('#publish-state').getByText(/公开档案已发布/).waitFor();
  const profileState = await page.evaluate(async () => {
    const first = await fetch('/profile.json', {cache: 'no-cache'});
    const second = await fetch('/profile.json', {cache: 'no-cache'});
    return {ok: first.ok && second.ok, cached: Boolean(await caches.match('/profile.json'))};
  });
  assert.equal(profileState.ok, true, 'the node serves the published profile');
  assert.equal(profileState.cached, false, 'a published profile must never be cached by the shell worker');
  // The passport is the same kind of revocable document; this node has none
  // to fetch, so the rule itself is what is checked.
  assert.match(worker, /pathname === '\/passport\.json'/, 'a published passport must be network-only');

  // 7. Private uploads are served by the node alone: the download is an
  // authenticated attachment, and neither the metadata nor the bytes enter a
  // browser cache. The local tenant is scoped by the node, never by the URL.
  const uploadState = await page.evaluate(async () => {
    const session = await fetch('/api/session', {cache: 'no-store'}).then(response => response.json());
    const auth = {Authorization: 'Bearer ' + session.token};
    const marker = 'PWA-PRIVATE-ARTEFACT-MARKER';
    const created = await fetch('/api/uploads?kind=text&retention=workspace', {
      method: 'POST', headers: {...auth, 'Content-Type': 'text/plain'}, body: marker,
    });
    const view = await created.json();
    const id = view.artifact?.id;
    const metadata = await fetch('/api/uploads/' + id, {headers: auth});
    const content = await fetch('/api/uploads/' + id + '/content', {headers: auth});
    const cached = [];
    for (const name of await caches.keys()) {
      const cache = await caches.open(name);
      for (const request of await cache.keys()) cached.push(request.url);
    }
    return {
      statuses: [created.status, metadata.status, content.status],
      id, view, metadata: await metadata.json(), content: await content.text(),
      contentType: content.headers.get('content-type'),
      disposition: content.headers.get('content-disposition'),
      cacheControl: content.headers.get('cache-control'),
      cached, marker,
    };
  });
  assert.deepEqual(uploadState.statuses, [200, 200, 200], 'the local node serves the private upload routes');
  assert.match(uploadState.id, /^art_[a-f0-9]{32}$/);
  assert.equal(uploadState.view.artifact.bytes, Buffer.byteLength(uploadState.marker));
  assert.equal(uploadState.content, uploadState.marker);
  assert.match(uploadState.contentType, /^text\/plain/);
  assert.match(uploadState.disposition, /^attachment; filename="art_[a-f0-9]{32}"$/);
  assert.equal(uploadState.cacheControl, 'no-store');
  assert.deepEqual(Object.keys(uploadState.metadata).sort(), ['artifact', 'contentType', 'expiresAt'],
    'upload metadata carries no public URL or storage path');
  const cachedUpload = uploadState.cached.find(url =>
    url.includes('/api/uploads') || url.includes(uploadState.id) || url.includes(uploadState.marker));
  assert.equal(cachedUpload, undefined, 'private upload responses must never enter a browser cache');

  // 8. The operator console is not part of the shell and is never stored: a
  // copy in a browser cache would outlive the operator's session.
  await page.goto(base + '/admin.html', {waitUntil: 'load'});
  await page.locator('#admin-connect-panel').waitFor();
  const adminCache = await page.evaluate(async () => ({
    html: Boolean(await caches.match('/admin.html')),
    script: Boolean(await caches.match('/admin.mjs')),
    style: Boolean(await caches.match('/admin.css')),
    api: Boolean(await caches.match('/api/admin/overview')),
  }));
  assert.deepEqual(adminCache, {html: false, script: false, style: false, api: false},
    'the operator console must never reach a browser cache');
  // 8. The share target: words another app shared arrive through the worker,
  //    in the paste channel, parsed on this device and stored nowhere.
  await page.goto(base + '/', {waitUntil: 'load'});
  await page.waitForFunction(() => window.aerionService === true && navigator.serviceWorker.controller !== null);
  assert.equal((await page.evaluate(() => fetch('/manifest.webmanifest').then(r => r.json()))).shortcuts
    .find(shortcut => shortcut.name === '记录飞行').url, '/#/add', 'the shortcut opens the form');
  const flightsBefore = await page.evaluate(() => window.aerionState().flights.length);
  const shared = {
    title: '行程确认',
    text: '2026-03-01 MU5101 上海浦东国际机场 → 北京首都国际机场\n乘客 张三 预订号 ABC123',
    url: 'https://example.com/itinerary',
  };
  const share = fields => page.evaluate(values => {
    const form = document.createElement('form');
    form.method = 'POST';
    form.action = '/share';
    for (const [name, value] of Object.entries(values)) {
      const input = document.createElement('input');
      input.type = 'hidden';
      input.name = name;
      input.value = value;
      form.append(input);
    }
    document.body.append(form);
    form.submit();
  }, fields).catch(() => {});
  await Promise.all([page.waitForNavigation({waitUntil: 'load'}), share(shared)]);
  await page.waitForFunction(() => window.aerionBooted === true && location.pathname === '/' && location.hash === '#/logbook');
  assert.equal(await page.evaluate(() => document.querySelector('#ingest').open), true, 'the paste panel is open');
  assert.match(await page.locator('#ingest-text').inputValue(), /乘客 张三/, 'the words are in the box');
  await page.locator('#ingest-preview').getByText(/已遮蔽/).waitFor();
  const preview = await page.locator('#ingest-preview').innerText();
  assert.doesNotMatch(preview, /张三/, 'the preview shows the masked text, not the name');
  assert.match(preview, /日期：2026-03-01 ← “2026-03-01”/, 'and the words every field was read from');
  assert.match(preview, /营销航司：MU ← “MU”/, 'the carrier is read from the words');
  assert.match(preview, /航班号：5101 ← “5101”/, 'and so is the number');
  assert.match(preview, /出发机场：PVG ← “上海浦东国际机场”/, 'and the airport, from its full name');
  assert.match(await page.locator('#ingest-status').innerText(), /识别到 1 段/, 'the shared lines are one segment');
  assert.equal(await page.evaluate(() => window.aerionState().flights.length), flightsBefore, 'a share writes no leg');
  assert.equal(await page.evaluate(() => (window.aerionState().changeSets || []).length), 0, 'and no proposal');
  const shareCache = await page.evaluate(async needle => {
    const urls = [];
    for (const key of await caches.keys()) {
      const cache = await caches.open(key);
      for (const request of await cache.keys()) {
        urls.push(request.url);
        const stored = await cache.match(request);
        if (stored && (await stored.clone().text()).includes(needle)) return {url: request.url, body: true};
      }
    }
    return {urls};
  }, '张三');
  assert.equal(shareCache.body, undefined, 'no cache entry holds the shared words');
  assert.equal(shareCache.urls.some(url => new URL(url).pathname === '/share'), false, 'the share action is never cached');
  assert.equal(await page.evaluate(() => localStorage.getItem('aerion.server.mirror.v1').includes('张三')), false,
    'and the mirror holds no word of it');

  // A read-only member may read the page but not file a proposal: the words
  // are dropped and the page says so.
  await context.addInitScript(() => { window.aerionRole = 'viewer'; });
  await Promise.all([page.waitForNavigation({waitUntil: 'load'}), share(shared)]);
  await page.waitForFunction(() => window.aerionBooted === true && location.pathname === '/');
  await page.locator('#status').filter({hasText: '只读成员不能提交提案'}).waitFor();
  assert.equal(await page.locator('#ingest-text').inputValue(), '', 'a viewer keeps no shared words');

  assert.deepEqual(errors, []);

  console.log('PASS pwa: manifest, icons, service worker shell cache, offline read-only mirror, API, private uploads and published documents not cached, operator console not cached, reconnect, share target.');
} finally {
  await browser?.close();
  server.kill('SIGTERM');
  await delay(100);
  server.kill('SIGKILL');
  await rm(temp, {recursive: true, force: true});
}
