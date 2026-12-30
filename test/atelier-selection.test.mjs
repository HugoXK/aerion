import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  createSelection,
  safeFileName,
  formatSelectionSize,
  IMAGE_MAX_BYTES,
  TEXT_MAX_CHARS,
  PDF_MAX_BYTES,
} from '../src/next/selection.mjs';
import { SCHEMA_BYTE_BOUND } from '../src/artefacts.mjs';

const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0]);
const webp = new Uint8Array([0x52, 0x49, 0x46, 0x46, 4, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);
const pdfBytes = new TextEncoder().encode('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n');

const file = (bytes, name, type) => new File([bytes], name, { type });

function harness() {
  const created = [];
  const revoked = [];
  const changes = [];
  const owner = createSelection({
    createObjectUrl: (f) => {
      const url = 'blob:test/' + (created.length + 1);
      created.push({ url, name: f.name });
      return url;
    },
    revokeObjectUrl: (url) => revoked.push(url),
  });
  owner.subscribe((value) => changes.push(value));
  return { owner, created, revoked, changes };
}

function deferredGate() {
  let resolve;
  const promise = new Promise((done) => (resolve = done));
  return { promise, resolve };
}

function slowFile({ name, type, size, bytes, gate, first = bytes }) {
  return {
    name,
    type,
    size,
    slice(start = 0, end = size) {
      const chunk = start === 0 && first ? first : bytes.slice(start, end);
      return {
        async arrayBuffer() {
          await gate.promise;
          return chunk.buffer.slice(chunk.byteOffset, chunk.byteOffset + chunk.byteLength);
        },
      };
    },
  };
}

test('select, replace, clear and dispose keep one generation and revoke old previews', async () => {
  const { owner, created, revoked, changes } = harness();
  assert.equal(owner.generation, 0);
  const first = await owner.select(file(png, 'first.png', 'image/png'), { kind: 'image' });
  assert.equal(first.kind, 'image');
  assert.equal(first.type, 'image/png');
  assert.equal(first.previewUrl, 'blob:test/1');
  assert.equal(first.size, png.length);
  assert.equal(first.name, 'first.png');
  assert.equal(owner.generation, 1);
  assert.equal(created.length, 1);
  assert.equal(changes.at(-1), first);
  assert.equal('file' in first, false);
  assert.equal('bytes' in first, false);
  assert.equal(owner.current, first);

  const second = await owner.replace(file(jpeg, 'second.jpg', 'image/jpeg'), { kind: 'image' });
  assert.equal(second.previewUrl, 'blob:test/2');
  assert.deepEqual(revoked, ['blob:test/1']);
  assert.equal(owner.generation, 2);
  assert.equal(owner.current, second);

  await owner.clear();
  assert.equal(owner.current, null);
  assert.equal(owner.generation, 3);
  assert.equal(revoked.at(-1), 'blob:test/2');
  assert.equal(changes.at(-1), null);

  await owner.clear();
  assert.equal(owner.generation, 4, 'a repeated clear is still a generation step');
  assert.equal(revoked.length, 2);

  const third = await owner.select(file(webp, 'third.webp', 'image/webp'), { kind: 'image' });
  assert.equal(third.type, 'image/webp');
  const gen = owner.generation;
  owner.dispose();
  assert.equal(owner.disposed, true);
  assert.equal(owner.current, null);
  assert.equal(owner.generation, gen + 1);
  assert.equal(revoked.at(-1), third.previewUrl);
  assert.equal(await owner.select(file(png, 'after.png', 'image/png'), { kind: 'image' }), null);
  assert.equal(owner.current, null);
});

test('empty, oversized, forged, mismatched and unsupported files keep the prior selection', async () => {
  const { owner, created, revoked, changes } = harness();
  const prior = await owner.select(file(png, 'valid.png', 'image/png'), { kind: 'image' });
  const beforeChanges = changes.length;
  let beforeGeneration = owner.generation;

  const rejects = [
    [() => owner.replace(file(new Uint8Array(), 'empty.png', 'image/png'), { kind: 'image' }), 'empty'],
    [
      () =>
        owner.replace(
          { name: 'huge.png', type: 'image/png', size: IMAGE_MAX_BYTES + 1, slice: () => { throw Error('must not read'); } },
          { kind: 'image' },
        ),
      'image-size',
    ],
    [() => owner.replace(file(new TextEncoder().encode('not an image'), 'fake.png', 'image/png'), { kind: 'image' }), 'mismatch'],
    [() => owner.replace(file(png, 'renamed.jpg', 'image/jpeg'), { kind: 'image' }), 'mismatch'],
    [() => owner.replace(file(new Uint8Array([0x47, 0x49, 0x46, 0x38, 9, 0]), 'anim.gif', 'image/gif'), { kind: 'image' }), 'image-type'],
    [
      () => owner.replace(file(png, 'wrong-type.png', 'application/pdf'), { kind: 'document' }),
      'mismatch',
    ],
    [() => owner.replace(file(png, 'image-in-doc.png', 'image/png'), { kind: 'document' }), 'document-type'],
    [() => owner.replace(file(new TextEncoder().encode('plain'), 'notes.exe', 'application/zip'), { kind: 'document' }), 'document-type'],
  ];
  for (const [attempt, code] of rejects) {
    await assert.rejects(attempt, (error) => error.code === code, code);
    assert.equal(owner.current, prior, 'prior image survives ' + code);
    assert.equal(owner.generation, ++beforeGeneration + 0);
    beforeGeneration = owner.generation;
  }
  assert.equal(created.length, 1, 'no rejected file makes a preview URL');
  assert.deepEqual(revoked, []);
  assert.equal(changes.length, beforeChanges, 'rejection does not emit a component change');
});

test('document validation accepts PDF and bounded UTF-8 text and rejects bad content', async () => {
  const { owner, changes } = harness();
  assert.equal(PDF_MAX_BYTES, SCHEMA_BYTE_BOUND);
  const pdf = await owner.select(file(pdfBytes, 'ticket.pdf', 'application/pdf'), { kind: 'document' });
  assert.equal(pdf.kind, 'pdf');
  assert.equal(pdf.type, 'application/pdf');
  assert.equal(pdf.previewUrl, '');
  assert.equal(pdf.text, '');
  assert.equal(pdf.truncated, false);
  assert.equal('parsed' in pdf, false);
  assert.equal('fields' in pdf, false);
  const previous = owner.current;

  const rejects = [
    [() => owner.replace(file(new TextEncoder().encode('not a pdf'), 'fake.pdf', 'application/pdf'), { kind: 'document' }), 'mismatch'],
    [
      () =>
        owner.replace(
          { name: 'huge.pdf', type: 'application/pdf', size: PDF_MAX_BYTES + 1, slice: () => { throw Error('must not read'); } },
          { kind: 'document' },
        ),
      'pdf-size',
    ],
    [() => owner.replace(file(new Uint8Array([0xff, 0xfe, 0xfd]), 'bad.txt', 'text/plain'), { kind: 'document' }), 'encoding'],
    [() => owner.replace(file(new Uint8Array([0x61, 0x00, 0x62]), 'nul.txt', 'text/plain'), { kind: 'document' }), 'binary'],
    [() => owner.replace(file(new TextEncoder().encode('   \n\t'), 'blank.txt', 'text/plain'), { kind: 'document' }), 'empty'],
    [() => owner.replace(file(new TextEncoder().encode('text'), 'notes.txt', 'application/pdf'), { kind: 'document' }), 'mismatch'],
  ];
  for (const [attempt, code] of rejects) {
    await assert.rejects(attempt, (error) => error.code === code, code);
    assert.equal(owner.current, previous, 'prior PDF survives ' + code);
  }

  const long = 'A'.repeat(TEXT_MAX_CHARS + 250) + '终点';
  const text = await owner.replace(file(new TextEncoder().encode(long), 'itinerary.txt', 'text/plain'), { kind: 'document' });
  assert.equal(text.kind, 'text');
  assert.equal(text.type, 'text/plain');
  assert.equal(text.text.length, TEXT_MAX_CHARS);
  assert.equal(text.truncated, true);
  assert.equal(text.text, 'A'.repeat(TEXT_MAX_CHARS));
  assert.equal(changes.at(-1), text);

  const short = await owner.replace(file(new TextEncoder().encode('PVG to LHR\n'), 'short.txt', 'text/plain'), {
    kind: 'document',
  });
  assert.equal(short.kind, 'text');
  assert.equal(short.text, 'PVG to LHR\n');
  assert.equal(short.truncated, false);
});

test('accept is a hint: a neutral MIME type is resolved from extension and signature', async () => {
  const { owner } = harness();
  const fromExt = await owner.select(file(png, 'photo.png', ''), { kind: 'image' });
  assert.equal(fromExt.type, 'image/png');
  const pdf = await owner.replace(file(pdfBytes, 'ticket.pdf', ''), { kind: 'document' });
  assert.equal(pdf.kind, 'pdf');
  const text = await owner.replace(file(new TextEncoder().encode('PVG'), 'notes.TXT', 'application/octet-stream'), {
    kind: 'document',
  });
  assert.equal(text.kind, 'text');
  await assert.rejects(
    () => owner.replace(file(png, 'ambiguous', ''), { kind: 'image' }),
    (error) => error.code === 'image-type',
  );
});

test('hostile and long names are sanitized and truncated; size formatting is stable', () => {
  const hostile = '<img src=x onerror=alert(1)>\u202e\u0000' + 'a'.repeat(120) + '.png';
  const safe = safeFileName(hostile);
  assert.ok(Array.from(safe).length <= 64);
  assert.ok(safe.endsWith('…'));
  assert.doesNotMatch(safe, /[\u0000-\u001f\u007f-\u009f\u202a-\u202e]/);
  assert.ok(safe.startsWith('<img src=x onerror=alert(1)>'));
  assert.equal(safeFileName('\u0000\u202e\n'), '');
  assert.equal(safeFileName('a.png'), 'a.png');
  assert.equal(formatSelectionSize(0), '0 B');
  assert.equal(formatSelectionSize(1024), '1.0 KB');
  assert.equal(formatSelectionSize(8 * 1024 * 1024), '8.0 MB');
  assert.equal(formatSelectionSize(100000000), '95 MB');
});

test('late validations are suppressed after replacement, clear, dispose and newer failures', async () => {
  const { owner, created, changes } = harness();
  const prior = await owner.select(file(png, 'prior.png', 'image/png'), { kind: 'image' });
  const slowImage = deferredGate();
  const staleImage = slowFile({ name: 'stale.png', type: 'image/png', size: 12, bytes: png, gate: slowImage });
  const pending = owner.replace(staleImage, { kind: 'image' });
  const current = await owner.replace(file(jpeg, 'current.jpg', 'image/jpeg'), { kind: 'image' });
  slowImage.resolve();
  assert.equal(await pending, null, 'superseded replacement resolves without committing');
  assert.equal(owner.current, current);
  assert.equal(created.length, 2);
  assert.ok(!created.some((entry) => entry.name === 'stale.png'));
  assert.deepEqual(changes.at(-1), current);
  assert.notEqual(current, prior);

  const slowFail = deferredGate();
  const staleBad = slowFile({
    name: 'bad.png',
    type: 'image/png',
    size: 12,
    bytes: png,
    first: new TextEncoder().encode('not-a-png'),
    gate: slowFail,
  });
  const pendingFail = owner.replace(staleBad, { kind: 'image' });
  await owner.replace(file(webp, 'newer.webp', 'image/webp'), { kind: 'image' });
  slowFail.resolve();
  assert.equal(await pendingFail, null, 'a stale validation error is suppressed');
  assert.equal(owner.current.type, 'image/webp');

  const slowClear = deferredGate();
  const pendingClear = owner.replace(
    slowFile({ name: 'cleared.png', type: 'image/png', size: 12, bytes: png, gate: slowClear }),
    { kind: 'image' },
  );
  owner.clear();
  slowClear.resolve();
  assert.equal(await pendingClear, null);
  assert.equal(owner.current, null);
  const createdBeforeDispose = created.length;
  const genBeforeDispose = owner.generation;
  owner.dispose();
  assert.equal(created.length, createdBeforeDispose);
  assert.equal(owner.generation, genBeforeDispose + 1);
  const lateDispose = deferredGate();
  await owner.select(
    slowFile({ name: 'late.png', type: 'image/png', size: 12, bytes: png, gate: lateDispose }),
    { kind: 'image' },
  );
  lateDispose.resolve();
  assert.equal(owner.current, null);
  assert.equal(created.length, createdBeforeDispose);
});

test('selection.mjs keeps File data out of storage, URLs, logs, network and telemetry', () => {
  const source = readFileSync('src/next/selection.mjs', 'utf8').replace(/^\s*\/\/.*$/gm, '');
  assert.doesNotMatch(source, /localStorage|sessionStorage|indexedDB|document\.cookie/);
  assert.doesNotMatch(source, /\bfetch\s*\(|XMLHttpRequest|sendBeacon|WebSocket/);
  assert.doesNotMatch(source, /console\.|location\.|history\.|telemetry/);
});

test('private source follows only the current validated chip', async () => {
  const { owner } = harness();
  const input = file(pdfBytes, 'ticket.pdf', 'application/pdf');
  const record = await owner.select(input, { kind: 'document' });
  assert.equal(owner.fileFor(record), input);
  assert.equal(owner.fileFor({ ...record }), null);
  await assert.rejects(owner.replace(file(png, 'bad.pdf', 'application/pdf'), { kind: 'document' }));
  assert.equal(owner.fileFor(record), input);
  const image = await owner.replace(file(png, 'pass.png', 'image/png'), { kind: 'image' });
  assert.equal(owner.fileFor(record), null);
  assert.equal(owner.fileFor(image).name, 'pass.png');
  owner.dispose();
  assert.equal(owner.fileFor(image), null);
});
