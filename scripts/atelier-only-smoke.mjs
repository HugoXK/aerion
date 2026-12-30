import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { launchEngine, requestedEngines } from './browser-engine.mjs';
import { startAtelierNode } from './atelier-node.mjs';
import { sealSnapshot } from '../src/profile-schema.mjs';

const files = await readdir('dist');
for (const file of ['classic.html', 'app.mjs', 'workspace.mjs', 'session-gate.mjs', 'memory-panel.mjs', 'goal-planner.mjs']) {
  assert.ok(!files.includes(file), file + ' must not ship');
}
assert.equal(await readFile('dist/index.html', 'utf8'), await readFile('dist/next.html', 'utf8'));
const server = await startAtelierNode();
let browser, engineMissing = false;
try {
  const token = (await (await fetch(server.url + '/api/session')).json()).token;
  const api = async (path, body) => {
    const result = await fetch(server.url + '/api/' + path, {
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      method: body ? 'POST' : 'GET', body: JSON.stringify(body),
    });
    assert.ok(result.ok, path + ' ' + result.status);
    return result.json();
  };
  browser = await launchEngine(requestedEngines()[0]);
  if (!browser) { engineMissing = true; throw new Error('engine not installed'); }
  const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', dialog => dialog.accept());
  const go = async name => {
    await page.goto(server.url + '/#/' + name);
    await page.locator('#view[aria-busy=false]').waitFor();
    assert.equal(await page.locator('a[href*="classic.html"]').count(), 0);
    assert.equal(await page.getByText(/旧版高级工具/).count(), 0);
  };
  const click = name => page.getByRole('button', { name, exact: true }).first().click();
  await page.goto(server.url + '/classic.html#/sync');
  await page.getByText('设备与冲突处理').click();
  const bundleDownload = page.waitForEvent('download');
  await click('导出同步包');
  await page.getByLabel('选择同步包').setInputFiles(await (await bundleDownload).path());
  await click('导入同步包');
  await page.getByText('已完成同步。').waitFor();
  await page.getByPlaceholder('设备名称').fill('Tablet');
  assert.ok(['/', '/next.html'].includes(new URL(page.url()).pathname));
  await click('创建同步令牌');
  await page.getByLabel('只读同步令牌').waitFor();
  await click('隐藏令牌');
  await page.reload();
  await page.getByText('设备与冲突处理').click();
  await page.getByText('Tablet', { exact: true }).waitFor();
  await click('撤销令牌');
  await page.getByText('已撤销', { exact: true }).waitFor();
  assert.equal((await api('sync/peers')).peers[0].revoked, true);
  await go('knowledge');
  await page.getByPlaceholder('搜索航空知识').fill('787');
  await page.getByText(/同属波音/).waitFor();
  await go('coverage');
  await page.getByText('数据来源与更新时间').click();
  await page.getByText('查看来源', { exact: true }).first().waitFor();
  await page.getByText('历史航班月报').click();
  await page.getByLabel('出发机场', { exact: true }).fill('CLT');
  await page.getByLabel('到达机场', { exact: true }).fill('LHR');
  await click('查询月度执行情况');
  await page.getByText(/班 · 旅客/).first().waitFor();
  await go('billing');
  await click('生成用量账单');
  await click('对账');
  await page.getByText('对账通过').waitFor();
  const download = page.waitForEvent('download');
  await click('下载账单');
  const statement = JSON.parse(await readFile(await (await download).path(), 'utf8'));
  assert.equal(statement.charge, 'none');
  await go('circle');
  await page.getByText('尚未添加同行者。').waitFor();
  const peer = await startAtelierNode();
  try {
    const auth = (await (await fetch(peer.url + '/api/session')).json()).token;
    const post = async (path, body) => {
      const result = await fetch(peer.url + '/api/circle/' + path, { method: 'POST',
        headers: { Authorization: 'Bearer ' + auth, 'Content-Type': 'application/json' },
        body: JSON.stringify(body) });
      assert.ok(result.ok, path + ' ' + result.status);
    };
    await post('identity', { handle: 'southstar', displayName: 'South Star', avatarTone: 'sky' });
    await post('passport/publish', { snapshot: sealSnapshot({
      snapshotVersion: 3, kind: 'aerion-public', generatedAt: '2026-01-01T00:00:00.000Z',
      taxonomyVersion: '2026.12.1', aggregates: {flights: 0, airports: 0, airlines: 0, aircraft: 0, km: 0},
      coverage: {airlines: {seen: 0, total: 100}, aircraft: {seen: 0, total: 100}, families: {seen: 0, total: 20}},
      airlines: [], aircraft: [], revokedAt: null,
    }) });
    const file = await (await fetch(peer.url + '/passport.json')).text();
    await page.locator('.workspace-controls input[type=file]').setInputFiles({
      name: 'passport.json', mimeType: 'application/json', buffer: Buffer.from(file),
    });
    await click('导入圈子文件');
    await page.getByText('South Star', { exact: true }).waitFor();
    await page.reload();
    await click('移除护照');
    await page.getByText('尚未添加同行者。').waitFor();
    assert.equal((await api('circle/status')).passports.length, 0);
  } finally { await peer.close(); }
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
  // Stop the atelier node instead of emulating an offline context. The
  // service worker's network-first fetch then fails for real (the node's
  // responses are Cache-Control: no-store, so nothing short-circuits to the
  // HTTP cache) and falls back to the cached shell in src/sw.js, which is the
  // same product code path as a true outage. Killing the node also tears down
  // every keep-alive socket with the process, and startAtelierNode's close()
  // stays idempotent for the finally below. Playwright's setOffline(true)
  // combined with a document navigation makes WebKit fail with an internal
  // error; a stopped server exercises the same fallback without that defect.
  const offlineDocuments = [];
  page.on('response', response => {
    if (response.request().isNavigationRequest() && new URL(response.request().url()).pathname === '/classic.html') {
      offlineDocuments.push(response);
    }
  });
  await server.close();
  await page.goto(server.url + '/classic.html#/ledger');
  assert.equal(offlineDocuments.length, 1, 'the offline classic bookmark navigation produced one document response');
  assert.equal(offlineDocuments[0].fromServiceWorker(), true, 'the offline shell must be answered by the service worker');
  await page.locator('#archive-banner:not([hidden])').waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.dataset.archiveMode), 'mirror');
  assert.equal(await page.evaluate(() => window.aerionCapabilities.edits), false);
  assert.equal(await page.locator('#flight-form').count(), 0);
  assert.deepEqual(errors, []);
  console.log('PASS native-only build, old bookmark, device token lifecycle, knowledge, coverage, statements and signed passport exchange');
} catch (error) {
  // The engine-missing case must fail the gate, not skip it, and must run
  // this catch so the finally below still tears the node down.
  if (!engineMissing) throw error;
  console.error('atelier-only-smoke: FAIL (no engine ran: ' + error.message + ')');
  process.exitCode = 1;
} finally { await browser?.close(); await server.close(); }

const tenant = await startAtelierNode({ tenancy: true });
let client;
try {
  client = await launchEngine(requestedEngines()[0]);
  if (!client) { engineMissing = true; throw new Error('engine not installed'); }
  const page = await client.newPage({ locale: 'zh-CN' });
  page.setDefaultTimeout(12000);
  page.on('dialog', dialog => dialog.accept());
  const base = tenant.url;
  const issues = [];
  page.on('response', response => {
    if (response.status() >= 400) issues.push(response.status() + ' ' + response.request().resourceType());
    assert.ok(!new URL(response.url()).pathname.startsWith('/api/sentinel/'), 'closed alerts must not load private data');
  });
  page.on('pageerror', error => issues.push(error.name));

  const response = await page.request.post(base + '/api/session/claim', {
    headers: { Origin: base }, data: { name: 'Hugo', email: 'owner@example.com', workspaceName: '主档案' },
  });
  assert.equal(response.status(), 200);
  await page.goto(base + '/#/settings');
  // The account disclosure moves when the asynchronous workspace list above
  // it is painted. Anchor every interaction to the newly loaded session.
  const ready = page.locator('#atelier-settings[data-state="ready"]');
  // Let first install finish before workspace writes trigger document reloads.
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
  const expectReady = async () => {
    await ready.waitFor().catch(async error => {
      const state = await page.locator('#atelier-settings').evaluateAll(nodes => nodes[0]?.dataset.state);
      throw Error('Workspace settings state ' + (state || 'absent') + ', errors ' + JSON.stringify(issues), { cause: error });
    });
    await page.waitForLoadState('networkidle');
  };
  const open = async () => {
    await expectReady();
    const account = page.locator('details').filter({ has: page.locator('summary').filter({ hasText: '登录方式与工作区管理' }) });
    if (!await account.evaluate(el => el.open)) await page.getByText('登录方式与工作区管理').click();
    await page.getByPlaceholder('新工作区名称').waitFor();
  };
  const reloadAfter = async label => {
    const loaded = page.waitForEvent('load');
    await page.getByText(label, { exact: true }).click();
    await loaded;
    await expectReady();
  };
  await open();
  await page.getByPlaceholder('新工作区名称').fill('临时工作区');
  await reloadAfter('创建空白工作区');
  await page.locator('#atelier-settings-workspaces').getByText(/临时工作区/).waitFor();
  await open();
  await page.getByText('导出并删除工作区 · 临时工作区').click();
  const field = page.getByPlaceholder('输入完整名称以确认');
  await field.fill('主档案');
  await page.getByText('导出并删除', { exact: true }).click();
  await page.getByText('工作区名称不匹配。').waitFor();
  await field.fill('临时工作区');
  await reloadAfter('导出并删除');
  const list = await (await page.request.get(base + '/api/workspaces')).json();
  assert.deepEqual(list.workspaces.map(row => row.name), ['主档案']);
  await open();
  const backup = await (await page.request.get(base + '/api/backup')).body();
  await page.getByPlaceholder('新工作区名称').fill('恢复的工作区');
  await page.getByLabel('选择备份', { exact: true }).setInputFiles({ name: 'backup.json', mimeType: 'application/json', buffer: backup });
  await reloadAfter('从备份创建');
  await page.locator('#atelier-settings-workspaces').getByText(/恢复的工作区/).waitFor();
  console.log('PASS temporary workspace creation, exact-name guard, server backup before deletion and restore into a new workspace');
} catch (error) {
  if (!engineMissing) throw error;
  console.error('atelier-only-smoke: FAIL (no engine ran: ' + error.message + ')');
  process.exitCode = 1;
} finally { await client?.close(); await tenant.close(); }
