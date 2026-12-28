import test from 'node:test';
import assert from 'node:assert/strict';
import { attachEntityCombobox, createSuggestionIndex, SUGGESTION_LIMIT } from '../src/shell/entity-combobox.mjs';

class FakeEvent {
  constructor(type, { bubbles = false } = {}) {
    this.type = type;
    this.bubbles = bubbles;
    this.defaultPrevented = false;
    this.propagationStopped = false;
    this.isComposing = false;
  }
  preventDefault() { this.defaultPrevented = true; }
  stopPropagation() { this.propagationStopped = true; }
}

class FakeElement {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.attributes = new Map();
    this.dataset = {};
    this.children = [];
    this.parentNode = null;
    this.listeners = new Map();
    this.style = {};
    this.value = '';
    this.hidden = false;
    this._classes = new Set();
    this._textContent = '';
  }
  get className() { return [...this._classes].join(' '); }
  set className(value) { this._classes = new Set(String(value || '').split(/\s+/).filter(Boolean)); }
  get classList() {
    const element = this;
    return {
      add(...names) { for (const name of names) element._classes.add(name); },
      remove(...names) { for (const name of names) element._classes.delete(name); },
      contains(name) { return element._classes.has(name); },
      toggle(name, force) {
        const on = force === undefined ? !element._classes.has(name) : Boolean(force);
        if (on) element._classes.add(name); else element._classes.delete(name);
        return on;
      },
    };
  }
  get textContent() { return this._textContent; }
  set textContent(value) { this._textContent = String(value ?? ''); }
  setAttribute(name, value) {
    this.attributes.set(name, String(value));
    if (name === 'id') this.id = String(value);
    if (name === 'class') this.className = value;
  }
  getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null; }
  hasAttribute(name) { return this.attributes.has(name); }
  removeAttribute(name) { this.attributes.delete(name); }
  append(...nodes) {
    for (const node of nodes) {
      if (!node) continue;
      if (node.tagName === '#FRAGMENT') {
        for (const child of [...node.children]) this.append(child);
        continue;
      }
      if (node.parentNode && node.parentNode.children) {
        node.parentNode.children = node.parentNode.children.filter(child => child !== node);
      }
      node.parentNode = this;
      this.children.push(node);
    }
  }
  replaceChildren(...nodes) {
    for (const child of this.children) child.parentNode = null;
    this.children = [];
    this.append(...nodes);
  }
  insertBefore(node, reference) {
    if (node.parentNode && node.parentNode.children) {
      node.parentNode.children = node.parentNode.children.filter(child => child !== node);
    }
    const index = this.children.indexOf(reference);
    node.parentNode = this;
    if (index === -1) this.children.push(node);
    else this.children.splice(index, 0, node);
  }
  addEventListener(type, listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(listener);
  }
  dispatchEvent(event) {
    try { event.target = this; } catch { /* native Event.target is read-only */ }
    for (const listener of this.listeners.get(event.type) || []) listener(event);
    if (event.bubbles && this.parentNode) this.parentNode.dispatchEvent(event);
    return !event.defaultPrevented;
  }
  contains(node) {
    for (let current = node; current; current = current.parentNode) {
      if (current === this) return true;
    }
    return false;
  }
  getBoundingClientRect() { return { left: 0, top: 0, right: 300, bottom: 40, width: 300, height: 40 }; }
  scrollIntoView() {}
}

class FakeDocument {
  removeEventListener(type, listener) {
    this.listeners.set(type, this.listeners.get(type).filter(value => value !== listener));
  }
  constructor() {
    this.activeElement = null;
    this.listeners = new Map();
  }
  createElement(tag) { return new FakeElement(tag); }
  createDocumentFragment() { return new FakeElement('#fragment'); }
  addEventListener(type, listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(listener);
  }
}

function withDom(run) {
  const previousDocument = globalThis.document;
  const previousWindow = globalThis.window;
  const document = new FakeDocument();
  globalThis.document = document;
  globalThis.window = { innerWidth: 1024, setTimeout: () => 1, clearTimeout: () => {} };
  return Promise.resolve()
    .then(() => run(document))
    .finally(() => {
      globalThis.document = previousDocument;
      globalThis.window = previousWindow;
    });
}

test('combobox renders a capped list, narrows as the user types and selects by keyboard', () => withDom(async document => {
  const label = document.createElement('label');
  const input = document.createElement('input');
  input.id = 'airport-input';
  label.append(input);
  let inputEvents = 0;
  let changeEvents = 0;
  let selected = null;
  input.addEventListener('input', () => { inputEvents += 1; });
  input.addEventListener('change', () => { changeEvents += 1; });
  const rows = Array.from({ length: 50 }, (_, index) => ({
    code: 'A' + String(index).padStart(2, '0'),
    name: 'Airport ' + index,
    meta: 'CN',
    aliases: ['Alt ' + index],
    rank: index,
  }));
  const controller = attachEntityCombobox(input, {
    index: createSuggestionIndex(rows),
    label: '机场建议',
    onSelect: row => { selected = row; },
  });
  assert.equal(input.getAttribute('role'), 'combobox');
  assert.equal(input.getAttribute('aria-autocomplete'), 'list');
  assert.equal(input.getAttribute('aria-expanded'), 'false');
  assert.equal(input.getAttribute('aria-controls'), controller.listbox.id);
  assert.equal(controller.listbox.getAttribute('role'), 'listbox');
  assert.equal(controller.listbox.getAttribute('aria-label'), '机场建议');
  assert.equal(controller.listbox.hidden, true);

  document.activeElement = input;
  input.dispatchEvent(new FakeEvent('focus'));
  assert.equal(controller.listbox.hidden, false);
  assert.equal(input.getAttribute('aria-expanded'), 'true');
  assert.equal(controller.listbox.children.length, SUGGESTION_LIMIT);
  assert.ok(controller.listbox.children.every(option => option.getAttribute('role') === 'option'));
  assert.equal(controller.listbox.children[0].dataset.code, 'A00');

  input.value = 'A07';
  input.dispatchEvent(new FakeEvent('input'));
  assert.equal(controller.listbox.children.length, 1);
  assert.equal(controller.listbox.children[0].dataset.code, 'A07');
  inputEvents = 0;
  changeEvents = 0;

  const down = new FakeEvent('keydown');
  down.key = 'ArrowDown';
  input.dispatchEvent(down);
  assert.equal(down.defaultPrevented, true);
  assert.equal(input.getAttribute('aria-activedescendant'), controller.listbox.children[0].id);
  assert.equal(controller.listbox.children[0].getAttribute('aria-selected'), 'true');
  assert.equal(controller.listbox.children[0].classList.contains('is-active'), true);

  const enter = new FakeEvent('keydown');
  enter.key = 'Enter';
  input.dispatchEvent(enter);
  assert.equal(input.value, 'A07');
  assert.equal(selected.code, 'A07');
  assert.equal(inputEvents, 1);
  assert.equal(changeEvents, 1);
  assert.equal(controller.listbox.hidden, true);
  assert.equal(input.getAttribute('aria-expanded'), 'false');
  assert.equal(input.hasAttribute('aria-activedescendant'), false);

  input.value = '';
  input.dispatchEvent(new FakeEvent('focus'));
  assert.equal(controller.listbox.children.length, SUGGESTION_LIMIT);
  const escape = new FakeEvent('keydown');
  escape.key = 'Escape';
  input.dispatchEvent(escape);
  assert.equal(escape.defaultPrevented, true);
  assert.equal(controller.listbox.hidden, true);

  input.value = 'nothing-matches-this';
  input.dispatchEvent(new FakeEvent('input'));
  assert.equal(controller.listbox.hidden, true);
  assert.equal(input.getAttribute('aria-expanded'), 'false');
}));

test('opening one combobox closes another that is already open', () => withDom(async document => {
  const first = document.createElement('input');
  const second = document.createElement('input');
  const page = document.createElement('div');
  page.append(first, second);
  const a = attachEntityCombobox(first, { getIndex: () => [{ code: 'PVG', name: 'Shanghai Pudong' }] });
  const b = attachEntityCombobox(second, { getIndex: () => [{ code: 'DUB', name: 'Dublin' }] });
  document.activeElement = first;
  first.dispatchEvent(new FakeEvent('focus'));
  assert.equal(a.listbox.hidden, false);
  assert.equal(first.getAttribute('aria-expanded'), 'true');

  document.activeElement = second;
  second.dispatchEvent(new FakeEvent('focus'));
  assert.equal(a.listbox.hidden, true);
  assert.equal(a.listbox.children.length, 0);
  assert.equal(first.getAttribute('aria-expanded'), 'false');
  assert.equal(b.listbox.hidden, false);
  assert.equal(second.getAttribute('aria-expanded'), 'true');
}));

test('an async prepare callback refreshes an open listbox once more rows arrive', () => withDom(async document => {
  const label = document.createElement('label');
  const input = document.createElement('input');
  label.append(input);
  let resolvePrepare;
  const pending = new Promise(resolve => { resolvePrepare = resolve; });
  let rows = [{ code: 'CA', name: 'Air China', rank: 0 }];
  let calls = 0;
  const controller = attachEntityCombobox(input, {
    getIndex: () => rows,
    prepare: async () => {
      calls += 1;
      await pending;
      rows = [...rows, { code: 'FR', name: 'Ryanair', rank: 1 }];
      return true;
    },
  });
  document.activeElement = input;
  input.dispatchEvent(new FakeEvent('focus'));
  assert.equal(controller.listbox.children.length, 1);
  assert.equal(calls, 1);

  input.value = 'FR';
  input.dispatchEvent(new FakeEvent('input'));
  assert.equal(calls, 1, 'a prepare already in flight is not started twice');
  assert.equal(controller.listbox.hidden, true);

  resolvePrepare();
  await pending;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(controller.listbox.hidden, false);
  assert.equal(controller.listbox.children.length, 1);
  assert.equal(controller.listbox.children[0].dataset.code, 'FR');
}));

test('the flight editor selects one role at a time and releases all document listeners', () => withDom(async document => {
  const { connectSearch } = await import('../src/next/editor-search.mjs');
  const controls = new Map();
  for (const name of ['from', 'to', 'marketingCarrier', 'operatingCarrier', 'aircraftPlanned', 'aircraftActual']) {
    const input = document.createElement('input');
    document.createElement('label').append(input);
    controls.set(name, input);
  }
  let ready;
  const packs = new Promise(resolve => { ready = resolve; });
  const dispose = connectSearch({
    controls, airports: new Map([['PVG', ['PVG', 'Shanghai Pudong International Airport']]]),
    airportNames: [['PVG', 'ZSPD', '上海浦东', 'Shanghai Pudong']], say: (_, en) => en,
    loadRegistries: () => packs,
  });
  const pick = (name, query) => {
    const input = controls.get(name);
    document.activeElement = input;
    input.value = query;
    input.dispatchEvent(new FakeEvent('input'));
    for (const key of ['ArrowDown', 'Enter']) input.dispatchEvent(Object.assign(new FakeEvent('keydown'), { key }));
    return input.value;
  };
  assert.equal(pick('from', '浦东'), 'PVG');
  assert.equal(pick('aircraftPlanned', 'A359'), 'A359');
  assert.equal(pick('marketingCarrier', 'MU'), 'MU');
  for (const key of ['aircraftActual', 'operatingCarrier', 'to']) assert.ok(!controls.get(key).value);
  dispose();
  ready();
  await packs;
  assert.equal(document.listeners.get('pointerdown').length, 0);
}));
