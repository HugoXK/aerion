import { formatSelectionSize } from './selection.mjs';

export function flightOptions(flights, query) {
  const terms = query.toUpperCase().trim().split(/\s+/);
  const rows = [];
  for (const [index, f] of flights.entries()) {
    const label = [f.date, f.flightNumber, f.from, '→', f.to, f.departureTime, f.seat, '#' + (index + 1)]
      .filter(Boolean).join(' ');
    const key = label.toUpperCase();
    if (terms.every(word => word.startsWith('#') ? word === '#' + (index + 1) : key.includes(word))) rows.push({ id: f.id, label });
  }
  return rows;
}

export function chooseFlight({ archive, owner, record, trigger, feedback, fallback, view, signal, active, session,
  say, el, button, status }) {
  const epoch = archive.epoch, flights = archive.state.flights;
  const title = say('关联到航班', 'Attach to flight');
  const dialog = el('dialog', undefined, 'leg-editor archive-tools flight-files');
  dialog.setAttribute('aria-label', title);
  dialog.style.overflowWrap = 'anywhere';
  const destination = session.mode === 'workspace'
    ? say('上传完整文件到工作区，成员可访问', 'Upload the full file to this workspace for members') +
      ' · ' + (session.workspace.name || session.workspace.id)
    : say('文件仅保存在此浏览器。', 'File stored in this browser only.');
  dialog.append(el('h2', title), el('strong', record.name),
    el('p', record.type + ' · ' + formatSelectionSize(record.size)),
    el('p', record.kind === 'pdf' ? say('未从 PDF 提取行程。', 'No itinerary extracted from this PDF.')
      : say('将保留原图中的个人信息。', 'The original image includes any personal details shown.')));
  const message = el('p');
  message.setAttribute('role', 'status');
  let saving = false;
  const cancel = button(say('取消', 'Cancel'), () => dialog.close());
  dialog.oncancel = e => { if (saving) e.preventDefault(); };
  const dispose = () => dialog.remove();
  signal.addEventListener('abort', dispose, { once: true });
  dialog.onclose = () => {
    signal.removeEventListener('abort', dispose);
    dispose();
    if (!signal.aborted) (trigger.isConnected ? trigger : fallback).focus({ preventScroll: true });
  };
  if (!flights.length) {
    const link = el('a', say('去记录航班', 'Record a flight'));
    link.href = '#/capture';
    dialog.append(el('p', say('请先记录航班。离开后需重新选择文件。', 'Record a flight first. Leaving clears this file. Select it again when you return.')), link, cancel);
  } else {
    const search = el('input'), select = el('select'), selected = el('p');
    search.type = 'search';
    const field = (text, control) => {
      const label = el('label', text);
      label.append(control);
      return label;
    };
    const save = el('button', say('确认保存', 'Save attachment'), 'primary');
    save.type = 'button';
    selected.setAttribute('aria-live', 'polite');
    const render = () => {
      const rows = flightOptions(flights, search.value);
      const hint = say('请选择航班', 'Choose a flight');
      select.replaceChildren(new Option(hint, ''), ...rows.slice(0, 50).map(r => new Option(r.label, r.id)));
      select.disabled = !rows.length;
      save.disabled = true;
      selected.textContent = '';
      message.textContent = !rows.length ? say('无匹配航班，请修改搜索。', 'No flights match. Change your search.')
        : rows.length > 50 ? say('仅显示前 50 条，可按 #序号查找。', 'First 50 shown. Narrow by #number.') : '';
    };
    search.oninput = render;
    select.onchange = () => {
      selected.textContent = select.value ? select.selectedOptions[0].text : '';
      save.disabled = !select.value || saving;
    };
    save.onclick = async () => {
      if (saving || !select.value || !active()) return;
      const file = owner.fileFor(record), legId = select.value;
      if (!file) return;
      saving = save.disabled = cancel.disabled = select.disabled = search.disabled = true;
      message.textContent = say('正在保存附件…', 'Saving attachment…');
      try {
        await archive.attachSelection(legId, file.slice(0, file.size, record.type), epoch, active);
        if (!active()) return;
        const done = say('附件已保存 · ', 'File saved · ') + selected.textContent;
        owner.clear();
        dialog.close();
        feedback.dataset.error = 'false';
        feedback.textContent = done;
        status(done);
      } catch (error) {
        if (!active()) return;
        const uncertain = error.recovery || error.outcome === 'uncertain' || !archive.state;
        const expired = !archive.canWrite() || error.code === 'expired' || error.code === 'read_only';
        if (uncertain || expired) {
          owner.clear();
          dialog.close();
          status(uncertain ? say('无法确认保存结果，请重新载入并检查附件后再试。', 'Save uncertain. Reload and check the flight before retrying.')
            : say('权限或档案已变化，请重新载入。', 'Access or archive changed. Reload first.'), true);
          return;
        }
        saving = cancel.disabled = false;
        const stale = epoch !== archive.epoch || error.code === 'leg_missing';
        search.disabled = select.disabled = stale;
        save.disabled = stale || ['attachment_exists', 'too_large'].includes(error.code);
        message.textContent = stale ? say('档案已变化，请取消后重新选择航班。', 'Archive changed. Cancel and select the flight again.')
          : error.code === 'attachment_exists' ? say('此航班已有相同附件。', 'Already attached to this flight.')
          : error.code === 'too_large' ? say('文件过大，请选择较小的文件。', 'Choose a smaller file.')
          : say('保存失败。请检查可用空间、连接和权限，文件仍已选中。', 'Save failed. Check storage, connection and access. Your file is still selected.');
      }
    };
    render();
    dialog.append(field(say('日期、机场或航班号', 'Date, airport or flight number'), search),
      field(say('航班', 'Flight'), select), selected, el('p', destination), message, cancel, save);
  }
  view.append(dialog);
  dialog.showModal();
}
