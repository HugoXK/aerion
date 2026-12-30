import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ATELIER_RETURN_KEY,
  atelierReturnTarget,
  githubSignInReturn,
  rememberAtelierReturn,
  safeReturnHash,
  takeAtelierReturn,
} from '../src/shell/worlds.mjs';
import {
  ATELIER_OLD_ROUTES,
  ATELIER_ONLY_ROUTES,

  entryTarget,
  githubCallback,
  resolveAtelierRoute,
} from '../src/next/entry-routes.mjs';
test('supported root fragments stay in Atelier while unknown fragments stay in Atelier', () => {
  assert.deepEqual(
    [...ATELIER_ONLY_ROUTES].sort(),
    ['capture', 'favorites', 'flights', 'sync', 'today'],
  );
  for (const name of [
    'today', 'flights', 'atlas', 'hangar', 'capture', 'explore',
    'passport', 'annual', 'favorites', 'sync', 'settings', 'ledger', 'logbook',
    'add', 'collections', 'research', 'missions', 'profile',
  ]) {
    const target = entryTarget({ hash: '#/' + name, search: '' });
    assert.equal(target.mode, 'atelier', `#/${name} must reach Atelier`);
    assert.equal(target.stripHome, false);
  }
  for (const hash of [
    '#/verify', '#/circle',
    '#/coverage', '#/knowledge', '#/billing',
    '#/unknown', '#/bad%2Fhash',
  ]) {
    assert.equal(entryTarget({ hash }).mode, 'atelier', `${hash} stays in Atelier`);
  }
  const join = entryTarget({ hash: '#/join/token' });
  assert.equal(join.mode, 'atelier');
  assert.equal(join.join, 'token');
  for (const hash of ['#/join/', '#/join/a/b', '#/join/bad%2Ftoken', '#/join/%ZZ']) {
    const target = entryTarget({ hash });
    assert.equal(target.mode, 'atelier', `${hash} stays in Atelier`);
    assert.equal(target.join, undefined, hash);
  }
  for (const hash of ['', '#', '#/', '#/journey', '#/overview']) {
    const target = entryTarget({ hash });
    assert.equal(target.mode, 'atelier');
    assert.equal(target.stripHome, true, `${hash || 'empty hash'} returns to the Atelier home`);
  }
  assert.equal(entryTarget({ hash: '#/ledger', atNext: true }).mode, 'atelier');
  assert.equal(entryTarget({ hash: '#/flights', search: '?github=signed_in' }).stripGithub, true);
  // A callback the node sent back is consumed in Atelier, not sent to classic.
  assert.equal(entryTarget({ search: '?github=linked' }).mode, 'atelier');
  assert.equal(entryTarget({ search: '?github_error=denied' }).mode, 'atelier');
  assert.deepEqual(entryTarget({ search: '?github=linked' }).callback, { error: '', github: 'linked' });
  assert.deepEqual(entryTarget({ search: '?github_error=denied' }).callback, { error: 'denied', github: '' });
  assert.deepEqual(entryTarget({ hash: '#/flights', search: '?github_error=state' }).callback, { error: 'state', github: '' });
  assert.deepEqual(entryTarget({ hash: '#/join/token', search: '?github_error=denied' }).callback, { error: 'denied', github: '' });
  assert.equal(entryTarget({ hash: '#/verify', search: '?github=linked' }).mode, 'atelier');
  assert.equal(entryTarget({ hash: '#/not-a-route', search: '?github_error=denied' }).mode, 'atelier');
  // A sign-in that succeeded, and a value the node never sends, are not
  // callback contexts.
  for (const search of ['', '?github=signed_in', '?github=created', '?github=state', '?github=']) {
    assert.equal(entryTarget({ search }).callback, null, search);
  }
});

test('a callback the node sent back is address-bar data, read once', () => {
  assert.equal(githubCallback(''), null);
  assert.equal(githubCallback('?github=signed_in'), null);
  assert.equal(githubCallback('?github=created'), null);
  assert.deepEqual(githubCallback('?github_error=state&x=1'), { error: 'state', github: '' });
  assert.deepEqual(githubCallback('?github=linked'), { error: '', github: 'linked' });
  assert.deepEqual(githubCallback('?github_error=denied&github=linked'), { error: 'denied', github: 'linked' });
  assert.equal(Object.isFrozen(githubCallback('?github=linked')), true);
});

test('Atelier routes and legacy bridges resolve without a not-found page', () => {
  for (const name of ['today', 'flights', 'atlas', 'hangar', 'capture', 'explore', 'passport', 'annual', 'favorites', 'sync', 'settings']) {
    assert.deepEqual(resolveAtelierRoute('#/' + name), { name });
  }
  assert.deepEqual(resolveAtelierRoute('#/journey'), { name: 'today' });
  assert.deepEqual(resolveAtelierRoute('#/ledger'), { name: 'flights' });
  assert.deepEqual(resolveAtelierRoute('#/add'), { name: 'capture', action: 'add' });
  assert.deepEqual(resolveAtelierRoute(''), { name: 'today' });
  assert.deepEqual(resolveAtelierRoute('#/verify'), { name: 'capture' });
  assert.equal(ATELIER_OLD_ROUTES.size, 0);
  assert.equal(ATELIER_OLD_ROUTES.has('annual'), false, 'annual is a native Atelier route');
  assert.equal(entryTarget({ hash: '#/detail/aircraft/B789' }).mode, 'atelier');
  assert.deepEqual(resolveAtelierRoute('#/detail/aircraft/B789'), {
    name: 'hangar',
    detail: { kind: 'aircraft', id: 'B789' },
  });
  assert.deepEqual(resolveAtelierRoute('#/not-a-route'), { name: 'not-found' });
});

test('only safe Atelier return targets are accepted', () => {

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
