import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';

const directory = 'docs/adr';
const files = (await readdir(directory)).filter(name => name.endsWith('.md')).sort();
const documents = await Promise.all(files.map(async name => ({
  name,
  text: await readFile(`${directory}/${name}`, 'utf8')
})));

const required = ['## Context', '## Decision', '## Consequences', '## Alternatives considered', '## Revisit trigger'];

test('every ADR has a number, a status and the required sections', () => {
  for (const document of documents) {
    const match = document.name.match(/^(\d{4})-[a-z0-9-]+\.md$/);
    assert.ok(match, `${document.name} must be NNNN-slug.md`);
    assert.match(document.text, new RegExp(`^# ADR-${match[1]} · `, 'm'), `${document.name} title must match its number`);
    assert.match(document.text, /^Status: /m, `${document.name} needs a status line`);
    for (const heading of required) {
      assert.ok(document.text.includes(`\n${heading}\n`), `${document.name} needs ${heading}`);
    }
  }
});

test('ADR numbers are unique', () => {
  const numbers = documents.map(document => document.name.slice(0, 4));
  assert.equal(new Set(numbers).size, numbers.length);
  assert.deepEqual(numbers, [...numbers].sort());
});

test('the view-layer decision supersedes the deferred ADR, and lazy mounting supersedes it', async () => {
  const first = documents.find(document => document.name.startsWith('0001-'));
  const decision = documents.find(document => document.name.startsWith('0005-'));
  const lazy = documents.find(document => document.name.startsWith('0008-'));
  assert.ok(first && decision && lazy);
  assert.match(first.text, /Status: \*\*superseded by \[ADR-0005\]\(0005-frontend-view-layer\.md\)\*\*/);
  assert.match(decision.text, /Status: \*\*superseded by \[ADR-0008\]\(0008-lazy-view-mounting\.md\)\*\*/);
  assert.match(decision.text, /Supersedes: ADR-0001/);
  assert.match(decision.text, /Keep vanilla ESM and SVG for v1\.1/);
  assert.match(lazy.text, /Status: accepted/);
  assert.match(lazy.text, /Supersedes: ADR-0005/);
  assert.match(lazy.text, /Mount one world at a time/);
});

test('the view-layer decision cites measured evidence and revisit triggers', () => {
  const decision = documents.find(document => document.name.startsWith('0005-')).text;
  for (const command of ['npm run test:perf', 'npm run test:visual', 'npm run test:a11y', 'npm run test:browser']) {
    assert.ok(decision.includes(command), `ADR-0005 must cite ${command}`);
  }
  assert.match(decision, /88\.6 KB gzip/);
  assert.match(decision, /629 DOM nodes/);
  assert.match(decision, /Re-open this ADR/);
});
