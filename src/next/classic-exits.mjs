// Temporary explicit registry for every remaining classic exit.
//
// Atelier must not add new classic references in HTML, href builders,
// redirects or service-worker fallbacks. Each exception is listed here with
// its action-ledger capability id, target classic route and retirement
// condition. The action-ledger ratchet fails on an unregistered reference or
// on an unused exception, so a feature pull request removes the exception it
// replaces instead of leaving it behind.
//
// No DOM, storage or environment access: pure data and href builders.

const EXITS = {
  'entry.classic-fallback': {
    target: '',
    page: 'overview',
    mode: 'classic-fallback',
    static: [
      { file: 'src/next.html', match: './classic.html', count: 1 },
      { file: 'src/sw.js', match: './classic.html', count: 3 },
    ],
    retirement: 'Remove when the classic fallback build and service-worker shell recovery are retired.',
  },
  'account.auth-gate': {
    target: '',
    page: 'overview',
    mode: 'return',
    retirement: 'Remove when Atelier serves its own account gate instead of redirecting to the classic gate.',
  },
  'legacy.journey': {
    target: 'journey',
    page: 'overview',
    mode: 'classic-fallback',
    static: [{ file: 'src/next.html', match: './classic.html#/journey', count: 1 }],
    retirement: 'Remove when Atelier provides the full workspace entry represented by this link.',
  },
  'page.verify': {
    target: 'verify',
    page: 'verify',
    mode: 'classic-fallback',
    oldRoute: 'verify',
    retirement: 'Remove when the verification workbench passes its Atelier replacement.',
  },
  'page.detail': {
    target: 'detail',
    page: 'detail',
    mode: 'classic-fallback',
    oldRoute: 'detail',
    detail: true,
    retirement: 'Remove when entity detail has an Atelier route that preserves kind and exact entity id.',
  },
  'page.annual': {
    target: 'annual',
    page: 'annual',
    mode: 'classic-fallback',
    oldRoute: 'annual',
    retirement: 'Remove when the annual recap passes its Atelier replacement.',
  },
  'page.circle': {
    target: 'circle',
    page: 'circle',
    mode: 'classic-fallback',
    oldRoute: 'circle',
    retirement: 'Remove when Circle membership and sharing pass their Atelier replacement.',
  },
  'page.coverage': {
    target: 'coverage',
    page: 'coverage',
    mode: 'classic-fallback',
    oldRoute: 'coverage',
    retirement: 'Remove when coverage and observation views pass their Atelier replacement.',
  },
  'page.knowledge': {
    target: 'knowledge',
    page: 'knowledge',
    mode: 'classic-fallback',
    oldRoute: 'knowledge',
    retirement: 'Remove when the knowledge library passes its Atelier replacement.',
  },
  'page.billing': {
    target: 'billing',
    page: 'billing',
    mode: 'classic-fallback',
    oldRoute: 'billing',
    retirement: 'Remove when usage and billing views pass their Atelier replacement.',
  },
  'settings.account': {
    target: 'settings',
    page: 'settings',
    mode: 'classic-fallback',
    retirement: 'Remove when account management and workspace administration pass their Atelier replacement.',
  },
  'settings.device-tokens': {
    target: 'settings',
    page: 'settings',
    mode: 'classic-fallback',
    retirement: 'Remove when sync packages, conflicts and device tokens pass their Atelier replacement.',
  },
  'ledger.editing': {
    target: 'ledger',
    page: 'ledger',
    mode: 'classic-fallback',
    retirement: 'Remove when flight editing and attachments pass their Atelier replacement.',
  },
  'ledger.import': {
    target: 'ledger',
    page: 'ledger',
    mode: 'classic-fallback',
    retirement: 'Remove when import, backup and manual editing pass their Atelier replacement.',
  },
  'ledger.approval': {
    target: 'ledger',
    page: 'ledger',
    mode: 'classic-fallback',
    retirement: 'Remove when full change-set approval passes its Atelier replacement.',
  },
  'collections.catalogue': {
    target: 'collections',
    page: 'collections',
    mode: 'classic-fallback',
    retirement: 'Remove when the full catalogue and asset provenance pass their Atelier replacement.',
  },
  'collections.wishes': {
    target: 'collections',
    page: 'collections',
    mode: 'classic-fallback',
    retirement: 'Remove when wishlist management passes its Atelier replacement.',
  },
  'research.planner': {
    target: 'research',
    page: 'research',
    mode: 'classic-fallback',
    retirement: 'Remove when research planning passes its Atelier replacement.',
  },
  'atlas.filters': {
    target: 'atlas',
    page: 'atlas',
    mode: 'classic-fallback',
    retirement: 'Remove when map filters and observation layers pass their Atelier replacement.',
  },
  'profile.publication': {
    target: 'profile',
    page: 'profile',
    mode: 'classic-fallback',
    retirement: 'Remove when public profile publication and revocation pass their Atelier replacement.',
  },
};

export const CLASSIC_EXITS = Object.freeze(
  Object.fromEntries(
    Object.entries(EXITS).map(([id, value]) => [
      id,
      Object.freeze({
        id,
        ...value,
        static: value.static ? Object.freeze(value.static.map((use) => Object.freeze(use))) : Object.freeze([]),
      }),
    ]),
  ),
);

const OLD_ROUTE_EXITS = Object.freeze({
  verify: 'page.verify',
  detail: 'page.detail',
  annual: 'page.annual',
  circle: 'page.circle',
  coverage: 'page.coverage',
  knowledge: 'page.knowledge',
  billing: 'page.billing',
});

const DETAIL_KINDS = new Set(['aircraft', 'airline', 'airport']);
const SAFE_PATH = /^[A-Za-z0-9._~!$&'()*+,;=:@%/=-]+(?:\/[A-Za-z0-9._~!$&'()*+,;=:@%/=-]+)*$/;

function entry(id) {
  const found = Object.hasOwn(CLASSIC_EXITS, id) ? CLASSIC_EXITS[id] : null;
  if (!found) throw new Error(`Unregistered classic exit: ${id}`);
  return found;
}

function classicUrl(entryRecord, suffix = '') {
  if (!entryRecord.target) return './classic.html' + suffix;
  return './classic.html#/' + entryRecord.target + suffix;
}

export function classicExitHref(id) {
  return classicUrl(entry(id));
}

export function classicFallbackHref(search = '', hash = '') {
  entry('entry.classic-fallback');
  const query = String(search || '');
  const fragment = String(hash || '');
  return './classic.html' + (query.startsWith('?') ? query : '') + (fragment.startsWith('#') ? fragment : '');
}

export function classicGateHref(returnHash = '') {
  entry('account.auth-gate');
  const safe = String(returnHash || '');
  return './classic.html?return=atelier' + (safe ? '&returnHash=' + encodeURIComponent(safe) : '');
}

function decodeClassicSegment(raw) {
  let decoded;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    throw new Error(`Malformed classic detail id: ${raw}`);
  }
  if (!decoded || decoded === '.' || decoded === '..' || /[\/\\\u0000-\u001f\u007f]/.test(decoded)) {
    throw new Error(`Unsafe classic detail id: ${raw}`);
  }
  return decoded;
}

export function classicDetailHref(kind, id) {
  const record = entry('page.detail');
  const value = String(id || '');
  if (!DETAIL_KINDS.has(kind) || !value) {
    throw new Error(`Unsafe classic detail target: ${kind}/${value}`);
  }
  return classicUrl(record, '/' + kind + '/' + encodeURIComponent(decodeClassicSegment(value)));
}

export function classicOldHref(oldRoute) {
  const raw = String(oldRoute || '');
  if (!raw || /[\\\u0000-\u001f\u007f]/.test(raw)) throw new Error(`Unsafe classic old route: ${raw}`);
  if (/%[0-9A-Fa-f]{2}/.test(raw) && /%(?:2f|5c)/i.test(raw)) {
    throw new Error(`Encoded separator in classic old route: ${raw}`);
  }
  const parts = raw.split('/');
  const first = parts[0];
  if (first === 'detail') {
    const record = entry('page.detail');
    if (parts.length === 1) return classicUrl(record);
    if (parts.length !== 3 || !DETAIL_KINDS.has(parts[1])) {
      throw new Error(`Unsafe classic detail route: ${raw}`);
    }
    return classicDetailHref(parts[1], parts[2]);
  }
  const id = Object.hasOwn(OLD_ROUTE_EXITS, first) ? OLD_ROUTE_EXITS[first] : '';
  if (!id || parts.length !== 1 || !Object.hasOwn(CLASSIC_EXITS[id], 'oldRoute')) {
    throw new Error(`Unregistered classic old route: ${raw}`);
  }
  return classicUrl(entry(id));
}

export function oldRouteExitIds() {
  return [...new Set(Object.values(OLD_ROUTE_EXITS))];
}

export function classicExitFallbackUrls() {
  return Object.values(CLASSIC_EXITS)
    .filter((item) => item.static.length)
    .flatMap((item) => item.static.map((use) => ({ ...use, id: item.id })));
}

export function isSafeClassicPath(path) {
  return SAFE_PATH.test(String(path || ''));
}
