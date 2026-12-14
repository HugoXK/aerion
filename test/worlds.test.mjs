import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  WORLDS, ACCOUNT, PAGE_LABELS, ROUTES, MOBILE_WORLDS,
  resolveRoute, worldOf, worldById, worldHref, pageHref, subtabsFor
} from '../src/shell/worlds.mjs';

const surfaces = JSON.parse(await readFile('design/surfaces.json', 'utf8'));
const surfaceIds = new Set(surfaces.surfaces.map(surface => surface.id));

test('every page belongs to exactly one world or to the account area', () => {
  const pages = [...WORLDS, ACCOUNT].flatMap(world => world.pages);
  assert.deepEqual([...pages].sort(), Object.keys(PAGE_LABELS).sort());
  assert.equal(new Set(pages).size, pages.length, 'a page may not belong to two worlds');
  for (const page of Object.keys(PAGE_LABELS)) assert.ok(worldOf(page), `${page} needs a world`);
  assert.equal(worldOf('coverage').id, ACCOUNT.id);
});

test('the six worlds are named once and each uses a declared surface', () => {
  assert.deepEqual(WORLDS.map(world => world.id), ['journey', 'atlas', 'logbook', 'hangar', 'explore', 'passport']);
  for (const world of [...WORLDS, ACCOUNT]) {
    assert.ok(surfaceIds.has(world.surface), `${world.id} uses an undeclared surface ${world.surface}`);
    assert.ok(world.label && world.labelEn, `${world.id} needs a Chinese and an English label`);
    assert.ok(world.home === null || world.pages.includes(world.home), `${world.id} home must be one of its pages`);
  }
  const declared = new Set(surfaces.surfaces.flatMap(surface => surface.worlds));
  for (const world of WORLDS) {
    const used = surfaces.surfaces.filter(surface => surface.worlds.includes(world.id)).map(surface => surface.id);
    assert.deepEqual(used, [world.surface], `${world.id} must be named by exactly its own surface`);
  }
  for (const id of declared) assert.ok(worldById(id) || id === 'settings', `surface names unknown world ${id}`);
});

test('every route that existed before 3.0 still resolves to the same page', () => {
  const legacy = {
    overview: 'overview', atlas: 'atlas', ledger: 'ledger', collections: 'collections', research: 'research',
    profile: 'profile', annual: 'annual', coverage: 'coverage', knowledge: 'knowledge', circle: 'circle',
    billing: 'billing', settings: 'settings', add: 'ledger', missions: 'research', explore: 'research'
  };
  for (const [name, page] of Object.entries(legacy)) {
    assert.equal(ROUTES[name], page, `#/${name} must keep resolving to ${page}`);
    assert.equal(resolveRoute('#/' + name).page, page);
    assert.equal(resolveRoute('#' + name).page, page);
  }
  assert.equal(resolveRoute('').page, 'overview');
  assert.equal(resolveRoute('#/').page, 'overview');
  assert.equal(resolveRoute('').known, true, 'the default route is not a missing page');
  assert.equal(resolveRoute('#/').known, true);
});

test('the world routes resolve to their home pages', () => {
  for (const world of WORLDS) {
    const route = resolveRoute(worldHref(world));
    assert.equal(route.page, world.home);
    assert.equal(route.world.id, world.id);
    assert.equal(route.known, true);
    assert.equal(pageHref(world.home), worldHref(world));
  }
  for (const page of ['annual', 'circle', 'coverage', 'knowledge', 'billing', 'settings', 'detail']) {
    assert.equal(resolveRoute(pageHref(page)).page, page);
  }
});

test('a detail route keeps its kind and code, and an unknown route is stated', () => {
  const detail = resolveRoute('#/detail/aircraft/B789');
  assert.equal(detail.page, 'detail');
  assert.equal(detail.kind, 'aircraft');
  assert.equal(detail.code, 'B789');
  assert.equal(detail.world.id, 'hangar');
  assert.equal(resolveRoute('#/detail/airline/%E4%B8%AD%E5%9B%BD').code, '中国');
  assert.doesNotThrow(() => resolveRoute('#/detail/airport/%E0%A4%A'));
  const unknown = resolveRoute('#/nope');
  assert.equal(unknown.page, 'overview');
  assert.equal(unknown.known, false);
});

test('the mobile tab bar has five worlds and Explore is reached otherwise', () => {
  assert.deepEqual(MOBILE_WORLDS.map(world => world.id), ['journey', 'atlas', 'logbook', 'hangar', 'passport']);
  assert.equal(worldOf('research').mobile, false);
});

test('only a world with more than one page shows sub-tabs', () => {
  assert.deepEqual(subtabsFor('profile'), [
    { page: 'profile', label: '主页', href: '#/passport' },
    { page: 'annual', label: '年度', href: '#/annual' },
    { page: 'circle', label: '圈子', href: '#/circle' }
  ]);
  assert.deepEqual(subtabsFor('annual').map(tab => tab.page), ['profile', 'annual', 'circle']);
  assert.deepEqual(subtabsFor('overview'), []);
  assert.deepEqual(subtabsFor('collections'), []);
  assert.deepEqual(subtabsFor('coverage'), []);
});
