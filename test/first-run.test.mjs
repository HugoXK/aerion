// The first-run path is guidance, never a record: its copy must not contain a
// sample flight, a placeholder number or an invented date, and its rules must
// never show the cards to an archive that has already started.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { FIRST_RUN_CARDS, firstConfirmedLeg, firstLegSummary, firstRunView, storageSentence } from '../src/first-run.mjs';
import { downgradeArchive, normalizeArchive } from '../src/schema.mjs';

const airports = new Map(JSON.parse(readFileSync(new URL('../data/airports.json', import.meta.url), 'utf8')).map(row => [row[0], row]));
const blank = () => ({ version: 6, flights: [], missions: [], wishes: [], audit: [], drafts: [], assertions: [], artifacts: [], changeSets: [], settings: {} });
const leg = (over = {}) => ({ id: 'f1', date: '2024-12-01', from: 'SFO', to: 'PVG', marketingCarrier: 'UA', operatingCarrier: 'UA', aircraftActual: 'B77W', status: 'flown', experience: 'confirmed_by_traveller', ...over });
const strings = view => [view.title, view.lead, view.storage, ...view.cards.flatMap(card => [card.title, card.body, card.action])];
// The only Latin words the copy may contain are the two file formats it names.
const ALLOWED_WORDS = new Set(['CSV', 'JSON']);

test('an empty archive is shown three doors and nothing else', () => {
  const view = firstRunView(blank());
  assert.equal(view.visible, true);
  assert.deepEqual(view.cards.map(card => card.id), ['paste', 'file', 'form']);
  assert.deepEqual(view.cards.map(card => card.door), ['ingest', 'import', 'add']);
  assert.deepEqual(view.cards, FIRST_RUN_CARDS);
  for (const text of strings(view)) assert.ok(text.trim().length > 0);
});

test('no card carries a sample flight, a placeholder number or a date', () => {
  for (const text of strings(firstRunView(blank()))) {
    assert.doesNotMatch(text, /[0-9０-９]/, `a digit in: ${text}`);
    assert.doesNotMatch(text, /\d{4}-\d{2}-\d{2}|\d{4}年|\d{1,2}月\d{1,2}日|\d{1,2}\/\d{1,2}/, `a date in: ${text}`);
    assert.doesNotMatch(text, /[A-Z]{2}\d{1,4}\b/, `a flight number in: ${text}`);
    for (const word of text.match(/[A-Za-z][A-Za-z0-9-]*/g) || []) {
      assert.ok(ALLOWED_WORDS.has(word), `"${word}" could be read as a code in: ${text}`);
    }
  }
});

test('the static section in the document carries no number either', () => {
  const html = readFileSync(new URL('../test/fixtures/retired/workspace.html.txt', import.meta.url), 'utf8');
  const start = html.indexOf('<section class="first-run"');
  assert.ok(start >= 0, 'the overview page carries the first-run section');
  const section = html.slice(start, html.indexOf('</section>', start));
  const text = section.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
  assert.doesNotMatch(text, /[0-9０-９]/, `a digit in: ${text}`);
  for (const word of text.match(/[A-Za-z][A-Za-z0-9-]*/g) || []) {
    assert.ok(['First', 'run'].includes(word), `"${word}" could be read as a code in: ${text}`);
  }
});

test('a leg, a draft, an open proposal or a dismissal hides the cards', () => {
  assert.equal(firstRunView({ ...blank(), flights: [leg({ status: 'scheduled', experience: 'unconfirmed' })] }).visible, false, 'a pending leg is still a leg the traveller wrote');
  assert.equal(firstRunView({ ...blank(), drafts: [{ id: 'd1' }] }).visible, false);
  assert.equal(firstRunView({ ...blank(), changeSets: [{ id: 'c1', status: 'proposed' }] }).visible, false);
  assert.equal(firstRunView({ ...blank(), changeSets: [{ id: 'c1', status: 'approved' }] }).visible, false);
  assert.equal(firstRunView({ ...blank(), changeSets: [{ id: 'c1', status: 'conflicted' }] }).visible, false);
  assert.equal(firstRunView({ ...blank(), settings: { firstRunDismissedAt: '2026-12-18T08:00:00.000Z' } }).visible, false);
  // A decided proposal is not a start: a rejected one leaves the archive empty.
  assert.equal(firstRunView({ ...blank(), changeSets: [{ id: 'c1', status: 'rejected' }] }).visible, true);
});

test('a read-only member and an offline read-only archive never see the cards', () => {
  assert.equal(firstRunView(blank(), { readOnly: true }).visible, false);
  assert.equal(firstRunView(blank(), { mode: 'workspace', readOnly: true }).visible, false);
});

test('the storage sentence names where the archive lives, and differs per mode', () => {
  const browser = storageSentence('browser');
  const node = storageSentence('node');
  const workspace = storageSentence('workspace');
  assert.equal(new Set([browser, node, workspace]).size, 3);
  assert.match(browser, /浏览器/);
  assert.match(node, /节点/);
  assert.match(workspace, /工作区/);
  assert.equal(firstRunView(blank(), { mode: 'workspace' }).storage, workspace);
  assert.equal(firstRunView(blank(), { mode: 'node' }).storage, node);
  for (const text of [browser, node, workspace]) assert.doesNotMatch(text, /[0-9０-９]/);
});

test('the first confirmed leg is named once, and only when the archive had none', () => {
  const first = leg();
  const later = leg({ id: 'f2', date: '2025-03-01', from: 'PVG', to: 'SZX' });
  assert.equal(firstConfirmedLeg([], [first, later]), first);
  assert.equal(firstConfirmedLeg([], [later, first]), first, 'the earliest date wins whatever the order');
  assert.equal(firstConfirmedLeg([], [later]), later);
  assert.equal(firstConfirmedLeg([first], [first, later]), null, 'the archive already had a confirmed leg');
  assert.equal(firstConfirmedLeg([], [leg({ status: 'scheduled', experience: 'unconfirmed' })]), null, 'a pending leg confirms nothing');
  assert.equal(firstConfirmedLeg([], []), null);
  assert.equal(firstConfirmedLeg(undefined, undefined), null);
});

test('the first-leg sentence names only what the leg carries', () => {
  const summary = firstLegSummary(leg(), { airportName: code => airports.get(code)?.[1] || '' });
  assert.equal(summary.route, 'SFO–PVG');
  assert.equal(summary.carrier, 'UA');
  assert.equal(summary.carrierAssumed, false);
  assert.equal(summary.aircraft, 'B77W');
  for (const part of ['SFO → PVG', airports.get('SFO')[1], airports.get('PVG')[1], '2024-12-01', '承运航司 UA', '机型 B77W', 'SFO–PVG']) {
    assert.ok(summary.text.includes(part), `${part} is missing from: ${summary.text}`);
  }
  // Nothing in the sentence comes from anywhere but the leg and the registry.
  const codes = summary.text.match(/\b[A-Z]{3}\b/g) || [];
  for (const code of codes) assert.ok(airports.has(code), `${code} is not an airport the registry knows`);
});

test('a missing field is reported as missing, never filled in', () => {
  const bare = firstLegSummary({ id: 'f1', from: 'SFO', to: 'PVG', status: 'flown' }, { airportName: () => '' });
  assert.match(bare.text, /日期未记录/);
  assert.match(bare.text, /承运航司未记录/);
  assert.match(bare.text, /机型未记录/);
  assert.doesNotMatch(bare.text, /[0-9]/);
  assert.equal(bare.carrier, '');
  assert.equal(bare.aircraft, '');
  // A leg without airports states no route rather than inventing one.
  const noRoute = firstLegSummary({ id: 'f1', date: '2024-12-01', status: 'flown' });
  assert.equal(noRoute.route, '');
  assert.match(noRoute.text, /机场未记录/);
  assert.doesNotMatch(noRoute.text, /–/);
});

test('an assumed carrier is stated as such', () => {
  const summary = firstLegSummary(leg({ operatingCarrier: undefined }), { airportName: () => '' });
  assert.equal(summary.carrier, 'UA');
  assert.equal(summary.carrierAssumed, true);
  assert.match(summary.text, /实际承运未记录，按票面航司 UA 显示/);
});

test('the dismissal is an optional settings key that an older file drops', () => {
  const archive = { version: 6, flights: [], missions: [], settings: { firstRunDismissedAt: '2026-12-18T08:00:00.000Z', unknown: 'x' } };
  assert.deepEqual(normalizeArchive(archive, airports).settings, { firstRunDismissedAt: '2026-12-18T08:00:00.000Z' });
  assert.deepEqual(normalizeArchive({ version: 6, flights: [], missions: [] }, airports).settings, {});
  assert.equal('settings' in downgradeArchive(archive, { to: 3 }), false);
  assert.equal('settings' in downgradeArchive(archive, { to: 6 }), true);
  // A preference must never cost a traveller the ledger.
  assert.deepEqual(normalizeArchive({ ...archive, settings: { firstRunDismissedAt: 'yesterday' } }, airports).settings, {});
  assert.deepEqual(normalizeArchive({ ...archive, settings: 'nope' }, airports).settings, {});
});
