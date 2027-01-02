import test from 'node:test';
import assert from 'node:assert/strict';
import { FLIGHT_STATUSES } from '../src/domain/semantics.mjs';
import {
  CABIN_LABELS,
  FLIGHT_DETAIL_FIELDS,
  FLIGHT_DETAIL_TITLE_ID,
  FLIGHT_FIELD_GROUPS,
  FLIGHT_STATUS_LABELS,
  MISSING_VALUE,
  flightDetail,
  flightDetailModel,
  flightNotFound,
  flightFieldValue,
  mountFlightDetail,
  routeShortcuts,
} from '../src/next/flight-editor.mjs';

// #205 slice 1: the read-only flight detail of #/flights/<legId>. The view is
// checked without a layout engine: the smallest document the module needs.
class FakeElement {
  constructor(tag) {
    Object.assign(this, {
      tagName: String(tag).toUpperCase(), children: [], attributes: {}, parentNode: null,
      textContent: '', className: '', id: '', href: '',
      classList: { add: (...names) => { this.className = [this.className, ...names].filter(Boolean).join(' '); } },
    });
  }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  getAttribute(name) { return this.attributes[name] ?? null; }
  append(...nodes) {
    for (const node of nodes) {
      if (node === undefined || node === null) continue;
      if (typeof node === 'string') { this.children.push({ text: node }); continue; }
      node.parentNode = this;
      this.children.push(node);
    }
  }
  replaceChildren(...nodes) { this.children = []; this.textContent = ''; this.append(...nodes); }
}
const withDocument = (run) => {
  const previous = globalThis.document;
  globalThis.document = { createElement: tag => new FakeElement(tag) };
  try { return run(); } finally { globalThis.document = previous; }
};
const text = (node) => typeof node === 'object' && !('text' in node)
  ? (node.children.length ? node.children.map(text).join('') : node.textContent)
  : node.text;
const elements = (root, predicate) => {
  const found = [];
  for (const child of root.children) {
    if (typeof child === 'string' || 'text' in child) continue;
    if (predicate(child)) found.push(child);
    found.push(...elements(child, predicate));
  }
  return found;
};
const byTag = (root, tag) => elements(root, node => node.tagName === tag);
const row = (root, label) => {
  const term = byTag(root, 'DT').find(node => text(node) === label);
  assert.ok(term, 'the detail lists ' + label);
  return text(term.parentNode.children[1]);
};
const say = (language) => (zh, en) => (language === 'en' ? en : zh);
const leg = {
  id: 'leg-1', from: 'PVG', to: 'HKG', date: '2025-01-01', flightNumber: 'CX123', status: 'scheduled',
  marketingCarrier: 'CX', operatingCarrier: 'MU', departureTime: '23:55', departureZone: 'Asia/Shanghai',
  arrivalDate: '2025-01-02', arrivalTime: '02:25', arrivalZone: 'Asia/Hong_Kong',
  aircraftPlanned: 'A359', aircraftActual: 'B789', registration: 'B-LRA', seat: '2A', cabin: 'J',
  note: 'Aisle seat\nWindow on the other side', experience: 'unconfirmed', revision: 3,
};

test('the detail lists exactly the eighteen fields the editor saves, in the editor groups', async () => {
  const { EDIT_FIELDS } = await import('../src/next/production-domain.mjs');
  assert.equal(EDIT_FIELDS.length, 18);
  assert.equal(new Set(FLIGHT_DETAIL_FIELDS).size, 18, 'no field is listed twice');
  assert.deepEqual([...FLIGHT_DETAIL_FIELDS].sort(), [...EDIT_FIELDS].sort());
  assert.deepEqual(FLIGHT_FIELD_GROUPS.map(group => group.id), ['journey', 'times', 'onboard', 'note']);
  for (const group of FLIGHT_FIELD_GROUPS) {
    assert.ok(Object.isFrozen(group) && Object.isFrozen(group.fields));
    for (const [name, zh, en] of group.fields) {
      assert.ok(zh && en, name + ' has a label in both languages');
    }
  }
});

test('every flight status and cabin code has the editor wording; other values show as recorded', () => {
  for (const status of FLIGHT_STATUSES) {
    assert.equal(flightFieldValue('status', status).value, FLIGHT_STATUS_LABELS[status]);
    assert.equal(FLIGHT_STATUS_LABELS[status].length, 2, status);
  }
  for (const [code, label] of Object.entries(CABIN_LABELS)) {
    assert.equal(flightFieldValue('cabin', code).value, label);
  }
  // A value outside the tables is shown as it is recorded; it is never hidden.
  assert.deepEqual(flightFieldValue('cabin', 'X9'), { value: 'X9' });
  assert.deepEqual(flightFieldValue('status', 'retired'), { value: 'retired' });
  assert.deepEqual(flightFieldValue('seat', '2A'), { value: '2A' });
  assert.deepEqual(flightFieldValue('note', 'two\nlines'), { value: 'two\nlines', multiline: true });
});

test('a value that is not recorded is named as missing and never shown as zero or blank', () => {
  for (const empty of ['', undefined, null]) {
    assert.deepEqual(flightFieldValue('seat', empty), { value: MISSING_VALUE, missing: true });
  }
  assert.deepEqual(MISSING_VALUE, ['未记录', 'Not recorded']);
  // Zero is a recorded value when it is recorded; a missing seat is not "0".
  assert.deepEqual(flightFieldValue('note', 0), { value: '0', multiline: true });
});

test('the model derives the record facts from the leg and never turns an unknown file count into zero', () => {
  const full = flightDetailModel(leg, { fileCount: 2 });
  assert.equal(full.facts.find(fact => fact.id === 'confirmation').value[1], 'Unconfirmed in archive');
  assert.equal(full.facts.find(fact => fact.id === 'equipment').value[1], 'Changed to B789');
  assert.equal(full.facts.find(fact => fact.id === 'files').value[1], '2 linked files');
  assert.equal(full.flightNumber, 'CX123');

  const evidenced = flightDetailModel({ ...leg, experience: 'evidenced', aircraftActual: 'A359' }, { fileCount: 0 });
  assert.equal(evidenced.facts.find(fact => fact.id === 'confirmation').value[0], '档案已确认乘坐');
  assert.equal(evidenced.facts.find(fact => fact.id === 'equipment').value[0], '无机型变更记录');
  assert.equal(evidenced.facts.find(fact => fact.id === 'files').value[1], 'No linked files');

  assert.equal(flightDetailModel(leg, { fileCount: 1 }).facts.find(fact => fact.id === 'files').value[1], '1 linked file');
  for (const unknown of [undefined, null, -1, Number.NaN, '2']) {
    const files = flightDetailModel(leg, { fileCount: unknown }).facts.find(fact => fact.id === 'files');
    assert.equal(files.missing, true, 'file count ' + String(unknown) + ' is unknown');
    assert.deepEqual(files.value, ['未知', 'Unknown']);
  }
});

test('the view names the flight, states that it is read-only and renders no write control', () => {
  withDocument(() => {
    const view = flightDetail({ leg, fileCount: 2, say: say('en') });
    const title = byTag(view, 'H2');
    assert.equal(title.length, 1);
    assert.equal(text(title[0]), 'PVG → HKG');
    assert.equal(title[0].id, FLIGHT_DETAIL_TITLE_ID);
    assert.equal(view.getAttribute('aria-labelledby'), FLIGHT_DETAIL_TITLE_ID);
    const words = text(view);
    assert.match(words, /Flight details · Read-only/);
    assert.match(words, /Read-only view: this page offers no edit or delete\./);
    assert.match(words, /CX123 · 2025-01-01/);
    // No field the traveller could write through, in any session.
    for (const tag of ['BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'FORM']) {
      assert.deepEqual(byTag(view, tag), [], 'no ' + tag + ' in the detail');
    }
    const links = byTag(view, 'A');
    assert.equal(links.length, 1);
    assert.equal(links[0].href, '#/flights');
    assert.equal(text(links[0]), 'Back to Flights');
    // Every field has its row, with the editor's label.
    assert.equal(row(view, 'Flight number'), 'CX123');
    assert.equal(row(view, 'Arrival date (overnight)'), '2025-01-02');
    assert.equal(row(view, 'Cabin'), 'Business');
    assert.equal(row(view, 'Status'), 'Scheduled');
    assert.equal(row(view, 'Operator code'), 'MU');
    assert.equal(row(view, 'Private note'), leg.note);
    assert.equal(byTag(view, 'DT').length, 18 + 3, 'eighteen fields and three record facts');
    // The Chinese labels are the editor's own.
    assert.equal(row(flightDetail({ leg, fileCount: 2, say: say('zh') }), '出发机场 IATA'), 'PVG');
  });
});

test('a missing value keeps its row and is marked as missing', () => {
  withDocument(() => {
    const sparse = { ...leg, seat: '', note: '', registration: undefined, arrivalDate: null };
    // The route passes the linked-file count (src/next/main.mjs). Without one the
    // Linked files row shows Unknown and is marked missing.
    const view = flightDetail({ leg: sparse, fileCount: 0, say: say('en') });
    assert.equal(row(view, 'Seat'), 'Not recorded');
    assert.equal(row(view, 'Private note'), 'Not recorded');
    assert.equal(row(view, 'Registration'), 'Not recorded');
    assert.equal(row(view, 'Arrival date (overnight)'), 'Not recorded');
    const missing = byTag(view, 'DD').filter(node => node.className.includes('is-missing'));
    assert.equal(missing.length, 4);
    // A recorded value next to the missing ones is shown as it is.
    assert.equal(row(view, 'Departure time'), '23:55');
  });
});

test('an unknown id renders the not-found state with the way back, never a blank page', () => {
  withDocument(() => {
    const view = flightNotFound({ legId: 'no-such-leg', say: say('en') });
    assert.equal(view.className, 'panel flight-detail is-not-found');
    const title = byTag(view, 'H2');
    assert.equal(text(title[0]), 'Flight not found');
    assert.equal(title[0].id, FLIGHT_DETAIL_TITLE_ID);
    assert.match(text(view), /no-such-leg/);
    assert.deepEqual(byTag(view, 'BUTTON'), []);
    const links = byTag(view, 'A');
    assert.equal(links.length, 1);
    assert.equal(links[0].href, '#/flights');
    const zh = flightNotFound({ legId: 'no-such-leg', say: say('zh') });
    assert.equal(text(byTag(zh, 'H2')[0]), '找不到这个航班');
    assert.equal(text(byTag(zh, 'A')[0]), '返回飞行档案');
  });
});

test('mounting picks the detail or the not-found state and clears the busy mark', () => {
  withDocument(() => {
    const host = new FakeElement('div');
    host.setAttribute('aria-busy', 'true');
    host.append(new FakeElement('p'));
    mountFlightDetail({ host, leg, legId: leg.id, fileCount: 1, say: say('en') });
    assert.equal(host.getAttribute('aria-busy'), 'false');
    assert.equal(host.children.length, 1);
    assert.equal(text(byTag(host, 'H2')[0]), 'PVG → HKG');

    mountFlightDetail({ host, leg: undefined, legId: 'gone', say: say('en') });
    assert.equal(host.getAttribute('aria-busy'), 'false');
    assert.equal(host.children.length, 1);
    assert.equal(text(byTag(host, 'H2')[0]), 'Flight not found');
  });
});

test('route shortcuts group both directions, put the latest first and return only airports', () => {
  const day = '2026-03-01';
  const leg = { date:'2026-01-01', from:'PVG', to:'HKG', seat:'8B', flightNumber:'CX1', status:'flown' };
  const rows = [
    leg, {...leg, from:'HKG', to:'PVG', date:'2026-02-02'},
    {...leg, from:'JFK', to:'BOS', date:'2026-02-04'},
    {...leg, from:'PEK', date:day},
    {...leg, from:'CAN', date:'2027-01-01'},
    {...leg, from:'HGH', status:'cancelled'},
    {...leg, from:'LAX', experience:'disputed'},
    {...leg, from:'HKG'}, {...leg, from:'bad code'},
  ];
  assert.deepEqual(routeShortcuts(rows, day), [
    {from:'PEK', to:'HKG'}, {from:'HKG', to:'PVG'}, {from:'JFK', to:'BOS'},
  ]);
  assert.deepEqual(routeShortcuts([], day), []);
  assert.equal(routeShortcuts(['PVG','HGH','CAN','JFK','LAX','SZX'].map(from => ({...leg, from})), day).length, 5);
});
