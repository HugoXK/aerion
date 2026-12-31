// The read-only detail of one flight for #/flights/<legId>. From #205 slice 2
// on, the native flight editor lives here as well. Atelier loads this module
// on demand, so the first visit does not carry it. Nothing here writes to the
// archive: the detail reads one leg and renders it, in every session.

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
