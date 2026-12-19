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
async function freePort() {
  const probe = createServer();
  await new Promise((resolve, reject) => {
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', resolve);
  });
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}
const port = await freePort();
const temp = await mkdtemp(join(tmpdir(), 'aerion-next-'));
// Do not send user data or use a configured model from the environment.
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('AERION_')));
const server = spawn(
  'python3',
  ['server/service.py', '--port', String(port), '--db', join(temp, 'workspace.db')],
  { stdio: 'inherit', env },
);

// Scoped journey for #183: the floating hint is hidden at rest, follows canvas
// hover/focus/touch state, never covers the flight card and leaves one Atlas
// action in the camera controls. Geometry and computed styles are asserted,
// not just text.
async function globeGuidanceJourney(browser, url) {
  const collect = (page, errors) => {
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(message.text());
    });
  };
  const waitHidden = (page) =>
    page.waitForFunction(() => {
      const node = document.querySelector('.hint');
      return !node || getComputedStyle(node).visibility === 'hidden';
    });
  const waitVisible = (page) =>
    page.waitForFunction(() => {
      const node = document.querySelector('.hint');
      return (
        node &&
        getComputedStyle(node).visibility === 'visible' &&
        Number(getComputedStyle(node).opacity) > 0
      );
    });
  const state = (page) =>
    page.locator('.hint').evaluate((node) => {
      const style = getComputedStyle(node);
      const rect = node.getBoundingClientRect();
      const globe = document.querySelector('.orb canvas').getBoundingClientRect();
      const card = document.querySelector('.boarding').getBoundingClientRect();
      const inside = (a, b) =>
        a.left >= b.left - 1 &&
        a.right <= b.right + 1 &&
        a.top >= b.top - 1 &&
        a.bottom <= b.bottom + 1;
      const overlap = !(
        rect.right <= card.left ||
        rect.left >= card.right ||
        rect.bottom <= card.top ||
        rect.top >= card.bottom
      );
      return {
        id: node.id,
        guidance: document.querySelector('.orb').dataset.guidance,
        visibility: style.visibility,
        opacity: Number(style.opacity),
        pointerEvents: style.pointerEvents,
        transition: style.transitionDuration,
        text: node.textContent.trim(),
        links: node.querySelectorAll('a').length,
        describedBy: document.querySelector('.orb canvas').getAttribute('aria-describedby'),
        insideGlobe: inside(rect, globe),
        overlapsCard: overlap,
      };
    });
  const boxes = (page) =>
    page.evaluate(() => {
      const box = (selector) => {
        const rect = document.querySelector(selector).getBoundingClientRect();
        return [rect.left, rect.top, rect.width, rect.height];
      };
      return { globe: box('.orb canvas'), collection: box('.museum') };
    });
  const centre = async (page) => {
    const box = await page.locator('.orb canvas').boundingBox();
    return { x: box.x + box.width / 2, y: box.y + box.height * 0.42 };
  };
  const context = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  const errors = [];
  collect(page, errors);
  try {
    await page.goto(url + '/');
    await page.locator('.lounge').waitFor();
    await page.locator('.orb canvas[data-surface="texture"]').waitFor();
    assert.equal(await page.locator('.camera-tools').getByRole('link', { name: '航空地图' }).count(), 1);
    assert.equal(await page.locator('.camera-tools a[href="#/atlas"]').count(), 1);
    assert.equal(await page.locator('.camera-tools').getByRole('link').count(), 1);
    assert.equal(await page.locator('.hint a').count(), 0);
    assert.equal(await page.locator('.ask').count(), 1);
    assert.equal(await page.locator('.composer').count(), 1);
    assert.equal(await page.locator('.camera-tools').getByRole('button', { name: '重置视角' }).count(), 1);
    assert.equal(await page.locator('.camera-tools').getByRole('button', { name: '放大' }).count(), 1);
    assert.equal(await page.locator('.camera-tools').getByRole('button', { name: '缩小' }).count(), 1);
    const layer = page.locator('.camera-tools').getByRole('button', { name: /机场图层/ });
    assert.equal(await layer.count(), 1);
    assert.equal(await layer.getAttribute('aria-pressed'), 'true');
    for (const width of [390, 768, 1024, 1440]) {
      await page.setViewportSize({ width, height: 950 });
      await page.evaluate(() => {
        document.activeElement?.blur();
        window.scrollTo(0, 0);
      });
      await page.mouse.move(4, 4);
      await waitHidden(page);
      assert.equal(await page.locator('.hint:visible').count(), 0, 'rest hint visible at ' + width);
      const rest = await state(page);
      assert.equal(rest.guidance, 'hidden');
      assert.equal(rest.visibility, 'hidden');
      assert.equal(rest.opacity, 0);
      assert.equal(rest.pointerEvents, 'none');
      assert.equal(rest.links, 0);
      assert.equal(rest.describedBy, rest.id);
      assert.match(rest.id, /^globe-guidance-\d+$/);
    }
    await page.setViewportSize({ width: 1440, height: 1000 });
    const card = await page.locator('.boarding').boundingBox();
    await page.mouse.move(card.x + card.width / 2, card.y + card.height / 2);
    await page.waitForTimeout(300);
    assert.equal(await page.locator('.hint:visible').count(), 0, 'flight card hover revealed hint');
    const before = await boxes(page);
    const point = await centre(page);
    await page.mouse.move(point.x, point.y);
    await waitVisible(page);
    assert.equal(await page.locator('.hint:visible').count(), 1);
    let current = await state(page);
    assert.equal(current.guidance, 'visible');
    assert.equal(current.text, '点击地球启用滚轮缩放');
    assert.equal(current.insideGlobe, true);
    assert.equal(current.overlapsCard, false);
    assert.match(current.transition, /0\.18s/);
    assert.deepEqual(await boxes(page), before);
    await page.mouse.move(card.x + card.width / 2, card.y + card.height / 2);
    await waitHidden(page);
    assert.equal(await page.locator('.hint:visible').count(), 0, 'leaving canvas kept hint visible');
    await page.mouse.move(4, 4);
    await page.locator('.ask').focus();
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => document.activeElement?.tagName), 'CANVAS');
    await waitVisible(page);
    assert.equal(await page.locator('.hint:visible').count(), 1);
    current = await state(page);
    assert.equal(current.guidance, 'visible');
    assert.match(current.text, /方向键旋转/);
    assert.match(current.text, /\+ \/ -/);
    assert.match(current.text, /Home/);
    assert.equal(current.insideGlobe, true);
    await page.keyboard.press('Escape');
    await waitHidden(page);
    assert.equal(await page.evaluate(() => document.activeElement?.tagName), 'CANVAS');
    assert.equal(await page.locator('.hint:visible').count(), 0);
    await page.locator('.ask').focus();
    await page.keyboard.press('Tab');
    await waitVisible(page);
    assert.equal(await page.locator('.hint:visible').count(), 1, 'Escape did not clear on refocus');
    await page.keyboard.press('Escape');
    await waitHidden(page);
    await page.evaluate(() => {
      document.activeElement?.blur();
      window.scrollTo(0, 0);
    });
    const wheelPoint = await centre(page);
    await page.mouse.move(wheelPoint.x, wheelPoint.y);
    await waitVisible(page);
    await page.evaluate(() => {
      window.__guidancePixels = document.querySelector('.orb canvas').toDataURL();
    });
    await page.mouse.wheel(0, -200);
    await page.waitForTimeout(300);
    assert.equal(
      await page.evaluate(() => window.__guidancePixels === document.querySelector('.orb canvas').toDataURL()),
      true,
      'wheel before focus changed the camera',
    );
    await page.evaluate(() => window.scrollTo(0, 0));
    const clickPoint = await centre(page);
    await page.mouse.move(clickPoint.x, clickPoint.y);
    await page.mouse.click(clickPoint.x, clickPoint.y);
    assert.equal(await page.evaluate(() => document.activeElement?.tagName), 'CANVAS');
    await waitVisible(page);
    current = await state(page);
    assert.equal(current.text, '拖动旋转 · 滚轮缩放');
    await page.evaluate(() => {
      window.__guidancePixels = document.querySelector('.orb canvas').toDataURL();
    });
    await page.mouse.wheel(0, -240);
    await page.waitForFunction(
      () => window.__guidancePixels !== document.querySelector('.orb canvas').toDataURL(),
    );
    await page.mouse.move(card.x + card.width / 2, card.y + card.height / 2);
    await waitHidden(page);
    assert.equal(await page.evaluate(() => document.activeElement?.tagName), 'CANVAS');
    assert.equal(await page.locator('.hint:visible').count(), 0, 'mouse focus kept hint open');
    current = await state(page);
    const firstId = current.id;
    const atlas = page.locator('.camera-tools').getByRole('link', { name: '航空地图' });
    await atlas.click();
    await page.locator('#nav a[aria-current="page"][href="#/atlas"]').waitFor();
    assert.equal(await page.evaluate(() => location.hash), '#/atlas');
    assert.equal(await page.locator('.lounge').count(), 0);
    assert.equal(await page.locator('.hint').count(), 0);
    await page.goBack();
    await page.locator('.lounge').waitFor();
    await page.waitForFunction(
      (id) => {
        const node = document.querySelector('.hint');
        return node && node.id !== id && node.id.startsWith('globe-guidance-');
      },
      firstId,
    );
    const returned = await state(page);
    assert.notEqual(returned.id, firstId);
    assert.equal(returned.describedBy, returned.id);
    assert.equal(returned.guidance, 'hidden');
    assert.equal(returned.visibility, 'hidden');
    await page.locator('.camera-tools').getByRole('link', { name: '航空地图' }).click();
    await page.locator('#nav a[aria-current="page"][href="#/atlas"]').waitFor();
    await page.goBack();
    await page.locator('.lounge').waitFor();
    assert.equal(await page.locator('.orb canvas').count(), 1);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const reduced = await state(page);
    assert.equal(reduced.transition, '0s');
    const reducedPoint = await centre(page);
    await page.mouse.move(reducedPoint.x, reducedPoint.y);
    await waitVisible(page);
    assert.equal((await state(page)).guidance, 'visible');
    assert.deepEqual(errors, []);
    console.log('PASS globe guidance hover, keyboard, Escape, wheel focus and Atlas back');
  } finally {
    await context.close();
  }
  const english = await browser.newContext({ locale: 'en-US', viewport: { width: 1440, height: 1000 } });
  const en = await english.newPage();
  const enErrors = [];
  collect(en, enErrors);
  try {
    await en.goto(url + '/');
    await en.locator('.lounge').waitFor();
    await en.locator('.orb canvas[data-surface="texture"]').waitFor();
    for (const width of [390, 768, 1024, 1440]) {
      await en.setViewportSize({ width, height: 950 });
      await en.evaluate(() => {
        document.activeElement?.blur();
        window.scrollTo(0, 0);
      });
      await en.mouse.move(4, 4);
      await waitHidden(en);
      assert.equal(await en.locator('.hint:visible').count(), 0, 'en rest hint visible at ' + width);
      assert.match(await en.locator('html').getAttribute('lang'), /^en/);
      const point = await centre(en);
      await en.mouse.move(point.x, point.y);
      await waitVisible(en);
      const current = await state(en);
      assert.equal(current.text, 'Click the globe to enable wheel zoom');
      assert.equal(current.insideGlobe, true);
      assert.equal(current.overlapsCard, false);
      assert.equal(current.guidance, 'visible');
      await en.mouse.move(4, 4);
      await waitHidden(en);
    }
    assert.deepEqual(enErrors, []);
  } finally {
    await english.close();
  }
  const touchContext = await browser.newContext({
    locale: 'zh-CN',
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
  });
  const touch = await touchContext.newPage();
  const touchErrors = [];
  collect(touch, touchErrors);
  try {
    await touch.goto(url + '/');
    await touch.locator('.lounge').waitFor();
    await touch.locator('.orb canvas[data-surface="texture"]').waitFor();
    assert.equal(await touch.locator('.hint:visible').count(), 0);
    await touch.locator('.ask').focus();
    await touch.keyboard.press('Tab');
    assert.equal(await touch.evaluate(() => document.activeElement?.tagName), 'CANVAS');
    await waitVisible(touch);
    const keyboardOnTouch = await state(touch);
    assert.match(keyboardOnTouch.text, /方向键旋转/);
    assert.doesNotMatch(keyboardOnTouch.text, /滚轮|wheel|scroll/i);
    await touch.keyboard.press('Escape');
    await waitHidden(touch);
    assert.equal(await touch.evaluate(() => document.activeElement?.tagName), 'CANVAS');
    await touch.evaluate(() => document.activeElement?.blur());
    const tap = async () => {
      const point = await centre(touch);
      await touch.touchscreen.tap(point.x, point.y);
    };
    await tap();
    await waitVisible(touch);
    const tip = await state(touch);
    assert.doesNotMatch(tip.text, /滚轮|wheel|scroll/i);
    assert.match(tip.text, /拖动/);
    assert.match(tip.text, /\+ \/ -/);
    assert.equal(tip.pointerEvents, 'none');
    assert.equal(tip.insideGlobe, true);
    assert.equal(tip.overlapsCard, false);
    await touch.waitForTimeout(2700);
    await waitHidden(touch);
    assert.equal(await touch.locator('.hint:visible').count(), 0, 'touch tip did not time out');
    await tap();
    await touch.waitForTimeout(300);
    assert.equal(await touch.locator('.hint:visible').count(), 0, 'touch tip repeated');
    await touch.locator('#nav a[href="#/atlas"]').click();
    await touch.locator('#nav a[aria-current="page"][href="#/atlas"]').waitFor();
    await touch.locator('#nav a[href="#/today"]').click();
    await touch.locator('.lounge').waitFor();
    await touch.locator('.orb canvas[data-surface="texture"]').waitFor();
    await tap();
    await waitVisible(touch);
    await touch.locator('#nav a[href="#/atlas"]').click();
    await touch.locator('#nav a[aria-current="page"][href="#/atlas"]').waitFor();
    await touch.waitForTimeout(2700);
    assert.equal(await touch.locator('.hint').count(), 0, 'stale hint after route switch');
    assert.equal(await touch.locator('.lounge').count(), 0);
    assert.deepEqual(touchErrors, []);
    console.log('PASS globe guidance touch tip, timeout, route switch and English widths');
  } finally {
    await touchContext.close();
  }
}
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
  const rootResponse = await page.goto(url + '/');
  assert.equal(new URL(rootResponse.url()).pathname, '/');
  await page.locator('.lounge').waitFor();
  assert.equal(await page.title(), 'Aerion · Atelier');
  await page.locator('#status').filter({ hasText: '已连接正式档案。' }).waitFor();
  assert.equal(await page.locator('.ask').count(), 1);
  assert.equal(await page.locator('.composer').count(), 1);
  // Shared, bookmarked and history-navigated Atelier fragments must reach the
  // Atelier route instead of falling through to the classic overview. The
  // classic bookmark (#/ledger) and fallback pages stay classic (checked above
  // and in the ledger form below).
  const atelierRoutes = [
    ['today', '总览'],
    ['flights', '飞行档案'],
    ['atlas', '航空地图'],
    ['hangar', '航空图鉴'],
    ['capture', '录入与复核'],
    ['explore', '探索研究'],
    ['passport', '航空护照'],
    ['favorites', '收藏夹'],
    ['sync', '同步与设备'],
    ['settings', '设置'],
  ];
  const onAtelierRoute = async (name, title) => {
    await page.locator('#nav a[aria-current="page"][href="#/' + name + '"]').waitFor();
    await page.locator('#view[aria-busy=false] > :first-child').waitFor();
    assert.equal(await page.locator('#heading').innerText(), title);
  };
  // The five route names only Atelier owns stay in Atelier from the built
  // root; the classic-owned root fragments keep the classic fallback.
  for (const [name, title] of atelierRoutes.filter(([name]) => ['today', 'flights', 'capture', 'favorites', 'sync'].includes(name))) {
    await page.goto(url + '/#/' + name);
    await onAtelierRoute(name, title);
    assert.equal(new URL(page.url()).pathname, '/next.html');
    assert.equal(new URL(page.url()).hash, '#/' + name);
  }
  for (const name of ['atlas', 'hangar', 'explore', 'passport', 'settings']) {
    await page.goto(url + '/#/' + name);
    await page.waitForFunction(() => location.pathname.endsWith('/classic.html'));
    assert.equal(new URL(page.url()).pathname, '/classic.html');
  }
  await page.goto(url + '/#/not-a-route');
  await page.waitForFunction(() => location.pathname.endsWith('/classic.html'));
  await page.locator('#metrics .metric').first().waitFor();
  // Direct loads and reloads of every Atelier route resolve to that route and
  // never fall into the unknown-route panel.
  for (const [name, title] of atelierRoutes) {
    await page.goto(url + '/next.html#/' + name);
    await onAtelierRoute(name, title);
    assert.equal(new URL(page.url()).pathname, '/next.html');
    assert.equal(new URL(page.url()).hash, '#/' + name);
    assert.doesNotMatch(await page.locator('#view').innerText(), /未找到页面/);
    await page.reload();
    await onAtelierRoute(name, title);
    assert.equal(new URL(page.url()).pathname, '/next.html');
    assert.equal(new URL(page.url()).hash, '#/' + name);
  }
  // Every route alias resolves to its owning Atelier route without a
  // not-found page; the alias remains the shared fragment.
  for (const [alias, name, title] of [
    ['journey', 'today', '总览'],
    ['overview', 'today', '总览'],
    ['ledger', 'flights', '飞行档案'],
    ['logbook', 'flights', '飞行档案'],
    ['add', 'capture', '录入与复核'],
    ['collections', 'hangar', '航空图鉴'],
    ['research', 'explore', '探索研究'],
    ['missions', 'explore', '探索研究'],
    ['profile', 'passport', '航空护照'],
  ]) {
    await page.goto(url + '/next.html#/' + alias);
    await onAtelierRoute(name, title);
    assert.equal(new URL(page.url()).hash, '#/' + alias);
    assert.doesNotMatch(await page.locator('#view').innerText(), /未找到页面/);
  }
  // An unknown Atelier fragment is an explicit not-found panel with a way
  // back to the home route, not a dead end.
  await page.goto(url + '/next.html#/not-a-route');
  await page.getByText('未找到页面').waitFor();
  await page.getByRole('link', { name: '返回总览' }).click();
  await onAtelierRoute('today', '总览');
  assert.equal(new URL(page.url()).hash, '#/today');
  // Back and forward across all hash routes restore the route each entry
  // names, including the home route at the bottom of the stack.
  await page.goto(url + '/next.html#/today');
  await onAtelierRoute('today', '总览');
  const chain = atelierRoutes.slice(1);
  for (const [name, title] of chain) {
    await page.locator('#nav a[href="#/' + name + '"]').click();
    await onAtelierRoute(name, title);
  }
  for (let i = chain.length - 1; i >= 0; i--) {
    await page.goBack();
    if (i > 0) await onAtelierRoute(chain[i - 1][0], chain[i - 1][1]);
    else await onAtelierRoute('today', '总览');
  }
  await page.goForward();
  await onAtelierRoute('flights', '飞行档案');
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
  const result = page.locator('.decision[data-state="ready"]');
  await result.waitFor({timeout:30000});
  const completed = await (await fetch(url + '/api/research/' + jobs[0].id, {headers:auth})).json();
  const report = completed.result.agentResult;
  assert.ok(report.candidates.length >= 2);
  assert.equal(await result.locator('.decision-option').count(), report.candidates.length);
  assert.equal(await result.locator('pre').count(), 0);
  const compare = result.locator('.decision-compare');
  if (process.env.NEXT_RECORD) await compare.screenshot({path:'.tmp/compare-all.png'});
  assert.ok((await compare.innerText()).includes('当前班表'));
  assert.ok(!(await compare.innerText()).includes('→'));
  const beforeRows = await compare.locator('tbody tr').count();
  await compare.locator('button').click();
  assert.ok(await compare.locator('tbody tr').count() < beforeRows);
  const first = result.locator('.decision-option').first();
  await first.locator('summary').click();
  await first.locator('.decision-fact').first().waitFor();
  const observed = report.candidates[0].claims[0];
  assert.ok((await first.innerText()).includes(observed.source.id));
  await page.waitForResponse(r => r.url().includes('/events?limit=50'), {timeout:15000});
  await page.waitForTimeout(250);
  assert.ok(await first.evaluate(el => el.open && el.contains(document.activeElement)));
  assert.equal(await compare.locator('button').getAttribute('aria-pressed'), 'true');
  for (const width of [390,768,1024,1440]) {
    await page.setViewportSize({width,height:940});
    assert.ok(await result.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    if (process.env.NEXT_RECORD) await compare.screenshot({path:'.tmp/comparison-' + width + '.png'});
  }
  if (process.env.NEXT_RECORD) await first.screenshot({path:'.tmp/decision-evidence.png'});
  await page.setViewportSize({width:1440,height:1000});
  console.log('PASS: live research comparison, evidence and poll stability');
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
  // Cancelling a picker with Escape keeps the current route and closes the
  // picker without navigating.
  const beforePicker = new URL(page.url()).hash;
  await page.locator('#scene-trigger').click();
  await page.locator('#scene-choices').waitFor({ state: 'visible' });
  await page.keyboard.press('Escape');
  await page.locator('#scene-choices').waitFor({ state: 'hidden' });
  assert.equal(new URL(page.url()).hash, beforePicker);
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
  // The English route matrix runs every Atelier route at the four issue
  // widths against the same built root and node.
  const enRoutePage = await browser.newPage({ locale: 'en-US', viewport: { width: 1440, height: 950 } });
  await enRoutePage.goto(url + '/next.html#/today');
  await enRoutePage.locator('.lounge').waitFor();
  const enRoutes = [
    ['today', 'Overview'],
    ['flights', 'Flights'],
    ['atlas', 'Atlas'],
    ['hangar', 'Collections'],
    ['capture', 'Capture'],
    ['explore', 'Research'],
    ['passport', 'Passport'],
    ['favorites', 'Favorites'],
    ['sync', 'Sync & devices'],
    ['settings', 'Settings'],
  ];
  for (const width of [390, 768, 1024, 1440]) {
    await enRoutePage.setViewportSize({ width, height: 950 });
    for (const [name, title] of enRoutes) {
      await enRoutePage.evaluate((r) => (location.hash = '/' + r), name);
      await enRoutePage.locator('#nav a[aria-current="page"][href="#/' + name + '"]').waitFor();
      await enRoutePage.locator('#view[aria-busy=false] > :first-child').waitFor();
      assert.equal(await enRoutePage.locator('#heading').innerText(), title);
      assert.equal(await enRoutePage.locator('html').getAttribute('lang'), 'en');
      assert.doesNotMatch(await enRoutePage.locator('#view').innerText(), /Page not found|未找到页面/);
      assert.ok(
        await enRoutePage.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
        'en ' + name + ' overflows ' + width,
      );
    }
  }
  await enRoutePage.close();
  console.log('PASS: 10 Atelier routes in zh and en at 390/768/1024/1440');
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
  // Real session boundary: a fresh tenancy node with no signed-in session
  // answers /api/session with 401, and Atelier redirects to the classic gate
  // carrying only the validated requested fragment.
  const tenancyTemp = await mkdtemp(join(tmpdir(), 'aerion-next-tenancy-'));
  const tenancyPort = await freePort();
  const tenancy = spawn(
    'python3',
    ['server/service.py', '--port', String(tenancyPort), '--tenancy', '--db', join(tenancyTemp, 'workspace.db')],
    {
      stdio: 'ignore',
      env: {
        ...env,
        AERION_GITHUB_CLIENT_ID: 'Iv1.0000000000000000',
        AERION_GITHUB_CLIENT_SECRET: 'placeholder-client-secret-0123456789',
        AERION_PUBLIC_ORIGIN: '',
        AERION_BOOTSTRAP_TOKEN: '',
      },
    },
  );
  try {
    const tenancyUrl = 'http://127.0.0.1:' + tenancyPort;
    let tenancyReady = false;
    for (let i = 0; i < 150; i++) {
      try {
        if ((await fetch(tenancyUrl + '/readyz')).ok) {
          tenancyReady = true;
          break;
        }
      } catch {}
      await delay(100);
    }
    assert.ok(tenancyReady, 'isolated tenancy node must be ready');
    const sessionGate = await browser.newPage({ locale: 'zh-CN' });
    for (const [start, returnHash] of [
      ['/next.html#/flights', '#/flights'],
      ['/#/capture', '#/capture'],
    ]) {
      await sessionGate.goto(tenancyUrl + start);
      await sessionGate.getByRole('heading', { name: '打开飞行档案' }).waitFor();
      const landed = new URL(sessionGate.url());
      assert.equal(landed.pathname, '/classic.html');
      assert.equal(landed.searchParams.get('return'), 'atelier');
      assert.equal(landed.searchParams.get('returnHash'), returnHash);
    }
    await sessionGate.close();
    console.log('PASS: real tenancy session boundary reaches the classic gate with the Atelier fragment preserved');
  } finally {
    tenancy.kill();
    await new Promise((resolve) => {
      if (tenancy.exitCode !== null || tenancy.signalCode !== null) resolve();
      else tenancy.once('exit', resolve);
    });
    await rm(tenancyTemp, { recursive: true, force: true });
  }
  // A hosted GitHub sign-in returns at the root with ?github=signed_in and no
  // fragment. The gate keeps the validated Atelier fragment in tab-scoped
  // storage when the sign-in link is clicked; the callback consumes and clears
  // it and lands on the requested route. The provider hop at
  // /api/auth/github/start is stubbed here; no real GitHub round-trip runs.
  const returnGate = await browser.newPage({ locale: 'zh-CN' });
  await returnGate.route('**/api/session', (route) =>
    route.fulfill({
      status: 401,
      contentType: 'application/json',
      body: JSON.stringify({
        error: 'Authentication required',
        code: 'auth_required',
        hosted: true,
        claim: false,
        signup: 'invite',
        github: { configured: true },
      }),
    }),
  );
  await returnGate.goto(url + '/classic.html?return=atelier&returnHash=%23%2Fflights');
  await returnGate.getByRole('heading', { name: '打开飞行档案' }).waitFor();
  assert.equal(
    await returnGate.locator('#github-signin').getAttribute('href'),
    '/api/auth/github/start?intent=signin',
  );
  await returnGate.route(
    (u) => u.pathname === '/api/auth/github/start' && u.searchParams.get('intent') === 'signin',
    (route) => route.fulfill({ status: 302, headers: { location: '/?github=signed_in' } }),
  );
  await returnGate.unroute('**/api/session');
  await Promise.all([
    returnGate.waitForURL((u) => u.pathname === '/next.html' && u.hash === '#/flights'),
    returnGate.locator('#github-signin').click(),
  ]);
  await returnGate.locator('#nav a[aria-current="page"][href="#/flights"]').waitFor();
  await returnGate.locator('#heading').filter({ hasText: '飞行档案' }).waitFor();
  assert.equal(await returnGate.locator('#heading').innerText(), '飞行档案');
  assert.equal(new URL(returnGate.url()).search, '');
  assert.equal(await returnGate.evaluate(() => sessionStorage.getItem('aerion.atelier.returnHash')), null);
  await returnGate.close();
  console.log('PASS: GitHub sign-in callback restores and clears the validated Atelier fragment');
  await globeGuidanceJourney(browser, url);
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
