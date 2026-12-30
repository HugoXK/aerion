import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolveArchiveMode } from '../src/archive-mode.mjs';
import { ArchiveWriteBoundary } from '../src/archive-write.mjs';
import { StateStore } from '../src/storage.mjs';

const NODE_HEALTH = { ok: true, status: 200, json: true };
const STATIC_HEALTH = { ok: true, status: 204, json: false };
const workspaceFlag = { mode: 'workspace', workspace: { id: 'ws_1', name: 'Test' } };
const singleFlag = { mode: 'local-single-user', deployment: 'local' };
const session = (mode, role) => ({ mode, role, workspace: { id: 'ws_1' }, session: { id: 'ses_1' } });

test('resolver: fresh static and static offline stay editable browser archives', () => {
  for (const [health, online] of [
    [STATIC_HEALTH, true],
    [{ ok: false, status: 404, json: false }, true],
    [{ ok: true, status: 200, json: false }, true],
    [null, false],
  ]) {
    const result = resolveArchiveMode({ health, online, serverFlag: null, mirror: null });
    assert.equal(result.mode, 'static');
    assert.equal(result.source, 'local');
    assert.equal(result.writable, true);
    assert.deepEqual(result.capabilities, { edits: true, research: false, attachments: true, sync: false });
    assert.equal(result.stale, false);
  }
});

test('resolver: a prior node flag never authorizes the writable browser archive offline', () => {
  const offlineMirror = resolveArchiveMode({
    health: null,
    online: false,
    serverFlag: singleFlag,
    mirror: { at: '2026-01-01T00:00:00Z', state: { flights: [] } },
  });
  assert.equal(offlineMirror.mode, 'mirror');
  assert.equal(offlineMirror.source, 'mirror');
  assert.equal(offlineMirror.stale, true);
  assert.equal(offlineMirror.writable, false);
  assert.equal(offlineMirror.retryable, true);
  assert.deepEqual(offlineMirror.capabilities, { edits: false, research: false, attachments: false, sync: false });

  const emptyMirror = resolveArchiveMode({ health: STATIC_HEALTH, serverFlag: singleFlag, mirror: null });
  assert.equal(emptyMirror.mode, 'mirror-empty');
  assert.equal(emptyMirror.source, 'none');
  assert.equal(emptyMirror.stale, true);
  assert.equal(emptyMirror.writable, false);
  assert.equal(emptyMirror.capabilities.edits, false);

  const workspaceOffline = resolveArchiveMode({
    health: null,
    online: false,
    serverFlag: workspaceFlag,
    mirror: { state: { flights: [{ id: 'mirrored-but-not-workspace' }] } },
  });
  assert.equal(workspaceOffline.mode, 'workspace-offline');
  assert.equal(workspaceOffline.source, 'none');
  assert.equal(workspaceOffline.writable, false);
  assert.equal(workspaceOffline.stale, true);
  assert.equal(workspaceOffline.retryable, true);

  const staticBeforeFlush = resolveArchiveMode({ health: { ok: false, status: 404, json: false }, serverFlag: workspaceFlag });
  assert.equal(staticBeforeFlush.mode, 'workspace-offline');

  const unknownFlag = resolveArchiveMode({ health: null, serverFlag: { mode: 'future-mode' } });
  assert.equal(unknownFlag.mode, 'workspace-offline');
  assert.equal(unknownFlag.writable, false);
});

test('resolver: mirror bytes are never used without a single-user flag', () => {
  const result = resolveArchiveMode({ health: STATIC_HEALTH, serverFlag: null, mirror: { state: { flights: [] } } });
  assert.equal(result.mode, 'static');
  assert.equal(result.source, 'local');
});

test('resolver: online sessions expose capabilities by mode and role, independently', () => {
  const single = resolveArchiveMode({ health: NODE_HEALTH, sessionStatus: 'authenticated', session: session('local-single-user') });
  assert.equal(single.mode, 'local-single-user');
  assert.equal(single.source, 'server');
  assert.equal(single.writable, true);
  assert.deepEqual(single.capabilities, { edits: true, research: true, attachments: true, sync: true });

  for (const role of ['owner', 'editor']) {
    const hosted = resolveArchiveMode({ health: NODE_HEALTH, sessionStatus: 'authenticated', session: session('workspace', role) });
    assert.equal(hosted.mode, 'workspace');
    assert.equal(hosted.writable, true);
    assert.deepEqual(hosted.capabilities, { edits: true, research: true, attachments: true, sync: true });
  }
  const viewer = resolveArchiveMode({ health: NODE_HEALTH, sessionStatus: 'authenticated', session: session('workspace', 'viewer') });
  assert.equal(viewer.mode, 'workspace');
  assert.equal(viewer.writable, false);
  assert.equal(viewer.stale, false);
  assert.deepEqual(viewer.capabilities, { edits: false, research: false, attachments: false, sync: false });
});

test('resolver: malformed, 401, 403, 5xx and session failures never fall back to a local archive', () => {
  for (const health of [
    { ok: false, status: 500, json: true },
    { ok: false, status: 401, json: true },
    { ok: false, status: 403, json: false },
    { ok: true, status: 200, json: true, malformed: true },
  ]) {
    const result = resolveArchiveMode({ health, serverFlag: null, sessionStatus: 'unknown' });
    assert.equal(result.mode, 'error');
    assert.equal(result.source, 'none');
    assert.equal(result.writable, false);
    assert.equal(result.retryable, true);
  }
  const revoked = resolveArchiveMode({ health: NODE_HEALTH, sessionStatus: 'revoked' });
  assert.equal(revoked.mode, 'auth-required');
  assert.equal(revoked.writable, false);
  const suspended = resolveArchiveMode({ health: NODE_HEALTH, sessionStatus: 'suspended' });
  assert.equal(suspended.mode, 'suspended');
  assert.equal(suspended.writable, false);
  for (const sessionStatus of ['error', 'authenticated']) {
    const maybeSession = sessionStatus === 'authenticated' ? { mode: 'bogus' } : null;
    const result = resolveArchiveMode({ health: NODE_HEALTH, sessionStatus, session: maybeSession });
    assert.equal(result.mode, 'error');
    assert.equal(result.writable, false);
  }
  const missingRole = resolveArchiveMode({ health: NODE_HEALTH, sessionStatus: 'authenticated', session: { mode: 'workspace' } });
  assert.equal(missingRole.mode, 'error');
  const connecting = resolveArchiveMode({ health: NODE_HEALTH, sessionStatus: 'unknown' });
  assert.equal(connecting.mode, 'connecting');
  assert.equal(connecting.writable, false);
});

test('resolver: corrupt local storage produces explicit recovery, not blank data', () => {
  const damaged = resolveArchiveMode({ health: STATIC_HEALTH, storageError: true, hasPrevious: true });
  assert.equal(damaged.mode, 'recovery-corrupt');
  assert.equal(damaged.source, 'local');
  assert.equal(damaged.writable, false);
  assert.deepEqual(damaged.recovery, { exportOriginal: true, recoverPrevious: true });
  assert.equal(damaged.retryable, true);
  const noBackup = resolveArchiveMode({ health: null, storageError: true, hasPrevious: false });
  assert.equal(noBackup.recovery.recoverPrevious, false);
});

const memory = () => {
  const map = new Map();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => map.set(key, value),
    removeItem: (key) => map.delete(key),
  };
};
const validate = (value) => {
  if (!value || !Number.isInteger(value.value)) throw Error('invalid');
  return value;
};

function withLocks(run) {
  const previous = globalThis.navigator?.locks;
  const hadNavigator = Object.hasOwn(globalThis, 'navigator');
  const locks = { request: async (_name, _options, callback) => callback() };
  try {
    Object.defineProperty(globalThis, 'navigator', { value: { ...(globalThis.navigator || {}), locks }, configurable: true });
  } catch {
    globalThis.navigator.locks = locks;
  }
  return Promise.resolve(run()).finally(() => {
    try {
      if (!hadNavigator) delete globalThis.navigator;
      else if (previous === undefined) delete globalThis.navigator.locks;
      else globalThis.navigator.locks = previous;
    } catch {}
  });
}

test('boundary: capabilities are gated independently and read-only loads still work', async () => {
  const store = {
    loaded: 0,
    saved: 0,
    async load() {
      this.loaded++;
      return { value: 1 };
    },
    async saveLocked() {
      this.saved++;
      return { value: 2 };
    },
  };
  const reader = new ArchiveWriteBoundary({ store, capabilities: { edits: false, research: false, attachments: false, sync: false } });
  assert.equal((await reader.load()).value, 1);
  await assert.rejects(() => reader.saveLocked({ value: 2 }), (error) => error.code === 'capability_disabled' && error.capability === 'edits');
  assert.equal(store.saved, 0);
  assert.equal(reader.allows('research'), false);

  const mixed = new ArchiveWriteBoundary({ store, capabilities: { edits: true, research: false, attachments: true, sync: false } });
  assert.equal(mixed.allows('edits'), true);
  assert.equal(mixed.allows('attachments'), true);
  assert.equal(mixed.allows('research'), false);
  assert.equal(mixed.allows('sync'), false);
  assert.throws(() => mixed.require('research'), (error) => error.code === 'capability_disabled' && error.capability === 'research');
});

test('boundary: tenant binding is checked before and after async results', async () => {
  const current = { session: session('workspace', 'owner') };
  let lost = 0;
  let release;
  const store = {
    async load() {
      await new Promise((resolve) => {
        release = resolve;
      });
      return { value: 1 };
    },
    async saveLocked() {
      current.session = { ...current.session, workspace: { id: 'ws_2' }, session: { id: 'ses_2' } };
      return { value: 2 };
    },
  };
  const binding = { workspace: 'ws_1', session: 'ses_1' };
  const boundary = new ArchiveWriteBoundary({
    store,
    capabilities: { edits: true },
    binding,
    sessionProvider: () => current.session,
    onBindingLost: () => lost++,
  });
  const pending = boundary.load();
  current.session = { ...session('workspace', 'editor'), workspace: { id: 'ws_2' }, session: { id: 'ses_2' } };
  release();
  await assert.rejects(pending, (error) => error.code === 'binding_changed');
  assert.equal(lost, 1);

  current.session = session('workspace', 'owner');
  const saveBoundary = new ArchiveWriteBoundary({
    store,
    capabilities: { edits: true },
    binding,
    sessionProvider: () => current.session,
    onBindingLost: () => lost++,
  });
  await assert.rejects(() => saveBoundary.saveLocked({ value: 2 }), (error) => error.code === 'binding_changed');
  assert.equal(lost, 2);
  const stale = new ArchiveWriteBoundary({ store, capabilities: { edits: true }, binding: { workspace: 'ws_9', session: 'ses_9' }, sessionProvider: () => current.session });
  await assert.rejects(() => stale.load(), (error) => error.code === 'binding_changed');
});

test('boundary: delegates to StateStore so stale tabs, quota failures and corrupt recovery keep prior bytes', async () => {
  await withLocks(async () => {
    const storage = memory();
    const first = new ArchiveWriteBoundary({
      store: new StateStore(storage, 'archive', validate),
      capabilities: { edits: true },
    });
    const second = new ArchiveWriteBoundary({
      store: new StateStore(storage, 'archive', validate),
      capabilities: { edits: true },
    });
    assert.equal(await first.load(), null);
    assert.equal(await second.load(), null);
    await first.saveLocked({ value: 1 });
    await assert.rejects(() => second.saveLocked({ value: 2 }), /另一个页面/);
    assert.equal(JSON.parse(storage.getItem('archive')).value, 1);

    const originalSet = storage.setItem;
    storage.setItem = (key, value) => {
      if (key.endsWith('.previous')) throw Error('quota');
      originalSet(key, value);
    };
    await assert.rejects(() => first.saveLocked({ value: 3 }), /quota/);
    storage.setItem = originalSet;
    assert.equal(JSON.parse(storage.getItem('archive')).value, 1);

    await first.saveLocked({ value: 4 });
    storage.setItem('archive', '{broken');
    const damaged = new ArchiveWriteBoundary({
      store: new StateStore(storage, 'archive', validate),
      capabilities: { edits: false },
      allowRecovery: true,
    });
    await assert.rejects(() => damaged.load(), /JSON/);
    assert.equal(damaged.readOriginal(), '{broken');
    const recovered = await damaged.recoverLocked();
    assert.deepEqual(recovered, { value: 1 });
    assert.equal(damaged.readOriginal(), JSON.stringify({ value: 1 }));
    assert.equal(damaged.readPreservedOriginal(), '{broken');
  });
});

test('selector: docs and mobile layout contract for recovery panel exists in Next source', async () => {
  const source = await readFile('src/next/main.mjs', 'utf8');
  assert.match(source, /resolveArchiveMode/);
  assert.match(source, /ArchiveWriteBoundary/);
  assert.match(source, /mountRecovery/);
});
