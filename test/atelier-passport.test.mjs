// Native signed-v4 Circle passport management (#216 Scope 2): state derivation,
// probe/verification mapping, explicit confirmation wording and scope guards.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { sealSnapshot, sha256Hex } from '../src/profile-schema.mjs';
import {
  PASSPORT_FIELDS_V3,
  canonicalPassport,
  passportFingerprint,
  passportKeyId,
  passportPayload,
} from '../src/passport-crypto.mjs';
import {
  ADR_CITATIONS,
  PUBLISH_EXCLUSION,
  PUBLISH_KEY_LOSS,
  REVOKE_COPY,
  classifyProbeError,
  deriveState,
  downloadFilename,
  publicFieldList,
  verificationLabel,
  verificationModel,
} from '../src/next/circle-passport.mjs';

const SEED = '9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60';
const PUBLIC = 'd75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a';
const KEY_ID = passportKeyId(PUBLIC);
const FINGERPRINT = passportFingerprint(PUBLIC);
const PKCS8 = Buffer.concat([
  Buffer.from('302e020100300506032b657004220420', 'hex'),
  Buffer.from(SEED, 'hex'),
]);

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
    displayName: 'North Wind',
    avatar: { initials: 'NW', tone: 'sky' },
    months: [{ month: '2025-03', flights: 1, km: 9877 }],
    snapshot: snapshot(),
    publishedAt: '2026-01-01T00:00:00.000000+00:00',
    revokedAt: null,
    issuer: { keyId: KEY_ID, algorithm: 'Ed25519', publicKey: PUBLIC },
    ...overrides,
  };
}

async function signDocument(document) {
  const key = await globalThis.crypto.subtle.importKey('pkcs8', PKCS8, { name: 'Ed25519' }, false, ['sign']);
  const signature = Buffer.from(
    await globalThis.crypto.subtle.sign({ name: 'Ed25519' }, key, passportPayload(document)),
  ).toString('hex');
  return { ...document, signature };
}

function legacyV3(overrides = {}) {
  const base = {
    format: 'aerion-passport-v3',
    passportVersion: 3,
    passportId: 'pp_' + '2'.repeat(32),
    handle: 'northwind',
    displayName: 'North Wind',
    avatar: { initials: 'NW', tone: 'sky' },
    months: [{ month: '2025-03', flights: 1, km: 9877 }],
    snapshot: snapshot(),
    publishedAt: '2025-01-01T00:00:00.000000+00:00',
    revokedAt: null,
    ...overrides,
  };
  return { ...base, signature: sha256Hex(JSON.stringify(canonicalPassport(base, PASSPORT_FIELDS_V3))) };
}

function identity(overrides = {}) {
  return {
    passportId: 'pp_' + '1'.repeat(32),
    handle: 'northwind',
    displayName: 'North Wind',
    avatar: { initials: 'NW', tone: 'sky' },
    published: true,
    publishedAt: '2026-01-01T00:00:00.000000+00:00',
    revokedAt: null,
    format: 'aerion-passport-v4',
    signed: true,
    issuer: { keyId: KEY_ID, algorithm: 'Ed25519', publicKey: PUBLIC },
    key: { keyId: KEY_ID, algorithm: 'Ed25519', publicKey: PUBLIC, fingerprint: FINGERPRINT },
    signature: 'a'.repeat(128),
    months: [{ month: '2025-03', flights: 1, km: 9877 }],
    ...overrides,
  };
}

test('deriveState derives unpublished, signed v4, legacy v3, revoked, stale and missing-handle states', () => {
  const unpublished = deriveState({ identity: { published: false, handle: 'northwind' } }, { canEdit: true });
  assert.equal(unpublished.phase, 'unpublished');
  assert.equal(unpublished.canPublish, true);
  assert.equal(unpublished.canRevoke, false);
  assert.equal(unpublished.canDownload, false);
  assert.equal(unpublished.canVerify, false);
  assert.equal(unpublished.identityMissing, false);

  const signed = deriveState({ identity: identity(), monthsStale: false }, { canEdit: true });
  assert.equal(signed.phase, 'published-v4');
  assert.equal(signed.signed, true);
  assert.equal(signed.v3, false);
  assert.equal(signed.stale, false);
  assert.equal(signed.canPublish, true);
  assert.equal(signed.canRevoke, true);
  assert.equal(signed.canDownload, true);
  assert.equal(signed.canVerify, true);
  assert.equal(signed.readOnly, false);

  const stale = deriveState({ identity: identity(), monthsStale: true }, { canEdit: true });
  assert.equal(stale.stale, true);
  assert.equal(stale.phase, 'published-v4');

  const v3 = deriveState({ identity: identity({ format: 'aerion-passport-v3', signed: false }) }, { canEdit: true });
  assert.equal(v3.phase, 'legacy-v3');
  assert.equal(v3.signed, false);
  assert.equal(v3.v3, true);
  assert.equal(v3.canPublish, true, 're-publishing upgrades legacy v3');
  assert.equal(v3.canRevoke, true);
  assert.equal(v3.canVerify, true);

  const revoked = deriveState({ identity: identity({ revokedAt: '2026-02-01T00:00:00.000000+00:00' }) }, { canEdit: true });
  assert.equal(revoked.phase, 'revoked');
  assert.equal(revoked.revoked, true);
  assert.equal(revoked.canRevoke, false);
  assert.equal(revoked.canPublish, true, 'a revoked passport can be re-published');
  assert.equal(revoked.canVerify, true);

  const missing = deriveState({ identity: { published: false, handle: '   ' } }, { canEdit: true });
  assert.equal(missing.handle, '');
  assert.equal(missing.identityMissing, true);
  assert.equal(missing.canPublish, false, 'the server requires a handle before publish');
});

test('deriveState gates writes for viewers and read-only modes but keeps server-signed actions without WebCrypto', () => {
  for (const options of [
    { canEdit: true, role: 'viewer' },
    { canEdit: false, role: 'editor' },
    { canEdit: false, role: '' },
  ]) {
    const readOnly = deriveState({ identity: identity() }, options);
    assert.equal(readOnly.canEdit, false);
    assert.equal(readOnly.readOnly, true);
    assert.equal(readOnly.canPublish, false);
    assert.equal(readOnly.canRevoke, false);
    assert.equal(readOnly.canDownload, true, 'viewers may download');
    assert.equal(readOnly.canVerify, true, 'viewers may verify');
  }
  const noCrypto = deriveState({ identity: identity() }, { canEdit: true, role: 'owner', cryptoSupported: false });
  assert.equal(noCrypto.canVerify, false);
  assert.equal(noCrypto.canPublish, true, 'publish remains server-signed without browser WebCrypto');
  assert.equal(noCrypto.canRevoke, true, 'revoke remains server-signed without browser WebCrypto');
  assert.equal(noCrypto.readOnly, false);
});

test('classifyProbeError maps unsupported nodes, auth, read-only and transient failures', () => {
  for (const status of [404, 405, 501]) {
    assert.equal(classifyProbeError({ status }), 'unsupported', String(status));
  }
  assert.equal(classifyProbeError({ status: 401 }), 'auth');
  assert.equal(classifyProbeError({ code: 'auth_required' }), 'auth');
  assert.equal(classifyProbeError({ status: 409, code: 'session_binding_changed' }), 'auth');
  assert.equal(classifyProbeError({ status: 403, code: 'workspace_suspended' }), 'auth');
  assert.equal(classifyProbeError({ status: 403 }), 'readonly');
  assert.equal(classifyProbeError({ status: 409, code: 'unknown_issuer' }), 'error', 'revoke key failure stays a retryable error');
  assert.equal(classifyProbeError({ status: 409 }), 'error');
  for (const error of [{ status: 429 }, { status: 500 }, { status: 503 }, new Error('network'), {}, null]) {
    assert.equal(classifyProbeError(error), 'error');
  }
});

test('verificationModel maps valid, issuer mismatch, tampered, revoked, invalid and unsigned v3 states', async () => {
  const document = await signDocument(draft());
  const valid = await verificationModel(document, identity());
  assert.equal(valid.state, 'valid');
  assert.equal(valid.verification.ok, true);
  assert.equal(valid.verification.fingerprint, FINGERPRINT);
  assert.equal(valid.model.profile.handle, 'northwind');
  assert.equal(valid.model.profile.issuer.keyId, KEY_ID);
  assert.equal(valid.model.profile.issuer.fingerprint, FINGERPRINT);

  const fromPublicKey = await verificationModel(document, identity({
    key: { keyId: KEY_ID, algorithm: 'Ed25519', publicKey: PUBLIC },
  }));
  assert.equal(fromPublicKey.state, 'valid', 'own fingerprint may be derived from publicKey');

  const wrongFingerprint = await verificationModel(document, identity({
    key: { keyId: KEY_ID, algorithm: 'Ed25519', publicKey: PUBLIC, fingerprint: '0'.repeat(64) },
  }));
  assert.equal(wrongFingerprint.state, 'unknown_issuer');
  assert.equal(wrongFingerprint.model.profile, null);

  const wrongKeyId = await verificationModel(document, identity({
    key: { keyId: 'pk_' + '0'.repeat(32), algorithm: 'Ed25519', publicKey: PUBLIC, fingerprint: FINGERPRINT },
  }));
  assert.equal(wrongKeyId.state, 'unknown_issuer');
  assert.equal(wrongKeyId.verification.code, 'unknown_issuer');
  assert.equal(wrongKeyId.model.profile, null);

  const tampered = await verificationModel({ ...document, displayName: 'Impostor' }, identity());
  assert.equal(tampered.state, 'tampered_content');
  assert.equal(tampered.model.profile, null);

  const revokedDocument = await signDocument(draft({ revokedAt: '2026-02-01T00:00:00.000000+00:00' }));
  const revoked = await verificationModel(revokedDocument, identity());
  assert.equal(revoked.state, 'revoked_passport');
  assert.equal(revoked.model.profile, null);

  const invalid = await verificationModel({ format: 'aerion-passport-v4', passportVersion: 99 }, identity());
  assert.equal(invalid.state, 'invalid_passport');
  const empty = await verificationModel(null, identity());
  assert.equal(empty.state, 'invalid_passport');

  const unsigned = await verificationModel(legacyV3(), identity({ format: 'aerion-passport-v3', signed: false }));
  assert.equal(unsigned.state, 'unsigned');
  assert.equal(unsigned.verification.ok, true);
  assert.equal(unsigned.verification.signed, false);
  assert.equal(unsigned.verification.unsigned, true);
  assert.equal(unsigned.model.profile.issuer, null, 'unsigned v3 has no verified issuer');
  assert.ok(unsigned.model.profile.snapshot.summary.length > 0, 'unsigned v3 still renders its validated snapshot');

  const revokedV3 = await verificationModel(
    legacyV3({ revokedAt: '2026-02-01T00:00:00.000000+00:00' }),
    identity({ format: 'aerion-passport-v3', signed: false, revokedAt: '2026-02-01T00:00:00.000000+00:00' }),
  );
  assert.equal(revokedV3.state, 'revoked_passport');
});

test('verificationModel reports unavailable verification without WebCrypto and never claims a badge', async () => {
  const document = await signDocument(draft());
  const unavailable = await verificationModel(document, identity(), { cryptoSupported: false });
  assert.equal(unavailable.state, 'unavailable');
  assert.equal(unavailable.verification, null);
  assert.equal(unavailable.model.profile, null);
  assert.match(verificationLabel('unavailable'), /无法校验/);
  assert.match(verificationLabel('unavailable', (zh, en) => en), /^Verification unavailable/);
  assert.equal(verificationLabel('valid'), '公开护照已验证');
  assert.equal(verificationLabel('valid', (zh, en) => en), 'Public passport verified');
  assert.equal(verificationLabel('unsigned', (zh, en) => en), 'Unsigned v3 public passport');
  assert.equal(verificationLabel('revoked_passport', (zh, en) => en), 'This passport has been revoked');
  assert.equal(verificationLabel('tampered_content', (zh, en) => en), 'Content does not match its signature; refusing to display');
});

test('confirmation copy lists real public fields, exclusions, key loss and ADR line citations', async () => {
  const zhFields = publicFieldList();
  const enFields = publicFieldList((zh, en) => en);
  assert.equal(zhFields.length, 7);
  assert.equal(enFields.length, 7);
  assert.match(enFields.join(' | '), /Handle/);
  assert.match(enFields.join(' | '), /Display name/);
  assert.match(enFields.join(' | '), /Avatar tone/);
  assert.match(enFields.join(' | '), /Monthly flight counts and estimated km/);
  assert.match(enFields.join(' | '), /Totals/);
  assert.match(enFields.join(' | '), /Catalogue coverage/);
  assert.match(enFields.join(' | '), /Aircraft and operator code lists/);
  assert.match(zhFields.join(' | '), /用户名/);
  assert.match(zhFields.join(' | '), /按月聚合的飞行次数与估算 KM/);
  assert.match(zhFields.join(' | '), /机型和航司代码列表/);

  assert.match(PUBLISH_KEY_LOSS.zh, /Ed25519/);
  assert.match(PUBLISH_KEY_LOSS.zh, /无法恢复/);
  assert.match(PUBLISH_KEY_LOSS.en, /Ed25519/);
  assert.match(PUBLISH_KEY_LOSS.en, /lost key cannot be recovered/);
  assert.match(PUBLISH_EXCLUSION.zh, /日期.*座位.*注册号.*备注/);
  assert.match(PUBLISH_EXCLUSION.en, /dates, seats, registrations and notes/);

  assert.match(REVOKE_COPY.zh, /只有在对方看到撤销后才会被拒绝/);
  assert.match(REVOKE_COPY.zh, /关注关系会失效/);
  assert.match(REVOKE_COPY.zh, /\/passport\.json/);
  assert.match(REVOKE_COPY.zh, /嵌入页会立即显示已撤销/);
  assert.match(REVOKE_COPY.en, /only rejected after the other party has seen the revocation/);
  assert.match(REVOKE_COPY.en, /follow relationships stop working/);
  assert.match(REVOKE_COPY.en, /\/passport\.json and embed page show the revocation immediately/);

  assert.match(ADR_CITATIONS.publish.zh, /§3（第 51–58 行）/);
  assert.match(ADR_CITATIONS.publish.zh, /§5（第 77–83 行）/);
  assert.match(ADR_CITATIONS.publish.en, /§3 \(lines 51–58\)/);
  assert.match(ADR_CITATIONS.publish.en, /§5 \(lines 77–83\)/);
  assert.match(ADR_CITATIONS.revoke.zh, /§6（第 84–99 行）/);
  assert.match(ADR_CITATIONS.revoke.en, /§6 \(lines 84–99\)/);

  const adr = (await readFile(new URL('../docs/adr/0032-signed-passport-v4.md', import.meta.url), 'utf8')).split('\n');
  assert.ok(adr[50].startsWith('3. **Device-local key'), 'ADR line 51');
  assert.ok(adr[76].startsWith('5. **Traveller-initiated rotation'), 'ADR line 77');
  assert.ok(adr[83].startsWith('6. **Signed revocation'), 'ADR line 84');
  assert.ok(adr[108].startsWith('8. **v3 compatibility'), 'ADR line 109');

  const source = await readFile(new URL('../src/next/circle-passport.mjs', import.meta.url), 'utf8');
  assert.match(source, /ADR-0032 §8，第 109–117 行/);
  assert.match(source, /ADR-0032 §8, lines 109–117/);
});

test('Atelier passport module only calls the four existing signed-v4 endpoints and never pins or edits identity', async () => {
  const source = await readFile(new URL('../src/next/circle-passport.mjs', import.meta.url), 'utf8');
  const imports = [...source.matchAll(/from\s+['"]([^'"]+)['"]/g)].map(match => match[1]).sort();
  assert.deepEqual(imports, ['../passport-crypto.mjs', '../passport-view.mjs', '../profile.mjs']);
  assert.deepEqual(
    [...new Set([...source.matchAll(/request\('([^']+)'/g)].map(match => match[1]))].sort(),
    ['circle/passport', 'circle/passport/publish', 'circle/passport/revoke', 'circle/status'],
  );
  for (const forbidden of [
    '/api/profile', 'profile/publish', 'profile/revoke', 'profile/snapshot',
    'circle/passport/rotate', 'circle/passports', 'localStorage', 'sessionStorage',
    'indexedDB', 'window.confirm', 'withPin', 'PIN_STORAGE_KEY', 'fetch(',
    "el('input'", "el('textarea'", "el('select'",
  ]) {
    assert.equal(source.includes(forbidden), false, forbidden);
  }
  assert.doesNotMatch(source, /import\s+[^;]*workspace\.mjs/);
  assert.doesNotMatch(source, /import\s+[^;]*app\.mjs/);
  assert.match(source, /管理身份与用户名 \(Classic\)/);
  assert.match(source, /Manage identity and handle \(Classic\)/);
  assert.match(source, /管理旧版 v3 公开档案 \(Classic\)/);
  assert.match(source, /Manage legacy v3 public profile \(Classic\)/);
  assert.equal(downloadFilename({ handle: 'northwind' }), 'aerion-passport-northwind.json');
  assert.equal(downloadFilename({ handle: '../坏 handle' }), 'aerion-passport-handle.json');
  assert.equal(downloadFilename({}), 'aerion-passport-aerion.json');
});

test('Atelier passport route loads the signed module lazily, keeps Classic bridges and precaches the passport module', async () => {
  const main = await readFile(new URL('../src/next/main.mjs', import.meta.url), 'utf8');
  assert.ok(!/^import\s+[^;]*circle-passport/m.test(main), 'no eager top-level import');
  assert.match(main, /import\('\.\/circle-passport\.mjs'\)/);
  assert.match(main, /classicExitHref\('profile\.publication'\)/);
  assert.match(main, /classicExitHref\('page\.circle'\)/);
  assert.match(main, /classicIdentityHref/);
  assert.match(main, /classicLegacyHref/);
  assert.match(main, /ensureRegistries: loadRegistries/);
  assert.match(main, /link\(t\('年度回顾'\), '#\/annual'\)\)/);
  assert.ok(!main.includes("classicExitHref('page.annual')"), 'Scope 3 retired the annual classic exit');

  const sw = await readFile(new URL('../src/sw.js', import.meta.url), 'utf8');
  assert.match(sw, /const VERSION = 'aerion-shell-v60'/);
  assert.ok(sw.includes("'./next/circle-passport.mjs'"));
  assert.ok(sw.includes("'./passport-crypto.mjs'"));
  assert.ok(sw.includes("'./passport-view.mjs'"));
});
