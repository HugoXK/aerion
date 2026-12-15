import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { datasetCopy } from '../src/domain/copy.mjs';

// The datasets keep the words of the pipeline that built them; the product
// says the same rules in its own. `src/taxonomy-data.mjs` is a generated copy
// of a dataset and `src/domain/copy.mjs` is the rewrite table itself, so
// neither is a surface.
const SURFACE_SKIP = new Set(['taxonomy-data.mjs', 'copy.mjs']);

async function walk(dir) {
  const files = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await walk(path)));
    else if (/\.(mjs|js|html|css)$/.test(entry.name)) files.push(path);
  }
  return files;
}

function strings(value, out = []) {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) for (const item of value) strings(item, out);
  else if (value && typeof value === 'object') for (const item of Object.values(value)) strings(item, out);
  return out;
}

test('a known dataset phrase is said in the product words', () => {
  const out = datasetCopy('已退役或仅货运/军用的机型不进入完成度分母，单独标记为 excluded');
  assert.equal(out, '已退役或仅货运/军用的机型不进入完成度统计范围，单独标记为「不计入」');
  assert.equal(datasetCopy('低于 30 座的客运分母门槛，未计入分母'), '低于 30 座的客运统计门槛，未计入完成度');
});

test('anything else is printed as the dataset wrote it', () => {
  for (const text of ['航司目录只覆盖在营定期客运航司，不声称全球完整', '已退出主流民用客运服务', 'BTS T-100']) {
    assert.equal(datasetCopy(text), text);
  }
  assert.equal(datasetCopy(''), '');
  assert.equal(datasetCopy(undefined), '');
  assert.equal(datasetCopy(null), '');
});

test('no surface prints a denominator or a version label', async () => {
  const files = await walk('src');
  assert.ok(files.length > 30);
  for (const file of files) {
    if (SURFACE_SKIP.has(file.split('/').pop())) continue;
    const source = await readFile(file, 'utf8');
    assert.doesNotMatch(source, /分母/, `${file} still says 分母`);
    assert.doesNotMatch(source, /分类版本/, `${file} still says 分类版本`);
  }
});

test('every dataset sentence that says 分母 comes out clean', async () => {
  let seen = 0;
  for (const file of ['data/taxonomy.json', 'data/registry/aircraft.json', 'data/registry/airlines.json', 'data/catalogue/airlines.json']) {
    for (const text of strings(JSON.parse(await readFile(file, 'utf8')))) {
      if (!text.includes('分母')) continue;
      seen++;
      assert.doesNotMatch(datasetCopy(text), /分母/, `${file}: ${text}`);
    }
  }
  // The guard fails if the datasets ever stop carrying the phrase, instead of
  // passing because there was nothing to rewrite.
  assert.ok(seen >= 10, `only ${seen} dataset sentences were rewritten`);
});
