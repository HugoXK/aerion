// Pure archive posture resolver shared by the classic workspace and Atelier.
//
// No DOM, fetch, storage, timers or environment access: callers read the few
// facts and pass them in, so the matrix of fresh static, static offline,
// single-user online/offline, hosted offline, revoked, suspended and damaged
// storage is tested without a browser.
//
// A prior server flag is authoritative about the kind of node this browser has
// seen. Once a node was seen, losing it can only produce a read-only mirror
// (single-user), an empty offline notice (workspace) or an explicit error. It
// must never fall through to the writable browser archive or to blank data.

const ALL = Object.freeze({ edits: true, research: true, attachments: true, sync: true });
const NONE = Object.freeze({ edits: false, research: false, attachments: false, sync: false });
const STATIC = Object.freeze({ edits: true, research: false, attachments: true, sync: false });

const result = (mode, source, capabilities, { stale = false, retryable = false, reason = '', recovery = null } = {}) =>
  Object.freeze({
    mode,
    source,
    stale,
    retryable,
    writable: capabilities.edits,
    capabilities,
    reason,
    recovery: recovery ? Object.freeze(recovery) : null,
  });

function healthKind(health) {
  if (!health) return 'offline';
  if (health.malformed) return 'error';
  // A static host answers /healthz with 204 or 404, and an SPA fallback can
  // answer 200 with HTML. None of these is a node.
  if (health.status === 204 || health.status === 404) return 'static';
  if (health.ok && health.json) return 'node';
  if (!health.ok) return 'error';
  return 'static';
}

function offlineResult({ serverFlag, mirror, storageError, hasPrevious, online }) {
  if (serverFlag) {
    if (serverFlag.mode === 'workspace') {
      return result('workspace-offline', 'none', NONE, {
        stale: true,
        retryable: true,
        reason: 'workspace-unreachable',
      });
    }
    if (serverFlag.mode === 'local-single-user') {
      if (mirror && mirror.state) {
        return result('mirror', 'mirror', NONE, {
          stale: true,
          retryable: true,
          reason: 'single-user-offline',
        });
      }
      return result('mirror-empty', 'none', NONE, {
        stale: true,
        retryable: true,
        reason: 'single-user-no-mirror',
      });
    }
    // An unknown or damaged prior flag cannot authorize the writable local
    // archive: treat it as a node that is gone.
    return result('workspace-offline', 'none', NONE, {
      stale: true,
      retryable: true,
      reason: 'unknown-prior-node',
    });
  }
  if (storageError) {
    return result('recovery-corrupt', 'local', NONE, {
      retryable: true,
      reason: 'local-storage-unreadable',
      recovery: { exportOriginal: true, recoverPrevious: Boolean(hasPrevious) },
    });
  }
  return result('static', 'local', STATIC, { reason: online ? 'no-node' : 'static-offline' });
}

/**
 * Resolve the archive posture from the facts the startup path already has.
 *
 * health: null when the probe failed or could not be sent; otherwise
 *   { ok, status, json, malformed? } where `json` means the response advertised
 *   JSON and `malformed` means that JSON could not be parsed.
 * sessionStatus: 'unknown' before /api/session is attempted, then
 *   'authenticated' | 'revoked' | 'suspended' | 'error'.
 * session: the authenticated session object when status is authenticated.
 * serverFlag: parsed prior server flag (`aerion.server.v1`) or null.
 * mirror: parsed single-user mirror when it carries a state, otherwise null.
 * storageError/hasPrevious: only meaningful for a static browser archive whose
 *   stored JSON could not be read and whose previous copy may exist.
 */
export function resolveArchiveMode({
  health = null,
  serverFlag = null,
  sessionStatus = 'unknown',
  session = null,
  online = true,
  mirror = null,
  storageError = false,
  hasPrevious = false,
} = {}) {
  const kind = healthKind(health);
  if (kind === 'error') {
    return result('error', 'none', NONE, {
      retryable: true,
      reason: health?.malformed ? 'malformed-health' : 'health-unavailable',
    });
  }
  if (kind === 'offline' || kind === 'static') {
    return offlineResult({ serverFlag, mirror, storageError, hasPrevious, online });
  }
  // The node answered /healthz with JSON. Its session decides the posture; any
  // failure here is explicit and never silently becomes a local archive.
  if (sessionStatus === 'unknown') {
    return result('connecting', 'none', NONE, { retryable: false, reason: 'session-unknown' });
  }
  if (sessionStatus === 'revoked') {
    return result('auth-required', 'none', NONE, { reason: 'session-revoked' });
  }
  if (sessionStatus === 'suspended') {
    return result('suspended', 'none', NONE, { reason: 'workspace-suspended' });
  }
  if (sessionStatus !== 'authenticated' || !session || !session.mode) {
    return result('error', 'none', NONE, { retryable: true, reason: 'session-unavailable' });
  }
  if (session.mode === 'local-single-user') {
    return result('local-single-user', 'server', ALL, { reason: 'single-user-online' });
  }
  if (session.mode === 'workspace') {
    const role = session.role;
    if (role === 'owner' || role === 'editor') {
      return result('workspace', 'server', ALL, { reason: 'workspace-writable' });
    }
    if (role === 'viewer') {
      return result('workspace', 'server', NONE, { reason: 'workspace-read-only' });
    }
    return result('error', 'none', NONE, { retryable: true, reason: 'invalid-session-role' });
  }
  return result('error', 'none', NONE, { retryable: true, reason: 'unsupported-session-mode' });
}

export const ARCHIVE_CAPABILITIES = Object.freeze({ ALL, NONE, STATIC });
