import {chromium} from 'playwright';
import {spawn} from 'node:child_process';
import {mkdtemp, readdir, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';

// The operator console in a real browser against a real node. The node has an
// admin token; a second node has none, so the "no console here" answer is the
// one an operator meets on a node that was never configured.
const PORT = Number(process.env.ADMIN_PORT || 4195);
const PLAIN_PORT = Number(process.env.ADMIN_PLAIN_PORT || 4194);
const base = `http://127.0.0.1:${PORT}`;
const plainBase = `http://127.0.0.1:${PLAIN_PORT}`;
const ADMIN = 'admin-' + '0123456789abcdef'.repeat(2);
const temp = await mkdtemp(join(tmpdir(), 'aerion-admin-'));
const plainTemp = await mkdtemp(join(tmpdir(), 'aerion-admin-plain-'));
const env = {
  ...process.env,
  AERION_GITHUB_CLIENT_ID: '',
  AERION_GITHUB_CLIENT_SECRET: '',
  AERION_PUBLIC_ORIGIN: '',
  AERION_BOOTSTRAP_TOKEN: '',
};
const server = spawn('python3', ['server/service.py', '--port', String(PORT), '--tenancy', '--db', join(temp, 'workspace.db')], {
  stdio: 'inherit',
  env: {...env, AERION_ADMIN_TOKEN: ADMIN},
});
const plain = spawn('python3', ['server/service.py', '--port', String(PLAIN_PORT), '--tenancy', '--db', join(plainTemp, 'workspace.db')], {
  stdio: 'inherit',
  env: {...env, AERION_ADMIN_TOKEN: ''},
});

const NOTE = 'ADMIN-CONSOLE-PRIVATE-NOTE';

async function call(path, {token, body, method, origin = base} = {}) {
  const headers = {Accept: 'application/json'};
  if (token) headers.Authorization = 'Bearer ' + token;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(origin + path, {
    method: method || (body === undefined ? 'GET' : 'POST'),
    headers,
    ...(body === undefined ? {} : {body: JSON.stringify(body)}),
  });
  let data = {};
  try { data = await response.json(); } catch {}
  return {status: response.status, data, headers: response.headers};
}

async function ready(origin) {
  for (let i = 0; i < 80; i++) {
    try {
      if ((await fetch(origin + '/readyz')).ok) return;
    } catch {}
    await delay(100);
  }
  throw new Error('the service did not become ready: ' + origin);
}

let browser;
try {
  await ready(base);
  await ready(plainBase);

  // --- two tenants, a private note and a member session -------------------
  let response = await call('/api/session/claim', {body: {name: 'Hugo', email: 'owner@example.com', workspaceName: '主档案'}});
  assert.equal(response.status, 200);
  const owner = response.data.token;
  const main = response.data.workspace.id;
  response = await call('/api/workspaces', {token: owner, body: {name: '俱乐部档案'}});
  assert.equal(response.status, 200);
  const club = response.data.workspace.id;
  response = await call('/api/state', {token: owner, body: {revision: 0, state: {
    version: 2,
    missions: [],
    flights: [{id: 'admin-flight', date: '2026-01-02', from: 'PVG', to: 'SFO', status: 'flown',
      marketingCarrier: 'MU', aircraftActual: 'B789', flightNumber: 'MU1', note: NOTE}],
  }}});
  assert.equal(response.status, 200);
  response = await call('/api/session/switch', {token: owner, body: {workspaceId: club}});
  const clubOwner = response.data.token;
  response = await call(`/api/workspaces/${club}/invites`, {token: clubOwner,
    body: {email: 'viewer@example.com', name: '审阅者', role: 'viewer'}});
  assert.equal(response.status, 200);
  response = await call('/api/session/accept', {body: {token: response.data.token}});
  assert.equal(response.status, 200);
  const viewer = response.data.token;
  response = await call('/api/session/switch', {token: clubOwner, body: {workspaceId: main}});
  const mainOwner = response.data.token;
  response = await call(`/api/workspaces/${main}/invites`, {token: mainOwner,
    body: {email: 'pending@example.com', name: '待接受', role: 'viewer'}});
  assert.equal(response.status, 200);

  // --- the routes answer the admin token and nothing else ------------------
  for (const headers of [{}, {token: owner}, {token: 'wrong-' + '0'.repeat(40)}]) {
    response = await call('/api/admin/overview', headers);
    assert.equal(response.status, 401);
    assert.equal(response.data.code, 'admin_unauthorized');
  }
  response = await call('/api/admin/overview', {token: ADMIN});
  assert.equal(response.status, 200);
  assert.equal(response.data.counts.workspaces, 2);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  response = await call('/api/admin/overview', {token: ADMIN, origin: plainBase});
  assert.equal(response.status, 404, 'a node without the token has no console');

  // --- the console in a browser -------------------------------------------
  browser = await chromium.launch({headless: true, ...(process.env.CHROME_PATH ? {executablePath: process.env.CHROME_PATH} : {})});
  const context = await browser.newContext({viewport: {width: 1440, height: 1000}});
  const page = await context.newPage();
  const errors = [];
  const adminRequests = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => {
    if (request.url().includes('/api/admin/')) adminRequests.push(request.headers());
  });

  await page.goto(base + '/admin.html');
  await page.locator('#admin-connect-panel').waitFor();
  assert.equal(await page.locator('#admin-overview').isVisible(), false, 'nothing is shown before the token');
  assert.equal(await page.locator('#admin-token').getAttribute('type'), 'password');
  await page.locator('#admin-token').fill('wrong-' + '0'.repeat(40));
  await page.locator('#admin-connect button[type=submit]').click();
  await page.locator('#admin-status').filter({hasText: '令牌无效'}).waitFor();
  assert.equal(await page.locator('#admin-token').inputValue(), '', 'a refused token is dropped from the page');
  assert.equal(await page.locator('#admin-overview').isVisible(), false);

  await page.locator('#admin-token').fill(ADMIN);
  await page.locator('#admin-connect button[type=submit]').click();
  await page.locator('#admin-overview').waitFor();
  await page.locator('#admin-workspace-table tbody tr').first().waitFor();
  assert.equal(await page.locator('#admin-workspace-table tbody tr').count(), 2);
  assert.match(await page.locator('#admin-metrics').innerText(), /2\s*工作区/);
  assert.match(await page.locator('#admin-node').innerText(), /自建节点 · 注册策略：仅邀请/);
  assert.equal(await page.locator('#admin-detail').isVisible(), false, 'no workspace is selected yet');

  // The token is in memory only: no storage, no cookie, no address bar, no markup.
  const leaks = await page.evaluate(secret => ({
    local: Object.values(localStorage).join('|'),
    session: Object.values(sessionStorage).join('|'),
    cookie: document.cookie,
    href: location.href,
    html: document.documentElement.outerHTML,
  }), ADMIN);
  for (const [where, value] of Object.entries(leaks)) assert.equal(value.includes(ADMIN), false, where);
  assert.ok(adminRequests.length > 0);
  for (const headers of adminRequests) {
    assert.equal(headers.cookie, undefined, 'the console never sends a session cookie');
    assert.equal(typeof headers.authorization, 'string');
  }

  // Metadata only: nothing from the tenant's archive reaches the page.
  const shown = await page.content();
  for (const secret of [NOTE, 'admin-flight', 'MU1', 'B789', 'PVG', 'owner@example.com', 'viewer@example.com', 'aer1']) {
    assert.equal(shown.includes(secret), false, secret);
  }

  // --- one workspace in detail --------------------------------------------
  const mainRow = page.locator('#admin-workspace-table tbody tr').filter({hasText: '主档案'});
  await mainRow.getByRole('button', {name: '查看'}).click();
  await page.locator('#admin-detail').waitFor();
  assert.match(await page.locator('#admin-detail-summary').innerText(), /主档案 · 运行中/);
  assert.equal(await page.locator('#admin-members tbody tr').count(), 1);
  assert.match(await page.locator('#admin-members tbody tr').first().innerText(), /Hugo\s*所有者/);
  assert.equal(await page.locator('#admin-identities tbody tr').count(), 1);
  assert.match(await page.locator('#admin-identities tbody tr').first().innerText(), /没有身份绑定/);
  assert.equal(await page.locator('#admin-sessions tbody tr').count(), 1);
  assert.equal(await page.locator('#admin-suspend-form').isVisible(), true);
  assert.equal(await page.locator('#admin-resume-form').isVisible(), false);

  // --- the structure an assistive technology relies on ----------------------
  const structure = await page.evaluate(() => ({
    headings: document.querySelectorAll('h1').length,
    main: document.querySelectorAll('main').length,
    unlabelled: [...document.querySelectorAll('input')].filter(input => !input.labels?.length).map(input => input.id),
    namelessButtons: [...document.querySelectorAll('button')]
      .filter(button => !(button.textContent || '').trim() && !button.getAttribute('aria-label')).length,
    headerScopes: [...document.querySelectorAll('th')].every(cell => cell.getAttribute('scope') === 'col'),
    statusRole: document.getElementById('admin-status')?.getAttribute('role'),
    skipLink: document.querySelector('.skip-link')?.getAttribute('href'),
  }));
  assert.deepEqual(structure, {headings: 1, main: 1, unlabelled: [], namelessButtons: 0,
    headerScopes: true, statusRole: 'status', skipLink: '#admin-main'});

  // --- suspend: every session ends, nothing is deleted ---------------------
  const clubRow = page.locator('#admin-workspace-table tbody tr').filter({hasText: '俱乐部档案'});
  await clubRow.getByRole('button', {name: '查看'}).click();
  await page.locator('#admin-detail-summary').filter({hasText: '俱乐部档案'}).waitFor();
  await page.locator('#admin-suspend-reason').fill('abuse report');
  await page.locator('#admin-suspend-form button[type=submit]').click();
  await page.locator('#admin-status').filter({hasText: '已暂停，结束了 1 个会话'}).waitFor();
  assert.match(await page.locator('#admin-detail-summary').innerText(), /俱乐部档案 · 已暂停/);
  assert.match(await page.locator('#admin-detail-summary').innerText(), /abuse report/);
  assert.equal(await page.locator('#admin-resume-form').isVisible(), true);
  assert.equal(await page.locator('#admin-suspend-form').isVisible(), false);
  assert.match(await clubRow.innerText(), /已暂停/);
  assert.equal((await call('/api/state', {token: viewer})).status, 401, 'a suspended tenant loses every session');
  assert.equal((await call('/api/admin/workspaces/' + club, {token: ADMIN})).data.workspace.state, 'suspended');
  assert.match(await page.locator('#admin-metrics').innerText(), /1\s*已暂停/);

  // --- resume: the ways in work again, the ended sessions stay ended ------
  await page.locator('#admin-resume-form button[type=submit]').click();
  await page.locator('#admin-status').filter({hasText: '已恢复'}).waitFor();
  assert.match(await page.locator('#admin-detail-summary').innerText(), /俱乐部档案 · 运行中/);
  assert.equal((await call('/api/state', {token: viewer})).status, 401, 'a resumed tenant still signs in again');
  assert.equal((await call('/api/state', {token: mainOwner})).status, 200, 'the other tenant is not affected');

  // --- delete: the name must match, the export is written first ------------
  const exportsBefore = await readdir(join(temp, 'exports'));
  assert.equal(await page.locator('#admin-delete-button').isDisabled(), true);
  await page.locator('#admin-delete-confirm').fill('错误的名字');
  assert.equal(await page.locator('#admin-delete-button').isDisabled(), true, 'a wrong name cannot delete');
  await page.locator('#admin-delete-confirm').fill('俱乐部档案');
  assert.equal(await page.locator('#admin-delete-button').isDisabled(), false);
  await page.locator('#admin-delete-button').click();
  await page.locator('#admin-status').filter({hasText: '已导出并删除'}).waitFor();
  assert.match(await clubRow.innerText(), /已删除/);
  assert.equal(await page.locator('#admin-delete-form').isVisible(), false);
  const exportsAfter = await readdir(join(temp, 'exports'));
  assert.equal(exportsAfter.length, exportsBefore.length + 1);
  const exported = exportsAfter.find(name => !exportsBefore.includes(name));
  assert.match(exported, /^workspace-ws_[0-9a-f]{32}-\d{8}T\d{12}Z\.private\.json$/);
  assert.equal(JSON.parse(await readFile(join(temp, 'exports', exported), 'utf8')).format, 'aerion-workspace-v1');
  assert.equal((await call('/api/admin/workspaces/' + club, {token: ADMIN})).data.workspace.export, exported);

  // --- the last workspace is refused, and the refusal writes no export -------
  await mainRow.getByRole('button', {name: '查看'}).click();
  await page.locator('#admin-detail-summary').filter({hasText: '主档案'}).waitFor();
  await page.locator('#admin-delete-confirm').fill('主档案');
  await page.locator('#admin-delete-button').click();
  await page.locator('#admin-status').filter({hasText: '不能删除最后一个工作区'}).waitFor();
  assert.equal((await readdir(join(temp, 'exports'))).length, exportsAfter.length,
    'a refused deletion writes no export');
  assert.match(await mainRow.innerText(), /运行中/);

  // --- the audit trail of the operator's own actions ----------------------
  const audit = await page.locator('#admin-audit-list').innerText();
  for (const action of ['workspace.suspended', 'workspace.resumed', 'workspace.deleted']) {
    assert.match(audit, new RegExp(action.replace('.', '\\.')));
  }
  assert.equal(audit.includes('aer1'), false, 'the audit never shows a token');

  // --- a phone: the console stays usable and never overflows ---------------
  await page.setViewportSize({width: 390, height: 900});
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    'the console must not scroll sideways on a phone');
  assert.equal(await page.locator('#admin-connect-panel').isVisible(), true);
  if (process.env.PREVIEW_ADMIN) await page.screenshot({path: process.env.PREVIEW_ADMIN, fullPage: true});
  await page.setViewportSize({width: 1440, height: 1000});

  // --- disconnect and reload: the token is gone ---------------------------
  await page.locator('#admin-forget').click();
  await page.locator('#admin-status').filter({hasText: '已断开'}).waitFor();
  assert.equal(await page.locator('#admin-overview').isVisible(), false);
  await page.reload();
  await page.locator('#admin-connect-panel').waitFor();
  assert.equal(await page.locator('#admin-overview').isVisible(), false, 'a reload asks for the token again');

  // --- a node without the token says so ------------------------------------
  const plainContext = await browser.newContext({viewport: {width: 1440, height: 1000}});
  const plainPage = await plainContext.newPage();
  plainPage.on('pageerror', error => errors.push(error.message));
  await plainPage.goto(plainBase + '/admin.html');
  await plainPage.locator('#admin-token').fill(ADMIN);
  await plainPage.locator('#admin-connect button[type=submit]').click();
  await plainPage.locator('#admin-status').filter({hasText: '这个节点没有运营控制台'}).waitFor();
  assert.equal(await plainPage.locator('#admin-overview').isVisible(), false);

  // --- a copy of the page on a host that is not a node never sees the token --
  const staticContext = await browser.newContext({viewport: {width: 1440, height: 1000}});
  const staticPage = await staticContext.newPage();
  staticPage.on('pageerror', error => errors.push(error.message));
  const staticRequests = [];
  staticPage.on('request', request => staticRequests.push(request.url()));
  await staticPage.route('**/healthz', route => route.fulfill({status: 200, contentType: 'text/html',
    body: '<!doctype html><title>not a node</title>'}));
  await staticPage.goto(base + '/admin.html');
  await staticPage.locator('#admin-token').fill(ADMIN);
  await staticPage.locator('#admin-connect button[type=submit]').click();
  await staticPage.locator('#admin-status').filter({hasText: '这个来源不是 Aerion 节点'}).waitFor();
  assert.equal(staticRequests.some(url => url.includes('/api/admin/')), false,
    'the token is never sent to a host that is not a node');
  assert.equal(await staticPage.locator('#admin-overview').isVisible(), false);

  // --- a suspended workspace tells the traveller what happened -------------
  const gateContext = await browser.newContext({viewport: {width: 1440, height: 1000}});
  const gatePage = await gateContext.newPage();
  gatePage.on('pageerror', error => errors.push(error.message));
  await gatePage.route('**/api/session', route => route.fulfill({
    status: 403,
    contentType: 'application/json',
    body: JSON.stringify({error: 'This workspace is suspended', code: 'workspace_suspended', hosted: false,
      claim: false, signup: 'invite', github: {configured: false}}),
  }));
  await gatePage.goto(base + '/');
  await gatePage.getByRole('heading', {name: '打开飞行档案'}).waitFor();
  assert.match(await gatePage.locator('#gate-status').innerText(), /已被运营方暂停/);
  const callbackPage = await gateContext.newPage();
  callbackPage.on('pageerror', error => errors.push(error.message));
  await callbackPage.goto(base + '/?github_error=workspace_suspended');
  await callbackPage.getByRole('heading', {name: '打开飞行档案'}).waitFor();
  assert.match(await callbackPage.locator('#gate-status').innerText(), /已被运营方暂停/);

  assert.deepEqual(errors, []);
  console.log('PASS admin: token-only routes, memory-only token, metadata only, suspend and resume, export-before-delete, audit, phone layout, no-console node, non-node origin, suspended gate.');
} finally {
  await browser?.close();
  server.kill();
  plain.kill();
  await rm(temp, {recursive: true, force: true});
  await rm(plainTemp, {recursive: true, force: true});
}
