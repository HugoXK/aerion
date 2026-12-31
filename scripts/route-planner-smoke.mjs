import assert from 'node:assert/strict';
import { launchEngine, requestedEngines } from './browser-engine.mjs';
import { startAtelierNode } from './atelier-node.mjs';

const server = await startAtelierNode();
let browser, engineMissing = false;
try {
  browser = await launchEngine(requestedEngines()[0]);
  if (!browser) { engineMissing = true; throw new Error('engine not installed'); }
  const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(14000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', req => {
    if (req.url().includes('classic.html')) errors.push(req.url());
  });
  let resume;
  const ready = new Promise(resolve => { resume = resolve; });
  await page.route('**/entity-combobox.mjs*', async route => {
    await ready;
    await route.continue();
  }, { times: 1 });
  await page.goto(server.url + '/#/explore');
  const panel = page.locator('.route-discovery');
  await panel.locator('summary').click();
  await panel.locator('[name=month]').selectOption('2026-09');
  const from = panel.locator('[name=origin]');
  const to = panel.locator('[name=destination]');
  const search = panel.locator('button[type=submit]');
  const cards = panel.locator('form > .route-options .route-choice');
  await from.focus();
  await page.keyboard.type('CL');
  resume();
  await panel.locator('[name=origin][role=combobox]').waitFor();
  await page.keyboard.type('T');
  assert.equal(await from.inputValue(), 'CLT');
  await to.fill('LHR');
  await to.press('Escape');
  assert.equal(await to.inputValue(), 'LHR');
  await search.click();
  await cards.first().getByRole('heading', { name: 'CLT → LHR' }).waitFor();
  await panel.locator('[name=avoid]').fill(await cards.first().locator('a').first().innerText());
  assert.equal(await cards.count(), 0);
  await panel.locator('[name=avoid]').fill('');
  await from.fill('FLL');
  await to.fill('JFK');
  await panel.locator('[name=maxConnections]').selectOption('1');
  await panel.locator('[name=newCarrier]').check();
  await search.click();
  await cards.nth(1).waitFor();
  assert.equal(await cards.first().locator('a').count(), 2);
  for (let i = 0; i < 2; i++) await cards.nth(i).locator('button[aria-pressed]').click();
  const compared = panel.locator('section .route-choice');
  assert.equal(await compared.count(), 2);
  await compared.first().locator('button').click();
  assert.equal(await compared.count(), 1);
  assert.ok(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  await panel.getByText('交换机场').click();
  assert.equal(await from.inputValue(), 'JFK');
  assert.equal(await compared.count(), 0);
  await to.fill('JFK');
  await search.click();
  await panel.getByText('请选择有效且不同的机场。').waitFor();
  await to.fill('');
  await search.click();
  await cards.first().waitFor();
  const airport = (await cards.first().locator('h3').innerText()).split(' → ').at(-1);
  await cards.first().getByText('收藏目的机场').click();
  await page.waitForURL(url => url.hash === '#/favorites' && !url.pathname.endsWith('classic.html'));
  // Favorites starts two registry reads after hash navigation. Verify the
  // first paint and let them settle before exercising a full document reload.
  await page.getByText('机场 · ' + airport, { exact: true }).waitFor();
  await page.waitForLoadState('networkidle');
  await page.reload();
  await page.getByText('机场 · ' + airport, { exact: true }).waitFor();
  assert.deepEqual(errors, []);
  console.log('PASS planner: nonstop, transfers, compare, reset, validation, open destination at 390px');
} catch (error) {
  // The engine-missing case must fail the gate, not skip it, and must run
  // this catch so the finally below still tears the node down.
  if (!engineMissing) throw error;
  console.error('route-planner-smoke: FAIL (no engine ran: ' + error.message + ')');
  process.exitCode = 1;
} finally {
  await browser?.close();
  await server.close();
}
