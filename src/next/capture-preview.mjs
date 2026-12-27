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
function freeze(value) {
  Object.freeze(value);
  return value;
}

function diagnostic(text, en = locale === 'en') {
  if (!en) return text;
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

// Every sentence the review shows, in both interface languages. Production
// reads the locale once per mount; a host or a test may pass its own table.
export function previewStrings() {
  const en = locale === 'en';
  const pick = (zh, english) => (en ? english : zh);
  // The controller reports in English whatever the interface language.
  const errors = en ? {} : {
    'An archive operation is in progress.': '档案操作正在进行，请稍候。',
    'Archive is not available.': '档案尚未载入。',
    'Read-only or signed out.': '当前为只读或未登录。',
    'Archive changed; parse again.': '档案已变化，请重新预览。',
    'Preview expired.': '预览已过期，请重新预览。',
    'Invalid candidate.': '无效的候选项。',
    'Archive changed; review again.': '档案已变化，请重新预览后再保存。',
    'Session or archive changed.': '会话或档案已变化。',
    'Session changed after saving.': '保存后会话已变化。',
    'Session changed.': '会话已变化。',
  };
  const unconfirmed = 'Save not confirmed. Reload the archive before retrying. ';
  return freeze({
    leg: (index) => (en ? 'Leg ' + index : '第 ' + index + ' 段'),
    ready: pick('可复核', 'Ready for review'),
    incomplete: pick('待补全', 'Incomplete'),
    changes: pick('拟变更', 'Changes'),
    duplicates: pick('重复', 'Duplicates'),
    conflicts: pick('冲突', 'Conflicts'),
    redactions: pick('已脱敏', 'Redactions'),
    checkSources: pick('核对字段来源', 'Check sources'),
    conflict: pick('冲突字段', 'Conflict'),
    archive: pick('档案 ', 'Archive '),
    incoming: pick('本次 ', 'Incoming '),
    confirmAfterApproval: pick('批准后仍须确认乘坐才计入收藏和护照。',
      'Confirm the journey after approval to count it in collections and your passport.'),
    incompleteSaved: pick('资料不全的航段只存为草稿。', 'Incomplete legs are saved as drafts only.'),
    fields: freeze({
      date: pick('日期', 'Date'), from: pick('出发', 'From'), to: pick('到达', 'To'),
      marketingCarrier: pick('营销航司', 'Marketing carrier'), flightNumber: pick('航班号', 'Flight'),
      operatingCarrier: pick('承运航司', 'Operator'), aircraftPlanned: pick('计划机型', 'Planned type'),
      aircraftActual: pick('实际机型', 'Actual type'), departureTime: pick('出发时间', 'Departure'),
      arrivalDate: pick('到达日期', 'Arrival date'), arrivalTime: pick('到达时间', 'Arrival'),
      cabin: pick('舱位', 'Cabin'), seat: pick('座位', 'Seat'), registration: pick('注册号', 'Registration'),
      bookingClass: pick('订座舱位', 'Booking class'), proposedStatus: pick('建议状态', 'Proposed status'),
    }),
    proposedStatus: freeze({
      unknown: pick('待确认', 'Unconfirmed'), scheduled: pick('计划', 'Scheduled'),
      cancelled: pick('已取消', 'Cancelled'), flown: pick('已飞', 'Flown'), diverted: pick('备降', 'Diverted'),
    }),
    diagnostic: (text) => diagnostic(text, en),
    error(error) {
      const message = String(error?.message ?? error ?? 'Unknown');
      if (en) return message;
      if (message.startsWith(unconfirmed)) return '未能确认保存。请先重新载入档案再重试。' + message.slice(unconfirmed.length);
      return errors[message] || message;
    },
    // Actions and statuses of the shared review.
    previewAction: pick('解析预览', 'Preview'),
    saveAction: pick('保存草稿与待审批提案', 'Save drafts and propose changes'),
    clearAction: pick('清除预览', 'Clear preview'),
    openApprovals: pick('打开审批', 'Open approvals'),
    more: t('录入与复核'),
    checkSource: pick('请核对原文。预览不会保存或提交研究。', 'Check the source text. Preview does not save or start research.'),
    previewStatus: pick('以下为脱敏预览，尚未保存。', 'Redacted preview. Nothing saved yet.'),
    noLegs: pick('未识别出航段，请检查日期和机场。', 'No legs found. Check dates and airports.'),
    saving: pick('正在保存…', 'Saving…'),
    saved: {
      proposed: pick('草稿已保存，提案待审批。航班尚未写入。', 'Draft saved. Proposal pending approval. No flights added.'),
      duplicate: pick('已有相同提案，未重复提交。', 'Matching proposal already exists.'),
      nothing_to_propose: pick('已保存草稿，没有可提交的变更。', 'Draft saved. No changes to propose.'),
      unknown: pick('保存结果未知。请重新载入档案并核对；没有自动重试。', 'Save outcome Unknown. Reload the archive and check; nothing was retried.'),
    },
    savedOther: (outcome) => pick('档案返回了未识别的结果：', 'The archive returned an unrecognised result: ') + outcome,
    // The home disclosure.
    disclosureLabel: pick('粘贴或载入行程文字', 'Paste or load itinerary text'),
    inputLabel: t('待解析行程'),
    placeholder: t('粘贴航班行程、订票邮件文本或航空记忆'),
    hint: pick('预览和保存只针对上面的行程文字，不会提交研究问题。',
      'Preview and save apply only to the itinerary text above. They do not start research.'),
    cancel: pick('取消', 'Cancel'),
    close: pick('关闭', 'Close'),
    pasteTooLong: pick('超过 20,000 字符，原文未替换。请分批粘贴。', 'Over 20,000 characters. Paste in smaller batches.'),
    tooLongDocument: pick('文本超过 20,000 字符，未载入。请拆分文件后重试。', 'Over 20,000 characters. Nothing was loaded. Split the file and try again.'),
    notTextDocument: pick('只能载入 UTF-8 文本文件。', 'Only a UTF-8 text document can be loaded.'),
    sourceNote: (name) => pick('来源 · ' + name + ' · UTF-8 文本（本机读取）', 'Source · ' + name + ' · UTF-8 text (read on this device)'),
  });
}

// A frozen, display-ready copy of a preview. The view reads this and nothing
// else: no archive, no live draft, and only the domain's redacted excerpts.
export function previewModel(preview, strings = previewStrings()) {
  const { parsed, plan } = preview;
  const { fields, proposedStatus } = strings;
  const label = (key) => fields[key] || key;
  const shown = ([key, value]) => key === 'proposedStatus'
    ? (proposedStatus[value] || String(value))
    : String(value);
  const legs = (parsed.segments || []).map((seg, index) => freeze({
    title: strings.leg(seg.index) + ' · ' + (seg.status === 'ready' ? strings.ready : strings.incomplete),
    excerpt: String(seg.text ?? ''),
    fields: freeze(Object.entries(seg.fields || {}).map(([key, value]) => freeze({ label: label(key), value: shown([key, value]) }))),
    sources: freeze((seg.spans || []).filter((span) => span.quote).map((span) => freeze({
      label: label(span.field), quote: String(span.quote) }))),
    choices: freeze(['date', 'from', 'to'].flatMap((key) => (seg.choices?.[key] || []).map((value) => freeze({
      key: 'choice:' + index + ':' + key + ':' + value,
      label: label(key) + ' · ' + value,
      pressed: seg.fields?.[key] === value,
    })))),
    messages: freeze([...(seg.problems || []), ...(seg.warnings || [])].map((message) => strings.diagnostic(message))),
  }));
  return freeze({
    counts: freeze([
      freeze({ label: strings.changes, count: plan.items.length }),
      freeze({ label: strings.incomplete, count: plan.needsInput }),
      freeze({ label: strings.duplicates, count: plan.duplicates }),
      freeze({ label: strings.conflicts, count: plan.conflicts.length }),
      freeze({ label: strings.redactions, count: plan.redactions.length }),
    ]),
    legs,
    warnings: freeze((parsed.warnings || []).map((message) => strings.diagnostic(message))),
    conflicts: freeze(plan.conflicts.map((row) => freeze({
      text: strings.conflict + ' · ' + label(row.column) + ' · ' + strings.archive + row.existingValue +
        ' / ' + strings.incoming + row.incomingValue,
    }))),
    invalid: freeze(plan.invalid.map((row) => freeze({ text: row.error || row.code }))),
    pendingUnknown: !!plan.pendingUnknown,
    needsInput: !!plan.needsInput,
    drafts: plan.drafts.length,
    checkSources: strings.checkSources,
    confirmAfterApproval: strings.confirmAfterApproval,
    incompleteSaved: strings.incompleteSaved,
  });
}

function register(focusables, element, key) {
  if (!focusables) return element;
  element.setAttribute('data-focus', key);
  focusables.set(key, element);
  return element;
}

export function renderModel(model, choose, focusables = null) {
  const root = node('div', undefined, 'capture-review');
  const metrics = node('div', undefined, 'review-counts');
  for (const { label, count } of model.counts) metrics.append(node('span', label + ' · ' + count));
  root.append(metrics);
  for (const leg of model.legs) {
    const card = node('section', undefined, 'section');
    card.append(node('h3', leg.title), node('p', leg.excerpt, 'source-excerpt'));
    const fields = node('dl');
    for (const { label, value } of leg.fields) fields.append(node('dt', label), node('dd', value));
    card.append(fields);
    if (leg.sources.length) {
      const details = node('details');
      details.append(node('summary', model.checkSources));
      for (const { label, quote } of leg.sources) {
        const line = node('p');
        line.append(node('strong', label), node('q', quote));
        details.append(line);
      }
      card.append(details);
    }
    for (const { key, label, pressed } of leg.choices) {
      const pick = action(label, () => choose(key, pressed));
      pick.disabled = !choose;
      pick.setAttribute('aria-pressed', String(pressed));
      card.append(register(focusables, pick, key));
    }
    for (const message of leg.messages) card.append(node('p', message, 'muted'));
    root.append(card);
  }
  for (const warning of model.warnings) root.append(node('p', warning));
  for (const { text } of model.conflicts) root.append(node('p', text));
  for (const { text } of model.invalid) root.append(node('p', text));
  if (model.pendingUnknown) root.append(node('p', model.confirmAfterApproval));
  if (model.needsInput) root.append(node('p', model.incompleteSaved));
  return root;
}

// Only the domain's redacted excerpts and normalized fields reach this view.
// `choose(index, field, value)` resolves a candidate; without it the view is read-only.
export function renderSegments(preview, choose) {
  return renderModel(previewModel(preview), choose ? (key, pressed) => {
    const [, index, field, ...value] = key.split(':');
    if (!pressed) choose(Number(index), field, value.join(':'));
  } : null);
}

// The text a review may read: a pasted string, or the record of a selected
// document. A document the owner had to cut short is refused as a whole; it is
// never parsed in part. Returns null when the source cannot be reviewed.
export function reviewableText(source) {
  if (typeof source === 'string') return source;
  if (!source || source.kind !== 'text' || source.truncated) return null;
  return String(source.text ?? '');
}

// A draft belongs to the host, which keeps it for the life of one signed-in
// visit. It holds raw text in memory only: never storage, history or the archive.
export function createDraft(owner, text = '', record = null) {
  return {
    text: String(text ?? ''), record, generation: owner?.generation ?? 0, version: 0,
    preview: null, parsing: false, saving: false, saved: null, error: null,
    open: false, focus: '',
  };
}

function savedText(strings, outcome) {
  if (Object.hasOwn(strings.saved, outcome)) return strings.saved[outcome];
  return outcome === 'unknown' ? strings.saved.unknown : strings.savedOther(outcome);
}

// The review both surfaces share: redacted results, a no-save status, and the
// only two ways to change the archive — an explicit preview and one explicit
// save. Callbacks are injected; the panel holds no session state of its own.
export function mountReview({ archive, draft, isCurrent, writable, strings = previewStrings(), onUpdate = () => {}, focusables = new Map(), transfer = null, clears = null }) {
  const live = () => isCurrent();
  const can = () => live() && writable();
  const results = register(focusables, node('div', undefined, 'capture-review-results'), 'results');
  results.tabIndex = -1;
  const notice = node('p', undefined, 'capture-review-status');
  notice.setAttribute('role', 'status');
  notice.setAttribute('aria-live', 'polite');
  const alert = node('p', undefined, 'capture-review-error');
  alert.setAttribute('role', 'alert');
  const approvals = register(focusables, node('a', strings.openApprovals, 'capture-review-approvals'), 'approvals');
  // A link the traveller follows; nothing here navigates on its own.
  approvals.href = '#/capture';
  // "Review in Capture" belongs to the home disclosure only: a host that
  // passes `transfer` gets the link, and it hands the draft over in memory on
  // a plain click. The Capture page passes nothing and shows `approvals` only.
  const more = transfer ? register(focusables, node('a', strings.more, 'capture-review-more'), 'more') : null;
  if (more) {
    more.href = '#/capture';
    more.onclick = (event) => {
      if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      if (event.button !== undefined && event.button !== 0) return;
      if (live() && !draft.saved && !draft.saving) transfer(draft);
    };
  }
  const check = register(focusables, action(strings.previewAction, () => preview()), 'preview');
  const save = register(focusables, action(strings.saveAction, () => saveDraft()), 'save');
  const clear = register(focusables, action(strings.clearAction, () => clearDraft()), 'clear');
  const bar = node('div', undefined, 'action-row');
  const element = node('div', undefined, 'capture-review-panel');
  bar.append(check, save, clear, approvals);
  if (more) bar.append(more);
  element.append(results, alert, notice, bar);

  function draw() {
    const previewed = draft.preview;
    const active = can();
    for (const key of focusables.keys()) if (key.startsWith('choice:')) focusables.delete(key);
    results.replaceChildren();
    results.hidden = !previewed;
    if (previewed) results.append(renderModel(previewModel(previewed, strings), active ? choose : null, focusables));
    alert.textContent = draft.error && live() ? draft.error : '';
    alert.hidden = !alert.textContent;
    check.hidden = !!previewed || !!draft.saved;
    save.hidden = !previewed || !previewed.plan.drafts.length;
    // A host that names `clears` keeps its own control for some previews,
    // such as the file and barcode previews of the Capture page.
    clear.hidden = !previewed || Boolean(clears && !clears(previewed));
    approvals.hidden = !draft.saved;
    if (more) more.hidden = draft.saving;
    check.disabled = !active || !draft.text.trim() || draft.parsing || draft.saving;
    save.disabled = !active || draft.saving;
    clear.disabled = draft.saving;
    if (!live()) {
      notice.textContent = '';
      return;
    }
    notice.textContent = draft.saving ? strings.saving
      : draft.saved ? savedText(strings, draft.saved)
        : previewed ? (previewed.plan.drafts.length ? strings.previewStatus : strings.noLegs)
          : strings.checkSource;
  }

  function choose(key, pressed) {
    const previewed = draft.preview;
    if (!pressed && can() && !draft.saving && previewed) {
      const [, index, field, ...value] = key.split(':');
      try {
        archive.choose(Number(index), field, value.join(':'));
        draft.preview = archive.preview;
        draft.error = null;
        draft.focus = 'choice:' + index + ':' + field + ':' + value.join(':');
      } catch (error) {
        if (archive.preview !== previewed) draft.preview = archive.preview;
        draft.error = strings.error(error);
      }
    }
    draw();
    onUpdate('choose');
  }

  function edit(text) {
    draft.version++;
    draft.text = String(text ?? '');
    draft.preview = null;
    draft.saved = null;
    draft.error = null;
    archive.clearPreview();
    draw();
    onUpdate('edit');
  }

  function clearDraft() {
    if (draft.saving) return;
    edit(draft.text);
    check.focus();
  }

  async function preview() {
    if (!can() || draft.saving || draft.parsing || !draft.text.trim()) return;
    draft.parsing = true;
    const version = ++draft.version;
    draft.error = null;
    draw();
    try {
      const previewed = await archive.parse(draft.text, () => live() && version === draft.version);
      if (!live() || version !== draft.version) return;
      draft.preview = previewed;
      draft.focus = 'results';
    } catch (error) {
      if (live() && version === draft.version) {
        draft.error = strings.error(error);
        draft.focus = 'preview';
      }
    } finally {
      draft.parsing = false;
      draw();
      if (live() && version === draft.version) onUpdate('preview');
    }
  }

  // The host produced a preview by another explicit action, such as a chosen
  // calendar or pass file: the review shows that result and forgets the text
  // that was there before. Nothing is saved.
  function show(previewed) {
    draft.version++;
    draft.preview = previewed || null;
    draft.text = '';
    draft.saved = null;
    draft.error = null;
    draft.focus = 'results';
    draw();
  }

  // One save for one reviewed preview. A second click, a failed validation and
  // a revision conflict all end here without a retry: the text stays, the
  // stale preview goes, and the traveller previews again.
  async function saveDraft() {
    const reviewed = draft.preview;
    if (!can() || !reviewed || draft.saving || draft.parsing) return;
    draft.saving = true;
    draft.error = null;
    draw();
    try {
      const result = await archive.file(reviewed.epoch, reviewed);
      if (!live()) return;
      draft.preview = null;
      draft.text = '';
      draft.saved = typeof result?.outcome === 'string' && result.outcome ? result.outcome : 'unknown';
      draft.focus = 'approvals';
    } catch (error) {
      if (!live()) return;
      archive.clearPreview();
      draft.preview = null;
      draft.error = strings.error(error);
      draft.focus = 'preview';
    } finally {
      draft.saving = false;
      draw();
      if (live()) onUpdate('save');
    }
  }

  draw();
  return { element, results, notice, alert, check, save, clear, approvals, more, draw, edit, choose, preview, saveDraft, show, focusables };
}

let disclosures = 0;

// The inline disclosure below the home composer. Its state is the host's draft,
// so a re-render or an interface-language change re-mounts it open, with the
// same text, and focus returns to the control the traveller last used.
export function mountItinerary({ archive, draft, owner, isCurrent, writable, strings = previewStrings(), scope, transfer = null }) {
  // A static or viewer session never sees a writable proposal form.
  if (!writable() || !isCurrent()) return null;
  const focusables = new Map();
  const region = node('div', undefined, 'itinerary-region');
  region.id = 'itinerary-region-' + ++disclosures;
  const toggle = register(focusables, action(strings.disclosureLabel, () => (draft.open ? collapse() : expand('input'))), 'toggle');
  toggle.className = 'itinerary-toggle';
  toggle.setAttribute('aria-expanded', 'false');
  toggle.setAttribute('aria-controls', region.id);
  const input = register(focusables, node('textarea', undefined, 'itinerary-text'), 'input');
  input.rows = 5;
  input.maxLength = TEXT_MAX_CHARS;
  input.setAttribute('aria-label', strings.inputLabel);
  input.placeholder = strings.placeholder;
  const source = node('p', undefined, 'muted itinerary-source');
  const hint = node('p', strings.hint, 'muted');
  const review = mountReview({ archive, draft, isCurrent, writable, strings, onUpdate: restore, focusables, transfer });
  const cancel = register(focusables, action(strings.cancel, cancelDraft), 'cancel');
  let returnFocus = null;
  // Focus comes back to the control that opened the disclosure while it is
  // still in the page, otherwise to the disclosure's own trigger.
  const back = () => (returnFocus && returnFocus.focus && returnFocus.isConnected !== false ? returnFocus : toggle);

  function sync() {
    region.hidden = !draft.open;
    element.setAttribute('data-open', String(draft.open));
    toggle.setAttribute('aria-expanded', String(draft.open));
    input.value = draft.text;
    input.hidden = !!draft.saved;
    source.hidden = !draft.record;
    source.textContent = draft.record ? strings.sourceNote(draft.record.name || '') : '';
    cancel.textContent = draft.saved ? strings.close : strings.cancel;
  }
  function restore() {
    sync();
    if (!draft.open) return;
    if (region.contains?.(document.activeElement)) return;
    const order = [draft.focus, 'input', 'approvals', 'toggle'];
    for (const key of order) {
      const target = focusables.get(key);
      if (target && !target.hidden && !target.disabled) {
        target.focus();
        return;
      }
    }
  }
  function expand(focus) {
    draft.open = true;
    draft.focus = focus;
    sync();
    restore();
  }
  // Collapsing keeps the text; only Cancel discards it.
  function collapse() {
    if (draft.saving) return;
    draft.open = false;
    sync();
    back().focus();
  }
  // The composer's Paste control opens the disclosure on the text and hands
  // itself over as the place focus returns to.
  function open(opener = null) {
    returnFocus = opener;
    expand('input');
  }
  // Cancel is the traveller's own discard: the text goes, focus comes back.
  function cancelDraft() {
    if (draft.saving) return;
    draft.text = '';
    draft.record = null;
    draft.open = false;
    draft.error = null;
    draft.saved = null;
    archive.clearPreview();
    draft.version++;
    draft.preview = null;
    review.draw();
    sync();
    back().focus();
  }
  // A document chosen in the composer. Parsing stays an explicit step.
  function load(record, opener = null) {
    const text = reviewableText(record);
    returnFocus = opener;
    draft.version++;
    draft.preview = null;
    draft.saved = null;
    draft.error = null;
    archive.clearPreview();
    if (text === null) {
      draft.text = '';
      draft.record = null;
      draft.error = record?.truncated ? strings.tooLongDocument : strings.notTextDocument;
      draft.focus = 'preview';
    } else {
      draft.text = text;
      draft.record = record;
      draft.generation = owner?.generation ?? draft.generation;
      draft.focus = 'preview';
    }
    review.draw();
    expand(draft.focus);
    return text !== null;
  }
  // The traveller removed the document from the composer: the loaded text
  // stays as editable text until the session ends.
  function release() {
    draft.record = null;
    sync();
  }

  input.oninput = () => {
    draft.record = null;
    review.edit(input.value);
  };
  input.onpaste = (event) => {
    const text = event.clipboardData?.getData('text/plain');
    if (text && text.length + input.value.length - (input.selectionEnd - input.selectionStart) > input.maxLength) {
      event.preventDefault();
      review.alert.textContent = strings.pasteTooLong;
      review.alert.hidden = false;
    }
  };
  region.addEventListener?.('focusin', (event) => {
    const key = event.target?.getAttribute?.('data-focus');
    if (key) draft.focus = key;
  });
  // Dispose ends the visit: raw text leaves memory with the page.
  const purge = () => {
    draft.text = '';
    draft.record = null;
    draft.preview = null;
    draft.saved = null;
    draft.error = null;
    input.value = '';
    source.textContent = '';
    review.draw();
  };
  scope.signal.addEventListener?.('abort', purge, { once: true });

  const element = node('div', undefined, 'itinerary');
  region.append(source, input, review.element, hint, cancel);
  element.append(toggle, region);
  // Escape closes the disclosure without discarding, and is consumed here so
  // nothing outside the disclosure reacts to it as well.
  element.addEventListener?.('keydown', (event) => {
    if (event.key !== 'Escape' || draft.saving || !draft.open) return;
    event.preventDefault?.();
    event.stopPropagation?.();
    collapse();
  });
  sync();
  if (draft.open) restore();
  return { element, toggle, region, input, review, open, expand, collapse, cancel: cancelDraft, load, release, restore };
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
