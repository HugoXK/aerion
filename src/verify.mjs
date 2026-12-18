// The verification workbench room. It reads persisted change sets from the
// archive and ADR-0027 report JSON the traveller supplies from a local file;
// it never calls the verification engine, never opens a network request and
// never persists on load or navigation. Every decision goes through the
// workbench's pure action functions and the archive's own change-set path.
import { byId as $, sectionFor } from './shell/dom.mjs';
import { formatNumber } from './i18n.mjs';
import {
  EXPERIENCE_LABELS,
  FIELD_LABELS,
  PAGE_SIZE,
  acceptItem,
  buildWorkbench,
  bulkAccept,
  bulkReject,
  editItem,
  rejectItem,
  validateReport
} from './verification-workbench.mjs';

const ARTIFACT_LABELS = Object.freeze({
  image: '图片', barcode: '条码', pdf: 'PDF', text: '文本', audio: '音频', email: '邮件', file: '文件', link: '链接'
});
const CHANGE_STATUS_LABELS = Object.freeze({
  proposed: '待批准', approved: '已批准', rejected: '已拒绝', applied: '已写入', conflicted: '有冲突'
});

const supplied = [];
const pages = new Map();
let loadErrors = [];
let wired = false;

const active = () => Boolean(sectionFor('verify')?.isConnected);
const node = (tag, text, cls) => {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  if (cls) element.className = cls;
  return element;
};
const say = message => {
  const status = $('verify-status');
  if (status) status.textContent = message;
};
const button = (text, run, { disabled = false, title = '' } = {}) => {
  const element = node('button', text, 'secondary');
  element.type = 'button';
  element.disabled = disabled;
  if (title) element.title = title;
  element.addEventListener('click', run);
  return element;
};
const fieldValue = (field, value) => {
  if (!value) return field === 'experience' ? EXPERIENCE_LABELS.unconfirmed : '（空）';
  return field === 'experience' ? (EXPERIENCE_LABELS[value] || value) : value;
};

function outcomeMessage(result) {
  if (result.outcome === 'rejected') return '已记录为不更改；提案保存为已拒绝，档案没有改变。';
  if (result.outcome === 'conflicted') return '决定已保存为冲突，没有写入任何航段：' + ((result.conflicts && result.conflicts[0]?.reason) || '当前档案已变化') + '。';
  if (result.outcome === 'applied') {
    return result.written
      ? '已写入 ' + formatNumber(result.written) + ' 处变更；变更提案与审计已保存。'
      : '决定已保存；这项与当前值相同，没有字段被写入。';
  }
  if (result.outcome === 'noop') return '这个提案没有可写入的变更，档案保持原样。';
  return '决定已记录。';
}

async function perform(build, label) {
  const current = window.aerionState?.() || { flights: [], missions: [] };
  let result;
  try {
    result = build(current);
  } catch (error) {
    say(error?.code === 'mixed_evidence'
      ? '批量决定只适用于证据类型完全相同的项目。'
      : '无法记录这项决定：' + error.message);
    return;
  }
  if (result.outcome === 'duplicate') {
    say('这项决定已经记录过，档案没有变化。');
    return;
  }
  if (!result.state || result.state === current) {
    say('没有需要保存的决定。');
    return;
  }
  if (typeof window.aerionPersist !== 'function') {
    say('当前环境无法保存档案；决定没有写入。');
    return;
  }
  try {
    const saved = await window.aerionPersist(result.state);
    if (!saved) return;
    render();
    say(label ? label(result) : outcomeMessage(result));
  } catch (error) {
    say('无法保存核验决定：' + error.message);
    render();
  }
}

function renderEvidence(item) {
  const list = node('ul', undefined, 'verify-evidence');
  if (!item.evidence.length) {
    list.append(node('li', '这份核验没有附带证据条目；决定仍会记录为你的手动选择。', 'muted'));
    return list;
  }
  for (const entry of item.evidence) {
    const line = node('li');
    line.append(node('strong', (ARTIFACT_LABELS[entry.kind] || entry.kind) + ' · ' + (entry.origin || entry.id)));
    if (entry.excerpt) line.append(node('p', entry.excerpt, 'muted'));
    const digest = entry.contentSha256 ? ' · SHA-256 ' + entry.contentSha256.slice(0, 16) + '…' : '';
    line.append(node('p', '证据 ID：' + entry.id + digest, 'muted'));
    list.append(line);
  }
  return list;
}

function renderItem(item) {
  const li = node('li', undefined, 'verify-item');
  li.dataset.kind = item.kind;
  li.dataset.leg = item.legId;
  li.dataset.field = item.field;
  const leg = item.leg;
  const label = [
    leg.date || '日期未知',
    leg.flightNumber || '无航班号',
    (leg.from || '?') + ' → ' + (leg.to || '?')
  ].join(' · ');
  const head = node('div', undefined, 'verify-item-head');
  head.append(node('strong', label), node('span', item.label, 'badge'));
  li.append(head);
  li.append(node('p',
    '字段：' + (FIELD_LABELS[item.field] || item.field)
    + ' · 当前：' + fieldValue(item.field, item.current)
    + ' · 引擎建议：' + (item.suggested == null ? '没有可用建议' : fieldValue(item.field, item.suggested)),
    'verify-values'));
  if (item.basis) li.append(node('p', item.basis, 'muted'));
  li.append(renderEvidence(item));

  const controls = node('div', undefined, 'verify-actions');
  const inputId = 'verify-input-' + item.kind + '-' + item.legId;
  const labelNode = node('label', (FIELD_LABELS[item.field] || item.field) + ' 新值');
  labelNode.htmlFor = inputId;
  const input = node('input');
  input.type = 'text';
  input.id = inputId;
  input.maxLength = 500;
  input.value = item.suggested ?? item.current ?? '';
  labelNode.append(input);
  const accept = button('采纳建议', () => perform(
    state => acceptItem(state, item, { airports: window.aerionAirports })), {
    disabled: item.suggested == null,
    title: item.suggested == null ? '没有可采纳的建议值。' : ''
  });
  const edit = button('保存修改', () => perform(
    state => editItem(state, item, input.value, { airports: window.aerionAirports })));
  const reject = button('不更改', () => perform(
    state => rejectItem(state, item)));
  controls.append(labelNode, accept, edit, reject);
  li.append(controls);
  return li;
}

function renderGroup(group) {
  const section = node('section', undefined, 'verify-group');
  section.dataset.kind = group.id;
  const head = node('div', undefined, 'verify-group-head');
  head.append(node('h3', group.label), node('span', formatNumber(group.items.length) + ' 项', 'badge'));
  section.append(head, node('p', group.hint, 'muted'));
  if (!group.items.length) {
    section.append(node('p', '这一类没有待审阅的项目。', 'muted'));
    return section;
  }
  if (group.bulkKind) {
    const kindLabel = ARTIFACT_LABELS[group.bulkKind] || group.bulkKind;
    const bar = node('div', undefined, 'verify-bulk');
    bar.append(node('p', '整组证据类型相同（' + kindLabel + '），可以批量决定。', 'muted'));
    bar.append(button(
      '批量采纳本组（' + formatNumber(group.items.length) + ' 项）',
      () => perform(state => bulkAccept(state, group.items, { airports: window.aerionAirports })),
      {
        disabled: !group.canBulkAccept,
        title: group.canBulkAccept ? '' : '有项目没有可采纳的建议值，请逐项处理。'
      }));
    bar.append(button(
      '批量不更改本组（' + formatNumber(group.items.length) + ' 项）',
      () => perform(state => bulkReject(state, group.items))));
    section.append(bar);
  } else if (group.items.some(item => item.evidenceKind)) {
    section.append(node('p', '本组证据类型不完全相同，不能批量处理；请逐项决定。', 'muted'));
  }

  const pageCount = Math.max(1, Math.ceil(group.items.length / PAGE_SIZE));
  const page = Math.min(Math.max(1, pages.get(group.id) || 1), pageCount);
  pages.set(group.id, page);
  const start = (page - 1) * PAGE_SIZE;
  const list = node('ul', undefined, 'verify-items');
  for (const item of group.items.slice(start, start + PAGE_SIZE)) list.append(renderItem(item));
  section.append(list);
  if (pageCount > 1) {
    const pager = node('div', undefined, 'verify-pager');
    pager.append(
      button('上一页', () => { pages.set(group.id, page - 1); render(); }, { disabled: page <= 1 }),
      node('span', '第 ' + page + ' / ' + formatNumber(pageCount) + ' 页 · 共 ' + formatNumber(group.items.length) + ' 项'),
      button('下一页', () => { pages.set(group.id, page + 1); render(); }, { disabled: page >= pageCount }));
    section.append(pager);
  }
  return section;
}

function renderDecisions(decisions) {
  const list = $('verify-decisions');
  if (!list) return;
  if (!decisions.length) {
    list.replaceChildren(node('li', '还没有保存过核验决定。', 'muted'));
    return;
  }
  list.replaceChildren(...decisions.map(set => {
    const item = node('li', undefined, 'change-set');
    item.dataset.changeStatus = set.status;
    item.append(
      node('strong', (CHANGE_STATUS_LABELS[set.status] || set.status) + ' · ' + formatNumber((set.items || []).length) + ' 项'),
      node('p', (set.source?.ref || '') + ' · ' + (set.createdAt || ''), 'muted'));
    for (const row of (set.items || []).slice(0, 5)) {
      const fields = (row.changes || [])
        .map(change => (FIELD_LABELS[change.field] || change.field) + ' → ' + (change.to ?? ''))
        .join('、');
      item.append(node('p',
        (row.legId || '—') + ' · ' + fields + ' · 证据 ' + formatNumber((row.evidenceIds || []).length) + ' 条 · 基线修订 ' + (row.base ?? '—'),
        'muted'));
    }
    return item;
  }));
}

function render() {
  const root = $('verify-workbench');
  if (!root) return;
  const state = window.aerionState?.() || { flights: [], missions: [] };
  const result = buildWorkbench(state, supplied);
  const summary = $('verify-summary');
  if (summary) {
    summary.textContent = formatNumber((state.flights || []).length) + ' 段航程 · '
      + formatNumber(result.total) + ' 项待核验 · ' + formatNumber(result.reports) + ' 份核验报告 · '
      + '只读，未写入任何记录';
    summary.dataset.ready = 'true';
  }
  const errors = [...loadErrors, ...result.reportErrors.map(entry => (entry.subject ? '航段 ' + entry.subject + '：' : '') + entry.message)];
  const errorBox = $('verify-errors');
  if (errorBox) errorBox.textContent = errors.length ? errors.join(' ') : '';
  const groups = $('verify-groups');
  if (groups) groups.replaceChildren(...result.groups.map(renderGroup));
  renderDecisions(result.decisions);
}

async function handleFiles(fileList) {
  const reports = [];
  const errors = [];
  for (const file of fileList) {
    try {
      if (file.size > 5 * 1024 * 1024) throw new Error('文件超过 5 MB');
      const parsed = JSON.parse(await file.text());
      const list = Array.isArray(parsed) ? parsed : [parsed];
      if (!list.length) throw new Error('报告文件是空数组');
      for (const report of list) {
        validateReport(report);
        reports.push(report);
      }
    } catch (error) {
      errors.push(file.name + '：' + error.message);
    }
  }
  const fresh = reports.filter(report => {
    const signature = JSON.stringify(report);
    if (supplied.some(existing => JSON.stringify(existing) === signature)) return false;
    supplied.push(report);
    return true;
  });
  loadErrors = errors;
  if (fresh.length) say('已载入 ' + formatNumber(fresh.length) + ' 份核验报告；尚未写入任何记录。');
  else if (reports.length) say('这些核验报告已经载入过，没有重复添加。');
  else say('没有载入核验报告：' + (errors[0] || '文件为空'));
  render();
}

function wire() {
  const file = $('verify-report-file');
  file?.addEventListener('change', async event => {
    const files = [...(event.target.files || [])];
    event.target.value = '';
    await handleFiles(files);
  });
  $('verify-clear-reports')?.addEventListener('click', () => {
    supplied.length = 0;
    pages.clear();
    loadErrors = [];
    say('已清空载入的核验报告；档案没有改变。');
    render();
  });
  window.addEventListener('aerion-change', () => { if (active()) render(); });
}

export function mountVerify() {
  if (!wired) {
    wire();
    wired = true;
  }
  render();
}
