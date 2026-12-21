import {
  ROUTES as CLASSIC_ROUTES,
  safeReturnHash,
  rememberAtelierReturn,
  takeAtelierReturn,
  takeAtelierReturnHash,
  githubSignInReturn,
  decodeRouteSegment,
  joinTokenFromHash,
} from '../shell/worlds.mjs';
import { classicGateHref } from './classic-exits.mjs';

export {
  safeReturnHash,
  rememberAtelierReturn,
  takeAtelierReturn,
  takeAtelierReturnHash,
  githubSignInReturn,
  joinTokenFromHash,
};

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
export const ATELIER_OLD_ROUTES = new Set([
  'circle',
  'coverage',
  'knowledge',
  'billing',
  'detail',
  'verify',
]);

// Classic page ownership, not an independent alias table: every classic page
// that Atelier already serves maps to its Atelier route. `add` is an intent
// action rather than the classic ledger page, so it maps to Capture.
const CLASSIC_PAGE_TO_ATELIER = Object.freeze({
  overview: 'today',
  atlas: 'atlas',
  ledger: 'flights',
  collections: 'hangar',
  research: 'explore',
  profile: 'passport',
  settings: 'settings',
});
const aliases = {};
for (const [alias, classicPage] of Object.entries(CLASSIC_ROUTES)) {
  if (Object.hasOwn(CLASSIC_PAGE_TO_ATELIER, classicPage)) aliases[alias] = CLASSIC_PAGE_TO_ATELIER[classicPage];
}
aliases.add = 'capture';
export const ATELIER_ALIASES = Object.freeze(aliases);

export const ATELIER_HOME_HASHES = new Set(['#/journey', '#/overview']);
const CLASSIC_ROUTE_NAMES = new Set([...Object.keys(CLASSIC_ROUTES), 'join']);
// Route names only Atelier owns. A shared root fragment for one of these used
// to be sent to the classic fallback, where it was an unknown route and
// silently landed on the classic overview.
export const ATELIER_ONLY_ROUTES = new Set(
  [...ATELIER_ROUTE_NAMES].filter((name) => !CLASSIC_ROUTE_NAMES.has(name)),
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
// an account return context, a classic legacy route, and a rejected path.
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
    if (rest.length === 0) return Object.freeze({ context: 'legacy', kind: 'old', name: 'old', old: 'detail' });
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
  if (ATELIER_OLD_ROUTES.has(first)) {
    if (rest.length) return Object.freeze({ context: 'malformed', name: 'not-found', page: 'not-found' });
    return Object.freeze({ context: 'legacy', kind: 'old', name: 'old', old: first });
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
export function serializeAtelierRoute(route) {
  const value = typeof route === 'string' ? parseAtelierRoute(route) : route || {};
  if (value.context === 'return' && value.kind === 'join') {
    return '#/join' + (value.token ? '/' + encodeURIComponent(value.token) : '');
  }
  if (value.detail) return '#/detail/' + value.detail.kind + '/' + encodeURIComponent(value.detail.id);
  if (value.context === 'legacy') {
    return value.old ? '#/' + value.old : '';
  }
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
  if (route.detail) return { name: route.name, detail: route.detail };
  if (route.context === 'legacy') return { old: route.old };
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

// Decide which entry owns a fresh load. Atelier owns every route it already
// serves from the root, including classic aliases such as #/ledger and #/add,
// and the account returns it answers itself: an invitation link and a callback
// the node sent back. Classic keeps only the registered fallback context:
// classic-only pages, and unknown or malformed fragments.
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
  if (route.context === 'legacy') return { mode: 'classic', reason: 'classic-route' };
  if (route.context === 'malformed') return { mode: 'classic', reason: 'malformed-route' };
  return { mode: 'classic', reason: 'unknown-route' };
}

// The classic account gate returns to Atelier after sign-in. Carry only a
// validated fragment so a reload or shared link lands on the route it named.
export function atelierAuthRedirect(hash = '') {
  return classicGateHref(safeReturnHash(hash));
}
