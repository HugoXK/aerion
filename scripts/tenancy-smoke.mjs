import {chromium} from 'playwright';
import {spawn} from 'node:child_process';
import {mkdtemp,readdir,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';

const base = 'http://127.0.0.1:4197';
const temp = await mkdtemp(join(tmpdir(), 'aerion-tenancy-'));
const server = spawn('python3', ['server/service.py', '--port', '4197', '--tenancy', '--db', join(temp, 'workspace.db')], {stdio: 'inherit'});

async function call(path, {token, body, method} = {}) {
  const headers = {Accept: 'application/json'};
  if (token) headers.Authorization = 'Bearer ' + token;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(base + path, {
    method: method || (body === undefined ? 'GET' : 'POST'),
    headers,
    ...(body === undefined ? {} : {body: JSON.stringify(body)}),
  });
  let data = {};
  try {
    data = await response.json();
  } catch {}
  return {status: response.status, data, headers: response.headers};
}

let browser;
try {
  for (let i = 0; i < 60; i++) {
    try {
      if ((await fetch(base + '/readyz')).ok) break;
    } catch {}
    await delay(100);
  }

  // --- an unclaimed node exposes only the gate -----------------------------
  let response = await call('/api/session');
  assert.equal(response.status, 401);
  assert.equal(response.data.code, 'auth_required');
  assert.equal(response.data.claim, true);
  assert.equal((await call('/api/state')).status, 401);

  // The first owner can only be claimed over loopback, and only once.
  response = await call('/api/session/claim', {body: {name: 'Hugo', email: 'owner@example.com', workspaceName: '主档案'}});
  assert.equal(response.status, 200);
  assert.equal(response.data.role, 'owner');
  assert.equal(response.data.workspace.name, '主档案');
  assert.equal(response.data.workspace.path, undefined, 'workspace filesystem paths must not leak');
  const claimed = response.data.token;
  assert.match(claimed, /^aer1s_/);
  assert.match(response.headers.get('set-cookie') || '', /HttpOnly; SameSite=Strict/);
  response = await call('/api/session/claim', {body: {name: 'Other', email: 'other@example.com'}});
  assert.equal(response.status, 409, 'a second owner claim must be refused');

  let session = await call('/api/session', {token: claimed});
  assert.equal(session.status, 200);
  assert.equal(session.data.mode, 'workspace');
  assert.equal(session.data.member.email, 'owner@example.com');
  assert.match(session.data.session.expiresAt, /^\d{4}-\d{2}-\d{2}T/);

  // --- a browser-like request never receives the session token ------------
  response = await fetch(base + '/api/session', {
    headers: {Authorization: 'Bearer ' + claimed, 'Sec-Fetch-Site': 'same-origin', 'Sec-Fetch-Mode': 'cors'},
  });
  const browserSession = await response.json();
  assert.equal(response.status, 200);
  assert.equal(browserSession.token, undefined, 'Fetch Metadata requests must not receive a bearer token');
  assert.equal(browserSession.role, 'owner');

  // --- workspaces are physically separate databases -----------------------
  const main = (await call('/api/workspaces', {token: claimed})).data.current;
  response = await call('/api/workspaces', {token: claimed, body: {name: '俱乐部档案'}});
  assert.equal(response.status, 200);
  const club = response.data.workspace;
  assert.equal(club.path, undefined);
  assert.notEqual(club.id, main.id);

  response = await call('/api/session/switch', {token: claimed, body: {workspaceId: club.id}});
  assert.equal(response.status, 200);
  assert.equal(response.data.workspace.name, '俱乐部档案');
  const clubSession = response.data.token;
  assert.equal((await call('/api/state', {token: claimed})).status, 401, 'switching revokes the previous session');

  const clubState = (await call('/api/state', {token: clubSession})).data;
  assert.equal(clubState.revision, 0, 'each workspace starts at its own revision');
  response = await call('/api/state', {token: clubSession, body: {revision: clubState.revision, state: clubState.state}});
  assert.equal(response.status, 200);
  assert.equal(response.data.revision, 1);

  response = await call('/api/session/switch', {token: clubSession, body: {workspaceId: main.id}});
  assert.equal(response.status, 200);
  const mainSession = response.data.token;
  const mainState = (await call('/api/state', {token: mainSession})).data;
  assert.equal(mainState.revision, 0, 'writes in one workspace must not touch another database');

  // --- roles, invites and read-only enforcement --------------------------
  response = await call('/api/session/switch', {token: mainSession, body: {workspaceId: club.id}});
  const clubAdmin = response.data.token;
  response = await call(`/api/workspaces/${club.id}/invites`, {token: clubAdmin, body: {email: 'viewer@example.com', name: '审阅者', role: 'viewer'}});
  assert.equal(response.status, 200);
  assert.match(response.data.token, /^aer1i_/);
  assert.match(response.data.link, /^\/#\/join\/aer1i_/);
  const viewerInvite = response.data.token;

  response = await call('/api/session/accept', {body: {token: viewerInvite}});
  assert.equal(response.status, 200);
  assert.equal(response.data.role, 'viewer');
  assert.equal(response.data.workspace.id, club.id);
  const viewer = response.data.token;
  response = await call('/api/session/accept', {body: {token: viewerInvite}});
  assert.equal(response.status, 401, 'an invite token is single use');

  assert.equal((await call('/api/state', {token: viewer})).status, 200);
  response = await call('/api/state', {token: viewer, body: {revision: 1, state: clubState.state}});
  assert.equal(response.status, 403, 'viewers cannot write');
  assert.match(response.data.error, /viewer/);
  const viewerBilling = await call('/api/billing/status', {token: viewer});
  assert.equal(viewerBilling.status, 200, 'viewers can read the tenant subscription');
  assert.equal(viewerBilling.data.plan, 'free', 'a tenancy workspace is a cloud free tenant');
  assert.equal((await call('/api/billing/subscription', {token: viewer,
    body: {plan: 'free'}})).status, 403, 'only owners can change the tenant plan');
  assert.equal((await call('/api/billing/budget', {token: viewer, body: {researchBriefsPerMonth: 1}})).status, 403,
    'only owners can set the research self-cap');
  assert.equal((await call('/api/billing/key', {token: viewer})).status, 403,
    'only owners can read the model-key status');
  assert.equal((await call('/api/billing/key', {token: viewer, body: {key: 'viewer-key-0123456789'}})).status, 403,
    'only owners can rotate the model key');
  const billingMonth = new Date().toISOString().slice(0, 7);
  assert.equal((await call('/api/billing/invoices', {token: viewer, body: {month: billingMonth}})).status, 403,
    'viewers cannot issue invoices');

  const viewerWorkspaces = (await call('/api/workspaces', {token: viewer})).data.workspaces;
  assert.deepEqual(viewerWorkspaces.map(row => row.id), [club.id], 'a viewer only sees workspaces they belong to');
  assert.equal((await call(`/api/workspaces/${main.id}/members`, {token: viewer})).status, 403);
  assert.equal((await call('/api/workspaces', {token: viewer, body: {name: '逃逸'}})).status, 403, 'viewers cannot create workspaces');
  assert.equal((await call(`/api/workspaces/${club.id}/invites`, {token: viewer, body: {email: 'x@example.com', name: 'X', role: 'owner'}})).status, 403);
  assert.equal((await call('/api/session/switch', {token: viewer, body: {workspaceId: main.id}})).status, 403);

  response = await call(`/api/workspaces/${club.id}/members`, {token: clubAdmin});
  assert.equal(response.status, 200);
  assert.equal(response.data.members.length, 2);
  assert.equal(response.data.invites.length, 0);
  const ownerMember = response.data.members.find(row => row.role === 'owner');
  response = await call(`/api/workspaces/${club.id}/invites`, {token: clubAdmin,
    body: {email: 'editor@example.com', name: '编辑者', role: 'editor'}});
  assert.equal(response.status, 200);
  response = await call('/api/session/accept', {body: {token: response.data.token}});
  assert.equal(response.data.role, 'editor');
  const editorSession = response.data.token;
  assert.equal((await call('/api/billing/invoices', {token: editorSession,
    body: {month: billingMonth}})).status, 200, 'editors can issue a tenant invoice');
  assert.equal((await call('/api/billing/budget', {token: editorSession,
    body: {researchBriefsPerMonth: 3}})).status, 403, 'editors cannot change the owner self-cap');
  assert.equal((await call('/api/billing/subscription', {token: editorSession,
    body: {plan: 'free'}})).status, 403, 'editors cannot change the tenant plan');
  const ownerUpgrade = await call('/api/billing/subscription', {token: clubAdmin,
    body: {plan: 'pro'}});
  assert.equal(ownerUpgrade.status, 409, 'owners reach the provider gate, not a role error');
  assert.equal(ownerUpgrade.data.code, 'payment_provider_unavailable');
  assert.equal((await call('/api/billing/subscription', {token: clubAdmin,
    body: {plan: 'free'}})).status, 200, 'an owner can stay on or downgrade to Free');
  response = await call(`/api/workspaces/${club.id}/members/${ownerMember.id}`, {token: clubAdmin, body: {action: 'role', role: 'viewer'}});
  assert.equal(response.status, 409, 'the last owner cannot be demoted');

  response = await call('/api/audit?limit=50', {token: clubAdmin});
  assert.equal(response.status, 200);
  assert.equal(/aer1[si]_/.test(JSON.stringify(response.data)), false, 'audit rows must never contain a token');

  // --- deletion refuses the current and the last workspace ----------------
  response = await call(`/api/workspaces/${club.id}/delete`, {token: clubAdmin, body: {confirm: '俱乐部档案'}});
  assert.equal(response.status, 409, 'the current workspace cannot be deleted');
  response = await call('/api/session/switch', {token: clubAdmin, body: {workspaceId: main.id}});
  const mainAdmin = response.data.token;
  response = await call(`/api/workspaces/${club.id}/delete`, {token: mainAdmin, body: {confirm: '错误名字'}});
  assert.equal(response.status, 400, 'deletion needs the exact workspace name');

  // --- owner re-entry is a loopback convenience, not authentication -------
  response = await call('/api/session/reenter', {body: {email: 'owner@example.com'}});
  assert.equal(response.status, 409, 'ambiguous re-entry asks for a workspace');
  assert.equal(response.data.choices.length, 2);
  response = await call('/api/session/reenter', {body: {email: 'owner@example.com', workspaceId: main.id}});
  assert.equal(response.status, 200);
  assert.equal(response.data.reentered, true);
  response = await call('/api/session/reenter', {body: {email: 'viewer@example.com'}});
  assert.equal(response.status, 403, 'only owners can re-enter');

  // --- browser: the gate, the owner session and the workspace panel -------
  browser = await chromium.launch({headless: true, ...(process.env.CHROME_PATH ? {executablePath: process.env.CHROME_PATH} : {})});
  const ownerContext = await browser.newContext({viewport: {width: 1440, height: 1000}});
  const ownerPage = await ownerContext.newPage();
  const errors = [];
  ownerPage.on('pageerror', error => errors.push(error.message));
  await ownerPage.goto(base + '/');
  await ownerPage.getByRole('heading', {name: '打开本机档案'}).waitFor();
  assert.equal(await ownerPage.locator('#claim-form').isVisible(), false, 'a claimed node hides the claim form');
  assert.equal(await ownerPage.locator('#reenter-form').isVisible(), true);
  assert.equal(await ownerPage.evaluate(() => document.cookie.includes('aerion_session')), false, 'the session cookie is HttpOnly');
  await ownerPage.locator('#reenter-form [name=email]').fill('owner@example.com');
  await ownerPage.locator('#reenter-form button[type=submit]').click();
  await ownerPage.locator('#reenter-workspace').waitFor({state: 'visible'});
  await ownerPage.locator('#reenter-workspace').selectOption({label: '主档案'});
  await ownerPage.locator('#reenter-form button[type=submit]').click();
  await ownerPage.locator('#workspace-context[data-state=ready]').waitFor({timeout: 15000});
  assert.match(await ownerPage.locator('#context-mode').innerText(), /主档案 · 所有者/);
  await ownerPage.goto(base + '/#/settings');
  await ownerPage.locator('#workspace-panel').waitFor({state: 'visible'});
  await ownerPage.locator('#workspace-members tbody tr').first().waitFor();
  assert.equal(await ownerPage.locator('#workspace-role').innerText(), '所有者');
  assert.match(await ownerPage.locator('#workspace-summary').innerText(), /owner@example\.com/);
  assert.equal(await ownerPage.locator('#workspace-invite').isVisible(), true);
  assert.equal(await ownerPage.locator('#workspace-members tbody tr').count(), 1);
  assert.equal(await ownerPage.locator('#workspace-delete-target option').count(), 1);
  assert.equal(await ownerPage.locator('#workspace-delete-target option').innerText(), '俱乐部档案');
  await ownerPage.locator('#workspace-audit li').first().waitFor();
  assert.match(await ownerPage.locator('#workspace-audit').innerText(), /所有者重新进入|建立本机所有者/);
  if (process.env.PREVIEW_TENANCY) await ownerPage.screenshot({path: process.env.PREVIEW_TENANCY, fullPage: true});

  // --- browser: accepting an invite lands a viewer in a read-only session --
  response = await call('/api/session/switch', {token: mainAdmin, body: {workspaceId: club.id}});
  assert.equal(response.status, 200);
  const clubAdminAgain = response.data.token;
  response = await call(`/api/workspaces/${club.id}/invites`, {token: clubAdminAgain, body: {email: 'browser@example.com', name: '浏览器审阅者', role: 'viewer'}});
  assert.equal(response.status, 200);
  const browserInvite = response.data.token;
  response = await call('/api/session/switch', {token: clubAdminAgain, body: {workspaceId: main.id}});
  assert.equal(response.status, 200);
  const mainAdminAgain = response.data.token;
  const viewerContext = await browser.newContext({viewport: {width: 1440, height: 1000}});
  const viewerPage = await viewerContext.newPage();
  viewerPage.on('pageerror', error => errors.push(error.message));
  await viewerPage.goto(base + '/#/join/' + browserInvite);
  await viewerPage.getByRole('heading', {name: '打开本机档案'}).waitFor();
  assert.equal(await viewerPage.locator('#accept-form [name=token]').inputValue(), browserInvite);
  await viewerPage.locator('#accept-form button[type=submit]').click();
  await viewerPage.locator('#workspace-context[data-state=ready]').waitFor({timeout: 15000});
  assert.match(await viewerPage.locator('#context-mode').innerText(), /俱乐部档案 · 只读/);
  assert.equal(await viewerPage.evaluate(() => document.documentElement.dataset.role), 'viewer');
  assert.equal(await viewerPage.evaluate(() => window.aerionRole), 'viewer');
  await viewerPage.goto(base + '/#/settings');
  await viewerPage.locator('#workspace-panel').waitFor({state: 'visible'});
  assert.equal(await viewerPage.locator('#workspace-role').innerText(), '只读');
  assert.equal(await viewerPage.locator('#workspace-invite').isVisible(), false);
  assert.equal(await viewerPage.locator('#workspace-create').isVisible(), false);
  assert.match(await viewerPage.locator('#workspace-delete-note').innerText(), /只有所有者/);
  await viewerPage.goto(base + '/#/billing');
  await viewerPage.locator('#billing-badge').getByText('云端 · Free').waitFor();
  await viewerPage.locator('#billing-metrics').getByText('本月新研究').waitFor();
  assert.equal(await viewerPage.locator('#billing-budget-form').isVisible(), false);
  assert.equal(await viewerPage.locator('#billing-statement-form').isVisible(), false);
  assert.equal(await viewerPage.locator('.billing-plan-action').first().isVisible(), false);
  assert.equal(await viewerPage.locator('#billing-key').isVisible(), false);
  if (process.env.PREVIEW_TENANCY_VIEWER) await viewerPage.screenshot({path: process.env.PREVIEW_TENANCY_VIEWER, fullPage: true});

  // --- deletion: export, revoke every session, remove the files -----------
  const exportsBefore = await readdir(join(temp, 'exports'));
  response = await call(`/api/workspaces/${club.id}/delete`, {token: mainAdminAgain, body: {confirm: '俱乐部档案'}});
  assert.equal(response.status, 200);
  assert.match(response.data.export, /^workspace-ws_[0-9a-f]+-\d{8}T\d{12}Z\.private\.json$/);
  const exportsAfter = await readdir(join(temp, 'exports'));
  assert.equal(exportsAfter.length, exportsBefore.length + 1);
  const archive = JSON.parse(await readFile(join(temp, 'exports', response.data.export), 'utf8'));
  assert.equal(archive.format, 'aerion-workspace-v1');
  assert.equal(Array.isArray(archive.research), true);
  assert.equal((await call('/api/state', {token: viewer})).status, 401, 'deletion revokes viewer sessions');
  assert.equal((await call('/api/session', {token: clubAdmin})).status, 401);
  assert.equal((await call('/api/workspaces', {token: mainAdminAgain})).data.workspaces.length, 1);
  response = await call(`/api/workspaces/${main.id}/delete`, {token: mainAdminAgain, body: {confirm: '主档案'}});
  assert.equal(response.status, 409, 'the last workspace cannot be deleted');

  // --- a hostile origin cannot drive a state-changing request -------------
  response = await fetch(base + '/api/session/switch', {
    method: 'POST',
    headers: {'Content-Type': 'application/json', Origin: 'https://attacker.example', 'Sec-Fetch-Site': 'cross-site'},
    body: JSON.stringify({workspaceId: main.id}),
  });
  assert.equal(response.status, 403, 'cross-site requests are refused before authentication');

  assert.deepEqual(errors, []);
  console.log('PASS tenancy: claim, HttpOnly cookie, workspace isolation, roles, invites, audit, export-on-delete, owner re-entry, loopback-only gate, cross-site refusal.');
} finally {
  await browser?.close();
  server.kill();
  await rm(temp, {recursive: true, force: true});
}
