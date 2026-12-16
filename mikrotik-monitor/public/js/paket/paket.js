// Halaman publik /paket — daftar paket internet (harga dari katalog admin)
// dan pendaftaran langsung ke PSB. Tanpa login.
(function () {
  'use strict';
  var $ = function (s, r) { return (r || document).querySelector(s); };
  var $$ = function (s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); };
  var state = { regions: [], filter: '', packages: [], slug: '' };

  function slugify(v) {
    return String(v || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  }
  function pathSlug() {
    var m = /^\/([a-z0-9-]+)\/paket\/?$/i.exec(location.pathname || '');
    return m ? m[1].toLowerCase() : '';
  }

  function esc(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function rp(n) { return 'Rp ' + Number(n || 0).toLocaleString('id-ID'); }
  function digits(v) { return String(v == null ? '' : v).replace(/\D/g, ''); }
  var UNIT = { k: 1e3, M: 1e6, G: 1e9 };
  function mbps(sp) {
    if (!sp || !sp.v || !UNIT[sp.u]) return 0;
    return (Number(sp.v) * UNIT[sp.u]) / 1e6;
  }
  function speedText(sp) {
    if (!sp || !sp.v || !UNIT[sp.u]) return '';
    var bps = Number(sp.v) * UNIT[sp.u];
    if (bps < 1e6) {
      var k = Math.round((bps / 1e3) * 10) / 10;
      return String(k).replace('.', ',') + ' Kbps';
    }
    var m = bps / 1e6;
    var n = m >= 10 ? Math.round(m) : Math.round(m * 10) / 10;
    return String(n).replace('.', ',') + ' Mbps';
  }
  function speedLabel(p) {
    // Paket fix: satu angka. Paket burst: up/down berbeda.
    var down = speedText(p.down), up = speedText(p.up);
    if (up && down && up !== down) return { main: down, sub: 'unduh · ' + up + ' unggah' };
    return { main: down || up || '—', sub: '' };
  }

  async function api(path, opts) {
    var r = await fetch(path, Object.assign({ headers: { 'Accept': 'application/json' } }, opts || {}));
    var d = null;
    try { d = await r.json(); } catch (e) { d = null; }
    if (!r.ok) throw new Error((d && d.error) || ('Permintaan gagal (' + r.status + ')'));
    return d || {};
  }

  // ---------- Branding ----------
  function portalUrl() {
    // Bila halaman dibuka dari subdomain paket.*, tombol "Masuk portal"
    // diarahkan ke subdomain bill.* yang sama.
    var h = location.hostname.toLowerCase();
    if (h.indexOf('paket.') === 0) return location.protocol + '//bill.' + h.slice(6) + '/';
    return '/';
  }
  function applyPortalLinks() {
    var url = portalUrl();
    $$('.js-portal').forEach(function (a) { a.href = url; });
  }
  async function loadBranding() {
    try {
      var d = await api('/api/app-branding');
      var name = (d && d.name) || 'Pulse';
      $('#brandName').textContent = name;
      $('#footBrand').textContent = name;
      document.title = 'Paket Internet — ' + name;
      if (d && d.logo) {
        var mark = $('#brandMark');
        mark.textContent = '';
        var img = document.createElement('img');
        img.src = d.logo; img.alt = ''; img.style.width = '24px'; img.style.height = '24px'; img.style.objectFit = 'contain';
        mark.appendChild(img);
      }
    } catch (e) { /* branding opsional */ }
  }

  // ---------- Katalog paket ----------
  function allPackages() {
    var out = [];
    state.regions.forEach(function (r) {
      r.packages.forEach(function (p) { out.push(Object.assign({ region: r.name }, p)); });
    });
    return out;
  }
  function renderChips() {
    var el = $('#regionChips');
    if (state.slug || state.regions.length <= 1) {
      // Halaman domain wilayah: hanya ada satu wilayah, chip tidak perlu.
      el.hidden = true;
      el.innerHTML = '';
      return;
    }
    el.hidden = false;
    var chips = ['<button type="button" class="chip' + (state.filter ? '' : ' on') + '" data-region="">Semua wilayah</button>'];
    state.regions.forEach(function (r) {
      chips.push('<button type="button" class="chip' + (state.filter === r.name ? ' on' : '') + '" data-region="' + esc(r.name) + '">' + esc(r.name) + '</button>');
    });
    el.innerHTML = chips.join('');
    $$('.chip', el).forEach(function (b) {
      b.onclick = function () { state.filter = b.dataset.region; renderChips(); renderPackages(); };
    });
  }
  function renderPackages() {
    var grid = $('#paketGrid'), empty = $('#paketEmpty'), note = $('#paketNote');
    var list = allPackages().filter(function (p) { return !state.filter || p.region === state.filter; });
    list.sort(function (a, b) { return mbps(a.down) - mbps(b.down) || String(a.name).localeCompare(String(b.name), 'id'); });
    if (!list.length) {
      grid.innerHTML = ''; empty.hidden = false;
      note.textContent = '';
      return;
    }
    empty.hidden = true;
    var total = list.length;
    grid.innerHTML = list.map(function (p) {
      var s = speedLabel(p);
      var hasPrice = Number(p.price) > 0;
      return '<article class="pkg">'
        + '<div class="pkg-top">'
        + '<span class="pkg-region">' + esc(p.region) + '</span>'
        + (p.speedType === 'burst' ? '<span class="pkg-tag">Burst</span>' : '')
        + '</div>'
        + '<h3>' + esc(p.name) + '</h3>'
        + '<div class="pkg-speed"><b>' + esc(s.main) + '</b><span>' + (s.sub ? esc(s.sub) : 'unduh') + '</span></div>'
        + '<div class="pkg-price"><b>' + (hasPrice ? esc(rp(p.price)) : 'Hubungi admin') + '</b>' + (hasPrice ? ' <small>/ bulan</small>' : '') + '</div>'
        + '<p class="pkg-desc">' + (p.description ? esc(p.description) : 'Paket internet untuk kebutuhan rumah dan usaha.') + '</p>'
        + '<button type="button" class="btn primary block" data-pkg="' + esc(p.id) + '">Daftar paket ini</button>'
        + '</article>';
    }).join('');
    $$('[data-pkg]', grid).forEach(function (b) {
      b.onclick = function () { openDaftar(b.dataset.pkg); };
    });
    note.textContent = state.filter
      ? total + ' paket tersedia di wilayah ' + state.filter + '.'
      : total + ' paket tersedia di ' + state.regions.length + ' wilayah.';
  }
  async function loadPackages() {
    state.slug = pathSlug();
    var grid = $('#paketGrid');
    grid.innerHTML = '<div class="pkg" aria-busy="true"><div class="pkg-desc">Memuat paket…</div></div>';
    try {
      var d = await api('/api/public/packages');
      state.regions = Array.isArray(d.regions) ? d.regions : [];
      if (state.slug) {
        state.regions = state.regions.filter(function (r) { return slugify(r.name) === state.slug; });
        if (state.regions.length) {
          var regName = state.regions[0].name;
          state.filter = regName;
          var titleEl = $('#paketTitle'), subEl = $('#paketSub');
          if (titleEl) titleEl.textContent = 'Paket wilayah ' + regName;
          if (subEl) subEl.textContent = 'Daftar paket internet yang tersedia di wilayah ' + regName + '. Harga dasar per bulan, dikonfirmasi sebelum aktivasi.';
          document.title = 'Paket ' + regName + ' — Internet';
        }
      }
      if (!state.regions.length) {
        grid.innerHTML = ''; $('#paketEmpty').hidden = false;
        if (state.slug) {
          var bEl = $('#paketEmpty').querySelector('b');
          var pEl = $('#paketEmpty').querySelector('p');
          if (bEl) bEl.textContent = 'Belum ada paket yang ditampilkan untuk wilayah ini.';
          if (pEl) pEl.textContent = 'Paket mungkin belum dibuka untuk publik. Silakan hubungi admin wilayah.';
        }
        return;
      }
      renderChips(); renderPackages();
    } catch (e) {
      grid.innerHTML = '';
      $('#paketEmpty').hidden = false;
      $('#paketEmpty').querySelector('b').textContent = 'Gagal memuat paket.';
      $('#paketEmpty').querySelector('p').textContent = e.message || 'Coba muat ulang halaman.';
    }
  }

  // ---------- Modal pendaftaran ----------
  var ovD = $('#daftarOv'), form = $('#daftarForm'), done = $('#daftarDone');
  function fillPackageSelect(preselectId) {
    var sel = $('#dPackage');
    var groups = state.regions.map(function (r) {
      var opts = r.packages.slice().sort(function (a, b) { return mbps(a.down) - mbps(b.down); }).map(function (p) {
        var s = speedLabel(p);
        var price = Number(p.price) > 0 ? ' — ' + rp(p.price) : '';
        return '<option value="' + esc(p.id) + '">' + esc(p.name) + ' · ' + esc(s.main) + price + '</option>';
      });
      return opts.length ? '<optgroup label="' + esc(r.name) + '">' + opts.join('') + '</optgroup>' : '';
    });
    sel.innerHTML = groups.join('') || '<option value="">Belum ada paket</option>';
    if (preselectId) sel.value = preselectId;
  }
  function showMsg(el, ok, text) {
    el.textContent = text || '';
    el.className = 'msg' + (text ? (ok ? ' ok' : ' err') : '');
  }
  function openOv(el) { el.hidden = false; document.body.style.overflow = 'hidden'; }
  function closeOv(el) { el.hidden = true; document.body.style.overflow = ''; }

  function openDaftar(pkgId) {
    if (!state.regions.length) return;
    fillPackageSelect(pkgId || '');
    done.hidden = true; form.hidden = false;
    showMsg($('#daftarMsg'), true, '');
    openOv(ovD);
    setTimeout(function () { var n = $('#dName'); if (n) n.focus(); }, 40);
  }
  function closeDaftar() { closeOv(ovD); }

  // ---------- Cek pendaftaran ----------
  var ovC = $('#cekOv');
  function openCek(prefillCode) {
    $('#cekResult').hidden = true;
    showMsg($('#cekMsg'), true, '');
    if (prefillCode) $('#cCode').value = prefillCode;
    openOv(ovC);
    setTimeout(function () { var c = $('#cCode'); if (c) c.focus(); }, 40);
  }

  // ---------- Events ----------
  function bind() {
    $('#year').textContent = String(new Date().getFullYear());
    applyPortalLinks();

    $('#navCek').onclick = function () { openCek(); };
    $('#heroCek').onclick = function () { openCek(); };
    $('#footCek').onclick = function () { openCek(); };
    $('#ctaDaftar').onclick = function () { openDaftar(''); };

    $('#daftarClose').onclick = closeDaftar;
    $('#daftarCancel').onclick = closeDaftar;
    $('#daftarOv').addEventListener('mousedown', function (e) { if (e.target === ovD) closeDaftar(); });

    $('#doneClose').onclick = closeDaftar;
    $('#doneCheck').onclick = function () {
      var code = $('#doneCode').textContent.trim();
      closeDaftar(); openCek(code !== '—' ? code : '');
    };

    $('#cekClose').onclick = function () { closeOv(ovC); };
    $('#cekCancel').onclick = function () { closeOv(ovC); };
    $('#cekOv').addEventListener('mousedown', function (e) { if (e.target === ovC) closeOv(ovC); });

    document.addEventListener('keydown', function (e) {
      if (e.key !== 'Escape') return;
      if (!ovD.hidden) closeDaftar();
      if (!ovC.hidden) closeOv(ovC);
    });

    form.addEventListener('submit', submitDaftar);
    $('#cekForm').addEventListener('submit', submitCek);
  }

  async function submitDaftar(e) {
    e.preventDefault();
    var btn = $('#daftarSend'), msgEl = $('#daftarMsg');
    var name = $('#dName').value.trim();
    var phone = $('#dPhone').value.trim();
    var email = $('#dEmail').value.trim();
    var address = $('#dAddress').value.trim();
    var notes = $('#dNotes').value.trim();
    var packageId = $('#dPackage').value;

    if (name.length < 2) return showMsg(msgEl, false, 'Nama lengkap wajib diisi.');
    if (digits(phone).length < 9) return showMsg(msgEl, false, 'Nomor WhatsApp tidak valid.');
    if (!packageId) return showMsg(msgEl, false, 'Pilih paket terlebih dahulu.');
    if (address.length < 5) return showMsg(msgEl, false, 'Alamat pemasangan wajib diisi.');

    btn.disabled = true; btn.textContent = 'Mengirim…';
    showMsg(msgEl, true, '');
    try {
      var d = await api('/api/public/psb', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: name, phone: phone, email: email, address: address, notes: notes,
          packageId: packageId, website: $('#dWebsite').value,
        }),
      });
      form.hidden = true;
      $('#doneCode').textContent = d.code || '—';
      $('#doneMeta').innerHTML = [d.packageName ? 'Paket: <b>' + esc(d.packageName) + '</b>' : '', d.region ? 'Wilayah: <b>' + esc(d.region) + '</b>' : '']
        .filter(Boolean).join(' · ');
      done.hidden = false;
      form.reset();
    } catch (err) {
      showMsg(msgEl, false, err.message || 'Gagal mengirim pendaftaran.');
    } finally {
      btn.disabled = false; btn.textContent = 'Kirim pendaftaran';
    }
  }

  async function submitCek(e) {
    e.preventDefault();
    var btn = $('#cekSend');
    var code = $('#cCode').value.trim().toUpperCase();
    var phone = $('#cPhone').value.trim();
    var msgEl = $('#cekMsg'), res = $('#cekResult');
    if (!code || digits(phone).length < 9) return showMsg(msgEl, false, 'Kode pendaftaran dan nomor WhatsApp wajib diisi.');
    btn.disabled = true; btn.textContent = 'Memeriksa…'; res.hidden = true;
    showMsg(msgEl, true, '');
    try {
      var d = await api('/api/public/psb/check', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: code, phone: phone }),
      });
      var x = d.data || {};
      var statusLabel = { baru: 'Baru', ditugaskan: 'Ditugaskan', dikerjakan: 'Dikerjakan', menunggu_aktivasi: 'Menunggu aktivasi', aktif: 'Aktif' };
      var cls = x.status === 'aktif' ? 'ok' : (x.status === 'baru' ? 'gray' : '');
      res.innerHTML = '<div class="res-card"><div class="res-head"><b>' + esc(x.code || code) + '</b>'
        + '<span class="res-status ' + cls + '">' + esc(statusLabel[x.status] || x.status || '—') + '</span></div>'
        + '<div class="res-body">'
        + '<div class="res-row"><span>Nama</span><b>' + esc(x.name || '—') + '</b></div>'
        + (x.packageName ? '<div class="res-row"><span>Paket</span><b>' + esc(x.packageName) + '</b></div>' : '')
        + (x.region ? '<div class="res-row"><span>Wilayah</span><b>' + esc(x.region) + '</b></div>' : '')
        + (x.createdAt ? '<div class="res-row"><span>Didaftarkan</span><b>' + esc(new Date(x.createdAt).toLocaleDateString('id-ID', { day: '2-digit', month: 'long', year: 'numeric' })) + '</b></div>' : '')
        + '</div></div>';
      res.hidden = false;
      showMsg(msgEl, true, '');
    } catch (err) {
      showMsg(msgEl, false, err.message || 'Pendaftaran tidak ditemukan.');
    } finally {
      btn.disabled = false; btn.textContent = 'Cek status';
    }
  }

  // ---------- Init ----------
  bind();
  loadBranding();
  loadPackages();
})();
