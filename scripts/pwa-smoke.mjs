import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdir, mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {createServer} from 'node:net';
import {chromium} from 'playwright';

const PORT = Number(process.env.PWA_PORT || 4321);
const root = new URL('..', import.meta.url).pathname;
const temp = await mkdtemp(join(tmpdir(), 'aerion-pwa-'));
const server = spawn('python3', ['server/service.py', '--port', String(PORT),
  '--db', join(temp, 'workspace.db')], {cwd: root, stdio: 'ignore'});
let hostedServer, staticServer;
const base = 'http://127.0.0.1:' + PORT;
async function freePort() {
  const probe = createServer();
  await new Promise((resolve, reject) => {
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', resolve);
  });
  const {port} = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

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
  await page.goto(base + '/classic.html#/ledger');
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
  const context = await browser.newContext({locale: 'zh-CN', viewport: {width: 1440, height: 1000}});
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));

  await page.goto(base + '/classic.html', {waitUntil: 'load'});
  await page.waitForFunction(() => window.aerionService === true);

  // 1. The shell is installable: manifest, icons, display mode, shortcuts.
  const manifest = await page.evaluate(async () => {
    const response = await fetch('/manifest.webmanifest');
    return {type: response.headers.get('content-type'), body: await response.json()};
  });
  assert.match(manifest.type, /application\/manifest\+json/);
  assert.equal(manifest.body.name, 'Aerion · Atelier');
  assert.equal(manifest.body.start_url, '/');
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

  // 4. Offline reload serves the cached Atelier shell, which reads the same
  // single-user mirror read-only and marks it stale; classic still has its own
  // offline mirror fallback for a classic-entry cache.
  await context.setOffline(true);
  await page.goto(base + '/', {waitUntil: 'load'});
  await page.locator('#archive-banner:not([hidden])').waitFor();
  await page.locator('.lounge').waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.dataset.stale), 'true');
  assert.equal(await page.evaluate(() => document.documentElement.dataset.archiveMode), 'mirror');
  assert.deepEqual(await page.evaluate(() => window.aerionCapabilities),
    {edits: false, research: false, attachments: false, sync: false});
  assert.match(await page.locator('#archive-banner').innerText(), /(离线只读|Offline read-only)/);
  const nextCached = await page.evaluate(async () => ({
    html: Boolean(await caches.match('/next.html')),
    main: Boolean(await caches.match('/next/main.mjs')),
    css: Boolean(await caches.match('/next/shell.css')),
  }));
  assert.deepEqual(nextCached, {html: true, main: true, css: true}, 'the Atelier shell is cached for offline recovery');
  await page.evaluate(() => { location.hash = '#/flights'; });
  await page.locator('#view .row').filter({hasText: 'PVG'}).first().waitFor();
  const draftDialog = page.locator('dialog.leg-editor');
  const draftField = key => draftDialog.locator('[name=' + key + ']');
  await page.getByRole('button', {name:'新建离线草稿'}).click();
  assert.equal(await draftDialog.getByRole('button',{name:'保存航班',exact:true}).count(),0);
  await draftDialog.locator('.route-shortcuts summary').click();
  await draftDialog.getByRole('button', { name: '从 SZX 继续出发' }).click();
  assert.equal(await draftField('from').inputValue(), 'SZX');
  assert.equal(await draftField('to').inputValue(), '');
  await draftDialog.locator('.flight-extras summary').click();
  for (const [key,value] of Object.entries({date:'2026-02-05',to:'SIN',flightNumber:'SQ1',seat:'8C'}))
    await draftField(key).fill(value);
  await draftDialog.getByRole('button',{name:'存为本机草稿'}).click();
  const resume = page.getByRole('button',{name:'继续填写'});
  await resume.waitFor();
  await page.reload({waitUntil:'load'});
  await resume.click();
  assert.equal(await draftField('seat').inputValue(),'8C');
  await draftDialog.getByRole('button',{name:'关闭',exact:true}).click();
  await page.evaluate(() => { location.hash = '#/capture'; });
  await page.getByText(/(离线只读|Offline read-only)/).first().waitFor();
  assert.equal(await page.getByRole('textbox', {name: /(待解析行程|Trip text)/}).count(), 0,
    'offline mirror never offers an editable capture form');
  await page.reload({waitUntil: 'load'});
  await page.locator('#archive-banner:not([hidden])').waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.dataset.archiveMode), 'mirror');
  await page.goto(base + '/classic.html#/ledger');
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
  // The lazily loaded workspace tools and dimensions chain must still come from the shell cache offline.
  const shellModules = await page.evaluate(async () => {
    const names = ['/next/workspace-tools.mjs', '/domain/memory.mjs', '/domain/dimensions.mjs', '/domain/temporal.mjs', '/temporal-data.mjs'];
    const cached = {};
    for (const name of names) cached[name] = Boolean(await caches.match(name));
    return cached;
  });
  assert.deepEqual(Object.values(shellModules), [true, true, true, true, true], JSON.stringify(shellModules));
  const offlineDimensions = await page.evaluate(async () => {
    const mod = await import('/discovery.mjs');
    return (await mod.dimensions([], {})).dimensions.length;
  });
  assert.equal(offlineDimensions, 10, 'dimensions load offline from the shell cache');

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

  await page.goto(base + '/#/flights');
  await resume.click();
  assert.equal(await draftField('flightNumber').inputValue(),'SQ1');
  assert.equal(await draftField('status').inputValue(),'unknown');
  await draftDialog.getByRole('button',{name:'保存航班',exact:true}).click();
  await page.getByText('航段已保存。',{exact:true}).waitFor();
  await page.reload({waitUntil:'load'});
  await page.locator('#view .row').filter({hasText:'SQ1'}).first().waitFor();
  assert.equal(await resume.count(),0);
  const saved = await page.evaluate(async () => {
    const {draftInbox} = await import('/next/flight-drafts.mjs');
    return (await draftInbox('local-single-user',{}).list()).length;
  });
  assert.equal(saved,0);

  // 5b. Fresh static browser archive: offline edits persist in the allowed
  // mode; corrupt JSON keeps the damaged bytes, exports them and restores the
  // previous copy only after confirmation. This uses a real static host (the
  // same serve.mjs that renders the built shell) so no node is present.
  const staticPort = await freePort();
  const staticBase = 'http://127.0.0.1:' + staticPort;
  staticServer = spawn(process.execPath, ['scripts/serve.mjs'], {
    cwd: root, env: {...process.env, PORT: String(staticPort)}, stdio: 'ignore',
  });
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(staticBase + '/index.html')).ok) break; } catch {}
    await delay(100);
  }
  const staticContext = await browser.newContext({viewport: {width: 1440, height: 1000}, locale: 'zh-CN'});
  const staticPage = await staticContext.newPage();
  const staticErrors = [];
  staticPage.on('pageerror', error => staticErrors.push(error.message));
  staticPage.on('dialog', dialog => dialog.accept());
  await staticPage.goto(staticBase + '/', {waitUntil: 'load'});
  await staticPage.locator('.lounge').waitFor();
  await staticPage.waitForFunction(() => window.aerionCapabilities?.edits === true);
  assert.deepEqual(await staticPage.evaluate(() => window.aerionCapabilities),
    {edits: true, research: false, attachments: true, sync: false});
  await staticPage.evaluate(() => navigator.serviceWorker.ready.then(() => true));
  await staticPage.reload({waitUntil: 'load'});
  await staticPage.waitForFunction(() => navigator.serviceWorker.controller !== null);
  await staticPage.locator('.lounge').waitFor();
  const shortcut = await staticContext.newPage();
  await shortcut.goto(staticBase + "/#/add");
  const editor = shortcut.locator("dialog.leg-editor");
  await editor.waitFor({timeout: 8000});
  assert.equal(await editor.locator('[name=seat]').isVisible(), false);
  assert.equal(await editor.locator("[name=status]").inputValue(), "unknown");
  await shortcut.close();
  await staticContext.setOffline(true);
  await staticPage.reload({waitUntil: 'load'});
  await staticPage.locator('.lounge').waitFor();
  assert.equal(await staticPage.evaluate(() => document.documentElement.dataset.archiveMode), 'static');
  assert.equal(await staticPage.evaluate(() => navigator.onLine), false);
  // A real offline navigation POST must land in the native review form.
  const shareMarker = 'PWA_SHARE_110 <script>throw Error(110)</script>';
  const beforeShare = await staticPage.evaluate(() => localStorage.getItem('aerion.v1'));
  await Promise.all([staticPage.waitForNavigation({waitUntil:'load'}), staticPage.evaluate(value => {
    const form = document.createElement('form'), field = document.createElement('input');
    form.method = 'POST';
    form.action = '/share';
    field.name = 'text';
    field.value = value;
    form.append(field);
    document.body.append(form);
    form.submit();
  }, shareMarker)]);
  const sharedBox = staticPage.getByRole('textbox', {name: '待解析行程'});
  await sharedBox.waitFor();
  await staticPage.waitForFunction(value => Array.from(document.querySelectorAll('textarea')).some(t => t.value === value), shareMarker);
  assert.equal(await sharedBox.inputValue(), shareMarker);
  assert.equal(staticPage.url(), staticBase + '/next.html#/capture');
  assert.equal(await staticPage.evaluate(() => localStorage.getItem('aerion.v1')), beforeShare);
  assert.equal(await staticPage.evaluate(async () => Boolean(await caches.match('/share'))), false);
  const addStaticFlight = async (text, expected) => {
    await staticPage.evaluate(() => { location.hash = '#/capture'; });
    const box = staticPage.getByRole('textbox', {name: '待解析行程'});
    await box.waitFor();
    await box.fill(text);
    await staticPage.getByRole('button', {name: '解析预览'}).click();
    await staticPage.getByRole('button', {name: '保存草稿与待审批提案'}).click();
    await staticPage.getByRole('button', {name: '批准并写入'}).click();
    await staticPage.waitForFunction(
      (marker) => {
        try {
          const state = JSON.parse(localStorage.getItem('aerion.v1') || 'null');
          return Boolean(state?.flights?.some((f) => f.date === marker));
        } catch {
          return false;
        }
      }, expected);
  };
  await addStaticFlight('2024-03-01 PVG → HKG MU501', '2024-03-01');
  await addStaticFlight('2024-04-02 HKG → PVG MU502', '2024-04-02');
  assert.ok(await staticPage.evaluate(() => localStorage.getItem('aerion.v1.previous')));
  await staticPage.evaluate(() => { location.hash = '#/flights'; });
  await staticPage.locator('#view .row').filter({hasText: 'PVG → HKG'}).first().waitFor();
  await staticPage.reload({waitUntil: 'load'});
  await staticPage.locator('#view .row').filter({hasText: 'PVG → HKG'}).first().waitFor();
  assert.match(await staticPage.evaluate(() => localStorage.getItem('aerion.v1')), /2024-04-02/,
    'a static offline edit survives reload in the browser archive');
  // Corrupt the current archive; the damaged original must stay in place until
  // the traveller chooses recovery, and the recovery panel must offer export
  // and previous-copy restore without falling back to blank data.
  await staticPage.evaluate(() => localStorage.setItem('aerion.v1', '{broken'));
  await staticPage.reload({waitUntil: 'load'});
  await staticPage.locator('#recovery:not([hidden])').waitFor();
  assert.equal(await staticPage.locator('#recovery-heading').innerText(), '档案恢复');
  assert.equal(await staticPage.evaluate(() => document.documentElement.dataset.archiveMode), 'recovery-corrupt');
  assert.equal(await staticPage.evaluate(() => document.documentElement.dataset.recovery), 'true');
  assert.equal(await staticPage.evaluate(() => localStorage.getItem('aerion.v1')), '{broken');
  assert.equal(await staticPage.locator('#view').isVisible(), false);
  assert.equal(await staticPage.locator('#archive-banner').isVisible(), false);
  const [download] = await Promise.all([
    staticPage.waitForEvent('download'),
    staticPage.getByRole('button', {name: '下载原始数据'}).click(),
  ]);
  assert.equal(download.suggestedFilename(), 'aerion-recovery-original.private.json');
  assert.equal(await readFile(await download.path(), 'utf8'), '{broken');
  await staticPage.getByText('原始数据已下载').waitFor();
  assert.equal(await staticPage.evaluate(() => localStorage.getItem('aerion.v1')), '{broken',
    'exporting the damaged original never replaces it');
  const restored = staticPage.waitForEvent('load');
  await staticPage.getByRole('button', {name: '恢复上一份存档'}).click();
  await restored;
  await staticPage.locator('#recovery').waitFor({state: 'hidden'});
  assert.equal(await staticPage.locator('#recovery').isVisible(), false);
  await staticPage.evaluate(() => { location.hash = '#/flights'; });
  await staticPage.locator('#view .row').filter({hasText: 'PVG → HKG'}).first().waitFor();
  assert.equal(await staticPage.evaluate(() => localStorage.getItem('aerion.v1.recovery-original')), '{broken',
    'the damaged original is preserved before the previous copy replaces it');
  const restoredState = JSON.parse(await staticPage.evaluate(() => localStorage.getItem('aerion.v1')));
  assert.deepEqual(restoredState.flights.map((f) => f.date), ['2024-03-01'],
    'recovery restores the previous copy, not the damaged latest bytes');
  assert.deepEqual(staticErrors, []);
  await staticContext.close();
  staticServer.kill('SIGTERM');

  // 6. A published profile is signed and revocable, so the worker must never
  // answer it from the shell cache: a cached copy would keep showing a snapshot
  // the traveller has already withdrawn.
  await page.goto(base + '/classic.html#/profile');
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

  // 8. Self-hosted Web Push: the node generates its own stable VAPID key, the
  // settings panel registers a subscription against that key, and the worker
  // carries a push handler. Chromium has no push service in this sandbox, so
  // only the browser's push endpoint is stubbed: every request stays on the
  // node origin and no third-party request is made.
  await context.grantPermissions(['notifications'], {origin: base});
  const pushRequests = [];
  page.on('request', request => {
    if (new URL(request.url()).origin !== base) pushRequests.push(request.url());
  });
  await page.goto(base + '/#/settings');
  const showWatches = async () => {
    await page.locator('summary').filter({ hasText: '关注与推送' }).click();
    await page.locator('#sentinel-panel').waitFor();
  };
  await showWatches();
  assert.match(await page.locator('#sentinel-panel').innerText(), /关注与推送/);
  const panel = page.locator('#sentinel-panel');
  await panel.getByLabel('机场代码').fill('JFK');
  await panel.getByRole('button', {name:'添加关注'}).click();
  await panel.getByText(/JFK/).waitFor();
  await page.reload();
  await showWatches();
  await panel.getByText(/JFK/).waitFor();
  await panel.getByRole('button', {name:'暂停', exact:true}).click();
  await panel.getByRole('button', {name:'恢复', exact:true}).click();
  await panel.getByRole('button', {name:'暂停', exact:true}).waitFor();
  await panel.getByRole('button', {name:'立即检查'}).click();
  await panel.getByText(/上次检查/).first().waitFor();
  page.once('dialog', dialog => dialog.accept());
  await panel.getByRole('button', {name:'删除关注'}).click();
  await panel.getByText(/JFK/).waitFor({state:'detached'});
  await page.evaluate(() => {
    Object.defineProperty(Notification, 'permission', {configurable: true, get: () => 'granted'});
  });
  const pushKey = await page.evaluate(async () => {
    const session = await fetch('/api/session', {cache: 'no-store'}).then(response => response.json());
    const headers = {Authorization: 'Bearer ' + session.token};
    const first = await fetch('/api/sentinel/push/key', {cache: 'no-store', headers}).then(response => response.json());
    const second = await fetch('/api/sentinel/push/key', {cache: 'no-store', headers}).then(response => response.json());
    return {same: first.publicKey === second.publicKey, algorithm: first.algorithm,
      publicKey: first.publicKey, subject: first.subject};
  });
  assert.equal(pushKey.same, true, 'the node keeps one self-generated VAPID key');
  assert.equal(pushKey.algorithm, 'ES256');
  assert.ok(pushKey.publicKey.length > 80);
  assert.match(pushKey.subject, /^https:\/\//);
  await page.evaluate(async () => {
    const generated = await crypto.subtle.generateKey({name: 'ECDH', namedCurve: 'P-256'}, true, ['deriveBits']);
    const raw = new Uint8Array(await crypto.subtle.exportKey('raw', generated.publicKey));
    const b64u = bytes => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const auth = crypto.getRandomValues(new Uint8Array(16));
    window.__pushSubscribeCalls = [];
    PushManager.prototype.subscribe = async function (options) {
      window.__pushSubscribeCalls.push({
        applicationServerKey: Array.from(new Uint8Array(options.applicationServerKey)),
        userVisibleOnly: options.userVisibleOnly,
      });
      return {
        endpoint: 'https://push.example/send/pwa-test',
        toJSON() {
          return {endpoint: this.endpoint, keys: {p256dh: b64u(raw), auth: b64u(auth)}};
        },
      };
    };
  });
  await page.locator('#sentinel-push-enable').click();
  await page.waitForFunction(() => document.querySelector('#sentinel-status')?.textContent.includes('已在本设备注册 Web Push'));
  await page.waitForFunction(() => document.querySelector('#sentinel-push-list')?.textContent.includes('失败 0 次'));
  const subscriptionState = await page.evaluate(async publicKey => {
    const call = window.__pushSubscribeCalls[0];
    const padded = publicKey.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((publicKey.length + 3) % 4);
    const expected = Uint8Array.from(atob(padded), char => char.charCodeAt(0));
    const subscriptions = await fetch('/api/sentinel/push/subscriptions', {
      cache: 'no-store',
      headers: {Authorization: 'Bearer ' + (await fetch('/api/session').then(r => r.json())).token},
    }).then(response => response.json());
    return {
      calls: window.__pushSubscribeCalls.length,
      userVisibleOnly: call?.userVisibleOnly,
      keyMatches: Boolean(call) && call.applicationServerKey.length === expected.length
        && call.applicationServerKey.every((value, index) => value === expected[index]),
      listed: subscriptions.subscriptions,
      cachedModule: Boolean(await caches.match('/sentinel-panel.mjs')),
    };
  }, pushKey.publicKey);
  assert.equal(subscriptionState.calls, 1);
  assert.equal(subscriptionState.userVisibleOnly, true);
  assert.equal(subscriptionState.keyMatches, true, 'the browser subscribes with the node-generated VAPID public key');
  assert.equal(subscriptionState.listed.length, 1);
  assert.deepEqual(Object.keys(subscriptionState.listed[0]).sort(), ['created', 'failureCount', 'id', 'lastFailureAt', 'lastSuccessAt']);
  assert.equal(subscriptionState.cachedModule, true, 'the panel is in the precached shell');
  assert.deepEqual(pushRequests, [], 'self-hosted push registration makes no third-party request');
  assert.match(worker, /addEventListener\('push'/);
  assert.match(worker, /addEventListener\('notificationclick'/);
  assert.doesNotMatch(worker, /importScripts\(/);
  await page.locator('#sentinel-panel').screenshot({path: join(root, '.tmp/pwa/sentinel-1440.png')}).catch(() => {});
  page.once('dialog', dialog => dialog.accept());
  await page.locator('#sentinel-push-list li').first().getByRole('button', {name: '移除'}).click();
  await page.waitForFunction(() => document.querySelector('#sentinel-push-list')?.textContent.includes('尚未注册'));
  assert.deepEqual(errors, []);

  // 9. The operator console is not part of the shell and is never stored: a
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
  assert.deepEqual(errors, []);

  // 10. A hosted workspace keeps artefact bytes in the tenant store on the
  // node, never in localStorage, IndexedDB or the service-worker cache. The
  // attach UI works there too: upload, verified thumbnail and reload.
  const hostedPort = PORT + 1;
  const hostedBase = 'http://127.0.0.1:' + hostedPort;
  hostedServer = spawn('python3', ['server/service.py', '--port', String(hostedPort),
    '--tenancy', '--db', join(temp, 'hosted.db')], {cwd: root, stdio: 'ignore'});
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(hostedBase + '/readyz')).ok) break; } catch {}
    await delay(100);
  }
  const claim = await fetch(hostedBase + '/api/session/claim', {
    method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({name: 'Hugo', email: 'owner@example.com', workspaceName: '主档案'}),
  });
  assert.equal(claim.status, 200, 'the hosted node claims a workspace for the browser gate');
  const setCookie = claim.headers.get('set-cookie') || '';
  const cookie = setCookie.split(';', 1)[0].split('=').slice(1).join('=');
  assert.equal(cookie.length > 0, true, 'claim returns the HttpOnly session cookie');
  const hostedContext = await browser.newContext({viewport: {width: 1440, height: 1000}});
  await hostedContext.addCookies([{name: 'aerion_session', value: cookie, url: hostedBase, httpOnly: true, sameSite: 'Strict'}]);
  const hostedPage = await hostedContext.newPage();
  const hostedErrors = [];
  hostedPage.on('pageerror', error => hostedErrors.push(error.message));
  await hostedPage.goto(hostedBase + '/classic.html', {waitUntil: 'load'});
  await hostedPage.waitForFunction(() => window.aerionService === true && window.aerionSession?.mode === 'workspace');
  await hostedPage.locator('#first-run').waitFor();
  await hostedPage.locator('.first-run-card .button[data-door=add]').click();
  await hostedPage.waitForFunction(() => document.activeElement?.name === 'date');
  const hostedForm = hostedPage.locator('#flight-form');
  for (const [k, v] of Object.entries({date: '2026-04-01', from: 'PVG', to: 'SZX', airline: 'MU', aircraft: 'A320', number: 'MU1161'})) await hostedForm.locator('[name=' + k + ']').fill(v);
  await hostedForm.getByRole('button', {name: '保存飞行'}).click();
  await hostedPage.locator('#flights .record').first().waitFor();
  await hostedPage.goto(hostedBase + '/classic.html#/ledger'); await hostedPage.locator('#flights .record').first().waitFor();
  const hostedRecord = hostedPage.locator('#flights .record').first();
  await hostedRecord.locator('details summary').click();
  const hostedPng = await readFile(join(root, 'brand/icon-192.png'));
  await hostedRecord.locator('.attach-input').setInputFiles({name: 'boarding.png', mimeType: 'image/png', buffer: hostedPng});
  await hostedRecord.locator('.attachment[data-state=ready]').waitFor({state: 'attached'});
  if (!(await hostedRecord.locator('details').evaluate(d => d.open))) await hostedRecord.locator('details summary').click();
  await hostedRecord.locator('.attachment[data-state=ready] img.attachment-thumb').waitFor();
  const hostedId = await hostedRecord.locator('.attachment').first().getAttribute('data-artifact-id');
  assert.match(hostedId, /^art_[a-f0-9]{32}$/);
  const hostedState = await hostedPage.evaluate(async () => {
    const state = window.aerionState();
    const dbs = typeof indexedDB.databases === 'function' ? await indexedDB.databases() : [];
    const cached = [];
    for (const name of await caches.keys()) {
      const cache = await caches.open(name);
      for (const request of await cache.keys()) cached.push(request.url);
    }
    const uploads = await fetch('/api/uploads', {cache: 'no-store'}).then(response => response.json());
    return {
      artifacts: state.artifacts, uploads: uploads.uploads,
      mirror: localStorage.getItem('aerion.server.mirror.v1'),
      flag: JSON.parse(localStorage.getItem('aerion.server.v1') || 'null'),
      stored: Object.values(localStorage),
      dbs: dbs.map(db => db.name), cached,
    };
  });
  assert.equal(hostedState.artifacts.length, 1);
  assert.equal(hostedState.artifacts[0].id, hostedId);
  assert.equal(hostedState.artifacts[0].retention, 'workspace');
  assert.match(hostedState.artifacts[0].origin, /^leg:.+\|image\/png$/);
  assert.equal(hostedState.uploads.some(view => view.artifact?.id === hostedId), true, 'the bytes are in the tenant upload store');
  assert.equal(hostedState.mirror, null, 'a shared workspace never mirrors its archive into browser storage');
  assert.equal(hostedState.flag.mode, 'workspace');
  const marker = hostedPng.toString('base64').slice(0, 40);
  assert.equal(hostedState.stored.some(value => String(value).includes(hostedId) || String(value).includes(marker)), false, 'hosted artefact metadata and bytes stay out of localStorage');
  assert.equal(hostedState.dbs.includes('aerion-artefacts-v1'), false, 'hosted artefact bytes never create the device IndexedDB store');
  assert.equal(hostedState.cached.some(url => url.includes('/api/uploads') || url.includes(hostedId)), false, 'hosted upload responses never enter a service-worker cache');
  await hostedPage.reload({waitUntil: 'load'});
  await hostedPage.locator('#flights .record').first().waitFor();
  await hostedPage.locator('#flights .record').first().locator('details summary').click();
  const hostedThumb = hostedPage.locator('#flights .record').first().locator('.attachment[data-artifact-id=' + hostedId + '] img.attachment-thumb');
  await hostedThumb.waitFor();
  assert.equal(await hostedThumb.evaluate(img => img.complete && img.naturalWidth > 0 ? true : new Promise(resolve => { img.onload = () => resolve(img.naturalWidth > 0); img.onerror = () => resolve(false); })), true, 'the hosted attachment still opens from the node after reload');
  // Offline reload of the Atelier shell shows the node requirement, never the
  // shared workspace archive; the workspace flag does not authorize local edits.
  await hostedPage.goto(hostedBase + '/next.html', {waitUntil: 'load'});
  await hostedPage.locator('.lounge').waitFor();
  await hostedPage.waitForFunction(() => navigator.serviceWorker.ready.then(() => true));
  await hostedPage.reload({waitUntil: 'load'});
  await hostedPage.locator('.lounge').waitFor();
  const hostedClassicDocuments = [];
  hostedPage.on('request', request => {
    if (request.resourceType() === 'document' && new URL(request.url()).pathname.endsWith('/classic.html')) {
      hostedClassicDocuments.push(request.url());
    }
  });
  await hostedContext.setOffline(true);
  await hostedPage.reload({waitUntil: 'load'});
  await hostedPage.locator('#recovery:not([hidden])').waitFor();
  assert.equal(await hostedPage.evaluate(() => document.documentElement.dataset.archiveMode), 'workspace-offline');
  assert.deepEqual(await hostedPage.evaluate(() => window.aerionCapabilities),
    {edits: false, research: false, attachments: false, sync: false});
  assert.match(await hostedPage.locator('#recovery').innerText(), /(工作区需要连接服务|needs its node)/);
  assert.equal(await hostedPage.locator('#view').isVisible(), false);
  assert.equal(await hostedPage.evaluate(() => localStorage.getItem('aerion.server.mirror.v1')), null,
    'offline workspace recovery never creates a browser mirror');
  assert.deepEqual(hostedClassicDocuments, [], 'offline recovery stays in Atelier, not a classic document request');
  await hostedContext.setOffline(false);
  await hostedPage.reload({waitUntil: 'load'});
  await hostedPage.locator('.lounge').waitFor();
  assert.equal(await hostedPage.evaluate(() => localStorage.getItem('aerion.server.mirror.v1')), null);
  assert.deepEqual(hostedErrors, []);
  await hostedContext.close();
  assert.deepEqual(errors, []);

  console.log('PASS pwa: manifest, icons, service worker shell cache (classic and Atelier), offline read-only mirror, static offline edits and corrupt-original recovery, workspace-node requirement without a mirror, API/private uploads/published documents/operator console not cached, reconnect without replay.');
} finally {
  await browser?.close();
  hostedServer?.kill('SIGTERM');
  staticServer?.kill('SIGTERM');
  server.kill('SIGTERM');
  await delay(100);
  server.kill('SIGKILL');
  hostedServer?.kill('SIGKILL');
  staticServer?.kill('SIGKILL');
  await rm(temp, {recursive: true, force: true});
}
