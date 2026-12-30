// Shared, session-bound attachment save service.
//
// One call saves one image or PDF onto one existing leg. The classic page
// loads this module lazily when a file is chosen, and the next frontend can
// import it the same way; it never belongs to the first paint. The caller
// injects the repository, the archive snapshot, the storage mode, the caller's
// role, the session binding, the target leg id and (for a hosted node) the
// node's advertised upload bound. No cap is invented here: the product cap
// (issue #116), the schema bound and the configured upload bound are all
// enforced, and the product cap is checked before the file is read, hashed or
// stored.
//
// A definite rejection is never reported as saved. When a save fails after the
// request may have reached the node, the service reloads the archive before
// cleaning up or reporting anything: committed metadata wins, an unknown
// outcome keeps the object and asks for recovery, and an existing or
// deduplicated blob is never deleted by a failed attempt.

import {
  SCHEMA_BYTE_BOUND,
  assertProductCap,
  deleteDeviceBlob,
  kindFor,
  legBinding,
  makeHostedMetadata,
  makeLocalMetadata,
  mediaTypeFor,
  putDeviceBlob,
  randomArtefactId,
  validateAttachment,
  withAttachment,
} from './artefacts.mjs';
import { sha256Hex } from './profile-schema.mjs';
import { deleteHostedArtefact, uploadHostedArtefact } from './workspace-api.mjs';

const WRITE_ROLES = Object.freeze({
  hosted: new Set(['owner', 'editor']),
  device: new Set(['local', 'owner', 'editor']),
});

export class AttachmentSaveError extends Error {
  constructor(message, { code = 'attachment_rejected', outcome = 'rejected', cause = null, retained = false, recovery = false } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'AttachmentSaveError';
    this.code = code;
    this.outcome = outcome;
    this.cause = cause || null;
    this.retained = Boolean(retained);
    this.recovery = Boolean(recovery);
  }
}

function definiteRejection(error) {
  const status = Number(error?.status);
  return Number.isInteger(status) && status >= 400 && status < 500;
}

function artifacts(state) {
  return Array.isArray(state?.artifacts) ? state.artifacts : [];
}

function hasArtifact(state, id) {
  return artifacts(state).some((item) => item?.id === id);
}

function findCommitted(state, metadata) {
  return artifacts(state).find(
    (item) =>
      item?.id === metadata.id &&
      item?.origin === metadata.origin &&
      item?.contentSha256 === metadata.contentSha256 &&
      Number(item?.bytes) === Number(metadata.bytes),
  );
}

function uploadFailure(error) {
  if (definiteRejection(error)) {
    return new AttachmentSaveError('The node refused the upload: ' + (error?.message || 'rejected'), {
      code: 'upload_rejected',
      cause: error,
    });
  }
  return new AttachmentSaveError(
    'The upload outcome is unknown. Reload the archive before retrying; any stored bytes were retained.',
    { code: 'upload_uncertain', outcome: 'uncertain', cause: error, retained: true, recovery: true },
  );
}

async function removeHostedIfSafe({ ops, id, existingIds, view, state, refreshed, binding }) {
  // An id that was already in the archive, returned as a deduplicated blob,
  // or now referenced by a reconciled archive is never deleted on a failure.
  if (existingIds.has(id)) return { removed: false, reason: 'existing' };
  if (view?.deduplicated === true || view?.created === false) {
    return { removed: false, reason: 'deduplicated' };
  }
  if (hasArtifact(state, id) || hasArtifact(refreshed, id)) {
    return { removed: false, reason: 'committed' };
  }
  try {
    await ops.remove(id, { binding });
    return { removed: true, reason: 'removed' };
  } catch (error) {
    return { removed: false, reason: 'cleanup_failed', error };
  }
}

async function removeDeviceIfSafe({ remove, id, existingIds, state, refreshed }) {
  if (existingIds.has(id)) return { removed: false, reason: 'existing' };
  if (hasArtifact(state, id) || hasArtifact(refreshed, id)) {
    return { removed: false, reason: 'committed' };
  }
  try {
    await remove(id);
    return { removed: true, reason: 'removed' };
  } catch (error) {
    return { removed: false, reason: 'cleanup_failed', error };
  }
}

async function commit({ repository, nextState, metadata, state, cleanup }) {
  try {
    const saved = await repository.saveLocked(nextState);
    return { outcome: 'saved', state: saved, metadata, reconciled: false };
  } catch (error) {
    // A 4xx refusal is definite, but another tab or a deduplicated upload can
    // already own the blob. Reload before cleanup so committed metadata wins.
    let refreshed = null;
    let loadError = null;
    try {
      refreshed = await repository.load();
    } catch (failure) {
      loadError = failure;
    }
    if (loadError) {
      throw new AttachmentSaveError(
        'The save outcome is unknown. Reload the archive before retrying; the stored bytes were retained.',
        { code: 'save_uncertain', outcome: 'uncertain', cause: error, retained: true, recovery: true },
      );
    }
    const committed = findCommitted(refreshed, metadata);
    if (committed) {
      return { outcome: 'saved', state: refreshed, metadata: committed, reconciled: true };
    }
    const cleaned = await cleanup({ refreshed });
    if (cleaned?.reason === 'cleanup_failed') {
      throw new AttachmentSaveError(
        'The save was not committed, but the stored bytes could not be removed. Reload before retrying.',
        {
          code: 'save_uncertain',
          outcome: 'uncertain',
          cause: error,
          retained: true,
          recovery: true,
        },
      );
    }
    const message = 'The archive did not confirm the save: ' + (error?.message || 'refused');
    throw new AttachmentSaveError(message, {
      code: definiteRejection(error) ? 'save_rejected' : 'save_not_committed',
      outcome: 'rejected',
      cause: error,
    });
  }
}

/**
 * Save one image or PDF onto one existing leg.
 *
 * @param {object} options
 * @param {{load: Function, saveLocked: Function}} options.repository Injected archive repository.
 * @param {object} options.state Current archive snapshot.
 * @param {'hosted'|'device'} options.mode Hosted tenant store or device IndexedDB mode.
 * @param {string} options.role Caller role; viewers and unknown roles are refused.
 * @param {{workspace: string, session: string}|null} options.binding Session binding for hosted requests.
 * @param {string} options.legId Target leg id; must still exist in the snapshot.
 * @param {{name?: string, type?: string, size: number, arrayBuffer: Function}} options.file Selected file.
 * @param {number} [options.uploadBound] Node-advertised upload bound in bytes, enforced with the schema bound.
 * @param {object} [options.hosted] Optional injected hosted transport for tests.
 * @param {object} [options.device] Optional injected device store for tests.
 * @param {Function} [options.now] Injected clock for deterministic metadata timestamps.
 * @returns {Promise<{outcome: 'saved', state: object, metadata: object, reconciled: boolean}>}
 */
export async function saveLegAttachment(options = {}) {
  const {
    repository,
    state,
    mode,
    role,
    binding = null,
    legId,
    file,
    uploadBound,
    hosted = {},
    device = {},
    now = () => new Date().toISOString(),
  } = options;

  if (mode !== 'hosted' && mode !== 'device') {
    throw new AttachmentSaveError('Unsupported attachment storage mode.', { code: 'configuration_error' });
  }
  if (
    !repository ||
    typeof repository.load !== 'function' ||
    typeof repository.saveLocked !== 'function'
  ) {
    throw new AttachmentSaveError('The archive repository is unavailable.', { code: 'configuration_error' });
  }
  if (!WRITE_ROLES[mode].has(role)) {
    throw new AttachmentSaveError('The caller may not modify this archive.', { code: 'read_only' });
  }
  if (
    mode === 'hosted' &&
    (!binding ||
      typeof binding.workspace !== 'string' ||
      !binding.workspace ||
      typeof binding.session !== 'string' ||
      !binding.session)
  ) {
    throw new AttachmentSaveError('A workspace and session binding is required for hosted attachments.', {
      code: 'binding_required',
    });
  }
  if (!state || !Array.isArray(state.flights)) {
    throw new AttachmentSaveError('The archive snapshot is unavailable.', { code: 'configuration_error' });
  }
  if (typeof legId !== 'string' || !legId || !state.flights.some((item) => item?.id === legId)) {
    throw new AttachmentSaveError('The selected leg no longer exists.', { code: 'leg_missing' });
  }
  if (
    !file ||
    typeof file.arrayBuffer !== 'function' ||
    typeof file.size !== 'number' ||
    !Number.isFinite(file.size) ||
    file.size < 0
  ) {
    throw new AttachmentSaveError('The selected file is invalid.', { code: 'invalid_file' });
  }
  if (uploadBound !== undefined && uploadBound !== null) {
    if (!Number.isSafeInteger(uploadBound) || uploadBound <= 0) {
      throw new AttachmentSaveError('The configured upload bound is invalid.', { code: 'configuration_error' });
    }
    if (file.size > uploadBound) {
      throw new AttachmentSaveError('The file exceeds the configured upload bound.', { code: 'too_large' });
    }
  }

  let contentType;
  try {
    contentType = mediaTypeFor(file);
  } catch (error) {
    throw new AttachmentSaveError(error.message, { code: 'unsupported_type', cause: error });
  }
  // The product cap is refused before the file is read, so a large selection
  // never reaches memory, a hash or a store.
  try {
    assertProductCap(file.size);
  } catch (error) {
    throw new AttachmentSaveError(error.message, { code: 'too_large', cause: error });
  }
  try {
    validateAttachment({ bytes: file.size, contentType });
  } catch (error) {
    throw new AttachmentSaveError(error.message, { code: 'too_large', cause: error });
  }

  let buffer;
  try {
    buffer = new Uint8Array(await file.arrayBuffer());
  } catch (error) {
    throw new AttachmentSaveError('The selected file could not be read.', {
      code: 'file_read_failed',
      cause: error,
    });
  }
  // A file whose reported size lied is measured after the read and refused
  // before it is hashed or stored.
  try {
    assertProductCap(buffer.length);
  } catch (error) {
    throw new AttachmentSaveError(error.message, { code: 'too_large', cause: error });
  }
  if (buffer.length !== file.size) {
    if (buffer.length > SCHEMA_BYTE_BOUND) {
      throw new AttachmentSaveError('附件超过档案字段允许的大小上限', { code: 'too_large' });
    }
    if (uploadBound !== undefined && uploadBound !== null && buffer.length > uploadBound) {
      throw new AttachmentSaveError('The file exceeds the configured upload bound.', { code: 'too_large' });
    }
  }
  const bytes = buffer.length;
  const sha256 = sha256Hex(buffer);
  if (options.current && !options.current())
    throw new AttachmentSaveError('The selection expired.', { code: 'expired' });
  if (options.preventDuplicate && artifacts(state).some(a =>
    legBinding(a)?.legId === legId && a.contentSha256 === sha256))
    throw new AttachmentSaveError('Already attached to this flight.', { code: 'attachment_exists' });
  const timestamp = typeof now === 'function' ? now() : now;
  const existingIds = new Set(artifacts(state).map((item) => item?.id).filter(Boolean));

  if (mode === 'hosted') {
    const ops = {
      upload: hosted.upload || ((body, opts) => uploadHostedArtefact(body, opts)),
      remove: hosted.remove || ((id, opts) => deleteHostedArtefact(id, { ...opts, requireUnlinked: true })),
    };
    let view;
    try {
      view = await ops.upload(buffer, { kind: kindFor(contentType), contentType, retention: 'workspace', binding });
    } catch (error) {
      throw uploadFailure(error);
    }
    let metadata;
    try {
      metadata = makeHostedMetadata({ legId, contentType, view });
    } catch (error) {
      // The node answered without complete metadata: the object may exist and
      // its ownership is unclear, so retain it and ask for recovery.
      throw new AttachmentSaveError(
        'The node returned incomplete attachment metadata. Reload the archive before retrying; any stored bytes were retained.',
        { code: 'upload_uncertain', outcome: 'uncertain', cause: error, retained: true, recovery: true },
      );
    }
    if (metadata.contentSha256 !== sha256 || Number(metadata.bytes) !== bytes) {
      const cleaned = await removeHostedIfSafe({
        ops,
        id: metadata.id,
        existingIds,
        view,
        state,
        refreshed: null,
        binding,
      });
      throw new AttachmentSaveError('The uploaded attachment failed hash verification.', {
        code: 'checksum_mismatch',
        cause: new Error('Uploaded digest or byte count did not match the selected file.'),
        retained: cleaned.removed === false,
        recovery: cleaned.reason === 'cleanup_failed',
      });
    }
    let nextState;
    try {
      nextState = withAttachment(state, metadata, timestamp);
    } catch (error) {
      const cleaned = await removeHostedIfSafe({
        ops,
        id: metadata.id,
        existingIds,
        view,
        state,
        refreshed: null,
        binding,
      });
      throw new AttachmentSaveError(error.message, {
        code: 'attachment_exists',
        cause: error,
        retained: cleaned.removed === false,
        recovery: cleaned.reason === 'cleanup_failed',
      });
    }
    return commit({
      repository,
      nextState,
      metadata,
      state,
      cleanup: ({ refreshed }) =>
        removeHostedIfSafe({
          ops,
          id: metadata.id,
          existingIds,
          view,
          state,
          refreshed,
          binding,
        }),
    });
  }

  const id = randomArtefactId();
  const metadata = makeLocalMetadata({ id, legId, contentType, bytes, sha256, now: timestamp });
  const put = device.put || putDeviceBlob;
  const remove = device.remove || deleteDeviceBlob;
  try {
    await put(id, buffer, contentType);
  } catch (error) {
    throw new AttachmentSaveError('The attachment bytes could not be stored on this device.', {
      code: 'device_store_failed',
      cause: error,
    });
  }
  let nextState;
  try {
    nextState = withAttachment(state, metadata, timestamp);
  } catch (error) {
    const cleaned = await removeDeviceIfSafe({ remove, id, existingIds, state, refreshed: null });
    throw new AttachmentSaveError(error.message, {
      code: 'attachment_exists',
      cause: error,
      retained: cleaned.removed === false,
      recovery: cleaned.reason === 'cleanup_failed',
    });
  }
  return commit({
    repository,
    nextState,
    metadata,
    state,
    cleanup: ({ refreshed }) => removeDeviceIfSafe({ remove, id, existingIds, state, refreshed }),
  });
}
