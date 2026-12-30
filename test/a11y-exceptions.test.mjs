import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import {
  parseA11yExceptions,
  isExcepted,
  unusedExceptions,
  scopeRuleKey,
} from '../scripts/a11y-exceptions.mjs';

const sample = `Intro prose.

\`\`\`a11y-exceptions
# comment line
atelier | target-size | .composer-send | The send affordance is an inline icon button inside the composer strip. | HugoXK
static | text-contrast | .muted-on-dark | Low-emphasis caption on the dark theme. | HugoXK
\`\`\`

After prose.`;

test('the exception list parses rows, skips comments and blank lines', () => {
  const rows = parseA11yExceptions(sample);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0], {
    scope: 'atelier',
    rule: 'target-size',
    selector: '.composer-send',
    reason: 'The send affordance is an inline icon button inside the composer strip.',
    owner: 'HugoXK',
  });
  assert.deepEqual(rows[1], {
    scope: 'static',
    rule: 'text-contrast',
    selector: '.muted-on-dark',
    reason: 'Low-emphasis caption on the dark theme.',
    owner: 'HugoXK',
  });
});

test('a malformed row is rejected with the row text', () => {
  assert.throws(() => parseA11yExceptions('```a11y-exceptions\natelier | target-size\n```'), /atelier \| target-size/);
});

test('an unknown scope is rejected', () => {
  const text = '```a11y-exceptions\nnonsense | target-size | .x | Reason. | HugoXK\n```';
  assert.throws(() => parseA11yExceptions(text), /scope must be all, static or atelier/);
});

test('an unclosed fence is rejected', () => {
  assert.throws(() => parseA11yExceptions('```a11y-exceptions\natelier | target-size | .x | Reason. | HugoXK\n'), /not closed/);
});

test('a missing fence parses as an empty list', () => {
  assert.deepEqual(parseA11yExceptions('No fence here.'), []);
});

test('an exception matches by scope, rule and selector substring', () => {
  const rows = parseA11yExceptions(sample);
  assert.ok(isExcepted(rows, 'atelier', 'target-size', 'target-size: <button> is 20×20 (.composer-send)'));
  assert.ok(isExcepted(rows, "static", "text-contrast", 'text-contrast: p.muted-on-dark is 3.2:1'));
  // A static-scoped row does not cover an atelier page.
  assert.ok(!isExcepted(rows, "atelier", "text-contrast", 'text-contrast: p.muted-on-dark is 3.2:1'));
  // "all" scope covers both surfaces.
  const allRow = parseA11yExceptions('```a11y-exceptions\nall | target-size | .x | Reason. | HugoXK\n```');
  assert.ok(isExcepted(allRow, 'atelier', 'target-size', 'target-size: <button> (.x) is 20×20'));
  assert.ok(isExcepted(allRow, 'static', 'target-size', 'target-size: <button> (.x) is 20×20'));
  // Wrong rule or wrong element does not match.
  assert.ok(!isExcepted(rows, 'atelier', 'target-size', 'target-size: <button> is 20×20 (.other)'));
});

test('an exception that never matched is reported as stale', () => {
  const rows = parseA11yExceptions(sample);
  const matched = new Set([scopeRuleKey('atelier', 'target-size', '.composer-send')]);
  assert.equal(unusedExceptions(rows, matched).length, 1);
  assert.equal(unusedExceptions(rows, new Set()).length, 2);
});

test('the shipped list in docs/VERIFY.md is well-formed', async () => {
  const rows = parseA11yExceptions(await readFile('docs/VERIFY.md', 'utf8'));
  // The gate in this PR is the first consumer, so the shipped list is the
  // seed state: whatever exists must parse and carry a handle as owner.
  for (const row of rows) {
    assert.match(row.owner, /^@?[A-Za-z0-9-]+$/, `owner must be a handle: ${row.owner}`);
    assert.ok(row.reason.endsWith('.') || row.reason.endsWith('。'), `a reason is a sentence: ${row.reason}`);
  }
});
