// Signed passport v4 verification for the browser (WebCrypto Ed25519) and the
// Node tests. The canonical bytes match server/circle.py: only allow-listed
// fields are serialised, in a fixed order, so Python signs and the browser
// verifies the same payload. The content-consistency hash of the public
// snapshot is unchanged; a v4 passport adds a real Ed25519 signature and an
// issuer key, while a v3 passport stays readable as unsigned.
import { sha256Hex, validateSnapshot } from './profile-schema.mjs';

export const PASSPORT_FORMAT = 'aerion-passport-v4';
export const PASSPORT_FORMAT_V3 = 'aerion-passport-v3';
export const PASSPORT_VERSION = 4;
export const PASSPORT_VERSION_V3 = 3;

export const PASSPORT_FIELDS = Object.freeze([
  'format', 'passportVersion', 'passportId', 'handle', 'displayName', 'avatar',
  'months', 'snapshot', 'publishedAt', 'revokedAt', 'issuer',
]);
export const PASSPORT_FIELDS_V3 = Object.freeze([
  'format', 'passportVersion', 'passportId', 'handle', 'displayName', 'avatar',
  'months', 'snapshot', 'publishedAt', 'revokedAt',
]);
const ISSUER_FIELDS = Object.freeze(['keyId', 'algorithm', 'publicKey']);
const AVATAR_FIELDS = Object.freeze(['initials', 'tone']);
const MONTH_FIELDS = Object.freeze(['month', 'flights', 'km']);
const SNAPSHOT_FIELDS = Object.freeze([
  'snapshotVersion', 'kind', 'generatedAt', 'taxonomyVersion', 'aggregates',
  'coverage', 'airlines', 'aircraft', 'revokedAt', 'signature',
]);
const AGGREGATE_FIELDS = Object.freeze(['flights', 'airports', 'airlines', 'aircraft', 'km']);
const COVERAGE_FIELDS = Object.freeze(['airlines', 'aircraft', 'families']);
const COVERAGE_ENTRY_FIELDS = Object.freeze(['seen', 'total']);
const HEX64 = /^[0-9a-f]{64}$/;
const HEX128 = /^[0-9a-f]{128}$/;
const KEY_ID = /^pk_[0-9a-f]{32}$/;

const valueOrNull = value => (value === undefined ? null : value);

function pick(source, fields) {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return valueOrNull(source);
  const out = {};
  for (const field of fields) out[field] = valueOrNull(source[field]);
  return out;
}

export function canonicalSnapshotForPassport(snapshot) {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return valueOrNull(snapshot);
  const coverage = snapshot.coverage && typeof snapshot.coverage === 'object' && !Array.isArray(snapshot.coverage)
    ? Object.fromEntries(COVERAGE_FIELDS.map(key => [key, pick(snapshot.coverage[key], COVERAGE_ENTRY_FIELDS)]))
    : valueOrNull(snapshot.coverage);
  return {
    snapshotVersion: valueOrNull(snapshot.snapshotVersion),
    kind: valueOrNull(snapshot.kind),
    generatedAt: valueOrNull(snapshot.generatedAt),
    taxonomyVersion: valueOrNull(snapshot.taxonomyVersion),
    aggregates: pick(snapshot.aggregates, AGGREGATE_FIELDS),
    coverage,
    airlines: valueOrNull(snapshot.airlines),
    aircraft: valueOrNull(snapshot.aircraft),
    revokedAt: valueOrNull(snapshot.revokedAt),
    signature: valueOrNull(snapshot.signature),
  };
}

export function canonicalPassport(document, fields = PASSPORT_FIELDS) {
  const out = {};
  for (const field of fields) {
    if (field === 'signature') continue;
    const value = document?.[field];
    if (field === 'snapshot') out[field] = canonicalSnapshotForPassport(value);
    else if (field === 'avatar') out[field] = pick(value, AVATAR_FIELDS);
    else if (field === 'months') out[field] = Array.isArray(value) ? value.map(item => pick(item, MONTH_FIELDS)) : valueOrNull(value);
    else if (field === 'issuer') out[field] = pick(value, ISSUER_FIELDS);
    else out[field] = valueOrNull(value);
  }
  return out;
}

export function passportPayload(document) {
  return new TextEncoder().encode(JSON.stringify(canonicalPassport(document)));
}

function hexToBytes(hex) {
  const bytes = new Uint8Array(hex.length / 2);
  for (let index = 0; index < bytes.length; index++) bytes[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  return bytes;
}

export function passportFingerprint(publicKeyHex) {
  if (typeof publicKeyHex !== 'string' || !HEX64.test(publicKeyHex)) throw new Error('public key must be hex64');
  return sha256Hex(hexToBytes(publicKeyHex));
}

export function passportKeyId(publicKeyHex) {
  return `pk_${passportFingerprint(publicKeyHex).slice(0, 32)}`;
}

// Verifies only the Ed25519 signature over the canonical content. Returns
// false for any malformed envelope; callers that need a typed reason use
// verifyPassport instead.
export async function verifyPassportSignature(document) {
  try {
    if (!document || typeof document !== 'object' || document.format !== PASSPORT_FORMAT) return false;
    if (document.passportVersion !== PASSPORT_VERSION) return false;
    const issuer = document.issuer;
    if (!issuer || typeof issuer !== 'object' || Array.isArray(issuer)) return false;
    if (issuer.algorithm !== 'Ed25519' || typeof issuer.publicKey !== 'string' || !HEX64.test(issuer.publicKey)) return false;
    if (typeof issuer.keyId !== 'string' || !KEY_ID.test(issuer.keyId)) return false;
    if (issuer.keyId !== passportKeyId(issuer.publicKey)) return false;
    if (typeof document.signature !== 'string' || !HEX128.test(document.signature)) return false;
    const subtle = globalThis.crypto?.subtle;
    if (!subtle) return false;
    const key = await subtle.importKey('raw', hexToBytes(issuer.publicKey), { name: 'Ed25519' }, false, ['verify']);
    return await subtle.verify({ name: 'Ed25519' }, key, hexToBytes(document.signature), passportPayload(document));
  } catch {
    return false;
  }
}

// Typed verification result for import/embed:
//   { ok: true, format, signed, passportId, ... } or
//   { ok: false, code, message, details? } where code is one of
//   invalid_passport, tampered_content, revoked_passport, unknown_issuer.
export async function verifyPassport(document, { pinnedFingerprints = [] } = {}) {
  if (!document || typeof document !== 'object' || Array.isArray(document)) {
    return { ok: false, code: 'invalid_passport', message: 'Passport is not an object' };
  }
  if (document.format === PASSPORT_FORMAT_V3) {
    if (document.passportVersion !== PASSPORT_VERSION_V3 || typeof document.passportId !== 'string') {
      return { ok: false, code: 'invalid_passport', message: 'Unsupported passport version' };
    }
    if (typeof document.signature !== 'string' || !HEX64.test(document.signature)) {
      return { ok: false, code: 'invalid_passport', message: 'Passport consistency hash is missing' };
    }
    const canonical = canonicalPassport(document, PASSPORT_FIELDS_V3);
    if (sha256Hex(JSON.stringify(canonical)) !== document.signature) {
      return { ok: false, code: 'tampered_content', message: 'Passport consistency hash does not match its content' };
    }
    try {
      validateSnapshot(document.snapshot);
    } catch (error) {
      return { ok: false, code: 'invalid_passport', message: error.message };
    }
    if (document.revokedAt) {
      return { ok: false, code: 'revoked_passport', message: 'Passport has been revoked' };
    }
    return { ok: true, format: PASSPORT_FORMAT_V3, signed: false, unsigned: true, passportId: document.passportId };
  }
  if (document.format !== PASSPORT_FORMAT) {
    return { ok: false, code: 'invalid_passport', message: 'Unsupported passport format' };
  }
  if (document.passportVersion !== PASSPORT_VERSION) {
    return { ok: false, code: 'invalid_passport', message: 'Unsupported passport version' };
  }
  const issuer = document.issuer;
  if (!issuer || typeof issuer !== 'object' || Array.isArray(issuer)
      || issuer.algorithm !== 'Ed25519'
      || typeof issuer.publicKey !== 'string' || !HEX64.test(issuer.publicKey)
      || typeof issuer.keyId !== 'string' || !KEY_ID.test(issuer.keyId)) {
    return { ok: false, code: 'invalid_passport', message: 'Passport issuer key is invalid' };
  }
  if (issuer.keyId !== passportKeyId(issuer.publicKey)) {
    return { ok: false, code: 'invalid_passport', message: 'Passport key id does not match its public key' };
  }
  if (typeof document.signature !== 'string' || !HEX128.test(document.signature)) {
    return { ok: false, code: 'invalid_passport', message: 'Passport signature is missing' };
  }
  const signatureValid = await verifyPassportSignature(document);
  if (!signatureValid) {
    return { ok: false, code: 'tampered_content', message: 'Passport signature does not match its content' };
  }
  try {
    validateSnapshot(document.snapshot);
  } catch (error) {
    return { ok: false, code: 'invalid_passport', message: error.message };
  }
  if (document.revokedAt) {
    return { ok: false, code: 'revoked_passport', message: 'Passport has been revoked' };
  }
  const fingerprint = passportFingerprint(issuer.publicKey);
  if (!pinnedFingerprints.includes(fingerprint)) {
    return {
      ok: false,
      code: 'unknown_issuer',
      message: 'Passport issuer key is not pinned; confirm the key fingerprint before importing',
      details: {
        keyId: issuer.keyId,
        fingerprint,
        rotation: pinnedFingerprints.length > 0,
        requiresConfirmation: true,
      },
    };
  }
  return { ok: true, format: PASSPORT_FORMAT, signed: true, passportId: document.passportId,
    keyId: issuer.keyId, fingerprint };
}
