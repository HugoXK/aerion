// Shared validation for invitations and tab-scoped sign-in returns.
const RETURN_HASH = /^#\/[A-Za-z0-9._~!$&'()*+,;=:@/?%-]*$/;
export function safeReturnHash(value) {
  const hash = String(value || '');
  if (!RETURN_HASH.test(hash)) return '';
  // A return fragment is decoded by the Atelier parser. Reject malformed
  // percent escapes, encoded path separators, backslashes and dot segments
  // here as well, so a tampered query cannot smuggle a path or host.
  const body = hash.slice(2);
  for (const segment of body.split('/')) {
    if (segment === '.' || segment === '..') return '';
    if (/%(?![0-9A-Fa-f]{2})/.test(segment)) return '';
    let decoded;
    try { decoded = decodeURIComponent(segment); } catch { return ''; }
    if (decoded === '.' || decoded === '..') return '';
    if (/[\/\\\u0000-\u001f\u007f]/.test(decoded)) return '';
  }
  return hash;
}
export function atelierReturnTarget(search) {
  const params = new URLSearchParams(search);
  if (params.get('return') !== 'atelier') return null;
  return './next.html' + safeReturnHash(params.get('returnHash'));
}

const ROUTE_SEGMENT = /^[A-Za-z0-9._~!$&'()*+,;=:@%-]*$/;
export function decodeRouteSegment(raw) {
  const value = String(raw ?? '');
  if (!ROUTE_SEGMENT.test(value)) return null;
  if (/%(?![0-9A-Fa-f]{2})/.test(value)) return null;
  let decoded;
  try { decoded = decodeURIComponent(value); } catch { return null; }
  if (decoded === '.' || decoded === '..') return null;
  if (/[\/\\\u0000-\u001f\u007f]/.test(decoded)) return null;
  return decoded;
}
export function joinTokenFromHash(hash = '') {
  const raw = String(hash || '');
  if (!raw.startsWith('#/join/')) return '';
  const rest = raw.slice('#/join/'.length);
  if (!rest || rest.includes('/')) return '';
  return decodeRouteSegment(rest) || '';
}

// A hosted GitHub sign-in leaves the app for the provider and comes back at
// the node root without the query that named the return. Remember the
// validated fragment in tab-scoped storage before leaving; the callback
// consumes and clears it. Only a same-origin fragment that passes the same
// validation can be stored or read back, and a storage failure falls back to
// the Atelier home.
export const ATELIER_RETURN_KEY = 'aerion.atelier.returnHash';
export function rememberAtelierReturn(storage, search) {
  const params = new URLSearchParams(search);
  const hash = params.get('return') === 'atelier' ? safeReturnHash(params.get('returnHash')) : '';
  try {
    if (hash) storage.setItem(ATELIER_RETURN_KEY, hash);
    else storage.removeItem(ATELIER_RETURN_KEY);
  } catch { /* storage may be unavailable; fall back to the Atelier home */ }
  return hash;
}
export function takeAtelierReturn(storage) {
  let raw = '';
  try {
    raw = storage.getItem(ATELIER_RETURN_KEY) || '';
    storage.removeItem(ATELIER_RETURN_KEY);
  } catch { /* storage may be unavailable; fall back to the Atelier home */ }
  const hash = safeReturnHash(raw);
  return hash ? './next.html' + hash : '';
}
export function githubSignInReturn(search) {
  const status = new URLSearchParams(search).get('github');
  return status === 'signed_in' || status === 'created';
}
