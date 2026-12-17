// The in-app way to say that something the product shows is stale or wrong.
// It builds the report as the traveller types and offers the two honest ways
// out — copy it, or open it as a pre-filled issue. Nothing is sent from the
// page, and the block says so in words.
import { REPORT_NOTE_LIMIT, REPORT_REASONS, buildReport } from './domain/report.mjs';
import { byId } from './shell/dom.mjs';
import { icon } from './icons.mjs';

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
  const refresh = () => {
    const report = draft();
    preview.textContent = report.title + '\n\n' + report.body;
    open.href = report.url;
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
    actions,
  );
  refresh();
  return details;
}
