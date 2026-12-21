import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  AUDIT_LABELS,
  IMPORT_MAX_BYTES,
  ROLE_LABELS,
  auditLabel,
  mountSettings,
  roleLabel,
  settingsIndex,
  settingsView,
} from '../src/next/settings.mjs';
import { english, selectLanguage } from '../src/next/messages.mjs';

// The catalogue resolves the browser language when it is imported, and Node
// reports `en-US`. These tests assert the Chinese catalogue, which is what the
// product ships by default; the last tests switch to English to prove the
// parity and switch back.
selectLanguage('zh');
after(() => selectLanguage('auto'));

const SESSION = Object.freeze({
  mode: 'workspace',
  role: 'owner',
  workspace: { id: 'ws_1', name: '主档案' },
  member: { id: 'mem_1', name: 'Hugo', email: 'owner@example.com' },
  session: { id: 'ses_1', expiresAt: '2026-12-22T10:30:00Z' },
});
const ROSTER = Object.freeze({
  members: [
    { id: 'mem_1', name: 'Hugo', email: 'owner@example.com', role: 'owner', status: 'active', last_seen: '2026-12-21T08:00:00Z' },
    { id: 'mem_2', name: '编辑者', email: 'editor@example.com', role: 'editor', status: 'active', last_seen: '2026-12-20T08:00:00Z' },
    { id: 'mem_3', name: '第二位所有者', email: 'second@example.com', role: 'owner', status: 'active', last_seen: '' },
    { id: 'mem_4', name: '已移除', email: 'gone@example.com', role: 'viewer', status: 'removed', last_seen: '' },
  ],
  invites: [{ id: 'inv_1', email: 'pending@example.com', name: '待接受', role: 'viewer', expiresAt: '2026-12-22T08:00:00Z' }],
});
const SESSIONS = Object.freeze([
  { id: 'ses_1', memberId: 'mem_1', memberName: 'Hugo', created: '2026-12-21T07:00:00Z', lastUsed: '2026-12-21T08:00:00Z', expiresAt: '2026-12-22T10:30:00Z', current: true },
  { id: 'ses_2', memberId: 'mem_2', memberName: '编辑者', created: '2026-12-20T07:00:00Z', lastUsed: '2026-12-20T08:00:00Z', expiresAt: '2026-12-21T10:30:00Z', current: false },
]);
const WORKSPACES = Object.freeze([
  { id: 'ws_1', name: '主档案', role: 'owner' },
  { id: 'ws_2', name: '俱乐部档案', role: 'editor' },
]);
const AUDIT = Object.freeze([
  { at: '2026-12-21T08:00:00Z', action: 'session.rotated', memberId: 'mem_1' },
  { at: '2026-12-20T08:00:00Z', action: 'workspace.adopted', memberId: null },
  { at: '2026-12-19T08:00:00Z', action: 'node.invented', memberId: 'mem_9' },
]);

test('an owner sees the account line, the workspaces and every control the node allows', () => {
  const view = settingsView({ session: SESSION, workspaces: WORKSPACES, roster: ROSTER, sessions: SESSIONS, audit: AUDIT });
  assert.equal(view.workspace, true);
  assert.equal(view.owner, true);
  assert.match(view.account.summary, /^当前工作区 主档案 · 所有者 · owner@example\.com · 会话到期 /);
  assert.equal(view.account.roleLabel, '所有者');
  assert.match(view.account.note, /轮换会立即撤销旧令牌/);

  assert.deepEqual(view.workspaces.map((row) => [row.id, row.current, row.canSwitch]), [
    ['ws_1', true, false],
    ['ws_2', false, true],
  ]);
  // The node lets an owner create and import; a workspace the traveller does
  // not own is never offered for deletion, so this set has nothing to delete.
  assert.deepEqual(view.lifecycle, { canCreate: true, canImport: true, canDelete: false, deletable: [] });

  // A removed member is not on the roster the product shows.
  assert.deepEqual(view.members.map((row) => row.id), ['mem_1', 'mem_2', 'mem_3']);
  const [self, editor, secondOwner] = view.members;
  assert.deepEqual([self.current, self.canChangeRole, self.canTransfer, self.canRemove], [true, false, false, false]);
  assert.deepEqual([editor.canChangeRole, editor.canTransfer, editor.canRemove], [true, true, true]);
  assert.deepEqual(editor.roles.map((role) => [role.value, role.selected]), [
    ['owner', false],
    ['editor', true],
    ['viewer', false],
  ]);
  // Ownership is transferred to a member who is not already an owner.
  assert.deepEqual([secondOwner.canChangeRole, secondOwner.canTransfer, secondOwner.canRemove], [true, false, true]);
  // A moment is rendered in the node's own words for the traveller's zone; the
  // shape is asserted, never a wall-clock value that depends on the host.
  assert.match(editor.lastSeenText, /^\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}$/);
  assert.equal(secondOwner.lastSeenText, '未知');

  assert.deepEqual(view.invites.map((row) => [row.id, row.email, row.roleLabel, row.canRevoke]), [
    ['inv_1', 'pending@example.com', '只读', true],
  ]);
  assert.deepEqual(view.sessions.map((row) => [row.id, row.memberName, row.current, row.canRevoke]), [
    ['ses_1', 'Hugo', true, false],
    ['ses_2', '编辑者', false, true],
  ]);
  assert.deepEqual(view.audit.map((row) => [row.label, row.member]), [
    ['轮换会话', 'Hugo'],
    ['创建默认工作区', '系统'],
    ['node.invented', 'mem_9'],
  ]);
  assert.equal(Object.isFrozen(view), true);
  assert.equal(Object.isFrozen(view.members[0]), true);
});

test('a member who is not an owner is shown no owner control and no invitation list', () => {
  for (const role of ['editor', 'viewer']) {
    const view = settingsView({
      session: { ...SESSION, role },
      workspaces: WORKSPACES,
      roster: ROSTER,
      sessions: SESSIONS,
      audit: AUDIT,
    });
    assert.equal(view.owner, false, role);
    assert.equal(
      view.account.note,
      role === 'viewer'
        ? '只读成员在当前工作区只能查看；只有所有者可以新建、导入或删除工作区、邀请成员或调整角色。'
        : '只有所有者可以新建、导入或删除工作区、邀请成员或调整角色。',
      role,
    );
    // The node requires an owner to create, import or delete a workspace.
    assert.deepEqual(view.lifecycle, { canCreate: false, canImport: false, canDelete: false, deletable: [] }, role);
    assert.equal(view.account.roleLabel, role === 'editor' ? '编辑' : '只读');
    for (const member of view.members) {
      assert.deepEqual([member.canChangeRole, member.canTransfer, member.canRemove], [false, false, false], role);
    }
    // The node sends invitations to an owner only; a roster that carries them
    // anyway is never turned into a list for a member.
    assert.deepEqual(view.invites, [], role);
    // A member may still end another session of their own.
    assert.equal(view.sessions[1].canRevoke, true, role);
  }
});

test('a session that is not a workspace session shows nothing', async () => {
  for (const session of [null, { mode: 'static' }, { mode: 'local-single-user' }, { mode: 'workspace' }]) {
    const view = settingsView({ session, workspaces: WORKSPACES, roster: ROSTER, sessions: SESSIONS, audit: AUDIT });
    assert.equal(view.workspace, false, JSON.stringify(session));
    assert.equal(view.owner, false);
    assert.equal(view.account.summary, '');
    // Nothing the node answered is turned into a row for a session that has no
    // workspace: the module never mounts for one, and the view says the same.
    assert.deepEqual(view.invites, []);
    assert.deepEqual(view.members, []);
    assert.deepEqual(view.workspaces, []);
    assert.deepEqual(view.sessions, []);
    assert.deepEqual(view.audit, []);
    assert.deepEqual(view.lifecycle, { canCreate: false, canImport: false, canDelete: false, deletable: [] });
  }
  // The module refuses to mount without a workspace session, and it does so
  // before it touches the document.
  assert.equal(await mountSettings(null, { session: SESSION }), null);
  assert.equal(await mountSettings({}, { session: { mode: 'static' } }), null);
  assert.equal(await mountSettings({}, { session: { mode: 'workspace' } }), null);
});

test('the workspace set is offered only what the node would allow', () => {
  const owned = [
    { id: 'ws_1', name: '主档案', role: 'owner' },
    { id: 'ws_2', name: '第二档案', role: 'owner' },
    { id: 'ws_3', name: '俱乐部档案', role: 'editor' },
    { id: 'ws_4', name: '只读档案', role: 'viewer' },
  ];
  const view = settingsView({ session: SESSION, workspaces: owned, roster: ROSTER, sessions: SESSIONS, audit: AUDIT });
  assert.deepEqual(view.lifecycle, {
    canCreate: true,
    canImport: true,
    canDelete: true,
    deletable: [{ id: 'ws_2', name: '第二档案' }],
  });
  assert.equal(Object.isFrozen(view.lifecycle), true);
  assert.equal(Object.isFrozen(view.lifecycle.deletable[0]), true);
  // The workspace the traveller is in, and one they do not own, are never
  // offered for deletion.
  assert.deepEqual(view.workspaces.map((row) => [row.id, row.canDelete]), [
    ['ws_1', false],
    ['ws_2', true],
    ['ws_3', false],
    ['ws_4', false],
  ]);

  // A member who owns no other workspace is offered nothing, and a role the
  // product does not know is not an owner either.
  for (const role of ['editor', 'viewer', 'auditor']) {
    const member = settingsView({ session: { ...SESSION, role }, workspaces: WORKSPACES, roster: ROSTER, sessions: SESSIONS, audit: AUDIT });
    assert.deepEqual(member.lifecycle, { canCreate: false, canImport: false, canDelete: false, deletable: [] }, role);
  }
  // The node checks ownership of the workspace being deleted, not the role in
  // the current one: a member who owns another workspace may delete it, and is
  // offered it, while creating and importing still ask for an owner.
  for (const role of ['editor', 'viewer']) {
    const member = settingsView({ session: { ...SESSION, role }, workspaces: owned, roster: ROSTER, sessions: SESSIONS, audit: AUDIT });
    assert.deepEqual(member.lifecycle, {
      canCreate: false,
      canImport: false,
      canDelete: true,
      deletable: [{ id: 'ws_2', name: '第二档案' }],
    }, role);
    assert.deepEqual(member.workspaces.map((row) => row.canDelete), [false, true, false, false], role);
  }

  // An owner with no other workspace of their own has nothing to delete.
  const alone = settingsView({ session: SESSION, workspaces: [owned[0]], roster: ROSTER, sessions: SESSIONS, audit: AUDIT });
  assert.equal(alone.lifecycle.canDelete, false);
  // A workspace list the node did not send is not an error and offers nothing.
  const missing = settingsView({ session: SESSION, roster: ROSTER, sessions: SESSIONS, audit: AUDIT });
  assert.deepEqual(missing.lifecycle.deletable, []);
  // The browser-side limit for a backup is the classic panel's own limit.
  assert.equal(IMPORT_MAX_BYTES, 5 * 1024 * 1024);
});

test('an unknown role, action or moment is shown as the node wrote it, never as a number', () => {
  const view = settingsView({
    session: { ...SESSION, role: 'auditor' },
    workspaces: [],
    roster: { members: [], invites: [] },
    sessions: [{ id: 'ses_2', memberId: 'mem_7', created: 'not-a-date', lastUsed: null, expiresAt: '', current: false }],
    audit: [],
  });
  assert.equal(view.account.roleLabel, 'auditor');
  assert.equal(roleLabel(undefined), '');
  assert.equal(auditLabel('node.invented'), 'node.invented');
  assert.equal(view.sessions[0].memberName, 'mem_7');
  assert.equal(view.sessions[0].createdText, '未知');
  assert.equal(view.sessions[0].lastUsedText, '未知');
  assert.equal(view.sessions[0].expiresText, '未知');
  assert.deepEqual(view.audit, []);
});

test('every sentence the module can show has an English message', () => {
  const source = readFileSync('src/next/settings.mjs', 'utf8');
  const literals = [...source.matchAll(/\bt\('([^']+)'\)/g)].map((match) => match[1]);
  assert.ok(literals.length > 30, 'the scan reads the module');
  for (const key of literals) assert.ok(english[key], key);
  for (const key of Object.values(ROLE_LABELS)) assert.ok(english[key], key);
  for (const key of Object.values(AUDIT_LABELS)) assert.ok(english[key], key);
  // The catalogue answers the role and audit labels the module asks for by
  // value, and the sentences it builds with named values keep their names.
  assert.equal(english['切换到 {name}'], 'Switch to {name}');
  // The button that creates a workspace and the event that records one are
  // different things and must not share an English sentence.
  assert.equal(english['创建工作区'], 'Create workspace');
  assert.equal(english['新建工作区'], 'Workspace created');
  assert.equal(english['把「{workspace}」的所有权移交给 {member}？你会变成编辑。'],
    'Transfer ownership of “{workspace}” to {member}? You become an editor.');
});

test('the same view in English says the same things', () => {
  selectLanguage('en');
  const view = settingsView({ session: SESSION, workspaces: WORKSPACES, roster: ROSTER, sessions: SESSIONS, audit: AUDIT });
  assert.match(view.account.summary, /^Current workspace 主档案 · Owner · owner@example\.com · session expires /);
  assert.equal(view.account.note, 'Rotating revokes the old token at once; logging out or leaving ends the current session at once.');
  assert.equal(view.members[1].roleLabel, 'Editor');
  assert.equal(view.invites[0].roleLabel, 'Viewer');
  assert.deepEqual(view.audit.map((row) => row.label), ['Rotate session', 'Default workspace created', 'node.invented']);
  assert.equal(view.audit[1].member, 'System');
  selectLanguage('zh');
});

const LINKED = Object.freeze({
  identities: [{ provider: 'github', subject: '1', login: 'hugo' }],
  github: { configured: true },
});
const UNLINKED = Object.freeze({ identities: [], github: { configured: true } });

test('the settings index lists every group and says where each row opens', () => {
  const index = settingsIndex({ session: SESSION, identity: UNLINKED });
  assert.deepEqual(index.groups.map((group) => group.id), [
    'account',
    'workspace',
    'privacy',
    'devices',
    'data',
    'appearance',
    'support',
  ]);
  assert.equal(index.total, index.shown);
  const rows = index.groups.flatMap((group) => group.rows);
  const byId = new Map(rows.map((row) => [row.id, row]));
  // A native row jumps to a section of this surface.
  for (const id of ['account', 'identity', 'workspaces', 'lifecycle', 'members', 'sessions', 'audit']) {
    assert.equal(byId.get(id).kind, 'native', id);
  }
  // A classic row names a registered exit and nothing else.
  assert.deepEqual(
    rows.filter((row) => row.kind === 'classic').map((row) => [row.id, row.exit]),
    [
      ['billing', 'page.billing'],
      ['circle', 'page.circle'],
      ['coverage', 'page.coverage'],
      ['conflicts', 'settings.account'],
      ['tokens', 'settings.device-tokens'],
      ['backups', 'settings.account'],
      ['knowledge', 'page.knowledge'],
    ],
  );
  assert.deepEqual([byId.get('sync').kind, byId.get('sync').href], ['route', '#/sync']);
  assert.deepEqual([byId.get('language').kind, byId.get('language').control], ['shell', 'language']);
  assert.deepEqual([byId.get('scene').kind, byId.get('scene').control], ['shell', 'scene']);
  assert.equal(byId.get('request').kind, 'note');
  // A node that published no support address gets no invented link.
  assert.equal(rows.some((row) => row.kind === 'external'), false);
  assert.equal(Object.isFrozen(index), true);
  assert.equal(Object.isFrozen(index.groups[0].rows[0]), true);
});

test('the index search matches the words on screen and the terms a row is known by', () => {
  const all = settingsIndex({ session: SESSION, identity: LINKED });
  const github = settingsIndex({ session: SESSION, identity: LINKED, query: 'GitHub' });
  assert.deepEqual(github.groups.map((group) => group.id), ['account']);
  assert.deepEqual(github.groups[0].rows.map((row) => row.id), ['identity']);
  assert.equal(github.shown, 1);
  assert.equal(github.total, all.total);
  assert.equal(github.groups[0].rows[0].hint, '已关联 @hugo。');
  // A stable term finds a row whose visible words are in another language.
  assert.deepEqual(
    settingsIndex({ session: SESSION, identity: LINKED, query: 'backup' }).groups.flatMap((group) => group.rows.map((row) => row.id)),
    ['backups'],
  );
  assert.deepEqual(
    settingsIndex({ session: SESSION, identity: LINKED, query: '  设备令牌 ' }).groups.flatMap((group) => group.rows.map((row) => row.id)),
    ['tokens'],
  );
  // Nothing matches: the index says so instead of listing everything.
  const none = settingsIndex({ session: SESSION, identity: LINKED, query: '不存在' });
  assert.deepEqual(none.groups, []);
  assert.equal(none.shown, 0);
  assert.equal(none.total, all.total);
});

test('a session that is not a workspace session is shown the rows that need none', () => {
  for (const session of [null, { mode: 'static' }, { mode: 'local-single-user' }, { mode: 'workspace' }]) {
    const index = settingsIndex({ session });
    const rows = index.groups.flatMap((group) => group.rows);
    assert.equal(rows.some((row) => row.kind === 'native'), false, JSON.stringify(session));
    assert.deepEqual(rows.map((row) => row.id), [
      'billing',
      'circle',
      'coverage',
      'sync',
      'conflicts',
      'tokens',
      'backups',
      'knowledge',
      'language',
      'scene',
      'request',
    ]);
    assert.equal(index.total, rows.length);
  }
});

test('the index lists only the links the node published', () => {
  const index = settingsIndex({
    session: { ...SESSION, support: 'https://aerion.example/support', statusPage: 'https://status.example' },
    identity: UNLINKED,
  });
  const support = index.groups.find((group) => group.id === 'support');
  assert.deepEqual(support.rows.map((row) => [row.id, row.kind, row.href]), [
    ['support', 'external', 'https://aerion.example/support'],
    ['status', 'external', 'https://status.example'],
    ['request', 'note', undefined],
  ]);
  // A value that is not an https or mailto address is never turned into a link.
  for (const value of ['javascript:alert(1)', 'http://insecure.example', '/relative', '']) {
    const refused = settingsIndex({ session: { ...SESSION, support: value, statusPage: value }, identity: null });
    assert.equal(refused.groups.find((group) => group.id === 'support').rows.some((row) => row.kind === 'external'), false, value);
  }
});

test('the GitHub identity is shown as the node stated it, and a refusal is not offered', () => {
  const base = { workspaces: WORKSPACES, roster: ROSTER, sessions: SESSIONS, audit: AUDIT };
  // A node without a client offers nothing.
  let view = settingsView({ ...base, session: SESSION, identity: { identities: [], github: { configured: false } } });
  assert.deepEqual([view.identity.known, view.identity.configured, view.identity.canLink, view.identity.canUnlink], [true, false, false, false]);
  assert.equal(view.identity.summary, '此节点没有配置 GitHub 登录。');
  assert.equal(view.identity.note, '');
  // An identity read that failed offers nothing either.
  view = settingsView({ ...base, session: SESSION, identity: null });
  assert.deepEqual([view.identity.known, view.identity.canLink, view.identity.canUnlink], [false, false, false]);
  assert.equal(view.identity.summary, 'GitHub 关联信息读取失败。');
  // A configured node with nothing linked offers the link.
  view = settingsView({ ...base, session: SESSION, identity: UNLINKED });
  assert.equal(view.identity.canLink, true);
  assert.equal(view.identity.summary, '尚未关联 GitHub 账户。关联后可以用 GitHub 登录此节点。');
  assert.equal(view.identity.note, '关联会跳转到 GitHub，完成后回到这里。');
  // A linked account may be unlinked, and the login is the node's own.
  view = settingsView({ ...base, session: SESSION, identity: LINKED });
  assert.deepEqual([view.identity.linked, view.identity.login, view.identity.canLink, view.identity.canUnlink], [true, 'hugo', false, true]);
  assert.equal(view.identity.summary, '已关联 GitHub 账户 @hugo。');
  assert.equal(view.identity.note, '解除关联会结束其他设备上用 GitHub 进入的会话。');
  // The last owner of a hosted workspace keeps the linked account.
  const alone = { ...ROSTER, members: ROSTER.members.filter((row) => row.role !== 'owner' || row.id === 'mem_1') };
  view = settingsView({ ...base, session: { ...SESSION, hosted: true }, roster: alone, identity: LINKED });
  assert.equal(view.identity.canUnlink, false);
  assert.equal(view.identity.note, '最后一个所有者保留关联的账户，不能解除。');
  // A second owner, or a node that is not hosted, may unlink.
  view = settingsView({ ...base, session: { ...SESSION, hosted: true }, identity: LINKED });
  assert.equal(view.identity.canUnlink, true);
  view = settingsView({ ...base, session: { ...SESSION, hosted: false }, roster: alone, identity: LINKED });
  assert.equal(view.identity.canUnlink, true);
  // A member who is not an owner is offered the same controls as an owner: the
  // node's rule is about the last owner, not about the role in general.
  view = settingsView({ ...base, session: { ...SESSION, role: 'viewer' }, roster: alone, identity: LINKED });
  assert.equal(view.identity.canUnlink, true);
  // A session that is not a workspace session says nothing.
  view = settingsView({ ...base, session: { mode: 'static' }, identity: LINKED });
  assert.equal(view.identity.summary, '');
  assert.deepEqual([view.identity.canLink, view.identity.canUnlink], [false, false]);
  assert.equal(Object.isFrozen(view.identity), true);
});

test('the same index and identity in English say the same things', () => {
  selectLanguage('en');
  const view = settingsView({
    session: SESSION,
    workspaces: WORKSPACES,
    roster: ROSTER,
    sessions: SESSIONS,
    audit: AUDIT,
    identity: LINKED,
  });
  assert.equal(view.identity.summary, 'GitHub account @hugo is linked.');
  const index = settingsIndex({ session: SESSION, identity: LINKED });
  assert.deepEqual(index.groups.map((group) => group.label), [
    'Account',
    'Workspace',
    'Privacy',
    'Devices',
    'Data',
    'Appearance',
    'Support',
  ]);
  assert.equal(index.groups[0].rows[0].label, 'Account and session');
  assert.equal(index.groups[0].rows[1].hint, 'Linked as @hugo.');
  selectLanguage('zh');
});
