// Operator console. The token lives in this module's memory and nowhere else:
// no storage, no cookie, no address bar. Everything the node answers is
// rendered as text, never as markup, and only metadata ever arrives here.

const $ = id => document.getElementById(id);
const STATE_LABEL = {active: '运行中', suspended: '已暂停', deleted: '已删除'};
const KIND_LABEL = {personal: '个人', shared: '共享'};
const ROLE_LABEL = {owner: '所有者', editor: '编辑者', viewer: '只读'};
const REFUSALS = {
  401: '令牌无效或已失效，请重新连接。',
  403: '拒绝跨站请求。',
  404: '找不到这个资源。',
  429: '请求过多，请稍后再试。',
};
const CODES = {
  last_workspace: '不能删除最后一个工作区。',
  confirm_mismatch: '工作区名称不一致，没有删除。',
};

let token = null;
let selected = null;
let workspaces = [];

function el(tag, text) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = String(text);
  return node;
}

function fail(message, status) {
  const error = Error(message);
  error.status = status;
  return error;
}

function setStatus(message, tone = 'info') {
  const node = $('admin-status');
  node.textContent = message;
  node.dataset.tone = tone;
}

function fmtTime(value) {
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})/.exec(String(value || ''));
  return match ? `${match[1]} ${match[2]} UTC` : '—';
}

function fmtBytes(value) {
  const bytes = Number(value) || 0;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

// The operator's routes take the node's admin token and nothing else, so the
// request carries no cookie at all: a member session in the same browser can
// never be sent along with it.
async function call(path, body) {
  const response = await fetch(path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      Accept: 'application/json',
      Authorization: 'Bearer ' + token,
      ...(body === undefined ? {} : {'Content-Type': 'application/json'}),
    },
    credentials: 'omit',
    cache: 'no-store',
    ...(body === undefined ? {} : {body: JSON.stringify(body)}),
  });
  let data = {};
  try { data = await response.json(); } catch { /* a refusal may carry no body */ }
  if (!response.ok) throw fail(CODES[data.code] || REFUSALS[response.status] || data.error || '运营请求失败', response.status);
  return data;
}

async function run(action) {
  try {
    await action();
  } catch (error) {
    if (error.status === 401) forget();
    setStatus(error.status ? error.message : '无法连接节点，请检查网络后重试。', 'error');
  }
}

// The token is only ever sent to an origin that answers like an Aerion node.
// A copy of this page on a static host must not receive it.
async function isNode() {
  try {
    const response = await fetch('/healthz', {cache: 'no-store', credentials: 'omit'});
    if (!response.ok) return false;
    return (await response.json())?.status === 'ok';
  } catch {
    return false;
  }
}

function forget() {
  token = null;
  selected = null;
  workspaces = [];
  for (const id of ['admin-overview', 'admin-workspaces', 'admin-detail', 'admin-audit']) $(id).hidden = true;
  $('admin-forget').hidden = true;
  $('admin-token').value = '';
  $('admin-token').focus();
}

function fill(table, rows, empty) {
  const body = table.tBodies[0];
  if (!rows.length) {
    const cell = el('td', empty);
    cell.colSpan = table.tHead.rows[0].cells.length;
    cell.className = 'admin-empty';
    const row = el('tr');
    row.append(cell);
    body.replaceChildren(row);
    return;
  }
  body.replaceChildren(...rows.map(cells => {
    const row = el('tr');
    for (const text of cells) row.append(el('td', text));
    return row;
  }));
}

function stateBadge(state) {
  const badge = el('span', STATE_LABEL[state] || state);
  badge.className = 'admin-state';
  badge.dataset.state = state;
  return badge;
}

function renderOverview(overview) {
  const counts = overview.counts;
  const metrics = [
    [counts.workspaces, '工作区'],
    [counts.active, '运行中'],
    [counts.suspended, '已暂停'],
    [counts.deleted, '已删除'],
    [counts.members, '成员'],
    [counts.sessions, '会话'],
    [counts.identities, '身份绑定'],
    [counts.pendingInvites, '待接受邀请'],
    [fmtBytes(overview.bytes), '占用'],
  ];
  $('admin-metrics').replaceChildren(...metrics.map(([value, label]) => {
    const item = el('li');
    item.append(el('b', value), el('span', label));
    return item;
  }));
  const node = overview.node;
  $('admin-node').textContent = [
    node.hosted ? '托管节点' : '自建节点',
    `注册策略：${node.signup === 'open' ? '开放' : '仅邀请'}`,
    `每账户上限：${node.maxWorkspaces || '不限'}`,
    `节点上限：${node.maxTenants || '不限'}`,
    `生成于 ${fmtTime(overview.generatedAt)}`,
  ].join(' · ');
}

function renderWorkspaces() {
  const body = $('admin-workspace-table').tBodies[0];
  if (!workspaces.length) {
    const cell = el('td', '这个节点还没有工作区。');
    cell.colSpan = 10;
    cell.className = 'admin-empty';
    const row = el('tr');
    row.append(cell);
    body.replaceChildren(row);
    return;
  }
  body.replaceChildren(...workspaces.map(workspace => {
    const row = el('tr');
    row.dataset.selected = String(workspace.id === selected);
    const name = el('td', `${workspace.name} · ${KIND_LABEL[workspace.kind] || workspace.kind}`);
    name.className = 'wrap';
    const state = el('td');
    state.append(stateBadge(workspace.state));
    const view = el('button', '查看');
    view.type = 'button';
    view.className = 'admin-button';
    view.dataset.id = workspace.id;
    const actions = el('td');
    actions.append(view);
    row.append(name, state, el('td', workspace.members), el('td', workspace.sessions),
      el('td', workspace.identities), el('td', workspace.pendingInvites), el('td', fmtBytes(workspace.bytes)),
      el('td', fmtTime(workspace.created)), el('td', fmtTime(workspace.lastSeen)), actions);
    return row;
  }));
}

function renderDetail(detail) {
  const workspace = detail.workspace;
  const parts = [
    `${workspace.name} · ${STATE_LABEL[workspace.state] || workspace.state}`,
    `创建于 ${fmtTime(workspace.created)}`,
    `体积 ${fmtBytes(workspace.bytes)}`,
  ];
  if (workspace.suspendedAt) parts.push(`暂停于 ${fmtTime(workspace.suspendedAt)}（${workspace.suspendedReason || '未填原因'}）`);
  if (workspace.export) parts.push(`导出 ${workspace.export}`);
  $('admin-detail-summary').textContent = parts.join(' · ');
  $('admin-suspend-form').hidden = workspace.state !== 'active';
  $('admin-resume-form').hidden = workspace.state !== 'suspended';
  $('admin-delete-form').hidden = workspace.state === 'deleted';
  fill($('admin-members'), detail.members.map(member => [
    member.name, ROLE_LABEL[member.role] || member.role, member.status,
    fmtTime(member.created), fmtTime(member.lastSeen),
  ]), '这个工作区没有成员。');
  fill($('admin-identities'), detail.identities.map(identity => [
    identity.provider, identity.login, fmtTime(identity.created), fmtTime(identity.lastUsed),
  ]), '没有身份绑定。');
  fill($('admin-sessions'), detail.sessions.map(session => [
    session.id, session.memberId, session.auth, fmtTime(session.created), fmtTime(session.expiresAt),
  ]), '没有进行中的会话。');
  syncDeleteButton();
}

function renderAudit(events) {
  const list = $('admin-audit-list');
  if (!events.length) {
    list.replaceChildren(el('li', '还没有审计事件。'));
    return;
  }
  list.replaceChildren(...events.map(event => {
    const item = el('li');
    const time = el('time', fmtTime(event.at));
    if (event.at) time.dateTime = event.at;
    const detail = event.detail && Object.keys(event.detail).length ? JSON.stringify(event.detail) : '';
    item.append(time, el('code', event.action),
      el('span', [event.workspaceId, event.memberId, detail].filter(Boolean).join(' · ')));
    return item;
  }));
}

function syncDeleteButton() {
  const workspace = workspaces.find(item => item.id === selected);
  $('admin-delete-button').disabled = !workspace || $('admin-delete-confirm').value !== workspace.name;
}

async function refresh() {
  const [overview, list, audit] = await Promise.all([
    call('/api/admin/overview'),
    call('/api/admin/workspaces'),
    call('/api/admin/audit?limit=100'),
  ]);
  workspaces = list.workspaces;
  renderOverview(overview);
  renderAudit(audit.events);
  if (selected && !workspaces.some(item => item.id === selected)) selected = null;
  if (selected) {
    try {
      renderDetail(await call('/api/admin/workspaces/' + selected));
    } catch (error) {
      if (error.status !== 404) throw error;
      selected = null;
    }
  }
  renderWorkspaces();
  $('admin-overview').hidden = false;
  $('admin-workspaces').hidden = false;
  $('admin-audit').hidden = false;
  $('admin-detail').hidden = !selected;
}

$('admin-connect').addEventListener('submit', event => {
  event.preventDefault();
  const value = $('admin-token').value;
  // The proof is never left in the page: the field is emptied as it is read.
  $('admin-token').value = '';
  if (!value) return;
  token = value;
  setStatus('正在连接节点…');
  run(async () => {
    if (!(await isNode())) {
      forget();
      setStatus('这个来源不是 Aerion 节点，令牌没有发送。', 'error');
      return;
    }
    try {
      await refresh();
    } catch (error) {
      forget();
      if (error.status === 404) throw fail('这个节点没有运营控制台（未配置 AERION_ADMIN_TOKEN）。', 404);
      if (error.status === 401) throw fail('令牌无效，请核对后重试。', 401);
      throw error;
    }
    $('admin-forget').hidden = false;
    setStatus('已连接。令牌只保存在内存里。');
  });
});

$('admin-forget').addEventListener('click', () => {
  forget();
  setStatus('已断开，令牌已从内存中清除。');
});

$('admin-workspace-table').addEventListener('click', event => {
  const button = event.target.closest('button[data-id]');
  if (!button) return;
  selected = button.dataset.id;
  $('admin-delete-confirm').value = '';
  run(async () => {
    await refresh();
    $('admin-detail-title').tabIndex = -1;
    $('admin-detail-title').focus();
  });
});

$('admin-delete-confirm').addEventListener('input', syncDeleteButton);

$('admin-suspend-form').addEventListener('submit', event => {
  event.preventDefault();
  run(async () => {
    const reason = $('admin-suspend-reason').value.trim();
    const result = await call(`/api/admin/workspaces/${selected}/suspend`, reason ? {reason} : {});
    $('admin-suspend-reason').value = '';
    await refresh();
    setStatus(result.changed ? `已暂停，结束了 ${result.revokedSessions} 个会话；数据未删除。`
      : '这个工作区已经处于暂停状态。');
  });
});

$('admin-resume-form').addEventListener('submit', event => {
  event.preventDefault();
  run(async () => {
    const result = await call(`/api/admin/workspaces/${selected}/resume`, {});
    await refresh();
    setStatus(result.changed ? '已恢复；被暂停结束的会话需要成员重新登录。' : '这个工作区并未暂停。');
  });
});

$('admin-delete-form').addEventListener('submit', event => {
  event.preventDefault();
  run(async () => {
    const result = await call(`/api/admin/workspaces/${selected}/delete`, {confirm: $('admin-delete-confirm').value});
    $('admin-delete-confirm').value = '';
    await refresh();
    setStatus(`已导出并删除。导出文件：${result.export}`);
  });
});
