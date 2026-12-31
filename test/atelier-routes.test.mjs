import test from 'node:test';
import assert from 'node:assert/strict';
import { ROUTES } from '../src/shell/worlds.mjs';
import {
  ATELIER_ALIASES,
  ATELIER_OLD_ROUTES,
  ATELIER_ROUTE_NAMES,

  entryTarget,
  flightDetailHash,
  hashName,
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
  'page.today', 'page.flights', 'page.flight-detail', 'page.atlas', 'page.hangar', 'page.capture',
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
  assert.equal(summary.exits, 0);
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
  // The flight detail route carries a parameter, so no name list above reaches
  // it. It is checked through a link, and it resolves to its own entry while the
  // Flights list keeps its page entry.
  const legLink = flightDetailHash('0b1c2d3e-4f50-4a6b-8c7d-8e9f0a1b2c3d');
  assert.equal(resolveRouteEntry(ledger, legLink)?.id, 'page.flight-detail');
  assert.equal(resolveRouteEntry(ledger, '#/flights')?.id, 'page.flights');
  const withoutDetail = structuredClone(ledger);
  withoutDetail.shipped = withoutDetail.shipped.filter((row) => row.id !== 'page.flight-detail');
  assert.match(
    validateActionLedger(withoutDetail).join('\n'),
    /Atelier route "#\/flights\/<legId>" resolves to no action-ledger entry/,
  );
  for (const row of [...ledger.shipped, ...ledger.planned]) {
    assert.equal(resolveAction(ledger, row.id), row, `${row.id} resolves uniquely`);
  }
  assert.ok(resolved.has('page.today'));
  assert.ok(resolved.has('page.capture'));
  assert.ok(resolved.has('page.hangar'));
  assert.ok(resolved.has('action.add'));
  assert.deepEqual(registry, {});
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
  assert.equal(ATELIER_OLD_ROUTES.size, 0);
});

test('malformed hashes and encoded separators cannot redirect to another path or host', () => {
  const malformed = [
    '#/bad%2Fhash', '#/bad%2fhash', '#/bad%5Cname', '#/bad%5cname',
    '#/bad%', '#/bad%ZZ', '#/..', '#/%2e%2e/secret', '#/%2e',
    '#/atlas/extra', '#/detail/unknown/B789', '#/detail/aircraft',
    '#/detail//B789', '#/bad hash', 'not-a-hash', '#//evil.example',
    '#/ledger/%2F%2Fevil.example',
    '#/flights/a/b', '#/flights/', '#/flights/%2F', '#/flights/%2e%2e', '#/flights/bad%',
  ];
  for (const hash of malformed) {
    const route = parseAtelierRoute(hash);
    assert.equal(route.context, 'malformed', hash);
    assert.equal(route.name, 'not-found', hash);
    assert.equal(serializeAtelierRoute(route), '', hash);
    assert.equal(entryTarget({ hash }).mode, 'atelier', hash);
  }
  const unsafeReturns = [
    '#/bad%2Fhash', '#/bad%2fhash', '#/bad%5Cname', '#/bad%5cname',
    '#/bad%', '#/bad%ZZ', '#/..', '#/%2e%2e/secret', '#/%2e',
    '#/bad hash', 'not-a-hash', '#/ledger/%2F%2Fevil.example', '#/flights/%2F',
  ];
  for (const hash of unsafeReturns) {
    assert.equal(safeReturnHash(hash), '', hash);

  }
  assert.equal(parseAtelierRoute('#/unknown').context, 'unknown');
  assert.equal(joinTokenFromHash('#/join/a%62c'), 'abc');
  assert.equal(joinTokenFromHash('#/join/bad%2Ftoken'), '');
  assert.equal(joinTokenFromHash('#/join/%ZZ'), '');
  assert.equal(joinTokenFromHash('#/join/'), '');
  for (const safe of ['#/ledger', '#/add', '#/detail/aircraft/B789', '#/detail/airline/%E4%B8%AD%E5%9B%BD',
    '#/flights/0b1c2d3e-4f50-4a6b-8c7d-8e9f0a1b2c3d']) {
    assert.equal(safeReturnHash(safe), safe);
  }

});

test('the flight detail route addresses one leg by its id and keeps its link', () => {
  const id = '0b1c2d3e-4f50-4a6b-8c7d-8e9f0a1b2c3d';
  const hash = flightDetailHash(id);
  assert.equal(hash, '#/flights/' + id);
  const route = parseAtelierRoute(hash);
  assert.deepEqual(route, {
    context: 'page', kind: 'leg', name: 'flights', page: 'flights', leg: { id },
  });
  assert.ok(Object.isFrozen(route) && Object.isFrozen(route.leg));
  assert.equal(serializeAtelierRoute(route), hash);
  assert.deepEqual(resolveAtelierRoute(hash), { name: 'flights', leg: { id } });
  assert.equal(entryTarget({ hash }).mode, 'atelier');
  assert.equal(entryTarget({ hash }).stripHome, false);
  // Without a leg the same first segment is the Flights list, as before.
  const list = parseAtelierRoute('#/flights');
  assert.equal(list.context, 'page');
  assert.equal(list.name, 'flights');
  assert.equal(Object.hasOwn(list, 'leg'), false);
  assert.equal(hashName(hash), 'flights');
  // An id with a reserved character is encoded once in the link and decoded
  // once by the parser, so the leg is found under its own id.
  const odd = flightDetailHash('leg 1#2');
  assert.equal(odd, '#/flights/leg%201%232');
  assert.equal(parseAtelierRoute(odd).leg.id, 'leg 1#2');
  // No id is the list, never a malformed link.
  assert.equal(flightDetailHash(''), '#/flights');
  assert.equal(flightDetailHash(undefined), '#/flights');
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
    'src/sw.js': sources['src/sw.js'].replace("'./index.html',", "'./index.html',\n  './classic.html#/billing',"),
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

test('Atelier has no legacy exit, including offline recovery', async () => {
  const { sources } = await loadRepositoryActionLedger();
  assert.doesNotMatch(sources['src/sw.js'], /'\.\/(app|workspace|session-gate)\.mjs'/);
  for (const module of ['capture-file', 'lifecycle-data', 'next/account-gate', 'next/settings'])
    assert.ok(sources['src/sw.js'].includes("'./" + module + ".mjs'"), module);
  for (const [path, source] of Object.entries(sources)) {
    if (path === 'src/sw.js') {
      // Only an incoming navigation comparison may name the retired page.
      const incoming = "url.pathname === '/classic.html'";
      assert.ok(source.includes(incoming));
      assert.doesNotMatch(source.replace(incoming, ''), /classic\.html|classicExitHref\(/, path);
    }
    if (path.startsWith('src/next'))
      assert.doesNotMatch(source, /classic\.html|classicExitHref\(/, path);
  }
});
