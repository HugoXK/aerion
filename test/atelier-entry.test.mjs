import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {
  ACCOUNT,
  ATELIER_RETURN_KEY,
  WORLDS,
  ROUTES,
  atelierReturnTarget,
  githubSignInReturn,
  rememberAtelierReturn,
  safeReturnHash,
  takeAtelierReturn,
} from '../src/shell/worlds.mjs';
import {
  ATELIER_OLD_ROUTES,
  ATELIER_ONLY_ROUTES,
  atelierAuthRedirect,
  entryTarget,
  resolveAtelierRoute,
} from '../src/next/entry-routes.mjs';

test('the deployment ledger covers every classic page and fragment destination', async () => {
  const doc = await readFile('docs/DEPLOY.md', 'utf8');
  const ledger = doc.split('### Route parity ledger')[1];
  const rows = [...ledger.matchAll(/^\| (\w+) \| ([^|]+) \| ([^|]+) \|$/gm)];
  const pages = new Set([...WORLDS, ACCOUNT].flatMap(world => world.pages));
  for (const page of Object.values(ROUTES)) pages.add(page);
  assert.deepEqual(rows.map(row => row[1]).sort(), [...pages].sort());
  for (const [, page, destination, reason] of rows) {
    assert.ok(destination.trim() && reason.trim(), page);
  }
});


test('Atelier-only root fragments stay in Atelier while classic fragments keep the classic fallback', () => {
  assert.deepEqual(
    [...ATELIER_ONLY_ROUTES].sort(),
    ['capture', 'favorites', 'flights', 'sync', 'today'],
  );
  for (const name of ['today', 'flights', 'capture', 'favorites', 'sync']) {
    const target = entryTarget({ hash: '#/' + name, search: '' });
    assert.equal(target.mode, 'atelier', `#/${name} must reach Atelier`);
    assert.equal(target.stripHome, false);
  }
  for (const hash of ['#/ledger', '#/atlas', '#/settings', '#/verify', '#/join/token', '#/unknown']) {
    assert.equal(entryTarget({ hash }).mode, 'classic', `${hash} keeps the classic fallback`);
  }
  for (const hash of ['', '#/', '#/journey', '#/overview']) {
    const target = entryTarget({ hash });
    assert.equal(target.mode, 'atelier');
    assert.equal(target.stripHome, true, `${hash || 'empty hash'} returns to the Atelier home`);
  }
  assert.equal(entryTarget({ hash: '#/ledger', atNext: true }).mode, 'atelier');
  assert.equal(entryTarget({ hash: '#/flights', search: '?github=signed_in' }).stripGithub, true);
  assert.equal(entryTarget({ search: '?github=linked' }).mode, 'classic');
  assert.equal(entryTarget({ search: '?github_error=denied' }).mode, 'classic');
});

test('Atelier routes and the verify bridge resolve without a not-found page', () => {
  for (const name of ['today', 'flights', 'atlas', 'hangar', 'capture', 'explore', 'passport', 'favorites', 'sync', 'settings']) {
    assert.deepEqual(resolveAtelierRoute('#/' + name), { name });
  }
  assert.deepEqual(resolveAtelierRoute('#/journey'), { name: 'today' });
  assert.deepEqual(resolveAtelierRoute('#/ledger'), { name: 'flights' });
  assert.deepEqual(resolveAtelierRoute(''), { name: 'today' });
  assert.deepEqual(resolveAtelierRoute('#/verify'), { old: 'verify' });
  assert.ok(ATELIER_OLD_ROUTES.has('verify'));
  assert.deepEqual(resolveAtelierRoute('#/detail/aircraft/B789'), { old: 'detail/aircraft/B789' });
  assert.deepEqual(resolveAtelierRoute('#/not-a-route'), { name: 'not-found' });
});

test('auth_required redirects to the classic gate and returns to the requested Atelier fragment', () => {
  assert.equal(atelierAuthRedirect('#/flights'), './classic.html?return=atelier&returnHash=%23%2Fflights');
  assert.equal(atelierAuthRedirect('#/verify'), './classic.html?return=atelier&returnHash=%23%2Fverify');
  assert.equal(atelierAuthRedirect(''), './classic.html?return=atelier');
  assert.equal(atelierAuthRedirect('#/bad hash'), './classic.html?return=atelier');
  assert.equal(safeReturnHash('#/flights'), '#/flights');
  assert.equal(safeReturnHash('javascript:alert(1)'), '');
  assert.equal(atelierReturnTarget('?return=atelier&returnHash=%23%2Fflights'), './next.html#/flights');
  assert.equal(atelierReturnTarget('?return=atelier'), './next.html');
  assert.equal(atelierReturnTarget('?return=atelier&returnHash=javascript%3Aalert(1)'), './next.html');
  assert.equal(atelierReturnTarget('?return=classic'), null);
});

function memoryStorage() {
  const values = new Map();
  return {
    getItem: (key) => (values.has(key) ? values.get(key) : null),
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: (key) => values.delete(key),
  };
}

test('GitHub OAuth return keeps only a validated Atelier fragment in tab-scoped storage', () => {
  const storage = memoryStorage();
  assert.equal(rememberAtelierReturn(storage, '?return=atelier&returnHash=%23%2Fflights'), '#/flights');
  assert.equal(storage.getItem(ATELIER_RETURN_KEY), '#/flights');
  assert.equal(takeAtelierReturn(storage), './next.html#/flights');
  assert.equal(storage.getItem(ATELIER_RETURN_KEY), null);
  // A new sign-in from a non-Atelier gate clears an earlier remembered route.
  assert.equal(rememberAtelierReturn(storage, '?return=atelier&returnHash=%23%2Fcapture'), '#/capture');
  assert.equal(rememberAtelierReturn(storage, '?return=classic'), '');
  assert.equal(storage.getItem(ATELIER_RETURN_KEY), null);
  // Unsafe URL values are neither stored nor returned, even if storage was
  // written by hand; the callback falls back to the Atelier home.
  for (const value of ['javascript:alert(1)', '//evil.example/x', 'https://evil.example', '#/bad hash', '#/x\n']) {
    rememberAtelierReturn(storage, '?return=atelier&returnHash=' + encodeURIComponent(value));
    assert.equal(storage.getItem(ATELIER_RETURN_KEY), null, value);
    storage.setItem(ATELIER_RETURN_KEY, value);
    assert.equal(takeAtelierReturn(storage), '', value);
    assert.equal(storage.getItem(ATELIER_RETURN_KEY), null, value);
  }
  // Storage can be unavailable; the return still falls back safely.
  const blocked = {
    getItem() { throw new Error('blocked'); },
    setItem() { throw new Error('blocked'); },
    removeItem() { throw new Error('blocked'); },
  };
  assert.equal(rememberAtelierReturn(blocked, '?return=atelier&returnHash=%23%2Fflights'), '#/flights');
  assert.equal(takeAtelierReturn(blocked), '');
  // Only a successful GitHub callback consumes the remembered route.
  for (const search of ['?github=signed_in', '?github=created']) {
    assert.equal(githubSignInReturn(search), true, search);
  }
  for (const search of ['', '?github=linked', '?github_error=denied', '?github=state', '?github=']) {
    assert.equal(githubSignInReturn(search), false, search);
  }
});
