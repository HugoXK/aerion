import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const dockerfile = await readFile(new URL('../Dockerfile', import.meta.url), 'utf8');
const dockerignore = await readFile(new URL('../.dockerignore', import.meta.url), 'utf8');
const build = await readFile(new URL('../scripts/build.mjs', import.meta.url), 'utf8');

// The image builds the bundle with a pinned Node runtime and no npm install, so
// the build stage copies an explicit list of files, and the context is filtered
// by .dockerignore. A module the build script imports but the context excludes
// fails only in the container job, which a developer without a Docker daemon
// cannot reproduce — so both rules are pinned here.
const imported = [...build.matchAll(/from '(\.[^']+)'/g)].map(match => 'scripts/' + match[1].replace(/^\.\//, ''));

const toRegExp = pattern => {
  const body = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '\u0000')
    .replace(/\*/g, '[^/]*')
    .replace(/\u0000/g, '.*')
    .replace(/\?/g, '[^/]');
  return new RegExp(`^${body}$`);
};

// Docker's rule: the last pattern that matches a path decides; a plain pattern
// excludes it and a leading "!" includes it again. A pattern that matches a
// directory matches everything under it, which is how `test` and `docs/plan`
// are kept out of the context.
const selfAndParents = path => path.split('/').map((_, index, parts) => parts.slice(0, index + 1).join('/'));

const included = path => {
  const candidates = selfAndParents(path);
  let decision = true;
  for (const line of dockerignore.split('\n').map(entry => entry.trim()).filter(entry => entry && !entry.startsWith('#'))) {
    const negated = line.startsWith('!');
    const pattern = toRegExp(negated ? line.slice(1) : line);
    if (candidates.some(candidate => pattern.test(candidate))) decision = negated;
  }
  return decision;
};

test('the context rules are read the way Docker reads them', () => {
  assert.equal(included('scripts/build.mjs'), true, 'a negated pattern re-includes a file');
  assert.equal(included('scripts/restore_drill.py'), true);
  assert.equal(included('scripts/smoke.mjs'), false, 'a plain pattern excludes a file');
  assert.equal(included('src/app.mjs'), true, 'a path no pattern matches is in the context');
  assert.equal(included('test/minify.test.mjs'), false);
});

test('the build script imports at least one local module', () => {
  assert.ok(imported.length > 0);
});

for (const path of imported) {
  test(`the image copies ${path}`, () => {
    const copied = new RegExp(`COPY[^\\n]*\\b${path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`);
    assert.match(dockerfile, copied, `${path} is imported by scripts/build.mjs but not copied into the image`);
  });

  test(`the build context contains ${path}`, () => {
    assert.ok(included(path), `${path} is imported by scripts/build.mjs but .dockerignore excludes it from the context`);
  });
}
