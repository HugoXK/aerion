import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { flight } from '../src/core.mjs';
import { buildSnapshot, publishSnapshot, revokeSnapshot } from '../src/profile.mjs';
import {
  ProfileError,
  SNAPSHOT_FIELDS,
  SNAPSHOT_VERSION,
  serializeSnapshot,
  sha256Hex,
  snapshotView,
  validateSnapshot,
} from '../src/profile-schema.mjs';

const airports = new Map(JSON.parse(readFileSync('data/airports.json')).map(row => [row[0], row]));
const base = { date: '2025-01-01', from: 'PVG', to: 'SFO', airline: 'MU', aircraft: 'B789', number: 'MU1', status: 'flown' };
const now = '2026-01-01T00:00:00.000Z';
const build = rows => buildSnapshot(rows, airports, { now, taxonomyVersion: '2026.12.1' });

test('sha256 matches the FIPS 180-4 vectors', () => {
  assert.equal(sha256Hex(''), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  assert.equal(sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(sha256Hex('The quick brown fox jumps over the lazy dog'), 'd7a8fbb307d7809469ca9abcb0082e4f8d5651e46d3cdb762d02d0bf37c9e592');
});

test('the allow-list is one declarative object and output contains only those fields', () => {
  const dto = build([flight(base, airports)]);
  assert.deepEqual(Object.keys(dto), Object.keys(SNAPSHOT_FIELDS));
  assert.deepEqual(Object.keys(dto.aggregates), [...SNAPSHOT_FIELDS.aggregates]);
  assert.equal(dto.snapshotVersion, SNAPSHOT_VERSION);
  assert.equal(dto.kind, 'aerion-public');
  assert.equal(dto.revokedAt, null);
  assert.deepEqual(Object.keys(dto.coverage), ['airlines', 'aircraft', 'families']);
  assert.match(dto.signature, /^[0-9a-f]{64}$/);
});

test('coverage reports breadth against the versioned taxonomy denominators', () => {
  const dto = build([flight(base, airports)]);
  assert.deepEqual(dto.coverage, {
    airlines: { seen: 1, total: 26 },
    aircraft: { seen: 1, total: 30 },
    families: { seen: 1, total: 16 },
  });
  const view = snapshotView(dto);
  assert.deepEqual(view.coverage.map(item => item.key), ['aircraft', 'families']);
  assert.equal(view.coverage[0].percent, 1 / 30);
  assert.ok(view.notes.every(note => !note.includes('PVG') && !note.includes('B789')));
  const scheduled = flight({ ...base, number: 'MU2', date: '2030-01-01', status: 'scheduled' }, airports);
  const planned = build([scheduled]);
  assert.deepEqual(planned.coverage, { airlines: { seen: 0, total: 26 }, aircraft: { seen: 0, total: 30 }, families: { seen: 0, total: 16 } });
});

test('preview and publish serialise the same bytes for the same DTO', () => {
  const first = build([flight(base, airports)]);
  const second = build([flight(base, airports)]);
  assert.equal(serializeSnapshot(first), serializeSnapshot(second));
  assert.deepEqual(snapshotView(first), snapshotView(second));
  const published = publishSnapshot(first);
  assert.equal(serializeSnapshot(published), serializeSnapshot(first));
  assert.deepEqual(snapshotView(published), snapshotView(first));
  assert.ok(Object.isFrozen(published));
  assert.ok(Object.isFrozen(published.aggregates));
});

test('private markers never appear in the DTO, its bytes or the rendered view', () => {
  const markers = ['PVT-REG', 'PVT-SEAT', 'PVT-NOTE', 'PVT-DATE', 'PVT-CARRIER', 'PVT-FLIGHT'];
  const row = flight({ ...base, date: '2025-01-01', from: 'PVG', to: 'SFO', marketingCarrier: 'MU', flightNumber: 'MU1', registration: markers[0], seat: markers[1], note: markers[2] }, airports);
  const dto = build([row]);
  const payload = serializeSnapshot(dto) + JSON.stringify(snapshotView(dto));
  for (const marker of markers) assert.ok(!payload.includes(marker), marker);
  for (const marker of ['PVG', 'SFO', 'MU1', '2025-01-01']) assert.ok(!payload.includes(marker), marker);
});

test('a revoked snapshot is refused with a clear message', () => {
  const dto = build([flight(base, airports)]);
  const revoked = revokeSnapshot(dto, { now: '2026-02-01T00:00:00.000Z' });
  assert.equal(revoked.revokedAt, '2026-02-01T00:00:00.000Z');
  assert.notEqual(revoked.signature, dto.signature);
  assert.throws(() => validateSnapshot(revoked), error => error instanceof ProfileError && error.code === 'revoked_snapshot' && /撤销/.test(error.message));
});

test('tampering, unexpected fields and old versions are rejected', () => {
  const dto = build([flight(base, airports)]);
  assert.equal(validateSnapshot(dto), dto);
  const tampered = JSON.parse(serializeSnapshot(dto));
  tampered.aggregates.flights += 1;
  assert.throws(() => validateSnapshot(tampered), error => error.code === 'signature_mismatch');
  const leaked = JSON.parse(serializeSnapshot(dto));
  leaked.seat = '32A';
  assert.throws(() => validateSnapshot(leaked), error => error.code === 'unexpected_field');
  const impossible = JSON.parse(serializeSnapshot(dto));
  impossible.coverage.aircraft = { seen: 31, total: 30 };
  assert.throws(() => validateSnapshot(impossible), error => error.code === 'invalid_snapshot');
  const badShape = JSON.parse(serializeSnapshot(dto));
  badShape.coverage.aircraft = { seen: 1 };
  assert.throws(() => validateSnapshot(badShape), error => error.code === 'invalid_snapshot');
  const changed = JSON.parse(serializeSnapshot(dto));
  changed.coverage.aircraft.seen = 0;
  assert.throws(() => validateSnapshot(changed), error => error.code === 'signature_mismatch');
  const old = { kind: 'aerion-public', version: 1, summary: { flights: 1 } };
  assert.throws(() => validateSnapshot(old), error => error.code === 'unsupported_snapshot_version');
});

test('v3 keeps the signature wire field while the error wording says content-consistency hash', () => {
  const dto = build([flight(base, airports)]);
  assert.match(serializeSnapshot(dto), /"signature": "[0-9a-f]{64}"/);
  const tampered = JSON.parse(serializeSnapshot(dto));
  tampered.aggregates.flights += 1;
  assert.throws(() => validateSnapshot(tampered), error =>
    error.code === 'signature_mismatch' &&
    error.message.includes('内容一致性哈希') &&
    !error.message.includes('签名'));
});

test('only flown legs count and scheduled/cancelled rows cannot leak', () => {
  const flown = flight(base, airports);
  const planned = flight({ ...base, number: 'MU2', date: '2030-01-01', status: 'scheduled' }, airports);
  const cancelled = flight({ ...base, number: 'MU3', status: 'cancelled' }, airports);
  const dto = build([flown, planned, cancelled]);
  assert.equal(dto.aggregates.flights, 1);
  assert.deepEqual(dto.airlines, [['MU', 1]]);
  assert.deepEqual(dto.aircraft, [['B789', 1]]);
  assert.deepEqual(snapshotView(dto).summary.map(item => item.key), [...SNAPSHOT_FIELDS.aggregates]);
});
