// Real-node test. Run from repository root after npm run build.
// Uses only an isolated temporary local-single-user SQLite database.
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
const free = createServer();
await new Promise((resolve, reject) => {
  free.once('error', reject);
  free.listen(0, '127.0.0.1', resolve);
});
const port = free.address().port;
await new Promise((resolve) => free.close(resolve));
const temp = await mkdtemp(join(tmpdir(), 'aerion-next-'));
// Do not send user data or use a configured model from the environment.
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('AERION_')));
const server = spawn(
  'python3',
  ['server/service.py', '--port', String(port), '--db', join(temp, 'workspace.db')],
  { stdio: 'inherit', env },
);
const url = 'http://127.0.0.1:' + port;
let browser;
try {
  let ready = false;
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(url + '/readyz')).ok) {
        ready = true;
        break;
      }
    } catch {}
    await delay(150);
  }
  assert.ok(ready, 'isolated node must be ready');
  browser = await chromium.launch({
    headless: true,
    ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}),
  });
  const page = await browser.newPage({
    locale: 'zh-CN',
    viewport: { width: 1440, height: 1000 },
    ...(process.env.NEXT_RECORD ? { recordVideo: { dir: '.tmp', size: { width: 1440, height: 1000 } } } : {}),
  });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('dialog', (d) => d.accept());
  for (const path of ['/#/journey', '/index.html', '/#/overview', '/?github=signed_in', '/?github=created']) {
    await page.goto(url + path);
    await page.locator('.lounge').waitFor();
    assert.equal(new URL(page.url()).search, '');
  }
  await page.goto(url + '/#/ledger');
  await page.locator('#flight-form').waitFor();
  await page.locator('a.brand').click();
  await page.locator('.lounge').waitFor();
  await page.goto(url + '/');
  await page.locator('.lounge').waitFor();
  assert.equal(await page.title(), 'Aerion · Atelier');
  await page.locator('#status').filter({ hasText: '已连接正式档案。' }).waitFor();
  // Shared, bookmarked and history-navigated Atelier fragments must reach the
  // Atelier route instead of falling through to the classic overview. The
  // classic bookmark (#/ledger) and fallback pages stay classic (checked above
  // and in the ledger form below).
  const onAtelierRoute = async (name, title) => {
    await page.locator('#nav a[aria-current="page"][href="#/' + name + '"]').waitFor();
    await page.locator('#view[aria-busy=false] > :first-child').waitFor();
    assert.equal(await page.locator('#heading').innerText(), title);
  };
  for (const [name, title] of [
    ['today', '总览'],
    ['flights', '飞行档案'],
    ['capture', '录入与复核'],
    ['favorites', '收藏夹'],
    ['sync', '同步与设备'],
  ]) {
    await page.goto(url + '/#/' + name);
    await onAtelierRoute(name, title);
    assert.equal(new URL(page.url()).pathname, '/next.html');
    assert.equal(new URL(page.url()).hash, '#/' + name);
  }
  // A shared Atelier URL and a reload stay on the same route.
  await page.goto(url + '/next.html#/flights');
  await onAtelierRoute('flights', '飞行档案');
  await page.reload();
  await onAtelierRoute('flights', '飞行档案');
  assert.equal(new URL(page.url()).pathname, '/next.html');
  assert.equal(new URL(page.url()).hash, '#/flights');
  // Back and forward across hash routes restore the route each entry names.
  await page.locator('#nav a[href="#/capture"]').click();
  await onAtelierRoute('capture', '录入与复核');
  await page.locator('#nav a[href="#/favorites"]').click();
  await onAtelierRoute('favorites', '收藏夹');
  await page.goBack();
  await onAtelierRoute('capture', '录入与复核');
  await page.goBack();
  await onAtelierRoute('flights', '飞行档案');
  await page.goForward();
  await onAtelierRoute('capture', '录入与复核');
  // #/verify is a safe bridge to the classic workbench from Atelier, and the
  // root fragment resolves to the classic page instead of a not-found page.
  await page.goto(url + '/next.html#/verify');
  const bridge = page.locator('#view a[href="./classic.html#/verify"]');
  await bridge.waitFor();
  assert.match(await page.locator('#view').innerText(), /此功能保留正式版入口/);
  assert.doesNotMatch(await page.locator('#view').innerText(), /未找到页面/);
  await bridge.click();
  await page.locator('#verify').waitFor();
  await page.locator('#verify-summary').waitFor();
  await page.goto(url + '/#/verify');
  await page.locator('#verify').waitFor();
  await page.locator('#verify-summary').waitFor();
  // Return to the Atelier home for the capture journey below.
  await page.goto(url + '/');
  await page.locator('.lounge').waitFor();
  await page.locator('#status').filter({ hasText: '已连接正式档案。' }).waitFor();
  await page.getByRole('link', { name: '录入与复核', exact: true }).click();
  await page.getByRole('textbox', { name: '待解析行程' }).fill('2024-03-01 PVG → HKG MU501');
  await page.getByRole('button', { name: '解析预览' }).click();
  await page.getByRole('button', { name: '保存草稿与待审批提案' }).click();
  await page.getByRole('button', { name: '批准并写入' }).waitFor();
  // Verify directly against the isolated node, never against client state.
  const session = await (await fetch(url + '/api/session')).json();
  const auth = { Authorization: 'Bearer ' + session.token };
  const read = async () => (await fetch(url + '/api/state', { headers: auth })).json();
  await page.getByText('查看字段来源').click();
  assert.match(await page.locator('#view details[open]').innerText(), /PVG/);
  const proposed = await read();
  assert.equal(proposed.state.flights.length, 0);
  assert.equal(proposed.state.changeSets.length, 1);
  await page.getByRole('button', { name: '批准并写入' }).click();
  await page.locator('#status').filter({ hasText: '审批结果：applied' }).waitFor();
  const committed = await read();
  assert.equal(committed.state.flights.length, 1);
  assert.ok(committed.revision > proposed.revision);
  assert.notEqual(committed.state.flights[0].experience, 'confirmed_by_traveller');
  await page.reload();
  await page.locator('#status').filter({ hasText: '已连接正式档案。' }).waitFor();
  await page.getByRole('link', { name: '飞行档案', exact: true }).click();
  await page.getByText('PVG → HKG', { exact: true }).waitFor();
  await page.locator('#nav a[href="#/explore"]').click();
  await page.getByLabel('研究目标').fill('我的宽体机探索');
  await page.getByLabel('始发机场').fill('PVG HGH');
  await page.getByRole('button', { name: '生成计划草稿' }).click();
  await page.getByRole('button', { name: '提交研究任务' }).click();
  await page.locator('.event-kind').first().waitFor();
  const jobs = await (await fetch(url + '/api/research', { headers: auth })).json();
  assert.equal(jobs.length, 1);
  const timeline = await (
    await fetch(url + '/api/research/' + jobs[0].id + '/events', { headers: auth })
  ).json();
  assert.equal(await page.locator('.event-kind').first().innerText(), timeline.events[0].kind);
  await page.locator('#nav a[href="#/today"]').click();
  const globe = page.locator('canvas');
  await globe.waitFor();
  await page.emulateMedia({ reducedMotion: 'reduce' });
  async function choose(tab, key, value) {
    await tab.locator('#' + key + '-trigger').click();
    await tab.locator('#' + key + '-choices button[data-value="' + value + '"]').click();
    await tab.locator('#' + key + '-choices').waitFor({state:'hidden'});
    if (key === 'scene' && value !== 'auto') {
      await tab.locator('body[data-backdrop="' + value + '"]').waitFor();
    }
  }
  const plates = new Set();
  for (const scene of ['day', 'dusk', 'night']) {
    await choose(page, 'scene', scene);
    const plate = await page.evaluate(() => getComputedStyle(document.body, '::before').backgroundImage);
    assert.equal(plate, 'url("' + url + '/next/' + (scene === 'dusk' ? 'lounge' : scene) + '.webp")');
    plates.add(plate);
    await page.locator('body[data-scene="' + scene + '"]').waitFor();
    if (process.env.NEXT_RECORD)
      await page.screenshot({
        path: '.tmp/lounge-' + scene + '.png',
        fullPage: true,
        animations: 'disabled',
      });
  }
  assert.equal(plates.size, 3);
  await page.locator('canvas[data-surface="texture"]').waitFor();
  await globe.focus();
  const pixels = () => globe.evaluate((node) => node.toDataURL());
  const before = await pixels();
  await globe.press('ArrowRight');
  await page.waitForFunction(
    () =>
      document.querySelector('canvas').dataset.longitude !== document.querySelector('canvas').dataset.home,
  );
  assert.ok(before !== (await pixels()));
  await globe.press('Home');
  await page.waitForFunction(
    () =>
      document.querySelector('canvas').dataset.longitude === document.querySelector('canvas').dataset.home,
  );
  assert.ok(before === (await pixels()));
  for (const [width, height] of [
    [1672, 941],
    [1366, 768],
    [390, 844],
  ]) {
    await page.setViewportSize({ width, height });
    await choose(page, 'scene', 'dusk');
    await page.locator('.ask').click();
    assert.ok(await page.getByLabel('航空研究问题').evaluate((el) => el === document.activeElement));
    if (width > 1000)
      assert.ok(
        await page.locator('.composer').evaluate((el) => el.getBoundingClientRect().bottom <= innerHeight),
      );
    await page.evaluate(() => {
      document.activeElement.blur();
      window.scrollTo(0, 0);
    });
    if (process.env.NEXT_RECORD)
      await page.screenshot({ path: '.tmp/atelier-' + width + '.png', fullPage: true });
  }
  for (const kind of ['aircraft', 'airline', 'airport', 'cabin']) {
    await page.locator('.hall.' + kind).click();
    assert.equal(await page.getByLabel('收藏维度').inputValue(), kind);
    if (kind === 'aircraft') {
      await page.setViewportSize({ width: 1440, height: 980 });
      await page.getByRole('button', { name: '原厂图册' }).click();
      await page.locator('.gallery-mode .plate img').nth(11).waitFor({ state: 'attached' });
      const cards = page.locator('.gallery-mode article');
      assert.equal(await cards.count(), 12);
      for (const card of await cards.all()) {
        await card.scrollIntoViewIfNeeded();
        const original = card.locator('.plate img');
        await original.waitFor();
        await original.evaluate((image) => image.decode());
        assert.match(await original.getAttribute('src'), /^assets\/aircraft\//);
      }
      // Exercise the shipped compositor with catalogue assets only, without
      // inserting flights or claiming a particular type belongs to an airline.
      const studies = await page.evaluate(async () => {
        const { park, finishes } = await import('./next/airframe.mjs');
        const frame = document.createElement('figure');
        const scope = new AbortController();
        let count = 0;
        for (const image of document.querySelectorAll('.factory img')) {
          const type = image.src.split('/').pop().split('.')[0];
          for (const finish of finishes.keys()) {
            frame.replaceChildren();
            await park(frame, {type, finish}, scope.signal);
            if (frame.querySelector('canvas')?.dataset.finish !== finish) throw Error(type + '/' + finish);
            count++;
          }
        }
        frame.replaceChildren();
        await park(frame, {type:'B789', finish:''}, scope.signal);
        if (!frame.querySelector('img')) throw Error('Expected manufacturer fallback');
        scope.abort();
        frame.replaceChildren();
        await park(frame, {type:'B789', finish:'MU'}, scope.signal);
        if (frame.childElementCount) throw Error('A stale arrival replaced the current aircraft');
        return count;
      });
      assert.equal(studies, 36);
      await page.getByRole('button', {name:'查看原厂涂装 B789'}).click();
      const preview = page.locator('dialog.studio');
      for (const code of ['MU', 'CZ', 'CX']) {
        await preview.locator('button[data-finish="' + code + '"]').click();
        await preview.locator('canvas[data-finish="' + code + '"]').waitFor();
        const paint = preview.locator('canvas');
        assert.ok(await paint.evaluate((canvas) => {
          const box = canvas.getBoundingClientRect();
          const frame = canvas.parentElement.getBoundingClientRect();
          return box.top >= frame.top && box.bottom <= frame.bottom;
        }));
        // The engine on the B789 is part of the source profile, independent of the paint.
        assert.ok(await paint.evaluate(async (canvas) => {
          const base = new Image();
          base.src = 'assets/aircraft/B789.png';
          await base.decode();
          const reference = document.createElement('canvas');
          reference.width = canvas.width;
          reference.height = canvas.height;
          reference.getContext('2d').drawImage(base,0,0,canvas.width,canvas.height);
          const sample = node => node.getContext('2d').getImageData(494,178,4,4).data;
          const expected = sample(reference);
          return sample(canvas).every((value, i) => Math.abs(value - expected[i]) <= 2);
        }));
        if (process.env.NEXT_RECORD) await page.screenshot({path:'.tmp/study-' + code + '.png'});
      }
      await preview.locator('button[data-finish=""]').click();
      await preview.locator('img').waitFor();
      await page.keyboard.press('Escape');
      await page.evaluate(()=>window.scrollTo(0,0));
      if (process.env.NEXT_RECORD) await page.screenshot({ path: '.tmp/gallery.png', fullPage: true });
      await page.getByRole('button', { name: '全部机型' }).click();
      assert.ok((await page.locator('.collection article').count()) > 12);
    }
    await page.locator('#nav a[href="#/today"]').click();
  }
  await page.getByLabel('航空研究问题').fill('我的宽体机探索');
  await page.getByRole('button', { name: '准备研究计划' }).click();
  assert.equal(await page.getByLabel('研究目标').inputValue(), '我的宽体机探索');
  await page.locator('#nav a[href="#/today"]').click();
  await choose(page, 'scene', 'auto');
  for (const width of [390, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 950 });
    for (const route of [
      'today',
      'flights',
      'atlas',
      'hangar',
      'capture',
      'explore',
      'passport',
      'favorites',
      'sync',
      'settings',
    ]) {
      await page.evaluate((r) => (location.hash = '/' + r), route);
      await page.locator('#nav a[aria-current="page"][href="#/' + route + '"]').waitFor();
      await page.locator('#view[aria-busy=false] > :first-child').waitFor();
      if (route === 'sync') await page.getByText(/条记录 · .*次变更/).waitFor();
      if (process.env.NEXT_RECORD && route === 'today')
        await page.screenshot({ path: '.tmp/today-' + width + '.png', fullPage: true });
      assert.ok(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
        route + ' overflows ' + width,
      );
    }
  }
  await page.locator('#nav a[href="#/capture"]').click();
  const supported = await page.evaluate(async () => (await import('./next/boarding-pass.mjs')).formats());
  if (supported.includes('pdf417')) {
    await page.getByLabel('登机牌图片').setInputFiles('test/fixtures/capture/bcbp.png');
    await page.getByLabel('第 1 段出发年份').fill('2025');
    await page.getByRole('button', { name: '核对登机牌' }).click();
    await page.getByText(/sequence=00001/).waitFor();
    if (process.env.NEXT_RECORD) await page.screenshot({ path: '.tmp/pass.png', fullPage: true });
    await page.getByRole('button', { name: '保存草稿与待审批提案' }).click();
    await page.getByRole('button', { name: '批准并写入' }).waitFor();
    const staged = await read();
    assert.equal(staged.state.artifacts.at(-1).kind, 'barcode');
    assert.equal(staged.state.flights.length, 1);
    assert.equal(staged.state.drafts.at(-1).seat, '012A');
    console.log('PASS native PDF417 to SQLite proposal');
  }
  await page.addInitScript(() => {
    delete globalThis.BarcodeDetector;
  });
  await page.reload();
  await page.getByText(/设备不支持登机牌条码/).waitFor();
  const english = await browser.newPage({ locale: 'en-US', viewport: { width: 1366, height: 768 } });
  await english.goto(url + '/next.html');
  await english.locator('.lounge').waitFor();
  assert.equal(await english.locator('html').getAttribute('lang'), 'en');
  assert.doesNotMatch(await english.locator('body').innerText(), /[一-龥]/);
  await english.getByLabel('Research question').fill('PVG');
  await choose(english, 'language', 'zh');
  assert.equal(await english.getByLabel('航空研究问题').inputValue(), 'PVG');
  await english.reload();
  await english.getByLabel('航空研究问题').waitFor();
  await choose(english, 'language', 'auto');
  await english.getByLabel('Research question').waitFor();
  if (process.env.NEXT_RECORD)
    await english.screenshot({ path: '.tmp/english.png', fullPage: true, animations: 'disabled' });
  await english.close();
  // This test is deliberately separate from recorded product journeys.
  // Exercise the actual ledger form and SQLite store in the disposable node.
  const ledger = await browser.newPage({locale:'zh-CN'});
  ledger.setDefaultTimeout(10000);
  await ledger.goto(url + '/');
  await ledger.locator('.lounge').waitFor();
  await ledger.locator('.apron:empty[hidden]').waitFor({state:'attached'});
  await ledger.goto(url + '/classic.html#/ledger');
  const form = ledger.locator('#flight-form');
  const date = new Date(Date.now() + 7 * 86400000).toISOString().slice(0,10);
  for (const [field,value] of Object.entries({date,from:'PVG',to:'HKG',aircraftPlanned:'B789',operatingCarrier:'MU'})) {
    await form.locator('[name=' + field + ']').fill(value);
  }
  await form.locator('[name=status]').selectOption('scheduled');
  const saved = ledger.waitForResponse(r => r.url() === url + '/api/state' && r.request().method() === 'POST');
  await form.locator('button[type=submit]').click();
  assert.ok((await saved).ok());
  await ledger.goto(url + '/');
  for (const width of [1440,1024,768,390]) {
    await ledger.setViewportSize({width,height:900});
    await ledger.reload();
    const plane = ledger.locator('.panorama .apron canvas[data-finish=MU]');
    await plane.waitFor();
    assert.match(await ledger.locator('.boarding').innerText(), /B789/);
    assert.ok(await plane.evaluate(el => {
      const r = el.getBoundingClientRect();
      const card = document.querySelector('.boarding').getBoundingClientRect();
      return r.width > 100 && r.height > 20 && r.left >= 0 && r.right <= innerWidth &&
        (r.right <= card.left || r.bottom <= card.top);
    }), 'visible apron clear of flight card at ' + width);
  }
  await ledger.close();
  console.log('PASS: empty apron, saved scheduled leg, operator profile and reload at four widths');
  // auth_required from Atelier must reach the classic account gate with the
  // requested fragment carried along, from /next.html and from the root entry.
  const gate = await browser.newPage({ locale: 'zh-CN' });
  await gate.route('**/api/session', (route) =>
    route.fulfill({
      status: 401,
      contentType: 'application/json',
      body: JSON.stringify({
        error: 'Authentication required',
        code: 'auth_required',
        hosted: true,
        claim: false,
        signup: 'invite',
        github: { configured: false },
      }),
    }),
  );
  for (const [start, returnHash] of [
    [url + '/next.html#/flights', '#/flights'],
    [url + '/#/capture', '#/capture'],
  ]) {
    await gate.goto(start);
    await gate.getByRole('heading', { name: '打开飞行档案' }).waitFor();
    const landed = new URL(gate.url());
    assert.equal(landed.pathname, '/classic.html');
    assert.equal(landed.searchParams.get('return'), 'atelier');
    assert.equal(landed.searchParams.get('returnHash'), returnHash);
  }
  await gate.close();
  console.log('PASS: auth_required reaches the classic gate with the Atelier fragment preserved');
  await page.close();
  assert.deepEqual(errors, []);
  console.log('PASS: real node capture/proposal/approval/reload, 10 routes × 4 widths');
} finally {
  await browser?.close();
  server.kill();
  await new Promise((resolve) => {
    if (server.exitCode !== null || server.signalCode !== null) resolve();
    else server.once('exit', resolve);
  });
  await rm(temp, { recursive: true, force: true });
}
