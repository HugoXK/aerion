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
    // The Capture page starts no research, so its no-save line leaves that out.
    checkSourceCapture: pick('请核对原文。预览不会保存。', 'Check the source text. Preview does not save.'),
    // The rule main already had, in main's wording: an itinerary still open in
    // Capture takes precedence over a new import.
    captureFirst: pick('录入页还有未完成的行程。请先完成或清除，再导入新的文本。',
      'An itinerary is still open in Capture. Finish or clear it before importing new text.'),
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

// The rule of main's review window, for the host to read live rather than once
// when the draft is made: an itinerary still open in Capture takes precedence
// over a new import. That is Capture's unsaved text, or a preview the
// controller holds that this home draft did not produce itself — the
// controller keeps one preview, so a file or barcode preview of Capture's is
// displaced by none but Capture. A preview the draft produced is not a block.
export function homeBlocked({ captureText, preview, draftPreview }) {
  return Boolean(captureText) || Boolean(preview && preview !== draftPreview);
}

// Leaving home withdraws the home draft's preview from the controller, and
// only that one: a preview Capture produced itself, such as a file or barcode
// preview, is not the home draft's to withdraw.
export function withdrawPreview(archive, draft) {
  if (draft && archive?.preview === draft.preview) archive.clearPreview();
}

// The review both surfaces share: redacted results, a no-save status, and the
// only two ways to change the archive — an explicit preview and one explicit
// save. Callbacks are injected; the panel holds no session state of its own.
// A host that passes `blocked` keeps the draft from previewing, saving,
// resolving a candidate or handing itself over while the host says it is
// blocked; the rule is read when the panel draws and again when an action runs.
export function mountReview({ recognition, archive, draft, isCurrent, writable, strings = previewStrings(), onUpdate = () => {}, focusables = new Map(), transfer = null, clears = null, blocked = () => false }) {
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
      if (live() && !blocked() && !draft.saved && !draft.saving) transfer(draft);
    };
  }
  const check = register(focusables, action(strings.previewAction, () => preview()), 'preview');
  const save = register(focusables, action(strings.saveAction, () => saveDraft()), 'save');
  const clear = register(focusables, action(strings.clearAction, () => clearDraft()), 'clear');
  const bar = node('div', undefined, 'action-row');
  const element = node('div', undefined, 'capture-review-panel');
  const suggestions = node('div', undefined, 'flight-suggestions');
  suggestions.setAttribute('aria-live', 'polite');
  const smart = action(say('智能填表', 'Autofill flights'), () => recognize());
  const upload = node('input');
  upload.type = 'file';
  upload.accept = 'image/png,image/jpeg,image/webp,application/pdf';
  upload.setAttribute('aria-label', say('从图片或 PDF 填表', 'Fill from image or PDF'));
  upload.onchange = () => {
    const file = upload.files[0];
    upload.value = '';
    if (file) recognize(file);
  };
  const tools = node('div', undefined, 'flight-autofill');
  if (recognition) {
    smart.className = 'primary';
    tools.append(node('p', say('文字、图片或 PDF 由工作区模型读取。请核对每个航段后保存。文件上限 3 MB。',
      'The workspace model reads text, images or PDFs. Review each flight before saving. File limit 3 MB.'), 'muted'),
      smart, ...(transfer ? [] : [upload]), suggestions);
    element.append(tools);
  }

  async function recognize(file, source = null) {
    if (!can() || blocked() || draft.parsing || draft.saving || archive.preview) return;
    const version = ++draft.version;
    draft.legs = null;
    draft.fileSource = source;
    const epoch = archive.epoch;
    const current = () => can() && !blocked() && version === draft.version && epoch === archive.epoch && !archive.preview;
    draft.parsing = true;
    draft.error = null;
    draw();
    try {
      if (file && file.size > 3 * 1024 * 1024) {
        draft.error = say('请选择 3 MB 以内的文件。', 'Choose a file up to 3 MB.');
        return;
      }
      const body = file ? { data: await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = reject;
        reader.readAsDataURL(file);
      }) } : { text: recognition.redact(draft.text) };
      if (!current()) return;
      const { legs, review, skipped } = await recognition.request('capture/extract', body);
      if (!current()) return;
      draft.legs = legs;
      draft.omitted = new WeakMap(legs.map((leg, index) => [leg, review?.[index]]));
      draft.skipped = skipped;
      if (!legs.length) draft.error = say('未找到航段，请核对原文或手动添加。', 'No flights found. Check the source or add manually.');
    } catch (error) {
      if (!current()) return;
      const errors = {
        pdf_pages: say('请将 PDF 拆分为每份最多 3 页后重试。', 'Split the PDF into files of up to three pages each.'),
        pdf_failed: say('无法读取 PDF，请上传页面截图。', 'Could not read the PDF. Try a screenshot.'),
        invalid_document: say('请检查文件格式或粘贴行程文字。', 'Check the file format or paste the itinerary.'),
        timeout: say('识别超时，请一次只提交一个航段。', 'Recognition timed out. Try one flight at a time.'),
        unavailable: say('智能识别暂不可用，请稍后重试。', 'Recognition unavailable. Try again later.'),
      };
      draft.error = errors[error.code] || say('无法确认航段信息，请核对原文或手动添加。', 'Could not verify flight details. Check the source or add manually.');
    } finally {
      draft.parsing = false;
      draw();
      if (live()) onUpdate('recognize');
    }
  }

  bar.append(check, save, clear, approvals);
  if (more) bar.append(more);
  element.append(results, alert, notice, bar);

  function draw() {
    // Read on every draw, so a state that flipped since the last one leaves
    // no result and no action on screen.
    const held = blocked();
    const previewed = held ? null : draft.preview;
    const active = can();
    for (const key of focusables.keys()) if (key.startsWith('choice:')) focusables.delete(key);
    results.replaceChildren();
    results.hidden = held || !previewed;
    if (previewed) results.append(renderModel(previewModel(previewed, strings), active ? choose : null, focusables));
    alert.textContent = draft.error && live() ? draft.error : '';
    alert.hidden = !alert.textContent;
    check.hidden = held || !!previewed || !!draft.saved;
    save.hidden = held || !previewed || !previewed.plan.drafts.length;
    // A host that names `clears` keeps its own control for some previews,
    // such as the file and barcode previews of the Capture page.
    clear.hidden = held || !previewed || Boolean(clears && !clears(previewed));
    approvals.hidden = !draft.saved;
    if (more) more.hidden = draft.saving;
    check.disabled = !active || !draft.text.trim() || draft.parsing || draft.saving;
    if (recognition) {
      tools.hidden = check.hidden || !active;
      smart.disabled = check.disabled;
      upload.disabled = draft.parsing || draft.saving;
      suggestions.replaceChildren();
      if (draft.parsing) suggestions.append(node('p', say('正在识别航段…', 'Reading flights…')));
      if (!tools.hidden && draft.legs?.length) {
        if (draft.skipped) suggestions.append(node('p', say(
          '部分航段无法核实，请对照原文补录。', 'Some flights could not be verified. Check the source for missing flights.')));
        if (draft.legs.length > 1 && recognition.batch) {
          const legs = draft.legs;
          const current = () => can() && !blocked() && !archive.preview && draft.legs === legs && !draft.parsing;
          suggestions.append(action(say('一起核对这些航段', 'Review flights together'), async () => {
            if (!current()) return;
            try {
              await recognition.batch({ legs, omitted:draft.omitted, current, saved(selected) {
                if (!live() || draft.legs !== legs) return;
                draft.legs = legs.filter(leg => !selected.includes(leg));
                draw();
                onUpdate('saved-leg');
              } });
            } catch {
              if (current()) {
                draft.error = say('无法打开批量复核，请逐段核对。', 'Batch review unavailable. Review individual flights.');
                draw();
              }
            }
          }));
        }
        for (const leg of draft.legs) {
          const cabins = { F: say('头等舱', 'First class'), J: say('公务舱', 'Business class'),
            W: say('超级经济舱', 'Premium economy'), Y: say('经济舱', 'Economy') };
          const label = [leg.date, leg.flightNumber, cabins[leg.cabin], (leg.from || '…') + ' → ' + (leg.to || '…')].filter(Boolean).join(' · ');
          suggestions.append(action(say('核对并填写 ', 'Review and fill ') + label, () => {
            if (!can() || blocked() || archive.preview || !draft.legs?.includes(leg)) return;
            recognition.open(leg, () => {
              draft.legs = draft.legs?.filter(row => row !== leg);
              if (live()) { draw(); onUpdate('saved-leg'); }
            });
          }));
          const omitted = draft.omitted?.get(leg);
          if (omitted?.length) {
            const fields = {
              flightNumber: say('航班号', 'flight number'), date: say('出发日期', 'departure date'), arrivalDate: say('到达日期', 'arrival date'),
              from: say('出发机场', 'origin'), to: say('到达机场', 'destination'), seat: say('座位', 'seat'), cabin: say('舱位', 'cabin'),
              departureTime: say('起飞时间', 'departure time'), arrivalTime: say('到达时间', 'arrival time'),
            };
            suggestions.append(node('p', say('无法核实，已留空 · ', 'Unverified and left blank · ')
              + omitted.map(key => fields[key]).join(say('、', ', '))));
          }
        }
        suggestions.append(action(say('清除识别结果', 'Clear suggestions'), () => { draft.legs = null; draw(); }));
      }
    }
    save.disabled = !active || draft.saving;
    clear.disabled = draft.saving;
    if (!live()) {
      notice.textContent = '';
      return;
    }
    if (held) {
      notice.textContent = strings.captureFirst;
      return;
    }
    notice.textContent = draft.saving ? strings.saving
      : draft.saved ? savedText(strings, draft.saved)
        : previewed ? (previewed.plan.drafts.length ? strings.previewStatus : strings.noLegs)
          : strings.checkSource;
  }

  function choose(key, pressed) {
    const previewed = draft.preview;
    if (!pressed && can() && !blocked() && !draft.saving && previewed) {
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
    // A blocked draft neither takes new text nor withdraws anything: the
    // controller may be holding Capture's own preview.
    if (blocked()) return;
    draft.legs = null;
    draft.version++;
    draft.fileSource = null;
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
    if (!can() || blocked() || draft.saving || draft.parsing || !draft.text.trim()) return;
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
    draft.legs = null;
    draft.version++;
    draft.preview = previewed || null;
    draft.text = '';
    draft.saved = null;
    draft.error = null;
    draft.focus = 'results';
    draw();
    onUpdate('show');
  }

  // One save for one reviewed preview. A second click, a failed validation and
  // a revision conflict all end here without a retry: the text stays, the
  // stale preview goes, and the traveller previews again.
  async function saveDraft() {
    const reviewed = draft.preview;
    if (!can() || blocked() || !reviewed || draft.saving || draft.parsing) return;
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
  return { element, recognize, results, notice, alert, check, save, clear, approvals, more, draw, edit, choose, preview, saveDraft, show, focusables };
}

let disclosures = 0;

// The inline disclosure below the home composer. Its state is the host's draft,
// so a re-render or an interface-language change re-mounts it open, with the
// same text, and focus returns to the control the traveller last used.
export function mountItinerary({ recognition, archive, draft, owner, isCurrent, writable, strings = previewStrings(), scope = null, transfer = null, isBlocked = null, scan = null }) {
  // A static or viewer session never sees a writable proposal form.
  if (!writable() || !isCurrent()) return null;
  const focusables = new Map();
  // The host's rule, read live: on every draw and again as each action runs,
  // because the controller can change without this page drawing again. The
  // moment the draft is blocked, a preview it still holds is dropped: the
  // controller has moved on to another preview, and none of it may be saved.
  let shown = false;
  const blocked = () => {
    const held = Boolean(isBlocked && isBlocked());
    shown = held;
    if (held) draft.preview = null;
    return held;
  };
  // For the host to call when the controller changes while this page stays
  // as it is, such as when a file Capture started parsing lands in it: the
  // panel is drawn again if that turned the rule over, and only then. Focus
  // is left where the traveller put it.
  const refresh = () => {
    if (draft.parsing || draft.saving) return;
    if (Boolean(isBlocked && isBlocked()) !== shown) {
      review.draw();
      sync();
    }
  };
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
  const review = mountReview({ recognition, archive, draft, isCurrent, writable, strings, onUpdate: restore, focusables, transfer, blocked });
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
    // A blocked import or a saved proposal suppresses the text input and the
    // host's scan surface together: neither offers work on this draft.
    const suppressed = blocked() || !!draft.saved;
    input.hidden = suppressed;
    if (scan) scan.hidden = suppressed;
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
  function expand(focus, options = null) {
    draft.open = true;
    draft.focus = focus;
    sync();
    // A quiet expand opens the disclosure without moving focus: a surface the
    // host opened on its own file selection must not move the page.
    if (!options?.quiet) restore();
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
  function open(opener = null, options = null) {
    returnFocus = opener;
    expand('input', options);
  }
  // Cancel is the traveller's own discard: the text goes, focus comes back.
  function cancelDraft() {
    if (draft.saving) return;
    draft.text = '';
    draft.record = null;
    draft.open = false;
    draft.error = null;
    draft.saved = null;
    // While blocked, the controller may be holding Capture's own preview,
    // which is not this draft's to withdraw.
    if (!blocked() || archive.preview === draft.preview) archive.clearPreview();
    draft.legs = null;
    draft.version++;
    draft.preview = null;
    review.draw();
    sync();
    back().focus();
  }
  // A document chosen in the composer. Parsing stays an explicit step.
  function load(record, opener = null) {
    // A blocked import is not accepted: no text is taken in, nothing of the
    // controller's is touched, and the disclosure opens on the notice.
    if (blocked()) {
      returnFocus = opener;
      expand('more');
      return false;
    }
    const text = reviewableText(record);
    returnFocus = opener;
    draft.legs = null;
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
    if (draft.fileSource) {
      draft.version++;
      draft.fileSource = null;
      draft.legs = null;
      review.draw();
    }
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
  // A host that hands over a scope ends the visit with it, and the raw text
  // leaves memory with the page. A host may instead drop the draft it owns.
  const purge = () => {
    draft.version++;
    draft.legs = draft.fileSource = null;
    draft.text = '';
    draft.record = null;
    draft.preview = null;
    draft.saved = null;
    draft.error = null;
    input.value = '';
    source.textContent = '';
    review.draw();
  };
  scope?.signal?.addEventListener?.('abort', purge, { once: true });

  const element = node('div', undefined, 'itinerary');
  region.append(source, input);
  // The host's boarding-pass scan surface, when it provides one, sits with
  // the text itinerary it shares the disclosure with.
  if (scan) region.append(scan);
  region.append(review.element, hint, cancel);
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
  return { element, toggle, region, input, review, open, expand, collapse, cancel: cancelDraft, load, release, restore, refresh };
}
