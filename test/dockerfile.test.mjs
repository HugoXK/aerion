import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const dockerfile = await readFile(new URL('../Dockerfile', import.meta.url), 'utf8');
const build = await readFile(new URL('../scripts/build.mjs', import.meta.url), 'utf8');

// The image builds the bundle with a pinned Node runtime and no npm install, so
// the build stage copies an explicit list of files. A module the build script
// imports but the list does not name fails only in the container job, which a
// developer without a Docker daemon cannot reproduce — so it is pinned here.
test('the image copies every module the build script imports', () => {
  const imports = [...build.matchAll(/from '(\.[^']+)'/g)].map(match => match[1]);
  assert.ok(imports.length > 0, 'the build script imports at least one local module');
  for (const spec of imports) {
    const path = 'scripts/' + spec.replace(/^\.\//, '');
    const copied = new RegExp(`COPY[^\\n]*\\b${path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`);
    assert.match(dockerfile, copied, `${path} is imported by scripts/build.mjs but not copied into the image`);
  }
});
