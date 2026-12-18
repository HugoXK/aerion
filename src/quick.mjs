// Quick entry and the landing of a Web Share Target. Both are loaded on
// demand: a first visit does not wait for this module and the first-visit
// bundle does not carry it.
//
// The sheet is a second front door to the form that already exists, never a
// second parser or a second save: it shows four fields, copies them into the
// full form and hands the save to the same `saveFlight` the full form runs, so
// the record it writes is the record the full form would write. The share
// landing puts words another app handed to this one into the paste channel,
// where they are masked and parsed on this device; nothing is written until
// the traveller files the proposal.
import { attachEntityInputs, editing, formHasUnsavedContent, parseIngest, resetIngest, saveFlight, status, todayISO } from './app.mjs';
// The full form lives in the ledger's section, which is detached whenever another
// page is on screen; this `byId` resolves an id in a detached section too.
import { byId } from './shell/dom.mjs';

const FIELDS = ['date', 'number', 'from', 'to'];
const CSS = `#quick{width:min(92vw,420px);max-height:92vh;overflow:auto;border:1px solid var(--color-line);border-radius:var(--radius-lg);background:var(--surface-panel);color:var(--color-ink);padding:16px}
#quick::backdrop{background:rgba(0,0,0,.45)}
#quick h2{margin:0 0 12px;font:600 var(--text-lg-size)/1.2 var(--font-body)}
#quick .tools{margin:12px 0}`;

const element = (tag, text, className) => {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
};
const field = (label, name, attributes) => {
  const wrap = element('div', undefined, 'field');
  const input = element('input');
  input.name = name;
  for (const [key, value] of Object.entries(attributes)) input.setAttribute(key, value);
  const caption = element('label', label);
  caption.append(input);
  wrap.append(caption);
  return wrap;
};

// A leg being edited is a leg the traveller is in the middle of: saving another
// one over it would replace it. Anything else the traveller typed into the full
// form is theirs too, and the sheet says so rather than saving over it.
const STALE = '完整表单里有未保存的内容：请先在完整表单里保存或清空。';
const blocked = () => {
  if (window.aerionRole === 'viewer') return '只读成员不能记录飞行。';
  if (window.aerionOffline === true) return '离线只读：恢复连接后才能保存。';
  if (editing) return '正在编辑一段飞行：请先保存或取消编辑。';
  return '';
};

let sheet = null;

function build() {
  if (sheet) return sheet;
  const style = element('style', CSS);
  document.head.append(style);
  const dialog = element('dialog');
  dialog.id = 'quick';
  const form = element('form');
  const title = element('h2', '快速记录');
  title.id = 'quick-title';
  dialog.setAttribute('aria-labelledby', title.id);
  const row = element('div', undefined, 'field-row');
  row.append(
    field('出发机场', 'from', {'data-entity': 'airport', maxlength: '40', required: '', placeholder: 'PVG'}),
    field('到达机场', 'to', {'data-entity': 'airport', maxlength: '40', required: '', placeholder: 'PEK'}),
  );
  const tools = element('div', undefined, 'tools');
  const save = element('button', '保存飞行', 'save');
  save.type = 'submit';
  const full = element('button', '完整表单', 'secondary');
  full.type = 'button';
  full.onclick = () => { dialog.close(); location.hash = '#/add'; };
  const cancel = element('button', '取消', 'secondary');
  cancel.type = 'button';
  cancel.onclick = () => dialog.close();
  tools.append(save, full, cancel);
  const message = element('p', '', 'muted');
  message.id = 'quick-status';
  message.setAttribute('role', 'status');
  const stale = element('p', STALE, 'muted');
  stale.id = 'quick-stale';
  stale.hidden = true;
  form.append(
    title,
    field('日期', 'date', {type: 'date', required: ''}),
    field('航班号', 'number', {placeholder: 'MU589', maxlength: '12'}),
    row,
    stale,
    tools,
    message,
    element('p', '其余字段在完整表单补充；这里保存的记录与完整表单保存的记录相同。', 'muted'),
  );
  dialog.append(form);
  document.body.append(dialog);
  // The airport fields become the same comboboxes the full form uses.
  attachEntityInputs();

  const pristine = () => { byId('flight-form').reset(); byId('flight-form').elements.status.value = 'flown'; };
  form.addEventListener('submit', async event => {
    event.preventDefault();
    message.textContent = '';
    if (formHasUnsavedContent()) { message.textContent = STALE; return; }
    const target = byId('flight-form');
    for (const name of FIELDS) target.elements[name].value = form.elements[name].value;
    // The sheet states no status of its own: a leg dated today or earlier is
    // flown, a later one is planned — what the full form derives from its date.
    target.elements.status.value = form.elements.date.value <= todayISO() ? 'flown' : 'scheduled';
    try {
      if (await saveFlight(target)) { dialog.close(); return; }
      pristine();
      message.textContent = '没有保存：原因见页面底部的提示。';
    } catch (error) {
      pristine();
      message.textContent = error.message;
    }
  });
  sheet = {dialog, form, message, stale, save};
  return sheet;
}

export function openQuick() {
  const reason = blocked();
  if (reason) { status(reason); return; }
  const {dialog, form, message, stale, save} = build();
  form.reset();
  message.textContent = '';
  form.elements.date.value = todayISO();
  // Content the traveller typed into the full form is never saved over: the
  // sheet opens, says so, and hands them the full form.
  const unsaved = formHasUnsavedContent();
  stale.hidden = !unsaved;
  save.disabled = unsaved;
  dialog.showModal();
  form.elements.number.focus();
}

/**
 * The page was opened by a share target: the worker answered the POST with
 * this shell and the shared words already in the paste box. The address bar
 * goes back to the product's own URL, the paste panel opens, and the words are
 * parsed here — masked first, written to nothing.
 */
export async function receiveShare() {
  const box = byId('ingest-text');
  const lost = document.documentElement.dataset.share === 'lost';
  const text = box.value.trim();
  if (location.hash !== '#/logbook') location.hash = '#/logbook';
  history.replaceState(null, '', (location.pathname.replace(/\/share$/, '') || '/') + '#/logbook');
  if (window.aerionRole === 'viewer') {
    resetIngest();
    status('只读成员不能提交提案：分享的文字没有进入档案。');
    return;
  }
  byId('ingest').open = true;
  if (lost || !text) {
    status('分享的文字没有送达：请在粘贴框里重试。');
    return;
  }
  await parseIngest();
  status('已从其他应用收到文字：已在本机解析并遮蔽，尚未写入任何航段。');
}
