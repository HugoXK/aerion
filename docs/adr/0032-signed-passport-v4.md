# ADR-0032 · Signed passport v4: a device key, explicit pinning, traveller-initiated rotation and signed revocation

Status: accepted
Date: 2026-12-19

## Context

The v3 passport and Circle documents are sealed with a SHA-256
content-consistency hash (`server/circle.py`, `_sign`). That hash proves a file
was not edited after sealing, but it is not a signature: anyone can compute it
for a new document, and it proves nothing about who issued it. [ADR-0015]
(0015-tool-egress.md) keeps all traveller data on the node; there is no account
service, identity provider or hosted key directory. The runtime image is
stdlib-only (`Dockerfile`: stage 2 has no `cryptography` package), so a new
asymmetric signature cannot add a runtime dependency.

The maintainer adopted these product defaults on 2026-12-19 (06:34Z and
14:17Z): a device-local key pair per traveller; the public key and key id in
the passport; peers pin a key by fingerprint; rotation creates a new key id and
re-signs; the key holder signs revocation and nodes may delist but not forge
it; changes are checked on import/embed; v3 remains accepted as an unsigned
consistency-hash document with an honest label and a re-publish-as-signed
offer; the format change is additive. There is no automatic rotation period or
expiry in v1.1, pinning a new or rotated key id/fingerprint needs explicit user
confirmation, and there is no key escrow or recovery. Third-party identity
providers, OAuth/OIDC, transparency logs, blockchains and distributed key
registries are out of scope.

## Decision

1. **Additive v4 document.** `aerion-passport-v4` (`passportVersion: 4`) keeps
   every v3 field and adds `issuer: {keyId, algorithm: "Ed25519", publicKey}`
   plus an Ed25519 `signature` over the canonical passport content. `keyId` is
   `pk_` followed by the first 32 hex characters of the SHA-256 fingerprint of
   the 32-byte public key; the fingerprint is that full SHA-256 hex. The
   signature covers the allow-listed passport fields and the canonical public
   snapshot, including the snapshot's v3 content-consistency hash. The wire
   field name `signature` is reused: for v3 it holds the 64-hex consistency
   hash, for v4 the 128-hex Ed25519 signature. The snapshot v3 contract and
   `schema/archive.json` are unchanged.
2. **Pure-Python node crypto, WebCrypto browser verification.**
   `server/ed25519.py` implements RFC 8032 Ed25519 sign/verify with the
   standard library only. `src/passport-crypto.mjs` canonicalises the same
   bytes and verifies with WebCrypto Ed25519. RFC 8032 vectors and a
   Python-signs/JS-verifies cross-check pin both implementations
   (`server/test_ed25519.py`, `test/passport-v4.test.mjs`). Verification
   rejects small-order public keys and `R` points (including identity-key /
   identity-`R` / `S=0` signatures). The `ed25519.py sign` CLI is a test helper
   that takes a public RFC seed on the command line; real device seeds stay in
   workspace metadata and are never passed as arguments.
3. **Device-local key and storage.** A traveller's 32-byte seed is generated
   lazily on first publish (or explicit rotation) and stored in the workspace
   Circle metadata (`circle_meta`, `passport_key_seed`, `passport_key_created`).
   It never appears in a passport, identity response, export or log. Pinned
   peers' keys live in the additive local table `circle_keys(passport_id,
   key_id, public_key, fingerprint, pinned_at)` and revocation memory lives in
   `circle_revocations(passport_id, revoked_at, key_id, recorded_at)`; both are
   local Circle protocol state, not an archive schema change.
4. **Pinning requires explicit confirmation.** Importing or embedding a v4
   passport from an unknown key id fails with typed `unknown_issuer` (HTTP 409)
   and details `{keyId, fingerprint, rotation, requiresConfirmation: true}`;
   the key is not pinned and no passport row is written. With
   `confirmPin: true` (the UI's confirmation dialog shows the key id and
   fingerprint) the key is pinned and the import continues. A rotated key
   carries `rotation: true`. Pins are written only after self, block,
   downgrade, revocation and replay checks pass; a rejected or revoked
   document never pins its key. An unsigned v3 document cannot replace a
   passport id that has a pinned v4 key (`invalid_passport`, HTTP 409).
   Follow and shared-logbook documents embed the sender's passport for
   integrity and revocation checks; they do not create a pin, and when the
   sender's passport id already has a pin the embedded v4 issuer must match a
   pinned key (otherwise `unknown_issuer`) while an unsigned v3 sender is
   refused. A node may `POST /api/circle/passports/delist` to remove an
   imported passport locally; delisting revokes nothing, never writes a revoked
   document in the holder's name, and keeps the pin history and revocation
   memory.
5. **Traveller-initiated rotation, no expiry.** `POST
   /api/circle/passport/rotate` creates a new key id and seed and re-signs the
   traveller's own passport content (same snapshot, months and timestamps).
   There is no automatic interval, expiry or background rotation. Peers must
   confirm the new key id/fingerprint before the rotated document is accepted;
   old pinned keys remain in the local pin history. Key loss is not recoverable
   by design: the traveller publishes under a new key id and peers re-pin.
6. **Signed revocation.** `revoke_passport` adds `revokedAt` and re-signs the
   v4 document with the holder's key. A peer cannot forge `revokedAt` (the
   signature check fails with `tampered_content`); a revocation is trusted
   only when signed by a key matching an existing pin for that passport id.
   Such a revocation is accepted, records a local revocation tombstone, marks
   existing follows revoked and hides affected shares, and the import request
   ends with typed `revoked_passport` (HTTP 410). Once a revocation has been
   seen for a passport id, re-importing a document whose signed `publishedAt`
   is not later than the recorded revocation is rejected with
   `revoked_passport`, so an older captured file cannot undo it. A revoked
   document from an unknown, unpinned or mismatched key (including an unsigned
   v3 document, which cannot authenticate a revocation) returns
   `revoked_passport` without pinning the key, writing a tombstone, replacing
   a peer row, or changing follows or shares.
   A later signed re-publish is accepted only when its `publishedAt` is later
   than the recorded revocation.
7. **Typed verification errors.** Verification never silently accepts a
   problem: `invalid_passport`, `tampered_content` (signature or v3 hash
   mismatch), `unknown_issuer` (unpinned key or key mismatch, with confirmation
   details) and `revoked_passport`. Verification order is structural and
   signature checks, snapshot/fields, revocation, then pin state, in both node
   and browser: a revoked document returns `revoked_passport` even when its
   key is unknown, and the node does not write a pin for it.
   `src/passport-crypto.mjs` returns the same typed results for an embed/import
   check against a list of pinned fingerprints.
8. **v3 compatibility.** Existing `aerion-passport-v3` documents remain valid
   inputs and are labelled unsigned (`signed: false`, `format:
   aerion-passport-v3` in identity and peer summaries). The UI says they are
   unsigned v3 content-consistency-hash documents; an existing own v3 document
   offers re-publishing, and the next publish produces a signed v4 passport.
   Revocation of a legacy own v3 document keeps its v3 hash semantics on the
   holder's node, but an unsigned v3 revocation cannot authenticate itself to
   peers and is rejected with `revoked_passport` without mutating peer,
   follow or share state; re-publishing as v4 supplies a trusted revocation.
9. **No new egress or dependency.** No new host, npm dependency, paid API,
   telemetry or third-party identity service is introduced; `server/test_net_guard.py`
   stays green.

## Consequences

- A peer can tell a v4 passport was signed by the holder of a specific device
  key, and a later key change or forged revocation is visible. Trust on first
  use is explicit, not silent.
- Key loss (cleared workspace, lost device) means a new key id and a re-pin by
  peers; the product does not escrow or recover keys.
- Existing v3 passports stay readable; new publishes are v4 and require peers
  to confirm the issuer key once (again after any rotation).
- A pinned peer cannot be silently downgraded to v3 or replaced by a
  follow/share signed with another key, and once revoked an older document
  cannot be replayed; delisting does not erase pin history or revocation
  memory. Old pinned keys remain trusted after rotation as recorded in §5.
- The node runs pure-Python Ed25519, which is slower than a native library but
  only runs on publish, rotate, revoke, import and verify; the browser uses
  WebCrypto Ed25519 on a secure context or loopback.
- No new numeric default is introduced: there is no rotation period, expiry,
  key escrow or automatic recovery. Any future such policy needs a new
  maintainer decision.

## Alternatives considered

- **Keep SHA-256 only.** Rejected: a consistency hash cannot prove issuer
  identity or prevent a node from forging a revocation.
- **Add `cryptography` to the node image.** Rejected: the runtime image is
  stdlib-only and the policy adds no runtime dependency; pure-Python Ed25519
  passes the RFC 8032 vectors and cross-checks with WebCrypto.
- **Automatic rotation period or expiry.** Deferred: no numeric default is
  approved for v1.1; rotation stays traveller-initiated.
- **Key escrow or recovery service.** Out of scope: it would create a hosted
  key store and new egress/trust surface.
- **Third-party OAuth/OIDC, transparency log or blockchain.** Out of scope per
  the maintainer decision and ADR-0015.
- **Pin automatically on first import.** Rejected: the approved default
  requires explicit user confirmation before pinning a new or rotated key
  id/fingerprint.

## Revisit trigger

Re-open this ADR if a hosted key directory, key recovery/escrow, automatic
rotation or expiry, a new signature algorithm, an embed page that needs a
different pinning prompt, or a schema change persisting keys in the archive is
proposed. Any new numeric default (rotation period, expiry, key history limit)
requires a maintainer decision before implementation.
