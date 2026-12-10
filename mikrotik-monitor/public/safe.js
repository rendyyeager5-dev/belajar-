// safe.js — penangkap error global: kegagalan satu panel tidak mematikan seluruh aplikasi, dan HP tidak diam saja.
(function () {
  'use strict';
  var last = 0;
  function toast(msg) {
    if (Date.now() - last < 4000) return; last = Date.now();
    try {
      var el = document.getElementById('pulse-safe-toast');
      if (!el) {
        el = document.createElement('div'); el.id = 'pulse-safe-toast'; el.setAttribute('role', 'status');
        el.style.cssText = 'position:fixed;left:12px;right:12px;bottom:calc(84px + env(safe-area-inset-bottom,0px));z-index:9999;background:#1f2937;color:#fff;font:600 13px/1.4 system-ui,sans-serif;padding:11px 14px;border-radius:12px;box-shadow:0 10px 30px rgba(0,0,0,.35);transition:opacity .3s;max-width:520px;margin:0 auto';
        document.body.appendChild(el);
      }
      el.textContent = msg; el.style.opacity = '1';
      setTimeout(function () { el.style.opacity = '0'; }, 3500);
    } catch (e) { /* abaikan */ }
  }
  addEventListener('error', function (e) { if (e && e.message && !/ResizeObserver/.test(e.message)) { console.error('[pulse]', e.message); toast('Ada bagian yang gagal dimuat. Coba muat ulang halaman.'); } });
  addEventListener('unhandledrejection', function (e) {
    var r = e && e.reason, m = (r && r.message) || String(r || '');
    if (/Failed to fetch|NetworkError|Load failed/i.test(m)) toast('Koneksi ke server terputus. Periksa jaringan Anda.');
    else { console.error('[pulse]', m); toast('Terjadi kesalahan. Coba lagi.'); }
  });
})();
