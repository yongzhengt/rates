// Keeps the app opening when you're offline. Other apps on this github.io address share the cache storage,
// so everything here stays inside caches whose name starts with "fx-".
const CACHE = 'fx-v1';
const SHELL = ['./', 'app.js', 'styles.css', 'manifest.webmanifest', 'icons/icon-180.png', 'icons/icon-192.png', 'icons/icon-512.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)));
  self.skipWaiting();
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k.startsWith('fx-') && k !== CACHE).map(k => caches.delete(k)))));
  self.clients.claim();
});

// Network first, so a new version shows up at once. Every answer is saved again, because the money app can delete this cache.
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET' || new URL(e.request.url).origin !== location.origin) return;
  e.respondWith(
    // no-cache: GitHub Pages lets phones reuse files for 10 minutes, which mixes old and new ones.
    fetch(e.request.url, { cache: 'no-cache' })
      .then(res => {
        if (res.ok) {
          const copy = res.clone();
          e.waitUntil(caches.open(CACHE).then(c => c.put(e.request, copy)));
        }
        return res;
      })
      .catch(() => caches.open(CACHE).then(c => c.match(e.request)).then(r => r || Response.error()))
  );
});
