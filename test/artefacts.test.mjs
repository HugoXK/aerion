import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { blank } from '../src/core.mjs';
import { normalizeArchive } from '../src/schema.mjs';
import { sha256Hex } from '../src/profile-schema.mjs';
import {
  ATTACH_KINDS,
  PRODUCT_BYTE_CAP,
  SCHEMA_BYTE_BOUND,
  artifactsForLeg,
  assertProductCap,
  attachmentFileName,
  buildExportZip,
  legBinding,
  makeLocalMetadata,
  mediaTypeFor,
  oversizedRestoreIds,
  parseExportZip,
  remapArtifactIds,
  validateAttachment,
  verifyBlob,
  withAttachment,
  withoutAttachment,
} from '../src/artefacts.mjs';
import { readZip, writeZip } from '../src/zip.mjs';

const airports = new Map(JSON.parse(readFileSync('data/airports.json')).map(row => [row[0], row]));
const digest = value => sha256Hex(value);
const bytes = (n, fill = 7) => new Uint8Array(n).fill(fill);

test('attach UI kinds are image and pdf only; other schema kinds are refused', () => {
  assert.deepEqual([...ATTACH_KINDS], ['image', 'pdf']);
  assert.equal(mediaTypeFor({ name: 'boarding.png', type: 'image/png' }), 'image/png');
  assert.equal(mediaTypeFor({ name: 'ticket.pdf', type: 'application/pdf' }), 'application/pdf');
  assert.equal(mediaTypeFor({ name: 'photo.jpg', type: '' }), 'image/jpeg');
  assert.equal(mediaTypeFor({ name: 'scan.PDF', type: 'application/octet-stream' }), 'application/pdf');
  for (const bad of [
    { name: 'page.html', type: 'text/html' },
    { name: 'icon.svg', type: 'image/svg+xml' },
    { name: 'notes.txt', type: 'text/plain' },
    { name: 'pass.bin', type: 'application/octet-stream' },
    { name: 'movie.mp4', type: 'video/mp4' },
  ]) assert.throws(() => mediaTypeFor(bad), /只支持图片和 PDF 附件/);
  assert.throws(() => validateAttachment({ bytes: 1, contentType: 'image/svg+xml' }), /只支持图片和 PDF 附件/);
});

test('the schema byte bound stays the record ceiling and the product cap refuses a new file', () => {
  assert.equal(SCHEMA_BYTE_BOUND, 100000000);
  assert.equal(PRODUCT_BYTE_CAP, 25000000);
  assert.ok(PRODUCT_BYTE_CAP < SCHEMA_BYTE_BOUND, 'the product cap is below the record ceiling');
  // A record written before the decision keeps validating against the schema bound.
  assert.equal(validateAttachment({ bytes: PRODUCT_BYTE_CAP + 1, contentType: 'image/png' }).kind, 'image');
  assert.equal(validateAttachment({ bytes: SCHEMA_BYTE_BOUND, contentType: 'application/pdf' }).kind, 'pdf');
  assert.throws(() => validateAttachment({ bytes: SCHEMA_BYTE_BOUND + 1, contentType: 'image/png' }), /大小上限/);
  assert.throws(() => validateAttachment({ bytes: -1, contentType: 'image/png' }), /大小无效/);
  // The cap for a new save is inclusive and names the decimal MB the UI states.
  assert.equal(assertProductCap(PRODUCT_BYTE_CAP), undefined);
  assert.throws(() => assertProductCap(PRODUCT_BYTE_CAP + 1), /附件超过单个文件 25 MB 的上限/);
});

test('the attach UI states the cap the save service enforces', () => {
  const megabytes = String(PRODUCT_BYTE_CAP / 1000000);
  const source = readFileSync('src/app.mjs', 'utf8');
  assert.ok(source.includes('添加附件（图片 / PDF，单个不超过 ' + megabytes + ' MB）'));
  assert.ok(source.includes('添加图片或 PDF 附件（单个不超过 ' + megabytes + ' MB）'));
});

test('a hosted restore names every file above the cap before anything is uploaded', () => {
  const artifacts = [{ id: 'art_a' }, { id: 'art_b' }, { id: 'art_c' }];
  const files = new Map([
    ['art_a', { bytes: new Uint8Array(10) }],
    ['art_b', { bytes: new Uint8Array(PRODUCT_BYTE_CAP + 1) }],
    ['art_c', { bytes: new Uint8Array(PRODUCT_BYTE_CAP) }],
  ]);
  assert.deepEqual(oversizedRestoreIds(artifacts, files), ['art_b']);
  assert.deepEqual(oversizedRestoreIds(artifacts, new Map()), []);
  assert.deepEqual(oversizedRestoreIds([], files), []);
  // A plain object keyed by id answers the same way.
  assert.deepEqual(oversizedRestoreIds(artifacts, { art_b: { bytes: new Uint8Array(PRODUCT_BYTE_CAP + 1) } }), ['art_b']);
});

test('archive holds attachment metadata only and localStorage size does not grow with the file', () => {
  const small = makeLocalMetadata({ id: 'art_' + '1'.repeat(32), legId: 'leg-1', contentType: 'image/png', bytes: 1024, sha256: 'a'.repeat(64), now: '2026-12-19T00:00:00.000Z' });
  const large = makeLocalMetadata({ id: 'art_' + '2'.repeat(32), legId: 'leg-1', contentType: 'image/png', bytes: 5000000, sha256: 'b'.repeat(64), now: '2026-12-19T00:00:00.000Z' });
  const smallState = withAttachment(blank(), small, small.receivedAt);
  const largeState = withAttachment(blank(), large, large.receivedAt);
  const smallJson = JSON.stringify(smallState), largeJson = JSON.stringify(largeState);
  assert.ok(smallJson.length < 1000 && largeJson.length < 1000, 'no byte payload enters the archive');
  assert.ok(!largeJson.includes('data:') && !largeJson.includes('base64'));
  assert.ok(Math.abs(largeJson.length - smallJson.length) < 10, 'a bigger file does not grow the serialized archive');
  assert.equal(artifactsForLeg(largeState, 'leg-1').length, 1);
  assert.deepEqual(legBinding(large), { legId: 'leg-1', contentType: 'image/png' });
  assert.equal(attachmentFileName(large), 'artefacts/' + large.id + '.png');
  const restored = normalizeArchive(largeState, airports);
  assert.equal(restored.artifacts.length, 1);
  assert.equal(restored.artifacts[0].origin, 'leg:leg-1|image/png');
});

test('missing or corrupted bytes read as missing with the metadata hash, never as empty content', () => {
  const data = bytes(128, 3);
  const metadata = makeLocalMetadata({ id: 'art_' + '3'.repeat(32), legId: 'leg-1', contentType: 'image/png', bytes: data.length, sha256: digest(data) });
  assert.deepEqual(verifyBlob(metadata, data), { status: 'ok', hash: metadata.contentSha256 });
  const tampered = bytes(128, 4);
  assert.deepEqual(verifyBlob(metadata, tampered), { status: 'missing', hash: metadata.contentSha256, reason: 'corrupt' });
  assert.deepEqual(verifyBlob(metadata, null), { status: 'missing', hash: metadata.contentSha256, reason: 'absent' });
  assert.deepEqual(verifyBlob(metadata, new Uint8Array()), { status: 'missing', hash: metadata.contentSha256, reason: 'absent' });
});

test('adding and deleting an attachment audit the change and delete removes metadata', () => {
  const data = bytes(32, 9);
  const metadata = makeLocalMetadata({ id: 'art_' + '4'.repeat(32), legId: 'leg-1', contentType: 'application/pdf', bytes: data.length, sha256: digest(data), now: '2026-12-19T01:00:00.000Z' });
  const added = withAttachment(blank(), metadata, '2026-12-19T01:00:00.000Z');
  assert.deepEqual(added.audit.map(entry => entry.kind), ['artifact.add']);
  assert.equal(added.audit[0].ref, metadata.id);
  const removed = withoutAttachment(added, metadata.id, '2026-12-19T02:00:00.000Z');
  assert.equal(removed.artifacts.length, 0);
  assert.deepEqual(removed.audit.map(entry => entry.kind), ['artifact.add', 'artifact.delete']);
  assert.equal(removed.audit[1].ref, metadata.id);
  assert.equal(normalizeArchive(removed, airports).audit.length, 2, 'the schema accepts both audit kinds');
});

test('export-with-files zip maps artefact id to file name and sha256, and import verifies and restores both', () => {
  const image = bytes(64, 1), pdf = bytes(48, 2);
  const imageMeta = makeLocalMetadata({ id: 'art_' + '5'.repeat(32), legId: 'leg-1', contentType: 'image/png', bytes: image.length, sha256: digest(image), now: '2026-12-19T00:00:00.000Z' });
  const pdfMeta = makeLocalMetadata({ id: 'art_' + '6'.repeat(32), legId: 'leg-1', contentType: 'application/pdf', bytes: pdf.length, sha256: digest(pdf), now: '2026-12-19T00:00:01.000Z' });
  let state = withAttachment(withAttachment(blank(), imageMeta, imageMeta.receivedAt), pdfMeta, pdfMeta.receivedAt);
  state = { ...state, drafts: [{ id: 'd1', artifactIds: [imageMeta.id], createdAt: imageMeta.receivedAt }] };
  const files = new Map([[imageMeta.id, { bytes: image }], [pdfMeta.id, { bytes: pdf }]]);
  const zip = buildExportZip({ state, files, now: '2026-12-19T03:00:00.000Z' });
  const entries = new Map(readZip(zip).map(entry => [entry.name, entry.data]));
  assert.ok(entries.has('manifest.json') && entries.has('archive.json'));
  const manifest = JSON.parse(new TextDecoder().decode(entries.get('manifest.json')));
  assert.equal(manifest.kind, 'aerion-artefacts');
  assert.deepEqual(manifest.files[imageMeta.id], {
    fileName: 'artefacts/' + imageMeta.id + '.png', sha256: imageMeta.contentSha256, kind: 'image', contentType: 'image/png',
  });
  const archive = JSON.parse(new TextDecoder().decode(entries.get('archive.json')));
  assert.equal(archive.artifacts.length, 2);
  assert.ok(!JSON.stringify(archive).includes(Buffer.from(image).toString('base64')));
  const parsed = parseExportZip(zip);
  assert.equal(parsed.archive.artifacts.length, 2);
  assert.deepEqual([...parsed.files.keys()].sort(), [imageMeta.id, pdfMeta.id].sort());
  assert.equal(digest(parsed.files.get(imageMeta.id).bytes), imageMeta.contentSha256);
  assert.equal(digest(parsed.files.get(pdfMeta.id).bytes), pdfMeta.contentSha256);
  // A tampered file is refused before anything is restored.
  const entriesList = readZip(zip);
  const tampered = entriesList.map(entry => entry.name === 'artefacts/' + imageMeta.id + '.png' ? { ...entry, data: bytes(64, 8) } : entry);
  assert.throws(() => parseExportZip(writeZip(tampered)), /哈希不匹配/);
});

test('hosted import remaps artefact ids through the archive references', () => {
  const old = 'art_' + '7'.repeat(32), fresh = 'art_' + '8'.repeat(32);
  const state = {
    ...blank(),
    artifacts: [{ id: old, kind: 'image', origin: 'leg:leg-1|image/png', receivedAt: '2026-12-19T00:00:00.000Z' }],
    drafts: [{ id: 'd1', artifactIds: [old], provenance: [{ field: 'seat', artifactId: old, start: 0, end: 1 }] }],
    assertions: [{ id: 'a1', evidenceIds: [old] }],
    changeSets: [{ id: 'c1', items: [{ evidenceIds: [old] }] }],
  };
  const mapping = new Map([[old, fresh]]);
  const next = remapArtifactIds(state, mapping);
  assert.equal(next.artifacts[0].id, fresh);
  assert.deepEqual(next.drafts[0].artifactIds, [fresh]);
  assert.equal(next.drafts[0].provenance[0].artifactId, fresh);
  assert.deepEqual(next.assertions[0].evidenceIds, [fresh]);
  assert.deepEqual(next.changeSets[0].items[0].evidenceIds, [fresh]);
});
