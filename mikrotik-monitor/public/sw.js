// Service worker Pulse — hanya meng-cache "shell" aplikasi (HTML/CSS/JS/ikon)
// supaya bisa di-install sebagai PWA. Data API MikroTik/ACS TIDAK pernah
// di-cache karena harus selalu real-time.

const CACHE_NAME = 'pulse-shell-v81';
const SHELL_FILES = [
  '/',
  '/index.html',
  '/css/style.css',
  '/js/core/app.js',
  '/js/core/dialog.js',
  '/css/dialog.css',
  '/css/customers.css',
  '/js/pelanggan/customers.js',
  '/css/theme.css',
  '/js/core/mobile.js',
  '/js/core/safe.js',
  '/js/core/ui.js',
  '/css/ui.css',
  '/js/pengaturan/modules.js',
  '/css/modules.css',
  '/js/keuangan/finance.js',
  '/css/finance.css',
  '/js/keuangan/invoice.js',
  '/js/core/license-banner.js',
  '/css/invoice.css',
  '/js/pengaturan/appsettings.js',
  '/css/appsettings.css',
  '/js/pelanggan/catalog.js',
  '/css/catalog.css',
  '/paket',
  '/paket.html',
  '/css/paket.css',
  '/js/paket/paket.js',
  '/js/jaringan/acs.js',
  '/css/acs.css',
  '/js/jaringan/olt.js',
  '/css/olt.css',
  '/js/jaringan/ops.js',
  '/css/ops.css',
  '/css/desktop.css',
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
