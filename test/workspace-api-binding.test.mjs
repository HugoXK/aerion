import test from 'node:test';
import assert from 'node:assert/strict';

const calls = [];
let sessionCalls = 0;
let conflict = false;

function response(status, body, headers = {}) {
  const raw = body instanceof Uint8Array ? body : new Uint8Array(0);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get(name) {
        return headers[name.toLowerCase()] ?? null;
      },
    },
    async json() {
      return body instanceof Uint8Array ? {} : body;
    },
    async arrayBuffer() {
      return raw.slice().buffer;
    },
  };
}

globalThis.fetch = async (url, init = {}) => {
  calls.push({ url, method: init.method || 'GET', headers: init.headers || {} });
  if (url === '/api/session') {
    sessionCalls++;
    return response(200, {
      token: 'tok',
      mode: 'workspace',
      workspace: { id: 'ws_a' },
      session: { id: 'ses_a' },
      uploadMaxBytes: 1000,
    });
  }
  if (conflict) {
    return response(409, { error: 'Session changed. Reload.', code: 'session_binding_changed' });
  }
  if (url.startsWith('/api/uploads/') && url.endsWith('/content')) {
    return response(200, new Uint8Array([1, 2, 3]), { 'content-type': 'image/png' });
  }
  if (url.startsWith('/api/uploads/') && url.endsWith('/delete')) {
    return response(200, { deleted: 'art_x' });
  }
  return response(200, {
    artifact: {
      id: 'art_' + '1'.repeat(32),
      kind: 'image',
      receivedAt: '2026-12-19T00:00:00.000Z',
      contentSha256: 'a'.repeat(64),
      bytes: 3,
      retention: 'workspace',
    },
    contentType: 'image/png',
    expiresAt: null,
  });
};

const { uploadHostedArtefact, hostedArtefactContent, deleteHostedArtefact, serviceInfo, AuthRequiredError } =
  await import('../src/workspace-api.mjs');
const binding = { workspace: 'ws_a', session: 'ses_a' };

test('hosted artefact requests accept an optional binding and send auth plus both headers', async () => {
  const info = await serviceInfo();
  assert.equal(info.uploadMaxBytes, 1000);
  calls.length = 0;
  await uploadHostedArtefact(new Uint8Array([1, 2, 3]), {
    kind: 'image',
    contentType: 'image/png',
    binding,
  });
  const upload = calls.at(-1);
  assert.equal(upload.method, 'POST');
  assert.equal(upload.headers.Authorization, 'Bearer tok');
  assert.equal(upload.headers['X-Aerion-Workspace'], 'ws_a');
  assert.equal(upload.headers['X-Aerion-Session'], 'ses_a');
  assert.equal(upload.headers['Content-Type'], 'image/png');

  const content = await hostedArtefactContent('art_' + '1'.repeat(32), { binding });
  assert.deepEqual([...content.bytes], [1, 2, 3]);
  assert.equal(content.contentType, 'image/png');
  const contentCall = calls.at(-1);
  assert.equal(contentCall.headers['X-Aerion-Workspace'], 'ws_a');
  assert.equal(contentCall.headers['X-Aerion-Session'], 'ses_a');

  const deleted = await deleteHostedArtefact('art_' + '1'.repeat(32), { binding });
  assert.equal(deleted.deleted, 'art_x');
  assert.equal(calls.at(-1).headers['X-Aerion-Workspace'], 'ws_a');

  // Classic callers keep the optional form and send no binding headers.
  calls.length = 0;
  await uploadHostedArtefact(new Uint8Array([1]), { kind: 'image', contentType: 'image/png' });
  assert.equal(calls.at(-1).headers['X-Aerion-Workspace'], undefined);
  assert.equal(calls.at(-1).headers['X-Aerion-Session'], undefined);
  await hostedArtefactContent('art_' + '1'.repeat(32));
  assert.equal(calls.at(-1).headers['X-Aerion-Workspace'], undefined);
  await deleteHostedArtefact('art_' + '1'.repeat(32));
  assert.equal(calls.at(-1).headers['X-Aerion-Session'], undefined);
});

test('a binding conflict resets the session and surfaces the auth gate', async () => {
  const before = sessionCalls;
  conflict = true;
  await assert.rejects(
    uploadHostedArtefact(new Uint8Array([1]), { kind: 'image', contentType: 'image/png', binding }),
    (error) => error instanceof AuthRequiredError && error.code === 'auth_required' && error.status === 409,
  );
  conflict = false;
  // The conflict cleared the cached session, so the next call bootstraps again.
  await hostedArtefactContent('art_' + '1'.repeat(32), { binding });
  assert.equal(sessionCalls, before + 1);
});
