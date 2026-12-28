import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

// The container image builds the static bundle from a COPY list. A runtime data
// file that the build script copies but the image does not ship fails the
// image build, and only in CI, because the local build reads the working tree.
// This test keeps the two lists in step.
const build = await readFile('scripts/build.mjs', 'utf8');
const dockerfile = await readFile('Dockerfile', 'utf8');

const runtimeData = (() => {
  const match = build.match(/const runtimeData = \[([^\]]+)\]/);
  assert.ok(match, 'scripts/build.mjs must declare runtimeData');
  return [...match[1].matchAll(/'([^']+)'/g)].map(item => item[1]);
})();

const copiedData = new Set();
const historyInput = "observations/bts-t100-intl/";
for (const line of dockerfile.split('\n')) {
  const match = line.match(/^COPY\s+(.+)$/);
  if (!match) continue;
  const parts = match[1].split(/\s+/);
  const destination = parts.pop();
  for (const source of parts) {
    if (!source.startsWith('data/')) continue;
    // `COPY data/a.json data/b.json ./data/` keeps the file name.
    copiedData.add(source.replace(/^data\//, ''));
    void destination;
  }
}

test('every runtime data file is copied into the image build stage', () => {
  assert.ok(runtimeData.length > 0, 'runtimeData must not be empty');
  const missing = runtimeData.filter(file => !copiedData.has(file));
  assert.deepEqual(missing, [], `Dockerfile must COPY: ${missing.join(', ')}`);
});

test('the image does not copy data files the build script would reject', () => {
  const unexpected = [...copiedData].filter(file => file !== historyInput && !runtimeData.includes(file));
  assert.deepEqual(unexpected, [], `Dockerfile copies data the bundle does not ship: ${unexpected.join(', ')}`);
});

test('the image ships the asset pack the build script copies', () => {
  assert.match(build, /cp\('assets', 'dist\/assets'/, 'scripts/build.mjs must copy the asset pack');
  const copies = dockerfile
    .split('\n')
    .filter(line => /^COPY\s+/.test(line))
    .map(line => line.replace(/^COPY\s+/, '').split(/\s+/).slice(0, -1));
  assert.ok(copies.some(sources => sources.includes('assets')), 'Dockerfile must COPY assets');
});

test('image builds the public projection without copying the raw pack into dist', () => {
  assert.ok(copiedData.has(historyInput));
  assert.ok(dockerfile.includes('COPY scripts/lib/direct-history.mjs ./scripts/lib/'));
  assert.ok(!runtimeData.some(file => file.startsWith('observations/')));
  assert.ok(build.includes("writeFile('dist/direct-history.json'"));
});
