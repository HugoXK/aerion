import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdir, mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {chromium} from 'playwright';

const PORT = Number(process.env.BILLING_PORT || 4314);
const root = new URL('..', import.meta.url).pathname;
const temp = await mkdtemp(join(tmpdir(), 'aerion-billing-'));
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

async function call(path, {token, body, method} = {}) {
  const response = await fetch(base + path, {
    method: method || (body === undefined ? 'GET' : 'POST'),
    headers: {
      Accept: 'application/json',
      ...(body === undefined ? {} : {'Content-Type': 'application/json'}),
      ...(token ? {Authorization: 'Bearer ' + token} : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data = {};
  try { data = await response.json(); } catch {}
  return {status: response.status, data};
}

const brief = title => ({title, origins: ['PVG'], maxKm: 2000});

let browser;
try {
  await ready();
  const token = (await call('/api/session')).data.token;

  // 1. Local is free, uncharged and unlimited by default.
  const status = (await call('/api/billing/status', {token})).data;
  assert.equal(status.plan, 'local');
  assert.equal(status.charged, false);
  assert.equal(status.usage.budget, null);
  const plans = Object.fromEntries(status.plans.map(plan => [plan.id, plan]));
  assert.equal(plans.local.available, true);
  assert.equal(plans.local.researchBriefsPerMonth, null);
  assert.equal(plans.free.available, false);
  assert.equal(plans.free.researchBriefsPerMonth, 10);
  assert.ok(Object.values(plans).every(plan => plan.price.amount === null));

  // 2. A voluntary budget blocks only new briefs, with a typed error.
  assert.equal((await call('/api/billing/budget', {token,
    body: {researchBriefsPerMonth: 2}})).data.budget, 2);
  assert.equal((await call('/api/research', {token, body: brief('Budget one')})).status, 200);
  assert.equal((await call('/api/research', {token, body: brief('Budget two')})).status, 200);
  const blocked = await call('/api/research', {token, body: brief('Budget three')});
  assert.equal(blocked.status, 409, JSON.stringify(blocked.data));
  assert.equal(blocked.data.code, 'research_budget_exhausted');

  // 3. The statement is zero-charge, hash-checked and reconciled.
  const month = new Date().toISOString().slice(0, 7);
  const issued = (await call('/api/billing/statements', {token, body: {month}})).data;
  assert.equal(issued.format, 'aerion-statement-v1');
  assert.equal(issued.charge, 'none');
  assert.equal(issued.amountMinor, null);
  assert.equal(issued.usage.researchBriefs, 2);
  assert.equal(issued.contentHash.length, 64);
  const reconciled = (await call('/api/billing/statements/' + month + '/reconcile', {token})).data;
  assert.equal(reconciled.ok, true, JSON.stringify(reconciled));
  assert.ok(!JSON.stringify(issued).includes('Budget one'));
  assert.ok(!JSON.stringify(issued).includes('notes'));

  // 4. The key is stored without ever being returned; rotation changes it.
  const first = (await call('/api/billing/key', {token,
    body: {key: 'billing-smoke-key-0001'}})).data;
  assert.equal(first.configured, true);
  assert.ok(first.fingerprint.startsWith('sha256:'));
  assert.ok(!JSON.stringify(first).includes('billing-smoke-key-0001'));
  const second = (await call('/api/billing/key', {token,
    body: {key: 'billing-smoke-key-0002'}})).data;
  assert.notEqual(first.fingerprint, second.fingerprint);

  // 5. Browser readout, statement download, reconciliation and key management.
  await mkdir(join(root, '.tmp/billing'), {recursive: true});
  browser = await chromium.launch({headless: true,
    ...(process.env.CHROME_PATH ? {executablePath: process.env.CHROME_PATH} : {})});
  const page = await browser.newPage({viewport: {width: 1440, height: 1000}});
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('dialog', dialog => dialog.accept());
  await page.goto(base + '/#/billing');
  await page.locator('#billing-badge').getByText('本机 · 不收费').waitFor();
  await page.locator('#billing-status').getByText(/Local 计划/).waitFor();
  await page.locator('#billing-metrics').getByText('本月新研究').waitFor();
  await page.locator('#billing-plan-list').getByText('Local', {exact: true}).waitFor();
  await page.locator('#billing-plan-list').getByText('每月 10 个新研究任务', {exact: true}).first().waitFor();
  await page.locator('#billing-budget-badge').getByText('已达上限').waitFor();
  assert.ok(!(await page.locator('body').innerText()).includes('billing-smoke-key-0002'));

  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.locator('#billing-statements-body').getByRole('button', {name: '下载'}).click(),
  ]);
  const statement = JSON.parse(await readFile(await download.path(), 'utf8'));
  assert.equal(statement.charge, 'none');
  assert.equal(statement.usage.researchBriefs, 2);

  await page.locator('#billing-statements-body').getByRole('button', {name: '对账'}).click();
  await page.locator('#billing-statement-detail').getByText('对账通过').waitFor();
  await page.locator('#billing-statement-detail').getByText('charge = none').waitFor();

  await page.locator('#billing-key-value').fill('billing-smoke-key-0003');
  await page.locator('#billing-key-form').getByRole('button', {name: '保存并轮换'}).click();
  await page.locator('#billing-key-badge').getByText('已配置').waitFor();
  await page.locator('#billing-key-status').getByText(/sha256:/).waitFor();
  assert.ok(!(await page.locator('body').innerText()).includes('billing-smoke-key-0003'));

  await page.getByRole('button', {name: '关闭上限'}).click();
  await page.locator('#billing-budget-badge').getByText('默认关闭').waitFor();
  await page.locator('#billing-budget-status').getByText('预算关闭').waitFor();

  await page.evaluate(() => { const status = document.getElementById('status'); if (status) status.textContent = ''; });
  await page.screenshot({path: join(root, '.tmp/billing/panel-1440.png'), fullPage: true});
  await page.setViewportSize({width: 390, height: 900});
  await page.screenshot({path: join(root, '.tmp/billing/panel-390.png'), fullPage: true});
  await page.emulateMedia({colorScheme: 'dark'});
  await page.screenshot({path: join(root, '.tmp/billing/panel-390-dark.png'), fullPage: true});
  assert.deepEqual(errors, []);

  // 6. Revocation is available and the statement remains in the local ledger.
  const revoked = (await call('/api/billing/key/revoke', {token, body: {}})).data;
  assert.equal(revoked.configured, false);
  const after = (await call('/api/billing/status', {token})).data;
  assert.equal(after.key.configured, false);
  assert.equal(after.statements.length, 1);

  console.log('PASS billing: local plan, optional budget, zero-charge statement, reconciliation, key rotation, browser readout.');
} finally {
  await browser?.close();
  server.kill('SIGTERM');
  await delay(100);
  server.kill('SIGKILL');
  await rm(temp, {recursive: true, force: true});
}
