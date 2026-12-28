import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { ROUTES } from '../src/shell/worlds.mjs';
import {
  ATELIER_ALIASES,
  ATELIER_OLD_ROUTES,
  ATELIER_ROUTE_NAMES,
  atelierAuthRedirect,
  entryTarget,
  joinTokenFromHash,
  parseAtelierRoute,
  parseEntryContext,
  resolveAtelierRoute,
  safeReturnHash,
  serializeAtelierRoute,
} from '../src/next/entry-routes.mjs';
import {
  analyzeActionLedger,
  collectClassicExitReferences,
  loadRepositoryActionLedger,
  resolveAction,
  resolveRouteEntry,
  validateActionLedger,
  validateReferencedActions,
} from '../scripts/action-ledger-lib.mjs';
import { classicDetailHref, classicExitHref, classicOldHref } from '../src/next/classic-exits.mjs';

const REGRESSION_IDS = [
  'atelier-routes:routes',
  'atelier-routes:actions',
  'atelier-routes:exits',
  'atelier-routes:forms',
  'atelier-routes:commands',
  'atelier-routes:rooms',
  'atelier-routes:shortcuts',
  'atelier-routes:account',
];
const REPOSITORY_IDS = [
  'page.today', 'page.flights', 'page.atlas', 'page.hangar', 'page.capture',
  'page.explore', 'page.passport', 'page.favorites', 'page.sync', 'page.settings',
  'action.add', 'account.atelier-join', 'account.atelier-callback', 'account.github-return', 'account.auth-gate',
  'account.atelier-gate',
];

test('the checked-in action ledger covers every classic page, form, command, room, shortcut and account action', async () => {
  assert.deepEqual(REGRESSION_IDS, [
    'atelier-routes:routes',
    'atelier-routes:actions',
    'atelier-routes:exits',
    'atelier-routes:forms',
    'atelier-routes:commands',
    'atelier-routes:rooms',
    'atelier-routes:shortcuts',
    'atelier-routes:account',
  ]);
  const { ledger, registry, sources } = await loadRepositoryActionLedger();
  const { errors, summary } = analyzeActionLedger({ ledger, registry, sources });
  assert.deepEqual(errors, []);
  assert.ok(summary.shipped > 0 && summary.planned > 0, 'shipped and planned capabilities are tracked separately');
  for (const kind of ['page', 'form', 'command', 'room', 'shortcut', 'account']) {
    assert.ok(summary.byKind[kind] > 0, `${kind} capabilities are covered`);
  }
  assert.equal(summary.pages, 14);
  assert.equal(summary.routes, Object.keys(ROUTES).length);
  assert.ok(summary.exits > 0);
  for (const id of REPOSITORY_IDS) assert.ok(resolveAction(ledger, id), `${id} resolves to one ledger entry`);
  for (const section of ['shipped', 'planned']) {
    for (const row of ledger[section]) {
      assert.equal(row.maturity, section);
      assert.ok(resolveAction(ledger, row.id), `${row.id} resolves`);
    }
  }
});

test('every ROUTES destination and named action resolves to one ledger entry', async () => {
  const { ledger, registry, sources } = await loadRepositoryActionLedger();
  const resolved = new Set();
  for (const key of Object.keys(ROUTES)) {
    const row = resolveRouteEntry(ledger, '#/' + key);
    assert.ok(row, `ROUTES.${key} resolves to one action ledger entry`);
    resolved.add(row.id);
  }
  for (const name of ATELIER_ROUTE_NAMES) {
    assert.ok(resolveRouteEntry(ledger, '#/' + name), name);
  }
  for (const alias of Object.keys(ATELIER_ALIASES)) {
    assert.ok(resolveRouteEntry(ledger, '#/' + alias), alias);
  }
  for (const row of [...ledger.shipped, ...ledger.planned]) {
    assert.equal(resolveAction(ledger, row.id), row, `${row.id} resolves uniquely`);
  }
  assert.ok(resolved.has('page.today'));
  assert.ok(resolved.has('page.verify'));
  assert.ok(resolved.has('page.detail'));
  assert.ok(resolved.has('action.add'));
  assert.ok(registry['page.verify']);
  assert.deepEqual(analyzeActionLedger({ ledger, registry, sources }).errors, []);
});

test('an invented missing action and malformed ledger entries fail validation', async () => {
  const { ledger } = await loadRepositoryActionLedger();
  assert.equal(resolveAction(ledger, 'invented.missing'), null);
  assert.match(validateReferencedActions(ledger, ['invented.missing']).join('\n'), /referenced action "invented\.missing" has no single/);

  const withoutAdd = structuredClone(ledger);
  withoutAdd.shipped = withoutAdd.shipped.filter((row) => row.id !== 'action.add');
  assert.match(validateActionLedger(withoutAdd).join('\n'), /ROUTES destination "add" resolves to no single action-ledger entry/);

  const wrongMaturity = structuredClone(ledger);
  wrongMaturity.shipped[0].maturity = 'planned';
  assert.match(validateActionLedger(wrongMaturity).join('\n'), /maturity must match its "shipped" section/);

  const duplicate = structuredClone(ledger);
  duplicate.planned.push(structuredClone(duplicate.shipped[0]));
  assert.match(validateActionLedger(duplicate).join('\n'), /duplicate id/);

  const missingSource = structuredClone(ledger);
  missingSource.shipped[0].sourceSymbol = 'src/shell/worlds.mjs#symbol-that-does-not-exist';
  const { sources } = await loadRepositoryActionLedger();
  assert.match(validateActionLedger(missingSource, { sources }).join('\n'), /source symbol "symbol-that-does-not-exist" not found/);
});

test('the route parser normalizes worlds aliases, preserves add intent and validates kinds', () => {
  assert.equal(ATELIER_ALIASES.journey, 'today');
  assert.equal(ATELIER_ALIASES.overview, 'today');
  assert.equal(ATELIER_ALIASES.ledger, 'flights');
  assert.equal(ATELIER_ALIASES.logbook, 'flights');
  assert.equal(ATELIER_ALIASES.add, 'capture');
  assert.equal(ATELIER_ALIASES.collections, 'hangar');
  assert.equal(ATELIER_ALIASES.research, 'explore');
  assert.equal(ATELIER_ALIASES.missions, 'explore');
  assert.equal(ATELIER_ALIASES.profile, 'passport');
  assert.equal(ATELIER_ALIASES.atlas, 'atlas');
  assert.equal(ATELIER_ALIASES.settings, 'settings');
  for (const [alias, page] of Object.entries(ATELIER_ALIASES)) {
    const route = parseAtelierRoute('#/' + alias);
    if (alias === 'add') {
      assert.deepEqual(route, {
        context: 'action', action: 'add', name: 'capture', page: 'capture', alias: 'add',
      });
    } else {
      assert.equal(route.context, 'page', alias);
      assert.equal(route.name, page, alias);
      assert.equal(route.page, page, alias);
      assert.equal(route.alias, alias, 'the shared alias stays intact');
    }
    assert.equal(serializeAtelierRoute(route), '#/' + alias);
  }
  const detail = parseAtelierRoute('#/detail/aircraft/B789');
  assert.equal(detail.context, 'page');
  assert.deepEqual(detail.detail, { kind: 'aircraft', id: 'B789' });
  assert.equal(serializeAtelierRoute(detail), '#/detail/aircraft/B789');
  const encoded = parseAtelierRoute('#/detail/airline/%E4%B8%AD%E5%9B%BD');
  assert.deepEqual(encoded.detail, { kind: 'airline', id: '中国' });
  assert.equal(serializeAtelierRoute(encoded), '#/detail/airline/%E4%B8%AD%E5%9B%BD');
  for (const name of ATELIER_OLD_ROUTES) {
    const route = parseAtelierRoute('#/' + name);
    assert.equal(route.context, 'legacy', name);
    if (name !== 'detail') assert.equal(serializeAtelierRoute(route), '#/' + name);
  }
});

test('malformed hashes and encoded separators cannot redirect to another path or host', () => {
  const malformed = [
    '#/bad%2Fhash', '#/bad%2fhash', '#/bad%5Cname', '#/bad%5cname',
    '#/bad%', '#/bad%ZZ', '#/..', '#/%2e%2e/secret', '#/%2e',
    '#/atlas/extra', '#/detail/unknown/B789', '#/detail/aircraft',
    '#/detail//B789', '#/bad hash', 'not-a-hash', '#//evil.example',
    '#/ledger/%2F%2Fevil.example',
  ];
  for (const hash of malformed) {
    const route = parseAtelierRoute(hash);
    assert.equal(route.context, 'malformed', hash);
    assert.equal(route.name, 'not-found', hash);
    assert.equal(serializeAtelierRoute(route), '', hash);
    assert.equal(entryTarget({ hash }).mode, 'classic', hash);
  }
  const unsafeReturns = [
    '#/bad%2Fhash', '#/bad%2fhash', '#/bad%5Cname', '#/bad%5cname',
    '#/bad%', '#/bad%ZZ', '#/..', '#/%2e%2e/secret', '#/%2e',
    '#/bad hash', 'not-a-hash', '#/ledger/%2F%2Fevil.example',
  ];
  for (const hash of unsafeReturns) {
    assert.equal(safeReturnHash(hash), '', hash);
    assert.match(atelierAuthRedirect(hash), /^\.\/classic\.html\?return=atelier$/, hash);
  }
  assert.equal(parseAtelierRoute('#/unknown').context, 'unknown');
  assert.equal(joinTokenFromHash('#/join/a%62c'), 'abc');
  assert.equal(joinTokenFromHash('#/join/bad%2Ftoken'), '');
  assert.equal(joinTokenFromHash('#/join/%ZZ'), '');
  assert.equal(joinTokenFromHash('#/join/'), '');
  for (const safe of ['#/ledger', '#/add', '#/detail/aircraft/B789', '#/detail/airline/%E4%B8%AD%E5%9B%BD']) {
    assert.equal(safeReturnHash(safe), safe);
  }
  for (const bad of ['../x', '%ZZ', '%2F', '..']) {
    assert.throws(() => classicDetailHref('aircraft', bad), /classic detail id/, bad);
  }
  assert.throws(() => classicOldHref('detail/aircraft/..'), /classic detail id/);
  assert.throws(() => classicOldHref('detail/aircraft/%2F'), /Encoded separator/);
});

test('return contexts distinguish OAuth callbacks from page and action navigation', () => {
  const callback = parseEntryContext({ hash: '', search: '?github=signed_in' });
  assert.equal(callback.context, 'return');
  assert.equal(callback.kind, 'github-signin');
  assert.equal(parseEntryContext({ hash: '', search: '?github=created' }).kind, 'github-signin');
  const linked = parseEntryContext({ hash: '#/flights', search: '?github=linked' });
  assert.equal(linked.context, 'return');
  assert.equal(linked.kind, 'github-callback');
  assert.equal(linked.route.name, 'flights');
  const denied = parseEntryContext({ hash: '', search: '?github_error=denied' });
  assert.equal(denied.kind, 'github-callback');
  assert.equal(entryTarget({ hash: '#/flights', search: '?github_error=denied' }).mode, 'atelier');
  assert.deepEqual(entryTarget({ hash: '#/flights', search: '?github_error=denied' }).callback, { error: 'denied', github: '' });
  const join = parseAtelierRoute('#/join/invite-token');
  assert.equal(join.context, 'return');
  assert.equal(join.kind, 'join');
  assert.equal(join.token, 'invite-token');
  assert.equal(entryTarget({ hash: '#/join/invite-token' }).mode, 'atelier');
  assert.equal(entryTarget({ hash: '#/join/invite-token' }).join, 'invite-token');
  assert.equal(serializeAtelierRoute({ ...join, token: 'a b' }), '#/join/a%20b');
  assert.equal(resolveAtelierRoute('#/flights').name, 'flights');
});

test('the classic-exit ratchet forbids a new classic URL or an unregistered builder call', async () => {
  const { ledger, registry, sources } = await loadRepositoryActionLedger();
  const withHtml = {
    ...sources,
    'src/next.html': sources['src/next.html'].replace('</body>', '<a href="./classic.html#/billing">x</a></body>'),
  };
  assert.match(
    collectClassicExitReferences({ sources: withHtml, registry }).errors.join('\n'),
    /unregistered classic reference "\.\/classic\.html#\/billing"/,
  );
  const withSw = {
    ...sources,
    'src/sw.js': sources['src/sw.js'].replace("'./classic.html',", "'./classic.html',\n  './classic.html#/billing',"),
  };
  assert.match(
    collectClassicExitReferences({ sources: withSw, registry }).errors.join('\n'),
    /unregistered classic reference "\.\/classic\.html#\/billing"/,
  );
  const withRawMain = {
    ...sources,
    'src/next/main.mjs': sources['src/next/main.mjs'] + "\nconst unregistered = './classic.html#/billing';\n",
  };
  assert.match(
    collectClassicExitReferences({ sources: withRawMain, registry }).errors.join('\n'),
    /src\/next\/main\.mjs: unregistered classic reference/,
  );
  for (const [href, expected] of [
    ['classic.html#/billing', 'classic.html#/billing'],
    ['/classic.html#/billing', '/classic.html#/billing'],
  ]) {
    const withVariant = {
      ...sources,
      'src/next.html': sources['src/next.html'].replace('</body>', `<a href="${href}">x</a></body>`),
    };
    assert.match(
      collectClassicExitReferences({ sources: withVariant, registry }).errors.join('\n'),
      new RegExp(`unregistered classic reference "${expected.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`),
      href,
    );
  }
  const withBuilder = {
    ...sources,
    'src/next/main.mjs': sources['src/next/main.mjs'] + "\nconst bad = classicExitHref('invented.exit');\n",
  };
  assert.match(
    collectClassicExitReferences({ sources: withBuilder, registry }).errors.join('\n'),
    /unregistered classic exit builder reference classicExitHref\("invented\.exit"\)/,
  );
  const withDynamic = {
    ...sources,
    'src/next/main.mjs': sources['src/next/main.mjs'] + '\nconst bad = classicExitHref(route.other);\n',
  };
  assert.match(
    collectClassicExitReferences({ sources: withDynamic, registry }).errors.join('\n'),
    /unregistered dynamic classic exit builder reference/,
  );
  const withUnused = {
    ...registry,
    'unused.exit': {
      id: 'unused.exit', target: 'ledger', page: 'ledger', mode: 'classic-fallback',
      static: [], retirement: 'test',
    },
  };
  assert.match(
    collectClassicExitReferences({ sources, registry: withUnused }).errors.join('\n'),
    /unused classic exit exception "unused\.exit"/,
  );
  assert.deepEqual(collectClassicExitReferences({ sources, registry }).errors, []);
  assert.deepEqual(analyzeActionLedger({ ledger, registry, sources }).errors, []);
});

test('a new classic form, room or button fails the ledger gate', async () => {
  const { ledger, sources } = await loadRepositoryActionLedger();
  const mutated = {
    ...sources,
    'src/index.html': sources['src/index.html'].replace(
      '</body>',
      '<form id="new-form"></form><button id="new-button" type="button">x</button><div data-room="new-room"></div></body>',
    ),
  };
  const errors = validateActionLedger(ledger, { sources: mutated }).join('\n');
  assert.match(errors, /classic form "new-form" has no action-ledger entry/);
  assert.match(errors, /classic command "new-button" has no action-ledger entry/);
  assert.match(errors, /classic room "new-room" has no action-ledger entry/);
});

test('Atelier Settings and Sync keep a visible registered entry to the classic sync panel', async () => {
  const { ledger, sources } = await loadRepositoryActionLedger();
  // Root #/settings now belongs to Atelier; the classic sync panel stays at
  // the registered classic settings exit.
  assert.equal(entryTarget({ hash: '#/settings' }).mode, 'atelier');
  assert.equal(classicExitHref('settings.account'), './classic.html#/settings');
  assert.equal(classicExitHref('settings.device-tokens'), './classic.html#/settings');
  assert.ok(sources['src/index.html'].includes('id="sync-panel"'));
  // Atelier Settings and Sync expose visible links through those exits, so a
  // user in the new frontend can still reach the classic sync panel.
  for (const id of ['settings.account', 'settings.device-tokens']) {
    assert.ok(resolveAction(ledger, id), `${id} is registered in the action ledger`);
    assert.ok(
      sources['src/next/main.mjs'].includes(`classicExitHref('${id}')`),
      `${id} is used as a visible Atelier entry`,
    );
  }
  assert.ok(sources['src/next/main.mjs'].includes("t('账户及同步')"));
  assert.ok(sources['src/next/main.mjs'].includes("t('管理同步包、冲突与设备令牌')"));
  assert.ok(resolveAction(ledger, 'page.settings'));
  assert.ok(resolveAction(ledger, 'page.sync'));
  // The sync smoke drives the classic sync panel through that classic exit,
  // not the root fragment that Atelier now owns.
  const syncSmoke = await readFile(new URL('../scripts/sync-smoke.mjs', import.meta.url), 'utf8');
  assert.ok(syncSmoke.includes("baseA + '/classic.html#/settings'"));
  assert.ok(!syncSmoke.includes("baseA + '/#/settings'"));
});
