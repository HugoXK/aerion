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
const VERSION = 'aerion-shell-v28';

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
  './artefacts.mjs',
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
  './domain/dimensions.mjs',
  './domain/experience.mjs',
  './domain/freshness.mjs',
  './domain/geo.mjs',
  './domain/library.mjs',
  './domain/memory.mjs',
  './domain/temporal.mjs',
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
  './report.mjs',
  './schema.mjs',
  './schema-data.mjs',
  './session-gate.mjs',
  './share-card.mjs',
  './sentinel-panel.mjs',
  './shell/command-palette.mjs',
  './shell/dom.mjs',
  './shell/entity-combobox.mjs',
  './shell/nav.mjs',
  './shell/worlds.mjs',
  './storage.mjs',
  './support.mjs',
  './taxonomy.mjs',
  './taxonomy-data.mjs',
  './temporal-data.mjs',
  './theme.mjs',
  './verification-workbench.mjs',
  './verify.mjs',
  './workspace-api.mjs',
  './workspace.mjs',
  './zip.mjs',
  './memory-panel.mjs',
  './goal-planner.mjs',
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

self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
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
  const raw = event.notification.data?.url;
  const target = typeof raw === 'string' && raw.startsWith('/') && !raw.startsWith('//') ? raw : '/#/settings';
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
