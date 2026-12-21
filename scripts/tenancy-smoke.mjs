import {chromium} from 'playwright';
import {spawn} from 'node:child_process';
import {request as httpRequest} from 'node:http';
import {mkdtemp,readdir,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';

const base = 'http://127.0.0.1:4197';
const ADMIN_TOKEN = 'tenancy-admin-' + '0123456789abcdef'.repeat(2);
const temp = await mkdtemp(join(tmpdir(), 'aerion-tenancy-'));
// The GitHub client is configured with placeholder values, so the start
// redirect and the state gate are exercised without any network egress.
const server = spawn('python3', ['server/service.py', '--port', '4197', '--tenancy', '--db', join(temp, 'workspace.db')], {
  stdio: 'inherit',
  env: {
    ...process.env,
    AERION_GITHUB_CLIENT_ID: 'Iv1.0000000000000000',
    AERION_GITHUB_CLIENT_SECRET: 'placeholder-client-secret-0123456789',
    AERION_PUBLIC_ORIGIN: '',
    AERION_BOOTSTRAP_TOKEN: '',
    AERION_ADMIN_TOKEN: ADMIN_TOKEN,
  },
});

// A second node behind a public origin: the operator claims it with a
// bootstrap token and sign-up is open with both caps set.
const hostedBase = 'http://127.0.0.1:4196';
const hostedTemp = await mkdtemp(join(tmpdir(), 'aerion-hosted-'));
const BOOTSTRAP = 'bootstrap-' + '0123456789abcdef'.repeat(2);
const hostedServer = spawn('python3', ['server/service.py', '--port', '4196', '--tenancy', '--db', join(hostedTemp, 'workspace.db')], {
  stdio: 'inherit',
  env: {
    ...process.env,
    AERION_GITHUB_CLIENT_ID: 'Iv1.0000000000000000',
    AERION_GITHUB_CLIENT_SECRET: 'placeholder-client-secret-0123456789',
    AERION_PUBLIC_ORIGIN: 'https://aerion.example',
    AERION_BOOTSTRAP_TOKEN: BOOTSTRAP,
    AERION_SIGNUP: 'open',
    AERION_MAX_WORKSPACES: '2',
    AERION_MAX_TENANTS: '2',
  },
});

// A third node, still unclaimed, for the Atelier gate's own claim: a node is
// claimed once, and the node above is claimed through the classic gate.
const atelierBase = 'http://127.0.0.1:4192';
const atelierTemp = await mkdtemp(join(tmpdir(), 'aerion-atelier-'));
const atelierServer = spawn('python3', ['server/service.py', '--port', '4192', '--tenancy', '--db', join(atelierTemp, 'workspace.db')], {
  stdio: 'inherit',
  env: {
    ...process.env,
    AERION_GITHUB_CLIENT_ID: 'Iv1.0000000000000000',
    AERION_GITHUB_CLIENT_SECRET: 'placeholder-client-secret-0123456789',
    AERION_PUBLIC_ORIGIN: 'https://aerion.example',
    AERION_BOOTSTRAP_TOKEN: BOOTSTRAP,
    AERION_SIGNUP: 'open',
    AERION_MAX_WORKSPACES: '2',
    AERION_MAX_TENANTS: '2',
  },
});

// A fourth node for the native Settings surface. The journeys above leave the
// first node close to its 240 requests per minute guard, and this journey
// asks for a workspace of its own, so it runs on a node of its own: it neither
// depends on what the journeys above left behind nor spends their budget.
const settingsBase = 'http://127.0.0.1:4191';
const settingsTemp = await mkdtemp(join(tmpdir(), 'aerion-settings-'));
const settingsServer = spawn('python3', ['server/service.py', '--port', '4191', '--tenancy', '--db', join(settingsTemp, 'workspace.db')], {
  stdio: 'inherit',
  env: {
    ...process.env,
    AERION_GITHUB_CLIENT_ID: 'Iv1.0000000000000000',
    AERION_GITHUB_CLIENT_SECRET: 'placeholder-client-secret-0123456789',
    AERION_PUBLIC_ORIGIN: '',
    AERION_BOOTSTRAP_TOKEN: '',
    AERION_ADMIN_TOKEN: ADMIN_TOKEN,
  },
});

async function call(path, {token, body, method, binding} = {}) {
  const headers = {Accept: 'application/json', ...binding};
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

async function callSettings(path, {token, body, method} = {}) {
  const headers = {Accept: 'application/json'};
  if (token) headers.Authorization = 'Bearer ' + token;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(settingsBase + path, {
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

// The hosted node only trusts the public Host the proxy preserves, so the
// request is sent over loopback with that name and the forwarded client.
function callHosted(path, {token, cookie, body, method} = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const headers = {Accept: 'application/json', Host: 'aerion.example', 'X-Forwarded-For': '203.0.113.7'};
    if (token) headers.Authorization = 'Bearer ' + token;
    if (cookie) headers.Cookie = 'aerion_session=' + cookie;
    if (payload) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = String(payload.length);
    }
    const request = httpRequest(hostedBase + path, {
      method: method || (payload ? 'POST' : 'GET'),
      headers,
    }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => {
        let data = {};
        try {
          data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {}
        resolve({status: response.statusCode, data, headers: response.headers});
      });
    });
    request.on('error', reject);
    if (payload) request.write(payload);
    request.end();
  });
}

let browser;
try {
  for (let i = 0; i < 60; i++) {
    try {
      if ((await fetch(base + '/readyz')).ok) break;
    } catch {}
    await delay(100);
  }
  for (let i = 0; i < 60; i++) {
    try {
      if ((await fetch(hostedBase + '/readyz')).ok) break;
    } catch {}
    await delay(100);
  }
  for (let i = 0; i < 60; i++) {
    try {
      if ((await fetch(atelierBase + '/readyz')).ok) break;
    } catch {}
    await delay(100);
  }
  for (let i = 0; i < 60; i++) {
    try {
      if ((await fetch(settingsBase + '/readyz')).ok) break;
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
  // The cookie may now name another workspace with exactly the same revision.
  const stale = {'X-Aerion-Workspace': main.id, 'X-Aerion-Session': browserSession.session.id};
  const live = {'X-Aerion-Workspace': club.id, 'X-Aerion-Session': response.data.session.id};
  assert.equal((await call('/api/next/session-check',{token:clubSession,binding:live})).data.bindingVersion,1);
  for (const binding of [stale, {...stale,'X-Aerion-Workspace':club.id}, {...live,'X-Aerion-Workspace':main.id}]) {
    for (const body of [undefined, {revision:0,state:clubState.state}]) {
      const result = await call('/api/state',{token:clubSession,binding,body});
      assert.equal(result.status,409);
      assert.equal(result.data.code,'session_binding_changed');
      assert.equal(result.data.state,undefined);
    }
  }
  assert.equal((await call('/api/state',{token:clubSession,binding:live})).data.revision,0);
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

  // --- a pending invite is revocable, and a viewer cannot revoke it -------
  response = await call(`/api/workspaces/${club.id}/invites`, {token: clubAdmin,
    body: {email: 'revoked@example.com', name: '待撤销', role: 'viewer'}});
  assert.equal(response.status, 200);
  const revokedInvite = response.data;
  response = await call(`/api/workspaces/${club.id}/invites/${revokedInvite.id}`, {token: viewer,
    body: {action: 'revoke'}});
  assert.equal(response.status, 403, 'only owners can revoke an invite');
  response = await call(`/api/workspaces/${club.id}/members`, {token: clubAdmin});
  assert.equal(response.data.invites.some(row => row.id === revokedInvite.id), true);
  response = await call(`/api/workspaces/${club.id}/invites/${revokedInvite.id}`, {token: clubAdmin,
    body: {action: 'revoke'}});
  assert.equal(response.status, 200);
  assert.equal((await call('/api/session/accept', {body: {token: revokedInvite.token}})).status, 401,
    'a revoked invite cannot be accepted');
  response = await call(`/api/workspaces/${club.id}/members`, {token: clubAdmin});
  assert.equal(response.data.invites.length, 0);
  assert.equal((await call(`/api/workspaces/${club.id}/invites/${revokedInvite.id}`, {token: clubAdmin,
    body: {action: 'revoke'}})).status, 404, 'an invite is revoked once');

  // --- sessions are reviewable in scope, without exposing a token ---------
  const clubAdminMember = (await call('/api/session', {token: clubAdmin})).data.member.id;
  const clubAdminSession = (await call('/api/session', {token: clubAdmin})).data.session.id;
  const viewerMember = (await call('/api/session', {token: viewer})).data.member.id;
  const editorSessionId = (await call('/api/session', {token: editorSession})).data.session.id;
  response = await call(`/api/workspaces/${club.id}/sessions`, {token: clubAdmin});
  assert.equal(response.status, 200);
  assert.equal(response.data.sessions.filter(row => row.current).length, 1);
  assert.equal(response.data.sessions.some(row => row.memberId === viewerMember), true);
  assert.equal(response.data.sessions.some(row => row.memberId === clubAdminMember), true);
  assert.equal(/aer1s_/.test(JSON.stringify(response.data)), false, 'session rows never contain a token');
  const viewerSessions = (await call(`/api/workspaces/${club.id}/sessions`, {token: viewer})).data.sessions;
  assert.deepEqual(viewerSessions.map(row => row.memberId), [viewerMember], 'a viewer sees only their own sessions');
  assert.equal(viewerSessions.every(row => row.current), true);
  assert.equal((await call(`/api/workspaces/${club.id}/sessions/${clubAdminSession}`, {token: viewer,
    body: {action: 'revoke'}})).status, 403, 'a viewer cannot revoke another member session');
  assert.equal((await call(`/api/workspaces/${club.id}/sessions/${clubAdminSession}`, {token: clubAdmin,
    body: {action: 'revoke'}})).status, 409, 'the current session must use logout');
  response = await call(`/api/workspaces/${club.id}/sessions/${editorSessionId}`, {token: clubAdmin,
    body: {action: 'revoke'}});
  assert.equal(response.status, 200);
  assert.equal((await call('/api/state', {token: editorSession})).status, 401, 'a revoked session is rejected');
  assert.equal((await call(`/api/workspaces/${club.id}/sessions/${editorSessionId}`, {token: clubAdmin,
    body: {action: 'revoke'}})).status, 404, 'a session is revoked once');

  // --- ownership transfer is explicit, atomic and auditable ----------------
  response = await call(`/api/workspaces/${club.id}/members/${viewerMember}`, {token: clubAdmin,
    body: {action: 'transfer'}});
  assert.equal(response.status, 200);
  assert.equal(response.data.from.role, 'editor');
  assert.equal(response.data.to.role, 'owner');
  assert.equal((await call(`/api/workspaces/${club.id}/invites`, {token: clubAdmin,
    body: {email: 'no@example.com', name: 'No', role: 'viewer'}})).status, 403,
    'the former owner is an editor');
  assert.equal((await call(`/api/workspaces/${club.id}/members/${viewerMember}`, {token: viewer,
    body: {action: 'transfer'}})).status, 409, 'an owner cannot transfer to themselves');
  response = await call(`/api/workspaces/${club.id}/members/${clubAdminMember}`, {token: viewer,
    body: {action: 'transfer'}});
  assert.equal(response.status, 200);
  assert.equal(response.data.to.role, 'owner', 'ownership can be transferred back');
  assert.equal((await call(`/api/workspaces/${club.id}/invites`, {token: clubAdmin,
    body: {email: 'back@example.com', name: 'Back', role: 'viewer'}})).status, 200,
    'the owner role is restored');

  response = await call('/api/audit?limit=50', {token: clubAdmin});
  assert.equal(response.status, 200);
  assert.equal(/aer1[si]_/.test(JSON.stringify(response.data)), false, 'audit rows must never contain a token');
  assert.match(JSON.stringify(response.data), /member\.ownership_transferred/);

  // --- deletion refuses the current and the last workspace ----------------
  response = await call(`/api/workspaces/${club.id}/delete`, {token: clubAdmin, body: {confirm: '俱乐部档案'}});
  assert.equal(response.status, 409, 'the current workspace cannot be deleted');
  response = await call('/api/session/switch', {token: clubAdmin, body: {workspaceId: main.id}});
  const mainAdmin = response.data.token;
  const mainAdminSession = (await call('/api/session', {token: mainAdmin})).data.session.id;
  response = await call(`/api/workspaces/${club.id}/delete`, {token: mainAdmin, body: {confirm: '错误名字'}});
  assert.equal(response.status, 400, 'deletion needs the exact workspace name');

  // --- owner re-entry is a loopback convenience, not authentication -------
  response = await call('/api/session/reenter', {body: {email: 'owner@example.com'}});
  assert.equal(response.status, 409, 'ambiguous re-entry asks for a workspace');
  assert.equal(response.data.choices.length, 2);
  response = await call('/api/session/reenter', {body: {email: 'owner@example.com', workspaceId: main.id}});
  assert.equal(response.status, 200);
  assert.equal(response.data.reentered, true);
  const reenteredOwnerSession = response.data.session.id;
  response = await call('/api/session/reenter', {body: {email: 'viewer@example.com'}});
  assert.equal(response.status, 403, 'only owners can re-enter');

  // A second owner session and a pending invite give the settings panel real
  // rows to review. The browser session stays a separate, current session.
  response = await call('/api/session/reenter', {body: {email: 'owner@example.com', workspaceId: main.id}});
  assert.equal(response.status, 200);
  const secondOwnerSession = response.data.token;
  response = await call(`/api/workspaces/${main.id}/invites`, {token: secondOwnerSession,
    body: {email: 'pending@example.com', name: '待接受', role: 'viewer'}});
  assert.equal(response.status, 200);
  const pendingInviteId = response.data.id;
  // Keep the review panel deterministic: only the extra session and the
  // browser session remain active in the main workspace.
  for (const sessionId of [mainAdminSession, reenteredOwnerSession]) {
    response = await call(`/api/workspaces/${main.id}/sessions/${sessionId}`, {token: secondOwnerSession, body: {action: 'revoke'}});
    assert.equal(response.status, 200, 'setup revokes an older owner session');
  }

  // --- browser: the gate, the owner session and the workspace panel -------
  browser = await chromium.launch({headless: true, ...(process.env.CHROME_PATH ? {executablePath: process.env.CHROME_PATH} : {})});
  const ownerContext = await browser.newContext({viewport: {width: 1440, height: 1000}});
  const ownerPage = await ownerContext.newPage();
  const errors = [];
  ownerPage.on('pageerror', error => errors.push(error.message));
  // The classic gate stays the fallback when the Atelier gate cannot be
  // loaded; it is opened directly, with the return that fallback would carry.
  await ownerPage.goto(base + '/classic.html?return=atelier');
  await ownerPage.getByRole('heading', {name: '打开飞行档案'}).waitFor();
  await ownerPage.locator('#github-signin').waitFor();
  await ownerPage.waitForFunction(() => document.querySelector('#atelier-gate')?.sheet);
  for (const width of [390, 768, 1024, 1440]) {
    await ownerPage.setViewportSize({width, height: 900});
    assert.ok(await ownerPage.locator('#session-gate').evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    if (process.env.NEXT_RECORD) await ownerPage.screenshot({path: '.tmp/gate-' + width + '.png'});
  }
  assert.equal(await ownerPage.locator('#github-signin').getAttribute('href'), '/api/auth/github/start?intent=signin');
  assert.equal(await ownerPage.locator('#claim-form').isVisible(), false, 'a claimed node hides the claim form');
  assert.equal(await ownerPage.locator('#reenter-form').isVisible(), true);
  assert.equal(await ownerPage.evaluate(() => document.cookie.includes('aerion_session')), false, 'the session cookie is HttpOnly');
  await ownerPage.locator('#reenter-form [name=email]').fill('owner@example.com');
  await ownerPage.locator('#reenter-form button[type=submit]').click();
  await ownerPage.locator('#reenter-workspace').waitFor({state: 'visible'});
  await ownerPage.locator('#reenter-workspace').selectOption({label: '主档案'});
  await ownerPage.locator('#reenter-form button[type=submit]').click();
  await ownerPage.locator('.lounge').waitFor();
  assert.equal(await ownerPage.evaluate(() => localStorage.getItem('aerion.server.mirror.v1')), null);
  // --- browser: the Atelier document serves the gate itself -----------------
  // An unauthenticated visitor of the root entry stays in Atelier: the gate is
  // mounted in place, nothing private is rendered, and a sign-in reloads the
  // shell onto the route the traveller asked for.
  const gateContext = await browser.newContext({viewport: {width: 1440, height: 1000}, locale: 'zh-CN'});
  const gatePage = await gateContext.newPage();
  const gateClassicDocuments = [];
  gatePage.on('pageerror', error => errors.push(error.message));
  gatePage.on('request', request => {
    if (request.resourceType() === 'document' && new URL(request.url()).pathname.endsWith('/classic.html')) {
      gateClassicDocuments.push(request.url());
    }
  });
  await gatePage.goto(base + '/#/flights');
  await gatePage.getByRole('heading', {name: '打开飞行档案'}).waitFor();
  assert.equal(new URL(gatePage.url()).pathname, '/');
  assert.equal(new URL(gatePage.url()).hash, '#/flights');
  assert.equal(await gatePage.evaluate(() => document.documentElement.dataset.atelierAuth), 'required');
  assert.equal(await gatePage.locator('#view').isVisible(), false, 'the shell is hidden behind the gate');
  assert.equal(await gatePage.locator('#atelier-gate-github').isVisible(), true);
  assert.equal(await gatePage.locator('#atelier-gate-github').getAttribute('href'), '/api/auth/github/start?intent=signin');
  assert.equal(await gatePage.locator('#atelier-gate-claim').isVisible(), false, 'a claimed node hides the claim form');
  assert.equal(await gatePage.locator('#atelier-gate-token-label').isVisible(), false);
  assert.equal(await gatePage.locator('#atelier-gate-accept').isVisible(), true);
  assert.equal(await gatePage.locator('#atelier-gate-reenter').isVisible(), true);
  assert.match(await gatePage.locator('#atelier-gate-deck').innerText(), /已关联的 GitHub/);
  assert.match(await gatePage.locator('#atelier-gate-status').innerText(), /工作区所有者也可以使用邮箱进入/);
  assert.deepEqual(await gatePage.evaluate(() => window.aerionCapabilities),
    {edits: false, research: false, attachments: false, sync: false});
  for (const width of [390, 768, 1024, 1440]) {
    await gatePage.setViewportSize({width, height: 900});
    assert.ok(await gatePage.locator('#atelier-account-gate').evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  }
  await gatePage.setViewportSize({width: 1440, height: 1000});
  // The same gate in an English browser: every sentence the gate shows is
  // translated, and nothing else changes.
  const englishContext = await browser.newContext({viewport: {width: 1440, height: 1000}});
  const englishPage = await englishContext.newPage();
  englishPage.on('pageerror', error => errors.push(error.message));
  await englishPage.goto(base + '/#/flights');
  await englishPage.getByRole('heading', {name: 'Open your flight archive'}).waitFor();
  assert.match(await englishPage.locator('#atelier-gate-deck').innerText(), /linked GitHub account/);
  assert.equal(await englishPage.locator('#atelier-gate-github').innerText(), 'Sign in with GitHub');
  assert.equal(await englishPage.locator('#atelier-gate-reenter button[type=submit]').innerText(), 'Enter as owner');
  await englishContext.close();
  await gatePage.locator('#atelier-gate-reenter [name=email]').fill('owner@example.com');
  await gatePage.locator('#atelier-gate-reenter button[type=submit]').click();
  await gatePage.locator('#atelier-gate-workspace').waitFor({state: 'visible'});
  await gatePage.locator('#atelier-gate-workspace').selectOption({label: '主档案'});
  await gatePage.locator('#atelier-gate-reenter button[type=submit]').click();
  await gatePage.waitForFunction(() => document.body.dataset.route === 'flights');
  assert.equal(new URL(gatePage.url()).pathname, '/next.html');
  assert.equal(new URL(gatePage.url()).hash, '#/flights', 'the sign-in reloads onto the route the traveller asked for');
  assert.deepEqual(gateClassicDocuments, [], 'the Atelier gate never leaves for the classic shell');
  // The extra owner session is revoked so the review panel below stays deterministic.
  const gateSession = await gatePage.evaluate(async () =>
    (await (await fetch('/api/session', {cache: 'no-store'})).json()).session.id);
  response = await call(`/api/workspaces/${main.id}/sessions/${gateSession}`,
    {token: secondOwnerSession, body: {action: 'revoke'}});
  assert.equal(response.status, 200, 'the gate session is revoked after the check');
  await gateContext.close();

  await ownerPage.goto(base + '/classic.html');
  await ownerPage.locator('#workspace-context[data-state=ready]').waitFor({timeout: 15000});
  assert.match(await ownerPage.locator('#context-mode').innerText(), /主档案 · 所有者/);
  // A shared workspace never mirrors its archive into browser storage, and a
  // private upload is served only to the signed-in workspace: neither its
  // metadata nor its bytes enter the service worker cache.
  const ownerUpload = await ownerPage.evaluate(async () => {
    const marker = 'TENANCY-PRIVATE-UPLOAD-MARKER';
    const created = await fetch('/api/uploads?kind=text&retention=workspace', {
      method: 'POST', headers: {'Content-Type': 'text/plain'}, body: marker,
    });
    const view = await created.json();
    const id = view.artifact?.id;
    const metadata = await fetch('/api/uploads/' + id);
    const content = await fetch('/api/uploads/' + id + '/content');
    const body = await content.text();
    const cached = [];
    for (const name of await caches.keys()) {
      const cache = await caches.open(name);
      for (const request of await cache.keys()) cached.push(request.url);
    }
    const removed = await fetch('/api/uploads/' + id + '/delete', {method: 'POST'});
    return {
      statuses: [created.status, metadata.status, content.status, removed.status],
      id, marker, body, metadata: await metadata.json(),
      disposition: content.headers.get('content-disposition'),
      cacheControl: content.headers.get('cache-control'),
      cached, mirror: localStorage.getItem('aerion.server.mirror.v1'),
      flag: JSON.parse(localStorage.getItem('aerion.server.v1') || 'null'),
      stored: Object.values(localStorage),
    };
  });
  assert.deepEqual(ownerUpload.statuses, [200, 200, 200, 200], 'the browser reaches its own uploads');
  assert.match(ownerUpload.id, /^art_[a-f0-9]{32}$/);
  assert.equal(ownerUpload.body, ownerUpload.marker);
  assert.deepEqual(Object.keys(ownerUpload.metadata).sort(), ['artifact', 'contentType', 'expiresAt']);
  assert.match(ownerUpload.disposition, /^attachment; filename="art_[a-f0-9]{32}"$/);
  assert.equal(ownerUpload.cacheControl, 'no-store');
  assert.equal(ownerUpload.mirror, null, 'a shared workspace must never mirror its archive into browser storage');
  assert.equal(ownerUpload.flag.mode, 'workspace');
  assert.equal(ownerUpload.stored.some(value => String(value).includes(ownerUpload.marker)
    || String(value).includes(ownerUpload.id)), false, 'upload metadata must stay out of browser storage');
  assert.equal(ownerUpload.cached.some(url => url.includes('/api/uploads')
    || url.includes(ownerUpload.id) || url.includes(ownerUpload.marker)), false,
    'private upload responses must never enter a browser cache');
  // An empty workspace shows the first-run cards, and they speak for the workspace rather than for this browser.
  await ownerPage.locator('#first-run').waitFor();
  assert.equal(await ownerPage.evaluate(() => window.aerionSession?.mode), 'workspace');
  assert.equal(await ownerPage.locator('.first-run-card').count(), 3);
  assert.match(await ownerPage.locator('#first-run-lead').innerText(), /工作区成员都能看到/);
  await ownerPage.locator('#github-link:not([hidden])').waitFor({state:'attached'});
  assert.equal(await ownerPage.locator('#github-link').getAttribute('href'), '/api/auth/github/start?intent=link');
  await ownerPage.goto(base + '/classic.html#/settings');
  await ownerPage.locator('#workspace-panel').waitFor({state: 'visible'});
  await ownerPage.locator('#workspace-members tbody tr').first().waitFor();
  assert.equal(await ownerPage.locator('#workspace-role').innerText(), '所有者');
  assert.match(await ownerPage.locator('#workspace-summary').innerText(), /owner@example\.com/);
  assert.equal(await ownerPage.locator('#workspace-invite').isVisible(), true);
  assert.equal(await ownerPage.locator('#workspace-members tbody tr').count(), 1);
  assert.equal(await ownerPage.locator('#workspace-delete-target option').count(), 1);
  assert.equal(await ownerPage.locator('#workspace-delete-target option').innerText(), '俱乐部档案');
  await ownerPage.locator('#workspace-audit li').first().waitFor();
  assert.match(await ownerPage.locator('#workspace-audit').innerText(), /所有者重新进入|建立工作区所有者/);
  await ownerPage.locator('#workspace-sessions tbody tr').first().waitFor();
  assert.equal(await ownerPage.locator('#workspace-sessions tbody tr').count(), 2);
  assert.equal(await ownerPage.locator('#workspace-sessions tbody tr').filter({hasText: '当前会话'}).count(), 1);
  const revocableSession = ownerPage.locator('#workspace-sessions tbody tr')
    .filter({has: ownerPage.getByRole('button', {name: '撤销'})});
  assert.equal(await revocableSession.count(), 1);
  if (process.env.PREVIEW_TENANCY) await ownerPage.screenshot({path: process.env.PREVIEW_TENANCY, fullPage: true});
  if (process.env.PREVIEW_TENANCY_MOBILE) {
    await ownerPage.setViewportSize({width: 390, height: 900});
    await ownerPage.screenshot({path: process.env.PREVIEW_TENANCY_MOBILE, fullPage: true});
    await ownerPage.setViewportSize({width: 1440, height: 1000});
  }
  ownerPage.once('dialog', dialog => dialog.accept());
  await revocableSession.getByRole('button', {name: '撤销'}).click();
  await ownerPage.waitForFunction(() => document.querySelectorAll('#workspace-sessions tbody tr').length === 1);
  assert.equal((await call('/api/session', {token: secondOwnerSession})).status, 401,
    'the browser revoked the second owner session');
  assert.equal(await ownerPage.locator('#workspace-members .invite-list li').count(), 1);
  assert.match(await ownerPage.locator('#workspace-members .invite-list').innerText(), /pending@example\.com/);
  ownerPage.once('dialog', dialog => dialog.accept());
  await ownerPage.locator('#workspace-members .invite-list').getByRole('button', {name: '撤销'}).click();
  await ownerPage.waitForFunction(() => !document.querySelector('#workspace-members .invite-list'));
  response = await call('/api/session/reenter', {body: {email: 'owner@example.com', workspaceId: main.id}});
  const verifyOwner = response.data.token;
  response = await call(`/api/workspaces/${main.id}/members`, {token: verifyOwner});
  assert.equal(response.data.invites.length, 0, 'the browser revoked the pending invite');
  assert.equal(response.data.invites.some(row => row.id === pendingInviteId), false);

  // --- browser: accepting an invite lands a viewer in a read-only session --
  response = await call('/api/session/reenter', {body: {email: 'owner@example.com', workspaceId: main.id}});
  assert.equal(response.status, 200);
  response = await call('/api/session/switch', {token: response.data.token, body: {workspaceId: club.id}});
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
  // The invitation link opens the gate inside the Atelier document. The token
  // is in the form and no longer in the address bar, and no archive is loaded
  // behind the gate.
  const joinClassicDocuments = [];
  viewerPage.on('request', request => {
    if (request.resourceType() === 'document' && new URL(request.url()).pathname.endsWith('/classic.html')) {
      joinClassicDocuments.push(request.url());
    }
  });
  await viewerPage.goto(base + '/#/join/' + browserInvite);
  await viewerPage.getByRole('heading', {name: /打开飞行档案|Open your flight archive/}).waitFor();
  assert.equal(new URL(viewerPage.url()).hash, '', 'the single-use token leaves the address bar');
  assert.equal(await viewerPage.locator('#atelier-gate-accept [name=token]').inputValue(), browserInvite);
  assert.equal(await viewerPage.locator('#atelier-gate-claim').isVisible(), false);
  assert.equal(await viewerPage.locator('#view').isVisible(), false);
  await viewerPage.locator('#atelier-gate-accept button[type=submit]').click();
  // A sign-in reloads the shell, which re-bootstraps and re-validates the
  // session binding: the read-only member lands on the Atelier home.
  await viewerPage.locator('.lounge').waitFor({timeout: 15000});
  const joined = new URL(viewerPage.url());
  assert.equal(joined.pathname, '/next.html');
  assert.equal(joined.search, '');
  assert.equal(joined.hash, '');
  assert.equal(await viewerPage.locator('#role').innerText(), 'viewer');
  assert.deepEqual(await viewerPage.evaluate(() => window.aerionCapabilities),
    {edits: false, research: false, attachments: false, sync: false});
  assert.deepEqual(joinClassicDocuments, [], 'an invitation link never leaves the Atelier document');
  // The classic shell shows the same read-only session.
  await viewerPage.goto(base + '/classic.html');
  await viewerPage.locator('#workspace-context[data-state=ready]').waitFor({timeout: 15000});
  assert.match(await viewerPage.locator('#context-mode').innerText(), /俱乐部档案 · 只读/);
  assert.equal(await viewerPage.evaluate(() => document.documentElement.dataset.role), 'viewer');
  assert.equal(await viewerPage.evaluate(() => window.aerionRole), 'viewer');
  // A read-only member is never asked to start a collection, whatever the archive holds.
  await viewerPage.goto(base + '/classic.html');
  await viewerPage.locator('#workspace-context[data-state=ready]').waitFor({timeout: 15000});
  assert.equal(await viewerPage.locator('#first-run').isVisible(), false, 'a read-only member is never shown the first-run cards');
  await viewerPage.goto(base + '/classic.html#/settings');
  await viewerPage.locator('#workspace-panel').waitFor({state: 'visible'});
  assert.equal(await viewerPage.locator('#workspace-role').innerText(), '只读');
  assert.equal(await viewerPage.locator('#workspace-invite').isVisible(), false);
  assert.equal(await viewerPage.locator('#workspace-create').isVisible(), false);
  assert.match(await viewerPage.locator('#workspace-delete-note').innerText(), /只有所有者/);
  await viewerPage.goto(base + '/classic.html#/billing');
  await viewerPage.locator('#billing-badge').getByText('云端 · Free').waitFor();
  await viewerPage.locator('#billing-metrics').getByText('本月新研究').waitFor();
  assert.equal(await viewerPage.locator('#billing-budget-form').isVisible(), false);
  assert.equal(await viewerPage.locator('#billing-statement-form').isVisible(), false);
  assert.equal(await viewerPage.locator('.billing-plan-action').first().isVisible(), false);
  assert.equal(await viewerPage.locator('#billing-key').isVisible(), false);
  if (process.env.PREVIEW_TENANCY_VIEWER) await viewerPage.screenshot({path: process.env.PREVIEW_TENANCY_VIEWER, fullPage: true});

  // --- Atelier workspace offline/recovery and session revocation -----------
  // The shared workspace never mirrors its archive: the Atelier shell loads
  // from the worker cache, shows the node requirement and refuses local edits.
  const viewerClassicDocuments = [];
  viewerPage.on('request', request => {
    if (request.resourceType() === 'document' && new URL(request.url()).pathname.endsWith('/classic.html')) {
      viewerClassicDocuments.push(request.url());
    }
  });
  await viewerPage.goto(base + '/next.html#/today', {waitUntil: 'load'});
  await viewerPage.locator('.lounge').waitFor();
  await viewerPage.waitForFunction(() => navigator.serviceWorker.ready.then(() => true));
  await viewerPage.reload({waitUntil: 'load'});
  await viewerPage.locator('.lounge').waitFor();
  assert.deepEqual(await viewerPage.evaluate(() => window.aerionCapabilities),
    {edits: false, research: false, attachments: false, sync: false});
  await viewerContext.setOffline(true);
  await viewerPage.reload({waitUntil: 'load'});
  await viewerPage.locator('#recovery:not([hidden])').waitFor();
  assert.equal(await viewerPage.evaluate(() => document.documentElement.dataset.archiveMode), 'workspace-offline');
  assert.equal(await viewerPage.evaluate(() => document.documentElement.dataset.recovery), 'true');
  assert.deepEqual(await viewerPage.evaluate(() => window.aerionCapabilities),
    {edits: false, research: false, attachments: false, sync: false});
  assert.match(await viewerPage.locator('#recovery').innerText(), /(工作区需要连接服务|needs its node)/);
  assert.equal(await viewerPage.locator('#view').isVisible(), false);
  assert.equal(await viewerPage.evaluate(() => localStorage.getItem('aerion.server.mirror.v1')), null,
    'a shared workspace never creates a browser mirror offline');
  assert.deepEqual(viewerClassicDocuments, [], 'workspace offline recovery stays in Atelier');
  await viewerContext.setOffline(false);
  await viewerPage.reload({waitUntil: 'load'});
  await viewerPage.locator('.lounge').waitFor();
  assert.equal(await viewerPage.evaluate(() => localStorage.getItem('aerion.server.mirror.v1')), null);

  // A fresh club-owner session revokes the browser viewer session; reloading
  // Atelier then gates the document in place and shows no workspace archive.
  let tempSession = await call('/api/session/reenter', {body: {email: 'owner@example.com', workspaceId: main.id}});
  assert.equal(tempSession.status, 200);
  response = await call('/api/session/switch', {token: tempSession.data.token, body: {workspaceId: club.id}});
  assert.equal(response.status, 200);
  const tempClubOwner = response.data.token;
  const browserViewerSession = await viewerPage.evaluate(async () =>
    (await (await fetch('/api/session', {cache: 'no-store'})).json()).session.id);
  response = await call(`/api/workspaces/${club.id}/sessions/${browserViewerSession}`,
    {token: tempClubOwner, body: {action: 'revoke'}});
  assert.equal(response.status, 200, 'the club owner revokes the browser viewer session');
  await viewerPage.reload({waitUntil: 'load'});
  // This context keeps the browser's own language, so the gate may answer in
  // either catalogue.
  await viewerPage.getByRole('heading', {name: /打开飞行档案|Open your flight archive/}).waitFor();
  assert.equal(new URL(viewerPage.url()).pathname, '/next.html');
  assert.deepEqual(viewerClassicDocuments, [], 'a revoked session is gated inside Atelier');
  assert.equal(await viewerPage.evaluate(() => localStorage.getItem('aerion.server.mirror.v1')), null);
  assert.equal(await viewerPage.locator('#atelier-account-gate').isVisible(), true);
  assert.equal(await viewerPage.locator('#view').isVisible(), false);

  // Operator suspension ends every session and says the workspace is
  // suspended; it is not a logout and never exposes the archive.
  response = await call(`/api/admin/workspaces/${club.id}/suspend`,
    {token: ADMIN_TOKEN, body: {reason: 'recovery smoke'}});
  assert.equal(response.status, 200);
  assert.equal(response.data.workspace.state, 'suspended');
  assert.equal(await viewerPage.evaluate(() => localStorage.getItem('aerion.server.mirror.v1')), null);
  response = await call('/api/session/reenter', {body: {email: 'owner@example.com', workspaceId: club.id}});
  assert.equal(response.status, 403);
  assert.equal(response.data.code, 'workspace_suspended');
  response = await call('/api/admin/workspaces/' + club.id + '/resume', {token: ADMIN_TOKEN, body: {}});
  assert.equal(response.status, 200);
  assert.equal(await viewerPage.evaluate(() => localStorage.getItem('aerion.server.mirror.v1')), null);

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

  // --- GitHub sign-in: the start redirect and the state gate, no network ---
  session = await call('/api/session', {token: mainAdminAgain});
  assert.equal(session.data.github.configured, true, 'a configured node advertises the client id');
  assert.equal(session.data.github.clientId, 'Iv1.0000000000000000');
  assert.equal(session.data.hosted, false);
  assert.equal(/placeholder-client-secret/.test(JSON.stringify(session.data)), false, 'the client secret never leaves the process');
  const identity = await call('/api/session/identity', {token: mainAdminAgain});
  assert.deepEqual(identity.data.identities, []);
  assert.equal(identity.data.auth, 'local');

  const start = intent => fetch(base + '/api/auth/github/start?intent=' + intent, {
    headers: {Authorization: 'Bearer ' + mainAdminAgain}, redirect: 'manual'});
  response = await start('link');
  assert.equal(response.status, 302);
  assert.equal(await response.text(), '', 'a redirect carries no body');
  const authorize = new URL(response.headers.get('location'));
  assert.equal(authorize.origin + authorize.pathname, 'https://github.com/login/oauth/authorize');
  assert.equal(authorize.searchParams.get('client_id'), 'Iv1.0000000000000000');
  assert.equal(authorize.searchParams.get('redirect_uri'), base + '/api/auth/github/callback');
  assert.equal(authorize.searchParams.get('scope'), 'read:user');
  assert.equal(authorize.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(authorize.searchParams.get('code_challenge').length, 43);
  const oauthCookie = response.headers.get('set-cookie');
  assert.match(oauthCookie, /^aerion_oauth=[^;]+; Path=\/api\/auth\/github; HttpOnly; SameSite=Lax; Max-Age=600$/);
  let nonce = oauthCookie.split(';')[0].split('=')[1];
  const state = authorize.searchParams.get('state');
  assert.equal(new URLSearchParams(authorize.search).has('client_secret'), false);

  // The callback needs the browser's nonce cookie and the state it was issued
  // for; a rejected attempt is destroyed and never reaches GitHub.
  const callback = (query, cookie) => fetch(base + '/api/auth/github/callback?' + query, {
    headers: cookie === null ? {} : {Cookie: 'aerion_oauth=' + (cookie || nonce)}, redirect: 'manual'});
  response = await callback('code=abcdef0123456789abcd&state=' + state, null);
  assert.equal(response.headers.get('location'), '/?github_error=state', 'no cookie, no session');
  response = await start('link');
  assert.equal(response.headers.get('location').startsWith('https://github.com/login/oauth/authorize'), true);
  const replayed = new URL(response.headers.get('location')).searchParams.get('state');
  assert.notEqual(replayed, state, 'a new attempt gets a new state');
  nonce = response.headers.get('set-cookie').split(';')[0].split('=')[1];
  response = await callback('code=abcdef0123456789abcd&state=' + replayed, 'wrong-nonce-value-000000');
  assert.equal(response.headers.get('location'), '/?github_error=state', 'another browser cannot finish the flow');
  response = await callback('code=abcdef0123456789abcd&state=forged-state-value-000000');
  assert.equal(response.headers.get('location'), '/?github_error=state');
  response = await callback('code=bad%20code&state=' + replayed);
  assert.equal(response.headers.get('location'), '/?github_error=invalid_request');
  response = await callback('error=access_denied&error_description=%3Cscript%3E&state=' + replayed);
  assert.equal(response.headers.get('location'), '/?github_error=denied', 'a provider error is reduced to a fixed code');
  assert.equal(/script/.test(response.headers.get('location')), false);
  response = await fetch(base + '/api/auth/github/start?intent=delete', {redirect: 'manual'});
  assert.equal(response.headers.get('location'), '/?github_error=invalid_request');
  response = await fetch(base + '/api/auth/github/start?intent=link', {redirect: 'manual'});
  assert.equal(response.headers.get('location'), '/?github_error=auth_required', 'linking needs a session');
  response = await fetch(base + '/api/auth/github/start', {method: 'POST', redirect: 'manual'});
  assert.equal(response.status, 404);
  assert.deepEqual((await call('/api/session/identity', {token: mainAdminAgain})).data.identities, []);
  assert.equal((await call('/api/session', {token: mainAdminAgain})).status, 200, 'nothing above touched the session');

  // --- a hosted node: the operator's claim, open sign-up and the caps -------
  let hosted = await callHosted('/api/session');
  assert.equal(hosted.status, 401);
  assert.equal(hosted.data.hosted, true);
  assert.equal(hosted.data.claim, true, 'a hosted node without an owner asks for the operator claim');
  assert.equal(hosted.data.signup, 'open');
  assert.equal(hosted.headers['strict-transport-security'], 'max-age=31536000');
  const ownerBody = {name: 'Hugo', email: 'owner@example.com', workspaceName: '主档案'};
  assert.equal((await callHosted('/api/session/claim', {body: ownerBody})).status, 403,
    'a hosted node never claims on loopback alone');
  assert.equal((await callHosted('/api/session/claim', {body: {...ownerBody, bootstrapToken: 'wrong-' + '0'.repeat(40)}})).status, 403);

  // The browser gate on the same node: the claim form with its token field.
  const hostedContext = await browser.newContext({viewport: {width: 1440, height: 1000}});
  const hostedPage = await hostedContext.newPage();
  hostedPage.on('pageerror', error => errors.push(error.message));
  await hostedPage.goto(hostedBase + '/classic.html');
  await hostedPage.getByRole('heading', {name: '打开飞行档案'}).waitFor();
  assert.equal(await hostedPage.locator('#claim-form').isVisible(), true);
  assert.equal(await hostedPage.locator('#claim-token-label').isVisible(), true);
  assert.match(await hostedPage.locator('.gate-deck').innerText(), /引导令牌/);
  await hostedPage.locator('#claim-form [name=name]').fill('Hugo');
  await hostedPage.locator('#claim-form [name=email]').fill('owner@example.com');
  await hostedPage.locator('#claim-form [name=workspaceName]').fill('主档案');
  await hostedPage.locator('#claim-form [name=bootstrapToken]').fill('wrong-' + '0'.repeat(40));
  await hostedPage.locator('#claim-form button[type=submit]').click();
  await hostedPage.locator('#gate-status').filter({hasText: '引导令牌不正确'}).waitFor();
  assert.equal(await hostedPage.locator('#claim-form [name=bootstrapToken]').inputValue(), '',
    'a refused proof is dropped from the page');
  await hostedPage.locator('#claim-form [name=bootstrapToken]').fill(BOOTSTRAP);
  await Promise.all([
    hostedPage.waitForResponse(answer => answer.url().endsWith('/api/session/claim') && answer.status() === 200),
    hostedPage.locator('#claim-form button[type=submit]').click(),
  ]);
  await hostedPage.waitForFunction(() => document.readyState === 'complete'
    && (document.querySelector('#claim-form')?.hidden === true || document.querySelector('#session-gate')?.hidden === true));
  const ownerCookie = (await hostedContext.cookies()).find(cookie => cookie.name === 'aerion_session');
  assert.ok(ownerCookie?.value.startsWith('aer1s_'), 'the claim left its session in the browser cookie jar');
  hosted = await callHosted('/api/session');
  assert.equal(hosted.data.claim, false, 'the browser claim created the first owner');
  assert.equal((await callHosted('/api/session/claim', {body: {...ownerBody, bootstrapToken: BOOTSTRAP}})).status, 409,
    'the token only works while the node has no owner');
  assert.equal((await callHosted('/api/session/reenter', {body: {email: 'owner@example.com'}})).status, 403,
    'a hosted node has no owner re-entry');
  hosted = await callHosted('/api/session', {cookie: ownerCookie.value});
  assert.equal(hosted.status, 200);
  assert.equal(hosted.data.hosted, true);
  assert.equal(hosted.data.signup, 'open');
  assert.equal(hosted.data.role, 'owner');
  assert.equal(hosted.data.workspace.name, '主档案');
  const hostedOwner = hosted.data.token;
  const hostedStart = await callHosted('/api/auth/github/start?intent=signin');
  assert.equal(hostedStart.status, 302);
  assert.equal(new URL(hostedStart.headers.location).searchParams.get('redirect_uri'),
    'https://aerion.example/api/auth/github/callback', 'the callback is the public origin, not loopback');
  response = await callHosted('/api/workspaces', {token: hostedOwner, body: {name: '第二个'}});
  assert.equal(response.status, 200);
  response = await callHosted('/api/workspaces', {token: hostedOwner, body: {name: '第三个'}});
  assert.equal(response.status, 403, 'the node cap refuses another workspace');
  assert.equal(response.data.code, 'node_full');
  const hostedAudit = (await callHosted('/api/audit?limit=50', {token: hostedOwner})).data;
  assert.equal(/bootstrap-|aer1s_/.test(JSON.stringify(hostedAudit)), false, 'the audit never contains a token');
  // A visitor of the claimed node: no claim form, no re-entry, open sign-up.
  const guestContext = await browser.newContext({viewport: {width: 1440, height: 1000}});
  const guestPage = await guestContext.newPage();
  guestPage.on('pageerror', error => errors.push(error.message));
  await guestPage.goto(hostedBase + '/classic.html');
  await guestPage.getByRole('heading', {name: '打开飞行档案'}).waitFor();
  assert.equal(await guestPage.locator('#claim-form').isVisible(), false);
  assert.equal(await guestPage.locator('#claim-token-label').isVisible(), false);
  assert.equal(await guestPage.locator('#reenter-form').isVisible(), false);
  assert.equal(await guestPage.locator('#github-signin').isVisible(), true);
  assert.equal(await guestPage.locator('#github-signin').innerText(), '使用 GitHub 登录或注册');
  assert.match(await guestPage.locator('.gate-deck').innerText(), /首次登录/);

  // The same claimed node in the Atelier document: the gate is mounted in
  // place, with no navigation to the classic shell.
  const atelierGuestContext = await browser.newContext({viewport: {width: 1440, height: 1000}, locale: 'zh-CN'});
  const atelierGuestPage = await atelierGuestContext.newPage();
  const atelierGuestClassic = [];
  atelierGuestPage.on('pageerror', error => errors.push(error.message));
  atelierGuestPage.on('request', request => {
    if (request.resourceType() === 'document' && new URL(request.url()).pathname.endsWith('/classic.html')) {
      atelierGuestClassic.push(request.url());
    }
  });
  await atelierGuestPage.goto(hostedBase + '/');
  await atelierGuestPage.getByRole('heading', {name: '打开飞行档案'}).waitFor();
  assert.equal(new URL(atelierGuestPage.url()).pathname, '/');
  assert.equal(await atelierGuestPage.locator('#atelier-gate-claim').isVisible(), false);
  assert.equal(await atelierGuestPage.locator('#atelier-gate-token-label').isVisible(), false);
  assert.equal(await atelierGuestPage.locator('#atelier-gate-reenter').isVisible(), false);
  assert.equal(await atelierGuestPage.locator('#atelier-gate-github').isVisible(), true);
  assert.equal(await atelierGuestPage.locator('#atelier-gate-github').innerText(), '使用 GitHub 登录或注册');
  assert.match(await atelierGuestPage.locator('#atelier-gate-deck').innerText(), /首次登录/);
  assert.deepEqual(atelierGuestClassic, [], 'the Atelier gate never leaves for the classic shell');
  await atelierGuestContext.close();

  // An unclaimed node, claimed through the Atelier gate: the bootstrap token
  // is asked for, a wrong proof is refused and dropped from the page, and the
  // right one leaves a session that reopens the shell in place.
  const atelierContext = await browser.newContext({viewport: {width: 1440, height: 1000}, locale: 'zh-CN'});
  const atelierPage = await atelierContext.newPage();
  const atelierClassic = [];
  atelierPage.on('pageerror', error => errors.push(error.message));
  atelierPage.on('request', request => {
    if (request.resourceType() === 'document' && new URL(request.url()).pathname.endsWith('/classic.html')) {
      atelierClassic.push(request.url());
    }
  });
  await atelierPage.goto(atelierBase + '/');
  await atelierPage.getByRole('heading', {name: '打开飞行档案'}).waitFor();
  assert.equal(await atelierPage.locator('#atelier-gate-claim').isVisible(), true);
  assert.equal(await atelierPage.locator('#atelier-gate-token-label').isVisible(), true);
  assert.equal(await atelierPage.locator('#atelier-gate-accept').isVisible(), false);
  assert.match(await atelierPage.locator('#atelier-gate-deck').innerText(), /引导令牌/);
  await atelierPage.locator('#atelier-gate-claim [name=name]').fill('Hugo');
  await atelierPage.locator('#atelier-gate-claim [name=email]').fill('owner@example.com');
  await atelierPage.locator('#atelier-gate-claim [name=workspaceName]').fill('主档案');
  await atelierPage.locator('#atelier-gate-claim [name=bootstrapToken]').fill('wrong-' + '0'.repeat(40));
  await atelierPage.locator('#atelier-gate-claim button[type=submit]').click();
  await atelierPage.locator('#atelier-gate-status').filter({hasText: '引导令牌不正确'}).waitFor();
  assert.equal(await atelierPage.locator('#atelier-gate-claim [name=bootstrapToken]').inputValue(), '',
    'a refused proof is dropped from the page');
  await atelierPage.locator('#atelier-gate-claim [name=bootstrapToken]').fill(BOOTSTRAP);
  await Promise.all([
    atelierPage.waitForResponse(answer => answer.url().endsWith('/api/session/claim') && answer.status() === 200),
    atelierPage.locator('#atelier-gate-claim button[type=submit]').click(),
  ]);
  await atelierPage.locator('#identity').filter({hasText: 'Hugo'}).waitFor();
  const atelierOwnerCookie = (await atelierContext.cookies()).find(cookie => cookie.name === 'aerion_session');
  assert.ok(atelierOwnerCookie?.value.startsWith('aer1s_'), 'the claim left its session in the browser cookie jar');
  assert.deepEqual(atelierClassic, [], 'the Atelier claim never leaves for the classic shell');
  await atelierContext.close();

  // --- browser: Settings serves account and workspace administration -------
  // The node's own roster decides what the page shows: a second workspace to
  // switch to, a second member whose role can change and whose session can be
  // revoked, and the classic exits that stay registered for the groups that
  // are still classic. Every rule is the node's; the page only asks.
  response = await callSettings('/api/session/claim', {body: {name: 'Hugo', email: 'owner@example.com', workspaceName: '主档案'}});
  assert.equal(response.status, 200);
  assert.equal(response.data.role, 'owner');
  const settingsOwner = response.data.token;
  const settingsMain = (await callSettings('/api/workspaces', {token: settingsOwner})).data.current;
  assert.equal(settingsMain.name, '主档案');
  response = await callSettings('/api/workspaces', {token: settingsOwner, body: {name: '切换目标'}});
  assert.equal(response.status, 200);
  const switchTarget = response.data.workspace;
  assert.equal(switchTarget.path, undefined, 'workspace filesystem paths must not leak');
  response = await callSettings(`/api/workspaces/${settingsMain.id}/invites`, {token: settingsOwner,
    body: {email: 'settings@example.com', name: '设置成员', role: 'editor'}});
  assert.equal(response.status, 200);
  response = await callSettings('/api/session/accept', {body: {token: response.data.token}});
  assert.equal(response.status, 200);
  assert.equal(response.data.role, 'editor');
  const settingsMemberToken = response.data.token;
  assert.match(settingsMemberToken, /^aer1s_/, 'an accepted invitation opens a session token');
  const settingsMemberId = (await callSettings('/api/session', {token: settingsMemberToken})).data.member.id;

  const settingsContext = await browser.newContext({viewport: {width: 1440, height: 1000}, locale: 'zh-CN'});
  const settingsPage = await settingsContext.newPage();
  const settingsClassic = [];
  settingsPage.on('pageerror', error => errors.push(error.message));
  settingsPage.on('request', request => {
    if (request.resourceType() === 'document' && new URL(request.url()).pathname.endsWith('/classic.html')) {
      settingsClassic.push(request.url());
    }
  });
  await settingsPage.goto(settingsBase + '/#/settings');
  await settingsPage.getByRole('heading', {name: '打开飞行档案'}).waitFor();
  await settingsPage.locator('#atelier-gate-reenter [name=email]').fill('owner@example.com');
  await settingsPage.locator('#atelier-gate-reenter button[type=submit]').click();
  await settingsPage.locator('#atelier-gate-workspace').waitFor({state: 'visible'});
  await settingsPage.locator('#atelier-gate-workspace').selectOption({label: '主档案'});
  await settingsPage.locator('#atelier-gate-reenter button[type=submit]').click();
  await settingsPage.waitForFunction(() => document.body.dataset.route === 'settings');
  await settingsPage.locator('#atelier-settings').waitFor({state: 'visible'});
  await settingsPage.locator('#atelier-settings[data-state=ready]').waitFor();
  assert.equal(new URL(settingsPage.url()).hash, '#/settings', 'the sign-in reloads onto the route the traveller asked for');
  assert.equal(await settingsPage.locator('#role').innerText(), 'owner');
  assert.match(await settingsPage.locator('#atelier-settings-account').innerText(),
    /^当前工作区 主档案 · 所有者 · owner@example\.com · 会话到期 /);
  assert.equal(await settingsPage.locator('#atelier-settings-note').innerText(),
    '轮换会立即撤销旧令牌；退出登录或退出工作区会立即结束当前会话。');
  // The groups that are still classic keep their registered exits.
  // The index is the only list of the groups that are still classic: the
  // classic link panel is not shown beside it for a workspace session, and a
  // row that opens a classic page uses that page's registered exit.
  assert.equal(await settingsPage.getByRole('link', {name: '账户及同步'}).count(), 0);
  assert.equal(await settingsPage.getByRole('link', {name: '账单及预算'}).getAttribute('href'), './classic.html#/billing');
  assert.equal(await settingsPage.locator('#atelier-settings-workspaces .badge').innerText(), '主档案 · 当前');
  assert.equal(await settingsPage.locator('#atelier-settings-workspaces button').innerText(), '切换到 切换目标');
  // The roster is the node's, and the current member is never given a control
  // that would act on themselves.
  const memberRows = settingsPage.locator('#atelier-settings-members tbody tr');
  assert.equal(await memberRows.count(), 2);
  const selfRow = memberRows.filter({hasText: 'owner@example.com'});
  assert.equal(await selfRow.locator('select').count(), 0, 'the current member has no role control');
  assert.equal(await selfRow.locator('button').count(), 0, 'the current member has no removal control');
  assert.match(await selfRow.innerText(), /当前会话/);
  const otherRow = memberRows.filter({hasText: 'settings@example.com'});
  assert.equal(await otherRow.locator('select').count(), 1);
  assert.equal(await otherRow.getByRole('button', {name: '移交'}).count(), 1);
  assert.equal(await otherRow.getByRole('button', {name: '移除'}).count(), 1);
  assert.match(await otherRow.innerText(), /编辑/);
  assert.equal(await settingsPage.locator('#atelier-settings-invite').isVisible(), true);
  // The identity events are the node's audit, in the product's words.
  assert.equal(await settingsPage.locator('#atelier-settings-audit li').count() > 0, true);
  assert.match(await settingsPage.locator('#atelier-settings-audit').innerText(), /成员加入|建立会话/);
  // The surface is built to be read by a keyboard and a screen reader: every
  // table names itself, every header states its scope, the scrolling regions
  // are focusable and named, the status line announces itself, and every
  // field of the invitation form has a label.
  assert.equal(await settingsPage.locator('#atelier-settings table').count(), 2);
  assert.equal(await settingsPage.locator('#atelier-settings table > caption').count(), 2);
  assert.equal(await settingsPage.locator('#atelier-settings th:not([scope])').count(), 0);
  assert.equal(await settingsPage.locator('#atelier-settings .settings-scroll:not([tabindex="0"])').count(), 0);
  assert.equal(await settingsPage.locator('#atelier-settings .settings-scroll:not([role="region"])').count(), 0);
  assert.equal(await settingsPage.locator('#atelier-settings .settings-scroll:not([aria-label])').count(), 0);
  assert.equal(await settingsPage.locator('#atelier-settings-status').getAttribute('role'), 'status');
  assert.equal(await settingsPage.locator('#atelier-settings-status').getAttribute('aria-live'), 'polite');
  assert.equal(await settingsPage.locator('#atelier-settings-invite label').count(), 3);
  assert.equal(await settingsPage.locator('#atelier-settings-members select:not([aria-label])').count(), 0);
  // The workspace set itself: an owner may create and import, and may delete a
  // workspace they own and are not in. Every field has a label, and the
  // workspace the traveller is in is never on the list.
  assert.equal(await settingsPage.locator('#atelier-settings-lifecycle').isVisible(), true);
  assert.equal(await settingsPage.locator('#atelier-settings-create').isVisible(), true);
  assert.equal(await settingsPage.locator('#atelier-settings-import').isVisible(), true);
  assert.equal(await settingsPage.locator('#atelier-settings-delete').isVisible(), true);
  assert.equal(await settingsPage.locator('#atelier-settings-create label').count(), 1);
  assert.equal(await settingsPage.locator('#atelier-settings-import label').count(), 2);
  assert.equal(await settingsPage.locator('#atelier-settings-delete label').count(), 2);
  assert.equal(await settingsPage.locator('#atelier-settings-create [name=name]').getAttribute('maxlength'), '80');
  assert.deepEqual(await settingsPage.locator('#atelier-settings-delete-target option').allInnerTexts(), ['切换目标']);

  // An invitation is created by the node, its token is shown once in the page,
  // and the token never reaches browser storage or the address bar.
  await settingsPage.locator('#atelier-settings-invite [name=email]').fill('invited@example.com');
  await settingsPage.locator('#atelier-settings-invite [name=name]').fill('受邀成员');
  await settingsPage.locator('#atelier-settings-invite [name=role]').selectOption('viewer');
  await settingsPage.locator('#atelier-settings-invite button[type=submit]').click();
  await settingsPage.locator('#atelier-settings-invite-result code').waitFor({state: 'visible'});
  const shownToken = await settingsPage.locator('#atelier-settings-invite-result code').innerText();
  assert.match(shownToken, /^aer1i_/);
  assert.match(await settingsPage.locator('#atelier-settings-invite-result').innerText(), /\/#\/join\//);
  assert.match(await settingsPage.locator('#atelier-settings-status').innerText(), /已为 invited@example\.com 生成邀请。/);
  assert.equal(await settingsPage.evaluate((token) => {
    const stored = [...Object.values(localStorage), ...Object.values(sessionStorage)];
    return stored.some(value => String(value).includes(token)) || location.href.includes(token);
  }, shownToken), false, 'an invitation token never enters browser storage or the address bar');
  // The roster scrolls inside its own region: the surface itself never
  // overflows the viewport, at any width the gate measures.
  for (const width of [390, 768, 1024, 1440]) {
    await settingsPage.setViewportSize({width, height: 900});
    assert.ok(await settingsPage.locator('#atelier-settings').evaluate(el => el.scrollWidth <= el.clientWidth + 1),
      'the native Settings surface fits ' + width + 'px');
  }
  await settingsPage.setViewportSize({width: 1440, height: 1000});
  await settingsPage.locator('#atelier-settings-members .settings-invites li').first().waitFor();
  assert.equal(await settingsPage.locator('#atelier-settings-members .settings-invites li').count(), 1);
  assert.match(await settingsPage.locator('#atelier-settings-members .settings-invites').innerText(),
    /invited@example\.com · 只读 · 到期 /);
  settingsPage.once('dialog', dialog => dialog.accept());
  await settingsPage.locator('#atelier-settings-members .settings-invites').getByRole('button', {name: '撤销'}).click();
  await settingsPage.waitForFunction(() => !document.querySelector('#atelier-settings-members .settings-invites'));
  assert.equal(await settingsPage.locator('#atelier-settings-invite-result code').count(), 0,
    'a revoked token leaves the page');
  assert.equal((await callSettings('/api/session/accept', {body: {token: shownToken}})).status, 401,
    'the invitation the browser revoked cannot be accepted');

  // A role change is the node's, and the roster says so afterwards.
  await otherRow.locator('select').selectOption('viewer');
  await settingsPage.locator('#atelier-settings-status').filter({hasText: '已更新 设置成员 的角色'}).waitFor();
  await memberRows.filter({hasText: 'settings@example.com'}).filter({hasText: '只读'}).waitFor();
  response = await callSettings(`/api/workspaces/${settingsMain.id}/members`, {token: settingsOwner});
  assert.equal(response.data.members.find(row => row.id === settingsMemberId).role, 'viewer');

  // The same page, in the browser of the member the node just made read-only.
  // The node's own roster decides what a viewer is shown, and the node refuses
  // the write the page does not offer.
  const viewerSettingsContext = await browser.newContext({viewport: {width: 1440, height: 1000}, locale: 'zh-CN'});
  await viewerSettingsContext.addCookies([
    {name: 'aerion_session', value: settingsMemberToken, url: settingsBase, httpOnly: true, sameSite: 'Strict'},
  ]);
  const viewerSettingsPage = await viewerSettingsContext.newPage();
  viewerSettingsPage.on('pageerror', error => errors.push(error.message));
  await viewerSettingsPage.goto(settingsBase + '/#/settings');
  await viewerSettingsPage.locator('#atelier-settings[data-state=ready]').waitFor();
  assert.equal(await viewerSettingsPage.locator('#role').innerText(), 'viewer');
  assert.match(await viewerSettingsPage.locator('#atelier-settings-account').innerText(),
    /^当前工作区 主档案 · 只读 · settings@example\.com · 会话到期 /);
  assert.equal(await viewerSettingsPage.locator('#atelier-settings-note').innerText(),
    '只读成员在当前工作区只能查看；只有所有者可以新建、导入或删除工作区、邀请成员或调整角色。');
  assert.equal(await viewerSettingsPage.locator('#atelier-settings-lifecycle').isVisible(), false,
    'a viewer is shown no workspace lifecycle control');
  assert.equal(await viewerSettingsPage.evaluate(async () => (await fetch('/api/workspaces', {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({name: '被拒'}),
  })).status), 403, 'the node refuses the create the page does not offer');
  assert.equal(await viewerSettingsPage.locator('#atelier-settings-invite').isVisible(), false);
  assert.equal(await viewerSettingsPage.locator('#atelier-settings-members tbody tr').count(), 2);
  assert.equal(await viewerSettingsPage.locator('#atelier-settings-members select').count(), 0,
    'a viewer is shown no role control');
  assert.equal(await viewerSettingsPage.locator('#atelier-settings-members button').count(), 0,
    'a viewer is shown no member or invitation action');
  assert.equal(await viewerSettingsPage.locator('#atelier-settings-sessions tbody tr').count(), 1,
    'a member sees their own sessions only');
  assert.equal(await viewerSettingsPage.locator('#atelier-settings-sessions button').count(), 0,
    'the current session is ended by logging out, not by revoking it');
  assert.equal(await viewerSettingsPage.locator('#atelier-settings-workspaces button').count(), 0,
    'a member sees only the workspace they belong to');
  assert.equal(await viewerSettingsPage.locator('#atelier-settings-workspaces .badge').innerText(), '主档案 · 当前');
  assert.equal(await viewerSettingsPage.locator('#atelier-settings-audit li').count() > 0, true);
  assert.equal(await viewerSettingsPage.evaluate(async (id) => (await fetch('/api/workspaces/' + id + '/invites', {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({email: 'refused@example.com', name: '被拒', role: 'viewer'}),
  })).status, settingsMain.id), 403, 'the node refuses the write the page does not offer');
  response = await callSettings(`/api/workspaces/${settingsMain.id}/members`, {token: settingsOwner});
  assert.equal(response.data.invites.length, 0, 'the refused invitation was never created');

  // A session is revoked from the page; the current one is ended by logging out.
  const sessionRows = settingsPage.locator('#atelier-settings-sessions tbody tr');
  assert.equal(await sessionRows.filter({hasText: '当前会话'}).count(), 1);
  settingsPage.once('dialog', dialog => dialog.accept());
  await sessionRows.filter({hasText: '设置成员'}).first().getByRole('button', {name: '撤销'}).click();
  await settingsPage.waitForFunction(() => {
    const box = document.querySelector('#atelier-settings-sessions');
    return Boolean(box) && !box.innerText.includes('设置成员');
  });
  assert.equal((await callSettings('/api/session', {token: settingsMemberToken})).status, 401,
    'the browser revoked that member session');
  assert.equal(await viewerSettingsPage.evaluate(async () =>
    (await fetch('/api/session', {cache: 'no-store'})).status), 401,
    'the revoked session is dead in the other browser too');
  await viewerSettingsContext.close();

  // The only owner cannot leave: the node refuses, and a refusal stays a
  // refusal instead of turning into a sign-in gate.
  settingsPage.once('dialog', dialog => dialog.accept());
  await settingsPage.locator('#atelier-settings-leave').click();
  await settingsPage.locator('#atelier-settings-status[data-error=true]').waitFor();
  assert.match(await settingsPage.locator('#atelier-settings-status').innerText(), /Transfer ownership before leaving/);
  assert.equal(await settingsPage.locator('#atelier-account-gate').isVisible(), false, 'a refusal is not a sign-in gate');
  assert.equal(await settingsPage.locator('#view').isVisible(), true);
  assert.equal(await settingsPage.evaluate(async () => (await fetch('/api/session', {cache: 'no-store'})).status), 200);

  // Rotating replaces the session and the shell reloads onto the same route.
  const beforeSession = await settingsPage.evaluate(async () =>
    (await (await fetch('/api/session', {cache: 'no-store'})).json()).session.id);
  const rotated = settingsPage.waitForEvent('load');
  await settingsPage.locator('#atelier-settings-rotate').click();
  await rotated;
  await settingsPage.locator('#atelier-settings').waitFor({state: 'visible'});
  await settingsPage.locator('#atelier-settings[data-state=ready]').waitFor();
  const afterSession = await settingsPage.evaluate(async () =>
    (await (await fetch('/api/session', {cache: 'no-store'})).json()).session.id);
  assert.notEqual(afterSession, beforeSession, 'rotating replaces the session');
  assert.match(await settingsPage.locator('#atelier-settings-account').innerText(), /^当前工作区 主档案 · 所有者/);
  assert.equal(await settingsPage.locator('#atelier-account-gate').isVisible(), false);

  // Switching workspace rebinds the shell; the page reloads onto the new one.
  const switched = settingsPage.waitForEvent('load');
  await settingsPage.locator('#atelier-settings-workspaces').getByRole('button', {name: '切换到 切换目标'}).click();
  await switched;
  await settingsPage.locator('#atelier-settings').waitFor({state: 'visible'});
  await settingsPage.locator('#atelier-settings[data-state=ready]').waitFor();
  assert.match(await settingsPage.locator('#atelier-settings-account').innerText(), /^当前工作区 切换目标 · 所有者/);
  assert.equal(await settingsPage.locator('#role').innerText(), 'owner');
  assert.equal(await settingsPage.locator('#atelier-settings-invite').isVisible(), true);

  // --- the workspace set itself: create, import, export-then-delete ---------
  // Each of these ends in a shell reload, because the shell's binding names the
  // workspace it was in. The node decides every one of them; the page only
  // asks, and says what the node answered.
  const settingsReady = async () => {
    await settingsPage.locator('#atelier-settings').waitFor({state: 'visible'});
    await settingsPage.locator('#atelier-settings[data-state=ready]').waitFor();
  };
  const settingsWorkspaceCount = async () =>
    (await callSettings('/api/workspaces', {token: settingsOwner})).data.workspaces.length;

  let reloaded = settingsPage.waitForEvent('load');
  await settingsPage.locator('#atelier-settings-create [name=name]').fill('新建的档案');
  await settingsPage.locator('#atelier-settings-create button[type=submit]').click();
  await reloaded;
  await settingsReady();
  assert.match(await settingsPage.locator('#atelier-settings-account').innerText(), /^当前工作区 新建的档案 · 所有者/);
  assert.equal(await settingsPage.locator('#atelier-settings-workspaces .badge').innerText(), '新建的档案 · 当前');
  assert.deepEqual(await settingsPage.locator('#atelier-settings-delete-target option').allInnerTexts(), ['主档案', '切换目标']);

  // A complete backup, exported by the node, is imported into a workspace of
  // its own. The file is read in the browser, and the node restores it.
  const backup = await callSettings('/api/backup', {token: settingsOwner});
  assert.equal(backup.status, 200);
  assert.equal(backup.data.format, 'aerion-workspace-v1');
  const workspacesBeforeImport = await settingsWorkspaceCount();
  // A file that is not JSON is refused in the product's words.
  await settingsPage.locator('#atelier-settings-import-file').setInputFiles({
    name: 'not-json.txt', mimeType: 'text/plain', buffer: Buffer.from('这不是 JSON'),
  });
  await settingsPage.locator('#atelier-settings-import button[type=submit]').click();
  await settingsPage.locator('#atelier-settings-status[data-error=true]')
    .filter({hasText: '导入失败：这份文件不是有效的 JSON 备份。'}).waitFor();
  // A file over the classic panel's own 5 MB limit is refused before it is read.
  await settingsPage.locator('#atelier-settings-import-file').setInputFiles({
    name: 'huge.json', mimeType: 'application/json', buffer: Buffer.alloc(5 * 1024 * 1024 + 1, 0x20),
  });
  await settingsPage.locator('#atelier-settings-import button[type=submit]').click();
  await settingsPage.locator('#atelier-settings-status[data-error=true]').filter({hasText: '备份超过 5 MB'}).waitFor();
  assert.equal(await settingsWorkspaceCount(), workspacesBeforeImport, 'a refused import leaves no workspace behind');
  // The real backup, with a name of its own.
  await settingsPage.locator('#atelier-settings-import [name=name]').fill('导入的档案');
  await settingsPage.locator('#atelier-settings-import-file').setInputFiles({
    name: 'aerion-workspace.private.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(backup.data)),
  });
  assert.match(await settingsPage.locator('#atelier-settings-status').innerText(),
    /^已选择 aerion-workspace\.private\.json，填写工作区名称后导入。$/);
  reloaded = settingsPage.waitForEvent('load');
  await settingsPage.locator('#atelier-settings-import button[type=submit]').click();
  await reloaded;
  await settingsReady();
  assert.match(await settingsPage.locator('#atelier-settings-account').innerText(), /^当前工作区 导入的档案 · 所有者/);
  assert.deepEqual(await settingsPage.locator('#atelier-settings-delete-target option').allInnerTexts(),
    ['主档案', '切换目标', '新建的档案']);

  // Export-then-delete: the node writes the export first, the page names the
  // file it wrote, and the workspace is gone from the set.
  await settingsPage.locator('#atelier-settings-delete-target').selectOption({label: '切换目标'});
  let sentence = '';
  settingsPage.once('dialog', dialog => { sentence = dialog.message(); dialog.accept(); });
  await settingsPage.locator('#atelier-settings-delete [name=confirm]').fill('切换目标');
  await settingsPage.locator('#atelier-settings-delete button[type=submit]').click();
  await settingsPage.locator('#atelier-settings-status').filter({hasText: '并删除工作区'}).waitFor();
  assert.match(await settingsPage.locator('#atelier-settings-status').innerText(),
    /^已导出 workspace-.+\.private\.json 并删除工作区$/);
  assert.equal(sentence, '删除工作区“切换目标”？会先导出一份完整备份，再撤销会话并删除所有数据。',
    'the confirmation names the workspace, not its id');
  await settingsPage.waitForFunction(() => document.querySelectorAll('#atelier-settings-delete-target option').length === 2);
  assert.deepEqual(await settingsPage.locator('#atelier-settings-delete-target option').allInnerTexts(), ['主档案', '新建的档案']);
  assert.equal(await settingsPage.evaluate(() => document.activeElement?.id), 'atelier-settings-delete-target',
    'the focus stays in the form that was used');
  assert.equal((await callSettings('/api/session', {token: settingsOwner})).status, 200,
    'deleting another workspace leaves this one alone');

  // The node decides: a confirmation that is not the workspace's name is
  // refused, nothing is deleted, and the refusal is the node's own sentence.
  await settingsPage.locator('#atelier-settings-delete-target').selectOption({label: '主档案'});
  settingsPage.once('dialog', dialog => dialog.accept());
  await settingsPage.locator('#atelier-settings-delete [name=confirm]').fill('不是这个名称');
  await settingsPage.locator('#atelier-settings-delete button[type=submit]').click();
  await settingsPage.locator('#atelier-settings-status[data-error=true]').waitFor();
  assert.match(await settingsPage.locator('#atelier-settings-status').innerText(),
    /Type the workspace name exactly to confirm deletion/);
  assert.equal(await settingsPage.locator('#atelier-settings-delete [name=confirm]').inputValue(), '不是这个名称',
    'a refused delete keeps what the traveller typed');
  assert.deepEqual(await settingsPage.locator('#atelier-settings-delete-target option').allInnerTexts(), ['主档案', '新建的档案']);

  // Deleting the last other workspaces leaves the traveller in the one they
  // are in: the form is gone, and the sentence that says what happened takes
  // the focus.
  for (const name of ['新建的档案', '主档案']) {
    await settingsPage.locator('#atelier-settings-delete-target').selectOption({label: name});
    settingsPage.once('dialog', dialog => dialog.accept());
    await settingsPage.locator('#atelier-settings-delete [name=confirm]').fill(name);
    await settingsPage.locator('#atelier-settings-delete button[type=submit]').click();
    await settingsPage.locator('#atelier-settings-status').filter({hasText: `已导出 workspace-`}).waitFor();
    await settingsPage.waitForFunction(remaining => document.querySelectorAll('#atelier-settings-delete-target option').length === remaining,
      name === '新建的档案' ? 1 : 0);
  }
  assert.equal(await settingsPage.locator('#atelier-settings-delete').isVisible(), false);
  assert.equal(await settingsPage.locator('#atelier-settings-create').isVisible(), true);
  assert.equal(await settingsPage.locator('#atelier-settings-import').isVisible(), true);
  assert.equal(await settingsPage.evaluate(() => document.activeElement?.id), 'atelier-settings-status');
  assert.equal(await settingsPage.locator('#atelier-settings-workspaces .badge').innerText(), '导入的档案 · 当前');
  assert.equal(await settingsPage.locator('#atelier-settings-workspaces button').count(), 0);

  // --- the settings index and the GitHub identity --------------------------
  // The index lists every group this surface and the pages it links to have,
  // says where each row opens, and searches the words on screen.
  assert.equal(await settingsPage.locator('#atelier-settings-index').isVisible(), true);
  assert.deepEqual(await settingsPage.locator('#atelier-settings-index-list h3').allInnerTexts(),
    ['账户', '工作区', '隐私', '设备', '数据', '外观', '支持']);
  assert.match(await settingsPage.locator('#atelier-settings-index-count').innerText(), /^共 \d+ 项设置$/);
  assert.equal(await settingsPage.locator('#atelier-settings-index-count').getAttribute('role'), 'status');
  // The surface the a11y and visual gates never see still has to be usable by
  // name: the search field is labelled, and every group is a list under its own
  // heading inside the index.
  assert.equal(await settingsPage.getByLabel('搜索设置').getAttribute('id'), 'atelier-settings-search');
  assert.equal(await settingsPage.locator('#atelier-settings-index-list section > h3').count(), 7);
  assert.equal(await settingsPage.locator('#atelier-settings-index-list ul').count(), 7);
  assert.equal(await settingsPage.locator('#atelier-settings-index-list a[href="./classic.html#/settings"]').count(), 3,
    'conflicts, device tokens and backups open the classic settings page');
  assert.equal(await settingsPage.locator('#atelier-settings-index-list a[href="#/sync"]').count(), 1);
  assert.equal(await settingsPage.locator('#atelier-settings-index-list a[target="_blank"]').count(), 0,
    'a node that published no support address is shown no link');
  await settingsPage.locator('#atelier-settings-search').fill('github');
  assert.match(await settingsPage.locator('#atelier-settings-index-count').innerText(), /^找到 1 \/ \d+ 项设置$/);
  assert.deepEqual(await settingsPage.locator('#atelier-settings-index-list h3').allInnerTexts(), ['账户']);
  assert.equal(await settingsPage.locator('#atelier-settings-index-list li').count(), 1);
  await settingsPage.locator('#atelier-settings-search').fill('不存在');
  assert.equal(await settingsPage.locator('#atelier-settings-index-list li').count(), 0);
  assert.match(await settingsPage.locator('#atelier-settings-index-list').innerText(), /没有匹配“不存在”的设置。/);
  await settingsPage.locator('#atelier-settings-search').fill('');
  // A native row jumps to its section and leaves the keyboard there.
  await settingsPage.locator('#atelier-settings-index-list').getByRole('button', {name: '成员与邀请'}).click();
  assert.equal(await settingsPage.evaluate(() => document.activeElement?.closest('[data-section]')?.dataset.section), 'members');
  // The lower-left identity opens the index in place: the search field takes
  // the focus, and the shell never leaves the document.
  await settingsPage.locator('.identity a').click();
  assert.equal(await settingsPage.evaluate(() => document.activeElement?.id), 'atelier-settings-search');
  assert.equal(new URL(settingsPage.url()).hash, '#/settings');

  // The identity is the node's own: the link is its start route, nothing is
  // linked so no unlink is offered, and the node refuses one anyway.
  assert.match(await settingsPage.locator('#atelier-settings-identity').innerText(), /尚未关联 GitHub 账户。/);
  assert.equal(await settingsPage.locator('#atelier-settings-unlink').count(), 0);
  assert.equal(await settingsPage.locator('#atelier-settings-link').getAttribute('href'), '/api/auth/github/start?intent=link');
  assert.equal(await settingsPage.getByRole('link', {name: '关联 GitHub 账户'}).getAttribute('id'), 'atelier-settings-link');
  response = await callSettings('/api/session/identity/github/unlink', {token: settingsOwner, body: {}});
  assert.equal(response.status, 404, 'the node refuses an unlink when nothing is linked');
  assert.equal(response.data.code, 'identity_not_found');
  // Starting the link remembers where to come back to, in this tab only. The
  // navigation itself is stopped here so no request leaves the node.
  await settingsPage.evaluate(() => {
    document.addEventListener('click', (event) => {
      if (event.target.closest && event.target.closest('#atelier-settings-link')) event.preventDefault();
    }, {capture: true});
  });
  await settingsPage.locator('#atelier-settings-link').click();
  assert.equal(await settingsPage.evaluate(() => sessionStorage.getItem('aerion.atelier.returnHash')), '#/settings');
  assert.equal(await settingsPage.evaluate(() => localStorage.getItem('aerion.atelier.returnHash')), null);

  // The callback the node sends back lands on the surface the link started
  // from, with the query consumed and the node's own sentence on the shell.
  await settingsPage.goto(settingsBase + '/?github_error=denied');
  await settingsPage.locator('#atelier-settings[data-state=ready]').waitFor();
  assert.equal(new URL(settingsPage.url()).hash, '#/settings', 'a refused link comes back to where it started');
  assert.equal(new URL(settingsPage.url()).search, '', 'the callback query is consumed');
  assert.match(await settingsPage.locator('#status').innerText(), /已取消 GitHub 授权。/);
  assert.equal(await settingsPage.evaluate(() => sessionStorage.getItem('aerion.atelier.returnHash')), null,
    'the remembered fragment is consumed once');
  await settingsPage.evaluate(() => sessionStorage.setItem('aerion.atelier.returnHash', '#/settings'));
  await settingsPage.goto(settingsBase + '/?github=linked');
  await settingsPage.locator('#atelier-settings[data-state=ready]').waitFor();
  assert.equal(new URL(settingsPage.url()).hash, '#/settings');
  assert.match(await settingsPage.locator('#status').innerText(), /已关联 GitHub 账户。/);
  // The sentence is the callback's: the node still reports no binding, and the
  // surface says what the node answered.
  assert.match(await settingsPage.locator('#atelier-settings-identity').innerText(), /尚未关联 GitHub 账户。/);

  // Logging out ends the session and the gate is mounted in place.
  const loggedOut = settingsPage.waitForEvent('load');
  settingsPage.once('dialog', dialog => dialog.accept());
  await settingsPage.locator('#atelier-settings-logout').click();
  await loggedOut;
  await settingsPage.locator('#atelier-account-gate').waitFor({state: 'visible'});
  assert.equal(await settingsPage.locator('#view').isVisible(), false);
  assert.deepEqual(settingsClassic, [], 'native Settings never leaves for the classic shell');
  assert.equal(await settingsPage.evaluate(() => localStorage.getItem('aerion.server.mirror.v1')), null);
  await settingsContext.close();

  assert.deepEqual(errors, []);
  console.log('PASS tenancy: claim, HttpOnly cookie, workspace isolation, roles, invite and session revocation, ownership transfer, audit, export-on-delete, owner re-entry, loopback-only gate, cross-site refusal, GitHub start redirect and state gate, hosted claim with a bootstrap token, open sign-up gate and workspace caps, the same gate served inside the Atelier document, and native Settings with invitations, role change, session revocation, refusal, rotation, workspace switch, workspace create, import and export-then-delete, and logout.');
} finally {
  await browser?.close();
  server.kill();
  hostedServer.kill();
  atelierServer.kill();
  settingsServer.kill();
  await rm(temp, {recursive: true, force: true});
  await rm(hostedTemp, {recursive: true, force: true});
  await rm(atelierTemp, {recursive: true, force: true});
  await rm(settingsTemp, {recursive: true, force: true});
}
