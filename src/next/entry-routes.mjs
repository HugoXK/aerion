import {
  ROUTES as CLASSIC_ROUTES,
  safeReturnHash,
  rememberAtelierReturn,
  takeAtelierReturn,
  githubSignInReturn,
} from '../shell/worlds.mjs';
import { classicGateHref } from './classic-exits.mjs';

export { safeReturnHash, rememberAtelierReturn, takeAtelierReturn, githubSignInReturn };

const ATELIER_PAGE_NAMES = Object.freeze([
  'today',
  'flights',
  'atlas',
  'hangar',
  'capture',
  'explore',
  'passport',
  'favorites',
  'sync',
  'settings',
]);
export const ATELIER_ROUTE_NAMES = new Set(ATELIER_PAGE_NAMES);
export const ATELIER_OLD_ROUTES = new Set([
  'annual',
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

const SAFE_SEGMENT = /^[A-Za-z0-9._~!$&'()*+,;=:@%-]*$/;
const DETAIL_KINDS = new Set(['aircraft', 'airline', 'airport']);

function decodeSegment(raw) {
  if (!SAFE_SEGMENT.test(raw)) return null;
  if (/%(?![0-9A-Fa-f]{2})/.test(raw)) return null;
  let decoded;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return null;
  }
  if (/[\/\\\u0000-\u001f\u007f]/.test(decoded)) return null;
  if (decoded === '.' || decoded === '..') return null;
  return decoded;
}

function splitHash(hash) {
  const raw = String(hash || '');
  if (raw === '' || raw === '#' || raw === '#/') return { segments: [] };
  if (!raw.startsWith('#/')) return { malformed: true };
  const segments = [];
  const rawSegments = raw.slice(2).split('/');
  for (const segment of rawSegments) {
    const decoded = decodeSegment(segment);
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
      context: 'legacy',
      kind: 'detail',
      name: 'old',
      old: 'detail/' + kind + '/' + encodeURIComponent(id),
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
  if (value.context === 'legacy') {
    if (value.detail) {
      return '#/detail/' + value.detail.kind + '/' + encodeURIComponent(value.detail.id);
    }
    return value.old ? '#/' + value.old : '';
  }
  if (value.context === 'action') return '#/' + (value.alias || value.action || 'add');
  if (value.context === 'page') return '#/' + (value.alias || value.page || 'today');
  return '';
}

// Return context for OAuth and join links. OAuth callbacks stay on the classic
// account gate; a successful GitHub callback returns to the validated Atelier
// fragment remembered in tab-scoped storage.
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

export function joinTokenFromHash(hash = '') {
  const route = parseAtelierRoute(hash);
  return route.context === 'return' && route.kind === 'join' ? route.token : '';
}

export function hashName(hash) {
  return String(hash || '')
    .replace(/^#\/?/, '')
    .split('/')[0];
}

export function resolveAtelierRoute(hash) {
  const route = parseAtelierRoute(hash);
  if (route.context === 'legacy') {
    return route.detail ? { old: route.old, detail: route.detail } : { old: route.old };
  }
  if (route.context === 'page') return { name: route.name };
  if (route.context === 'action') return { name: route.name, action: route.action };
  return { name: 'not-found' };
}

// Decide which entry owns a fresh load. Atelier owns every route it already
// serves from the root, including classic aliases such as #/ledger and #/add.
// Classic keeps only the registered fallback context: account callbacks and
// join returns, classic-only pages, and unknown or malformed fragments.
export function entryTarget({ hash = '', search = '', atNext = false } = {}) {
  const params = new URLSearchParams(search);
  const callback = params.has('github_error') || params.get('github') === 'linked';
  if (atNext) return { mode: 'atelier', stripGithub: false, stripHome: false };
  if (callback) return { mode: 'classic', reason: 'account-callback' };
  const route = parseAtelierRoute(hash);
  if (route.context === 'page' || route.context === 'action') {
    const home = String(hash || '') === '' || String(hash || '') === '#' || String(hash || '') === '#/' || ATELIER_HOME_HASHES.has(hash);
    return { mode: 'atelier', stripGithub: params.has('github'), stripHome: home };
  }
  if (route.context === 'legacy') return { mode: 'classic', reason: 'classic-route' };
  if (route.context === 'return') return { mode: 'classic', reason: 'account-return' };
  if (route.context === 'malformed') return { mode: 'classic', reason: 'malformed-route' };
  return { mode: 'classic', reason: 'unknown-route' };
}

// The classic account gate returns to Atelier after sign-in. Carry only a
// validated fragment so a reload or shared link lands on the route it named.
export function atelierAuthRedirect(hash = '') {
  return classicGateHref(safeReturnHash(hash));
}
