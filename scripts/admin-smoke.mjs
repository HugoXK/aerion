import {chromium} from 'playwright';
import {spawn} from 'node:child_process';
import {mkdir, mkdtemp, readdir, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import assert from 'node:assert/strict';
import {once} from 'node:events';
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
  // The console's own smoke is not an operator: it loads every section, pages
  // the audit list and restarts the node in the middle, and #383 counts the
  // budget in the control database, so the window no longer starts again at
  // the restart. Measured in CI before this line existed: 68 operator requests
  // and the 60/60 default tripped. This node is given a budget that measures
  // the console; the default is unchanged and is measured by
  // server/test_rate_limits.py and server/test_hosted_ops.py.
  AERION_RATE_LIMIT_IP_OPERATOR: '600/60',
};
let server = spawn('python3', ['server/service.py', '--port', String(PORT), '--tenancy', '--db', join(temp, 'workspace.db')], {
  stdio: 'inherit',
  // The operator's own links, as a hosted node publishes them. The second
  // node has none, so the product's answer without them is exercised too.
  env: {...env, AERION_ADMIN_TOKEN: ADMIN, AERION_SUPPORT_URL: 'https://support.example/aerion',
    AERION_STATUS_URL: 'https://status.example/'},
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
  // A read-only member files a data report: the five words the page builds,
  // and nothing else. The node answers with a receipt.
  const REPORT = {subject: '机型 B741 · 747-400', reason: 'wrong', note: '这个型号的最大座位数应为 416',
    asOf: '2026-09', tier: '证据包'};
  response = await call('/api/reports', {token: viewer, body: REPORT});
  assert.equal(response.status, 201);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.match(response.data.report.id, /^rp_[0-9a-f]{16}$/);
  assert.equal(response.data.report.status, 'open');
  // Anything but the five words is refused whole, and nothing is stored.
  response = await call('/api/reports', {token: viewer, body: {...REPORT, flightNumber: 'MU1'}});
  assert.equal(response.status, 400);
  assert.equal(response.data.code, 'report_invalid');
  assert.equal((await call('/api/reports', {body: REPORT})).status, 401, 'a report needs a session');
  response = await call('/api/session/switch', {token: clubOwner, body: {workspaceId: main}});
  const mainOwner = response.data.token;
  response = await call(`/api/workspaces/${main}/invites`, {token: mainOwner,
    body: {email: 'pending@example.com', name: '待接受', role: 'viewer'}});
  assert.equal(response.status, 200);
  const pendingInvite = response.data.token;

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

  // --- the health panel: what the node measured, never a traveller's value --
  await page.locator('#admin-health').waitFor();
  const linkText = await page.locator('#admin-links').innerText();
  assert.match(linkText, /支持链接：https:\/\/support\.example\/aerion/);
  assert.match(linkText, /状态页：https:\/\/status\.example\//);
  assert.equal(await page.locator('#admin-links a').count(), 2);
  assert.match(await page.locator('#admin-health-metrics').innerText(), /就绪/);
  assert.match(await page.locator('#admin-backup').innerText(), /最近一次备份：未知（调度器还没有写入结果）/);
  const routeText = await page.locator('#admin-routes').innerText();
  assert.match(routeText, /\/api\/session/);
  assert.match(routeText, /\/api\/state/);
  assert.match(routeText, /\/api\/admin\/workspaces/);
  assert.equal(routeText.includes('ws_'), false, 'an id never becomes a route label');
  assert.match(await page.locator('#admin-requests').innerText(), /百分位是延迟桶的上界/);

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

  // --- the queue of data reports: the overview carries the count, and the
  //     travellers' words are read only when the operator asks for them ------
  await page.locator('#admin-reports').waitFor();
  await page.locator('#admin-report-hint').filter({ hasText: '有 1 条待处理的报告。' }).waitFor();
  assert.match(await page.locator('#admin-report-hint').innerText(), /有 1 条待处理的报告。/);
  assert.equal(await page.locator('#admin-report-body').isVisible(), false, 'the words are not read until asked for');
  assert.equal(await page.locator('#admin-report-table tbody tr').count(), 0);
  assert.equal(await page.locator('#admin-report-detail').isVisible(), false);

  // --- the scheduler's result reaches the console as the node reads it ------
  await mkdir(join(temp, 'backup'), {recursive: true});
  const archiveName = 'aerion-backup-20261218T101500Z.tar.gz';
  await writeFile(join(temp, 'backup', archiveName), 'not really an archive');
  await writeFile(join(temp, 'backup', 'last-backup.json'), JSON.stringify({
    result: 'ok', verified: true, at: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    archive: archiveName, bytes: 19,
  }));
  await page.locator('#admin-forget').click();
  await page.locator('#admin-token').fill(ADMIN);
  await page.locator('#admin-connect button[type=submit]').click();
  await page.locator('#admin-backup').filter({hasText: '成功，校验通过'}).waitFor();
  assert.match(await page.locator('#admin-backup').innerText(), /aerion-backup-20261218T101500Z\.tar\.gz/);
  assert.match(await page.locator('#admin-backup').innerText(), /19 B/);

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
    unlabelled: [...document.querySelectorAll('input,select,textarea')]
      .filter(control => !control.labels?.length).map(control => control.id),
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
  assert.equal(await page.locator('#admin-health').isVisible(), false);
  assert.equal(await page.locator('#admin-reports').isVisible(), false, 'the queue leaves with the token');
  assert.equal(await page.locator('#admin-report-detail').isVisible(), false);
  assert.equal(await page.locator('#admin-report-table tbody tr').count(), 0, 'the traveller\'s words leave with the token');
  await page.reload();
  await page.locator('#admin-connect-panel').waitFor();
  assert.equal(await page.locator('#admin-overview').isVisible(), false, 'a reload asks for the token again');

  // --- the node restarts: the queue is durable, and so is the limiter's
  //     window, which #383 counts in the control database -------------------
  server.kill();
  await once(server, 'exit');
  server = spawn('python3', ['server/service.py', '--port', String(PORT), '--tenancy', '--db', join(temp, 'workspace.db')], {
    stdio: 'inherit',
    env: {...env, AERION_ADMIN_TOKEN: ADMIN, AERION_SUPPORT_URL: 'https://support.example/aerion',
      AERION_STATUS_URL: 'https://status.example/'},
  });
  await ready(base);

  // --- the queue of data reports: the traveller's own words, and the
  //     operator's decisions on them ----------------------------------------
  await page.locator('#admin-token').fill(ADMIN);
  await page.locator('#admin-connect button[type=submit]').click();
  await page.locator('#admin-overview').waitFor();
  // The report a member of the deleted workspace filed is still here: the
  // queue belongs to the node, and it survived the restart.
  await page.locator('#admin-report-hint').filter({ hasText: '有 1 条待处理的报告。' }).waitFor();
  assert.match(await page.locator('#admin-report-hint').innerText(), /有 1 条待处理的报告。/);
  assert.equal(await page.locator('#admin-report-body').isVisible(), false);

  // Reading the words is the operator's own act: the list appears only then.
  await page.locator('#admin-report-load').click();
  await page.locator('#admin-report-body').waitFor();
  assert.match(await page.locator('#admin-report-metrics').innerText(), /1\s*待处理/);
  assert.match(await page.locator('#admin-report-capacity').innerText(),
    /队列里共 1 条（上限 5000 条），其中 1 条待处理（上限 500 条）。处理只记录结论，不会删除任何一条。/);
  assert.equal(await page.locator('#admin-report-table tbody tr').count(), 1);
  const reportRow = page.locator('#admin-report-table tbody tr').first();
  const reportText = await reportRow.innerText();
  assert.match(reportText, /机型 B741 · 747-400/);
  assert.match(reportText, /数据有误/);
  assert.match(reportText, /2026-09（证据包）/);
  assert.match(reportText, /这个型号的最大座位数应为 416/);
  assert.match(reportText, /待处理/);
  assert.equal(await page.locator('#admin-report-detail').isVisible(), false);

  await reportRow.getByRole('button', {name: '处理'}).click();
  await page.locator('#admin-report-detail').waitFor();
  const summary = await page.locator('#admin-report-summary').innerText();
  assert.match(summary, /机型 B741 · 747-400 · 数据有误/);
  assert.match(summary, /数据截止：2026-09（证据包）/);
  assert.match(summary, /状态：待处理/);
  assert.match(summary, /回执 rp_[0-9a-f]{16}/);
  assert.match(await page.locator('#admin-report-history').innerText(), /还没有处理记录。/);

  // A decision is a record: it is appended, the words are untouched, and a
  // second decision keeps the first.
  await page.locator('#admin-report-status').selectOption('accepted');
  await page.locator('#admin-report-note').fill('已核对目录，下一版修正');
  await page.locator('#admin-report-form button[type=submit]').click();
  await page.locator('#admin-status').filter({hasText: '已保存处理：已采纳。报告和它的历史都保留着。'}).waitFor();
  assert.match(await page.locator('#admin-report-table tbody').innerText(), /没有待处理的报告。/);
  await page.locator('#admin-report-hint').filter({ hasText: '没有待处理的报告。' }).waitFor();
  assert.match(await page.locator('#admin-report-hint').innerText(), /没有待处理的报告。/);
  assert.match(await page.locator('#admin-report-summary').innerText(), /状态：已采纳/);
  const history = page.locator('#admin-report-history');
  assert.equal(await history.locator('li').count(), 1);
  assert.match(await history.innerText(), /已采纳/);
  assert.match(await history.innerText(), /已核对目录，下一版修正/);
  await page.locator('#admin-report-status').selectOption('duplicate');
  await page.locator('#admin-report-form button[type=submit]').click();
  await page.locator('#admin-status').filter({hasText: '已保存处理：重复。'}).waitFor();
  assert.equal(await history.locator('li').count(), 2);
  assert.match(await history.innerText(), /（无说明）/);
  assert.equal(await page.locator('#admin-report-note').inputValue(), '', 'the note field is cleared');
  assert.match(await page.locator('#admin-audit-list').innerText(), /report\.triaged/);

  await page.locator('#admin-report-filter').selectOption('all');
  await page.locator('#admin-report-table tbody tr').filter({hasText: '重复'}).waitFor();
  assert.equal(await page.locator('#admin-report-table tbody tr').count(), 1);
  assert.match(await page.locator('#admin-report-metrics').innerText(), /0\s*待处理/);
  assert.match(await page.locator('#admin-report-metrics').innerText(), /1\s*重复/);

  // The traveller's words are on the page; nothing from an archive is.
  const withQueue = await page.content();
  assert.equal(withQueue.includes(REPORT.note), true, 'the report is shown');
  for (const secret of [NOTE, 'admin-flight', 'MU1', 'B789', 'PVG', 'owner@example.com', 'viewer@example.com', 'aer1']) {
    assert.equal(withQueue.includes(secret), false, secret);
  }
  // The queue answers the operator's token and no member's session.
  const queue = await call('/api/admin/reports', {token: ADMIN});
  assert.deepEqual(queue.data.counts, {open: 0, accepted: 0, rejected: 0, duplicate: 1});
  assert.equal(queue.data.reports[0].note, REPORT.note);
  assert.equal(queue.data.reports[0].history.length, 2);
  assert.equal((await call('/api/admin/reports', {token: owner})).status, 401, 'a member session reads nothing');
  assert.equal((await call('/api/admin/reports/' + queue.data.reports[0].id + '/resolve',
    {token: owner, body: {status: 'accepted'}})).status, 401, 'a member session decides nothing');
  assert.equal((await call('/api/admin/reports', {token: ADMIN, origin: plainBase})).status, 404,
    'a node without the token has no queue');

  // --- a phone: the queue's table scrolls inside its own panel ------------
  await page.setViewportSize({width: 390, height: 900});
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    'the queue must not scroll the console sideways on a phone');
  await page.setViewportSize({width: 1440, height: 1000});

  // --- disconnect: the travellers' words leave the page with the token -----
  await page.locator('#admin-forget').click();
  await page.locator('#admin-status').filter({hasText: '已断开'}).waitFor();
  assert.equal(await page.locator('#admin-reports').isVisible(), false);
  assert.equal(await page.locator('#admin-report-detail').isVisible(), false);
  assert.equal(await page.locator('#admin-report-table tbody tr').count(), 0, 'no row stays in the document');
  assert.equal((await page.content()).includes(REPORT.note), false, 'no word of a report stays in the document');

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

  // --- a suspended workspace tells the traveller what happened, and where to
  //     turn: the id of the request that failed and the operator's own links --
  const gateContext = await browser.newContext({viewport: {width: 1440, height: 1000}, locale: 'zh-CN'});
  const gatePage = await gateContext.newPage();
  gatePage.on('pageerror', error => errors.push(error.message));
  // The route belongs to the context: the callback page below opens the same
  // origin again and must meet the same suspended answer.
  await gateContext.route('**/api/session', route => route.fulfill({
    status: 403,
    contentType: 'application/json',
    headers: {'X-Request-Id': '0123456789abcdef'},
    body: JSON.stringify({error: 'This workspace is suspended', code: 'workspace_suspended', hosted: false,
      claim: false, signup: 'invite', github: {configured: false},
      support: 'https://support.example/aerion', statusPage: 'https://status.example/'}),
  }));
  await gatePage.goto(base + '/classic.html');
  await gatePage.getByRole('heading', {name: '打开飞行档案'}).waitFor();
  assert.match(await gatePage.locator('#gate-status').innerText(), /已被运营方暂停/);
  const gateSupport = await gatePage.locator('#gate-support').innerText();
  assert.match(gateSupport, /请求编号：0123456789abcdef/);
  assert.match(gateSupport, /联系支持/);
  assert.match(gateSupport, /服务状态/);
  assert.equal(await gatePage.locator('#gate-support a').count(), 2);
  for (const anchor of await gatePage.locator('#gate-support a').all()) {
    assert.equal(await anchor.getAttribute('rel'), 'noopener noreferrer');
  }
  const callbackPage = await gateContext.newPage();
  callbackPage.on('pageerror', error => errors.push(error.message));
  // The node sends a callback back to the root, where the Atelier document
  // consumes it: the same suspended sentence, the id of the request that
  // failed, and an address bar without the query.
  await callbackPage.goto(base + '/?github_error=workspace_suspended');
  await callbackPage.getByRole('heading', {name: '打开飞行档案'}).waitFor();
  assert.match(await callbackPage.locator('#atelier-gate-status').innerText(), /已被运营方暂停/);
  await callbackPage.locator('#atelier-gate-support').filter({hasText: '请求编号：0123456789abcdef'}).waitFor();
  assert.equal(callbackPage.url().includes('github_error'), false, 'the address bar is cleaned');
  // The classic gate still answers the same callback when classic is the
  // document that was loaded.
  await callbackPage.goto(base + '/classic.html?github_error=workspace_suspended');
  await callbackPage.getByRole('heading', {name: '打开飞行档案'}).waitFor();
  assert.match(await callbackPage.locator('#gate-status').innerText(), /已被运营方暂停/);
  assert.match(await callbackPage.locator('#gate-support').innerText(), /请求编号：0123456789abcdef/);
  assert.equal(callbackPage.url().includes('github_error'), false, 'the address bar is cleaned');
  // The same answer in the Atelier document: the gate is mounted in place, the
  // shell stays hidden, and the support line carries the failed request's id.
  // The Atelier gate speaks the browser's language, so this page names its own.
  const atelierGateContext = await browser.newContext({viewport: {width: 1440, height: 1000}, locale: 'zh-CN'});
  await atelierGateContext.route('**/api/session', route => route.fulfill({
    status: 403,
    contentType: 'application/json',
    headers: {'X-Request-Id': '0123456789abcdef'},
    body: JSON.stringify({error: 'This workspace is suspended', code: 'workspace_suspended', hosted: false,
      claim: false, signup: 'invite', github: {configured: false},
      support: 'https://support.example/aerion', statusPage: 'https://status.example/'}),
  }));
  const atelierGatePage = await atelierGateContext.newPage();
  atelierGatePage.on('pageerror', error => errors.push(error.message));
  await atelierGatePage.goto(base + '/next.html#/today');
  await atelierGatePage.getByRole('heading', {name: '打开飞行档案'}).waitFor();
  assert.equal(new URL(atelierGatePage.url()).pathname, '/next.html');
  assert.match(await atelierGatePage.locator('#atelier-gate-status').innerText(), /已被运营方暂停/);
  await atelierGatePage.locator('#atelier-gate-support').filter({hasText: '请求编号：0123456789abcdef'}).waitFor();
  assert.match(await atelierGatePage.locator('#atelier-gate-support').innerText(), /联系支持/);
  assert.match(await atelierGatePage.locator('#atelier-gate-support').innerText(), /服务状态/);
  assert.equal(await atelierGatePage.locator('#atelier-gate-support a').count(), 2);
  for (const anchor of await atelierGatePage.locator('#atelier-gate-support a').all()) {
    assert.equal(await anchor.getAttribute('rel'), 'noopener noreferrer');
  }
  assert.equal(await atelierGatePage.locator('#view').isVisible(), false);

  // A GitHub sign-in that came back as a redirect failed in a request this
  // page never saw, and the routine 401 of /api/session is not that request:
  // the reason and the links, and no id that would point the operator at the
  // wrong line of the log.
  const deniedContext = await browser.newContext({viewport: {width: 1440, height: 1000}, locale: 'zh-CN'});
  const deniedPage = await deniedContext.newPage();
  deniedPage.on('pageerror', error => errors.push(error.message));
  await deniedPage.route('**/api/session', route => route.fulfill({
    status: 401,
    contentType: 'application/json',
    headers: {'X-Request-Id': '1111222233334444'},
    body: JSON.stringify({error: 'Sign in required', code: 'auth_required', hosted: true, claim: false,
      signup: 'invite', github: {configured: true},
      support: 'https://support.example/aerion', statusPage: 'https://status.example/'}),
  }));
  await deniedPage.goto(base + '/?github_error=denied');
  await deniedPage.getByRole('heading', {name: '打开飞行档案'}).waitFor();
  assert.match(await deniedPage.locator('#atelier-gate-status').innerText(), /已取消 GitHub 授权/);
  await deniedPage.locator('#atelier-gate-support').filter({hasText: '联系支持'}).waitFor();
  const deniedSupport = await deniedPage.locator('#atelier-gate-support').innerText();
  assert.match(deniedSupport, /服务状态/);
  assert.doesNotMatch(deniedSupport, /请求编号/);
  assert.equal(deniedPage.url().includes('github_error'), false, 'the address bar is cleaned');

  // --- a node without links: a gate that only asks for a sign-in says
  //     nothing, and a failure says that there is no support link ------------
  await plainPage.goto(plainBase + '/classic.html');
  await plainPage.getByRole('heading', {name: '打开飞行档案'}).waitFor();
  assert.equal(await plainPage.locator('#gate-support').isVisible(), false);
  const bareContext = await browser.newContext({viewport: {width: 1440, height: 1000}});
  const barePage = await bareContext.newPage();
  barePage.on('pageerror', error => errors.push(error.message));
  await barePage.route('**/api/session', route => route.fulfill({
    status: 503,
    contentType: 'application/json',
    headers: {'X-Request-Id': 'fedcba9876543210'},
    body: JSON.stringify({error: 'Service unavailable'}),
  }));
  await barePage.goto(plainBase + '/classic.html');
  await barePage.locator('#support-line').filter({hasText: '请求编号：fedcba9876543210'}).waitFor();
  assert.match(await barePage.locator('#support-line').innerText(), /这个节点没有配置支持链接/);

  // --- a server error in the app: the id and the links, until the node
  //     answers a request that began after the failure -----------------------
  const appContext = await browser.newContext({viewport: {width: 1440, height: 1000}});
  const appPage = await appContext.newPage();
  appPage.on('pageerror', error => errors.push(error.message));
  appPage.on('dialog', dialog => dialog.accept());
  await appPage.goto(base + '/classic.html');
  await appPage.getByRole('heading', {name: '打开飞行档案'}).waitFor();
  // Nothing failed: the gate shows the links alone, without a request id.
  assert.match(await appPage.locator('#gate-support').innerText(), /联系支持/);
  assert.doesNotMatch(await appPage.locator('#gate-support').innerText(), /请求编号/);
  await appPage.locator('#accept-form input[name=token]').fill(pendingInvite);
  await appPage.locator('#accept-form button[type=submit]').click();
  await appPage.waitForFunction(() => window.aerionBooted === true);

  // --- the traveller's side: on a node with an operator the block offers the
  //     node the same words the preview shows, and the node answers with a
  //     receipt. A read-only member may file: a report changes no archive.
  await appPage.goto(base + '/classic.html#/detail/aircraft/B789');
  const block = appPage.locator('details.data-report');
  await block.waitFor();
  await block.locator('summary').click();
  assert.equal(await block.getByRole('button', {name: '提交给节点运营方'}).isVisible(), true);
  await block.locator('select').selectOption('wrong');
  await block.locator('textarea').fill('这个机型的最大座位数应为 416');
  const preview = (await block.locator('.data-report-preview').innerText()).split('\n');
  await block.getByRole('button', {name: '提交给节点运营方'}).click();
  await appPage.locator('#status').filter({hasText: /已提交给节点运营方，回执 rp_[0-9a-f]{16}；内容里没有你的飞行记录。/}).waitFor();
  assert.equal(await block.getByRole('button', {name: '已提交'}).isVisible(), true);
  // The node keeps the words the preview showed: the subject and the cutoff
  // are read back from the preview itself, not from a second guess.
  const cutoff = preview[4].replace(/数据截止：/, '');
  const marked = /^(.*)（(.*)）$/.exec(cutoff);
  const filed = await call('/api/admin/reports?status=open', {token: ADMIN});
  assert.equal(filed.data.reports.length, 1);
  assert.deepEqual(
    [filed.data.reports[0].subject, filed.data.reports[0].reason, filed.data.reports[0].note,
      filed.data.reports[0].asOf, filed.data.reports[0].tier],
    [preview[2].replace('条目：', ''), 'wrong', '这个机型的最大座位数应为 416',
      marked ? marked[1] : (cutoff === '未标注' ? '' : cutoff), marked ? marked[2] : '']);
  assert.equal(filed.data.reports[0].status, 'open');
  // The Atelier detail sheet offers the same operator submission for the
  // migrated native reports, and the node stores the same five words.
  await appPage.goto(base + '/next.html#/detail/aircraft/B789');
  await appPage.locator('dialog.exhibit-sheet[open] .sheet-body h2').filter({hasText: '787-9'}).waitFor();
  const nativeReport = appPage.locator('dialog.exhibit-sheet[open] section.sheet-reports details.sheet-report');
  await nativeReport.waitFor();
  await nativeReport.locator('summary').click();
  const nativeSubmit = nativeReport.getByRole('button', {name: /提交给节点运营方|Submit to the node operator/});
  assert.equal(await nativeSubmit.isVisible(), true);
  await nativeReport.locator('select').selectOption('wrong');
  await nativeReport.locator('textarea').fill('下一个报告：最大座位数应为 300');
  await nativeSubmit.click();
  await nativeReport.locator('.report-status').filter({hasText: /已提交给节点运营方|Submitted to the node operator/}).waitFor();
  assert.match(await nativeReport.locator('.report-status').innerText(), /rp_[0-9a-f]{16}/);
  assert.match(await nativeReport.locator('button').filter({hasText: /已提交|Submitted/}).innerText(), /已提交|Submitted/);
  const nativeFiled = await call('/api/admin/reports?status=open', {token: ADMIN});
  assert.equal(nativeFiled.data.reports.length, 2);
  const nativeRow = nativeFiled.data.reports.find((report) => report.note === '下一个报告：最大座位数应为 300');
  assert.ok(nativeRow, 'the node stores the native report note');
  assert.equal(nativeRow.reason, 'wrong');
  assert.match(nativeRow.subject, /机型 B789 · 787-9/);
  assert.equal(nativeRow.status, 'open');

  await appPage.goto(base + '/classic.html#/settings');
  await appPage.waitForLoadState('networkidle');
  await appPage.route('**/api/state', route => route.fulfill({
    status: 500,
    contentType: 'application/json',
    headers: {'X-Request-Id': 'abcdef0123456789'},
    body: JSON.stringify({error: 'Internal error'}),
  }));
  await appPage.locator('#refresh-state').click();
  await appPage.locator('#support-line').filter({hasText: '请求编号：abcdef0123456789'}).waitFor();
  assert.match(await appPage.locator('#support-line').innerText(), /联系支持/);
  assert.match(await appPage.locator('#status').innerText(), /Internal error/);
  // A request that was already on its way when the other one failed proves
  // nothing about the node, so the line stays.
  await appPage.evaluate(() => window.dispatchEvent(new CustomEvent('aerion-recovered', {detail: {sequence: 1}})));
  await appPage.waitForTimeout(100);
  assert.equal(await appPage.locator('#support-line').isVisible(), true);
  await appPage.unroute('**/api/state');
  await appPage.locator('#refresh-state').click();
  await appPage.locator('#support-line').waitFor({state: 'hidden'});
  assert.match(await appPage.locator('#status').innerText(), /已载入最新档案/);

  assert.deepEqual(errors, []);
  console.log('PASS admin: token-only routes, memory-only token, metadata only, suspend and resume, export-before-delete, audit, health panel, support links, phone layout, no-console node, non-node origin, suspended gate, server-error line, report queue read on demand, a traveller report with a receipt.');
} finally {
  await browser?.close();
  server.kill();
  plain.kill();
  await rm(temp, {recursive: true, force: true});
  await rm(plainTemp, {recursive: true, force: true});
}
