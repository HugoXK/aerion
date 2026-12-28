// Operator console. The token lives in this module's memory and nowhere else:
// no storage, no cookie, no address bar. Everything the node answers is
// rendered as text, never as markup. What arrives here is metadata about the
// node and its tenants, and — in the report queue — the words a traveller
// wrote about the catalogue. Nothing from an archive ever arrives.

const $ = id => document.getElementById(id);
const STATE_LABEL = {active: '运行中', suspended: '已暂停', deleted: '已删除'};
const KIND_LABEL = {personal: '个人', shared: '共享'};
const ROLE_LABEL = {owner: '所有者', editor: '编辑者', viewer: '只读'};
const REPORT_REASON = {stale: '数据过时', wrong: '数据有误', missing: '应有而没有', artwork: '素材有误或缺失'};
const REPORT_STATE = {open: '待处理', accepted: '已采纳', rejected: '已拒绝', duplicate: '重复'};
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
const LINK = /^(?:https:\/\/|mailto:)/i;
const BACKUP_REASON = {
  no_result: '调度器还没有写入结果',
  result_unreadable: '结果文件无法读取',
  directory_not_readable: '备份目录无法读取',
};

let token = null;
let selected = null;
let workspaces = [];
let selectedReport = null;
let reportFilter = 'open';
// The travellers' words are read only when the operator asks for them, and
// from then on the console keeps them current.
let reportsLoaded = false;
let reportRows = [];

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

// A duration the node measured, or a dash: nothing is rounded up into a number
// that was never observed.
function fmtDuration(seconds) {
  const value = Number(seconds);
  if (!Number.isFinite(value) || value < 0) return '—';
  if (value < 60) return `${Math.round(value)} 秒`;
  if (value < 3600) return `${Math.round(value / 60)} 分钟`;
  if (value < 86400) return `${(value / 3600).toFixed(1)} 小时`;
  return `${(value / 86400).toFixed(1)} 天`;
}

function fmtMs(value) {
  return typeof value === 'number' && Number.isFinite(value) ? `${value} ms` : '—';
}

function metric(value, label) {
  const item = el('li');
  item.append(el('b', value), el('span', label));
  return item;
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
  selectedReport = null;
  reportFilter = 'open';
  reportsLoaded = false;
  reportRows = [];
  $('admin-report-filter').value = 'open';
  // The traveller's words leave the page with the token: nothing of a report
  // stays in the document, hidden or not.
  $('admin-report-table').tBodies[0].replaceChildren();
  $('admin-report-metrics').replaceChildren();
  $('admin-report-capacity').textContent = '';
  $('admin-report-hint').textContent = '';
  $('admin-report-summary').textContent = '';
  $('admin-report-history').replaceChildren();
  $('admin-report-note').value = '';
  $('admin-security').textContent = '';
  $('admin-report-body').hidden = true;
  for (const id of ['admin-overview', 'admin-health', 'admin-workspaces', 'admin-detail', 'admin-audit',
    'admin-reports', 'admin-report-detail']) $(id).hidden = true;
  $('admin-forget').hidden = true;
  $('admin-token').value = '';
  $('admin-token').focus();
}

function emptyRow(table, text) {
  const cell = el('td', text);
  cell.colSpan = table.tHead.rows[0].cells.length;
  cell.className = 'admin-empty';
  const row = el('tr');
  row.append(cell);
  table.tBodies[0].replaceChildren(row);
}

function fill(table, rows, empty) {
  if (!rows.length) {
    emptyRow(table, empty);
    return;
  }
  table.tBodies[0].replaceChildren(...rows.map(cells => {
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
    [overview.admin ? overview.admin.failedAttempts : '—', '认证失败'],
  ];
  $('admin-metrics').replaceChildren(...metrics.map(([value, label]) => metric(value, label)));
  const admin = overview.admin;
  $('admin-security').textContent = admin ? [
    `令牌来源：${admin.source === 'file' ? '0600 令牌文件' : admin.source === 'env' ? '环境变量' : '未配置'}`,
    `连续失败 ${admin.consecutiveFailures} 次（${admin.threshold == null ? '未配置告警阈值' : `阈值 ${admin.threshold}`}）`,
    ...(admin.thresholdReached ? ['已触发失败告警，请检查节点日志和令牌文件'] : []),
  ].join(' · ') : '';
  const node = overview.node;
  $('admin-node').textContent = [
    node.hosted ? '托管节点' : '自建节点',
    `注册策略：${node.signup === 'open' ? '开放' : '仅邀请'}`,
    `每账户上限：${node.maxWorkspaces || '不限'}`,
    `节点上限：${node.maxTenants || '不限'}`,
    `生成于 ${fmtTime(overview.generatedAt)}`,
  ].join(' · ');
}

// The operator's own links, as the node holds them: a link is only made
// clickable when it is an https or mailto address, and a node without one says
// so instead of naming a contact nobody set.
function renderLinks(node) {
  const target = $('admin-links');
  const shown = [['支持链接', node.support], ['状态页', node.statusPage]]
    .filter(([, link]) => link?.configured && LINK.test(link.url));
  if (!shown.length) {
    target.textContent = '这个节点没有配置支持链接或状态页：产品遇到登录失败或服务错误时不会显示任何联系方式。';
    return;
  }
  const parts = [];
  for (const [label, link] of shown) {
    const anchor = el('a', link.url);
    anchor.href = link.url;
    anchor.target = '_blank';
    anchor.rel = 'noopener noreferrer';
    parts.push(document.createTextNode(`${label}：`), anchor, document.createTextNode(' · '));
  }
  parts.pop();
  target.replaceChildren(...parts);
}

function backupText(backup) {
  const archives = `目录里有 ${Number(backup.archives) || 0} 个归档`;
  if (!backup.known) {
    const why = BACKUP_REASON[backup.reason] || '结果不可读';
    const newest = backup.newestArchiveAt ? `，最新归档写于 ${fmtTime(backup.newestArchiveAt)}` : '';
    return `最近一次备份：未知（${why}）。${archives}${newest}。`;
  }
  const outcome = backup.result === 'ok' ? '成功' : '失败';
  const checked = backup.verified === true ? '校验通过' : backup.verified === false ? '校验未通过' : '未记录校验';
  const parts = [`最近一次备份：${outcome}，${checked}，于 ${fmtTime(backup.at)}（${fmtDuration(backup.ageSeconds)}前）`];
  if (backup.archive) {
    parts.push(`归档 ${backup.archive}${typeof backup.bytes === 'number' ? `（${fmtBytes(backup.bytes)}）` : ''}`);
  }
  if (backup.error) parts.push(`错误码 ${backup.error}`);
  return `${parts.join('，')}。${archives}。`;
}

// Counts, buckets and the backup result: what the node measured, never a
// traveller's value. A node that has answered nothing shows a dash, not a zero.
function renderHealth(health) {
  const ready = health.readiness || {};
  const requests = health.requests || {};
  const rate = requests.errorRate;
  $('admin-health-metrics').replaceChildren(
    metric(ready.ready ? '就绪' : `未就绪（${ready.stage || '未知阶段'}）`, '就绪状态'),
    metric(fmtDuration(health.uptimeSeconds), '运行时间'),
    metric(String(requests.requests ?? 0), '请求数'),
    metric(typeof rate === 'number' ? `${(rate * 100).toFixed(2)}%` : '—', '5xx 比例'),
    metric(fmtMs(requests.p95Ms), 'p95'),
    metric(fmtBytes(health.storage?.totalBytes), '占用'),
  );
  $('admin-backup').textContent = backupText(health.backup || {});
  fill($('admin-routes'), (health.routes || []).map(row => [
    row.route, row.requests, row.errors, fmtMs(row.p50Ms), fmtMs(row.p95Ms), fmtMs(row.maxMs),
  ]), '这个进程还没有回答任何请求。');
  $('admin-requests').textContent = `统计自进程启动以来，重启后清零；百分位是延迟桶的上界，不是精确值。已记录 ${health.labels} 个路由标签`
    + (health.overflow ? `，另有 ${health.overflow} 次请求没能记在自己的标签下。` : '。');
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

// A report's state wears the console's own badge vocabulary: waiting is the
// dashed attention style, accepted the accent, and the two closed states the
// dotted one.
function reportBadge(state) {
  const badge = el('span', REPORT_STATE[state] || state);
  badge.className = 'admin-state';
  badge.dataset.state = state === 'open' ? 'suspended' : state === 'accepted' ? 'active' : 'deleted';
  return badge;
}

function reportCutoff(report) {
  return report.asOf ? report.asOf + (report.tier ? `（${report.tier}）` : '') : '未标注';
}

// The count the overview carries: a number, never a word. A node that does not
// answer it says so instead of showing a zero nobody measured.
function renderReportHint(counts) {
  if (!counts || typeof counts.open !== 'number') {
    $('admin-report-hint').textContent = '这个节点没有报告队列（节点版本较旧）。';
    return;
  }
  $('admin-report-hint').textContent = counts.open ? `有 ${counts.open} 条待处理的报告。` : '没有待处理的报告。';
}

// The queue is its own route, so a node that cannot answer it says so in its
// own panel instead of emptying the console. A failed read leaves the words
// unread and says why; the operator can ask again.
async function refreshReports() {
  let data;
  try {
    data = await call('/api/admin/reports' + (reportFilter === 'all' ? '' : '?status=' + reportFilter));
  } catch (error) {
    if (error.status === 401) throw error;
    reportsLoaded = false;
    reportRows = [];
    $('admin-report-body').hidden = true;
    $('admin-report-hint').textContent = `报告队列读取失败：${error.message}`;
    return null;
  }
  reportsLoaded = true;
  reportRows = data.reports;
  $('admin-report-body').hidden = false;
  renderReports(data);
  renderReportHint(data.counts);
  return data;
}

// The queue as the node states it: counts, the size of the queue, and the
// words of every report in the chosen state. A full backlog is said plainly.
function renderReports(data) {
  const counts = data.counts;
  $('admin-report-metrics').replaceChildren(
    metric(String(counts.open), '待处理'),
    metric(String(counts.accepted), '已采纳'),
    metric(String(counts.rejected), '已拒绝'),
    metric(String(counts.duplicate), '重复'),
  );
  const capacity = data.capacity;
  const parts = [
    `队列里共 ${capacity.stored} 条（上限 ${capacity.max} 条），其中 ${capacity.open} 条待处理（上限 ${capacity.maxOpen} 条）。`,
    '处理只记录结论，不会删除任何一条。',
  ];
  if (capacity.open >= capacity.maxOpen) parts.push('待处理已满：新的报告会收到「队列已满」的答复，旅行者仍可复制内容或提交 GitHub 问题单。');
  if (capacity.stored >= capacity.max) parts.push('队列已满：这个节点不再接收新的报告，直到它扩容或迁移。');
  $('admin-report-capacity').textContent = parts.join('');
  const table = $('admin-report-table');
  if (!data.reports.length) {
    emptyRow(table, reportFilter === 'open' ? '没有待处理的报告。' : '没有符合条件的报告。');
    return;
  }
  table.tBodies[0].replaceChildren(...data.reports.map(report => {
    const row = el('tr');
    row.dataset.id = report.id;
    row.dataset.selected = String(report.id === selectedReport);
    const subject = el('td', report.subject);
    subject.className = 'wrap';
    const note = el('td', report.note || '（未填写）');
    note.className = 'wrap';
    const state = el('td');
    state.append(reportBadge(report.status));
    const view = el('button', '处理');
    view.type = 'button';
    view.className = 'admin-button';
    view.dataset.id = report.id;
    const actions = el('td');
    actions.append(view);
    row.append(el('td', fmtTime(report.receivedAt)), subject, el('td', REPORT_REASON[report.reason] || report.reason),
      el('td', reportCutoff(report)), note, state, actions);
    return row;
  }));
}

function renderReportDetail(report) {
  $('admin-report-summary').textContent = [
    `${report.subject} · ${REPORT_REASON[report.reason] || report.reason}`,
    `收到于 ${fmtTime(report.receivedAt)}`,
    `数据截止：${reportCutoff(report)}`,
    `状态：${REPORT_STATE[report.status] || report.status}`,
    `回执 ${report.id}`,
  ].join(' · ');
  const list = $('admin-report-history');
  if (!report.history.length) {
    list.replaceChildren(el('li', '还没有处理记录。'));
  } else {
    list.replaceChildren(...report.history.map(event => {
      const item = el('li');
      const time = el('time', fmtTime(event.at));
      if (event.at) time.dateTime = event.at;
      item.append(time, el('code', REPORT_STATE[event.status] || event.status), el('span', event.note || '（无说明）'));
      return item;
    }));
  }
  $('admin-report-detail').hidden = false;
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
  renderLinks(overview.node);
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
  $('admin-health').hidden = false;
  try {
    renderHealth(await call('/api/admin/metrics'));
  } catch (error) {
    // The console's own work is done. A health panel that cannot be read says
    // so instead of hiding the failure; a refused token still ends the session.
    if (error.status === 401) throw error;
    $('admin-health-metrics').replaceChildren();
    fill($('admin-routes'), [], '没有可显示的路由。');
    $('admin-backup').textContent = error.status === 404 ? '这个节点没有运行状况接口（节点版本较旧）。'
      : `运行状况读取失败：${error.message}`;
    $('admin-requests').textContent = '';
  }
  $('admin-workspaces').hidden = false;
  // The overview carries the count of the reports waiting. The words behind
  // that count are read only when the operator has asked for them; once read,
  // they are kept current with the rest of the console.
  $('admin-reports').hidden = false;
  if (reportsLoaded) {
    await refreshReports();
  } else {
    renderReportHint(overview.reports);
  }
  const shown = reportRows.find(report => report.id === selectedReport);
  if (shown) {
    renderReportDetail(shown);
  } else {
    selectedReport = null;
    $('admin-report-detail').hidden = true;
  }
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
      if (error.status === 404) throw fail('这个节点没有运营控制台（未配置 AERION_ADMIN_TOKEN 或 AERION_ADMIN_TOKEN_FILE）。', 404);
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

$('admin-report-load').addEventListener('click', () => run(refreshReports));

// A row is opened from the listing the console already holds, so reading one
// report costs the node nothing.
$('admin-report-table').addEventListener('click', event => {
  const button = event.target.closest('button[data-id]');
  if (!button) return;
  const report = reportRows.find(item => item.id === button.dataset.id);
  if (!report) return;
  selectedReport = report.id;
  for (const row of $('admin-report-table').tBodies[0].rows) {
    row.dataset.selected = String(row.dataset.id === selectedReport);
  }
  renderReportDetail(report);
  $('admin-report-detail-title').tabIndex = -1;
  $('admin-report-detail-title').focus();
});

// A decision is a record. The report the node answered with is shown as it now
// stands, the list is read again, and the audit panel shows the operator's own
// action: nothing on the page is left behind the node.
$('admin-report-form').addEventListener('submit', event => {
  event.preventDefault();
  if (!selectedReport) return;
  const status = $('admin-report-status').value;
  const note = $('admin-report-note').value.trim();
  run(async () => {
    const result = await call(`/api/admin/reports/${selectedReport}/resolve`, note ? {status, note} : {status});
    $('admin-report-note').value = '';
    renderReportDetail(result.report);
    await refreshReports();
    renderAudit((await call('/api/admin/audit?limit=100')).events);
    setStatus(`已保存处理：${REPORT_STATE[status]}。报告和它的历史都保留着。`);
  });
});

$('admin-report-filter').addEventListener('change', () => {
  reportFilter = $('admin-report-filter').value;
  selectedReport = null;
  $('admin-report-detail').hidden = true;
  run(refreshReports);
});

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
