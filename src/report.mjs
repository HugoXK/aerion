// The in-app way to say that something the product shows is stale or wrong.
// It builds the report as the traveller types and offers the honest ways out:
// copy it, open it as a pre-filled issue, or — when the page is talking to a
// node — hand the same words to that node's operator. Nothing is sent unless
// the traveller presses that button, and the block says so in words.
import { REPORT_NOTE_LIMIT, REPORT_REASONS, buildReport } from './domain/report.mjs';
import { byId } from './shell/dom.mjs';
import { icon } from './icons.mjs';
import { api } from './workspace-api.mjs';

const node = (tag, text, cls, glyph) => {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  if (cls) element.className = cls;
  if (glyph) element.append(icon(glyph, 'glyph-trail'));
  return element;
};

const announce = message => {
  const line = byId('status');
  if (line) line.textContent = message;
};

// What the node refused, in the product's own words. Anything else is shown as
// the node stated it.
const WHY = {
  report_rate_limited: '提交得太频繁，请稍后再试',
  report_queue_full: '这个节点的报告队列已满',
  report_invalid: '内容不符合节点的要求',
};
// A receipt is shown only when it has the shape the node makes.
const RECEIPT = /^rp_[0-9a-f]{16}$/;

/**
 * The report control for one subject, or for the data in general when no
 * entity is given. The controls are wrapped in labels instead of carrying
 * ids, so two blocks on two pages can never collide on an id.
 */
export function reportBlock({ kind = '', code = '', name = '', asOf = '', tier = '' } = {}) {
  const details = node('details', undefined, 'data-report');
  const reasonLabel = node('label', '问题类型');
  const reason = node('select');
  for (const [value, text, hint] of REPORT_REASONS) {
    const option = node('option', text + ' — ' + hint);
    option.value = value;
    reason.append(option);
  }
  reasonLabel.append(reason);
  const noteLabel = node('label', '说明（可选，' + REPORT_NOTE_LIMIT + ' 字以内）');
  const note = node('textarea');
  note.rows = 3;
  note.maxLength = REPORT_NOTE_LIMIT;
  note.placeholder = '例如：这家公司 2026 年已停航；这个型号的最大座位数应为 156。';
  noteLabel.append(note);
  const preview = node('pre', undefined, 'data-report-preview');
  const open = node('a', '在 GitHub 提交问题单', undefined, 'arrow-up-right');
  open.target = '_blank';
  open.rel = 'noopener noreferrer';
  const copy = node('button', '复制内容', 'secondary');
  copy.type = 'button';
  const actions = node('div', undefined, 'tools');
  actions.append(copy, open);
  const draft = () => buildReport({ kind, code, name, reason: reason.value, note: note.value, asOf, tier });
  // A node with an operator stores the same words the preview shows, and
  // nothing else. The button exists only on such a node, so a static build and
  // a single-user node keep exactly the two ways out they have always had.
  const session = globalThis.window?.aerionSession;
  const onNode = session?.mode === 'workspace' && session.operator === true;
  const submit = node('button', '提交给节点运营方', 'secondary');
  submit.type = 'button';
  // idle → sending → sent: a second click while one is on its way does nothing,
  // and a correction after a submission is a new report.
  let state = 'idle';
  submit.onclick = async () => {
    if (state === 'sending') return;
    state = 'sending';
    submit.disabled = true;
    try {
      const receipt = await api('reports', draft().parts);
      const id = RECEIPT.test(receipt?.report?.id || '') ? receipt.report.id : '';
      state = 'sent';
      submit.textContent = '已提交';
      announce('已提交给节点运营方' + (id ? '，回执 ' + id : '') + '；内容里没有你的飞行记录。');
    } catch (error) {
      state = 'idle';
      submit.disabled = false;
      announce('提交失败：' + (WHY[error.code] || error.message) + '。内容仍然可以复制，或在 GitHub 上打开问题单。');
    }
  };
  if (onNode) actions.append(submit);
  const refresh = () => {
    const report = draft();
    preview.textContent = report.title + '\n\n' + report.body;
    open.href = report.url;
    if (state === 'sent') {
      state = 'idle';
      submit.disabled = false;
      submit.textContent = '提交给节点运营方';
    }
  };
  reason.onchange = refresh;
  note.oninput = refresh;
  copy.onclick = async () => {
    const report = draft();
    try {
      await navigator.clipboard.writeText(report.title + '\n\n' + report.body);
      announce('已复制反馈内容；尚未提交。');
    } catch {
      announce('浏览器拒绝了复制，请手动选中上面的文本。');
    }
  };
  details.append(
    node('summary', '发现数据过时或有误？'),
    node('p', '应用不会自动上传任何内容，也不会带上你的飞行记录。写完后可以复制，或在 GitHub 上打开一条预填的问题单。', 'muted'),
    reasonLabel,
    noteLabel,
    preview,
  );
  if (onNode) details.append(node('p', '这个节点会把你写的内容交给它的运营方；同样不包含任何飞行记录。', 'muted'));
  details.append(actions);
  refresh();
  return details;
}
