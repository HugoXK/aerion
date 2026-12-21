import { locale, t } from './messages.mjs';
import { TEXT_MAX_CHARS } from './selection.mjs';

const say = (zh, en) => locale === 'en' ? en : zh;
function node(tag, text, cls) {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  if (cls) element.className = cls;
  return element;
}
function action(label, run) {
  const b = node('button', label);
  b.type = 'button';
  b.onclick = run;
  return b;
}

function diagnostic(text) {
  if (locale !== 'en') return text;
  const known = {
    '日期有多种读法，请在预览里选择。': 'Choose a date below.',
    '没有识别到日期。': 'Departure date missing.',
    '出发地有多个候选，请在预览里选择。': 'Choose a departure airport.',
    '没有识别到出发机场。': 'Departure airport missing.',
    '到达地有多个候选，请在预览里选择。': 'Choose an arrival airport.',
    '没有识别到到达机场。': 'Arrival airport missing.',
    '出发与到达是同一个机场。': 'Departure and arrival are the same airport.',
    '识别到多段航线：请拆成一行一段。': 'Split this itinerary into one leg per line.',
    '出发与到达的顺序按文字出现的顺序填写，请确认。': 'Check airport order inferred from the text.',
  };
  if (known[text]) return known[text];
  if (/^第 .*段.*未生成草稿/.test(text)) return 'No flight identified in this segment. No draft created.';
  if (/^只识别到一个地点/.test(text)) return 'Only one place found. Enter both airports.';
  if (/^地点 .*不在机场目录中/.test(text)) return 'Location missing from the airport catalogue.';
  if (/^与第 .*没有提议/.test(text)) return 'Possible duplicate route on the same day. Confirm the flight number.';
  return text;
}

// Only the domain's redacted excerpts and normalized fields reach this view.
export function renderSegments(preview, choose) {
  const { parsed, plan } = preview;
  const root = node('div', undefined, 'capture-review');
  const labels = {
    date: say('日期', 'Date'), from: say('出发', 'From'), to: say('到达', 'To'),
    marketingCarrier: say('营销航司', 'Marketing carrier'), flightNumber: say('航班号', 'Flight'),
    operatingCarrier: say('承运航司', 'Operator'), aircraftPlanned: say('计划机型', 'Planned type'),
    aircraftActual: say('实际机型', 'Actual type'), departureTime: say('出发时间', 'Departure'),
    arrivalDate: say('到达日期', 'Arrival date'), arrivalTime: say('到达时间', 'Arrival'),
    cabin: say('舱位', 'Cabin'), seat: say('座位', 'Seat'), registration: say('注册号', 'Registration'),
    bookingClass: say('订座舱位', 'Booking class'), proposedStatus: say('建议状态', 'Proposed status'),
  };
  const metrics = node('div', undefined, 'review-counts');
  for (const [label, count] of [
    [say('拟变更', 'Changes'), plan.items.length], [say('待补全', 'Incomplete'), plan.needsInput],
    [say('重复', 'Duplicates'), plan.duplicates], [say('冲突', 'Conflicts'), plan.conflicts.length],
    [say('已脱敏', 'Redactions'), plan.redactions.length],
  ]) metrics.append(node('span', label + ' · ' + count));
  root.append(metrics);
  for (const [i, seg] of parsed.segments.entries()) {
    const card = node('section', undefined, 'section');
    const status = seg.status === 'ready' ? say('可复核', 'Ready for review') : say('待补全', 'Incomplete');
    card.append(node('h3', (locale === 'en' ? 'Leg ' + seg.index : '第 ' + seg.index + ' 段') + ' · ' + status),
      node('p', seg.text, 'source-excerpt'));
    const fields = node('dl');
    for (const [key, value] of Object.entries(seg.fields)) {
      fields.append(node('dt', labels[key] || key), node('dd', key === 'proposedStatus'
        ? ({ unknown: say('待确认', 'Unconfirmed'), scheduled: say('计划', 'Scheduled'),
          cancelled: say('已取消', 'Cancelled'), flown: say('已飞', 'Flown'), diverted: say('备降', 'Diverted') }[value] || value)
        : String(value)));
    }
    card.append(fields);
    const spans = (seg.spans || []).filter(span => span.quote);
    if (spans.length) {
      const details = node('details');
      details.append(node('summary', say('核对字段来源', 'Check sources')));
      for (const span of spans) {
        const line = node('p');
        line.append(node('strong', labels[span.field] || span.field), node('q', span.quote));
        details.append(line);
      }
      card.append(details);
    }
    for (const key of ['date', 'from', 'to']) {
      for (const value of seg.choices?.[key] || []) {
        const pick = action(labels[key] + ' · ' + value, () => choose(i, key, value));
        pick.disabled = !choose;
        pick.setAttribute('aria-pressed', String(seg.fields[key] === value));
        card.append(pick);
      }
    }
    for (const message of [...(seg.problems || []), ...(seg.warnings || [])])
      card.append(node('p', diagnostic(message), 'muted'));
    root.append(card);
  }
  for (const warning of parsed.warnings || []) root.append(node('p', diagnostic(warning)));
  for (const conflict of plan.conflicts) {
    root.append(node('p', say('冲突字段', 'Conflict') + ' · ' + (labels[conflict.column] || conflict.column) +
      ' · ' + say('档案 ', 'Archive ') + conflict.existingValue + ' / ' + say('本次 ', 'Incoming ') + conflict.incomingValue));
  }
  for (const invalid of plan.invalid) root.append(node('p', invalid.error || invalid.code));
  if (plan.pendingUnknown) root.append(node('p', say('批准后仍须确认乘坐才计入收藏和护照。',
    'Confirm the journey after approval to count it in collections and your passport.')));
  if (plan.needsInput) root.append(node('p', say('资料不全的航段只存为草稿。', 'Incomplete legs are saved as drafts only.')));
  return root;
}

// The sheet owns its textarea. The parent owns its short-lived draft, so a
// locale refresh can remount it without copying text to storage or history.
export function openReview({ archive, draft, owner, scope, closeDraft, transfer, writable }) {
  const dialog = node('dialog', undefined, 'capture-sheet');
  dialog.setAttribute('aria-label', t('航空记忆录入'));
  const input = node('textarea');
  input.rows = 5;
  input.maxLength = TEXT_MAX_CHARS;
  input.setAttribute('aria-label', t('待解析行程'));
  input.placeholder = t('粘贴航班行程、订票邮件文本或航空记忆');
  input.value = draft.text;
  const notice = node('p');
  notice.setAttribute('role', 'status');
  const results = node('div');
  const more = node('a', t('录入与复核'));
  more.href = '#/capture';
  more.onclick = event => {
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    if (valid() && !draft.saved && !draft.saving) transfer(draft);
  };
  const cancel = action(say('取消', 'Cancel'), () => dismiss());
  const bar = node('div', undefined, 'action-row');
  const valid = () => dialog.open && !scope.signal.aborted && !owner.disposed &&
    (!draft.record || (draft.record === owner.current && draft.generation === owner.generation));
  function dismiss() {
    if (draft.saving) return;
    closeDraft();
    dispose();
  }
  dialog.oncancel = e => { e.preventDefault(); dismiss(); };
  const check = action(t('解析预览'), async () => {
    if (!valid() || !writable() || !draft.text.trim()) return;
    check.disabled = true;
    const version = ++draft.version;
    try {
      const preview = await archive.parse(draft.text, () => valid() && version === draft.version);
      if (!valid()) return;
      draft.preview = preview;
      draw();
      results.focus();
    } catch (error) {
      if (valid() && version === draft.version) notice.textContent = error.message;
    } finally {
      if (valid()) check.disabled = !draft.text.trim() || draft.saving;
    }
  });
  const save = action(t('保存草稿与待审批提案'), async () => {
    const reviewed = draft.preview;
    if (!valid() || !reviewed || !writable() || draft.saving) return;
    draft.saving = true;
    input.disabled = check.disabled = save.disabled = cancel.disabled = true;
    more.hidden = true;
    results.inert = true;
    notice.textContent = say('正在保存…', 'Saving…');
    try {
      const result = await archive.file(reviewed.epoch, reviewed);
      if (!valid()) return;
      draft.preview = null;
      draft.text = input.value = '';
      draft.saved = result.outcome;
      if (draft.record) {
        draft.record = null;
        owner.clear();
      }
      draw();
    } catch (error) {
      if (valid()) notice.textContent = error.message;
    } finally {
      draft.saving = false;
      if (valid()) {
        results.inert = more.hidden = false;
        input.disabled = check.disabled = save.disabled = cancel.disabled = false;
        if (draft.saved) more.focus();
      }
    }
  });
  function draw() {
    const preview = draft.preview;
    results.replaceChildren();
    save.hidden = !preview || !preview.plan.drafts.length;
    check.hidden = !!preview;
    if (preview && !preview.plan.drafts.length) {
      notice.textContent = say('未识别出航段，请检查日期和机场。', 'No legs found. Check dates and airports.');
      return;
    }
    check.disabled = !draft.text.trim();
    if (draft.saved) {
      input.hidden = check.hidden = true;
      cancel.textContent = say('关闭', 'Close');
      notice.textContent = draft.saved === 'proposed' ? say('草稿已保存，提案待审批。航班尚未写入。', 'Draft saved. Proposal pending approval. No flights added.')
        : draft.saved === 'duplicate' ? say('已有相同提案，未重复提交。', 'Matching proposal already exists.')
        : say('已保存草稿，没有可提交的变更。', 'Draft saved. No changes to propose.');
      return;
    }
    notice.textContent = preview ? say('以下为脱敏预览，尚未保存。', 'Redacted preview. Nothing saved yet.')
      : say('请核对原文。预览不会保存或提交研究。', 'Check the source text. Preview does not save or start research.');
    if (preview) results.append(renderSegments(preview, (i, key, value) => {
      if (!valid() || archive.preview !== preview || !writable()) return;
      archive.choose(i, key, value);
      draft.preview = archive.preview;
      draw();
      results.focus();
    }));
  }
  input.oninput = () => {
    draft.version++;
    draft.text = input.value;
    draft.preview = null;
    archive.clearPreview();
    draw();
  };
  input.onpaste = event => {
    const text = event.clipboardData?.getData('text/plain');
    if (text && text.length + input.value.length - (input.selectionEnd - input.selectionStart) > input.maxLength) {
      event.preventDefault();
      notice.textContent = say('超过 20,000 字符，原文未替换。请分批粘贴。', 'Over 20,000 characters. Paste in smaller batches.');
    }
  };
  results.tabIndex = -1;
  bar.append(check, save, more, cancel);
  dialog.append(node('h2', t('航空记忆录入')), input, notice, results, bar);
  document.body.append(dialog);
  function dispose() {
    scope.signal.removeEventListener('abort', dispose);
    input.value = '';
    dialog.close();
    dialog.remove();
  }
  scope.signal.addEventListener('abort', dispose, { once: true });
  if (draft.blocked) {
    input.hidden = check.hidden = save.hidden = true;
    notice.textContent = say('录入页还有未完成的行程。请先完成或清除，再导入新的文本。',
      'An itinerary is still open in Capture. Finish or clear it before importing new text.');
    more.onclick = null;
    dialog.showModal();
    more.focus();
    return;
  }
  draw();
  dialog.showModal();
  if (draft.saved) more.focus();
  else input.focus();
}
