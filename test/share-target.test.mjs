import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

// The share target is answered by the service worker, on the device. These
// tests run the worker in a sandbox with a fake `self`, a fake cache and a
// fake network, and read the page's own module for the contracts that are not
// reachable from Node.
const SHELL = `<!doctype html><html lang="zh-CN"><head><title>Aerion</title></head><body>
<textarea id="ingest-text" rows="6" maxlength="20000" placeholder="行程"></textarea>
</body></html>`;

async function worker({shell = SHELL, cached = null, offline = false} = {}) {
  const listeners = {};
  const writes = [];
  const context = {
    self: {
      addEventListener: (type, handler) => { (listeners[type] ||= []).push(handler); },
      location: {origin: 'https://aerion.example'},
      skipWaiting: async () => {},
      clients: {claim: async () => {}},
    },
    caches: {
      open: async () => ({add: async () => {}, put: async (request, response) => { writes.push([request, response]); }}),
      keys: async () => [],
      delete: async () => {},
      match: async () => cached,
    },
    fetch: async () => {
      if (offline) throw new TypeError('Failed to fetch');
      return new Response(shell, {status: 200, headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': "default-src 'self'",
      }});
    },
    Request, Response, URL, Headers, console,
  };
  vm.createContext(context);
  vm.runInContext(await readFile(new URL('../src/sw.js', import.meta.url), 'utf8'), context);
  return {listeners, writes};
}

function post(listeners, fields, path = '/share') {
  const request = new Request('https://aerion.example' + path, {
    method: 'POST',
    body: new URLSearchParams(fields),
    headers: {'Content-Type': 'application/x-www-form-urlencoded'},
  });
  const event = {request, respondWith(promise) { this.answer = promise; }};
  for (const handler of listeners.fetch) handler(event);
  return event.answer;
}

test('the shared words land in the paste box, escaped, and nothing is stored', async () => {
  const {listeners, writes} = await worker();
  const answer = await post(listeners, {
    title: 'MU5101',
    text: '2026-03-01 MU5101 PVG → PEK\n乘客 张三 预订号 ABC123 </textarea><script>alert(1)</script> $& $1',
    url: 'https://example.com/itinerary',
  });
  assert.equal(answer.status, 200);
  assert.equal(answer.headers.get('cache-control'), 'no-store', 'the answer holds the traveller\'s words and is never stored');
  assert.equal(answer.headers.get('content-security-policy'), "default-src 'self'", 'the shell\'s own policy travels with it');
  const html = await answer.text();
  const box = /<textarea id="ingest-text"[^>]*>([\s\S]*?)<\/textarea>/.exec(html);
  assert.ok(box, 'the paste box is still one element');
  assert.equal(box[1].includes('</textarea>'), false, 'a closing tag in the words cannot end the box');
  assert.equal(box[1].includes('<script>'), false, 'markup in the words stays text');
  assert.ok(box[1].includes('&lt;/textarea&gt;&lt;script&gt;'), 'the markup is escaped, not dropped');
  assert.ok(box[1].includes('$1'), 'a replacement pattern in the words is text');
  assert.ok(box[1].includes('$&amp;'), 'and so is a dollar-ampersand');
  assert.equal(box[1].includes('<textarea'), false, 'the words never become markup');
  const lines = box[1].split('\n');
  assert.equal(lines[0], 'MU5101', 'the title is the first line');
  assert.equal(lines[1], '2026-03-01 MU5101 PVG → PEK', 'the text follows, with its own lines kept');
  assert.equal(lines.at(-1), 'https://example.com/itinerary', 'the url is the last line');
  assert.equal(writes.length, 0, 'the worker writes nothing to a cache for a share');
});

test('empty parts are dropped and the words are clipped to the paste box limit', async () => {
  const {listeners} = await worker();
  const answer = await post(listeners, {title: '  ', text: '字'.repeat(20000) + '多余', url: ''});
  const box = /<textarea id="ingest-text"[^>]*>([\s\S]*?)<\/textarea>/.exec(await answer.text());
  assert.equal(Array.from(box[1]).length, 20000, 'the limit counts characters, not bytes');
  assert.equal(box[1].includes('多余'), false);

  const blank = await post(listeners, {title: '', text: '   ', url: ''});
  assert.equal((await blank.text()).includes('data-share'), false, 'nothing shared is the plain shell');
  assert.equal(blank.headers.get('cache-control'), 'no-store');
});

test('a shell without the paste box says the words were lost instead of dropping them quietly', async () => {
  const {listeners} = await worker({shell: '<!doctype html><html lang="zh-CN"><body><p>no box</p></body></html>'});
  const html = await (await post(listeners, {text: 'MU5101'})).text();
  assert.match(html, /<html data-share="lost"/);
  assert.equal(html.includes('MU5101'), false, 'the words are not smuggled into a document that cannot show them');
});

test('offline with a cached shell answers from the cache; offline without one refuses', async () => {
  const cached = new Response(SHELL, {status: 200, headers: {'Content-Type': 'text/html; charset=utf-8'}});
  const withCache = await worker({offline: true, cached});
  const answer = await post(withCache.listeners, {text: 'MU5101'});
  assert.equal(answer.status, 200);
  assert.ok((await answer.text()).includes('MU5101'));

  const without = await worker({offline: true});
  const refused = await post(without.listeners, {text: 'MU5101'});
  assert.equal(refused.status, 503);
  assert.equal((await refused.text()).includes('MU5101'), false);
});

test('only the share action is answered here: another POST and every GET go on as before', async () => {
  const {listeners} = await worker();
  const other = {request: new Request('https://aerion.example/api/state', {method: 'POST', body: '{}'}), respondWith() { this.answered = true; }};
  for (const handler of listeners.fetch) handler(other);
  assert.equal(other.answered, undefined, 'a POST to the API is never answered by the worker');
  const otherOrigin = {request: new Request('https://elsewhere.example/share', {method: 'POST', body: 'x=1'}), respondWith() { this.answered = true; }};
  for (const handler of listeners.fetch) handler(otherOrigin);
  assert.equal(otherOrigin.answered, undefined, 'another origin is never answered by the worker');
});

test('the manifest declares the share target and the shortcut opens the form', async () => {
  const manifest = JSON.parse(await readFile(new URL('../src/manifest.webmanifest', import.meta.url), 'utf8'));
  assert.deepEqual(manifest.share_target, {
    action: '/share',
    method: 'POST',
    enctype: 'application/x-www-form-urlencoded',
    params: {title: 'title', text: 'text', url: 'url'},
  });
  const record = manifest.shortcuts.find(shortcut => shortcut.name === '记录飞行');
  assert.equal(record.url, '/#/add');
  const worker = await readFile(new URL('../src/sw.js', import.meta.url), 'utf8');
  assert.ok(worker.includes("'./quick.mjs'"), 'the quick sheet is part of the offline shell');
  // The worker looks for the paste box by its opening tag; the shell must still open it that way.
  const index = await readFile(new URL('../src/index.html', import.meta.url), 'utf8');
  assert.match(index, /<textarea id="ingest-text"[^>]*>/, 'the paste box opens the way the worker looks for it');
});

test('the quick sheet is a second door to the same save, and it neither stores nor sends', async () => {
  const quick = await readFile(new URL('../src/quick.mjs', import.meta.url), 'utf8');
  assert.match(quick, /import \{[^}]*\bsaveFlight\b[^}]*\} from '\.\/app\.mjs'/s, 'the sheet saves through the form\'s own save');
  for (const forbidden of ['fetch(', 'XMLHttpRequest', 'localStorage', 'sessionStorage', 'indexedDB', 'persist(', 'navigator.sendBeacon']) {
    assert.equal(quick.includes(forbidden), false, forbidden);
  }
  const app = await readFile(new URL('../src/app.mjs', import.meta.url), 'utf8');
  assert.match(app, /import\('\.\/quick\.mjs'\)\.then\(module=>module\.openQuick\(\)\)/, 'the record button loads the sheet on demand');
  assert.match(app, /location\.pathname==='\/share'\)import\('\.\/quick\.mjs'\)\.then\(module=>module\.receiveShare\(\)\)/, 'the share landing is handled at boot');
  assert.match(app, /export async function saveFlight\(form\)/, 'the full form and the sheet share one save');
  assert.match(quick, /if \(formHasUnsavedContent\(\)\) \{ message\.textContent = STALE; return; \}/, 'the sheet never saves over unsaved content');
  assert.match(app, /export const formHasUnsavedContent=/, 'and the form itself says whether it holds any');
});
