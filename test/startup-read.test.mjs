import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ServerStore, api, bootstrap, currentSession } from '../src/workspace-api.mjs';

test('aborted startup reads cannot populate the session or archive and never cancel later writes', async t => {
  const calls = [];
  const fetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = fetch; });
  const interrupted = new AbortController();
  const opening = new AbortController();
  globalThis.fetch = async (url, options) => {
    calls.push([url, options]);
    return {
      status: 200, ok: true,
      async json() {
        if (options.signal === interrupted.signal) interrupted.abort();
        if (options.signal === opening.signal) opening.abort();
        return url === '/api/session' ? { mode: 'workspace' } : { revision: 9, state: { flights: [] } };
      },
    };
  };
  await assert.rejects(bootstrap(interrupted.signal), { name: 'AbortError' });
  assert.equal(currentSession(), null);
  const binding = { workspace: 'ws1', session: 'session1' };
  const store = new ServerStore(x => x, { binding, initialSignal: opening.signal });
  await assert.rejects(store.load(), { name: 'AbortError' });
  assert.equal(store.revision, 0);
  assert.deepEqual(await store.load(), { flights: [] });
  assert.equal(store.revision, 9);
  await api('state', { revision: 9 }, { binding, signal: opening.signal });
  const writes = calls.filter(([, options]) => options.method === 'POST');
  assert.equal(writes.length, 1);
  assert.equal(writes[0][1].signal, undefined);
  assert.equal(writes[0][1].headers['X-Aerion-Workspace'], 'ws1');
});
