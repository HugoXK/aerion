// Aerion app shell service worker.
//
// Goals, in order:
//   1. A first paint that works when the node is unreachable.
//   2. Never cache an authenticated API response.
//   3. Never silently serve stale code: HTML, CSS and modules are
//      network-first with a cache fallback, data snapshots are
//      stale-while-revalidate.
//
// Bump VERSION whenever the shipped shell changes. The old cache is removed
// on activate, so a deploy cannot leave two generations behind.
const VERSION = 'aerion-shell-v25';

const SHELL = [
  './',
  './index.html',
  './style.css',
  './editions.css',
  './chart-preview.svg',
  './journal-preview.svg',
  './museum-preview.svg',
  './theme-boot.js',
  './tokens.css',
  './app.mjs',
  './agent-result.mjs',
  './annual.mjs',
  './atlas.mjs',
  './changes.mjs',
  './core.mjs',
  './discovery.mjs',
  './domain/assets.mjs',
  './domain/archive-audit.mjs',
  './domain/catalogue.mjs',
  './domain/collection.mjs',
  './domain/copy.mjs',
  './domain/experience.mjs',
  './domain/freshness.mjs',
  './domain/geo.mjs',
  './domain/library.mjs',
  './domain/registry.mjs',
  './domain/report.mjs',
  './domain/semantics.mjs',
  './domain/suggestions.mjs',
  './domain/wishes.mjs',
  './explore.mjs',
  './first-run.mjs',
  './freshness-data.mjs',
  './hangar.mjs',
  './i18n.mjs',
  './import.mjs',
  './ingest.mjs',
  './mission.mjs',
  './motion.mjs',
  './offline.mjs',
  './profile.mjs',
  './profile-schema.mjs',
  './quick.mjs',
  './report.mjs',
  './schema.mjs',
  './schema-data.mjs',
  './session-gate.mjs',
  './share-card.mjs',
  './shell/command-palette.mjs',
  './shell/dom.mjs',
  './shell/entity-combobox.mjs',
  './shell/nav.mjs',
  './shell/worlds.mjs',
  './storage.mjs',
  './support.mjs',
  './taxonomy.mjs',
  './taxonomy-data.mjs',
  './theme.mjs',
  './verification-workbench.mjs',
  './verify.mjs',
  './workspace-api.mjs',
  './workspace.mjs',
  './data/airports.json',
  './data/airports.metadata.json',
  './data/catalogue/airlines.json',
  './data/world.json',
  './manifest.webmanifest',
  './brand/favicon.svg',
  './brand/icon-192.png',
  './brand/icon-512.png',
  './brand/logo.svg',
  './brand/logo-inverse.svg',
];

// Authenticated or live state must always come from the node. A cached copy of
// /api/state would outlive the session and leak one workspace into another.
// The published profile and passport are signed and revocable, so they are
// network-only too: a cached copy would keep showing a document the traveller
// has withdrawn or the operator has suspended.
const NETWORK_ONLY = pathname =>
  pathname.startsWith('/api/') ||
  pathname === '/healthz' ||
  pathname === '/readyz' ||
  pathname === '/profile.json' ||
  pathname === '/passport.json';

// The operator console is not part of the shell and is never stored: a copy in
// a browser cache would outlive the operator's session.
const NEVER_CACHED = pathname =>
  pathname === '/next.html' || pathname.startsWith('/next/') ||
  pathname === '/admin.html' ||
  pathname === '/admin.mjs' ||
  pathname === '/admin.css';

const CODE = pathname =>
  pathname === '/' ||
  /\.(?:html|css|m?js|webmanifest)$/.test(pathname);

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(VERSION);
    // allSettled keeps one missing optional asset from blocking install.
    await Promise.allSettled(SHELL.map(url => cache.add(new Request(url, {cache: 'reload'}))));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter(key => key !== VERSION).map(key => caches.delete(key)));
    await self.clients.claim();
  })());
});

async function put(request, response) {
  if (!response || !response.ok) return;
  const cache = await caches.open(VERSION);
  await cache.put(request, response.clone());
}

// A Web Share Target hands this app the words another app shared. The POST is
// answered here, on the device: the words never reach the node, the answer is
// `no-store`, and nothing is written to a cache. The shell comes from the
// network when there is one and from the shell cache when there is not, as
// every other document does.
const SHARE_LIMIT = 20000;
const escaped = value => String(value).replace(/[&<>]/g, character => ({'&': '&amp;', '<': '&lt;', '>': '&gt;'})[character]);
const sharedWords = form => Array.from(['title', 'text', 'url']
  .map(name => String(form.get(name) || '').trim()).filter(Boolean).join('\n')).slice(0, SHARE_LIMIT).join('');
const PASTE_BOX = /(<textarea id="ingest-text"[^>]*>)/;

async function shareResponse(request) {
  let words = '';
  try { words = sharedWords(await request.formData()); } catch { words = ''; }
  let shell;
  try { shell = await fetch('./index.html', {cache: 'no-store'}); } catch { shell = null; }
  if (!shell || !shell.ok) shell = await caches.match('./index.html');
  if (!shell) return new Response('Aerion 离线且没有可用缓存。请恢复连接后重新载入。', {
    status: 503,
    headers: {'Content-Type': 'text/plain; charset=utf-8'},
  });
  const html = await shell.text();
  const headers = {'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store'};
  const policy = shell.headers.get('Content-Security-Policy');
  if (policy) headers['Content-Security-Policy'] = policy;
  // Without a word, or without the paste box in the shell, the page is told so
  // rather than losing the words quietly. A function replacement keeps a `$` in
  // the words a dollar sign.
  const document = !words ? html
    : PASTE_BOX.test(html) ? html.replace(PASTE_BOX, match => match + escaped(words))
      : html.replace(/<html\b/, match => match + ' data-share="lost"');
  return new Response(document, {status: 200, headers});
}

self.addEventListener('fetch', event => {
  const request = event.request;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (request.method === 'POST' && url.pathname === '/share') {
    event.respondWith(shareResponse(request));
    return;
  }
  if (request.method !== 'GET') return;
  if (NETWORK_ONLY(url.pathname) || NEVER_CACHED(url.pathname)) return;

  if (request.mode === 'navigate' || CODE(url.pathname)) {
    event.respondWith((async () => {
      try {
        const response = await fetch(request);
        if (response.ok) await put(request, response);
        return response;
      } catch {
        const cached = await caches.match(request);
        if (cached) return cached;
        const shell = await caches.match('./index.html');
        if (shell) return shell;
        return new Response('Aerion 离线且没有可用缓存。请恢复连接后重新载入。', {
          status: 503,
          headers: {'Content-Type': 'text/plain; charset=utf-8'},
        });
      }
    })());
    return;
  }

  event.respondWith((async () => {
    const cached = await caches.match(request);
    const network = fetch(request).then(response => {
      if (response.ok) put(request, response);
      return response;
    }).catch(() => cached);
    return cached || network;
  })());
});
