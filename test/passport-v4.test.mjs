// Signed passport v4: the browser verifies the device-key Ed25519 signature
// with WebCrypto, while the node signs and verifies with the stdlib-only
// pure-Python implementation. Cross-checking the canonical bytes and a
// Python-produced signature here pins the two implementations together.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { sealSnapshot, sha256Hex } from '../src/profile-schema.mjs';
import {
  PASSPORT_FIELDS_V3,
  canonicalPassport,
  passportFingerprint,
  passportKeyId,
  passportPayload,
  verifyPassport,
  verifyPassportSignature,
} from '../src/passport-crypto.mjs';

const SEED = '9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60';
const PUBLIC = 'd75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a';
const RFC_SIGNATURE = 'e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b';

function python(args) {
  return execFileSync('python3', args, {
    encoding: 'utf8',
    env: { ...process.env, PYTHONPATH: 'server' },
  }).trim();
}

function snapshot() {
  return sealSnapshot({
    snapshotVersion: 3,
    kind: 'aerion-public',
    generatedAt: '2026-01-01T00:00:00.000Z',
    taxonomyVersion: '2026.12.1',
    aggregates: { flights: 1, airports: 2, airlines: 1, aircraft: 1, km: 9877 },
    coverage: { airlines: { seen: 1, total: 26 }, aircraft: { seen: 1, total: 30 }, families: { seen: 1, total: 16 } },
    airlines: [['MU', 1]],
    aircraft: [['B77W', 1]],
    revokedAt: null,
  });
}

function draft(overrides = {}) {
  return {
    format: 'aerion-passport-v4',
    passportVersion: 4,
    passportId: 'pp_' + '1'.repeat(32),
    handle: 'northwind',
    displayName: '北风 Traveller',
    avatar: { initials: 'NW', tone: 'sky' },
    months: [{ month: '2025-03', flights: 1, km: 9877 }],
    snapshot: snapshot(),
    publishedAt: '2026-01-01T00:00:00.000000+00:00',
    revokedAt: null,
    issuer: { keyId: passportKeyId(PUBLIC), algorithm: 'Ed25519', publicKey: PUBLIC },
    ...overrides,
  };
}

function pythonSign(document) {
  const payload = python([
    '-c',
    'import json,sys,circle; s=circle.CircleStore.__new__(circle.CircleStore); '
    + 'print(s._passport_payload(json.loads(sys.argv[1])).hex())',
    JSON.stringify(document),
  ]);
  return { payload, signature: python(['server/ed25519.py', 'sign', SEED, payload]) };
}

function signed(document) {
  const { payload, signature } = pythonSign(document);
  return { ...document, signature, payload };
}

test('WebCrypto Ed25519 verifies the RFC 8032 vector', async () => {
  const key = await globalThis.crypto.subtle.importKey(
    'raw',
    Uint8Array.from(Buffer.from(PUBLIC, 'hex')),
    { name: 'Ed25519' },
    false,
    ['verify'],
  );
  const ok = await globalThis.crypto.subtle.verify(
    { name: 'Ed25519' },
    key,
    Uint8Array.from(Buffer.from(RFC_SIGNATURE, 'hex')),
    new Uint8Array(0),
  );
  assert.equal(ok, true);
  const tampered = Buffer.from(RFC_SIGNATURE, 'hex');
  tampered[0] ^= 1;
  assert.equal(await globalThis.crypto.subtle.verify(
    { name: 'Ed25519' }, key, Uint8Array.from(tampered), new Uint8Array(0)), false);
});

test('JS canonical bytes match Python and a Python signature verifies in WebCrypto', async () => {
  const document = draft();
  const jsPayload = Buffer.from(passportPayload(document)).toString('hex');
  const { payload, signature } = pythonSign(document);
  assert.equal(jsPayload, payload);
  const complete = { ...document, signature };
  assert.match(signature, /^[0-9a-f]{128}$/);
  assert.equal(await verifyPassportSignature(complete), true);
  const tampered = { ...complete, handle: 'impostor' };
  assert.equal(await verifyPassportSignature(tampered), false);
});

test('typed verification distinguishes valid, tampered, unknown issuer and revoked', async () => {
  const complete = signed(draft());
  const fingerprint = passportFingerprint(PUBLIC);
  const valid = await verifyPassport(complete, { pinnedFingerprints: [fingerprint] });
  assert.equal(valid.ok, true);
  assert.equal(valid.signed, true);
  assert.equal(valid.keyId, passportKeyId(PUBLIC));
  assert.equal(valid.fingerprint, fingerprint);

  const unknown = await verifyPassport(complete, { pinnedFingerprints: [] });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.code, 'unknown_issuer');
  assert.equal(unknown.details.fingerprint, fingerprint);
  assert.equal(unknown.details.requiresConfirmation, true);
  assert.equal(unknown.details.rotation, false);
  const rotated = await verifyPassport(complete, { pinnedFingerprints: ['0'.repeat(64)] });
  assert.equal(rotated.code, 'unknown_issuer');
  assert.equal(rotated.details.rotation, true);

  const tampered = await verifyPassport({ ...complete, displayName: 'Someone Else' },
    { pinnedFingerprints: [fingerprint] });
  assert.equal(tampered.ok, false);
  assert.equal(tampered.code, 'tampered_content');

  const revokedDoc = signed(draft({ revokedAt: '2026-01-02T00:00:00+00:00' }));
  const revoked = await verifyPassport(revokedDoc, { pinnedFingerprints: [fingerprint] });
  assert.equal(revoked.ok, false);
  assert.equal(revoked.code, 'revoked_passport');

  const forgedRevocation = { ...complete, revokedAt: '2026-01-02T00:00:00+00:00' };
  const forge = await verifyPassport(forgedRevocation, { pinnedFingerprints: [fingerprint] });
  assert.equal(forge.code, 'tampered_content');
});

test('a v3 passport verifies as unsigned and rejects a tampered hash', async () => {
  const legacy = draft();
  delete legacy.issuer;
  legacy.format = 'aerion-passport-v3';
  legacy.passportVersion = 3;
  legacy.signature = sha256Hex(JSON.stringify(canonicalPassport(legacy, PASSPORT_FIELDS_V3)));
  const result = await verifyPassport(legacy, { pinnedFingerprints: [] });
  assert.equal(result.ok, true);
  assert.equal(result.signed, false);
  assert.equal(result.unsigned, true);
  const tampered = await verifyPassport({ ...legacy, handle: 'impostor' }, { pinnedFingerprints: [] });
  assert.equal(tampered.ok, false);
  assert.equal(tampered.code, 'tampered_content');
});
