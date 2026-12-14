const shellCache = 'pump-shell-0935';
const shell = ['./', './index.html', './style.css?v=0935', './municipalities.js?v=0935', './terrain.js?v=0935', './app.js?v=0935', './manifest.webmanifest', './icon-192.png', './icon-512.png'];

self.addEventListener('install', event => {
  event.waitUntil(caches.open(shellCache).then(cache => cache.addAll(shell)));
});
self.addEventListener('activate', event => {
  event.waitUntil(Promise.all([
    caches.keys().then(keys => Promise.all(keys.filter(key => key.startsWith('pump-shell-') && key !== shellCache).map(key => caches.delete(key)))),
    self.clients.claim()
  ]));
});
self.addEventListener('fetch', event => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin) return;
  if (request.mode === 'navigate') {
    event.respondWith(fetch(request).catch(() => caches.open(shellCache).then(cache => cache.match('./'))));
  } else if (shell.some(path => new URL(path, self.registration.scope).href === url.href)) {
    event.respondWith(caches.open(shellCache).then(async cache => await cache.match(request) || fetch(request)));
  }
});
