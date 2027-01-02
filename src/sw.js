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
const VERSION = 'aerion-shell-v105';

const SHELL = [
  './',
  './index.html',
  './archive-mode.mjs',
  './archive-write.mjs',
  './agent-result.mjs',
  './artefacts.mjs',
  './attachment-save.mjs',
  './annual.mjs',
  './changes.mjs',
  './core.mjs',
  './domain/assets.mjs',
  './domain/archive-audit.mjs',
  './domain/catalogue.mjs',
  './domain/collection.mjs',
  './domain/copy.mjs',
  './domain/freshness.mjs',
  './domain/geo.mjs',
  './domain/library.mjs',
  './domain/registry.mjs',
  './domain/report.mjs',
  './domain/semantics.mjs',
  './domain/suggestions.mjs',
  './domain/wishes.mjs',
  './freshness-data.mjs',
  './i18n.mjs',
  './import.mjs',
  './ingest.mjs',
  './offline.mjs',
  './profile.mjs',
  './profile-schema.mjs',
  './passport-crypto.mjs',
  './passport-view.mjs',
  './schema.mjs',
  './schema-data.mjs',
  './share-card.mjs',
  './sentinel-panel.mjs',
  './shell/entity-combobox.mjs',
  './shell/return-links.mjs',
  './storage.mjs',
  './support.mjs',
  './taxonomy.mjs',
  './taxonomy-data.mjs',
  './workspace-api.mjs',
  './zip.mjs',
  './domain/memory.mjs',
  './domain/dimensions.mjs',
  './domain/temporal.mjs',
  './temporal-data.mjs',
  './discovery.mjs',
  './icons.mjs',
  './next.html',
  './next/shell.css',
  './next/lounge.css',
  './next/main.mjs',
  './capture-limits.mjs',
  './capture-file.mjs',
  './lifecycle-data.mjs',
  './next/account-gate.mjs',
  './next/gate.css',
  './next/workspace-tools.mjs',
  './next/memory.mjs',
  './next/verification.mjs',
  './next/dated-review.mjs',
  './next/flight-alerts.mjs',
  './next/journey-review.mjs',
  './next/flight-drafts.mjs',
  './verification-workbench.mjs',
  './next/settings.mjs',
  './next/settings.css',
  './next/passport.mjs',
  './next/circle-passport.mjs',
  './next/airframe.mjs',
  './next/annual.mjs',
  './next/boarding-pass.mjs',
  './next/boarding-pass-ui.mjs',
  './next/capture-preview.mjs',
  './next/inbox-plan.mjs',
  './next/travel-inbox.mjs',
  './next/controller.mjs',
  './next/flight-number.mjs',
  './next/flight-lookup.mjs',
  './next/flight-editor.mjs',
  './next/editor-search.mjs',
  './next/archive-tools.mjs',
  './next/device-files.mjs',
  './next/flight-files.mjs',
  './next/trip-postcard.mjs',
  './next/trip-timeline.mjs',
  './next/flight-calendar.mjs',
  './next/decisions.mjs',
  './next/dictation.mjs',
  './next/earth.mjs',
  './next/entry-routes.mjs',
  './next/experience.mjs',
  './next/exhibit-detail.mjs',
  './next/globe.mjs',
  './next/lounge.mjs',
  './next/messages.mjs',
  './next/next-flight.mjs',
  './next/preferences.mjs',
  './next/production-domain.mjs',
  './next/recorder.mjs',
  './next/research.mjs',
  './next/research-plan.mjs',
  './next/route-planner.mjs',
  './next/route-history.mjs',
  './next/selection.mjs',
  './next/day.webp',
  './next/night.webp',
  './next/lounge.webp',
  './next/earth.webp',
  './next/art/airline.webp',
  './next/art/aircraft.webp',
  './next/art/airport.webp',
  './next/art/cabin.webp',
  './data/airports.json',
  './data/airports.retired.json',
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
  pathname.endsWith('/direct-history.json') ||
  pathname === '/readyz' ||
  pathname === '/profile.json' ||
  pathname === '/passport.json';

// The operator console is not part of the shell and is never stored: a copy in
// a browser cache would outlive the operator's session.
//
// Atelier's own code, styles and static scenes are public shell assets, so they
// are cached like the classic shell: that lets the same recovery mode load when
// the node is unreachable. Private API responses stay network-only above, and a
// shared workspace's archive is never written to browser storage at all.
const NEVER_CACHED = pathname =>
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
const PASTE_BOX = /(<textarea id="incoming-share"[^>]*>)/;

async function shareResponse(request) {
  let words = '';
  try { words = sharedWords(await request.formData()); } catch { words = ''; }
  let shell;
  try { shell = await fetch('./next.html', {cache: 'no-store'}); } catch { shell = null; }
  if (!shell || !shell.ok) shell = await caches.match('./next.html');
  if (!shell?.ok) return new Response('Aerion 离线且没有可用缓存。请恢复连接后重新载入。', {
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
        if (request.mode === 'navigate' && (url.pathname === '/classic.html' || ['/', '/index.html', '/next.html'].includes(url.pathname))) {
          const shellEntry = url.pathname === '/next.html' ? './next.html' : './index.html';
          const nextShell = (await caches.match(shellEntry)) || (await caches.match('./index.html'));
          if (nextShell) return nextShell;
        }
        const cached = await caches.match(request);
        if (cached) return cached;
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
    const resolved = await (cached || network);
    // Offline and uncached must still resolve to a Response: WebKit turns an
    // undefined respondWith value into page errors instead of a network error.
    // The code branch above answers the same state with a 503, so data does too.
    return resolved || new Response('Aerion 离线且没有可用缓存。请恢复连接后重新载入。', {
      status: 503,
      headers: {'Content-Type': 'text/plain; charset=utf-8'},
    });
  })());
});

// Self-hosted Web Push: the node encrypts and signs each payload itself and
// posts it straight to the browser's push endpoint. The worker only displays
// the payload it received; it never calls a third-party service. A tap opens
// a same-origin relative route from the payload, never an external URL.
self.addEventListener('push', event => {
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch {
    payload = {};
  }
  const title = typeof payload.title === 'string' && payload.title ? payload.title : 'Aerion 关注通知';
  const body = typeof payload.body === 'string' ? payload.body : '';
  const tag = typeof payload.tag === 'string' && payload.tag ? payload.tag : undefined;
  const options = {body, data: {url: payload.url || '/#/settings'}, icon: './brand/icon-192.png', badge: './brand/icon-192.png'};
  if (tag) options.tag = tag;
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const target = '/#/settings';
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({type: 'window', includeUncontrolled: true});
    for (const client of windows) {
      if ('focus' in client) {
        await client.focus();
        if ('navigate' in client) await client.navigate(target).catch(() => {});
        return;
      }
    }
    if (self.clients.openWindow) await self.clients.openWindow(target);
  })());
});
