// Pure presentation model for the public passport embed page.
//
// The page renders a public passport document served at /passport.json. Only
// fields named here are copied into the view: extra or private fields a node
// (or a tampered payload) might add are ignored, never rendered. Signature and
// revocation checks stay in passport-crypto.mjs; this module maps their typed
// result to a page state and to the allow-listed profile the DOM may show.
import { validateSnapshot, snapshotView } from './profile-schema.mjs';

export const PIN_STORAGE_KEY = 'aerion.passport.pins.v1';
export const AVATAR_TONES = Object.freeze(['signal', 'ink', 'sky', 'sand', 'jade', 'rose']);
export const RENDERED_STATES = Object.freeze(['valid', 'unsigned']);
export const STATE_LABELS = Object.freeze({
  loading: '正在读取并校验公开护照…',
  valid: '公开护照已验证',
  unsigned: '未签名 v3 公开护照',
  unknown_issuer: '发行者密钥尚未确认',
  revoked_passport: '该护照已撤销',
  tampered_content: '内容与签名不匹配，拒绝显示',
  invalid_passport: '护照格式无效，拒绝显示',
  unpublished: '尚未发布公开护照',
  error: '无法读取公开护照',
});
const TYPED_CODES = Object.freeze(['tampered_content', 'revoked_passport', 'unknown_issuer', 'invalid_passport']);
const HEX64 = /^[0-9a-f]{64}$/;
const MONTH = /^\d{4}-\d{2}$/;

const text = (value, max) => (typeof value === 'string' ? value.slice(0, max) : '');
const count = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : null);

export function parsePins(raw) {
  let value;
  try {
    value = JSON.parse(raw || '{}');
  } catch {
    return {};
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const pins = {};
  for (const [id, list] of Object.entries(value)) {
    if (typeof id !== 'string' || !Array.isArray(list)) continue;
    const clean = [...new Set(list.filter((entry) => typeof entry === 'string' && HEX64.test(entry)))];
    if (clean.length) pins[id] = clean;
  }
  return pins;
}

export function pinnedFingerprints(raw, passportId) {
  if (typeof passportId !== 'string') return [];
  return parsePins(raw)[passportId] || [];
}

export function withPin(raw, passportId, fingerprint) {
  if (typeof passportId !== 'string' || !passportId || typeof fingerprint !== 'string' || !HEX64.test(fingerprint)) {
    return raw;
  }
  const pins = parsePins(raw);
  pins[passportId] = [...new Set([...(pins[passportId] || []), fingerprint])];
  return JSON.stringify(pins);
}

export function verificationState(verification) {
  if (verification?.ok && verification.signed) return 'valid';
  if (verification?.ok && verification.unsigned) return 'unsigned';
  return TYPED_CODES.includes(verification?.code) ? verification.code : 'invalid_passport';
}

export function unknownIssuerDetails(verification) {
  const details = verification?.details && typeof verification.details === 'object' ? verification.details : {};
  return {
    keyId: text(details.keyId, 40),
    fingerprint: text(details.fingerprint, 64),
    rotation: details.rotation === true,
    requiresConfirmation: details.requiresConfirmation === true,
  };
}

function cleanMonths(value) {
  if (!Array.isArray(value)) return [];
  const months = [];
  for (const entry of value.slice(0, 120)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const month = text(entry.month, 7);
    if (!MONTH.test(month)) continue;
    const flights = count(entry.flights);
    const km = count(entry.km);
    if (flights === null || km === null) continue;
    months.push({ month, flights, km });
  }
  return months;
}

// Build the strict allow-listed view. Only RENDERED_STATES carry a profile;
// unknown issuer, tampered, revoked and invalid documents render no content.
export function passportModel(document, verification) {
  const state = verificationState(verification);
  if (!RENDERED_STATES.includes(state)) return { state, profile: null };
  const source = document && typeof document === 'object' && !Array.isArray(document) ? document : {};
  let snapshot;
  let raw;
  try {
    raw = validateSnapshot(source.snapshot);
    snapshot = snapshotView(raw);
  } catch {
    return { state: 'invalid_passport', profile: null };
  }
  const handle = text(source.handle, 24);
  const displayName = text(source.displayName, 80) || handle;
  const avatarSource =
    source.avatar && typeof source.avatar === 'object' && !Array.isArray(source.avatar) ? source.avatar : {};
  const initials = text(avatarSource.initials, 4) || displayName.slice(0, 2).toUpperCase() || 'AE';
  const tone = AVATAR_TONES.includes(avatarSource.tone) ? avatarSource.tone : 'signal';
  const issuerSource =
    source.issuer && typeof source.issuer === 'object' && !Array.isArray(source.issuer) ? source.issuer : null;
  const profile = {
    format: text(source.format, 24),
    passportVersion: count(source.passportVersion),
    handle,
    displayName,
    avatar: { initials, tone },
    months: cleanMonths(source.months),
    publishedAt: text(source.publishedAt, 40),
    issuer:
      state === 'valid' && issuerSource
        ? {
            keyId: text(issuerSource.keyId, 40),
            algorithm: text(issuerSource.algorithm, 16),
            fingerprint: text(verification.fingerprint, 64),
          }
        : null,
    taxonomyVersion: text(raw.taxonomyVersion, 40),
    generatedAt: text(raw.generatedAt, 40),
    aggregates: {
      flights: raw.aggregates.flights,
      airports: raw.aggregates.airports,
      airlines: raw.aggregates.airlines,
      aircraft: raw.aggregates.aircraft,
      km: raw.aggregates.km,
    },
    snapshot,
  };
  return { state, profile };
}
