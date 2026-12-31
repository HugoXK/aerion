import {
  safeReturnHash,
  rememberAtelierReturn,
  takeAtelierReturn,
  githubSignInReturn,
  decodeRouteSegment,
  joinTokenFromHash,
} from '../shell/return-links.mjs';

export { safeReturnHash, rememberAtelierReturn, takeAtelierReturn, githubSignInReturn, joinTokenFromHash };

const ATELIER_PAGE_NAMES = Object.freeze([
  'today',
  'flights',
  'atlas',
  'hangar',
  'capture',
  'explore',
  'passport',
  'annual',
  'favorites',
  'sync',
  'settings',
]);
export const ATELIER_ROUTE_NAMES = new Set(ATELIER_PAGE_NAMES);
export const ATELIER_OLD_ROUTES = new Set();

// Public bookmarks map directly to native views. No runtime dependency on
// another frontend's route registry.
export const ATELIER_ALIASES = Object.freeze({
  journey: 'today', overview: 'today', atlas: 'atlas',
  logbook: 'flights', ledger: 'flights', add: 'capture', verify: 'capture',
  hangar: 'hangar', collections: 'hangar', detail: 'hangar',
  explore: 'explore', research: 'explore', missions: 'explore',
  passport: 'passport', profile: 'passport', circle: 'passport',
  coverage: 'settings', knowledge: 'settings', billing: 'settings', settings: 'settings',
});
export const ATELIER_HOME_HASHES = new Set(['#/journey', '#/overview']);
export const ATELIER_ONLY_ROUTES = new Set(
  [...ATELIER_ROUTE_NAMES].filter(name => !Object.hasOwn(ATELIER_ALIASES, name) && name !== 'annual'),
);

const DETAIL_KINDS = new Set(['aircraft', 'airline', 'airport']);

function splitHash(hash) {
  const raw = String(hash || '');
  if (raw === '' || raw === '#' || raw === '#/') return { segments: [] };
  if (!raw.startsWith('#/')) return { malformed: true };
  const segments = [];
  const rawSegments = raw.slice(2).split('/');
  for (const segment of rawSegments) {
    const decoded = decodeRouteSegment(segment);
    if (decoded === null) return { malformed: true };
    segments.push(decoded);
  }
  if (segments.length > 1 && segments.some((segment, index) => segment === '' && index < segments.length - 1)) {
    return { malformed: true };
  }
  if (segments.length > 1 && segments[segments.length - 1] === '') return { malformed: true };
  return { segments };
}

// Pure parser. `context` distinguishes page navigation, a named intent action,
// an account return context and a rejected path.
// Segments are decoded exactly once; encoded separators, malformed percent
// escapes, dot segments and hostile detail kinds are rejected safely.
export function parseAtelierRoute(hash = '') {
  const split = splitHash(hash);
  if (split.malformed) return Object.freeze({ context: 'malformed', name: 'not-found', page: 'not-found' });
  const segments = split.segments;
  if (!segments.length) return Object.freeze({ context: 'page', name: 'today', page: 'today', alias: '' });
  const [first, ...rest] = segments;
  if (first === 'join') {
    if (rest.length !== 1 || !rest[0] || /[\/\\\u0000-\u001f\u007f]/.test(rest[0])) {
      return Object.freeze({ context: 'malformed', name: 'not-found', page: 'not-found' });
    }
    return Object.freeze({ context: 'return', kind: 'join', action: 'join', name: 'join', token: rest[0], alias: 'join' });
  }
  if (first === 'detail') {
    if (!rest.length) return Object.freeze({ context: 'page', page: 'hangar', name: 'hangar', alias: 'detail' });
    if (rest.length !== 2) return Object.freeze({ context: 'malformed', name: 'not-found', page: 'not-found' });
    const [kind, id] = rest;
    if (!DETAIL_KINDS.has(kind) || !id) return Object.freeze({ context: 'malformed', name: 'not-found', page: 'not-found' });
    return Object.freeze({
      context: 'page',
      kind: 'detail',
      name: 'hangar',
      page: 'hangar',
      detail: Object.freeze({ kind, id }),
    });
  }
  if (first === 'flights' && rest.length === 1) {
    // One flight's read-only detail, addressed by the leg's stable id. The id
    // segment went through the same decodeRouteSegment as a detail id, so an
    // encoded separator, a dot segment or a malformed escape never reaches here.
    return Object.freeze({
      context: 'page',
      kind: 'leg',
      name: 'flights',
      page: 'flights',
      leg: Object.freeze({ id: rest[0] }),
    });
  }
  if (Object.hasOwn(ATELIER_ALIASES, first)) {
    if (rest.length) return Object.freeze({ context: 'malformed', name: 'not-found', page: 'not-found' });
    const page = ATELIER_ALIASES[first];
    if (first === 'add') {
      return Object.freeze({ context: 'action', action: 'add', name: page, page, alias: first });
    }
    return Object.freeze({ context: 'page', name: page, page, alias: first });
  }
  if (ATELIER_ROUTE_NAMES.has(first)) {
    if (rest.length) return Object.freeze({ context: 'malformed', name: 'not-found', page: 'not-found' });
    return Object.freeze({ context: 'page', name: first, page: first, alias: '' });
  }
  return Object.freeze({ context: 'unknown', name: 'not-found', page: 'not-found', alias: '' });
}

// Pure serializer. It keeps the alias the traveller used and re-encodes a
// detail id once, so reload, Back and Forward do not rename shared links.
// Stable link to one flight's read-only detail. The id is encoded once, so a
// link keeps its name across reload, Back and Forward. Without an id it is the
// Flights list, never a malformed link.
export function flightDetailHash(legId) {
  const id = String(legId ?? '');
  return id ? '#/flights/' + encodeURIComponent(id) : '#/flights';
}

export function serializeAtelierRoute(route) {
  const value = typeof route === 'string' ? parseAtelierRoute(route) : route || {};
  if (value.context === 'return' && value.kind === 'join') {
    return '#/join' + (value.token ? '/' + encodeURIComponent(value.token) : '');
  }
  if (value.leg) return flightDetailHash(value.leg.id);
  if (value.detail) return '#/detail/' + value.detail.kind + '/' + encodeURIComponent(value.detail.id);
  if (value.context === 'action') return '#/' + (value.alias || value.action || 'add');
  if (value.context === 'page') return '#/' + (value.alias || value.page || 'today');
  return '';
}

// Return context for OAuth and join links. A callback that failed or only
// linked an account is consumed in the Atelier document; a successful GitHub
// sign-in returns to the validated Atelier fragment remembered in tab-scoped
// storage.
export function parseEntryContext({ hash = '', search = '' } = {}) {
  const params = new URLSearchParams(search);
  const route = parseAtelierRoute(hash);
  const githubError = params.get('github_error') || '';
  const github = params.get('github') || '';
  if (githubError || github === 'linked') {
    return Object.freeze({ context: 'return', kind: 'github-callback', error: githubError, github, route });
  }
  if (github === 'signed_in' || github === 'created') {
    return Object.freeze({ context: 'return', kind: 'github-signin', github, route });
  }
  return route;
}

export function hashName(hash) {
  return String(hash || '')
    .replace(/^#\/?/, '')
    .split('/')[0];
}

export function resolveAtelierRoute(hash) {
  const route = parseAtelierRoute(hash);
  if (route.leg) return { name: route.name, leg: route.leg };
  if (route.detail) return { name: route.name, detail: route.detail };
  if (route.context === 'page') return { name: route.name };
  if (route.context === 'action') return { name: route.name, action: route.action };
  return { name: 'not-found' };
}

// The callback the node sent back at the root: `/?github_error=<code>` or
// `/?github=linked`. It is address-bar data and is consumed once: the query
// leaves the URL and only its meaning is carried on. A sign-in that succeeded
// (`signed_in`, `created`) is not a callback context: it restores the
// remembered fragment instead.
export function githubCallback(search = '') {
  const params = new URLSearchParams(search);
  const error = params.get('github_error') || '';
  const github = params.get('github') || '';
  if (!error && github !== 'linked') return null;
  return Object.freeze({ error, github });
}

// All root fragments stay in this document, including malformed links.
export function entryTarget({ hash = '', search = '', atNext = false } = {}) {
  const params = new URLSearchParams(search);
  const callback = githubCallback(search);
  const route = parseAtelierRoute(hash);
  const join = route.context === 'return' && route.kind === 'join' ? route.token : '';
  if (atNext) return { mode: 'atelier', stripGithub: false, stripHome: false, callback, join };
  if (route.context === 'page' || route.context === 'action') {
    const home = String(hash || '') === '' || String(hash || '') === '#' || String(hash || '') === '#/' || ATELIER_HOME_HASHES.has(hash);
    return { mode: 'atelier', stripGithub: params.has('github'), stripHome: home, callback };
  }
  if (join) return { mode: 'atelier', stripGithub: false, stripHome: false, callback, join };
  return { mode: 'atelier', stripGithub: params.has('github'), stripHome: false, callback };
}
