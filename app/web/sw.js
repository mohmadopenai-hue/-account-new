// يحفظ ملفات الواجهة لتفتح دون اتصال. لا يحفظ /api. يعمل على localhost أو HTTPS فقط.
const CACHE = 'shop-ui-3';
const FILES = ['/', '/static/app.js', '/static/style.css'];
self.addEventListener('install', e => e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES)).then(() => self.skipWaiting())));
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', e => {
  const path = new URL(e.request.url).pathname;
  if (e.request.method !== 'GET' || !FILES.includes(path)) return;
  e.respondWith(fetch(e.request).then(res => {
    if (res.ok) { const copy = res.clone(); caches.open(CACHE).then(c => c.put(path, copy)); }
    return res;
  }).catch(() => caches.match(path)));
});
