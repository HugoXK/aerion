import test from 'node:test';
import assert from 'node:assert/strict';
import { blank } from '../src/core.mjs';
import { sha256Hex } from '../src/profile-schema.mjs';
import { saveLegAttachment, AttachmentSaveError } from '../src/attachment-save.mjs';
import { PRODUCT_BYTE_CAP } from '../src/artefacts.mjs';

const LEG = 'leg-1';
const HOSTED_BOUND = 1_000_000;

function stateWithLeg(extra = {}) {
  return {
    ...blank(),
    flights: [{ id: LEG, date: '2026-03-01', from: 'PVG', to: 'SZX' }],
    ...extra,
  };
}

function fileOf(bytes, { name = 'boarding.png', type = 'image/png' } = {}) {
  return {
    name,
    type,
    size: bytes.length,
    async arrayBuffer() {
      return bytes.slice().buffer;
    },
  };
}

function repositoryFor(initial) {
  let current = initial;
  let revision = 1;
  let saves = 0;
  const repo = {
    failSave: null,
    failLoad: null,
    async load() {
      if (repo.failLoad) throw repo.failLoad;
      return current;
    },
    async saveLocked(next) {
      saves++;
      if (repo.failSave) {
        const failure = repo.failSave;
        repo.failSave = null;
        if (failure.afterCommit) current = next;
        throw failure.error;
      }
      current = next;
      revision++;
      return current;
    },
  };
  return {
    repo,
    get current() {
      return current;
    },
    get revision() {
      return revision;
    },
    get saves() {
      return saves;
    },
    set current(value) {
      current = value;
    },
  };
}

function hostedBackend({ id = null, mismatch = false } = {}) {
  const uploads = new Map();
  const removed = [];
  const calls = [];
  let nextId = 0;
  const ops = {
    async upload(body, options) {
      calls.push({ op: 'upload', options });
      const bytes = body instanceof Uint8Array ? body : new Uint8Array(body);
      const hash = mismatch ? '0'.repeat(64) : sha256Hex(bytes);
      if (id && uploads.has(id)) {
        return {
          artifact: { ...uploads.get(id).artifact, contentSha256: hash },
          contentType: options.contentType,
          expiresAt: null,
        };
      }
      const artifactId = id || 'art_' + (++nextId).toString(16).padStart(32, '0');
      const view = {
        artifact: {
          id: artifactId,
          kind: options.kind,
          receivedAt: '2026-12-19T00:00:00.000Z',
          contentSha256: hash,
          bytes: bytes.length,
          retention: 'workspace',
        },
        contentType: options.contentType,
        expiresAt: null,
      };
      uploads.set(artifactId, view);
      return view;
    },
    async remove(artifactId, options) {
      calls.push({ op: 'remove', id: artifactId, options });
      removed.push(artifactId);
      uploads.delete(artifactId);
      return { deleted: artifactId };
    },
  };
  return { ops, uploads, removed, calls };
}

function deviceBackend() {
  const blobs = new Map();
  const removed = [];
  return {
    blobs,
    removed,
    ops: {
      async put(id, bytes) {
        blobs.set(id, bytes.slice());
      },
      async remove(id) {
        removed.push(id);
        blobs.delete(id);
      },
    },
  };
}

const hostedOptions = (repo, state, backend, file, extra = {}) => ({
  repository: repo.repo,
  state,
  mode: 'hosted',
  role: 'editor',
  binding: { workspace: 'ws_a', session: 'ses_a' },
  legId: LEG,
  file,
  uploadBound: HOSTED_BOUND,
  hosted: backend.ops,
  now: () => '2026-12-19T00:00:00.000Z',
  ...extra,
});

test('hosted save hashes bytes, verifies metadata and commits an audited attachment', async () => {
  const state = stateWithLeg();
  const store = repositoryFor(state);
  const backend = hostedBackend();
  const bytes = new Uint8Array([1, 2, 3, 4, 5]);
  const result = await saveLegAttachment(
    hostedOptions(store, state, backend, fileOf(bytes, { name: 'leg-1.png' })),
  );
  assert.equal(result.outcome, 'saved');
  assert.equal(result.reconciled, false);
  assert.match(result.metadata.id, /^art_[a-f0-9]{32}$/);
  assert.notEqual(result.metadata.id, 'leg-1.png');
  assert.equal(result.metadata.origin, 'leg:' + LEG + '|image/png');
  assert.equal(result.metadata.kind, 'image');
  assert.equal(result.metadata.retention, 'workspace');
  assert.equal(result.metadata.contentSha256, sha256Hex(bytes));
  assert.equal(result.metadata.bytes, bytes.length);
  assert.equal(result.state.artifacts.length, 1);
  assert.equal(result.state.artifacts[0].id, result.metadata.id);
  assert.ok(result.state.audit.some((entry) => entry.kind === 'artifact.add' && entry.ref === result.metadata.id));
  assert.equal(store.saves, 1);
  assert.equal(store.revision, 2);
  assert.equal(store.current.artifacts.length, 1);
  assert.equal(backend.calls[0].options.binding.workspace, 'ws_a');
  assert.equal(backend.calls[0].options.binding.session, 'ses_a');
  assert.equal(backend.removed.length, 0);
});

test('device save stores bytes on the device, keeps metadata only and commits the audit path', async () => {
  const state = stateWithLeg();
  const store = repositoryFor(state);
  const device = deviceBackend();
  const bytes = new Uint8Array([9, 8, 7]);
  const result = await saveLegAttachment({
    repository: store.repo,
    state,
    mode: 'device',
    role: 'local',
    binding: null,
    legId: LEG,
    file: fileOf(bytes, { name: 'receipt.pdf', type: 'application/pdf' }),
    device: device.ops,
    now: () => '2026-12-19T00:00:00.000Z',
  });
  assert.equal(result.outcome, 'saved');
  assert.equal(result.metadata.retention, 'device');
  assert.equal(result.metadata.origin, 'leg:' + LEG + '|application/pdf');
  assert.equal(result.metadata.contentSha256, sha256Hex(bytes));
  assert.equal(device.blobs.size, 1);
  assert.deepEqual([...device.blobs.get(result.metadata.id)], [...bytes]);
  assert.equal(result.state.artifacts[0].id, result.metadata.id);
  assert.ok(result.state.audit.some((entry) => entry.kind === 'artifact.add'));
  assert.equal(device.removed.length, 0);
});

test('viewers, missing legs and missing bindings are refused before any upload', async () => {
  const state = stateWithLeg();
  const store = repositoryFor(state);
  const backend = hostedBackend();
  const file = fileOf(new Uint8Array([1, 2, 3]));
  const cases = [
    [{ role: 'viewer' }, /modify this archive/, 'read_only'],
    [{ legId: 'leg-missing' }, /no longer exists/, 'leg_missing'],
    [{ binding: null }, /binding is required/, 'binding_required'],
    [{ role: 'local' }, /modify this archive/, 'read_only'],
  ];
  for (const [override, message, code] of cases) {
    await assert.rejects(
      saveLegAttachment(hostedOptions(store, state, backend, file, override)),
      (error) => error instanceof AttachmentSaveError && error.code === code && message.test(error.message),
    );
  }
  assert.equal(backend.calls.length, 0);
  assert.equal(store.saves, 0);
  assert.equal(state.artifacts.length, 0);
});

test('the configured upload bound and the schema bound are both enforced before reading bytes', async () => {
  const state = stateWithLeg();
  const store = repositoryFor(state);
  const backend = hostedBackend();
  let reads = 0;
  const file = {
    name: 'big.png',
    type: 'image/png',
    size: 5,
    async arrayBuffer() {
      reads++;
      return new Uint8Array(5).buffer;
    },
  };
  await assert.rejects(
    saveLegAttachment(hostedOptions(store, state, backend, file, { uploadBound: 4 })),
    (error) => error.code === 'too_large' && /configured upload bound/.test(error.message),
  );
  assert.equal(reads, 0);
  assert.equal(backend.calls.length, 0);
  await assert.rejects(
    saveLegAttachment(
      hostedOptions(store, state, backend, file, {
        uploadBound: 1_000_000,
        file: { ...file, size: 100_000_001, arrayBuffer: file.arrayBuffer },
      }),
    ),
    (error) => error.code === 'too_large',
  );
  assert.equal(reads, 0);
});

test('the product cap refuses a file before it is read, hashed or stored', async () => {
  const state = stateWithLeg();
  const store = repositoryFor(state);
  const backend = hostedBackend();
  const device = deviceBackend();
  let reads = 0;
  const file = {
    name: 'huge.png',
    type: 'image/png',
    size: PRODUCT_BYTE_CAP + 1,
    async arrayBuffer() {
      reads++;
      return new Uint8Array(8).buffer;
    },
  };
  const refusal = (error) =>
    error instanceof AttachmentSaveError &&
    error.code === 'too_large' &&
    /附件超过单个文件 25 MB 的上限/.test(error.message);
  await assert.rejects(
    saveLegAttachment(hostedOptions(store, state, backend, file, { uploadBound: undefined })),
    refusal,
  );
  await assert.rejects(
    saveLegAttachment({
      repository: store.repo,
      state,
      mode: 'device',
      role: 'local',
      binding: null,
      legId: LEG,
      file,
      device: device.ops,
    }),
    refusal,
  );
  assert.equal(reads, 0, 'the file is never read');
  assert.equal(backend.calls.length, 0, 'nothing is uploaded');
  assert.equal(device.blobs.size, 0, 'nothing is stored on the device');
  assert.equal(store.saves, 0);
});

test('a file whose reported size lied is measured and refused before hashing or storing', async () => {
  const state = stateWithLeg();
  const store = repositoryFor(state);
  const backend = hostedBackend();
  const device = deviceBackend();
  const file = {
    name: 'liar.png',
    type: 'image/png',
    size: 1024,
    async arrayBuffer() {
      return new Uint8Array(PRODUCT_BYTE_CAP + 1).buffer;
    },
  };
  const refusal = (error) =>
    error instanceof AttachmentSaveError && error.code === 'too_large' && /单个文件 25 MB/.test(error.message);
  await assert.rejects(
    saveLegAttachment(hostedOptions(store, state, backend, file, { uploadBound: undefined })),
    refusal,
  );
  await assert.rejects(
    saveLegAttachment({
      repository: store.repo,
      state,
      mode: 'device',
      role: 'local',
      binding: null,
      legId: LEG,
      file,
      device: device.ops,
    }),
    refusal,
  );
  assert.equal(backend.calls.length, 0);
  assert.equal(device.blobs.size, 0);
  assert.equal(store.saves, 0);
});

test('a file at exactly the product cap is saved', async () => {
  const state = stateWithLeg();
  const store = repositoryFor(state);
  const device = deviceBackend();
  const bytes = new Uint8Array(PRODUCT_BYTE_CAP);
  const result = await saveLegAttachment({
    repository: store.repo,
    state,
    mode: 'device',
    role: 'local',
    binding: null,
    legId: LEG,
    file: fileOf(bytes),
    device: device.ops,
    now: () => '2026-12-21T00:00:00.000Z',
  });
  assert.equal(result.outcome, 'saved');
  assert.equal(result.metadata.bytes, PRODUCT_BYTE_CAP);
  assert.equal(device.blobs.get(result.metadata.id).length, PRODUCT_BYTE_CAP);
});

test('a checksum mismatch rejects and removes only the fresh uploaded blob', async () => {
  const state = stateWithLeg();
  const store = repositoryFor(state);
  const backend = hostedBackend({ mismatch: true });
  const result = saveLegAttachment(
    hostedOptions(store, state, backend, fileOf(new Uint8Array([1, 2, 3]))),
  );
  await assert.rejects(
    result,
    (error) => error instanceof AttachmentSaveError && error.code === 'checksum_mismatch' && error.outcome === 'rejected',
  );
  assert.equal(backend.removed.length, 1);
  assert.equal(backend.uploads.size, 0);
  assert.equal(store.saves, 0);
  assert.equal(store.current.artifacts.length, 0);
});

test('an already-committed or deduplicated blob is never deleted on failure', async () => {
  const existingId = 'art_' + '1'.repeat(32);
  const state = stateWithLeg({
    artifacts: [
      {
        id: existingId,
        kind: 'image',
        origin: 'leg:leg-other|image/png',
        receivedAt: '2026-12-18T00:00:00.000Z',
        contentSha256: 'a'.repeat(64),
        bytes: 3,
        retention: 'workspace',
      },
    ],
  });
  const store = repositoryFor(state);
  const backend = hostedBackend({ mismatch: true, id: existingId });
  await assert.rejects(
    saveLegAttachment(hostedOptions(store, state, backend, fileOf(new Uint8Array([1, 2, 3])))),
    (error) => error.code === 'checksum_mismatch',
  );
  assert.equal(backend.removed.length, 0);
  assert.equal(backend.uploads.has(existingId), true);
  assert.equal(store.current.artifacts.length, 1);
  assert.equal(store.current.artifacts[0].id, existingId);
});

test('a definite backend refusal cleans up the new blob and leaves unrelated blobs alone', async () => {
  const otherId = 'art_' + 'f'.repeat(32);
  const state = stateWithLeg();
  const store = repositoryFor(state);
  const backend = hostedBackend();
  // An unrelated blob already sits in the tenant store but not in this state.
  backend.uploads.set(otherId, { artifact: { id: otherId } });
  store.repo.failSave = {
    error: Object.assign(new Error('Workspace changed. Reload before saving.'), { status: 409, code: 'conflict' }),
    afterCommit: false,
  };
  await assert.rejects(
    saveLegAttachment(hostedOptions(store, state, backend, fileOf(new Uint8Array([4, 5, 6])))),
    (error) =>
      error instanceof AttachmentSaveError &&
      error.code === 'save_rejected' &&
      error.outcome === 'rejected',
  );
  assert.equal(backend.removed.length, 1);
  assert.equal(backend.uploads.has(otherId), true, 'the unrelated blob survives');
  assert.equal(backend.uploads.size, 1, 'the fresh blob is gone and the unrelated one remains');
  assert.equal(store.current.artifacts.length, 0, 'the failed save never claims success');
});

test('a 409 session binding refusal rejects the upload without retaining the new blob', async () => {
  const state = stateWithLeg();
  const store = repositoryFor(state);
  const backend = hostedBackend();
  const ops = {
    ...backend.ops,
    async upload() {
      const error = Object.assign(new Error('Session changed. Reload.'), {
        status: 409,
        code: 'auth_required',
      });
      throw error;
    },
  };
  await assert.rejects(
    saveLegAttachment(hostedOptions(store, state, backend, fileOf(new Uint8Array([7, 8, 9])), { hosted: ops })),
    (error) =>
      error instanceof AttachmentSaveError &&
      error.code === 'upload_rejected' &&
      error.outcome === 'rejected' &&
      error.retained === false &&
      error.recovery === false,
  );
  assert.equal(backend.removed.length, 0);
  assert.equal(store.saves, 0);
  assert.equal(store.current.artifacts.length, 0);
});

test('an ambiguous post-commit connection loss reconciles committed metadata and keeps the blob', async () => {
  const state = stateWithLeg();
  const store = repositoryFor(state);
  const backend = hostedBackend();
  store.repo.failSave = {
    error: new Error('network connection lost'),
    afterCommit: true,
  };
  const result = await saveLegAttachment(
    hostedOptions(store, state, backend, fileOf(new Uint8Array([1, 1, 1]))),
  );
  assert.equal(result.outcome, 'saved');
  assert.equal(result.reconciled, true);
  assert.equal(result.metadata.origin, 'leg:' + LEG + '|image/png');
  assert.equal(result.state.artifacts.length, 1);
  assert.equal(store.current.artifacts.length, 1);
  assert.equal(backend.removed.length, 0);
  assert.equal(backend.uploads.size, 1);
});

test('an ambiguous save that did not commit is rejected and its new blob is cleaned up', async () => {
  const state = stateWithLeg();
  const store = repositoryFor(state);
  const backend = hostedBackend();
  store.repo.failSave = {
    error: new Error('network connection lost'),
    afterCommit: false,
  };
  await assert.rejects(
    saveLegAttachment(hostedOptions(store, state, backend, fileOf(new Uint8Array([2, 2, 2])))),
    (error) => error.code === 'save_not_committed' && error.outcome === 'rejected',
  );
  assert.equal(backend.removed.length, 1);
  assert.equal(backend.uploads.size, 0);
  assert.equal(store.current.artifacts.length, 0);
});

test('an unconfirmed outcome keeps the object and asks for recovery', async () => {
  const state = stateWithLeg();
  const store = repositoryFor(state);
  const backend = hostedBackend();
  store.repo.failSave = {
    error: new Error('network connection lost'),
    afterCommit: false,
  };
  store.repo.failLoad = new Error('still offline');
  await assert.rejects(
    saveLegAttachment(hostedOptions(store, state, backend, fileOf(new Uint8Array([3, 3, 3])))),
    (error) =>
      error instanceof AttachmentSaveError &&
      error.code === 'save_uncertain' &&
      error.outcome === 'uncertain' &&
      error.retained === true &&
      error.recovery === true,
  );
  assert.equal(backend.removed.length, 0);
  assert.equal(backend.uploads.size, 1);
});

test('a repeat submission after another commit reconciles without a duplicate or deletion', async () => {
  const state = stateWithLeg();
  const store = repositoryFor(state);
  const backend = hostedBackend();
  const file = fileOf(new Uint8Array([7, 7, 7]));
  const first = await saveLegAttachment(hostedOptions(store, state, backend, file));
  assert.equal(first.outcome, 'saved');
  assert.equal(backend.uploads.size, 1);
  // A second submission starts from the older state snapshot and gets the same
  // deduplicated blob id; the repository refuses the stale save but already
  // holds the committed metadata, so it reconciles as saved and keeps the blob.
  const replay = hostedBackend({ id: first.metadata.id });
  replay.uploads.set(first.metadata.id, {
    artifact: first.metadata,
    contentType: 'image/png',
  });
  store.repo.failSave = {
    error: Object.assign(new Error('Workspace changed. Reload before saving.'), { status: 409 }),
    afterCommit: false,
  };
  const second = await saveLegAttachment(hostedOptions(store, state, replay, file));
  assert.equal(second.outcome, 'saved');
  assert.equal(second.reconciled, true);
  assert.equal(second.metadata.id, first.metadata.id);
  assert.equal(replay.removed.length, 0);
  assert.equal(replay.uploads.size, 1);
  assert.equal(store.current.artifacts.length, 1);
});

test('device save failures remove a fresh device blob and reconcile an ambiguous commit', async () => {
  const state = stateWithLeg();
  const store = repositoryFor(state);
  const device = deviceBackend();
  store.repo.failSave = { error: new Error('local write conflict'), afterCommit: false };
  await assert.rejects(
    saveLegAttachment({
      repository: store.repo,
      state,
      mode: 'device',
      role: 'local',
      legId: LEG,
      file: fileOf(new Uint8Array([1, 2]), { name: 'a.pdf', type: 'application/pdf' }),
      device: device.ops,
    }),
    (error) => error.code === 'save_not_committed',
  );
  assert.equal(device.removed.length, 1);
  assert.equal(device.blobs.size, 0);
  assert.equal(store.current.artifacts.length, 0);
  store.repo.failSave = { error: new Error('connection lost'), afterCommit: true };
  const result = await saveLegAttachment({
    repository: store.repo,
    state,
    mode: 'device',
    role: 'owner',
    legId: LEG,
    file: fileOf(new Uint8Array([1, 2]), { name: 'b.png', type: 'image/png' }),
    device: device.ops,
  });
  assert.equal(result.outcome, 'saved');
  assert.equal(result.reconciled, true);
  assert.equal(device.removed.length, 1);
  assert.equal(device.blobs.size, 1);
});
