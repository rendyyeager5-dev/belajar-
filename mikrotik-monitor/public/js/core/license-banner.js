// license-banner.js — banner status langganan SaaS di dashboard Pulse.
// Tampil hanya bila LICENSE_REQUIRED=true dan: sisa ≤7 hari, masa tenggang (grace), atau terkunci.
(function () {
  'use strict';
  var BAR_ID = 'pulse-license-bar';
  var timer = null;

  function ymd() { return new Date().toISOString().slice(0, 10); }
  function dismissKey(l) { return 'pulse-lic-dismiss:' + l.state + ':' + ymd(); }
  function isDismissed(l) { try { return sessionStorage.getItem(dismissKey(l)) === '1'; } catch (e) { return false; } }
  function setDismissed(l) { try { sessionStorage.setItem(dismissKey(l), '1'); } catch (e) { /* abaikan */ } }

  function clear() {
    var el = document.getElementById(BAR_ID);
    if (el) el.remove();
    if (document.body) document.body.style.paddingTop = '';
  }

  function message(l) {
    if (l.state === 'locked') return (l.reason || 'Langganan tidak aktif.') + ' Mode baca-saja aktif: perubahan, auto-isolir, auto-invoice, pengingat, dan alarm dihentikan.';
    if (l.state === 'grace') return 'Masa langganan paket ' + (l.plan || '') + ' sudah habis. Masa tenggang berakhir ' + (l.graceDays || 7) + ' hari setelah tanggal jatuh tempo. Segera perpanjang agar tidak terkunci.';
    var d = Math.max(0, l.daysLeft | 0);
    return 'Langganan paket ' + (l.plan || '') + ' berakhir ' + (d <= 0 ? 'hari ini' : 'dalam ' + d + ' hari') + '. Silakan perpanjang.';
  }

  function render(l) {
    var show = l && l.mode === 'on' && (l.state !== 'active' || (typeof l.daysLeft === 'number' && l.daysLeft <= 7));
    if (!show || (l.state !== 'locked' && isDismissed(l))) { clear(); return; }
    var el = document.getElementById(BAR_ID);
    if (!el) {
      el = document.createElement('div');
      el.id = BAR_ID;
      el.setAttribute('role', 'alert');
      el.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:65;display:flex;align-items:center;gap:10px;' +
        'padding:7px 12px;padding-top:calc(7px + env(safe-area-inset-top,0px));font:600 13px/1.35 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#fff;';
      var txt = document.createElement('span');
      txt.className = 'pl-txt';
      txt.style.cssText = 'flex:1;min-width:0;';
      el.appendChild(txt);
      var x = document.createElement('button');
      x.type = 'button'; x.className = 'pl-x'; x.setAttribute('aria-label', 'Tutup');
      x.textContent = '\u00d7';
      x.style.cssText = 'background:transparent;border:0;color:#fff;font-size:20px;line-height:1;cursor:pointer;padding:0 4px;';
      x.addEventListener('click', function () { setDismissed(l); clear(); });
      el.appendChild(x);
      document.body.appendChild(el);
    }
    el.style.background = l.state === 'locked' ? '#b91c1c' : (l.state === 'grace' ? '#c2410c' : '#a16207');
    el.querySelector('.pl-txt').textContent = message(l);
    el.querySelector('.pl-x').style.display = l.state === 'locked' ? 'none' : '';
    document.body.style.paddingTop = el.offsetHeight + 'px';
  }

  function load() {
    fetch('/api/license', { credentials: 'same-origin', cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (j) { if (j && j.ok) render(j); else clear(); })
      .catch(function () { /* jaringan putus: biarkan tampilan terakhir */ });
  }

  function start() {
    load();
    if (!timer) timer = setInterval(load, 10 * 60 * 1000);
    // saat login selesai halaman biasanya tidak reload; cek ulang saat tab kembali aktif
    document.addEventListener('visibilitychange', function () { if (!document.hidden) load(); });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
