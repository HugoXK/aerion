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

const STYLE_ID = 'atelier-settings-style';
const STYLE_HREF = 'next/settings.css';
const STYLE_TIMEOUT = 1500;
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
export function settingsView({ session = null, workspaces = [], roster = null, sessions = [], audit = [] } = {}) {
  const workspaceMode = session?.mode === 'workspace' && Boolean(session.workspace?.id);
  const owner = workspaceMode && session.role === 'owner';
  const memberId = session?.member?.id || '';
  const workspace = session?.workspace || null;
  const names = new Map();
  if (memberId) names.set(memberId, session?.member?.name || '');
  const active = (roster?.members || []).filter((row) => row.status === 'active');
  for (const row of active) names.set(row.id, row.name);
  const nameOf = (id) => (id ? names.get(id) || shortId(id) : t('系统'));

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
        : t('只有所有者可以邀请成员、调整角色或删除工作区。'),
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

  const account = element('section', 'panel');
  account.append(element('h2', '', t('账户与会话')));
  const accountLine = element('p', 'settings-account');
  accountLine.id = 'atelier-settings-account';
  const accountNote = element('p', 'muted');
  accountNote.id = 'atelier-settings-note';
  const accountActions = element('div', 'action-row');
  account.append(accountLine, accountActions, accountNote);

  const workspaces = element('section', 'panel');
  workspaces.append(element('h2', '', t('工作区')));
  const workspaceBox = element('div', 'settings-workspaces');
  workspaceBox.id = 'atelier-settings-workspaces';
  workspaces.append(workspaceBox);

  const members = element('section', 'panel');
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
  sessions.append(element('h2', '', t('活动会话')));
  const sessionBox = element('div');
  sessionBox.id = 'atelier-settings-sessions';
  sessions.append(sessionBox);

  const audit = element('section', 'panel');
  audit.append(element('h2', '', t('身份事件')));
  const auditBox = element('div');
  auditBox.id = 'atelier-settings-audit';
  audit.append(auditBox);

  root.append(status, account, workspaces, members, sessions, audit);
  return { root, accountActions, inviteForm, inviteResult };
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
}

/**
 * Mount Settings into `host` for a workspace session and load what it shows.
 *
 * The returned promise settles once the first answers are painted. Nothing is
 * written to browser storage: an invitation token is shown once, in the page,
 * and the shell reloads after any action that changes the session.
 */
export async function mountSettings(host, { session = null, reload = () => location.reload() } = {}) {
  if (!host || session?.mode !== 'workspace' || !session.workspace?.id) return null;
  const parts = build();
  const root = parts.root;
  host.replaceChildren(root);

  // The surface says what it is doing: it is empty until the node answers, and
  // `data-state` names which of the three states it is in, for a reader and
  // for a test that must not read an empty panel.
  const statusNode = root.querySelector('#atelier-settings-status');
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
      const [list, roster, sessions, audit] = await Promise.all([
        api('workspaces'),
        api('workspaces/' + workspaceId + '/members'),
        api('workspaces/' + workspaceId + '/sessions'),
        api('audit?limit=12'),
      ]);
      if (!root.isConnected) return;
      paint(root, settingsView({
        session,
        workspaces: list.workspaces || [],
        roster,
        sessions: sessions.sessions || [],
        audit: audit.events || [],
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
    accountActions: parts.accountActions,
    inviteForm: parts.inviteForm,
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

  await refresh();
  return root;
}
