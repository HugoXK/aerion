// The canonical SHA-256 over the public snapshot and Circle documents is a
// content-consistency hash, not a cryptographic signature (#174). This gate
// pins the wording the traveller reads and the current documentation; the v3
// `signature` wire field name stays compatible and is not renamed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

const HASH_LABELS = ['content-consistency hash', '内容一致性哈希'];

async function walk(dir, filter) {
  const files = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await walk(path, filter)));
    else if (filter(entry.name)) files.push(path);
  }
  return files;
}

const stripInlineCode = text => text.replace(/`[^`]*`/g, '');

test('user-facing copy calls the canonical SHA-256 a content-consistency hash, never a signature', async () => {
  const files = await walk('src', name => /\.(mjs|html|css)$/.test(name));
  assert.ok(files.length > 30, 'expected the source surfaces');
  for (const file of files) {
    const source = await readFile(file, 'utf8');
    assert.doesNotMatch(source, /签名/, `${file} still calls the hash 签名`);
    assert.doesNotMatch(source, /内容签名|校验签名/, `${file} still calls the hash a signature`);
  }
  for (const file of ['src/app.mjs', 'src/workspace.mjs', 'src/widget.mjs', 'src/widget.html', 'src/profile-schema.mjs']) {
    const source = await readFile(file, 'utf8');
    assert.ok(source.includes('内容一致性哈希'), `${file} does not label the hash as 内容一致性哈希`);
  }
  const widget = await readFile('src/widget.mjs', 'utf8');
  assert.ok(widget.includes('内容一致性哈希校验通过 · 公开聚合统计'));
  const widgetHtml = await readFile('src/widget.html', 'utf8');
  assert.ok(widgetHtml.includes('校验内容一致性哈希'));

  for (const file of ['server/circle.py', 'server/service.py']) {
    const source = await readFile(file, 'utf8');
    for (const old of ['Passport signature', 'Follow document signature', 'Shared logbook signature',
                       'Public snapshot signature', 'content signature', 'signed public document',
                       'two signed documents', 'signed allow-list']) {
      assert.ok(!source.includes(old), `${file} still says "${old}"`);
    }
    assert.ok(source.includes('content-consistency hash'), `${file} does not label the hash as a content-consistency hash`);
  }
  const smoke = await readFile('scripts/smoke.mjs', 'utf8');
  assert.ok(smoke.includes('内容一致性哈希校验通过 · 公开聚合统计'));
  assert.ok(!smoke.includes('签名校验通过'));
});

test('current documentation labels the canonical SHA-256 as a content-consistency hash, never a signature', async () => {
  const docs = ['README.md', 'README.zh.md', 'CHANGELOG.md'];
  const top = await readdir('docs', { withFileTypes: true });
  for (const entry of top) {
    if (entry.isFile() && entry.name.endsWith('.md') && entry.name !== 'VERIFY.md') docs.push('docs/' + entry.name);
  }
  assert.ok(docs.length >= 15, `expected the current documentation set, found ${docs.length}`);
  for (const file of docs) {
    const prose = stripInlineCode(await readFile(file, 'utf8'));
    assert.doesNotMatch(prose, /签名/, `${file} still calls the hash 签名`);
    assert.doesNotMatch(prose, /\bsignature\b/i, `${file} still calls the hash a signature`);
    assert.doesNotMatch(prose, /\bsigned\s+(?:public\s+)?(?:snapshot|passport|profile|document|JSON|bytes|acceptance)/i,
                       `${file} still describes the hash-sealed document as signed`);
    assert.doesNotMatch(prose, /\bre-?signs?\b/i, `${file} still says the hash is re-signed`);
  }
  for (const file of ['README.md', 'README.zh.md', 'CHANGELOG.md', 'docs/ARCHITECTURE.md', 'docs/AUDIT.md',
                      'docs/BRAND.md', 'docs/DEPLOY.md', 'docs/PRODUCT.md', 'docs/ROADMAP.md',
                      'docs/THREAT_MODEL.md', 'docs/WORKSPACE.md']) {
    const text = await readFile(file, 'utf8');
    assert.ok(HASH_LABELS.some(label => text.includes(label)), `${file} does not state the content-consistency hash label`);
  }
});

test('the append-only verification record carries the terminology correction', async () => {
  const verify = await readFile('docs/VERIFY.md', 'utf8');
  assert.match(verify, /content-consistency hash, not a cryptographic signature/);
});
