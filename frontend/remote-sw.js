// Minimal Service Worker solely to enable Android PWA standalone installation.
// Security invariant: NEVER caches API responses, HTML pages, WebSockets, or credentials.

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.map((key) => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  // Bypass all API, pairing, WebSocket, and cross-origin requests directly to network.
  if (
    url.origin !== self.location.origin ||
    url.pathname.startsWith('/remote/') ||
    url.pathname.startsWith('/api/')
  ) {
    return;
  }
  // Network-only passthrough: keeps Android installability valid with zero private caching.
  event.respondWith(
    fetch(request).catch(
      () => new Response('Sin conexión con AsteroIDE escritorio', {
        status: 503,
        headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
      })
    )
  );
});
