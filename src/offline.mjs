// Offline shell helpers.
//
// The service worker caches the interface. This module decides what the page
// may show when the node is unreachable:
//
//   static   a static deployment with no node; the archive is already in
//            localStorage and stays editable.
//   mirror   a single-user node that was reachable before; the last archive is
//            mirrored read-only so the map and ledger still render.
//   workspace a multi-tenant workspace; the archive is server-only and is
//            never copied into browser storage, so offline starts blank.
//
// No bearer token is ever written to localStorage. A workspace flag records
// only mode, deployment and workspace identity.

const MIRROR_KEY = 'aerion.server.mirror.v1';
const FLAG_KEY = 'aerion.server.v1';

function read(key) {
  try {
    const value = JSON.parse(localStorage.getItem(key) || 'null');
    return value && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}

export function readServerFlag() {
  return read(FLAG_KEY);
}

export function writeServerFlag(session) {
  if (!session || !session.mode) return;
  try {
    localStorage.setItem(FLAG_KEY, JSON.stringify({
      mode: session.mode,
      deployment: session.deployment || null,
      workspace: session.workspace || null,
      role: session.role || null,
      at: new Date().toISOString(),
    }));
  } catch {}
}

export function readMirror() {
  return read(MIRROR_KEY);
}

export function writeMirror(session, state) {
  // Only a single-user node mirrors its archive. A shared workspace database
  // stays server-only so a stolen browser profile cannot read another tenant.
  if (!session || session.mode !== 'local-single-user' || !state) return;
  try {
    localStorage.setItem(MIRROR_KEY, JSON.stringify({
      at: new Date().toISOString(),
      session: {mode: session.mode, deployment: session.deployment || null},
      state,
    }));
  } catch {
    // Quota or private mode: offline reading is best-effort, never fatal.
  }
}

export function clearMirror() {
  try { localStorage.removeItem(MIRROR_KEY); } catch {}
}

export function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  if (location.protocol !== 'https:' && location.hostname !== 'localhost' && location.hostname !== '127.0.0.1') return;
  const register = () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {
      // A browser without an installable shell is still a complete node.
    });
  };
  if (document.readyState === 'complete') register();
  else window.addEventListener('load', register, { once: true });
}

export function isStandalone() {
  return window.matchMedia?.('(display-mode: standalone)').matches || navigator.standalone === true;
}
