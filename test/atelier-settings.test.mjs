import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  AUDIT_LABELS,
  ROLE_LABELS,
  auditLabel,
  mountSettings,
  roleLabel,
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
    assert.match(view.account.note, /只有所有者可以邀请成员/);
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
  }
  // The module refuses to mount without a workspace session, and it does so
  // before it touches the document.
  assert.equal(await mountSettings(null, { session: SESSION }), null);
  assert.equal(await mountSettings({}, { session: { mode: 'static' } }), null);
  assert.equal(await mountSettings({}, { session: { mode: 'workspace' } }), null);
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
