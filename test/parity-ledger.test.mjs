import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DOC_END,
  DOC_START,
  analyzeParity,
  atelierRoutes,
  classicPages,
  collectClassicExits,
  loadRepositoryParity,
  parityDocErrors,
  validateClassicExits,
  validateLedger,
} from '../scripts/parity-lib.mjs';

test('the checked-in parity ledger covers every classic page, destination and classic exit', async () => {
  const { ledger, deploy, sources } = await loadRepositoryParity();
  const { errors, summary } = analyzeParity({ ledger, deploy, sources });
  assert.deepEqual(errors, []);
  assert.equal(summary.rows, ledger.rows.length);
  assert.equal(summary.pages, classicPages().size);
  assert.ok(summary.retained > 0, 'some classic gaps remain and are recorded');
  assert.ok(summary.rows - summary.retained > 0, 'some capabilities have Atelier destinations');
  for (const page of classicPages()) {
    assert.ok(ledger.rows.some((row) => row.classicPage === page), `${page} needs a capability row`);
  }
  for (const row of ledger.rows) {
    for (const name of row.atelier) assert.ok(atelierRoutes().has(name), `${row.id}: ${name}`);
  }
  const collected = collectClassicExits(sources);
  assert.deepEqual(collected.errors, []);
  assert.ok(summary.exits > 0, 'the gate discovered classic exits in Atelier');
  assert.deepEqual(validateClassicExits(collected.exits, ledger), []);
});

test('a missing classic page, duplicate id, unknown destination or unowned gap fails the gate', async () => {
  const { ledger } = await loadRepositoryParity();
  const missingPage = structuredClone(ledger);
  missingPage.rows = missingPage.rows.filter((row) => row.classicPage !== 'billing');
  assert.match(validateLedger(missingPage).join('\n'), /classic page "billing" has no ledger row/);

  const duplicate = structuredClone(ledger);
  duplicate.rows[1].id = duplicate.rows[0].id;
  assert.match(validateLedger(duplicate).join('\n'), new RegExp(`${duplicate.rows[0].id}: duplicate id`));

  const unknownDestination = structuredClone(ledger);
  unknownDestination.rows[0].atelier = ['nowhere'];
  assert.match(validateLedger(unknownDestination).join('\n'), /unknown Atelier destination "nowhere"/);

  const unowned = structuredClone(ledger);
  unowned.rows.find((row) => row.id === 'verify.reports').owner = '';
  assert.match(validateLedger(unowned).join('\n'), /retained gap needs an owner issue/);

  const empty = structuredClone(ledger);
  empty.rows[0].atelier = [];
  assert.match(validateLedger(empty).join('\n'), /needs an Atelier destination or a retained gap/);

  const unknownPage = structuredClone(ledger);
  unknownPage.rows[0].classicPage = 'nowhere';
  assert.match(validateLedger(unknownPage).join('\n'), /unknown classic page "nowhere"/);
});

test('a classic exit without a ledger row or a retained gap fails the gate', async () => {
  const { ledger } = await loadRepositoryParity();
  const withoutBilling = structuredClone(ledger);
  withoutBilling.rows = withoutBilling.rows.filter((row) => row.classicPage !== 'billing');
  const exits = [{ source: 'test', target: 'billing', page: 'billing' }];
  const missing = validateClassicExits(exits, withoutBilling);
  assert.match(missing.join('\n'), /has no ledger row/);

  const nativeOnly = structuredClone(ledger);
  nativeOnly.rows = nativeOnly.rows.filter((row) => !(row.classicPage === 'overview' && row.retainedReason));
  const noGap = validateClassicExits([{ source: 'test', target: 'overview', page: 'overview' }], nativeOnly);
  assert.match(noGap.join('\n'), /has no retained-gap row/);
});

test('source scanning finds new classic exits and rejects an unregistered dynamic exit', () => {
  const exits = collectClassicExits({
    'src/next/main.mjs': "classicExitHref('ledger.editing');\nclassicDetailHref(kind, code);\n",
    'src/next/lounge.mjs': "classicExitHref('collections.catalogue');",
    'src/next.html': '<a href="./classic.html#/journey">x</a><a href="./classic.html">x</a>',
  });
  assert.deepEqual(exits.errors, []);
  assert.deepEqual(exits.exits.map((exit) => exit.page), ['ledger', 'detail', 'collections', 'overview', 'overview']);

  const unknown = collectClassicExits({
    'src/next/main.mjs': 'classicExitHref(route.other);',
    'src/next/lounge.mjs': '',
    'src/next.html': '',
  });
  assert.match(unknown.errors.join('\n'), /unregistered dynamic classic exit/);

  const invented = collectClassicExits({
    'src/next/main.mjs': "classicExitHref('invented.exit');",
    'src/next/lounge.mjs': '',
    'src/next.html': '',
  });
  assert.match(invented.errors.join('\n'), /unregistered classic exit classicExitHref\("invented\.exit"\)/);
});

test('the DEPLOY table must match the checked-in ledger', async () => {
  const { ledger, deploy } = await loadRepositoryParity();
  assert.ok(deploy.includes(DOC_START) && deploy.includes(DOC_END));
  assert.deepEqual(parityDocErrors(deploy, ledger), []);
  const drifted = deploy.replace('| overview.home |', '| overview.changed |');
  assert.match(parityDocErrors(drifted, ledger).join('\n'), /out of date/);
  const unmarked = deploy.replace(DOC_START, '').replace(DOC_END, '');
  assert.match(parityDocErrors(unmarked, ledger).join('\n'), /missing parity ledger markers/);
});
