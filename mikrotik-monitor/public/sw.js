// Service worker Pulse — hanya meng-cache "shell" aplikasi (HTML/CSS/JS/ikon)
// supaya bisa di-install sebagai PWA. Data API MikroTik/ACS TIDAK pernah
// di-cache karena harus selalu real-time.

const CACHE_NAME = 'pulse-shell-v72';
const SHELL_FILES = [
  '/',
  '/index.html',
  '/style.css',
  '/app.js',
  '/customers.css',
  '/customers.js',
  '/theme.css',
  '/mobile.js',
  '/safe.js',
  '/ui.js',
  '/ui.css',
  '/modules.js',
  '/modules.css',
  '/finance.js',
  '/finance.css',
  '/invoice.js',
  '/license-banner.js',
  '/invoice.css',
  '/appsettings.js',
  '/appsettings.css',
  '/catalog.js',
  '/catalog.css',
  '/paket',
  '/paket.html',
  '/paket.css',
  '/paket.js',
  '/acs.js',
  '/acs.css',
  '/olt.js',
  '/olt.css',
  '/ops.js',
  '/ops.css',
  '/desktop.css',
  '/manifest.json',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(SHELL_FILES))
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((names) =>
      Promise.all(names.filter((n) => n !== CACHE_NAME).map((n) => caches.delete(n)))
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);

  // Jangan pernah cache panggilan API - selalu ambil langsung dari network
  if (url.pathname.startsWith('/api/')) {
    return;
  }

  // Shell statis: network-first (supaya update file langsung terpakai), fallback ke cache saat offline
  event.respondWith(
    fetch(event.request).then((res) => {
      if (event.request.method === 'GET' && res && res.status === 200) {
        const resClone = res.clone();
        caches.open(CACHE_NAME).then((cache) => cache.put(event.request, resClone));
      }
      return res;
    }).catch(() => caches.match(event.request))
  );
});
