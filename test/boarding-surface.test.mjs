import test from 'node:test';
import assert from 'node:assert/strict';
import { scan } from '../src/next/boarding-pass.mjs';
import { checkedImageType } from '../src/next/selection.mjs';
import { mountBoardingScan } from '../src/next/boarding-pass-ui.mjs';

const head = 'M1' + 'PRIVATE'.padEnd(20) + 'E';
const leg = 'SECRET PVGPEKMU 5101 060Y012A00001100';
const ticket = head + leg;
const connection = head.replace('M1', 'M2') + leg.replace('060', '366') +
  leg.replace('PVGPEK', 'PEKHKG').replace('060', '001');
const image = new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], 'test.png', { type: 'image/png' });
const airports = new Map(['PVG', 'PEK', 'HKG'].map(code => [code, []]));

class Element {
  children = [];
  attrs = new Map();
  value = '';
  textContent = '';
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.children = nodes; }
  setAttribute(k, v) { this.attrs.set(k, v); }
  getAttribute(k) { return this.attrs.get(k); }
  removeAttribute(k) { this.attrs.delete(k); }
  get text() { return this.textContent + this.children.map(n => n.text).join(' '); }
}
function setup(t, detect) {
  const prior = new Map();
  let closed = 0;
  for (const [name, value] of Object.entries({
    document: { createElement: () => new Element() },
    createImageBitmap: async () => ({ width: 80, height: 120, close() { closed++; } }),
    BarcodeDetector: class {
      static async getSupportedFormats() { return ['pdf417']; }
      async detect() { return (await detect()).map(rawValue => ({ rawValue })); }
    },
  })) {
    prior.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, value });
  }
  t.after(() => {
    for (const [name, descriptor] of prior) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  });
  return () => closed;
}
async function until(check) {
  for (let i = 0; i < 100 && !check(); i++) await new Promise(resolve => setImmediate(resolve));
  assert.ok(check());
}

test('one ticket alongside an unrelated code is readable, distinct passes require a crop', async t => {
  let results = [ticket, 'https://example.org', ticket];
  const closed = setup(t, () => results);
  const result = await scan(image, ['pdf417']);
  assert.equal(result.count, 1);
  assert.deepEqual(result.routes[0], { from: 'PVG', to: 'PEK', carrier: 'MU', number: '5101', day: '060' });
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE|SECRET|012A/);
  results = [ticket, ticket.replace('PRIVATE', 'ANOTHER')];
  await assert.rejects(scan(image, ['pdf417']));
  results = ['M1bad'];
  await assert.rejects(scan(image, ['pdf417']));
  assert.equal(closed(), 3);
});

test('header and size checks run before preview and detector failures stay private', async t => {
  let read = false;
  await assert.rejects(checkedImageType({ size: 8388609, slice() { read = true; } }));
  assert.equal(read, false);
  await assert.rejects(checkedImageType(new File(['bad'], 'test.png', { type: 'image/png' })));
  assert.equal(await checkedImageType(new File([image], 'pass.png')), 'image/png');
  const closed = setup(t, () => { throw Error('PRIVATE SECRET'); });
  await assert.rejects(scan(image, ['pdf417']), e => !/SECRET|PRIVATE/.test(e.message));
  assert.equal(closed(), 1);
});

test('scan surface rejects late detections, shows dates per leg and parses only on review', async t => {
  let finish, parsed, calls = 0;
  const closed = setup(t, () => ++calls === 1 ? new Promise(resolve => { finish = resolve; }) : [connection]);
  const controller = new AbortController();
  const archive = { async parse({ pass, years }) { parsed = pass.parse(years, airports); } };
  const surface = mountBoardingScan({ archive, signal: controller.signal, writable: () => true });
  const [, preview, , years, bar] = surface.element.children;
  surface.handleFile(image);
  await until(() => finish);
  surface.handleFile(image);
  await until(() => years.children.length === 2);
  finish([ticket]);
  await until(() => closed() === 2);
  assert.equal(years.children.length, 2);
  const fill = (i, value) => {
    const [, field, output] = years.children[i].children;
    field.value = value;
    field.oninput();
    return output.textContent;
  };
  assert.match(years.text, /PVG → PEK/);
  assert.match(years.text, /PEK → HKG/);
  assert.match(fill(0, '2025'), /366/);
  assert.equal(fill(0, '2024'), '2024-12-31');
  assert.equal(fill(1, '2025'), '2025-01-01');
  assert.equal(parsed, undefined);
  assert.doesNotMatch(surface.element.text, /PRIVATE|SECRET|012A/);
  await bar.children[0].onclick();
  assert.deepEqual(parsed.segments.map(s => s.fields.date), ['2024-12-31', '2025-01-01']);
  surface.handleFile(image);
  assert.equal(years.children.length, 0);
  controller.abort();
  assert.equal(preview.getAttribute('src'), undefined);
  assert.equal(surface.element.hidden, true);
  assert.equal(surface.isBusy(), false);
});
