import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseExportZip } from '../src/artefacts.mjs';

// The node writes the companion package of an export with the server code, in the
// one shape this module writes. The browser reader must accept what the node
// writes, and must refuse it once its bytes are damaged.
const IDENT = 'art_' + 'a1'.repeat(16);
const PAYLOAD = new TextEncoder().encode('attachment bytes written by the node '.repeat(40));
const SERVER = fileURLToPath(new URL('../server/', import.meta.url));
const PYTHON = spawnSync('python3', ['--version']).status === 0;

function nodePackage() {
  const dir = mkdtempSync(join(tmpdir(), 'aerion-package-'));
  writeFileSync(join(dir, 'payload.bin'), PAYLOAD);
  const script = `
import hashlib, io, json, sys
from pathlib import Path
from artefacts import export_manifest, write_package
d = Path(sys.argv[1]); source = d / "payload.bin"
ident = ${JSON.stringify(IDENT)}
row = {"id": ident, "sha256": hashlib.sha256(source.read_bytes()).hexdigest(), "content_type": "application/pdf"}
record = {"id": ident, "kind": "pdf"}
state = {"artifacts": [record], "drafts": []}
carried = [(row, source, record)]
manifest = export_manifest(carried, "2026-12-30T05:00:00.000Z")
out = io.BytesIO(); write_package(out, manifest, state, carried)
(d / "package.zip").write_bytes(out.getvalue())
print(json.dumps(manifest))
`;
  const run = spawnSync('python3', ['-c', script, dir], { cwd: SERVER, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  return { dir, manifest: JSON.parse(run.stdout) };
}

test('a package the node writes is accepted by the browser export reader', { skip: !PYTHON }, () => {
  const { dir, manifest } = nodePackage();
  const parsed = parseExportZip(readFileSync(join(dir, 'package.zip')));
  assert.deepEqual(parsed.manifest, manifest);
  assert.deepEqual(parsed.archive, { artifacts: [{ id: IDENT, kind: 'pdf' }], drafts: [] });
  assert.equal(parsed.files.get(IDENT).sha256, manifest.files[IDENT].sha256);
  assert.ok(Buffer.from(parsed.files.get(IDENT).bytes).equals(Buffer.from(PAYLOAD)));
});

test('damaged bytes in a package the node writes are refused by the browser reader', { skip: !PYTHON }, () => {
  const { dir } = nodePackage();
  const bytes = readFileSync(join(dir, 'package.zip'));
  const start = bytes.indexOf(PAYLOAD.subarray(0, 24));
  assert.ok(start > 0, 'the stored member is inside the package');
  bytes[start + 40] ^= 0x5a;
  // The reader checks the entry's CRC first and its manifest hash second; either refusal is a refusal.
  assert.throws(() => parseExportZip(bytes), /CRC check|哈希不匹配/);
});
