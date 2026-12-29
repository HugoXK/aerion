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
const server = spawn('python3', ['server/service.py', '--cloud', '--port', String(PORT),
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

  // 1. A cloud workspace starts on the free tenant plan; nothing is charged.
  const status = (await call('/api/billing/status', {token})).data;
  assert.equal(status.deployment, 'cloud');
  assert.equal(status.plan, 'free');
  assert.equal(status.subscription.plan, 'free');
  assert.equal(status.subscription.status, 'active');
  assert.equal(status.provider.status, 'not_connected');
  assert.equal(status.charged, false);
  assert.equal(status.usage.planLimit, 10);
  const plans = Object.fromEntries(status.plans.map(plan => [plan.id, plan]));
  assert.deepEqual(Object.keys(plans), ['free', 'pro', 'crew', 'supporter']);
  assert.equal(plans.free.current, true);
  assert.equal(plans.free.available, true);
  assert.equal(plans.free.researchBriefsPerMonth, 10);
  assert.equal(plans.pro.available, false);
  assert.equal(plans.pro.unavailableReason, 'payment_provider_unavailable');
  assert.ok(Object.values(plans).every(plan => plan.price.amount === null));

  // 1b. Scoped price-string check: only the billing page and the billing
  // directory code are scanned, so the legitimate goal budget-currency field
  // in test/fixtures/retired/workspace.html.txt (name="currency", placeholder="CNY") is not matched.
  const classic = await readFile(join(root, 'test/fixtures/retired/workspace.html.txt'), 'utf8');
  const billingStart = classic.indexOf('<section class="page billing-page" id="billing"');
  const billingEnd = classic.indexOf('<section class="page settings-page"', billingStart);
  assert.ok(billingStart > 0 && billingEnd > billingStart, 'the classic billing page exists');
  const billingPage = classic.slice(billingStart, billingEnd);
  assert.ok(!billingPage.includes('name="currency"'), 'goal budget currency stays outside the billing page');
  assert.ok(/<input name="currency"[^>]*placeholder="CNY"/.test(classic),
    'the legitimate goal budget-currency field remains in test/fixtures/retired/workspace.html.txt');
  const workspace = await readFile(join(root, 'src/workspace.mjs'), 'utf8');
  const billingCodeStart = workspace.indexOf('const billingPrice=');
  const billingCodeEnd = workspace.indexOf("window.addEventListener('aerion-change'", billingCodeStart);
  assert.ok(billingCodeStart > 0 && billingCodeEnd > billingCodeStart, 'the classic billing directory code exists');
  const billingSurfaces = billingPage + '\n' + workspace.slice(billingCodeStart, billingCodeEnd);
  const pricePattern = /(?:[¥￥$€£]\s*\d|\b(?:CNY|USD|EUR|GBP|RMB)\s*\d|\d[\d.,]*\s*(?:元|美元|人民币|USD|CNY|EUR|GBP)\b|\d[\d.,]*\s*\/\s*(?:月|年|mo|month|yr|year)\b)/i;
  assert.doesNotMatch(billingSurfaces, pricePattern, 'billing surfaces carry no numeric subscription price');

  // 1c. Provider cost never appears in a workspace billing response, and a
  // single-user node without an operator token has no operator cost route.
  assert.ok(!JSON.stringify(status).includes('providerSpend'));
  assert.ok(!JSON.stringify(status).includes('costMinor'));
  assert.ok(!JSON.stringify(status).includes('perTask'));
  assert.equal((await call('/api/admin/provider-cost')).status, 404,
    'a node without an operator token exposes no operator provider-cost route');

  // 2. A paid plan is refused without a provider; free stays the current plan.
  const upgrade = await call('/api/billing/subscription', {token, body: {plan: 'pro'}});
  assert.equal(upgrade.status, 409, JSON.stringify(upgrade.data));
  assert.equal(upgrade.data.code, 'payment_provider_unavailable');
  assert.equal((await call('/api/billing/subscription', {token})).data.plan, 'free');

  // 3. An optional self-cap narrows the plan quota; both errors are typed.
  assert.equal((await call('/api/billing/budget', {token,
    body: {researchBriefsPerMonth: 2}})).data.budget, 2);
  assert.equal((await call('/api/research', {token, body: brief('Budget one')})).status, 200);
  assert.equal((await call('/api/research', {token, body: brief('Budget two')})).status, 200);
  const blocked = await call('/api/research', {token, body: brief('Budget three')});
  assert.equal(blocked.status, 409, JSON.stringify(blocked.data));
  assert.equal(blocked.data.code, 'research_budget_exhausted');

  await call('/api/billing/budget', {token, body: {researchBriefsPerMonth: null}});
  for (let index = 3; index <= 10; index++) {
    assert.equal((await call('/api/research', {token, body: brief('Quota ' + index)})).status, 200);
  }
  const exhausted = await call('/api/research', {token, body: brief('Quota 11')});
  assert.equal(exhausted.status, 409, JSON.stringify(exhausted.data));
  assert.equal(exhausted.data.code, 'plan_quota_exhausted');
  await call('/api/billing/budget', {token, body: {researchBriefsPerMonth: 10}});

  // 4. The invoice is plan-aware, unpriced, hash-checked and reconciled.
  const month = new Date().toISOString().slice(0, 7);
  const issued = (await call('/api/billing/invoices', {token, body: {month}})).data;
  assert.equal(issued.format, 'aerion-invoice-v1');
  assert.equal(issued.plan, 'free');
  assert.equal(issued.subscription.plan, 'free');
  assert.equal(issued.charge, 'none');
  assert.equal(issued.amountMinor, null);
  assert.equal(issued.pricing, 'unpublished');
  assert.equal(issued.collection, 'not_collected');
  assert.equal(issued.usage.researchBriefs, 10);
  assert.equal(issued.contentHash.length, 64);
  const reconciled = (await call('/api/billing/invoices/' + month + '/reconcile', {token})).data;
  assert.equal(reconciled.ok, true, JSON.stringify(reconciled));
  assert.ok(!JSON.stringify(issued).includes('Quota 1'));
  assert.ok(!JSON.stringify(issued).includes('notes'));

  // 5. The key is stored without ever being returned; rotation changes it.
  const first = (await call('/api/billing/key', {token,
    body: {key: 'billing-smoke-key-0001'}})).data;
  assert.equal(first.configured, true);
  assert.ok(first.fingerprint.startsWith('sha256:'));
  assert.ok(!JSON.stringify(first).includes('billing-smoke-key-0001'));
  const second = (await call('/api/billing/key', {token,
    body: {key: 'billing-smoke-key-0002'}})).data;
  assert.notEqual(first.fingerprint, second.fingerprint);

  // 6. Browser readout, invoice download, reconciliation and key management.
  await mkdir(join(root, '.tmp/billing'), {recursive: true});
  browser = await chromium.launch({headless: true,
    ...(process.env.CHROME_PATH ? {executablePath: process.env.CHROME_PATH} : {})});
  const page = await browser.newPage({locale: 'zh-CN', viewport: {width: 1440, height: 1000}});
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('dialog', dialog => dialog.accept());
  await page.goto(base + '/classic.html#/billing');
  await page.locator('#billing-badge').getByText('云端 · Free').waitFor();
  await page.locator('#billing-status').getByText(/Free/).waitFor();
  await page.locator('#billing-status').getByText(/暂不收费/).waitFor();
  await page.locator('#billing-metrics').getByText('本月新研究').waitFor();
  await page.locator('#billing-plan-list').getByText('Free', {exact: true}).waitFor();
  await page.locator('#billing-plan-list').getByText('每月 10 个新研究任务', {exact: true}).first().waitFor();
  await page.locator('#billing-budget-badge').getByText('已达上限').waitFor();
  assert.ok(!(await page.locator('body').innerText()).includes('billing-smoke-key-0002'));

  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.locator('#billing-statements-body').getByRole('button', {name: '下载'}).click(),
  ]);
  const invoice = JSON.parse(await readFile(await download.path(), 'utf8'));
  assert.equal(invoice.charge, 'none');
  assert.equal(invoice.plan, 'free');
  assert.equal(invoice.usage.researchBriefs, 10);

  await page.locator('#billing-statements-body').getByRole('button', {name: '对账'}).click();
  await page.locator('#billing-statement-detail').getByText('对账通过').waitFor();
  assert.doesNotMatch(await page.locator('#billing-statement-detail').innerText(), /charge = none/);
  await page.locator('#billing-statement-detail').getByText(/没有扣款/).waitFor();

  await page.locator('#billing-key-value').fill('billing-smoke-key-0003');
  await page.locator('#billing-key-form').getByRole('button', {name: '保存并轮换'}).click();
  await page.locator('#billing-key-badge').getByText('已配置').waitFor();
  await page.locator('#billing-key-status').getByText(/sha256:/).waitFor();
  assert.ok(!(await page.locator('body').innerText()).includes('billing-smoke-key-0003'));

  await page.getByRole('button', {name: '关闭自限'}).click();
  await page.locator('#billing-budget-badge').getByText('默认关闭').waitFor();
  await page.locator('#billing-budget-status').getByText('未设置自限').waitFor();

  await page.evaluate(() => { const status = document.getElementById('status'); if (status) status.textContent = ''; });
  await page.screenshot({path: join(root, '.tmp/billing/panel-1440.png'), fullPage: true});
  await page.setViewportSize({width: 390, height: 900});
  await page.screenshot({path: join(root, '.tmp/billing/panel-390.png'), fullPage: true});
  await page.emulateMedia({colorScheme: 'dark'});
  await page.screenshot({path: join(root, '.tmp/billing/panel-390-dark.png'), fullPage: true});
  assert.deepEqual(errors, []);

  // Native controls round-trip a zero limit and restore the plan allowance.
  await page.goto(base + '/#/billing');
  const limit = page.getByLabel('每月新增研究任务上限');
  await limit.fill('10001');
  assert.equal(await limit.evaluate(input => input.checkValidity()), false);
  await limit.fill('0');
  await page.getByRole('button', { name: '保存上限', exact: true }).click();
  await page.getByText('已保存上限。').waitFor();
  assert.equal((await call('/api/billing/budget', {token})).data.budget, 0);
  await page.reload();
  await page.getByText('自设月上限 · 0').waitFor();
  assert.equal(await limit.inputValue(), '0');
  await page.getByRole('button', { name: '取消自设上限' }).click();
  await page.getByText('已恢复套餐额度。').waitFor();
  const restored = (await call('/api/billing/budget', {token})).data;
  assert.equal(restored.budget, null);
  assert.equal(restored.limit, restored.planLimit);
  assert.ok(['/', '/next.html'].includes(new URL(page.url()).pathname));
  assert.deepEqual(errors, []);

  // 7. Revocation is available and the invoice remains in the tenant ledger.
  const revoked = (await call('/api/billing/key/revoke', {token, body: {}})).data;
  assert.equal(revoked.configured, false);
  const after = (await call('/api/billing/status', {token})).data;
  assert.equal(after.key.configured, false);
  assert.equal(after.invoices.length, 1);

  console.log('PASS billing: cloud plan, quota, provider refusal, unpriced invoice, reconciliation, key rotation, browser readout.');
} finally {
  await browser?.close();
  server.kill('SIGTERM');
  await delay(100);
  server.kill('SIGKILL');
  await rm(temp, {recursive: true, force: true});
}
