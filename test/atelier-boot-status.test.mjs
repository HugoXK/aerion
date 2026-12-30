// An honest boot status. A visitor of the Atelier shell used to keep the static
// sentence `正在连接…` / `Connecting…` on screen after the account gate had
// already mounted, because nothing cleared the boot status and `#view` kept
// `aria-busy="true"`; the gate itself stayed hidden until its stylesheet had
// loaded; and a boot that stalled kept the sentence for ever with no retry.
//
// What is asserted here runs the shipped code. The gate is mounted for real
// against a document small enough to run in Node, and the boot helpers of
// `src/next/main.mjs` are read out of the module and evaluated as written —
// main.mjs cannot be imported, because importing it boots the shell — so a
// change to any of them fails here instead of on the hosted node.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { mountAccountGate } from '../src/next/account-gate.mjs';
import { selectLanguage } from '../src/next/messages.mjs';

selectLanguage('zh');
after(() => selectLanguage('auto'));

const main = await readFile(new URL('../src/next/main.mjs', import.meta.url), 'utf8');

// ---------------------------------------------------------------- a document

class FakeNode {
  constructor(doc, tag) {
    this.ownerDocument = doc;
    this.tagName = tag ? String(tag).toUpperCase() : '#text';
    this.children = [];
    this.parentNode = null;
    this.attributes = new Map();
    this.dataset = {};
    this.handlers = new Map();
    this.hidden = false;
    this.className = '';
    this.id = '';
    this.name = '';
    this.textContent = '';
    this.value = '';
    this.disabled = false;
  }
  setAttribute(name, value) {
    this.attributes.set(name, String(value));
    if (name === 'id') this.id = String(value);
    if (name === 'name') this.name = String(value);
  }
  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }
  append(...nodes) {
    for (const node of nodes) {
      if (!node) continue;
      if (node.parentNode) node.parentNode.removeChild(node);
      node.parentNode = this;
      this.children.push(node);
    }
  }
  removeChild(node) {
    this.children = this.children.filter((child) => child !== node);
    node.parentNode = null;
  }
  replaceChildren(...nodes) {
    for (const child of this.children) child.parentNode = null;
    this.children = [];
    this.append(...nodes);
  }
  addEventListener(type, handler) {
    if (!this.handlers.has(type)) this.handlers.set(type, []);
    this.handlers.get(type).push(handler);
  }
  dispatch(type) {
    for (const handler of [...(this.handlers.get(type) || [])]) handler({ type, target: this });
  }
  focus() {
    this.ownerDocument.activeElement = this;
  }
  get elements() {
    return formElements(this);
  }
  querySelector(selector) {
    return this.queryAll(selector)[0] || null;
  }
  queryAll(selector) {
    const found = [];
    const visit = (node) => {
      for (const child of node.children) {
        if (matches(child, selector)) found.push(child);
        visit(child);
      }
    };
    visit(this);
    return found;
  }
}

function matches(node, selector) {
  if (selector.startsWith('#')) return node.id === selector.slice(1);
  const named = /^\[name=([^\]]+)\]$/.exec(selector);
  if (named) return node.name === named[1] || node.getAttribute('name') === named[1];
  return /^[a-z]+$/i.test(selector) && node.tagName === selector.toUpperCase();
}

// `form.elements` is read by name and by position, as the gate's own handlers
// read it; nothing here submits a form.
function formElements(form) {
  const named = new Map();
  const list = [];
  const visit = (node) => {
    for (const child of node.children) {
      if (child.name) {
        named.set(child.name, child);
        list.push(child);
      }
      visit(child);
    }
  };
  visit(form);
  return new Proxy(list, {
    get(target, key) {
      if (typeof key === 'string' && named.has(key)) return named.get(key);
      return Reflect.get(target, key);
    },
  });
}

function fakeDocument() {
  const doc = { activeElement: null };
  doc.createElement = (tag) => new FakeNode(doc, tag);
  doc.createTextNode = (text) => {
    const node = new FakeNode(doc, null);
    node.textContent = String(text);
    return node;
  };
  doc.documentElement = new FakeNode(doc, 'html');
  doc.head = new FakeNode(doc, 'head');
  doc.body = new FakeNode(doc, 'body');
  doc.documentElement.append(doc.head, doc.body);
  doc.getElementById = (id) => doc.documentElement.queryAll('#' + id)[0] || null;
  return doc;
}

// The shell as `src/next.html` ships it: the connecting sentence and a busy view.
function shellDocument() {
  const doc = fakeDocument();
  const status = doc.createElement('p');
  status.id = 'status';
  status.textContent = '正在连接…';
  const view = doc.createElement('section');
  view.id = 'view';
  view.setAttribute('aria-busy', 'true');
  doc.body.append(status, view);
  return doc;
}

function install(t, values) {
  const prior = new Map();
  for (const [name, value] of Object.entries(values)) {
    prior.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  t.after(() => {
    for (const [name, descriptor] of prior) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  });
}

async function drain() {
  for (let index = 0; index < 8; index++) await Promise.resolve();
}

// ------------------------------------------------------- the gate, mounted

const AUTH_REQUIRED = Object.freeze({
  code: 'auth_required',
  hosted: true,
  claim: false,
  signup: 'invite',
  github: { configured: false },
});

// The mount runs to its first await synchronously, so the stylesheet's own
// timer is captured and never left pending in this process.
function mountGate(t, options = {}) {
  const doc = fakeDocument();
  const timers = [];
  const realSetTimeout = globalThis.setTimeout;
  install(t, {
    document: doc,
    location: { hash: options.hash || '', pathname: '/next.html', search: '', reload() {} },
    history: { state: null, replaceState() {} },
  });
  let pending;
  try {
    globalThis.setTimeout = (fn, ms) => {
      timers.push({ fn, ms });
      return timers.length;
    };
    pending = mountAccountGate(options);
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
  return { doc, timers, pending };
}

test('the gate is revealed before its stylesheet resolves', async (t) => {
  const { doc, timers, pending } = mountGate(t, { error: AUTH_REQUIRED });
  const section = doc.getElementById('atelier-account-gate');
  assert.ok(section, 'the gate is appended at once');
  assert.equal(section.hidden, false, 'the gate is on screen while its stylesheet is still pending');
  assert.equal(doc.documentElement.dataset.atelierAuth, 'required');

  const style = doc.getElementById('atelier-gate-style');
  assert.ok(style, 'the stylesheet is requested');
  assert.equal(style.rel, 'stylesheet');
  assert.equal(style.href, 'next/gate.css');
  assert.equal(doc.head.children.filter((child) => child.tagName === 'LINK').length, 1);

  let settled = false;
  pending.then(() => { settled = true; });
  await drain();
  assert.equal(settled, false, 'the mount is still waiting for the stylesheet');
  assert.equal(section.hidden, false, 'and the gate has been on screen the whole time');

  style.dispatch('load');
  await pending;
  assert.equal(settled, true);
  assert.equal(doc.getElementById('atelier-account-gate'), section);
});

test('the stylesheet keeps its fallback, its id and a single link on a repeated mount', async (t) => {
  const { doc, timers, pending } = mountGate(t, { error: AUTH_REQUIRED });
  assert.deepEqual(timers.map((timer) => timer.ms), [1500], 'the 1500 ms fallback is still armed');

  const again = await mountAccountGate({ error: AUTH_REQUIRED });
  assert.equal(again, doc.getElementById('atelier-account-gate'), 'a repeated mount returns the same gate');
  assert.equal(doc.head.children.filter((child) => child.tagName === 'LINK').length, 1, 'and never a second stylesheet');

  // The stylesheet never answers: the fallback settles the mount.
  timers[0].fn();
  await pending;
});

test('an invitation token still leaves the address bar and is read into the form', async (t) => {
  const { doc, pending } = mountGate(t, { error: null, hash: '#/join/invite-token' });
  const section = doc.getElementById('atelier-account-gate');
  assert.equal(section.hidden, false);
  assert.equal(doc.getElementById('atelier-gate-accept').querySelector('[name=token]').value, 'invite-token');
  assert.equal(doc.getElementById('atelier-gate-claim').hidden, true);
  doc.getElementById('atelier-gate-style').dispatch('load');
  await pending;
});

// ------------------------------------------------- the boot helpers of main

function declaration(name) {
  const match = main.match(new RegExp(`^(?:async )?function ${name}\\([^\\n]*\\{`, 'm'));
  assert.ok(match, `src/next/main.mjs must declare ${name}()`);
  const rest = main.slice(match.index);
  const end = rest.indexOf('\n}');
  assert.ok(end > 0, `${name}() is not closed`);
  return rest.slice(0, end + 2);
}

const threshold = main.match(/^const BOOT_WATCHDOG_MS = (\d+);$/m);
assert.ok(threshold, 'the watchdog threshold is one named constant');

const requireAccountSource = declaration('requireAccount');
assert.ok(requireAccountSource.includes("await import('./account-gate.mjs')"), 'the gate module is loaded on demand');
const harnessSource = [
  threshold[0],
  declaration('bootAnswered'),
  declaration('endBoot'),
  declaration('clearBootStatus'),
  declaration('armBootWatchdog'),
  requireAccountSource.replace(
    "await import('./account-gate.mjs')",
    'await Promise.resolve({ mountAccountGate: __mountGate })',
  ),
].join('\n\n');

// The shell's boot helpers, evaluated as `src/next/main.mjs` writes them, with
// only their collaborators supplied.
function bootShell({ document, setTimeout, clearTimeout, mountGate: gate }) {
  return new Function('document', 'setTimeout', 'clearTimeout', '__mountGate', `
    const $ = (id) => document.getElementById(id);
    const view = $('view');
    const t = (key) => key;
    const panel = (title, ...children) => {
      const section = document.createElement('section');
      section.className = 'panel';
      section.append(document.createTextNode(title), ...children);
      return section;
    };
    const button = (label, run) => {
      const node = document.createElement('button');
      node.type = 'button';
      node.textContent = label;
      node.onclick = run;
      return node;
    };
    let accountGateOpen = false;
    let bootSettled = false;
    let bootWatchdog = null;
    let archive = null;
    let recoveryVisible = false;
    let forgotten = 0;
    const shown = [];
    const forgetPrivateState = () => { forgotten++; view.replaceChildren(); };
    const showRecovery = (resolution) => { recoveryVisible = true; shown.push(resolution); };
    const ERROR_RESOLUTION = Object.freeze({ mode: 'error', reason: 'archive-unavailable' });
    ${harnessSource}
    return {
      requireAccount, armBootWatchdog, endBoot, clearBootStatus, bootAnswered,
      mountArchive: (value) => { archive = value; },
      state: () => ({ accountGateOpen, bootSettled, bootWatchdog, recoveryVisible, forgotten, shown, archive }),
    };
  `)(document, setTimeout, clearTimeout, gate);
}

function shell({ document = shellDocument(), gate = () => {} } = {}) {
  const timers = [];
  const cleared = [];
  const boot = bootShell({
    document,
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimeout: (handle) => { cleared.push(handle); },
    mountGate: gate,
  });
  return { doc: document, timers, cleared, ...boot };
}

function assertNoConnectingSentence(doc) {
  assert.equal(doc.getElementById('status').textContent, '', 'nothing on screen still says the shell is connecting');
  assert.equal(doc.getElementById('view').getAttribute('aria-busy'), 'false', 'the view is not busy any more');
}

test('auth_required leaves no stale boot status, even before the gate module answers', async () => {
  let asked = 0;
  let release;
  const stalled = new Promise((resolve) => { release = resolve; });
  const harness = shell({ gate: () => { asked++; return stalled; } });
  const pending = harness.requireAccount(AUTH_REQUIRED);

  assertNoConnectingSentence(harness.doc);
  assert.equal(harness.doc.getElementById('view').hidden, true, 'the shell is not shown while the gate is asked for');
  assert.equal(asked, 0, 'the sentence is gone before the module is even asked for');
  assert.equal(harness.doc.getElementById('atelier-account-gate'), null);
  await drain();
  assert.equal(asked, 1);
  assert.equal(harness.state().bootSettled, false, 'a gate that has not mounted has not answered');

  release();
  await pending;
  assert.equal(harness.state().bootSettled, true, 'the mounted gate ends the boot');
});

test('the suspended path and the invitation path leave no stale boot status', async () => {
  for (const [label, error, options] of [
    ['workspace_suspended', { code: 'workspace_suspended', hosted: true, github: { configured: true } }, {}],
    ['invitation', null, { joinToken: 'invite-token' }],
  ]) {
    const mounted = [];
    const harness = shell({
      gate: (arguments_) => {
        mounted.push(arguments_);
        const section = harness.doc.createElement('section');
        section.id = 'atelier-account-gate';
        harness.doc.body.append(section);
        return Promise.resolve(section);
      },
    });
    await harness.requireAccount(error, options);
    assertNoConnectingSentence(harness.doc);
    assert.equal(harness.state().bootSettled, true, label);
    assert.equal(mounted.length, 1, label);
    assert.equal(harness.doc.getElementById('atelier-account-gate').hidden, false, label);
    assert.equal(harness.doc.getElementById('view').hidden, true, label);
  }
});

test('a gate module that cannot load still answers with a retry and no connecting sentence', async () => {
  const harness = shell({ gate: () => { throw Error('module unavailable'); } });
  await harness.requireAccount(AUTH_REQUIRED);
  assertNoConnectingSentence(harness.doc);
  assert.equal(harness.state().accountGateOpen, false);
  assert.equal(harness.state().bootSettled, true);
  const view = harness.doc.getElementById('view');
  assert.equal(view.hidden, false, 'the fallback panel is shown, so the shell is shown again');
  assert.equal(view.children.length, 1);
  const retry = view.queryAll('button').find((node) => node.textContent === '重试连接');
  assert.ok(retry, 'the fallback panel offers a retry');
  assert.equal(typeof retry.onclick, 'function');
});

test('a stalled boot is answered by the recovery panel, which offers a retry', () => {
  const harness = shell();
  harness.armBootWatchdog();
  assert.equal(harness.timers.length, 1, 'one timer, armed once');
  assert.equal(harness.timers[0].ms, Number(threshold[1]), 'the delay is the one named constant');
  assert.equal(harness.state().shown.length, 0, 'nothing is shown before the threshold');

  harness.timers[0].fn();
  assert.equal(harness.state().shown.length, 1, 'a boot that never answered gets the recovery panel');
  assert.equal(harness.state().shown[0].mode, 'error');
  assert.equal(harness.state().recoveryVisible, true);

  // The panel the watchdog shows says what is true and offers the retry.
  const recovery = declaration('renderRecovery');
  assert.ok(recovery.includes("button(t('重试连接'), () => location.reload(), { primary: true })"));
  assert.ok(recovery.includes('status(text, true)'), 'the panel replaces the connecting sentence');
});

test('the watchdog never fires when the gate is open, the archive is mounted or a panel shows', () => {
  // Already answered when it is armed: no timer at all.
  const opened = shell();
  const section = opened.doc.createElement('section');
  section.id = 'atelier-account-gate';
  opened.doc.body.append(section);
  opened.armBootWatchdog();
  assert.equal(opened.timers.length, 0, 'an open gate is not watched');

  const mounted = shell();
  mounted.mountArchive({ state: { flights: [] } });
  mounted.armBootWatchdog();
  assert.equal(mounted.timers.length, 0, 'a mounted archive is not watched');

  // Answered while the timer was pending: the guard is re-read when it fires.
  const later = shell();
  later.armBootWatchdog();
  assert.equal(later.timers.length, 1);
  const gate = later.doc.createElement('section');
  gate.id = 'atelier-account-gate';
  later.doc.body.append(gate);
  later.timers[0].fn();
  assert.equal(later.state().shown.length, 0, 'a gate that opened meanwhile is never replaced');

  const archived = shell();
  archived.armBootWatchdog();
  archived.mountArchive({ state: { flights: [] } });
  archived.timers[0].fn();
  assert.equal(archived.state().shown.length, 0, 'an archive that mounted meanwhile is never replaced');

  // A boot that ended clears its timer.
  const ended = shell();
  ended.armBootWatchdog();
  ended.endBoot();
  assert.equal(ended.cleared.length, 1);
  assert.equal(ended.state().bootWatchdog, null);
  ended.timers[0].fn();
  assert.equal(ended.state().shown.length, 0, 'an ended boot is never replaced');
});

test('start arms the watchdog before anything can stall, and every gate path reaches requireAccount', () => {
  const start = declaration('start');
  const armed = start.indexOf('armBootWatchdog(stop);');
  const connecting = start.indexOf("status(t('正在连接…'));");
  assert.ok(armed > 0, 'start arms the watchdog');
  assert.ok(armed < connecting, 'before the first request that could stall');
  assert.ok(start.includes('connectedStatus();\n    endBoot();'), 'a mounted archive ends the boot');
  const thrown = start.indexOf('invalidate(e.message);');
  assert.ok(thrown > 0, 'a boot that threw is answered on the status line');
  assert.ok(start.slice(thrown).includes('endBoot();'), 'and ends the boot, so no panel replaces it later');
  assert.equal(start.split('requireAccount(').length - 1, 5, 'the invitation path and the four node answers');
  assert.ok(start.includes('await requireAccount(null, { joinToken: target.join, note });'));
  assert.match(main, /\['auth_required', 'workspace_suspended'\]\.includes\(e\.code\)/);

  const recovery = declaration('showRecovery');
  assert.ok(recovery.includes('endBoot();'), 'a recovery panel ends the boot');
  // One threshold, one place: declared once, and read only by the watchdog.
  assert.equal(main.split(/^const BOOT_WATCHDOG_MS = \d+;$/m).length - 1, 1);
  assert.equal(declaration('armBootWatchdog').split('BOOT_WATCHDOG_MS').length - 1, 1);
  assert.ok(Number(threshold[1]) >= 10000, 'the default is conservative, never a hair trigger');
});
