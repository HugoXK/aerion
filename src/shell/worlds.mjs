// The six worlds of Aerion.
//
// A world is a navigation and surface concept. The internal page keys never
// change, so every hash, DOM id and gate written against the 2.x shell keeps
// working: a world is reached through an alias, never a redirect. This module
// is pure data and pure functions — no DOM — so the routing rules can be
// unit-tested in Node.

export const WORLDS = Object.freeze([
  Object.freeze({ id: 'journey', label: '旅程', labelEn: 'Journey', surface: 'flight-deck', home: 'overview', pages: ['overview'], mobile: true }),
  Object.freeze({ id: 'atlas', label: '地图', labelEn: 'Atlas', surface: 'navigation', home: 'atlas', pages: ['atlas'], mobile: true }),
  Object.freeze({ id: 'logbook', label: '档案', labelEn: 'Logbook', surface: 'archive', home: 'ledger', pages: ['ledger', 'verify'], mobile: true }),
  Object.freeze({ id: 'hangar', label: '机库', labelEn: 'Hangar', surface: 'hangar', home: 'collections', pages: ['collections', 'detail'], mobile: true }),
  Object.freeze({ id: 'explore', label: '探索', labelEn: 'Explore', surface: 'flight-deck', home: 'research', pages: ['research'], mobile: false }),
  Object.freeze({ id: 'passport', label: '护照', labelEn: 'Passport', surface: 'passport', home: 'profile', pages: ['profile', 'annual', 'circle'], mobile: true })
]);

// Coverage, knowledge, billing and settings are infrastructure. They are not a
// world: they live behind the account menu on the Utility surface.
export const ACCOUNT = Object.freeze({
  id: 'account', label: '账户', labelEn: 'Account', surface: 'utility', home: null,
  pages: ['coverage', 'knowledge', 'billing', 'settings'], mobile: false
});

export const PAGE_LABELS = Object.freeze({
  overview: '飞行桌面', atlas: '航空地图', ledger: '飞行档案', collections: '航空图鉴', coverage: '数据覆盖',
  research: '探索工作台', profile: '航空主页', annual: '年度回顾', settings: '数据与设置', knowledge: '航空知识',
  circle: '航空圈子', billing: '用量与结算', detail: '图鉴详情', verify: '核验工作台'
});

// Short labels for a world's sub-tabs. A sub-tab names the page inside the
// world, so it is shorter than the page title.
export const SUBTABS = Object.freeze({ profile: '主页', annual: '年度', circle: '圈子', verify: '核验工作台' });

export const FLIGHT_STATUS_LABELS = Object.freeze({ flown: '已飞', scheduled: '计划', cancelled: '取消', diverted: '备降', unknown: '待确认' });

export const DEFAULT_PAGE = 'overview';

// Hash segment to internal page. The first entry of a world is its canonical
// route; every pre-3.0 route is kept as an alias of the same page.
export const ROUTES = Object.freeze({
  journey: 'overview', overview: 'overview',
  atlas: 'atlas',
  logbook: 'ledger', ledger: 'ledger', add: 'ledger', verify: 'verify',
  hangar: 'collections', collections: 'collections', detail: 'detail',
  explore: 'research', research: 'research', missions: 'research',
  passport: 'profile', profile: 'profile', annual: 'annual', circle: 'circle',
  coverage: 'coverage', knowledge: 'knowledge', billing: 'billing', settings: 'settings'
});

const BY_PAGE = new Map();
for (const world of [...WORLDS, ACCOUNT]) for (const page of world.pages) BY_PAGE.set(page, world);

export const worldOf = page => BY_PAGE.get(page) || WORLDS[0];
export const worldById = id => [...WORLDS, ACCOUNT].find(world => world.id === id) || null;
export const MOBILE_WORLDS = Object.freeze(WORLDS.filter(world => world.mobile));
export const worldHref = world => '#/' + world.id;

// The canonical link for a page: the world route for its home page, the page's
// own alias for a sub-page. A detail page keeps its `#/detail/<kind>/<code>`
// shape and is addressed by the caller.
export function pageHref(page) {
  const world = worldOf(page);
  return world.home === page ? worldHref(world) : '#/' + page;
}

export function resolveRoute(hash) {
  const raw = String(hash || '').replace(/^#\/?/, '');
  const [name = '', kind = '', code = ''] = raw.split('/');
  const inRoutes = Object.hasOwn(ROUTES, name);
  // An empty hash is the default route, not a missing page: only a name that is
  // neither empty nor in ROUTES is unknown.
  const known = name === '' || inRoutes;
  const page = inRoutes ? ROUTES[name] : DEFAULT_PAGE;
  let decoded = code;
  try { decoded = decodeURIComponent(code); } catch { decoded = code; }
  return { page, world: worldOf(page), kind, code: decoded, known };
}

export function subtabsFor(page) {
  const world = worldOf(page);
  const tabs = world.pages.filter(item => item !== 'detail');
  // The account area has four pages but no sub-tab strip: its links live in
  // the account menu.
  if (world === ACCOUNT || tabs.length < 2) return [];
  return tabs.map(item => ({ page: item, label: SUBTABS[item] || PAGE_LABELS[item], href: pageHref(item) }));
}

// An Atelier sign-in starts on the classic account gate (which stays reachable
// without the Atelier modules) and returns to the route the traveller asked
// for. Only a same-document fragment is carried across; anything else falls
// back to the Atelier home rather than inventing a path.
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

// Shared route-segment validation. It lives in the cached shell module because
// the classic account gate and the Atelier entry parser both validate join and
// return fragments, and classic offline boot cannot load the network-only
// /next/ modules.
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
export function takeAtelierReturnHash(storage) {
  let raw = '';
  try {
    raw = storage.getItem(ATELIER_RETURN_KEY) || '';
    storage.removeItem(ATELIER_RETURN_KEY);
  } catch { /* storage may be unavailable; fall back to the Atelier home */ }
  return safeReturnHash(raw);
}
export function takeAtelierReturn(storage) {
  const hash = takeAtelierReturnHash(storage);
  return hash ? './next.html' + hash : '';
}
export function githubSignInReturn(search) {
  const status = new URLSearchParams(search).get('github');
  return status === 'signed_in' || status === 'created';
}
