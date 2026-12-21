// The Atelier Settings module: account session controls and workspace
// administration, served inside the Atelier document.
//
// The classic settings panel (`src/workspace.mjs`) already speaks to the
// node's identity routes. This module speaks to the same routes from Atelier,
// with the same confirmation sentences and the same role rules, so no policy
// moves into the client: the node authorizes every request, and a control the
// node would refuse is hidden only because the roster it just read says so.
//
// Requests deliberately go out without the shell's workspace and session
// binding. A bound request turns any 401 or 403 into a sign-in gate, and a
// role refusal must stay a refusal. A rotate, a switch, a leave or a logout
// reloads the shell instead, because the shell's binding names a session that
// no longer exists and every archive route would answer 409.
//
// Loaded on demand: the first visit never pays for it, and the groups that are
// still classic keep their registered exit.

import { api, leaveWorkspace, logout, rotateSession, switchWorkspace } from '../workspace-api.mjs';
import { formatDateTime } from '../i18n.mjs';
import { locale, t } from './messages.mjs';
import { classicExitHref } from './classic-exits.mjs';
import { rememberAtelierReturn } from '../shell/worlds.mjs';

const STYLE_ID = 'atelier-settings-style';
const STYLE_HREF = 'next/settings.css';
const STYLE_TIMEOUT = 1500;
// The node's own start route for linking. It is a navigation, not a request:
// the node sends the traveller to GitHub and back to the root.
const LINK_HREF = '/api/auth/github/start?intent=link';
// Every group the index can still open on a classic page, through its
// registered exit. The ids are written out here because a classic exit is
// never built from a variable.
const CLASSIC_EXITS = Object.freeze({
  'settings.account': classicExitHref('settings.account'),
  'settings.device-tokens': classicExitHref('settings.device-tokens'),
  'page.billing': classicExitHref('page.billing'),
  'page.coverage': classicExitHref('page.coverage'),
  'page.knowledge': classicExitHref('page.knowledge'),
  'page.circle': classicExitHref('page.circle'),
});
// The classic panel's own limit for a workspace backup read in the browser.
// The node refuses a request body over 5 MB as well; the file is checked here,
// as it is in the classic panel, before it is read.
export const IMPORT_MAX_BYTES = 5 * 1024 * 1024;
export const ROLES = Object.freeze(['owner', 'editor', 'viewer']);
export const ROLE_LABELS = Object.freeze({ owner: '所有者', editor: '编辑', viewer: '只读' });
export const AUDIT_LABELS = Object.freeze({
  'workspace.adopted': '创建默认工作区',
  'workspace.created': '新建工作区',
  'workspace.imported': '导入工作区',
  'workspace.deleted': '删除工作区',
  'workspace.deleted_from': '从其他工作区删除',
  'workspace.discarded': '回滚未完成的工作区',
  'member.claimed': '建立工作区所有者',
  'member.joined': '成员加入',
  'member.rejoined': '成员重新加入',
  'member.role_changed': '角色变更',
  'member.removed': '成员移除',
  'member.left': '成员退出',
  'member.ownership_transferred': '移交所有权',
  'identity.linked': '关联 GitHub 账户',
  'identity.unlinked': '解除 GitHub 关联',
  'invite.created': '生成邀请',
  'invite.accepted': '接受邀请',
  'invite.revoked': '撤销邀请',
  'session.created': '建立会话',
  'session.reentered': '所有者重新进入',
  'session.rotated': '轮换会话',
  'session.switched': '切换工作区',
  'session.revoked': '撤销会话',
  'session.logged_out': '退出登录',
});

/** The product's word for a role the node stated; an unknown role is shown as the node wrote it. */
export function roleLabel(role) {
  return t(ROLE_LABELS[role] || String(role ?? ''));
}

/** The product's word for an identity event; an unknown action is shown as the node wrote it. */
export function auditLabel(action) {
  return t(AUDIT_LABELS[action] || String(action ?? ''));
}

/** A sentence with its named values, in the active language. */
function fill(template, values = {}) {
  return String(template).replace(/\{(\w+)\}/g, (_, key) => (Object.hasOwn(values, key) ? String(values[key]) : ''));
}

function moment(value) {
  const date = new Date(value);
  if (value === null || value === undefined || value === '' || Number.isNaN(date.getTime())) return t('未知');
  return formatDateTime(date, locale);
}

function shortId(value) {
  return String(value ?? '').slice(0, 12);
}

/**
 * What Settings shows, as data. Pure: no DOM, no storage, no network.
 *
 * `session` is the node's own session answer, `workspaces` the rows of
 * `/api/workspaces`, `roster` the answer of the members route, `sessions` the
 * rows of the sessions route and `audit` the events of `/api/audit`. The role
 * rules are the classic panel's: only an owner may change a role, transfer
 * ownership or remove a member, never on their own membership, and the current
 * session is ended by logging out rather than by revoking it.
 */
export function settingsView({ session = null, workspaces = [], roster = null, sessions = [], audit = [], identity = null } = {}) {
  const workspaceMode = session?.mode === 'workspace' && Boolean(session.workspace?.id);
  const owner = workspaceMode && session.role === 'owner';
  const memberId = session?.member?.id || '';
  const workspace = session?.workspace || null;
  const names = new Map();
  if (memberId) names.set(memberId, session?.member?.name || '');
  const active = (roster?.members || []).filter((row) => row.status === 'active');
  for (const row of active) names.set(row.id, row.name);
  // What the node says about this session's GitHub account, and whether the
  // node would refuse an unlink: the last owner of a hosted workspace keeps
  // the linked account, and the roster this surface just read says who that is.
  const known = Boolean(identity);
  const configured = known && identity?.github?.configured === true;
  const linked = (identity?.identities || []).find((row) => row.provider === 'github') || null;
  const lastOwner =
    session?.hosted === true &&
    session?.role === 'owner' &&
    active.filter((row) => row.role === 'owner').length <= 1;
  const nameOf = (id) => (id ? names.get(id) || shortId(id) : t('系统'));
  const deletable = workspaceMode
    ? (workspaces || []).filter((row) => row.id !== workspace.id && row.role === 'owner')
    : [];

  return Object.freeze({
    workspace: workspaceMode,
    owner,
    account: Object.freeze({
      workspaceName: workspace?.name || '',
      memberName: session?.member?.name || '',
      email: session?.member?.email || '',
      role: session?.role || '',
      roleLabel: roleLabel(session?.role || ''),
      expiresText: moment(session?.session?.expiresAt),
      summary: workspaceMode
        ? fill(t('当前工作区 {workspace} · {role} · {email} · 会话到期 {expires}'), {
            workspace: workspace.name,
            role: roleLabel(session.role),
            email: session?.member?.email || '',
            expires: moment(session?.session?.expiresAt),
          })
        : '',
      note: owner
        ? t('轮换会立即撤销旧令牌；退出登录或退出工作区会立即结束当前会话。')
        : session?.role === 'viewer'
          ? t('只读成员在当前工作区只能查看；只有所有者可以新建、导入或删除工作区、邀请成员或调整角色。')
          : t('只有所有者可以新建、导入或删除工作区、邀请成员或调整角色。'),
    }),
    // The GitHub account this session is bound to. A control the node would
    // refuse is not offered: a node without a client offers nothing, an
    // unreadable identity offers nothing, and the last owner of a hosted
    // workspace is not offered the unlink the node refuses.
    identity: Object.freeze({
      known,
      configured,
      linked: Boolean(linked),
      login: linked?.login || '',
      canLink: workspaceMode && configured && !linked,
      canUnlink: workspaceMode && Boolean(linked) && !lastOwner,
      summary: !workspaceMode
        ? ''
        : !known
          ? t('GitHub 关联信息读取失败。')
          : !configured
            ? t('此节点没有配置 GitHub 登录。')
            : linked
              ? fill(t('已关联 GitHub 账户 @{login}。'), { login: linked.login })
              : t('尚未关联 GitHub 账户。关联后可以用 GitHub 登录此节点。'),
      note: !workspaceMode || !known || !configured
        ? ''
        : linked
          ? lastOwner
            ? t('最后一个所有者保留关联的账户，不能解除。')
            : t('解除关联会结束其他设备上用 GitHub 进入的会话。')
          : t('关联会跳转到 GitHub，完成后回到这里。'),
    }),
    // What the node would let this session do with the workspace set it read.
    // Creating and importing ask the node for an owner of the current
    // workspace; a workspace the traveller does not own, and the workspace
    // they are in, are never offered for deletion.
    lifecycle: Object.freeze({
      canCreate: owner,
      canImport: owner,
      canDelete: deletable.length > 0,
      deletable: Object.freeze(deletable.map((row) => Object.freeze({ id: row.id, name: row.name }))),
    }),
    workspaces: Object.freeze(
      workspaceMode
        ? (workspaces || []).map((row) =>
            Object.freeze({
              id: row.id,
              name: row.name,
              role: row.role,
              roleLabel: roleLabel(row.role),
              current: row.id === workspace.id,
              canSwitch: row.id !== workspace.id,
              // The node asks for an owner of the workspace being deleted,
              // whatever the traveller's role in the one they are in.
              canDelete: row.id !== workspace.id && row.role === 'owner',
            }),
          )
        : [],
    ),
    members: Object.freeze(
      workspaceMode
        ? active.map((row) =>
            Object.freeze({
              id: row.id,
              name: row.name,
              email: row.email,
              role: row.role,
              roleLabel: roleLabel(row.role),
              lastSeenText: moment(row.last_seen),
              current: row.id === memberId,
              canChangeRole: owner && row.id !== memberId,
              canTransfer: owner && row.id !== memberId && row.role !== 'owner',
              canRemove: owner && row.id !== memberId,
              roles: Object.freeze(
                ROLES.map((role) => Object.freeze({ value: role, label: roleLabel(role), selected: role === row.role })),
              ),
            }),
          )
        : [],
    ),
    // The node sends pending invitations to an owner only; a member who is not
    // an owner is never shown a list the node did not give them.
    invites: Object.freeze(
      workspaceMode && owner
        ? (roster?.invites || []).map((row) =>
            Object.freeze({
              id: row.id,
              email: row.email,
              name: row.name || '',
              role: row.role,
              roleLabel: roleLabel(row.role),
              expiresText: moment(row.expiresAt),
              canRevoke: true,
            }),
          )
        : [],
    ),
    sessions: Object.freeze(
      workspaceMode
        ? (sessions || []).map((row) =>
            Object.freeze({
              id: row.id,
              memberId: row.memberId,
              memberName: row.memberName || nameOf(row.memberId),
              createdText: moment(row.created),
              lastUsedText: moment(row.lastUsed),
              expiresText: moment(row.expiresAt),
              current: row.current === true,
              canRevoke: row.current !== true,
            }),
          )
        : [],
    ),
    audit: Object.freeze(
      workspaceMode
        ? (audit || []).map((event) =>
            Object.freeze({
              at: event.at || '',
              atText: moment(event.at),
              action: event.action,
              label: auditLabel(event.action),
              member: nameOf(event.memberId),
            }),
          )
        : [],
    ),
  });
}

/**
 * The settings index: every group this surface knows, where each row opens and
 * whether it opens here, in the shell's own header, on another Atelier route
 * or on a page that is still classic. A native row needs a workspace session;
 * a classic row is always listed, because the page it opens is the same for
 * every session. The search matches the words the traveller can see plus the
 * stable terms a row is known by. Pure: no DOM, no storage, no network.
 */
export function settingsIndex({ session = null, identity = null, query = '' } = {}) {
  const workspaceMode = session?.mode === 'workspace' && Boolean(session.workspace?.id);
  const known = Boolean(identity);
  const linked = (identity?.identities || []).find((row) => row.provider === 'github') || null;
  const native = (section, label, hint, terms = '') =>
    workspaceMode ? { id: section, kind: 'native', section, label, hint, terms } : null;
  const classic = (id, exit, label, hint, terms = '') => ({ id, kind: 'classic', exit, label, hint, terms });
  const route = (id, href, label, hint, terms = '') => ({ id, kind: 'route', href, label, hint, terms });
  const shell = (id, control, label, hint, terms = '') => ({ id, kind: 'shell', control, label, hint, terms });
  const external = (id, href, label, hint, terms = '') => ({ id, kind: 'external', href, label, hint, terms });
  const support = /^(?:https:\/\/|mailto:)/i.test(session?.support || '') ? session.support : '';
  const statusPage = /^https:\/\//i.test(session?.statusPage || '') ? session.statusPage : '';
  const groups = [
    {
      id: 'account',
      label: t('账户'),
      rows: [
        native('account', t('账户与会话'), t('当前工作区、角色与会话到期；轮换、退出工作区、退出登录。'), 'account session'),
        native(
          'identity',
          t('GitHub 关联'),
          !known
            ? t('关联信息读取失败。')
            : linked
              ? fill(t('已关联 @{login}。'), { login: linked.login })
              : t('关联或解除 GitHub 账户。'),
          'github identity link',
        ),
        classic('billing', 'page.billing', t('账单及预算'), t('云服务方案、配额与预算。'), 'billing budget'),
      ],
    },
    {
      id: 'workspace',
      label: t('工作区'),
      rows: [
        native('workspaces', t('工作区'), t('在你可以进入的工作区之间切换。'), 'workspace switch'),
        native('lifecycle', t('新建、导入与删除'), t('新建工作区、导入完整备份、导出并删除其他工作区。'), 'create import delete export'),
        native('members', t('成员与邀请'), t('成员角色、所有权移交、移除与邀请。'), 'members invite role'),
      ],
    },
    {
      id: 'privacy',
      label: t('隐私'),
      rows: [
        classic('circle', 'page.circle', t('航空圈子'), t('公开护照、关注与举报。'), 'circle passport follow'),
        classic('coverage', 'page.coverage', t('数据覆盖'), t('观测覆盖与数据来源。'), 'coverage data'),
      ],
    },
    {
      id: 'devices',
      label: t('设备'),
      rows: [
        native('sessions', t('活动会话'), t('各设备的会话；逐个撤销。'), 'sessions devices revoke'),
        route('sync', '#/sync', t('设备同步'), t('同步包、冲突与恢复。'), 'sync'),
        classic('conflicts', 'settings.account', t('同步冲突'), t('字段冲突与恢复，仍在正式版中提供。'), 'conflicts merge'),
        classic('tokens', 'settings.device-tokens', t('设备令牌'), t('只读令牌，仍在正式版中提供。'), 'tokens'),
      ],
    },
    {
      id: 'data',
      label: t('数据'),
      rows: [
        native('audit', t('身份事件'), t('最近的身份与工作区事件。'), 'audit events'),
        classic('backups', 'settings.account', t('备份'), t('载入、恢复与下载备份，仍在正式版中提供。'), 'backup restore'),
        classic('knowledge', 'page.knowledge', t('知识库'), t('术语与背景资料。'), 'knowledge'),
      ],
    },
    {
      id: 'appearance',
      label: t('外观'),
      rows: [
        shell('language', 'language', t('语言'), t('跟随浏览器、中文或英语；位于页面顶部。'), 'language locale'),
        shell('scene', 'scene', t('场景'), t('自动、日间、晨昏或夜航；位于页面顶部。'), 'scene theme'),
      ],
    },
    {
      id: 'support',
      label: t('支持'),
      rows: [
        external('support', support, t('联系支持'), t('运营方提供的支持链接。'), 'support help'),
        external('status', statusPage, t('服务状态'), t('运营方提供的状态页。'), 'status'),
        { id: 'request', kind: 'note', label: t('请求编号'), hint: t('请求失败时显示在失败提示中。'), terms: 'request id' },
      ],
    },
  ];
  const needle = String(query || '').trim().toLowerCase();
  const matches = (row) => !needle || (row.label + ' ' + row.hint + ' ' + row.terms).toLowerCase().includes(needle);
  let total = 0;
  const listed = [];
  for (const group of groups) {
    // A link the node never advertised is not listed: nothing is invented for
    // a node that configured no support address.
    const rows = group.rows.filter(Boolean).filter((row) => !(row.kind === 'external' && !row.href));
    total += rows.length;
    const shown = rows.filter(matches);
    if (shown.length)
      listed.push(Object.freeze({ id: group.id, label: group.label, rows: Object.freeze(shown.map((row) => Object.freeze(row))) }));
  }
  const count = listed.reduce((sum, group) => sum + group.rows.length, 0);
  return Object.freeze({ query: needle, groups: Object.freeze(listed), total, shown: count });
}

// Move to a section of this surface and put the keyboard there: the heading
// takes the focus, so the next Tab continues from the section, not from the top.
function jumpTo(root, section) {
  const target = root.querySelector('[data-section="' + CSS.escape(section) + '"]');
  if (!target || target.hidden) return false;
  const heading = target.querySelector('h2');
  if (!heading) return false;
  heading.tabIndex = -1;
  target.scrollIntoView({ block: 'start' });
  heading.focus({ preventScroll: true });
  return true;
}

// A control that lives in the shell's own header, not in this surface.
function focusShell(control) {
  const node = document.getElementById(control);
  if (!node) return false;
  node.scrollIntoView({ block: 'nearest' });
  node.focus({ preventScroll: true });
  return true;
}

function indexControl(row, ctx) {
  if (row.kind === 'note') {
    const note = element('span', '', row.label);
    note.dataset.row = row.id;
    return note;
  }
  const href = row.kind === 'classic' ? CLASSIC_EXITS[row.exit] || '' : row.kind === 'route' || row.kind === 'external' ? row.href : '';
  if (href) {
    const node = element('a', '', row.label);
    node.href = href;
    node.dataset.row = row.id;
    if (row.kind === 'external') {
      node.target = '_blank';
      node.rel = 'noopener noreferrer';
    }
    return node;
  }
  if (row.kind === 'classic' || row.kind === 'route' || row.kind === 'external') {
    // An exit or a link this build cannot build is named, never linked.
    const node = element('span', 'muted', row.label);
    node.dataset.row = row.id;
    return node;
  }
  const node = element('button', 'secondary', row.label);
  node.type = 'button';
  node.dataset.row = row.id;
  node.addEventListener('click', () => {
    if (row.kind === 'shell') focusShell(row.control);
    else if (!jumpTo(ctx.root, row.section)) ctx.search.focus();
  });
  return node;
}

function paintIndex(root, ctx) {
  const index = settingsIndex({ session: ctx.session, identity: ctx.identity, query: ctx.search.value });
  const list = root.querySelector('#atelier-settings-index-list');
  const count = root.querySelector('#atelier-settings-index-count');
  count.textContent =
    index.shown === index.total
      ? fill(t('共 {total} 项设置'), { total: index.total })
      : fill(t('找到 {shown} / {total} 项设置'), { shown: index.shown, total: index.total });
  list.replaceChildren();
  if (!index.groups.length) {
    list.append(element('p', 'muted', fill(t('没有匹配“{query}”的设置。'), { query: String(ctx.search.value || '').trim() })));
    return;
  }
  for (const group of index.groups) {
    const section = element('section', 'settings-index-group');
    section.append(element('h3', '', group.label));
    const items = element('ul', 'settings-index-rows');
    for (const row of group.rows) {
      const item = element('li');
      item.append(indexControl(row, ctx), element('span', 'muted', row.hint));
      items.append(item);
    }
    section.append(items);
    list.append(section);
  }
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = String(text);
  return node;
}

function actionButton(label, run, { id = '', onError = null } = {}) {
  const node = element('button', 'secondary', label);
  node.type = 'button';
  if (id) node.id = id;
  node.addEventListener('click', async () => {
    node.disabled = true;
    try {
      await run();
    } catch (error) {
      if (onError) onError(error);
    } finally {
      if (node.isConnected) node.disabled = false;
    }
  });
  return node;
}

function labelled(text, field) {
  const wrap = element('label', '', text);
  wrap.append(field);
  return wrap;
}

function field(props) {
  const node = document.createElement('input');
  for (const [key, value] of Object.entries(props)) {
    if (key === 'maxlength') node.maxLength = value;
    else if (key === 'autocomplete') node.autocomplete = value;
    else if (key === 'spellcheck') node.spellcheck = value;
    else node.setAttribute(key, value === true ? '' : String(value));
  }
  return node;
}

function scrollTable(table, label) {
  const box = element('div', 'settings-scroll');
  box.tabIndex = 0;
  box.setAttribute('role', 'region');
  box.setAttribute('aria-label', label);
  box.append(table);
  return box;
}

function headerRow(labels) {
  const head = element('thead');
  const row = element('tr');
  for (const label of labels) {
    const cell = element('th', '', label);
    cell.scope = 'col';
    row.append(cell);
  }
  head.append(row);
  return head;
}

function build() {
  const root = element('div', 'settings-native');
  root.id = 'atelier-settings';

  const status = element('p', 'settings-status');
  status.id = 'atelier-settings-status';
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');

  // The index of everything this surface and the pages it still links to can
  // do. It is the first thing on the page, so the lower-left identity lands on
  // a list the traveller can search instead of a wall of sections.
  const index = element('section', 'panel settings-index');
  index.id = 'atelier-settings-index';
  index.append(element('h2', '', t('设置索引')));
  const search = field({ type: 'search', name: 'query', autocomplete: 'off', spellcheck: false, placeholder: t('搜索设置') });
  search.id = 'atelier-settings-search';
  index.append(labelled(t('搜索设置'), search));
  const indexCount = element('p', 'muted');
  indexCount.id = 'atelier-settings-index-count';
  indexCount.setAttribute('role', 'status');
  indexCount.setAttribute('aria-live', 'polite');
  const indexList = element('div', 'settings-index-list');
  indexList.id = 'atelier-settings-index-list';
  index.append(indexCount, indexList);

  const account = element('section', 'panel');
  account.dataset.section = 'account';
  account.append(element('h2', '', t('账户与会话')));
  const accountLine = element('p', 'settings-account');
  accountLine.id = 'atelier-settings-account';
  const accountNote = element('p', 'muted');
  accountNote.id = 'atelier-settings-note';
  const accountActions = element('div', 'action-row');
  account.append(accountLine, accountActions, accountNote);

  const identity = element('section', 'panel');
  identity.dataset.section = 'identity';
  identity.append(element('h2', '', t('GitHub 关联')));
  const identityBox = element('div');
  identityBox.id = 'atelier-settings-identity';
  identity.append(identityBox);

  const workspaces = element('section', 'panel');
  workspaces.dataset.section = 'workspaces';
  workspaces.append(element('h2', '', t('工作区')));
  const workspaceBox = element('div', 'settings-workspaces');
  workspaceBox.id = 'atelier-settings-workspaces';
  workspaces.append(workspaceBox);

  // The workspace set itself: a new one, one imported from a complete backup,
  // and export-then-delete of one the traveller owns and is not in. Each form
  // is hidden when the node would refuse it.
  const lifecycle = element('section', 'panel');
  lifecycle.id = 'atelier-settings-lifecycle';
  lifecycle.dataset.section = 'lifecycle';
  lifecycle.append(element('h2', '', t('新建、导入与删除')));

  const createForm = element('form', 'form settings-create');
  createForm.id = 'atelier-settings-create';
  createForm.hidden = true;
  const createActions = element('div', 'action-row');
  const createSubmit = element('button', 'secondary', t('创建工作区'));
  createSubmit.type = 'submit';
  createActions.append(createSubmit);
  createForm.append(
    labelled(t('新工作区名称'), field({ name: 'name', maxlength: 80, required: true, autocomplete: 'off' })),
    createActions,
  );

  const importForm = element('form', 'form settings-import');
  importForm.id = 'atelier-settings-import';
  importForm.hidden = true;
  const importFile = field({ name: 'file', type: 'file', accept: 'application/json,.json', required: true });
  importFile.id = 'atelier-settings-import-file';
  const importActions = element('div', 'action-row');
  const importSubmit = element('button', 'secondary', t('导入'));
  importSubmit.type = 'submit';
  importActions.append(importSubmit);
  importForm.append(
    labelled(t('导入到新工作区'), field({ name: 'name', maxlength: 80, autocomplete: 'off', placeholder: t('例如 2019 年档案') })),
    labelled(t('完整备份文件（JSON，不超过 5 MB）'), importFile),
    importActions,
  );

  const deleteForm = element('form', 'form settings-delete');
  deleteForm.id = 'atelier-settings-delete';
  deleteForm.hidden = true;
  const deleteTarget = element('select');
  deleteTarget.name = 'workspace';
  deleteTarget.id = 'atelier-settings-delete-target';
  const deleteActions = element('div', 'action-row');
  const deleteSubmit = element('button', 'secondary', t('导出并删除'));
  deleteSubmit.type = 'submit';
  deleteActions.append(deleteSubmit);
  deleteForm.append(
    element('p', 'muted', t('删除的是其他工作区：先切换到要保留的工作区，再导出并删除。删除会撤销该工作区会话并删除所有数据。')),
    labelled(t('删除其他工作区'), deleteTarget),
    labelled(t('输入名称确认'), field({ name: 'confirm', maxlength: 80, required: true, autocomplete: 'off', spellcheck: false })),
    deleteActions,
  );

  lifecycle.append(createForm, importForm, deleteForm);

  const members = element('section', 'panel');
  members.dataset.section = 'members';
  members.append(element('h2', '', t('成员与邀请')));
  const memberBox = element('div');
  memberBox.id = 'atelier-settings-members';
  const inviteForm = element('form', 'form settings-invite');
  inviteForm.id = 'atelier-settings-invite';
  inviteForm.hidden = true;
  const inviteRole = element('select');
  inviteRole.name = 'role';
  for (const role of ROLES) {
    const option = element('option', '', roleLabel(role));
    option.value = role;
    option.selected = role === 'viewer';
    inviteRole.append(option);
  }
  const inviteActions = element('div', 'action-row');
  const inviteSubmit = element('button', 'primary', t('发出邀请'));
  inviteSubmit.type = 'submit';
  inviteActions.append(inviteSubmit);
  inviteForm.append(
    labelled(t('受邀邮箱'), field({ name: 'email', type: 'email', autocomplete: 'off', maxlength: 255, required: true })),
    labelled(t('受邀人姓名'), field({ name: 'name', maxlength: 60, required: true })),
    labelled(t('角色'), inviteRole),
    inviteActions,
  );
  const inviteResult = element('div', 'settings-invite-result');
  inviteResult.id = 'atelier-settings-invite-result';
  members.append(memberBox, inviteForm, inviteResult);

  const sessions = element('section', 'panel');
  sessions.dataset.section = 'sessions';
  sessions.append(element('h2', '', t('活动会话')));
  const sessionBox = element('div');
  sessionBox.id = 'atelier-settings-sessions';
  sessions.append(sessionBox);

  const audit = element('section', 'panel');
  audit.dataset.section = 'audit';
  audit.append(element('h2', '', t('身份事件')));
  const auditBox = element('div');
  auditBox.id = 'atelier-settings-audit';
  audit.append(auditBox);

  const support = element('section', 'panel');
  support.append(element('h2', '', t('支持')));
  const supportBox = element('div');
  supportBox.id = 'atelier-settings-support';
  support.append(supportBox);

  root.append(status, index, account, identity, workspaces, lifecycle, members, sessions, audit, support);
  return {
    root,
    search,
    accountActions,
    inviteForm,
    inviteResult,
    lifecycle,
    createForm,
    importForm,
    importFile,
    deleteForm,
    deleteTarget,
  };
}

// The stylesheet is loaded only when Settings opens, like the gate's.
function loadStyle() {
  const existing = document.getElementById(STYLE_ID);
  if (existing) return Promise.resolve();
  return new Promise((resolve) => {
    const style = document.createElement('link');
    style.id = STYLE_ID;
    style.rel = 'stylesheet';
    style.href = STYLE_HREF;
    const done = () => resolve();
    style.addEventListener('load', done, { once: true });
    style.addEventListener('error', done, { once: true });
    setTimeout(done, STYLE_TIMEOUT);
    document.head.append(style);
  });
}

function paint(root, view, ctx) {
  const $ = (id) => root.querySelector('#' + id);
  const onError = (error) => ctx.setStatus(error.message, true);

  $('atelier-settings-account').textContent = view.account.summary;
  $('atelier-settings-note').textContent = view.account.note;
  ctx.accountActions.replaceChildren(
    actionButton(t('轮换会话'), ctx.runRotate, { id: 'atelier-settings-rotate', onError }),
    actionButton(t('退出当前工作区'), ctx.runLeave, { id: 'atelier-settings-leave', onError }),
    actionButton(t('退出登录'), ctx.runLogout, { id: 'atelier-settings-logout', onError }),
  );

  $('atelier-settings-workspaces').replaceChildren(
    ...view.workspaces.map((row) =>
      row.current
        ? element('span', 'badge', fill(t('{name} · 当前'), { name: row.name }))
        : actionButton(fill(t('切换到 {name}'), { name: row.name }), () => ctx.runSwitch(row.id), { onError }),
    ),
  );

  // The workspace set itself. Each form is shown only when the node would let
  // this session use it, and the delete list is the workspaces the traveller
  // owns and is not in.
  const lifecycle = view.lifecycle;
  ctx.lifecycle.hidden = !(lifecycle.canCreate || lifecycle.canImport || lifecycle.canDelete);
  ctx.createForm.hidden = !lifecycle.canCreate;
  ctx.importForm.hidden = !lifecycle.canImport;
  ctx.deleteForm.hidden = !lifecycle.canDelete;
  const chosen = ctx.deleteTarget.value;
  ctx.deleteTarget.replaceChildren(
    ...lifecycle.deletable.map((row) => {
      const option = element('option', '', row.name);
      option.value = row.id;
      return option;
    }),
  );
  if (lifecycle.deletable.some((row) => row.id === chosen)) ctx.deleteTarget.value = chosen;

  const table = element('table');
  table.append(element('caption', '', t('成员与待接受邀请；角色只影响当前工作区，不改变工作区所有权。')));
  table.append(headerRow([t('成员'), t('邮箱'), t('角色'), t('最近活动'), t('操作')]));
  const body = element('tbody');
  for (const row of view.members) {
    const line = element('tr');
    const name = element('th', '', row.name);
    name.scope = 'row';
    line.append(name, element('td', '', row.email), element('td', '', row.roleLabel), element('td', '', row.lastSeenText));
    const actions = element('td', 'settings-actions');
    if (row.canChangeRole) {
      const select = element('select');
      select.dataset.key = 'role:' + row.id;
      select.setAttribute('aria-label', fill(t('修改 {name} 的角色'), { name: row.name }));
      for (const option of row.roles) {
        const node = element('option', '', option.label);
        node.value = option.value;
        node.selected = option.selected;
        select.append(node);
      }
      select.addEventListener('change', () => ctx.runRole(row, select));
      actions.append(select);
      if (row.canTransfer) actions.append(actionButton(t('移交'), () => ctx.runTransfer(row), { onError }));
      if (row.canRemove) actions.append(actionButton(t('移除'), () => ctx.runRemove(row), { onError }));
    } else {
      actions.append(element('span', 'muted', row.current ? t('当前会话') : '—'));
    }
    line.append(actions);
    body.append(line);
  }
  table.append(body);
  const memberBox = $('atelier-settings-members');
  memberBox.replaceChildren(scrollTable(table, t('成员')));
  if (view.invites.length) {
    memberBox.append(element('p', 'eyebrow', t('待接受的邀请')));
    const list = element('ul', 'settings-invites');
    for (const invite of view.invites) {
      const item = element('li');
      item.append(
        element('span', '', fill(t('{email} · {role} · 到期 {expires}'), {
          email: invite.email,
          role: invite.roleLabel,
          expires: invite.expiresText,
        })),
        actionButton(t('撤销'), () => ctx.runRevokeInvite(invite), { onError }),
      );
      list.append(item);
    }
    memberBox.append(list);
  }
  ctx.inviteForm.hidden = !view.owner;

  const sessionTable = element('table');
  sessionTable.append(
    element(
      'caption',
      '',
      view.owner ? t('活动会话；撤销后该成员必须重新进入。当前会话请用“退出登录”。') : t('你在此工作区的活动会话。'),
    ),
  );
  sessionTable.append(headerRow([t('成员'), t('建立'), t('最近活动'), t('到期'), t('操作')]));
  const sessionBody = element('tbody');
  for (const row of view.sessions) {
    const line = element('tr');
    const name = element('th', '', row.memberName);
    name.scope = 'row';
    line.append(name, element('td', '', row.createdText), element('td', '', row.lastUsedText), element('td', '', row.expiresText));
    const actions = element('td', 'settings-actions');
    if (row.canRevoke) actions.append(actionButton(t('撤销'), () => ctx.runRevokeSession(row), { onError }));
    else actions.append(element('span', 'muted', t('当前会话')));
    line.append(actions);
    sessionBody.append(line);
  }
  if (!view.sessions.length) {
    const line = element('tr');
    const cell = element('td', '', t('没有活动的其他会话。'));
    cell.colSpan = 5;
    line.append(cell);
    sessionBody.append(line);
  }
  sessionTable.append(sessionBody);
  $('atelier-settings-sessions').replaceChildren(scrollTable(sessionTable, t('活动会话')));

  const auditBox = $('atelier-settings-audit');
  auditBox.replaceChildren(element('p', 'eyebrow', t('最近身份事件')));
  if (!view.audit.length) auditBox.append(element('p', 'muted', t('尚无身份事件。')));
  else {
    const list = element('ol', 'settings-audit');
    for (const event of view.audit) {
      const item = element('li');
      const time = element('time', '', event.atText);
      if (event.at) time.dateTime = String(event.at);
      item.append(time, element('strong', '', event.label), element('span', 'muted', event.member));
      list.append(item);
    }
    auditBox.append(list);
  }

  // The GitHub account. The link is the node's own start route, and the unlink
  // is offered only when the node would let this session use it.
  const identityBox = $('atelier-settings-identity');
  identityBox.replaceChildren(element('p', '', view.identity.summary));
  if (view.identity.note) identityBox.append(element('p', 'muted', view.identity.note));
  if (view.identity.canLink) {
    const link = element('a', 'button secondary', t('关联 GitHub 账户'));
    link.id = 'atelier-settings-link';
    link.href = LINK_HREF;
    link.addEventListener('click', ctx.startLink);
    identityBox.append(link);
  }
  if (view.identity.canUnlink) {
    identityBox.append(actionButton(t('解除 GitHub 关联'), ctx.runUnlink, { id: 'atelier-settings-unlink', onError }));
  }

  // What the operator of this node published, and nothing else: a node without
  // a support address says so instead of showing a link nobody configured.
  const links = [];
  if (/^(?:https:\/\/|mailto:)/i.test(ctx.session?.support || '')) links.push({ label: t('联系支持'), href: ctx.session.support });
  if (/^https:\/\//i.test(ctx.session?.statusPage || '')) links.push({ label: t('服务状态'), href: ctx.session.statusPage });
  const supportBox = $('atelier-settings-support');
  supportBox.replaceChildren(
    element(
      'p',
      'muted',
      links.length
        ? t('运营方提供的链接；请求失败时，失败提示里会显示请求编号。')
        : t('这个节点没有配置支持链接。请求失败时，失败提示里会显示请求编号。'),
    ),
  );
  for (const item of links) {
    const anchor = element('a', '', item.label);
    anchor.href = item.href;
    anchor.target = '_blank';
    anchor.rel = 'noopener noreferrer';
    supportBox.append(anchor);
  }

  paintIndex(root, ctx);
}

/**
 * Mount Settings into `host` for a workspace session and load what it shows.
 *
 * The returned promise settles once the first answers are painted. Nothing is
 * written to browser storage: an invitation token is shown once, in the page,
 * and the shell reloads after any action that changes the session.
 */
export async function mountSettings(host, { session = null, reload = () => location.reload(), focusSearch = false } = {}) {
  if (!host || session?.mode !== 'workspace' || !session.workspace?.id) return null;
  const parts = build();
  const root = parts.root;
  host.replaceChildren(root);

  // The surface says what it is doing: it is empty until the node answers, and
  // `data-state` names which of the three states it is in, for a reader and
  // for a test that must not read an empty panel.
  const statusNode = root.querySelector('#atelier-settings-status');
  // The status line can take the focus when an action removes the control the
  // traveller was on; it never joins the tab order.
  statusNode.tabIndex = -1;
  let statusText = '';
  const setStatus = (text, failed = false) => {
    statusText = text || '';
    statusNode.textContent = statusText;
    statusNode.dataset.error = String(failed);
  };
  const loadingText = t('正在读取工作区信息…');
  root.dataset.state = 'loading';
  root.setAttribute('aria-busy', 'true');
  setStatus(loadingText);

  await loadStyle();
  if (!root.isConnected) return root;
  const workspaceId = session.workspace.id;
  const memberPath = (id) => 'workspaces/' + workspaceId + '/members/' + id;
  // The invitation whose token is on screen. Revoking it takes the token off
  // the page, because a revoked token is worthless and must not be copied.
  let shownInviteId = '';

  // Every refresh is queued rather than dropped: two actions that overlap must
  // not leave the roster showing the state before the second one.
  let queue = Promise.resolve();
  const load = async () => {
    try {
      // The identity read never fails the surface: a node that cannot answer it
      // leaves the section saying so, and every other group still paints.
      const [list, roster, sessions, audit, identity] = await Promise.all([
        api('workspaces'),
        api('workspaces/' + workspaceId + '/members'),
        api('workspaces/' + workspaceId + '/sessions'),
        api('audit?limit=12'),
        api('session/identity').then((data) => ({ data: data || null }), () => ({ data: null })),
      ]);
      if (!root.isConnected) return;
      ctx.identity = identity.data;
      paint(root, settingsView({
        session,
        workspaces: list.workspaces || [],
        roster,
        sessions: sessions.sessions || [],
        audit: audit.events || [],
        identity: ctx.identity,
      }), ctx);
      root.dataset.state = 'ready';
      root.removeAttribute('aria-busy');
      // An action's own notice is never overwritten by the refresh it asked for.
      if (statusText === loadingText) setStatus('');
    } catch (error) {
      if (!root.isConnected) return;
      root.dataset.state = 'error';
      root.removeAttribute('aria-busy');
      setStatus(t('工作区信息读取失败：') + error.message, true);
    }
  };
  const refresh = () => {
    const next = queue.then(load, load);
    queue = next.then(() => {}, () => {});
    return next;
  };

  // A control the repaint replaces is focused again by its key; a control the
  // repaint removes hands focus to the region it was in, so a keyboard
  // traveller is never dropped at the top of the page.
  const focusKey = (key) => {
    const node = root.querySelector('[data-key="' + CSS.escape(key) + '"]');
    if (node) node.focus();
  };
  const focusRegion = (boxId) => {
    const node = root.querySelector('#' + boxId + ' .settings-scroll');
    if (node) node.focus();
  };

  const ctx = {
    root,
    session,
    identity: null,
    search: parts.search,
    accountActions: parts.accountActions,
    inviteForm: parts.inviteForm,
    lifecycle: parts.lifecycle,
    createForm: parts.createForm,
    importForm: parts.importForm,
    deleteForm: parts.deleteForm,
    deleteTarget: parts.deleteTarget,
    setStatus,
    runRotate: async () => {
      await rotateSession();
      reload();
    },
    runLeave: async () => {
      if (!window.confirm(t('退出当前工作区？你的会话会立即撤销；所有者需先转移所有权。'))) return;
      await leaveWorkspace();
      reload();
    },
    runLogout: async () => {
      if (!window.confirm(t('退出登录？之后需要用所有者邮箱或邀请令牌重新进入。'))) return;
      await logout();
      reload();
    },
    startLink: () => {
      // The node sends the traveller to GitHub and back to the root, without a
      // fragment. The fragment to come back to is remembered in this tab first,
      // so the callback lands on the surface the link was started from.
      try {
        rememberAtelierReturn(sessionStorage, 'return=atelier&returnHash=' + encodeURIComponent(location.hash));
      } catch { /* storage may be unavailable; the callback lands on the home route */ }
    },
    runUnlink: async () => {
      if (!window.confirm(t('解除 GitHub 关联？其他设备上用 GitHub 进入的会话会立即结束。'))) return;
      await api('session/identity/github/unlink', {});
      setStatus(t('已解除 GitHub 关联'));
      await refresh();
      const link = root.querySelector('#atelier-settings-link');
      if (link) link.focus();
      else statusNode.focus();
    },
    runSwitch: async (id) => {
      await switchWorkspace(id);
      reload();
    },
    runRole: async (row, select) => {
      const key = 'role:' + row.id;
      select.disabled = true;
      try {
        await api(memberPath(row.id), { action: 'role', role: select.value });
        setStatus(fill(t('已更新 {name} 的角色'), { name: row.name }));
        await refresh();
      } catch (error) {
        select.value = row.role;
        setStatus(error.message, true);
      } finally {
        if (select.isConnected) select.disabled = false;
      }
      focusKey(key);
    },
    runTransfer: async (row) => {
      if (!window.confirm(fill(t('把「{workspace}」的所有权移交给 {member}？你会变成编辑。'), {
        workspace: session.workspace.name,
        member: row.name,
      }))) return;
      await api(memberPath(row.id), { action: 'transfer' });
      setStatus(fill(t('已把所有权移交给 {name}，正在载入新角色。'), { name: row.name }));
      reload();
    },
    runRemove: async (row) => {
      if (!window.confirm(fill(t('从工作区移除 {name}？其会话会立即撤销。'), { name: row.name }))) return;
      await api(memberPath(row.id), { action: 'remove' });
      setStatus(fill(t('已移除 {name}'), { name: row.name }));
      await refresh();
      focusRegion('atelier-settings-members');
    },
    runRevokeInvite: async (invite) => {
      if (!window.confirm(fill(t('撤销发给 {email} 的邀请？该令牌会立即失效。'), { email: invite.email }))) return;
      await api('workspaces/' + workspaceId + '/invites/' + invite.id, { action: 'revoke' });
      if (invite.id === shownInviteId) {
        shownInviteId = '';
        parts.inviteResult.replaceChildren();
      }
      setStatus(fill(t('已撤销 {email} 的邀请'), { email: invite.email }));
      await refresh();
      focusRegion('atelier-settings-members');
    },
    runRevokeSession: async (row) => {
      if (!window.confirm(fill(t('撤销 {name} 的这个会话？该设备必须重新进入。'), { name: row.memberName || t('该成员') }))) return;
      await api('workspaces/' + workspaceId + '/sessions/' + row.id, { action: 'revoke' });
      setStatus(t('已撤销会话'));
      await refresh();
      focusRegion('atelier-settings-sessions');
    },
  };

  const copyToken = async (token) => {
    try {
      await navigator.clipboard.writeText(token);
      setStatus(t('邀请令牌已复制'));
    } catch {
      setStatus(t('浏览器不允许复制，请手动复制令牌。'), true);
    }
  };

  const submitInvite = async (event) => {
    event.preventDefault();
    const submit = parts.inviteForm.querySelector('button[type=submit]');
    submit.disabled = true;
    try {
      const values = Object.fromEntries(new FormData(parts.inviteForm));
      const data = await api('workspaces/' + workspaceId + '/invites', values);
      shownInviteId = data.id;
      // The token is shown once and lives in this page only: it is never
      // written to storage, and a refresh of the roster keeps it on screen
      // until the traveller leaves the route or revokes the invitation.
      parts.inviteResult.replaceChildren(
        element('p', 'eyebrow', t('邀请令牌只显示一次，24 小时内有效。把令牌或链接交给受邀成员。')),
        element('code', '', data.token),
        actionButton(t('复制令牌'), () => copyToken(data.token)),
        element('p', 'muted', location.origin + data.link),
      );
      parts.inviteForm.reset();
      setStatus(fill(t('已为 {email} 生成邀请。'), { email: values.email }));
      await refresh();
    } catch (error) {
      setStatus(error.message, true);
    } finally {
      submit.disabled = false;
    }
  };
  parts.inviteForm.addEventListener('submit', submitInvite);

  // A submit button is disabled while its request is out. A browser that drops
  // the focus from a disabled control would leave the keyboard nowhere, so the
  // button the traveller pressed keeps the focus unless the action moved it.
  const submitting = async (form, run) => {
    const submit = form.querySelector('button[type=submit]');
    const pressed = document.activeElement === submit;
    submit.disabled = true;
    try {
      await run();
    } finally {
      submit.disabled = false;
      const nowhere = document.activeElement === document.body || document.activeElement === submit;
      if (pressed && nowhere && submit.isConnected && !submit.closest('[hidden]')) submit.focus();
    }
  };

  // Creating and importing end in the new workspace: the node made it, and the
  // shell is reloaded because its binding names the workspace it was in. A
  // switch the node refuses is reported as what it is: the workspace exists,
  // and the traveller is not in it.
  const enter = async (name, id, created) => {
    try {
      await switchWorkspace(id);
    } catch (error) {
      setStatus(
        fill(created ? t('已新建 {name}，但没有切换过去：{reason}') : t('已导入 {name}，但没有切换过去：{reason}'), {
          name,
          reason: error.message,
        }),
        true,
      );
      // The workspace exists and is not on screen yet: read the set again so
      // the traveller can see it and switch to it themselves.
      await refresh();
      return;
    }
    setStatus(fill(created ? t('已新建 {name}，正在进入。') : t('已导入 {name}，正在进入。'), { name }));
    reload();
  };

  const submitCreate = async (event) => {
    event.preventDefault();
    const values = Object.fromEntries(new FormData(parts.createForm));
    await submitting(parts.createForm, async () => {
      try {
        const data = await api('workspaces', { name: values.name });
        await enter(data.workspace?.name || String(values.name || ''), data.workspace?.id, true);
      } catch (error) {
        setStatus(error.message, true);
      }
    });
  };

  const submitImport = async (event) => {
    event.preventDefault();
    const file = parts.importFile.files[0];
    if (!file) {
      setStatus(t('请先选择一份完整工作区备份'), true);
      return;
    }
    if (file.size > IMPORT_MAX_BYTES) {
      setStatus(t('备份超过 5 MB'), true);
      return;
    }
    await submitting(parts.importForm, async () => {
      try {
        const text = await file.text();
        let archive;
        try {
          archive = JSON.parse(text);
        } catch {
          setStatus(t('导入失败：') + t('这份文件不是有效的 JSON 备份。'), true);
          return;
        }
        const values = Object.fromEntries(new FormData(parts.importForm));
        const name = String(values.name || '').trim() || t('导入的航空档案');
        const data = await api('workspaces/import', { name, archive });
        await enter(data.workspace?.name || name, data.workspace?.id, false);
      } catch (error) {
        setStatus(t('导入失败：') + error.message, true);
      }
    });
  };

  const submitDelete = async (event) => {
    event.preventDefault();
    const values = Object.fromEntries(new FormData(parts.deleteForm));
    const option = parts.deleteTarget.selectedOptions[0];
    const name = option ? option.textContent : String(values.workspace || '');
    if (!window.confirm(fill(t('删除工作区“{name}”？会先导出一份完整备份，再撤销会话并删除所有数据。'), { name }))) return;
    await submitting(parts.deleteForm, async () => {
      try {
        const data = await api('workspaces/' + encodeURIComponent(values.workspace) + '/delete', { confirm: values.confirm });
        parts.deleteForm.reset();
        setStatus(fill(t('已导出 {export} 并删除工作区'), { export: data.export }));
        await refresh();
        // The form is gone once the last other workspace is deleted; the
        // sentence that says what happened takes the focus.
        if (parts.deleteForm.hidden) statusNode.focus();
        else parts.deleteTarget.focus();
      } catch (error) {
        // The node writes the export before it deletes, and says which file it
        // wrote when it then refuses. Nothing was deleted, and the traveller is
        // told what exists.
        const exported = typeof error.details?.export === 'string' ? error.details.export : '';
        setStatus(
          exported
            ? fill(t('已导出 {export}，但没有删除：{reason}'), { export: exported, reason: error.message })
            : error.message,
          true,
        );
      }
    });
  };
  parts.createForm.addEventListener('submit', submitCreate);
  parts.importForm.addEventListener('submit', submitImport);
  parts.deleteForm.addEventListener('submit', submitDelete);
  parts.importFile.addEventListener('change', () => {
    const file = parts.importFile.files[0];
    setStatus(file ? fill(t('已选择 {name}，填写工作区名称后导入。'), { name: file.name }) : '');
  });

  parts.search.addEventListener('input', () => {
    if (root.dataset.state === 'ready') paintIndex(root, ctx);
  });

  await refresh();
  // The lower-left identity opens the index: the search field takes the focus
  // so the keyboard starts in the list rather than at the top of the page.
  if (focusSearch) {
    const search = root.querySelector('#atelier-settings-search');
    if (search) search.focus();
  }
  return root;
}
