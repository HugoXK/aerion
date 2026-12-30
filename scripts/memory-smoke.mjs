import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { launchEngine, requestedEngines } from './browser-engine.mjs';
import { startAtelierNode } from './atelier-node.mjs';

const server = await startAtelierNode();
let browser, engineMissing = false;
try {
  browser = await launchEngine(requestedEngines()[0]);
  if (!browser) { engineMissing = true; throw new Error('engine not installed'); }
  const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', dialog => dialog.accept());
  const open = async () => {
    await page.goto(server.url + '/#/settings');
    // The reload below has to wait for the boot to finish. A navigation that
    // aborts an in-flight fetch is a page error on WebKit ("Fetch API cannot
    // load ... due to access control checks", measured on WebKit 26.0, #161),
    // and this gate asserts that no page error happened. Nothing is relaxed
    // here: the reload and every assertion after it are unchanged.
    await page.waitForLoadState('networkidle');
    await page.reload();
    await page.getByText('出行偏好', { exact: true }).click();
    await page.getByLabel('偏好内容').waitFor();
  };
  const save = async value => {
    await page.getByLabel('偏好内容').fill(value);
    await page.getByLabel('同意长期保存在此档案').check();
    await page.getByText('保存长期偏好', { exact: true }).click();
    await page.getByText('出行偏好已更新。').waitFor();
  };
  await open();
  await save('FLL');
  await open();
  await page.getByText('FLL', { exact: true }).waitFor();
  await page.getByText('编辑偏好').click();
  await save('CLT');
  await open();
  const download = page.waitForEvent('download');
  await page.getByText('导出全部偏好').click();
  const payload = JSON.parse(await readFile(await (await download).path(), 'utf8'));
  assert.deepEqual(payload.items.map(row => row.value), ['CLT']);
  await page.goto(server.url + '/#/explore');
  const planner = page.locator('.route-discovery');
  await planner.locator('summary').click();
  await planner.locator('[name=month]').selectOption('2026-09');
  await planner.locator('[name=destination]').fill('LHR');
  await planner.locator('button[type=submit]').click();
  await planner.getByText('已参考 · 出发机场 · CLT').waitFor();
  await planner.locator('[name=useMemory]').uncheck();
  await planner.locator('[name=origin]').fill('CLT');
  await planner.locator('button[type=submit]').click();
  await planner.locator('.route-choice').first().waitFor();
  assert.equal(await planner.getByText(/已参考/).count(), 0);
  await open();
  await page.getByText('删除偏好').click();
  await page.getByText('出行偏好已更新。').waitFor();
  await open();
  await page.getByText('暂无匹配的偏好。').waitFor();
  assert.deepEqual(errors, []);
  console.log('PASS memory: save, reload, edit, export, applied origin, one-run bypass, delete');
} catch (error) {
  // The engine-missing case must fail the gate, not skip it, and must run
  // this catch so the finally below still tears the node down.
  if (!engineMissing) throw error;
  console.error('memory-smoke: FAIL (no engine ran: ' + error.message + ')');
  process.exitCode = 1;
} finally {
  await browser?.close();
  await server.close();
}
