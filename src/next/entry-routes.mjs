import {
  ROUTES as CLASSIC_ROUTES,
  safeReturnHash,
  rememberAtelierReturn,
  takeAtelierReturn,
  githubSignInReturn,
} from '../shell/worlds.mjs';

export { safeReturnHash, rememberAtelierReturn, takeAtelierReturn, githubSignInReturn };

export const ATELIER_ALIASES = Object.freeze({
  journey: 'today',
  overview: 'today',
  ledger: 'flights',
  logbook: 'flights',
  add: 'capture',
  collections: 'hangar',
  research: 'explore',
  missions: 'explore',
  profile: 'passport',
});
export const ATELIER_ROUTE_NAMES = new Set([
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
export const ATELIER_OLD_ROUTES = new Set([
  'annual',
  'circle',
  'coverage',
  'knowledge',
  'billing',
  'detail',
  'verify',
]);
export const ATELIER_HOME_HASHES = new Set(['#/journey', '#/overview']);
const CLASSIC_ROUTE_NAMES = new Set([...Object.keys(CLASSIC_ROUTES), 'join']);
// Route names only Atelier owns. A shared root fragment for one of these used
// to be sent to classic.html, where it was an unknown route and silently
// landed on the classic overview.
export const ATELIER_ONLY_ROUTES = new Set(
  [...ATELIER_ROUTE_NAMES].filter((name) => !CLASSIC_ROUTE_NAMES.has(name)),
);

export function hashName(hash) {
  return String(hash || '')
    .replace(/^#\/?/, '')
    .split('/')[0];
}

export function resolveAtelierRoute(hash) {
  const raw = String(hash || '').replace(/^#\/?/, '');
  const first = raw.split('/')[0];
  if (ATELIER_OLD_ROUTES.has(first)) return { old: raw };
  const name = ATELIER_ALIASES[first] || first || 'today';
  return { name: ATELIER_ROUTE_NAMES.has(name) ? name : 'not-found' };
}

// Decide which entry owns a fresh load. Classic owns its historical fragments
// and account callbacks; Atelier owns the two home aliases and the route names
// that classic never had. Unknown root fragments keep the classic fallback.
export function entryTarget({ hash = '', search = '', atNext = false } = {}) {
  const params = new URLSearchParams(search);
  const callback = params.has('github_error') || params.get('github') === 'linked';
  if (atNext) return { mode: 'atelier', stripGithub: false, stripHome: false };
  if (callback) return { mode: 'classic', reason: 'account-callback' };
  const name = hashName(hash);
  if (!name || ATELIER_HOME_HASHES.has(hash)) {
    return { mode: 'atelier', stripGithub: params.has('github'), stripHome: true };
  }
  if (ATELIER_ONLY_ROUTES.has(name)) {
    return { mode: 'atelier', stripGithub: params.has('github'), stripHome: false };
  }
  return { mode: 'classic', reason: 'classic-or-unknown-route' };
}

// The classic account gate returns to Atelier after sign-in. Carry only a
// validated fragment so a reload or shared link lands on the route it named.
export function atelierAuthRedirect(hash = '') {
  const params = new URLSearchParams();
  params.set('return', 'atelier');
  const safe = safeReturnHash(hash);
  if (safe) params.set('returnHash', safe);
  return './classic.html?' + params.toString();
}
