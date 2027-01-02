import { CABIN_LABELS } from './flight-editor.mjs';
import { fields, planTickets } from './inbox-plan.mjs';
import { checkedImageType, safeFileName } from './selection.mjs';
import { redactText } from '../ingest.mjs';

function dataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

export function openInbox({ archive, airports, request, model, signal, say, status, initial = '', files = [], recognized = null }) {
  if (signal.aborted || archive.busy || archive.preview || !archive.canWrite()) return;
  const epoch = archive.epoch;
  const make = (tag, text = '') => {
    const item = document.createElement(tag);
    item.textContent = text;
    return item;
  };
  const action = (name, run) => {
    const b = make('button', name);
    b.type = 'button';
    b.onclick = run;
    return b;
  };
  const title = recognized ? say('核对识别航段', 'Review recognized flights') : say('批量导入行程', 'Import itineraries');
  const dialog = make('dialog');
  dialog.className = 'leg-editor travel-inbox';
  dialog.setAttribute('aria-label', title);
  const form = make('form'), list = make('div'), message = make('p'), tools = make('div');
  message.setAttribute('role', 'status');
  tools.className = 'action-row';
  const picker = make('input');
  picker.type = 'file';
  picker.multiple = true;
  picker.accept = '.eml,.html,.htm,.txt,.pdf,.png,.jpg,.jpeg,.webp';
  picker.setAttribute('aria-label', say('选择多份票据', 'Select tickets'));
  const entries = [];
  let closed = false, saving = false, running = false, stop = false;
  const live = () => !closed && !signal.aborted && archive.epoch === epoch && archive.canWrite();
  const rows = () => entries.flatMap(entry => entry.rows);
  const label = {
    cabin: say('舱位', 'Cabin'), date: say('出发日期', 'Departure date'), flightNumber: say('航班号', 'Flight number'),
    from: say('出发机场', 'From'), to: say('到达机场', 'To'), seat: say('座位', 'Seat'),
    departureTime: say('起飞时间', 'Departure time'), arrivalTime: say('到达时间', 'Arrival time'),
    arrivalDate: say('到达日期', 'Arrival date'),
  };
  const display = (key, value) => key === 'cabin' && Object.hasOwn(CABIN_LABELS, value)
    ? say(...CABIN_LABELS[value]) : value;
  const hint = {
    create: say('新增航段，乘机状态待确认', 'New flight, travel unconfirmed'),
    incomplete: say('请补充日期和两个机场。', 'Enter the date and both airports.'),
    airport: say('请填写两个不同的三字机场代码。', 'Enter distinct IATA airport codes.'),
    number: say('请检查航班号。', 'Check the flight number.'),
    seat: say('请检查座位号。', 'Check the seat.'),
    invalid: say('请核对日期、时间和填写格式。', 'Check dates, times and field formats.'),
    duplicate: say('档案中已有此航段。', 'Already in the archive.'),
    ambiguous: say('同日同航线记录无法区分，请在航班列表核对。', 'Ambiguous match. Check Flights first.'),
    stale: say('记录有变化，请重新核对。', 'The record changed. Review again.'),
    repeated: say('与本批已选航段重复。', 'Already selected in this batch.'),
  };
  function update() {
    const all = rows();
    const decisions = planTickets(all, archive.state.flights, airports);
    let invalid = false, count = 0;
    all.forEach((row, i) => {
      const plan = decisions[i];
      row.combine.replaceChildren();
      if (plan.disagreements) {
        row.combine.append(make('p', say('多份票据不一致，请核对 · ', 'Tickets disagree. Check · ') +
          plan.disagreements.map(key => label[key]).join(' · ')));
      } else if (plan.completion && !running && !saving) {
        const patch = plan.completion;
        const preview = Object.entries(patch).map(([key, value]) => label[key] + ' ' + display(key, value)).join(' · ');
        const fill = action(say('从其他票据补齐', 'Fill from matching tickets'), () => {
          if (!live() || running || saving || !fill.isConnected) return;
          for (const [key, value] of Object.entries(patch)) {
            row.values[key] = value;
            row.inputs.get(key).value = value;
          }
          row.checked = row.box.checked = false;
          row.review = row.pair = undefined;
          row.compare.replaceChildren();
          update();
          row.inputs.get(Object.keys(patch)[0]).focus();
          message.textContent = say('已补齐空白项，请核对后勾选。', 'Missing details filled. Review and select the flight.');
        });
        row.combine.append(make('p', preview), fill);
      }
      if (row.pair !== plan.pair) {
        row.pair = plan.pair;
        row.compare.replaceChildren();
        if (plan.pair) {
          row.review = { pair: plan.pair, choices: {} };
          for (const key of plan.conflicts) {
            const field = make('label', label[key]);
            const select = make('select');
            select.append(new Option(say('请选择', 'Choose a value'), ''),
              new Option(say('保留档案 · ', 'Keep saved · ') + display(key, plan.old[key]), 'keep'),
              new Option(say('采用票据 · ', 'Use ticket · ') + display(key, row.values[key]), 'replace'));
            select.onchange = () => { row.review.choices[key] = select.value; update(); };
            field.append(select);
            row.compare.append(field);
          }
        } else row.review = undefined;
      }
      row.note.textContent = plan.kind === 'create' && plan.leg.status === 'scheduled'
        ? say('加入计划行程，乘机状态待确认', 'Add to upcoming flights, travel unconfirmed')
        : plan.kind === 'conflict'
        ? say('票据与档案不一致，请逐项选择。', 'Choose a value for each difference.')
        : plan.kind === 'revise' ? say('将更新 · ', 'Update · ') + plan.keys.map(k => label[k]).join(' · ')
        : plan.kind === 'enrich' ? say('仅补充空白字段 · ', 'Only fill missing fields · ') +
          plan.keys.map(key => label[key]).join(' · ') : hint[plan.kind];
      row.box.disabled = !row.checked && !plan.leg;
      if (row.checked) { count++; invalid ||= !plan.leg; }
    });
    save.textContent = say('保存所选航段', 'Save selected flights') + ' (' + count + ')';
    save.disabled = saving || running || !count || invalid;
    if (recognized) return;
    for (const entry of entries) {
      entry.retry.hidden = !entry.failed;
      entry.retry.disabled = running;
      entry.remove.disabled = running;
      entry.manual.disabled = running || entry.rows.length >= 16;
    }
    picker.disabled = running;
    read.disabled = running || !entries.some(e => !e.processed);
    halt.hidden = !running;
  }
  function addRow(entry, values = {}, omitted = []) {
    const block = make('fieldset'), legend = make('legend');
    const box = make('input'), note = make('p');
    box.type = 'checkbox';
    const choose = make('label');
    choose.append(box, say('选入档案', 'Include in archive'));
    legend.append(choose);
    block.append(legend);
    const row = { values: { ...values }, checked: false, box, note, inputs: new Map(), combine: make('div'), compare: make('div') };
    entry.rows.push(row);
    box.onchange = () => { row.checked = box.checked; update(); };
    for (const key of fields) {
      const input = make(key === 'cabin' ? 'select' : 'input'), wrap = make('label', label[key]);
      if (key === 'cabin') {
        input.append(new Option(say('待确认', 'Unknown'), ''));
        for (const [code, names] of Object.entries(CABIN_LABELS)) input.append(new Option(say(...names), code));
      } else input.type = /date/i.test(key) ? 'date' : /Time$/.test(key) ? 'time' : 'text';
      row.inputs.set(key, input);
      input.name = key;
      input.value = values[key] || '';
      input.autocomplete = 'off';
      input.oninput = () => { row.values[key] = input.value; row.review = row.pair = undefined; row.compare.replaceChildren(); update(); };
      wrap.append(input);
      block.append(wrap);
    }
    if (omitted.length) block.append(make('small', say('识别时未核实 · ', 'Unverified at extraction · ') +
      omitted.map(k => label[k]).join(' · ')));
    note.setAttribute('aria-live', 'polite');
    block.append(note, row.combine, row.compare);
    entry.section.append(block);
    update();
    return row;
  }
  function showText(entry, value) {
    const text = make('textarea');
    text.rows = 5;
    text.maxLength = 20000;
    text.value = redactText(value).text;
    text.setAttribute('aria-label', say('核对识别原文', 'Review source text'));
    text.oninput = () => { entry.processed = false; update(); };
    entry.text = text;
    entry.section.insertBefore(text, entry.info);
  }
  function add(file, initialText) {
    if (entries.length >= 8 || file && (!file.size || file.size > (/\.(eml|html?)$/i.test(file.name) ? 2 : 3) * 1024 ** 2)) {
      message.textContent = say('每批最多 8 份。邮件和网页限 2 MB，其他文件限 3 MB，空文件已跳过。',
        'Up to 8 documents. Email and HTML up to 2 MB, others up to 3 MB. Empty files skipped.');
      return;
    }
    const section = make('section'), info = make('p');
    const entry = { file, section, info, rows: [] };
    entries.push(entry);
    const remove = action(say('移除此份', 'Remove document'), () => {
      if (running || saving) return;
      if (entry.url) URL.revokeObjectURL(entry.url);
      entries.splice(entries.indexOf(entry), 1);
      section.remove();
      update();
    });
    const manual = action(say('手动补一段', 'Add missing leg'), () => {
      if (!running && entry.rows.length < 16) addRow(entry);
    });
    entry.retry = action(say('重试此份', 'Retry this document'), () => runPending(entry));
    entry.remove = remove;
    entry.manual = manual;
    section.append(make('h3', file ? safeFileName(file.name) : say('行程文字', 'Itinerary text')), info, entry.retry, manual, remove);
    list.append(section);
    if (!file) showText(entry, initialText);
    else if (/\.(png|jpe?g|webp)$/i.test(file.name)) {
      checkedImageType(file).then(() => {
        if (!live() || !entries.includes(entry)) return;
        const image = make('img');
        image.alt = say('票面预览', 'Ticket preview');
        image.src = entry.url = URL.createObjectURL(file);
        section.insertBefore(image, info);
      }).catch(() => { info.textContent = say('无法预览图片。', 'Image preview unavailable.'); });
    }
    update();
  }
  async function process(entry) {
    const { file, info } = entry;
    info.textContent = say('正在读取…', 'Reading…');
    if (!entry.text && /\.(eml|html?|txt)$/i.test(file.name)) {
      let text;
      if (/\.txt$/i.test(file.name)) {
        text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
      } else {
        if (!request) {
          info.textContent = say('请连接工作区后读取邮件和网页。', 'Connect to a workspace to read email and HTML.');
          return;
        }
        const content = (await dataUrl(file)).split(',')[1];
        if (!live() || stop) return;
        const result = await request('capture/preview', { kind: /\.eml$/i.test(file.name) ? 'email' : 'html', content });
        text = result.text;
      }
      if (!live() || stop) return;
      if (!text.trim() || text.length > 20000) throw Error();
      showText(entry, text);
      info.textContent = say('核对正文后，再点识别。', 'Review the text, then run recognition again.');
      return;
    }
    if (!model) {
      info.textContent = say('未连接识别模型，请手动补录。', 'No model connected. Enter legs manually.');
      entry.processed = true;
      return;
    }
    let body;
    if (entry.text) {
      entry.text.value = redactText(entry.text.value).text;
      body = { text: entry.text.value };
    } else {
      const type = /\.pdf$/i.test(file.name) ? 'application/pdf' : await checkedImageType(file);
      body = { data: await dataUrl(file.slice(0, file.size, type)) };
    }
    if (!live() || stop) return;
    const result = await request('capture/extract', body);
    if (!live() || stop) return;
    if (!result.legs.length) throw Error();
    for (const [i, leg] of result.legs.entries()) addRow(entry, leg, result.review?.[i]);
    entry.processed = true;
    if (entry.text) entry.text.readOnly = true;
    info.textContent = result.skipped ? say('部分航段未核实，请对照原文补录。', 'Some legs were skipped. Review the source.')
      : say('请核对后逐段勾选。', 'Check each leg before selecting it.');
  }
  const read = action(say('读取或识别待处理票据', 'Read pending documents'), () => runPending());
  async function runPending(only) {
    if (running || saving || !live()) return;
    message.textContent = '';
    running = true;
    stop = false;
    update();
    for (const entry of entries) {
      if (!live() || stop) break;
      if (entry.processed || only && entry !== only) continue;
      entry.failed = false;
      if (entry.rows.length) { entry.info.textContent = say('已有手动录入内容，已保留。', 'Manual entries preserved.'); continue; }
      if (entry.text) entry.text.readOnly = true;
      try { await process(entry); }
      catch (error) {
        entry.failed = true;
        entry.info.textContent = error.code === 'pdf_pages'
          ? say('请将 PDF 拆成每份最多三页。', 'Split the PDF into up to three pages per file.')
          : say('读取失败，请检查文件或重试。', 'Could not read this document. Check it or retry.');
      }
      if (!entry.processed && entry.text) entry.text.readOnly = false;
      if (stop) entry.info.textContent = say('已停止。', 'Stopped.');
    }
    running = false;
    if (live()) update();
  }
  const halt = action(say('停止后续读取', 'Stop queue'), () => {
    stop = true;
    message.textContent = say('当前请求结束后停止。', 'Stopping after the current request.');
  });
  const save = make('button');
  save.type = 'submit';
  save.className = 'primary';
  function clear() {
    closed = true;
    signal.removeEventListener('abort', clear);
    for (const entry of entries) if (entry.url) URL.revokeObjectURL(entry.url);
    entries.length = 0;
    dialog.remove();
  }
  function close() {
    if (!saving && (!entries.length || confirm(recognized ? say('放弃本次修改并返回识别结果？', 'Discard edits and return to suggestions?') : say('关闭并清除本批内容？', 'Discard this batch?')))) clear();
  }
  form.onsubmit = async event => {
    event.preventDefault();
    if (!live() || running || saving || save.disabled) return;
    const checked = rows().filter(row => row.checked);
    const selected = checked.map(row => ({
      checked: true, values: { ...row.values },
      review: row.review && { pair: row.review.pair, choices: { ...row.review.choices } },
    }));
    const originals = checked.map(row => row.original);
    if (recognized && !recognized.current()) {
      message.textContent = say('识别内容已变化，请重新打开。','Suggestions changed. Reopen the review.');
      return;
    }
    if (!confirm(recognized
      ? say('保存勾选的航段？未选航段保留原识别结果，本次修改将丢弃。', 'Save selected flights? Unselected suggestions keep their original values without edits.')
      : say('保存所选航段并清除本批其余内容？', 'Save selected flights and discard the rest of this batch?'))) return;
    saving = true;
    save.disabled = true;
    let result;
    form.inert = true;
    try {
      result = await archive.saveTickets(selected, epoch);
    } catch {
      if (!closed) clear();
      status(say('无法确认保存结果，请刷新档案核对后再试。', 'Save unconfirmed. Reload and check before retrying.'), true);
      return;
    }
    if (!closed) clear();
    status(say('已新增 ' + result.created + ' 段，更新 ' + result.updated + ' 段。',
      'Added ' + result.created + ' flights, updated ' + result.updated + '.'));
    recognized?.saved(originals);
  };
  function accept(batch) {
    if (!running && live()) for (const file of batch) add(file);
  }
  dialog.oncancel = event => { event.preventDefault(); close(); };
  signal.addEventListener('abort', clear, { once: true });
  if (recognized) {
    const entry = { rows:[], section:make('section'), processed:true };
    entries.push(entry);
    list.append(entry.section);
    tools.append(save, action(say('关闭','Close'), close));
    form.append(make('h2',title),make('p',say('请核对后勾选要保存的航段。未选航段保留原识别结果。',
      'Review and select flights to save. Unselected suggestions keep their original values.')),list,message,tools);
    for (const leg of recognized.legs)
      addRow(entry,leg,recognized.omitted?.get(leg)).original = leg;
    dialog.append(form);
    document.body.append(dialog);
    dialog.showModal();
    return;
  }
  dialog.onpaste = event => {
    if (event.clipboardData.files.length) { event.preventDefault(); accept(event.clipboardData.files); }
  };
  dialog.ondragover = event => event.preventDefault();
  dialog.ondrop = event => { event.preventDefault(); accept(event.dataTransfer.files); };
  picker.onchange = () => { accept(picker.files); picker.value = ''; };
  tools.append(read, halt, save, action(say('关闭', 'Close'), close));
  form.append(make('h2', title), make('p', say(
    '选择或拖入邮件、网页、文本、PDF 或图片，也可粘贴截图。读取时，邮件和网页整份发送至工作区节点。核对正文后再次识别。图片和 PDF 直接交给节点模型。仅保存勾选的航段。',
    'Drop email, HTML, text, PDF or images here, or paste screenshots. Reading sends whole emails and HTML to the node. Review text before recognition. Images and PDFs go directly to the node model. Only selected flights are saved.')),
    picker, action(say('粘贴文字', 'Add text'), () => { if (!running) add(null, ''); }), list, message, tools);
  dialog.append(form);
  document.body.append(dialog);
  if (initial.trim()) add(null, initial);
  accept(files);
  update();
  dialog.showModal();
}
