import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mountTools } from '../src/next/workspace-tools.mjs';

// proposed default, pending Owner sign-off (issue #336): until the browser import
// carries the companion package, the node refuses an export that names attachments
// with the typed error `artefacts_required`, and the import says so in readable words.

// The smallest document that lets the workspace tools build their controls.
class FakeElement {
  constructor(tag) {
    this.tagName = tag.toUpperCase();
    this.children = [];
    this.parentNode = null;
    this.attributes = {};
    this.text = '';
    this.isConnected = true;
  }
  append(...nodes) {
    for (const node of nodes) {
      if (!node) continue;
      node.parentNode = this;
      this.children.push(node);
    }
  }
  replaceChildren(...nodes) {
    for (const child of this.children) child.parentNode = null;
    this.children = [];
    this.append(...nodes);
  }
  setAttribute(name, value) { this.attributes[name] = value; }
  get textContent() { return this.text + this.children.map(child => child.textContent).join(''); }
  set textContent(value) { this.text = String(value); this.children = []; }
  *walk() { yield this; for (const child of this.children) yield* child.walk(); }
}
const find = (root, test) => [...root.walk()].find(test);
const settled = () => new Promise(resolve => setImmediate(resolve));

async function mount(refusal) {
  const calls = [];
  const state = { reloaded: 0 };
  const request = async (path, body) => {
    calls.push([path, body]);
    if (path === 'workspaces/import') throw refusal;
    if (path === 'session/identity') return { github: { configured: false }, identities: [] };
    if (path === 'workspaces') return { current: { id: 'ws_' + '0'.repeat(32) }, workspaces: [] };
    throw new Error('unexpected request: ' + path);
  };
  const previous = { document: globalThis.document, location: globalThis.location };
  globalThis.document = { activeElement: null, createElement: tag => new FakeElement(tag) };
  globalThis.location = { reload() { state.reloaded += 1; } };
  try {
    const root = new FakeElement('div');
    // The English half of every label, so the assertions read the English copy.
    mountTools(root, { kind: 'account', request, owner: true, edit: false, say: (zh, en) => en,
      download() {}, flights: [] });
    let file;
    for (let round = 0; round < 40 && !file; round += 1) { await settled(); file = find(root, item => item.type === 'file'); }
    assert.ok(file, 'the account tools offer a backup input');
    file.files = [{ size: 400, text: async () => JSON.stringify(archive) }];
    find(root, item => item.tagName === 'INPUT' && item !== file).value = 'Restored';
    const button = find(root, item => item.tagName === 'BUTTON' && item.textContent === 'Create from backup');
    assert.ok(button, 'the account tools offer to create a workspace from a backup');
    await button.onclick();
    return { calls, state, status: find(root, item => item.attributes.role === 'status') };
  } finally {
    globalThis.document = previous.document;
    globalThis.location = previous.location;
  }
}
const archive = { flights: [], artefacts: { file: 'aerion-ws.zip', bytes: 900, manifestSha256: 'a'.repeat(64) } };
const refused = code => Object.assign(new Error('This export carries attachments.'), { code, status: 400, details: {} });

test('an export with attachments is refused in readable words and nothing is uploaded for it', async () => {
  const { calls, state, status } = await mount(refused('artefacts_required'));
  assert.equal(status.textContent, 'This export carries attachments. It can currently be restored only through the API.');
  assert.deepEqual(calls.map(([path]) => path), ['session/identity', 'workspaces', 'workspaces/import']);
  // The import sends the backup and nothing beside it: no companion package and no staging request.
  assert.deepEqual(calls[2][1], { name: 'Restored', archive });
  assert.equal(state.reloaded, 0);
});

test('another refusal of the import is still reported as an unconfirmed result', async () => {
  const { state, status } = await mount(refused('invalid_import'));
  assert.equal(status.textContent, 'Could not confirm the result. Reload to check.');
  assert.equal(state.reloaded, 0);
});

test('the archive page shows the same readable refusal for that typed error', () => {
  const source = readFileSync(new URL('../src/workspace.mjs', import.meta.url), 'utf8');
  const form = source.slice(source.indexOf('const exportWithAttachments'));
  assert.match(form, /error\.code==='artefacts_required'\?exportWithAttachments:'导入失败：'/);
  assert.match(form, /该导出带附件，目前只能通过 API 恢复。/);
});
