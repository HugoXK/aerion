// The service worker's data branch must resolve to a Response even when the
// network fetch rejects and nothing is cached: WebKit surfaces respondWith
// receiving undefined as page errors ("Returned response is null.") instead of
// a plain network failure, which breaks the offline classic page's
// data/search-index.json fetch (issue #378). The code branch already answers
// that state with a synthetic 503; this pins the data branch to the same
// contract by executing the real worker source in a vm.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const source = await readFile(new URL('../src/sw.js', import.meta.url), 'utf8');

function makeSandbox({ networkFails, cachedResponse }) {
  const listeners = {};
  const sandbox = {
    console, Promise, JSON, URL, Request, Response, TypeError,
    setTimeout: () => {}, queueMicrotask,
    fetch: async () => {
      if (networkFails) throw new TypeError('Failed to fetch');
      return new Response('{"airports":[]}', { status: 200 });
    },
    caches: {
      match: async () => cachedResponse,
      open: async () => ({ add: async () => {}, put: async () => {} }),
      keys: async () => [],
      delete: async () => true,
    },
    clients: { claim: async () => {} },
    skipWaiting: async () => {},
    addEventListener: (type, handler) => { (listeners[type] ??= []).push(handler); },
  };
  sandbox.self = sandbox;
  sandbox.location = new URL('https://aerion.test/sw.js');
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: 'https://aerion.test/sw.js' });
  return { sandbox, listeners };
}

async function dispatchDataFetch(listeners, pathname = '/data/search-index.json') {
  assert.ok(listeners.fetch?.length, 'the worker registered a fetch handler');
  const request = new Request('https://aerion.test' + pathname);
  return new Promise((resolve, reject) => {
    for (const handler of listeners.fetch) {
      handler({
        request,
        waitUntil: () => {},
        respondWith: (value) => { Promise.resolve(value).then(resolve, reject); },
      });
    }
  });
}

test('offline and uncached, the data branch answers a 503 Response, never undefined', async () => {
  const { listeners } = makeSandbox({ networkFails: true, cachedResponse: null });
  const response = await dispatchDataFetch(listeners);
  assert.ok(response instanceof Response, `respondWith must receive a Response, got ${String(response)}`);
  assert.equal(response.status, 503);
  assert.equal(response.headers.get('Content-Type'), 'text/plain; charset=utf-8');
  assert.equal(await response.text(), 'Aerion 离线且没有可用缓存。请恢复连接后重新载入。');
});

test('a cached data response still wins over the network fallback', async () => {
  const cached = new Response('cached', { status: 200 });
  const { listeners } = makeSandbox({ networkFails: true, cachedResponse: cached });
  const response = await dispatchDataFetch(listeners);
  assert.equal(await response.text(), 'cached');
});

test('the online data branch still returns the network response', async () => {
  const { listeners } = makeSandbox({ networkFails: false, cachedResponse: null });
  const response = await dispatchDataFetch(listeners);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), '{"airports":[]}');
});

test('the pre-fix expression resolved to a non-Response in this state, by construction of the inputs', async () => {
  // Regression direction, measured on the unfixed source at main (a9e3caa):
  // with fetch rejecting and caches.match resolving null, `return cached ||
  // network` resolves to null (or undefined once caches.match returns
  // undefined instead of null) — never a Response. Reproduce that arithmetic
  // here so the contract above has a failing reference.
  for (const cachedValue of [null, undefined]) {
    const cached = await Promise.resolve(cachedValue);
    const network = Promise.reject(new TypeError('Failed to fetch')).catch(() => cached);
    const resolved = await (cached || network);
    assert.equal(resolved instanceof Response, false,
      'the pre-fix respondWith value was never a Response');
  }
});
