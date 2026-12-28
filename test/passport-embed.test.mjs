// Public passport embed model (#176): the page renders only allow-listed
// public passport fields, maps verification results to typed states, and
// stores issuer pins only after explicit confirmation.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { verifyPassport } from '../src/passport-crypto.mjs';
import {
  PIN_STORAGE_KEY,
  STATE_LABELS,
  parsePins,
  passportModel,
  pinnedFingerprints,
  unknownIssuerDetails,
  verificationState,
  withPin,
} from '../src/passport-view.mjs';

const fixture = async (name) => JSON.parse(await readFile(`test/fixtures/passport/${name}.json`, 'utf8'));
const v4 = await fixture('embed-v4');
const revoked = await fixture('embed-v4-revoked');
const v3 = await fixture('embed-v3');
const fingerprint = v4.pins[v4.passport.passportId][0];

test('the signed v4 fixture verifies only with its pinned fingerprint', async () => {
  assert.match(fingerprint, /^[0-9a-f]{64}$/);
  const ok = await verifyPassport(v4.passport, { pinnedFingerprints: [fingerprint] });
  assert.equal(ok.ok, true);
  assert.equal(ok.signed, true);
  assert.equal(ok.fingerprint, fingerprint);
  assert.equal(verificationState(ok), 'valid');
  const unknown = await verifyPassport(v4.passport, { pinnedFingerprints: [] });
  assert.equal(unknown.code, 'unknown_issuer');
  assert.equal(verificationState(unknown), 'unknown_issuer');
  const details = unknownIssuerDetails(unknown);
  assert.equal(details.keyId, v4.passport.issuer.keyId);
  assert.equal(details.fingerprint, fingerprint);
  assert.equal(details.requiresConfirmation, true);
});

test('tampered, revoked and v3 documents map to typed states', async () => {
  const tampered = await verifyPassport({ ...v4.passport, displayName: 'Someone Else' },
    { pinnedFingerprints: [fingerprint] });
  assert.equal(tampered.code, 'tampered_content');
  assert.equal(verificationState(tampered), 'tampered_content');

  const revokedResult = await verifyPassport(revoked.passport, { pinnedFingerprints: [fingerprint] });
  assert.equal(revokedResult.code, 'revoked_passport');
  assert.equal(verificationState(revokedResult), 'revoked_passport');
  assert.equal(verificationState(revokedResult), 'revoked_passport');

  const legacy = await verifyPassport(v3.passport, { pinnedFingerprints: [] });
  assert.equal(legacy.ok, true);
  assert.equal(legacy.unsigned, true);
  assert.equal(verificationState(legacy), 'unsigned');
  assert.equal(verificationState({ ok: false }), 'invalid_passport');
  assert.equal(verificationState(null), 'invalid_passport');
});

test('only allow-listed public fields reach the rendered profile', async () => {
  const verification = await verifyPassport(v4.passport, { pinnedFingerprints: [fingerprint] });
  const secrets = {
    email: 'PRIVATE-EMAIL-176',
    note: 'PRIVATE-NOTE-176',
    seat: '12A-PRIVATE',
    registration: 'B-PRIVATE',
    flights: [{ id: 'PRIVATE-FLIGHT-176' }],
    internal: { secret: 'PRIVATE-NESTED-176' },
  };
  const result = passportModel({ ...v4.passport, ...secrets }, verification);
  assert.equal(result.state, 'valid');
  assert.ok(result.profile);
  assert.deepEqual(Object.keys(result.profile).sort(), [
    'aggregates', 'avatar', 'displayName', 'format', 'generatedAt', 'handle', 'issuer',
    'months', 'passportVersion', 'publishedAt', 'snapshot', 'taxonomyVersion',
  ]);
  assert.deepEqual(Object.keys(result.profile.avatar).sort(), ['initials', 'tone']);
  assert.deepEqual(result.profile.months, [
    { month: '2025-03', flights: 2, km: 15433 },
    { month: '2025-07', flights: 1, km: 6023 },
  ]);
  assert.deepEqual(Object.keys(result.profile.issuer).sort(), ['algorithm', 'fingerprint', 'keyId']);
  assert.equal(result.profile.issuer.fingerprint, fingerprint);
  const serialised = JSON.stringify(result.profile);
  for (const secret of ['PRIVATE-EMAIL-176', 'PRIVATE-NOTE-176', '12A-PRIVATE', 'B-PRIVATE', 'PRIVATE-FLIGHT-176', 'PRIVATE-NESTED-176']) {
    assert.ok(!serialised.includes(secret), `profile view leaked ${secret}`);
  }
});

test('blocked states render no profile and a snapshot with an extra field is refused', async () => {
  const unknown = await verifyPassport(v4.passport, { pinnedFingerprints: [] });
  for (const verification of [
    unknown,
    { ok: false, code: 'tampered_content' },
    { ok: false, code: 'revoked_passport' },
    { ok: false, code: 'invalid_passport' },
  ]) {
    const model = passportModel(v4.passport, verification);
    assert.equal(model.profile, null);
    assert.ok(STATE_LABELS[model.state]);
  }
  const ok = await verifyPassport(v4.passport, { pinnedFingerprints: [fingerprint] });
  const leakedSnapshot = { ...v4.passport, snapshot: { ...v4.passport.snapshot, privateNote: 'PRIVATE-SNAPSHOT-176' } };
  const rejected = passportModel(leakedSnapshot, ok);
  assert.equal(rejected.state, 'invalid_passport');
  assert.equal(rejected.profile, null);
  const unsigned = await verifyPassport(v3.passport, { pinnedFingerprints: [] });
  const unsignedModel = passportModel(v3.passport, unsigned);
  assert.equal(unsignedModel.state, 'unsigned');
  assert.equal(unsignedModel.profile.issuer, null);
});

test('pin storage accepts only well-formed fingerprints and requires explicit confirmation', async () => {
  assert.deepEqual(parsePins('not json'), {});
  assert.deepEqual(parsePins('{"pp_a":["not-a-fingerprint"],"pp_b":["' + fingerprint + '"]}'), { pp_b: [fingerprint] });
  assert.equal(PIN_STORAGE_KEY, 'aerion.passport.pins.v1');
  const first = withPin('', v4.passport.passportId, fingerprint);
  assert.deepEqual(pinnedFingerprints(first, v4.passport.passportId), [fingerprint]);
  const twice = withPin(first, v4.passport.passportId, fingerprint);
  assert.deepEqual(pinnedFingerprints(twice, v4.passport.passportId), [fingerprint]);
  assert.deepEqual(pinnedFingerprints('', v4.passport.passportId), []);
  assert.equal(withPin('', v4.passport.passportId, 'bad'), '');
  assert.equal(withPin('', '', fingerprint), '');
});

test('the page carries Open Graph metadata and no noscript bypass', async () => {
  const html = await readFile('src/passport.html', 'utf8');
  assert.match(html, /<html lang="zh-CN">/);
  assert.match(html, /<meta property="og:type" content="profile">/);
  assert.match(html, /<meta property="og:title" content="Aerion 航空护照">/);
  assert.match(html, /<meta property="og:description" content="/);
  assert.match(html, /<meta property="og:image" content="brand\/icon-512\.png">/);
  assert.match(html, /<meta name="twitter:card" content="summary">/);
  assert.match(html, /<a class="skip-link" href="#passport-main">/);
  assert.match(html, /<main id="passport-main" data-state="loading">/);
  assert.match(html, /id="passport-status"[^>]*role="status"[^>]*aria-live="polite"/);
  assert.match(html, /<noscript>/);
  assert.match(html, /不会显示档案内容/);
});
