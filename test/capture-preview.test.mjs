import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createDraft,
  homeBlocked,
  mountItinerary,
  mountReview,
  previewModel,
  renderSegments,
  reviewableText,
  withdrawPreview,
} from '../src/next/capture-preview.mjs';
import { parseItinerary, planIngest } from '../src/ingest.mjs';
import { selectLanguage } from '../src/next/messages.mjs';
import { createSelection, TEXT_MAX_CHARS } from '../src/next/selection.mjs';

// Enough of a document for the review's views. Hidden and disabled controls
// take no focus, as in a browser.
class Element {
  constructor(tag, ownerDocument) {
    this.tagName = String(tag).toUpperCase();
    this.ownerDocument = ownerDocument;
    this.attributes = new Map();
    this.children = [];
    this.parentNode = null;
    this.hidden = false;
    this.disabled = false;
    this.value = '';
    this.textContent = '';
    this.className = '';
    this.listeners = new Map();
  }
  setAttribute(name, value) {
    this.attributes.set(name, String(value));
    if (name === 'id') this.id = String(value);
  }
  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }
  append(...nodes) {
    for (const node of nodes) {
      if (!node) continue;
      if (node.parentNode) node.parentNode.children = node.parentNode.children.filter((child) => child !== node);
      node.parentNode = this;
      this.children.push(node);
    }
  }
  replaceChildren(...nodes) {
    for (const child of this.children) child.parentNode = null;
    this.children = [];
    this.append(...nodes);
  }
  addEventListener(type, handler) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(handler);
  }
  contains(node) {
    for (let at = node; at; at = at.parentNode) if (at === this) return true;
    return false;
  }
  focus() {
    if (!this.disabled && !this.hidden) this.ownerDocument.activeElement = this;
  }
  // A dialog opens and closes, and a node leaves its parent, as in a browser.
  showModal() {
    this.open = true;
  }
  close() {
    this.open = false;
  }
  remove() {
    if (!this.parentNode) return;
    this.parentNode.children = this.parentNode.children.filter((child) => child !== this);
    this.parentNode = null;
  }
}
const document = { activeElement: null, createElement: (tag) => new Element(tag, document) };
document.body = new Element('body', document);
globalThis.document = document;

const all = (root, predicate) => {
  const found = [];
  const visit = (node) => {
    if (predicate(node)) found.push(node);
    for (const child of node.children) visit(child);
  };
  visit(root);
  return found;
};
const text = (root) => [root.textContent, ...root.children.map(text)].join(' ');
const buttons = (root, label) => all(root, (node) => node.tagName === 'BUTTON' && (label === undefined || node.textContent === label));

const SOURCE = '3月2日 上海 香港';
// One parsed leg, as the domain's parse and plan return it: redacted excerpts
// and normalized fields only.
const sample = () => ({
  epoch: 3,
  parsed: {
    format: 'text',
    segments: [{
      index: 1,
      status: 'ready',
      text: '3月2日 上海—香港 MU***',
      fields: { date: '2026-03-02', from: 'SHA', to: 'HKG', proposedStatus: 'unknown' },
      spans: [{ field: 'date', quote: '3月2日' }],
      choices: { from: ['SHA', 'PVG'] },
      problems: ['没有识别到日期。'],
      warnings: [],
    }],
    warnings: [],
  },
  plan: {
    items: [{}], needsInput: 0, duplicates: 0,
    conflicts: [{ column: 'date', existingValue: '2026-03-01', incomingValue: '2026-03-02' }],
    redactions: [{}, {}], invalid: [], pendingUnknown: true, drafts: [{}],
  },
});

// Records every call: these tests assert what reached the archive.
function archiveDouble(options = {}) {
  const calls = { parse: [], file: [], choose: [], clear: 0 };
  const archive = {
    epoch: 3,
    calls,
    preview: null,
    async parse(value) {
      calls.parse.push(value);
      archive.preview = sample();
      return archive.preview;
    },
    choose(index, field, value) {
      calls.choose.push([index, field, value]);
    },
    clearPreview() {
      calls.clear++;
      archive.preview = null;
    },
    async file(expectedEpoch, reviewed) {
      calls.file.push({ expectedEpoch, reviewed: reviewed === archive.preview });
      if (options.file) return options.file();
      archive.preview = null;
      return { outcome: 'proposed' };
    },
  };
  return archive;
}

function reviewRig(options = {}) {
  const archive = archiveDouble(options);
  const updates = [];
  const reasons = [];
  const draft = createDraft({ generation: 1 }, SOURCE);
  let live = true;
  const review = mountReview({
    archive, draft, writable: () => true, isCurrent: () => live,
    onUpdate: (reason) => { updates.push(draft.preview); reasons.push(reason); },
    transfer: options.transfer, clears: options.clears,
  });
  return { archive, draft, review, updates, reasons, end: () => { live = false; } };
}

function homeRig(options = {}) {
  const archive = archiveDouble(options);
  const scope = new AbortController();
  const owner = options.owner || { generation: 1, current: null, disposed: false };
  const draft = createDraft(owner);
  let live = true;
  // The selection generation matters only while the text comes from a record.
  const isCurrent = () => live && !owner.disposed &&
    (!draft.record || (draft.record === owner.current && draft.generation === owner.generation));
  const mount = () => mountItinerary({
    archive, draft, owner, isCurrent, scope, writable: () => options.writable ?? true, transfer: options.transfer,
    isBlocked: options.isBlocked,
  });
  return { archive, scope, owner, draft, mount, end: () => { live = false; } };
}

const file = (bytes, name, type) => new File([bytes], name, { type });

selectLanguage('zh');

test('the preview model is frozen and speaks the interface language', () => {
  selectLanguage('zh');
  const zh = previewModel(sample());
  assert.equal(zh.legs[0].title, '第 1 段 · 可复核');
  assert.equal(zh.counts[0].label + ' · ' + zh.counts[0].count, '拟变更 · 1');
  assert.equal(zh.conflicts[0].text, '冲突字段 · 日期 · 档案 2026-03-01 / 本次 2026-03-02');
  assert.equal(zh.drafts, 1);
  assert.throws(() => { zh.legs[0].title = 'changed'; }, TypeError);

  selectLanguage('en');
  const en = previewModel(sample());
  assert.equal(en.legs[0].title, 'Leg 1 · Ready for review');
  assert.equal(en.legs[0].fields[0].label, 'Date');
  assert.equal(en.legs[0].messages[0], 'Departure date missing.');
  assert.equal(en.conflicts[0].text, 'Conflict · Date · Archive 2026-03-01 / Incoming 2026-03-02');
  selectLanguage('zh');
});

test('renderSegments resolves a candidate through the injected callback or stays read-only', () => {
  selectLanguage('en');
  const chosen = [];
  const root = renderSegments(sample(), (index, field, value) => chosen.push([index, field, value]));
  const picks = buttons(root);
  assert.deepEqual(picks.map((button) => button.textContent), ['From · SHA', 'From · PVG']);
  assert.equal(picks[0].getAttribute('aria-pressed'), 'true');
  picks[0].onclick();
  picks[1].onclick();
  assert.deepEqual(chosen, [[0, 'from', 'PVG']]);
  assert.match(text(root), /Leg 1 · Ready for review/);
  assert.ok(buttons(renderSegments(sample(), null)).every((button) => button.disabled));
  selectLanguage('zh');
});

test('a document cut short by the owner is refused as a whole', () => {
  assert.equal(reviewableText('pasted'), 'pasted');
  assert.equal(reviewableText({ kind: 'text', text: 'a\r\nb', truncated: false }), 'a\r\nb');
  assert.equal(reviewableText({ kind: 'text', text: 'a'.repeat(10), truncated: true }), null);
  assert.equal(reviewableText({ kind: 'pdf' }), null);
  assert.equal(reviewableText(null), null);
});

test('a preview writes nothing and says that nothing is saved', async () => {
  selectLanguage('zh');
  const { archive, draft, review } = reviewRig();
  assert.equal(review.notice.textContent, '请核对原文。预览不会保存或提交研究。');
  assert.equal(review.save.hidden, true);
  await review.preview();
  assert.deepEqual(archive.calls.parse, [SOURCE]);
  assert.equal(archive.calls.file.length, 0);
  assert.equal(draft.preview, archive.preview);
  assert.equal(review.notice.textContent, '以下为脱敏预览，尚未保存。');
  assert.equal(review.save.hidden, false);
  assert.equal(review.check.hidden, true);
});

test('one reviewed preview is filed once, however often save is pressed', async () => {
  const { archive, review } = reviewRig();
  await review.preview();
  await Promise.all([review.saveDraft(), review.saveDraft()]);
  assert.equal(archive.calls.file.length, 1);
  assert.equal(archive.calls.file[0].expectedEpoch, 3);
  assert.equal(archive.calls.file[0].reviewed, true);
  assert.equal(review.save.hidden, true);
});

test('a failed validation keeps the text and withdraws the stale preview', async () => {
  selectLanguage('zh');
  const { archive, draft, review } = reviewRig({ file: () => { throw new Error('Invalid candidate.'); } });
  await review.preview();
  await review.saveDraft();
  assert.equal(archive.calls.file.length, 1);
  assert.equal(draft.text, SOURCE);
  assert.equal(draft.preview, null);
  assert.equal(archive.preview, null);
  assert.equal(review.alert.textContent, '无效的候选项。');
  assert.equal(review.alert.hidden, false);
  assert.equal(review.save.hidden, true);
  assert.equal(review.check.hidden, false);
  assert.equal(review.notice.textContent, '请核对原文。预览不会保存或提交研究。');
  // Nothing is retried on its own.
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(archive.calls.file.length, 1);
});

test('a revision conflict keeps the text and asks for a new preview', async () => {
  selectLanguage('zh');
  const { archive, draft, review } = reviewRig({
    file: () => { throw new Error('Archive changed; review again.'); },
  });
  await review.preview();
  await review.saveDraft();
  assert.equal(draft.text, SOURCE);
  assert.equal(draft.saved, null);
  assert.equal(draft.preview, null);
  assert.equal(review.alert.textContent, '档案已变化，请重新预览后再保存。');
});

test('editing the text makes the previous save unusable', async () => {
  const { archive, draft, review } = reviewRig();
  await review.preview();
  const clears = archive.calls.clear;
  review.edit('3月3日 北京 东京');
  assert.equal(archive.calls.clear, clears + 1);
  assert.equal(draft.preview, null);
  assert.equal(review.save.hidden, true);
  await review.saveDraft();
  assert.equal(archive.calls.file.length, 0);
});

test('a preview that lands after the session ended is not applied', async () => {
  const { draft, review, end } = reviewRig();
  const pending = review.preview();
  end();
  await pending;
  assert.equal(draft.preview, null);
  assert.equal(review.notice.textContent, '');
});

test('a save reports the proposal status and leaves approval to the traveller', async () => {
  selectLanguage('en');
  const { review, draft } = reviewRig();
  await review.preview();
  await review.saveDraft();
  assert.equal(draft.saved, 'proposed');
  assert.equal(review.notice.textContent, 'Draft saved. Proposal pending approval. No flights added.');
  assert.equal(review.approvals.hidden, false);
  assert.equal(review.approvals.href, '#/capture');
  assert.equal(review.save.hidden, true);
  selectLanguage('zh');
});

test('an unrecognised save outcome is reported as unknown, never as success', async () => {
  selectLanguage('en');
  const { review, draft } = reviewRig({ file: () => ({}) });
  await review.preview();
  await review.saveDraft();
  assert.equal(draft.saved, 'unknown');
  assert.equal(review.notice.textContent, 'Save outcome Unknown. Reload the archive and check; nothing was retried.');
  selectLanguage('zh');
});

test('a candidate is resolved through the panel and keeps its focus key', async () => {
  const { archive, draft, review, updates } = reviewRig();
  await review.preview();
  const before = updates.length;
  buttons(review.results, '出发 · PVG')[0].onclick();
  assert.deepEqual(archive.calls.choose, [[0, 'from', 'PVG']]);
  assert.equal(draft.focus, 'choice:0:from:PVG');
  assert.equal(updates.length, before + 1);
});

test('a static or viewer session never gets a writable disclosure', () => {
  assert.equal(homeRig({ writable: false }).mount(), null);
  const ended = homeRig();
  ended.end();
  assert.equal(ended.mount(), null);
});

test('a loaded document and the same pasted text reach one explicit preview', async () => {
  const record = { kind: 'text', truncated: false, text: '3月2日 上海—香港\r\nMU***', name: 'trip.txt' };
  const loaded = homeRig();
  loaded.owner.current = record;
  const first = loaded.mount();
  assert.equal(first.toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(document.activeElement, null, 'a closed disclosure takes no focus');
  assert.equal(first.load(record), true);
  assert.equal(first.toggle.getAttribute('aria-expanded'), 'true');
  assert.equal(first.input.value, record.text);
  assert.equal(loaded.archive.calls.parse.length, 0, 'loading never parses');
  assert.equal(document.activeElement, first.review.check);
  await first.review.preview();
  assert.deepEqual(loaded.archive.calls.parse, [record.text]);

  const pasted = homeRig();
  const second = pasted.mount();
  second.expand('input');
  second.input.value = record.text;
  second.input.oninput();
  await second.review.preview();
  assert.deepEqual(pasted.archive.calls.parse, [record.text]);
});

test('a document over the limit is refused whole and never parsed', () => {
  selectLanguage('zh');
  const record = { kind: 'text', truncated: true, text: 'a'.repeat(TEXT_MAX_CHARS), name: 'big.txt' };
  const home = homeRig();
  home.owner.current = record;
  const itinerary = home.mount();
  assert.equal(itinerary.load(record), false);
  assert.equal(itinerary.input.value, '');
  assert.equal(home.draft.record, null);
  assert.equal(itinerary.review.alert.textContent, '文本超过 20,000 字符，未载入。请拆分文件后重试。');
  assert.equal(home.archive.calls.parse.length, 0);
});

test('an open disclosure survives a re-mount and cancel restores focus', () => {
  const home = homeRig();
  const first = home.mount();
  first.expand('input');
  first.input.value = SOURCE;
  first.input.oninput();
  first.input.focus();
  assert.equal(document.activeElement, first.input);

  // An interface-language change renders home again from the same draft.
  selectLanguage('en');
  const second = home.mount();
  assert.equal(second.toggle.getAttribute('aria-expanded'), 'true');
  assert.equal(second.element.getAttribute('data-open'), 'true');
  assert.equal(second.input.value, SOURCE);
  assert.equal(second.toggle.textContent, 'Paste or load itinerary text');
  assert.equal(document.activeElement, second.input);

  second.cancel();
  assert.equal(second.toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(second.element.getAttribute('data-open'), 'false');
  assert.equal(home.draft.text, '');
  assert.equal(document.activeElement, second.toggle);
  selectLanguage('zh');
});

test('leaving the visit clears the raw text from memory', () => {
  const home = homeRig();
  const itinerary = home.mount();
  itinerary.expand('input');
  itinerary.input.value = 'keep this private';
  itinerary.input.oninput();
  home.scope.abort();
  assert.equal(home.draft.text, '');
  assert.equal(itinerary.input.value, '');
});

test('an oversized paste is refused and leaves the current text in place', () => {
  selectLanguage('en');
  const itinerary = homeRig().mount();
  itinerary.expand('input');
  itinerary.input.value = 'abc';
  itinerary.input.selectionStart = itinerary.input.selectionEnd = 3;
  let prevented = 0;
  const paste = (length) => itinerary.input.onpaste({
    clipboardData: { getData: () => 'x'.repeat(length) }, preventDefault: () => { prevented++; },
  });
  paste(TEXT_MAX_CHARS);
  assert.equal(prevented, 1);
  assert.equal(itinerary.review.alert.textContent, 'Over 20,000 characters. Paste in smaller batches.');
  assert.equal(itinerary.input.value, 'abc');
  paste(10);
  assert.equal(prevented, 1);
  selectLanguage('zh');
});

test('a UTF-8 document keeps its BOM-free line breaks; invalid bytes never reach the review', async () => {
  const owner = createSelection({ createObjectUrl: () => '', revokeObjectUrl: () => {} });
  const encode = (value) => new TextEncoder().encode(value);
  const bom = new Uint8Array([0xef, 0xbb, 0xbf, ...encode('3月2日 上海—香港\r\nMU***')]);
  await owner.select(file(bom, 'trip.txt', 'text/plain'), { kind: 'document' });
  assert.equal(owner.current.truncated, false);
  assert.equal(owner.current.text, '3月2日 上海—香港\r\nMU***');

  const home = homeRig({ owner });
  const itinerary = home.mount();
  assert.equal(itinerary.load(owner.current), true);
  await itinerary.review.preview();
  assert.deepEqual(home.archive.calls.parse, ['3月2日 上海—香港\r\nMU***']);

  const refused = async (bytes, code) => {
    const error = await owner.select(file(bytes, 'bad.txt', 'text/plain'), { kind: 'document' }).catch((caught) => caught);
    assert.equal(error?.code, code);
  };
  await refused(new Uint8Array([0x33, 0xff, 0xfe]), 'encoding');
  await refused(encode('a\u0000b'), 'binary');
  await owner.select(file(encode('字'.repeat(TEXT_MAX_CHARS + 1)), 'long.txt', 'text/plain'), { kind: 'document' });
  // The over-long document is selected but cut short, so the review refuses it whole.
  assert.equal(owner.current.truncated, true);
  assert.equal(itinerary.load(owner.current), false);
  assert.equal(home.archive.calls.parse.length, 1);
});

test('the Capture link belongs to a host that takes the draft over; only a plain click hands it over', async () => {
  selectLanguage('zh');
  const handed = [];
  const plain = { button: 0 };
  const home = reviewRig({ transfer: (draft) => handed.push(draft) });
  assert.equal(home.review.more.href, '#/capture');
  assert.equal(home.review.more.textContent, '录入与复核');
  assert.equal(home.review.more.hidden, false);
  home.review.more.onclick(plain);
  assert.deepEqual(handed, [home.draft], 'the draft itself is handed over, in memory');
  for (const event of [{ ctrlKey: true }, { metaKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }, { button: 2 }]) {
    home.review.more.onclick(event);
  }
  assert.equal(handed.length, 1, 'a modified click or another button stays the browser\'s own link');
  home.end();
  home.review.more.onclick(plain);
  assert.equal(handed.length, 1, 'nothing is handed over after the visit ended');

  // While a save runs, and once it has succeeded, the draft is no longer handed over.
  const saved = reviewRig({ transfer: (draft) => handed.push(draft) });
  await saved.review.preview();
  const saving = saved.review.saveDraft();
  assert.equal(saved.review.more.hidden, true);
  saved.review.more.onclick(plain);
  await saving;
  assert.equal(saved.review.more.hidden, false);
  saved.review.more.onclick(plain);
  assert.equal(handed.length, 1, 'a draft that is being saved, or was saved, is not handed over');
  assert.equal(saved.archive.calls.file.length, 1, 'the link saves nothing by itself');
});

test('a host without a hand-over, such as the Capture page, shows the approvals link only', () => {
  const capture = reviewRig();
  assert.equal(capture.review.more, null);
  const links = all(capture.review.element, (node) => node.tagName === 'A');
  assert.equal(links.length, 1);
  assert.equal(links[0], capture.review.approvals);
});

test('the home disclosure hands its draft over through the same Capture link', () => {
  const handed = [];
  const home = homeRig({ transfer: (draft) => handed.push(draft) });
  const itinerary = home.mount();
  assert.equal(itinerary.review.more.href, '#/capture');
  itinerary.review.more.onclick({ button: 0 });
  assert.deepEqual(handed, [home.draft]);
  // Without a hand-over the disclosure has the approvals link only.
  const plain = homeRig().mount();
  assert.equal(plain.review.more, null);
});

test('Escape closes the disclosure, keeps the text and brings focus back to the Paste control', () => {
  const home = homeRig();
  const itinerary = home.mount();
  const paste = document.createElement('a');
  itinerary.open(paste);
  assert.equal(itinerary.toggle.getAttribute('aria-expanded'), 'true');
  assert.equal(document.activeElement, itinerary.input, 'opening on a paste puts focus on the text');
  itinerary.input.value = SOURCE;
  itinerary.input.oninput();
  const [escape] = itinerary.element.listeners.get('keydown');
  let consumed = 0;
  const event = () => ({ key: 'Escape', preventDefault: () => consumed++, stopPropagation: () => consumed++ });
  escape(event());
  assert.equal(itinerary.toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(itinerary.region.hidden, true);
  assert.equal(home.draft.text, SOURCE, 'closing keeps the text; only Cancel discards it');
  assert.equal(document.activeElement, paste);
  assert.equal(consumed, 2, 'the disclosure consumes the Escape it acted on');

  // A save in progress keeps the disclosure open and leaves the key alone.
  itinerary.open(paste);
  home.draft.saving = true;
  escape(event());
  assert.equal(itinerary.toggle.getAttribute('aria-expanded'), 'true');
  assert.equal(consumed, 2);
  home.draft.saving = false;

  // Cancel discards the text and returns focus to the same control.
  itinerary.cancel();
  assert.equal(itinerary.toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(home.draft.text, '');
  assert.equal(document.activeElement, paste);

  // An opener that has left the page is not focused; the trigger takes its place.
  let focused = 0;
  itinerary.open({ focus: () => focused++, isConnected: false });
  escape(event());
  assert.equal(focused, 0);
  assert.equal(document.activeElement, itinerary.toggle);
});

test('the host is told why the shared review changed', async () => {
  const rig = reviewRig();
  rig.review.edit(SOURCE);
  await rig.review.preview();
  rig.review.choose('choice:0:from:SHA', false);
  await rig.review.saveDraft();
  assert.deepEqual(rig.reasons, ['edit', 'preview', 'choose', 'save']);
});

test('a host can keep its own clear control for some previews and show a preview it produced', () => {
  const rig = reviewRig({ clears: (previewed) => previewed.parsed.format === 'text' });
  rig.review.edit(SOURCE);
  assert.equal(rig.review.clear.hidden, true, 'nothing to clear before a preview');
  rig.draft.preview = sample();
  rig.draft.preview.parsed.format = 'ics';
  rig.review.draw();
  assert.equal(rig.review.clear.hidden, true, 'the host keeps its own control for a file preview');
  assert.equal(rig.review.save.hidden, false, 'the save stays with the review');
  rig.draft.preview = sample();
  rig.review.draw();
  assert.equal(rig.review.clear.hidden, false);

  // A file the host parsed by an explicit action replaces the text that was there.
  const produced = sample();
  rig.review.show(produced);
  assert.equal(rig.draft.preview, produced);
  assert.equal(rig.draft.text, '');
  assert.equal(rig.draft.saved, null);
  assert.equal(rig.review.results.hidden, false);
  assert.equal(rig.review.check.hidden, true);
  assert.equal(rig.archive.calls.parse.length, 0, 'showing is not a second parse');
  assert.equal(rig.archive.calls.file.length, 0, 'showing saves nothing');
});

test('after a save the home disclosure says what became of it, and keeps the text out of Capture', async () => {
  selectLanguage('zh');
  const handed = [];
  const home = homeRig({ transfer: (draft) => handed.push(draft) });
  const itinerary = home.mount();
  itinerary.open();
  itinerary.input.value = SOURCE;
  itinerary.input.oninput();
  assert.equal(itinerary.review.notice.textContent, '请核对原文。预览不会保存或提交研究。');
  await itinerary.review.preview();
  assert.equal(itinerary.review.notice.textContent, '以下为脱敏预览，尚未保存。');
  assert.equal(home.archive.calls.file.length, 0, 'a preview writes nothing');
  const saving = itinerary.review.saveDraft();
  assert.equal(itinerary.review.notice.textContent, '正在保存…');
  await saving;
  assert.equal(home.draft.saved, 'proposed');
  assert.equal(itinerary.review.notice.textContent, '草稿已保存，提案待审批。航班尚未写入。');
  assert.equal(itinerary.review.approvals.hidden, false);
  assert.equal(itinerary.review.approvals.href, '#/capture');
  assert.equal(itinerary.review.save.hidden, true);
  assert.equal(itinerary.input.hidden, true);
  assert.equal(home.draft.text, '', 'the saved text does not linger');
  itinerary.review.more.onclick({ button: 0 });
  assert.equal(handed.length, 0, 'a saved draft is not handed over to Capture');
  assert.equal(home.archive.calls.file.length, 1);
});

// The rule of main's review window: an itinerary still open in Capture takes
// precedence over a new import. These tests stand where the rule runs — the
// home disclosure and the host's withdrawal on leaving home — because the
// archive controller itself does not change for it.
const CAPTURE_FIRST_ZH = '录入页还有未完成的行程。请先完成或清除，再导入新的文本。';
const CAPTURE_FIRST_EN = 'An itinerary is still open in Capture. Finish or clear it before importing new text.';
// A home draft whose host reads the rule the way src/next/main.mjs does: from
// Capture's text and the one preview the controller holds. `capture.text`
// stands for the text Capture's own draft keeps between saves.
function ruledHome(captureText = '') {
  const handed = [];
  const capture = { text: captureText };
  const home = homeRig({
    transfer: (draft) => handed.push(draft),
    isBlocked: () => homeBlocked({
      captureText: capture.text, preview: home.archive.preview, draftPreview: home.draft.preview,
    }),
  });
  return { ...home, handed, capture };
}

test('Capture text or a preview the controller holds for Capture blocks a home import; the draft’s own preview does not', () => {
  const own = sample(), foreign = sample();
  assert.equal(homeBlocked({ captureText: '', preview: null, draftPreview: null }), false);
  assert.equal(homeBlocked({ captureText: '', preview: own, draftPreview: own }), false, 'the preview the draft produced is not a block');
  assert.equal(homeBlocked({ captureText: '', preview: foreign, draftPreview: own }), true, 'the controller holds a preview the draft did not produce');
  assert.equal(homeBlocked({ captureText: '', preview: foreign, draftPreview: null }), true);
  assert.equal(homeBlocked({ captureText: '2024-03-01 PVG → HKG MU501', preview: null, draftPreview: null }), true);
  assert.equal(homeBlocked({ captureText: '2024-03-01 PVG → HKG MU501', preview: own, draftPreview: own }), true, 'Capture’s text comes first');
});

test('a blocked home disclosure previews, saves, hands over and imports nothing, and says so in both languages', async () => {
  const home = ruledHome('2024-03-01 PVG → HKG MU501');
  const itinerary = home.mount();
  itinerary.open();
  assert.equal(itinerary.input.hidden, true);
  assert.equal(itinerary.review.check.hidden, true);
  assert.equal(itinerary.review.notice.textContent, CAPTURE_FIRST_ZH);
  await itinerary.review.preview();
  await itinerary.review.saveDraft();
  itinerary.review.more.onclick({ button: 0 });
  assert.equal(home.archive.calls.parse.length, 0, 'nothing is parsed');
  assert.equal(home.archive.calls.file.length, 0, 'nothing is saved');
  assert.equal(home.handed.length, 0, 'the link does not overwrite Capture’s text with a hand-over');
  assert.equal(itinerary.load(file([SOURCE], 'itinerary.txt', 'text/plain')), false, 'a document import is not accepted');
  assert.equal(home.draft.text, '', 'no text is taken in');
  assert.equal(home.archive.calls.clear, 0, 'nothing of the controller’s is withdrawn');
  selectLanguage('en');
  try {
    assert.equal(home.mount().review.notice.textContent, CAPTURE_FIRST_EN);
  } finally {
    selectLanguage('zh');
  }
});

test('the home draft’s own preview does not block it, and a block lifts when Capture’s text is cleared', async () => {
  const home = ruledHome('2024-03-01 PVG → HKG MU501');
  const itinerary = home.mount();
  itinerary.open();
  itinerary.input.value = SOURCE;
  itinerary.input.oninput();
  await itinerary.review.preview();
  assert.equal(home.archive.calls.parse.length, 0, 'blocked by Capture’s text');
  home.capture.text = '';
  itinerary.refresh();
  assert.equal(itinerary.input.hidden, false);
  assert.equal(itinerary.review.check.hidden, false);
  assert.equal(itinerary.review.notice.textContent, '请核对原文。预览不会保存或提交研究。');
  itinerary.input.value = SOURCE;
  itinerary.input.oninput();
  await itinerary.review.preview();
  assert.equal(home.archive.calls.parse.length, 1, 'released, the same text previews');
  assert.equal(itinerary.review.results.hidden, false);
  assert.equal(itinerary.review.save.hidden, false);
  assert.equal(home.archive.preview, home.draft.preview, 'the controller holds the draft’s own preview');
  assert.equal(itinerary.review.notice.textContent, '以下为脱敏预览，尚未保存。');
});

test('a hand-over leaves the draft’s own preview in the controller, next to its text, for Capture', async () => {
  const home = ruledHome();
  const itinerary = home.mount();
  itinerary.open();
  itinerary.input.value = SOURCE;
  itinerary.input.oninput();
  await itinerary.review.preview();
  const clears = home.archive.calls.clear;
  itinerary.review.more.onclick({ button: 0 });
  assert.deepEqual(home.handed, [home.draft]);
  assert.equal(home.archive.calls.clear, clears, 'the preview travels with the text');
  assert.equal(home.archive.preview, home.draft.preview);
});

test('blocked is read again when an action runs, not only when the panel drew', async () => {
  const home = ruledHome();
  const itinerary = home.mount();
  itinerary.open();
  assert.equal(itinerary.review.check.hidden, false);
  // A file Capture started parsing lands in the controller after home was
  // drawn, and nothing draws home again.
  const foreign = sample();
  home.archive.preview = foreign;
  assert.equal(itinerary.review.check.hidden, false, 'the panel has not drawn again');
  await itinerary.review.preview();
  itinerary.review.more.onclick({ button: 0 });
  assert.equal(home.archive.calls.parse.length, 0, 'the preview is refused as it runs');
  assert.equal(home.handed.length, 0, 'the hand-over is refused as it runs');
  assert.equal(itinerary.load(file([SOURCE], 'itinerary.txt', 'text/plain')), false, 'the import is refused as it runs');
  assert.equal(home.archive.calls.clear, 0, 'Capture’s preview stays in the controller');
  assert.equal(home.archive.preview, foreign);
  assert.equal(home.draft.text, '', 'no text is taken in');
});

test('a block that arrives after a preview hides the result and the save, and leaves no old preview', async () => {
  const home = ruledHome();
  const itinerary = home.mount();
  itinerary.open();
  itinerary.input.value = SOURCE;
  itinerary.input.oninput();
  await itinerary.review.preview();
  assert.equal(itinerary.review.results.hidden, false);
  assert.equal(itinerary.review.save.hidden, false);
  // The controller moved on to a preview of Capture's while the page stayed.
  const foreign = sample();
  home.archive.preview = foreign;
  itinerary.refresh();
  assert.equal(itinerary.review.results.hidden, true);
  assert.equal(itinerary.review.save.hidden, true);
  assert.equal(itinerary.review.check.hidden, true);
  assert.equal(itinerary.input.hidden, true);
  assert.equal(itinerary.review.notice.textContent, CAPTURE_FIRST_ZH);
  assert.equal(home.draft.preview, null, 'the old preview is not kept for later');
  await itinerary.review.saveDraft();
  assert.equal(home.archive.calls.file.length, 0, 'nothing of it is saved');
  itinerary.cancel();
  assert.equal(home.archive.preview, foreign, 'Cancel while blocked withdraws nothing of Capture’s');
});

test('leaving home withdraws the home draft’s preview only; Capture then shows empty text and no preview', () => {
  // Home previewed, and the traveller leaves by navigation.
  const home = homeRig();
  const own = sample();
  home.draft.preview = home.archive.preview = own;
  withdrawPreview(home.archive, home.draft);
  assert.equal(home.archive.preview, null);
  assert.equal(home.archive.calls.clear, 1);
  // What capture() mounts next: Capture's text is empty and the controller
  // holds nothing, so there is no result and nothing to save.
  const capture = mountReview({ archive: home.archive, draft: createDraft(null, '', null), isCurrent: () => true, writable: () => true });
  assert.equal(capture.results.hidden, true);
  assert.equal(capture.save.hidden, true);
  // A preview Capture produced itself, such as a file or barcode preview,
  // is not the home draft's to withdraw.
  const other = homeRig();
  const foreign = sample();
  other.archive.preview = foreign;
  withdrawPreview(other.archive, other.draft);
  withdrawPreview(other.archive, null);
  assert.equal(other.archive.calls.clear, 0);
  assert.equal(other.archive.preview, foreign);
});

test('a saved Capture draft leaves no text for its host to keep, as on main', async () => {
  const rig = reviewRig();
  await rig.review.preview();
  await rig.review.saveDraft();
  assert.equal(rig.draft.text, '');
  assert.equal(rig.reasons.at(-1), 'save', 'the host is told after the save and copies the empty text');
});
