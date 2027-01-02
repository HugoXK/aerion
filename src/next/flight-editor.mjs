import { parseFlightNumber } from './flight-number.mjs';
// Flight details are read-only. The editor submits reviewed changes through
// the archive controller. Both surfaces load on demand.
import { bookingStatus, localDayOf } from './next-flight.mjs';
import { isConfirmed, equipmentChanged } from '../domain/semantics.mjs';

// The editor's field labels in the editor's order. A control that moves into
// this module keeps its label from here, so the view and the form agree.
export const FLIGHT_FIELD_GROUPS = Object.freeze([
  {
    id: 'journey',
    label: ['航段', 'Journey'],
    fields: [
      ['flightNumber', '航班号', 'Flight number'],
      ['date', '出发日期', 'Departure date'],
      ['status', '状态', 'Status'],
      ['from', '出发机场 IATA', 'From (IATA)'],
      ['to', '到达机场 IATA', 'To (IATA)'],
      ['marketingCarrier', '销售航司代码', 'Marketing carrier code'],
      ['operatingCarrier', '实际承运航司代码', 'Operator code'],
    ],
  },
  {
    id: 'times',
    label: ['当地时间', 'Local times'],
    fields: [
      ['departureTime', '出发时间', 'Departure time'],
      ['departureZone', '出发时区', 'Departure zone'],
      ['arrivalDate', '到达日期（跨日）', 'Arrival date (overnight)'],
      ['arrivalTime', '到达时间', 'Arrival time'],
      ['arrivalZone', '到达时区', 'Arrival zone'],
    ],
  },
  {
    id: 'onboard',
    label: ['乘坐体验', 'On board'],
    fields: [
      ['aircraftPlanned', '计划机型代码', 'Planned aircraft code'],
      ['aircraftActual', '实际机型代码', 'Actual aircraft code'],
      ['registration', '飞机注册号', 'Registration'],
      ['seat', '座位', 'Seat'],
      ['cabin', '舱位', 'Cabin'],
    ],
  },
  {
    id: 'note',
    label: null,
    fields: [['note', '私人备注', 'Private note']],
  },
].map((group) => Object.freeze({
  ...group,
  label: group.label && Object.freeze(group.label),
  fields: Object.freeze(group.fields.map((field) => Object.freeze(field))),
})));

// The eighteen fields the editor saves, in the order the detail lists them.
export const FLIGHT_DETAIL_FIELDS = Object.freeze(
  FLIGHT_FIELD_GROUPS.flatMap((group) => group.fields.map(([name]) => name)),
);

// A value that is not recorded is named as missing. It is never shown as zero
// or as an empty cell.
export const MISSING_VALUE = Object.freeze(['未记录', 'Not recorded']);

// The editor's own wording for its two choice fields.
export const FLIGHT_STATUS_LABELS = Object.freeze({
  scheduled: Object.freeze(['计划', 'Scheduled']),
  flown: Object.freeze(['已乘坐', 'Flown']),
  cancelled: Object.freeze(['已取消', 'Cancelled']),
  diverted: Object.freeze(['备降', 'Diverted']),
  unknown: Object.freeze(['待确认', 'Unknown']),
});
export const CABIN_LABELS = Object.freeze({
  F: Object.freeze(['头等舱', 'First']),
  J: Object.freeze(['公务舱', 'Business']),
  W: Object.freeze(['超级经济舱', 'Premium economy']),
  Y: Object.freeze(['经济舱', 'Economy']),
});

const isMissing = (value) => value === undefined || value === null || value === '';

// One field as the detail shows it. `value` is a string, or a [zh, en] pair
// when the wording depends on the language.
export function flightFieldValue(name, value) {
  if (isMissing(value)) return { value: MISSING_VALUE, missing: true };
  if (name === 'status') return { value: FLIGHT_STATUS_LABELS[value] || String(value) };
  if (name === 'cabin') return { value: CABIN_LABELS[value] || String(value) };
  if (name === 'note') return { value: String(value), multiline: true };
  return { value: String(value) };
}

// A count that was not computed is unknown; it is never turned into zero.
function linkedFiles(fileCount) {
  if (!Number.isInteger(fileCount) || fileCount < 0) return { value: ['未知', 'Unknown'], missing: true };
  if (fileCount === 0) return { value: ['无关联附件', 'No linked files'] };
  return {
    value: ['附件 ' + fileCount + ' 个', fileCount === 1 ? '1 linked file' : fileCount + ' linked files'],
  };
}

// Pure. Everything the detail shows for one leg, before any DOM.
export function flightDetailModel(leg, { fileCount } = {}) {
  const groups = FLIGHT_FIELD_GROUPS.map((group) => ({
    id: group.id,
    label: group.label,
    rows: group.fields.map(([name, zh, en]) => ({ name, label: [zh, en], ...flightFieldValue(name, leg[name]) })),
  }));
  const changed = equipmentChanged(leg);
  return {
    from: leg.from || '',
    to: leg.to || '',
    flightNumber: leg.flightNumber || '',
    date: leg.date || '',
    groups,
    facts: [
      {
        id: 'confirmation',
        label: ['确认状态', 'Confirmation'],
        value: isConfirmed(leg)
          ? ['档案已确认乘坐', 'Confirmed in archive']
          : ['档案未确认乘坐', 'Unconfirmed in archive'],
      },
      {
        id: 'equipment',
        label: ['机型变更', 'Aircraft change'],
        value: changed
          ? ['实际改为 ' + leg.aircraftActual, 'Changed to ' + leg.aircraftActual]
          : ['无机型变更记录', 'No aircraft change recorded'],
      },
      { id: 'files', label: ['关联附件', 'Linked files'], ...linkedFiles(fileCount) },
    ],
  };
}

export const FLIGHT_DETAIL_TITLE_ID = 'flight-detail-title';

const node = (tag, text, cls) => {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = String(text);
  if (cls) element.className = cls;
  return element;
};
const words = (pair, say) => (Array.isArray(pair) ? say(pair[0], pair[1]) : String(pair));

// A <dl> groups each term and definition in its own <div> (HTML standard);
// that row is what the grid lays out.
function definitionList(className, rows, say) {
  const list = node('dl', undefined, className);
  for (const row of rows) {
    const value = node('dd', words(row.value, say));
    if (row.missing) value.classList.add('is-missing');
    if (row.multiline) value.classList.add('is-multiline');
    const container = node('div', undefined, 'flight-detail-row');
    container.append(node('dt', words(row.label, say)), value);
    list.append(container);
  }
  return list;
}

function backLink(say) {
  const link = node('a', say('返回飞行档案', 'Back to Flights'));
  link.href = '#/flights';
  return link;
}

const eyebrow = (say) => node('p', say('航班详情 · 只读', 'Flight details · Read-only'), 'eyebrow');

// The read-only detail of a leg that exists. `fileCount` is the number of
// files linked to the leg; leave it out when it was not computed.
export function flightDetail({ leg, fileCount, say }) {
  const model = flightDetailModel(leg, { fileCount });
  const root = node('section', undefined, 'panel flight-detail');
  root.setAttribute('aria-labelledby', FLIGHT_DETAIL_TITLE_ID);
  const title = node('h2', model.from + ' → ' + model.to);
  title.id = FLIGHT_DETAIL_TITLE_ID;
  const recorded = [model.flightNumber, model.date].filter(Boolean).join(' · ');
  root.append(
    eyebrow(say),
    title,
    node('p', say('只读详情：此页面不提供编辑或删除。', 'Read-only view: this page offers no edit or delete.'), 'muted'),
  );
  if (recorded) root.append(node('p', recorded, 'muted'));
  root.append(node('h3', say('档案状态', 'Record')), definitionList('flight-detail-facts', model.facts, say));
  for (const group of model.groups) {
    const section = node('div', undefined, 'flight-detail-group');
    if (group.label) section.append(node('h3', words(group.label, say)));
    section.append(definitionList('flight-detail-fields', group.rows, say));
    root.append(section);
  }
  const actions = node('div', undefined, 'action-row');
  actions.append(backLink(say));
  root.append(actions);
  return root;
}

// The id in the link matches no leg: the flight was deleted, or the link was
// never right. The page says so and offers the way back; it is never blank.
export function flightNotFound({ legId, say }) {
  const root = node('section', undefined, 'panel flight-detail is-not-found');
  root.setAttribute('aria-labelledby', FLIGHT_DETAIL_TITLE_ID);
  const title = node('h2', say('找不到这个航班', 'Flight not found'));
  title.id = FLIGHT_DETAIL_TITLE_ID;
  const id = node('p', undefined, 'muted flight-detail-id');
  id.append(say('链接中的航班标识：', 'Flight id in the link: '), node('code', legId));
  const actions = node('div', undefined, 'action-row');
  actions.append(backLink(say));
  root.append(
    eyebrow(say),
    title,
    node('p', say('链接可能已过期，或这个航班已被删除。', 'The link may be out of date, or the flight was deleted.')),
    id,
    actions,
  );
  return root;
}

// Renders into `host`: the detail when `leg` is the leg the route names, and
// the not-found state when it is not. Replaces what `host` held.
export function mountFlightDetail({ host, leg, legId, fileCount, say }) {
  host.replaceChildren(leg
    ? flightDetail({ leg, fileCount, say })
    : flightNotFound({ legId, say }));
  host.setAttribute('aria-busy', 'false');
  return host;
}

// Group both directions so a frequent round trip occupies one row.
// Only airport codes leave this function. Do not copy traveller facts.
export function routeShortcuts(flights, day) {
  const pairs = new Map();
  for (const { from, to, date, status, experience } of flights) {
    if (status === 'cancelled' || experience === 'disputed' || !date || date > day ||
        from === to || !/^[A-Z]{3}$/.test(from) || !/^[A-Z]{3}$/.test(to)) continue;
    const key = from < to ? from + to : to + from;
    const pair = pairs.get(key);
    if (!pair) pairs.set(key, { from, to, date, count: 1 });
    else {
      pair.count++;
      if (date > pair.date) Object.assign(pair, { from, to, date });
    }
  }
  const rows = [...pairs.values()].sort((a,b) => b.date.localeCompare(a.date) || b.count - a.count);
  if (!rows.length) return [];
  const [last, ...others] = rows;
  others.sort((a,b) => b.count - a.count);
  return [last, ...others.slice(0, 4)].map(({from, to}) => ({from, to}));
}

export function openFlightEditor({
  leg, suggestion, saved, draft, quick, locale, owner, mode, signal, epoch, isCurrent, writable,
  airports, airportNames, loadRegistries, nodeRequest, view, el, append, button, t, status,
}) {
  const say = (zh, en) => locale === 'en' ? en : zh;
  const draftOnly = !leg && mode === 'mirror';
  const editable = draftOnly || (writable && !owner.preview);
  const dialog = el('dialog', undefined, 'leg-editor');
  const title = el('h2', leg ? leg.from + ' → ' + leg.to : say('添加航班', 'Add flight'));
  if (draftOnly) title.textContent = say('离线航班草稿', 'Offline flight draft');
  title.id = 'leg-editor-title';
  dialog.setAttribute('aria-labelledby', title.id);
  const form = el('form', undefined, 'form');
  form.autocomplete = 'off';
  const controls = new Map();
  const problem = el('p', '', 'plan-warning');
  problem.setAttribute('role', 'alert');
  const compact = !leg && (!suggestion || quick);
  const extras = append(el('details', undefined, 'flight-extras'),
    el('summary', say('更多信息 · 航司、时间、机型和座位', 'More details · Airlines, times, aircraft and seat')));
  extras.open = !compact;
  form.addEventListener('invalid', event => {
    if (extras.contains(event.target)) extras.open = true;
  }, true);
  const group = (zh, en, parent = extras) => {
    const fieldset = append(el('fieldset'), el('legend', say(zh, en)));
    parent.append(fieldset);
    return fieldset;
  };
  const field = (parent, name, zh, en, type = 'text', choices = null) => {
    const control = el(choices ? 'select' : type === 'textarea' ? 'textarea' : 'input');
    if (choices) {
      for (const [value, label] of choices) control.append(new Option(label, value));
    } else if (type !== 'textarea') control.type = type;
    control.name = name;
    control.disabled = !editable;
    control.required = ['date', 'from', 'to', 'status'].includes(name);
    control.value = leg?.[name] || suggestion?.[name] || (name === 'status' ? 'unknown' : '');
    if (name.endsWith('Zone')) control.placeholder = 'Asia/Shanghai';
    if (name === 'note') control.maxLength = 500;
    controls.set(name, control);
    // Mount suggestion hosts before focus. Moving a focused input when
    // the lazy search module resolves can interrupt typing.
    const search = editable && ['from', 'to', 'marketingCarrier', 'operatingCarrier', 'aircraftPlanned', 'aircraftActual'].includes(name);
    parent.append(append(el('label', say(zh, en)), search ? append(el('span', undefined, 'entity-combobox'), control) : control));
    return control;
  };
  const route = group('航段', 'Journey', form);
  const number = field(route, 'flightNumber', '航班号', 'Flight number');
  number.autocapitalize = 'characters';
  number.spellcheck = false;
  // Only rewrite a complete flight number. Leave IME composition and
  // unrelated text alone, and preserve the cursor during inline edits.
  number.addEventListener('input', event => {
    if (event.isComposing) return;
    const clean = text => text.normalize('NFKC').toUpperCase().replace(/[\s\u2010\u2011\u2013-]/g, '');
    const code = parseFlightNumber(number.value)?.code;
    if (!code || code === number.value) return;
    const cursor = clean(number.value.slice(0, number.selectionStart)).length;
    number.value = code;
    number.setSelectionRange(cursor, cursor);
  });
  const date = field(route, 'date', '出发日期', 'Departure date', 'date');
  const state = field(route, 'status', '状态', 'Status', 'select', [
    ['scheduled', say('计划', 'Scheduled')], ['flown', say('已乘坐', 'Flown')],
    ['cancelled', say('已取消', 'Cancelled')], ['diverted', say('备降', 'Diverted')],
    ['unknown', say('待确认', 'Unknown')],
  ]);
  if (compact) {
    if (!date.value) date.value = localDayOf();
    const days = el('div', undefined, 'entry-days');
    for (const [offset, label] of [[-1, say('昨天', 'Yesterday')], [0, say('今天', 'Today')], [1, say('明天', 'Tomorrow')]]) {
      days.append(button(label, () => {
        const day = new Date();
        day.setDate(day.getDate() + offset);
        date.value = localDayOf(day);
        for (const type of ['input', 'change']) date.dispatchEvent(new Event(type, { bubbles: true }));
      }));
    }
    date.closest('label').after(days);
  }
  let explicit = Boolean(leg || draft || suggestion?.status);
  if (!explicit) state.value = bookingStatus(date.value, localDayOf());
  state.onchange = () => { explicit = true; };
  date.onchange = () => {
    if (!explicit) state.value = bookingStatus(date.value, localDayOf());
  };
  field(route, 'from', '出发机场 IATA', 'From (IATA)');
  field(route, 'to', '到达机场 IATA', 'To (IATA)');
  if (compact && editable) {
    const routes = routeShortcuts(owner.state.flights, localDayOf());
    if (routes.length) {
      const shortcuts = append(el('details', undefined, 'route-shortcuts'),
        el('summary', say('常用航线与返程', 'Frequent routes and returns')));
      const from = controls.get('from'), to = controls.get('to');
      const occupied = () => Boolean(from.value || to.value || number.value);
      const update = () => { shortcuts.hidden = occupied(); };
      form.addEventListener('input', update);
      update();
      const choose = (origin, destination = '') => {
        if (!isCurrent() || occupied()) return;
        from.value = origin;
        to.value = destination;
        shortcuts.open = false;
        update();
        dialog.dispatchEvent(new Event('route-selected'));
        (destination ? number : to).focus();
      };
      const last = routes[0].to;
      shortcuts.append(button(say('从 ' + last + ' 继续出发', 'Continue from ' + last), () => choose(last)));
      for (const pair of routes) {
        const line = append(el('div', undefined, 'action-row'),
          button(pair.from + ' → ' + pair.to, () => choose(pair.from, pair.to)),
          button(say('返程 ', 'Return ') + pair.to + ' → ' + pair.from, () => choose(pair.to, pair.from)));
        shortcuts.append(line);
      }
      route.append(shortcuts);
    }
  }
  form.append(extras);
  const carrier = group('航司', 'Airlines');
  field(carrier, 'marketingCarrier', '销售航司代码', 'Marketing carrier code');
  field(carrier, 'operatingCarrier', '实际承运航司代码', 'Operator code');
  const time = group('当地时间', 'Local times');
  field(time, 'departureTime', '出发时间', 'Departure time', 'time');
  field(time, 'departureZone', '出发时区', 'Departure zone');
  field(time, 'arrivalDate', '到达日期（跨日）', 'Arrival date (overnight)', 'date');
  field(time, 'arrivalTime', '到达时间', 'Arrival time', 'time');
  field(time, 'arrivalZone', '到达时区', 'Arrival zone');
  const cabin = group('乘坐体验', 'On board');
  field(cabin, 'aircraftPlanned', '计划机型代码', 'Planned aircraft code');
  field(cabin, 'aircraftActual', '实际机型代码', 'Actual aircraft code');
  field(cabin, 'registration', '飞机注册号', 'Registration');
  field(cabin, 'seat', '座位', 'Seat');
  field(cabin, 'cabin', '舱位', 'Cabin', 'select', [
    ['', say('未知', 'Unknown')], ['F', say('头等舱', 'First')], ['J', say('公务舱', 'Business')],
    ['W', say('超级经济舱', 'Premium economy')], ['Y', say('经济舱', 'Economy')],
  ]);
  field(extras, 'note', '私人备注', 'Private note', 'textarea');
  const values = () => Object.fromEntries(new FormData(form));
  const initial = JSON.stringify(values());
  const cancel = () => {
    if (!editable || initial === JSON.stringify(values()) ||
        confirm(say('放弃未保存的修改？', 'Discard unsaved changes?'))) dialog.close();
  };
  dialog.oncancel = event => { event.preventDefault(); cancel(); };
  const preventLoss = event => {
    if (editable && dialog.open && initial !== JSON.stringify(values())) {
      event.preventDefault();
      event.returnValue = true;
    }
  };
  window.addEventListener('beforeunload', preventLoss);
  let disposeSearch, disposeLookup;
  const release = () => {
    window.removeEventListener('beforeunload', preventLoss);
    disposeSearch?.();
    disposeLookup?.();
  };
  signal.addEventListener('abort', release, { once: true });
  dialog.onclose = () => {
    release();
    signal.removeEventListener('abort', release);
    dialog.remove();
  };
  const actions = append(el('div', undefined, 'action-row'), button(t('关闭'), cancel));
  const current = () => isCurrent() && dialog.open;
  const changed = () => window.dispatchEvent(new Event('aerion-drafts'));
  const draftError = error => {
    problem.textContent = error?.message === 'stale' ? say('草稿已更改或删除，请重新打开。', 'Draft changed or deleted. Reopen it.')
      : error?.message === 'empty' ? say('请至少填写一项航班信息。', 'Enter at least one flight detail.')
      : say('未能保存草稿，请检查字段长度和浏览器存储权限。', 'Draft not saved. Check field lengths and browser storage.');
  };
  const keep = async () => {
    if (form.inert) return;
    form.inert = true;
    const fields = values();
    try {
      const { draftInbox } = await import('./flight-drafts.mjs');
      if (!current()) return;
      await draftInbox(mode, owner).save(fields, draft);
      if (!current()) return;
      dialog.close();
      changed();
      status(mode === 'workspace' ? say('草稿已暂存在当前标签页。', 'Draft saved in this tab.')
        : say('已存到本机。可在飞行档案中继续填写。', 'Draft saved on device. Resume it in Flights.'));
    } catch (error) { if (current()) draftError(error); }
    finally { form.inert = false; }
  };
  const review = el('section', undefined, 'duplicate-review');
  review.tabIndex = -1;
  review.hidden = true;
  form.addEventListener('input', event => {
    if (!review.contains(event.target)) review.hidden = true;
  });
  const commit = async (action, selection = null) => {
    if (draftOnly || form.inert) return;
    if (!leg && mode !== 'static' && !navigator.onLine) {
      problem.textContent = mode === 'workspace'
        ? say('已离线，请暂存到本标签页，联网后再保存。', 'Offline. Keep this draft in the tab and save when connected.')
        : say('已离线，请存为本机草稿，联网后再保存。', 'Offline. Save a device draft and review after reconnecting.');
      return;
    }
    const fields = values();
    if (fields.flightNumber) fields.flightNumber = fields.flightNumber.trim().replace(/ +/g, '').toUpperCase();
    if (action === 'delete' && !confirm(say('删除此航段？', 'Delete this flight? ') + title.textContent + ' · ' + leg.date)) return;
    const snapshot = JSON.stringify(values());
    form.inert = true;
    try {
      let inbox;
      let command = { action, id: leg?.id, revision: leg?.revision, fields };
      if (action === 'create') {
        const { draftInbox, duplicateReview, showDuplicate } = await import('./flight-drafts.mjs');
        if (draft) {
          inbox = draftInbox(mode, owner);
          const rows = await inbox.list();
          if (!rows.some(row => row.id === draft.id && row.version === draft.version)) return draftError(Error('stale'));
        }
        if (!current() || snapshot !== JSON.stringify(values()) || (selection && snapshot !== selection.snapshot)) {
          problem.textContent = say('内容已变化，请重新核对。', 'Details changed. Review again.');
          review.hidden = true;
          return;
        }
        const match = duplicateReview(fields, owner.state.flights);
        if (selection) {
          const { original, patch } = selection;
          if (review.hidden || match?.original?.id !== original.id || match.original.revision !== original.revision ||
              !Object.keys(patch).length || !Object.keys(patch).every(k => match.changes.includes(k) && fields[k] === patch[k]))
            throw Object.assign(Error(), { code: 'stale_flight' });
          command = { action: 'edit', id: original.id, revision: original.revision, fields: patch };
        } else if (match) {
          form.inert = false;
          problem.textContent = '';
          return showDuplicate({ host: review, review: match, controls, fields, say, el, button, draft,
            apply: choice => commit('create', { ...choice, snapshot }) });
        }
      }
      if (!selection && action !== 'delete' && ['flown', 'diverted'].includes(fields.status) && fields.status !== leg?.status &&
          !confirm(say('确认本人乘坐了这个航段？', 'Confirm you travelled on this flight?'))) return;
      await owner.changeFlight(command, epoch);
      if (inbox) {
        try { await inbox.remove(draft); }
        catch {
          status(say('航班已保存，草稿未删除。请检查草稿列表。', 'Flight saved. Check the remaining draft.'), true);
          return;
        } finally { changed(); }
      }
      saved?.();
      if (dialog.isConnected) dialog.close();
      status(action === 'delete' ? say('航段已删除。', 'Flight deleted.') : say('航段已保存。', 'Flight saved.'));
    } catch (error) {
      form.inert = false;
      const messages = {
        duplicate_flight: say('已有相同航段，请编辑原记录。', 'This flight already exists. Edit the original record.'),
        attached_flight: say('请先从航班列表中移除关联附件。', 'Remove linked files from the flight list before deleting.'),
        stale_flight: say('航段已变化，请重新打开。', 'Flight changed. Reopen the record.'),
      };
      const message = messages[error.code] || error.message;
      if (!dialog.isConnected) return status(message, true);
      problem.textContent = message;
      const control = controls.get(error.details?.path?.split('.').pop());
      if (control) {
        control.setCustomValidity(message);
        control.oninput = () => { control.setCustomValidity(''); problem.textContent = ''; };
        control.reportValidity();
      }
    } finally { form.inert = false; }
  };
  form.onsubmit = event => {
    event.preventDefault();
    if (draftOnly) keep();
    else if (editable) commit(leg ? 'edit' : 'create');
  };
  if (editable && !leg) {
    const tab = mode === 'workspace';
    actions.append(button(tab ? say('暂存到本标签页', 'Keep in tab') : say('存为本机草稿', 'Save device draft'), keep));
    form.append(el('small', tab ? say('暂存内容会在关闭或刷新标签页时清除。', 'Closing or refreshing this tab clears its drafts.')
      : say('本机草稿含私人信息，不会自动同步。', 'Device drafts include private details and never sync automatically.'), 'muted'));
  }
  if (editable && !draftOnly) {
    const save = el('button', say('保存航班', 'Save flight'), 'primary');
    save.type = 'submit';
    actions.append(save);
    if (leg) actions.append(button(say('删除航段', 'Delete flight'), () => commit('delete')));
  } else if (owner.preview) form.append(el('p', say('请先完成行程复核。', 'Finish your itinerary review first.')));
  if (leg) form.append(el('small', isConfirmed(leg) ? say('档案已确认乘坐', 'Confirmed in archive')
    : say('档案未确认乘坐', 'Unconfirmed in archive'), 'muted'));
  form.append(review, problem, actions);
  dialog.append(title, form);
  view.append(dialog);
  dialog.showModal();
  if (draftOnly) return;
  import('./flight-lookup.mjs').then(({ connectLookup }) => {
    if (!signal.aborted && dialog.open && dialog.isConnected)
      disposeLookup = connectLookup({ controls, leg, request: editable ? nodeRequest : null,
        flights: owner.state.flights, say, dialog, editable,
        add: !leg && !suggestion ? items => owner.addOccurrences(items, epoch) : null, status });
  }).catch(() => {});
  if (editable) {
    import('./editor-search.mjs').then(({ connectSearch }) => {
      if (signal.aborted || !dialog.open || !dialog.isConnected) return;
      disposeSearch = connectSearch({ controls, airports, airportNames, loadRegistries, say });
    }).catch(() => {
      if (!signal.aborted && dialog.open)
        problem.textContent = say('搜索暂不可用，请直接填写代码。', 'Search unavailable. Enter codes directly.');
    });
  }
}
