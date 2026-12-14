/* Tab ONT / ACS (Pulse 4.16): ONT per wilayah, redaman lengkap, ubah nama + sandi WiFi,
   daftar perangkat (HP/laptop) yang tersambung. API: /api/acs/* (lihat acs.js di server). */
(function () {
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const ic = (n, sz) => (window.PulseUI ? window.PulseUI.icon(n, sz || 16) : '');

  async function api(url, method, body) {
    try {
      const ac = new AbortController(); const tm = setTimeout(() => ac.abort(), 60000);
      let r;
      try { r = await fetch(url, { method: method || 'GET', credentials: 'same-origin', headers: body ? { 'Content-Type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined, signal: ac.signal }); } finally { clearTimeout(tm); }
      let d = null; try { d = await r.json(); } catch (e) { /* bukan JSON */ }
      if (!d) return { ok: false, error: 'Server membalas tidak valid (HTTP ' + r.status + ').' };
      if (d.error && /tidak ada di server/.test(d.error)) d.error = 'Server masih menjalankan versi lama. Ganti semua file dengan versi 4.16 lalu restart.';
      if (r.status === 403 && d.error === 'forbidden') d.error = d.message || 'Akun ini tidak punya akses ke fitur ini.';
      return d;
    } catch (e) {
      return { ok: false, error: e && e.name === 'AbortError' ? 'Server terlalu lama merespons. Coba lagi.' : 'Tidak bisa menghubungi server aplikasi.' };
    }
  }

  // ---------- Notifikasi kecil ----------
  function toast(text, ok) {
    let box = $('#acsToasts');
    if (!box) { box = document.createElement('div'); box.id = 'acsToasts'; box.className = 'acs-toasts'; document.body.appendChild(box); }
    const t = document.createElement('div');
    t.className = 'acs-toast ' + (ok === false ? 'err' : 'ok');
    t.textContent = text;
    box.appendChild(t);
    setTimeout(() => { t.classList.add('out'); setTimeout(() => t.remove(), 250); }, ok === false ? 6500 : 3800);
  }

  // ---------- Modal ----------
  function modal(title, bodyHtml, buttons, opts) {
    opts = opts || {};
    const ov = document.createElement('div');
    ov.className = 'mod-overlay acs-ov';
    ov.innerHTML = `<div class="mod-dialog acs-dlg${opts.wide ? ' acs-wide' : ''}" role="dialog" aria-modal="true"><header><h3>${esc(title)}</h3><button type="button" class="mod-x" aria-label="Tutup">${ic('x', 18)}</button></header><div class="mod-body acs-body">${bodyHtml}</div><footer></footer></div>`;
    const close = () => { document.removeEventListener('keydown', onKey); if (ov.classList.contains('closing')) return; ov.classList.add('closing'); setTimeout(() => ov.remove(), 150); if (opts.onClose) opts.onClose(); };
    const onKey = (e) => { if (e.key === 'Escape') close(); };
    document.addEventListener('keydown', onKey);
    $('.mod-x', ov).onclick = close;
    ov.addEventListener('mousedown', (e) => { if (e.target === ov) close(); });
    const foot = $('footer', ov);
    (buttons || []).forEach((b) => {
      const el = document.createElement('button');
      el.type = 'button'; el.className = (b.primary ? 'btn-login' : 'btn-collapse') + (b.danger ? ' acs-danger' : '');
      el.innerHTML = (b.icon ? ic(b.icon, 16) : '') + '<span>' + esc(b.text) + '</span>';
      el.style.cssText = 'flex:0 0 auto;width:auto;padding:10px 18px';
      el.onclick = () => b.onClick({ ov, close, btn: el });
      foot.appendChild(el);
    });
    document.body.appendChild(ov);
    return { ov, close };
  }

  // ---------- State ----------
  const S = { data: [], sources: [], regions: [], byRegion: [], total: null, enabled: false, loaded: false, loading: false, err: '', region: 'all', status: 'all', sort: 'status', q: '', canAssign: false };

  const fmtAgo = (iso) => {
    if (!iso) return '—';
    const t = new Date(iso).getTime(); if (isNaN(t)) return '—';
    const d = Math.floor((Date.now() - t) / 1000);
    if (d < 60) return d + ' dtk lalu';
    if (d < 3600) return Math.floor(d / 60) + 'm lalu';
    if (d < 86400) return Math.floor(d / 3600) + 'j lalu';
    return Math.floor(d / 86400) + 'h lalu';
  };
  const fmtUptime = (s) => {
    const n = parseInt(s, 10); if (!isFinite(n) || n <= 0) return '—';
    const d = Math.floor(n / 86400), h = Math.floor((n % 86400) / 3600), m = Math.floor((n % 3600) / 60);
    return d ? `${d}h ${h}j` : (h ? `${h}j ${m}m` : `${m}m`);
  };
  const fmtDbm = (v) => (v === null || v === undefined || !isFinite(v) ? '—' : String(Number(Number(v).toFixed(2))));
  const LEVEL = {
    ok: { cls: 'ok', text: 'Bagus' },
    warn: { cls: 'warn', text: 'Batas' },
    bad: { cls: 'bad', text: 'Buruk' },
    high: { cls: 'warn', text: 'Terlalu kuat' },
    suspect: { cls: 'bad', text: 'Tidak wajar' },
    unknown: { cls: 'none', text: '' },
    na: { cls: 'none', text: 'Uplink LAN' },
  };
  const rxPill = (d) => {
    if (d.uplink === 'lan') return '<span class="acs-rx none" title="Uplink kabel LAN, tidak ada daya optik">Uplink LAN</span>';
    if (d.rxPower === null || d.rxPower === undefined) return '<span class="acs-rx none">—</span>';
    const L = LEVEL[d.rxLevel] || LEVEL.unknown;
    const tip = d.rxLevel === 'suspect' ? 'Nilai positif tidak wajar untuk redaman. Kemungkinan parameter yang terbaca salah; buka Detail › Parameter terdeteksi.' : L.text;
    return `<span class="acs-rx ${L.cls}" title="${esc(tip)}">${esc(fmtDbm(d.rxPower))}<small>dBm</small></span>`;
  };

  // ---------- Muat data ----------
  async function load(force) {
    if (S.loading) return;
    S.loading = true; paintLoading(true);
    const d = await api('/api/acs/devices' + (force ? '?refresh=1' : ''));
    S.loading = false; paintLoading(false);
    if (!d.ok) { S.err = d.error || 'Gagal memuat data ONT.'; S.loaded = true; render(); return; }
    S.err = ''; S.loaded = true;
    S.enabled = !!d.enabled; S.data = d.data || []; S.sources = d.sources || []; S.regions = d.regions || [];
    S.byRegion = d.byRegion || []; S.total = d.total || null; S.canAssign = !!d.canAssign;
    // wilayah yang dipilih sudah tidak ada -> kembali ke semua
    if (S.region !== 'all' && S.region !== '__none' && !S.regions.some((r) => r === S.region)) S.region = 'all';
    render(); paintOverview(S.total);
  }
  function paintLoading(on) { const b = $('#acsReload'); if (b) { b.disabled = on; b.classList.toggle('spin', on); } }

  function paintOverview(t) {
    const set = (id, v) => { const el = $(id); if (el) el.textContent = v; };
    if (!t) { set('#ovOntTotal', '—'); set('#ovOntOnline', '—'); set('#ovOntOffline', '—'); return; }
    set('#ovOntTotal', t.total); set('#ovOntOnline', t.online); set('#ovOntOffline', t.offline);
  }
  async function refreshOverview() {
    const d = await api('/api/acs/summary');
    if (d.ok && d.enabled) paintOverview(d); else paintOverview(null);
  }

  // ---------- Render panel ----------
  function mountPanel() {
    const p = $('#panel-acs'); if (!p || p.dataset.acs) return;
    p.dataset.acs = '1';
    p.innerHTML = `
      <div class="card-head loose">
        <h2>ONT / GenieACS</h2>
        <div class="acs-tools">
          <input type="search" id="acsSearch" placeholder="cari serial / user / SSID / wilayah…" class="search" />
          <button type="button" class="btn-mini acs-reload" id="acsReload" title="Muat ulang dari ACS">${ic('refresh', 15)}<span>Muat ulang</span></button>
        </div>
      </div>
      <div id="acsNotice"></div>
      <div id="acsRegions" class="acs-regions"></div>
      <div class="acs-filter" id="acsFilter"></div>
      <div id="acsSrcWarn"></div>
      <div class="table-wrap" id="acsTableWrap">
        <table class="table-stack acs-table">
          <thead><tr><th>Status</th><th>Perangkat</th><th>Wilayah</th><th>Redaman RX</th><th>WiFi 2.4G</th><th>WiFi 5G</th><th>Terhubung</th><th>Inform</th><th>Aksi</th></tr></thead>
          <tbody id="acsTableBody"><tr><td colspan="9" class="muted">Memuat data…</td></tr></tbody>
        </table>
      </div>`;
    $('#acsSearch').addEventListener('input', (e) => { S.q = e.target.value.toLowerCase(); renderTable(); });
    $('#acsReload').addEventListener('click', () => load(true));
    p.addEventListener('click', onPanelClick);
  }

  function matchesFilter(d) {
    if (S.region === '__none') { if (d.region) return false; } else if (S.region !== 'all' && String(d.region || '').toLowerCase() !== S.region.toLowerCase()) return false;
    if (S.status === 'online' && !d.online) return false;
    if (S.status === 'offline' && d.online) return false;
    if (S.status === 'bad' && !(d.rxLevel === 'bad' || d.rxLevel === 'warn' || d.rxLevel === 'suspect')) return false;
    if (S.q) {
      const hay = [d.serial, d.manufacturer, d.model, d.region, d.pppUsername, d.ssid2g, d.ssid5g, d.wanIp].join(' ').toLowerCase();
      if (!hay.includes(S.q)) return false;
    }
    return true;
  }
  const rxRank = (d) => (d.rxPower === null || d.rxPower === undefined ? 999 : d.rxPower); // makin kecil = makin buruk
  function sorted(list) {
    const a = list.slice();
    if (S.sort === 'rx') a.sort((x, y) => rxRank(x) - rxRank(y));
    else if (S.sort === 'clients') a.sort((x, y) => (y.clients || 0) - (x.clients || 0));
    else if (S.sort === 'serial') a.sort((x, y) => String(x.serial).localeCompare(String(y.serial)));
    else a.sort((x, y) => (Number(y.online) - Number(x.online)) || String(x.region).localeCompare(String(y.region)) || String(x.serial).localeCompare(String(y.serial)));
    return a;
  }

  function render() {
    mountPanel();
    const notice = $('#acsNotice');
    if (!S.loaded) return;
    if (S.err) {
      notice.innerHTML = `<div class="card acs-note err"><p>${esc(S.err)}</p></div>`;
      $('#acsRegions').innerHTML = ''; $('#acsFilter').innerHTML = ''; $('#acsTableWrap').hidden = true; return;
    }
    if (!S.enabled) {
      notice.innerHTML = `<div class="card acs-note"><p><b>ACS belum diatur.</b> Isi alamat GenieACS tiap wilayah di <b>Pengaturan › Wilayah › Edit › GenieACS</b>. ACS yang sudah diisi di data Router (ACS NBI URL) ikut terbaca otomatis dan masuk ke wilayah router tersebut.</p></div>`;
      $('#acsRegions').innerHTML = ''; $('#acsFilter').innerHTML = ''; $('#acsTableWrap').hidden = true; paintOverview(null); return;
    }
    notice.innerHTML = '';
    $('#acsTableWrap').hidden = false;
    renderRegions(); renderFilter(); renderSrcWarn(); renderTable();
  }

  function renderRegions() {
    const box = $('#acsRegions');
    const all = S.total || { total: 0, online: 0, offline: 0, bad: 0, warn: 0 };
    const chip = (key, label, st) => `<button type="button" class="acs-rg${S.region === key ? ' on' : ''}" data-rg="${esc(key)}">
      <span class="acs-rg-name">${esc(label)}</span>
      <span class="acs-rg-num">${st.total}<small> ONT</small></span>
      <span class="acs-rg-sub" title="online · offline · redaman perlu dicek"><i class="dot up"></i>${st.online}<i class="dot down"></i>${st.offline}${(st.bad + st.warn) ? `<i class="dot warn"></i>${st.bad + st.warn}` : ''}</span></button>`;
    let h = chip('all', 'Semua wilayah', all);
    S.byRegion.forEach((r) => { if (r.region) h += chip(r.region, r.region, r); });
    const un = S.byRegion.find((r) => !r.region);
    if (un) h += chip('__none', 'Tanpa wilayah', un);
    box.innerHTML = h;
  }

  function renderFilter() {
    const opt = (k, t) => `<button type="button" class="acs-pillbtn${S.status === k ? ' on' : ''}" data-st="${k}">${t}</button>`;
    const t = S.data.filter((d) => S.region === 'all' || (S.region === '__none' ? !d.region : String(d.region).toLowerCase() === S.region.toLowerCase()));
    const n = (f) => t.filter(f).length;
    $('#acsFilter').innerHTML = `<div class="acs-pills">${opt('all', `Semua <b>${t.length}</b>`)}${opt('online', `Online <b>${n((d) => d.online)}</b>`)}${opt('offline', `Offline <b>${n((d) => !d.online)}</b>`)}${opt('bad', `Redaman perlu dicek <b>${n((d) => ['bad', 'warn', 'suspect'].includes(d.rxLevel))}</b>`)}</div>
      <label class="acs-sort">Urutkan <select id="acsSort"><option value="status">Status &amp; wilayah</option><option value="rx">Redaman terburuk</option><option value="clients">Paling banyak terhubung</option><option value="serial">Serial</option></select></label>`;
    const sel = $('#acsSort'); sel.value = S.sort;
    sel.addEventListener('change', () => { S.sort = sel.value; renderTable(); });
  }

  function renderSrcWarn() {
    const bad = S.sources.filter((s) => !s.ok);
    $('#acsSrcWarn').innerHTML = bad.length ? `<div class="card acs-note err">${bad.map((s) => `<p>${ic('alert', 15)} <b>${esc(s.host)}</b>${s.regions.length ? ' (' + esc(s.regions.join(', ')) + ')' : ''}: ${esc(s.error)}</p>`).join('')}</div>` : '';
  }

  function wifiChip(d, band) {
    const name = band === '2g' ? d.ssid2g : d.ssid5g;
    const en = band === '2g' ? d.ssid2gEnabled : d.ssid5gEnabled;
    if (name === null || name === undefined) return '<span class="acs-wifi none" title="Tidak ada SSID terdeteksi">—</span>';
    const cls = en === false ? 'off' : 'on';
    return `<button type="button" class="acs-wifi ${cls}" data-act="wifi" data-band="${band}" data-id="${esc(d.id)}" data-src="${esc(d.src)}" title="Ubah nama / sandi WiFi">${ic('edit', 12)}<span>${esc(name || '(kosong)')}</span></button>`;
  }

  function renderTable() {
    const tb = $('#acsTableBody'); if (!tb) return;
    const rows = sorted(S.data.filter(matchesFilter));
    if (!rows.length) { tb.innerHTML = `<tr><td colspan="9" class="muted">${S.data.length ? 'Tidak ada ONT yang cocok dengan filter.' : 'Belum ada ONT terdaftar di ACS.'}</td></tr>`; return; }
    const ppp = typeof pppData !== 'undefined' && Array.isArray(pppData) ? pppData : [];
    tb.innerHTML = rows.map((d) => {
      const st = d.online ? `<span class="badge badge--up" ${d.onlineBy === 'pppoe' ? `title="PPPoE aktif di router ${esc(d.pppRouter)}. ACS belum menerima laporan terbaru dari ONT."` : ''}>● online</span>${d.onlineBy === 'pppoe' ? '<div class="acs-sub">via PPPoE</div>' : ''}` : '<span class="badge badge--down">● offline</span>';
      const pu = d.pppUsername ? `<div class="acs-sub">${ppp.some((p) => String(p.name || '').toLowerCase() === String(d.pppUsername).toLowerCase()) ? '<i class="dot up" title="Sedang aktif di PPPoE"></i>' : ''}${esc(d.pppUsername)}</div>` : '';
      const cl = d.clients ? `<button type="button" class="acs-cl" data-act="clients" data-id="${esc(d.id)}" data-src="${esc(d.src)}" title="2.4G: ${d.clients2g} · 5G: ${d.clients5g} · LAN: ${d.clientsLan}">${ic('users', 14)}<b>${d.clients}</b></button>` : '<span class="acs-cl zero">0</span>';
      return `<tr data-id="${esc(d.id)}" data-src="${esc(d.src)}">
        <td data-label="Status">${st}</td>
        <td data-label="Perangkat"><div class="acs-dev"><b>${esc(d.serial)}</b><div class="acs-sub">${esc([d.manufacturer, d.model].filter(Boolean).join(' '))}${d.ponType ? ' · ' + esc(d.ponType) : ''}</div>${pu}</div></td>
        <td data-label="Wilayah">${d.region ? `<span class="acs-region">${esc(d.region)}</span>` : '<span class="acs-region none">—</span>'}</td>
        <td data-label="Redaman RX">${rxPill(d)}${d.txPower !== null && d.txPower !== undefined ? `<div class="acs-sub">TX ${esc(fmtDbm(d.txPower))} dBm</div>` : ''}</td>
        <td data-label="WiFi 2.4G">${wifiChip(d, '2g')}</td>
        <td data-label="WiFi 5G">${wifiChip(d, '5g')}</td>
        <td data-label="Terhubung">${cl}</td>
        <td data-label="Inform">${fmtAgo(d.lastInform)}</td>
        <td data-label=""><div class="acs-acts"><button type="button" class="btn-mini acs-detail" data-act="detail" data-id="${esc(d.id)}" data-src="${esc(d.src)}">Detail</button></div></td>
      </tr>`;
    }).join('');
  }

  const findDev = (id, src) => S.data.find((d) => d.id === id && d.src === src);

  function onPanelClick(e) {
    const rg = e.target.closest('[data-rg]');
    if (rg) { S.region = rg.dataset.rg; renderRegions(); renderFilter(); renderTable(); return; }
    const st = e.target.closest('[data-st]');
    if (st) { S.status = st.dataset.st; renderFilter(); renderTable(); return; }
    const b = e.target.closest('[data-act]');
    if (!b) return;
    const d = findDev(b.dataset.id, b.dataset.src);
    if (!d) return;
    if (b.dataset.act === 'wifi') openWifiModal(d, b.dataset.band);
    else if (b.dataset.act === 'detail') openDetail(d);
    else if (b.dataset.act === 'clients') openDetail(d, 'clients');
  }

  // ---------- Detail ONT ----------
  const KIND_ICON = { hp: 'phone', pc: 'globe', tv: 'router', cam: 'eye', printer: 'save', other: 'network' };
  const KIND_TXT = { hp: 'HP', pc: 'Laptop / PC', tv: 'TV / Box', cam: 'Kamera', printer: 'Printer', other: 'Perangkat' };
  const BAND_TXT = { '2g': '2.4G', '5g': '5G', '6g': '6G', lan: 'LAN', wifi: 'WiFi', '?': '?' };

  function sigBars(dbm) {
    if (dbm === null || dbm === undefined) return '';
    const lvl = dbm >= -55 ? 4 : dbm >= -65 ? 3 : dbm >= -75 ? 2 : 1;
    return `<span class="acs-sig lv${lvl}" title="${dbm} dBm"><i></i><i></i><i></i><i></i></span><small class="acs-dbm">${dbm} dBm</small>`;
  }

  // Skala redaman -35 … -5 dBm; batas "buruk" mengikuti Ambang Redaman di pengaturan monitor
  function gauge(rx, bad, level) {
    const lo = -35, hi = -5, span = hi - lo;
    const pos = (x) => Math.max(0, Math.min(100, ((x - lo) / span) * 100));
    const bd = typeof bad === 'number' ? bad : -27, wn = bd + 2;
    const w = [pos(bd), pos(wn) - pos(bd), pos(-8) - pos(wn), 100 - pos(-8)];
    const pct = rx === null || rx === undefined || level === 'suspect' ? null : pos(rx);
    const lbl = [[lo, '−35'], [bd, '−' + Math.abs(bd)], [wn, '−' + Math.abs(wn)], [-8, '−8'], [hi, '−5']];
    return `<div class="acs-gauge"><i class="z bad" style="flex:${w[0]}"></i><i class="z warn" style="flex:${w[1]}"></i><i class="z ok" style="flex:${w[2]}"></i><i class="z high" style="flex:${w[3]}"></i>${pct === null ? '' : `<b class="mk" style="left:${pct}%"></b>`}</div>
      <div class="acs-gauge-lbl">${lbl.map(([x, t]) => `<span style="left:${pos(x)}%">${t}</span>`).join('')}</div>`;
  }

  async function openDetail(dev, focus) {
    let det = null;
    const m = modal('ONT ' + dev.serial, '<div class="acs-load">Memuat detail ONT…</div>', [], { wide: true });
    const body = $('.acs-body', m.ov);
    const showClientsOld = { v: false };

    async function fetchDetail() {
      const r = await api(`/api/acs/devices/${encodeURIComponent(dev.id)}?src=${encodeURIComponent(dev.src)}`);
      if (!r.ok) { body.innerHTML = `<p class="mod-msg err">${esc(r.error || 'Gagal memuat detail.')}</p>`; return false; }
      det = r.data; return true;
    }

    function paint() {
      const d = det;
      const L = LEVEL[d.rxLevel] || LEVEL.unknown;
      const o = d.optical || {};
      const metric = (label, val, unit) => `<div class="acs-met"><span>${label}</span><b>${val === null || val === undefined ? '—' : esc(val)}${val === null || val === undefined ? '' : `<small>${unit}</small>`}</b></div>`;
      const wl = (band) => {
        const w = (d.wlans || []).find((x) => x.band === band && x.primary);
        const lbl = band === '2g' ? '2.4 GHz' : '5 GHz';
        if (!w) return `<div class="acs-wcard none"><h4>${ic('globe', 16)} WiFi ${lbl}</h4><p class="muted">Tidak terdeteksi di perangkat ini.</p></div>`;
        const pass = w.hasPassword ? (w.password ? `<span class="acs-pass" data-pass="${esc(w.password)}">••••••••</span> <button type="button" class="acs-eye" data-eye title="Tampilkan / sembunyikan sandi">${ic('eye', 15)}</button>` : '<span class="muted">tidak terbaca dari ONT (tetap bisa diubah)</span>') : '<span class="muted">parameter sandi tidak ditemukan</span>';
        return `<div class="acs-wcard ${w.enabled === false ? 'off' : ''}">
          <h4>${ic('globe', 16)} WiFi ${lbl}<span class="mod-pill ${w.enabled === false ? 'warn' : 'on'}">${w.enabled === false ? 'Nonaktif' : 'Aktif'}</span></h4>
          <dl><dt>Nama (SSID)</dt><dd><b>${esc(w.ssid || '(kosong)')}</b></dd><dt>Sandi</dt><dd>${pass}</dd>${w.channel ? `<dt>Channel</dt><dd>${esc(w.channel)}</dd>` : ''}<dt>Terhubung</dt><dd>${band === '2g' ? d.clients2g : d.clients5g} perangkat</dd></dl>
          <button type="button" class="btn-mini acs-primary" data-wifi="${band}">${ic('edit', 13)} Ubah nama &amp; sandi</button></div>`;
      };
      const act = (d.clientList || []).filter((c) => c.active);
      const idle = (d.clientList || []).filter((c) => !c.active);
      const cRow = (c) => `<li class="acs-c${c.active ? '' : ' idle'}"><span class="acs-ci k-${c.kind}">${ic(KIND_ICON[c.kind] || 'network', 18)}</span>
        <div class="acs-cm"><b>${esc(c.name || 'Tanpa nama')}</b><div class="acs-sub">${esc(c.ip || '—')} · <span class="mono">${esc(c.mac)}</span>${c.privateMac && c.band !== 'lan' ? ' · <span title="MAC acak/privat, umum pada HP modern">MAC privat</span>' : ''}</div></div>
        <div class="acs-cr"><span class="acs-band b-${esc(c.band)}">${BAND_TXT[c.band] || esc(c.band)}</span><span class="acs-kind">${KIND_TXT[c.kind] || ''}</span>${sigBars(c.signal)}</div></li>`;

      body.innerHTML = `
        <div class="acs-hd">
          <span class="badge ${d.online ? 'badge--up' : 'badge--down'}">● ${d.online ? 'online' : 'offline'}</span>
          ${d.onlineBy === 'pppoe' ? `<span class="acs-sub">PPPoE aktif di ${esc(d.pppRouter)}; ACS belum menerima laporan terbaru</span>` : ''}
          <span class="acs-region${d.region ? '' : ' none'}">${esc(d.region || 'Tanpa wilayah')}</span>
          ${d.region && d.regionBy ? `<span class="acs-sub">${{ pppoe: 'otomatis dari PPPoE di router ' + esc(d.regionRouter || ''), tag: 'dari tag GenieACS', manual: 'ditetapkan manual', sumber: 'dari ACS wilayah' }[d.regionBy] || ''}</span>` : ''}
          <button type="button" class="acs-linkbtn" data-assign>${ic('pin', 13)} Ubah wilayah</button>
        </div>
        <dl class="acs-info">
          <dt>Perangkat</dt><dd>${esc([d.manufacturer, d.model].filter(Boolean).join(' ') || '—')}${d.ponType ? ' · ' + esc(d.ponType) : ''}</dd>
          <dt>PPPoE</dt><dd>${esc(d.pppUsername || '—')}</dd>
          <dt>IP WAN</dt><dd class="mono">${esc(d.wanIp || '—')}</dd>
          <dt>Uptime</dt><dd>${fmtUptime(d.uptime)}</dd>
          <dt>Inform terakhir</dt><dd>${fmtAgo(d.lastInform)}</dd>
          <dt>Firmware</dt><dd class="mono">${esc(d.softwareVersion || '—')}</dd>
        </dl>

        <h3 class="acs-h">Redaman &amp; optik</h3>
        <div class="acs-opt">
          <div class="acs-rxbig ${L.cls}"><span>${d.uplink === 'lan' ? 'Uplink' : 'RX Power'}</span><b>${d.uplink === 'lan' ? 'LAN' : (d.rxPower === null || d.rxPower === undefined ? '—' : esc(fmtDbm(d.rxPower)))}<small>${d.uplink === 'lan' || d.rxPower === null || d.rxPower === undefined ? '' : 'dBm'}</small></b><em>${L.text || 'Tidak terbaca'}</em></div>
          <div class="acs-optr">${d.uplink === 'lan' ? '<p class="mod-note">ONT ini memakai uplink kabel LAN, jadi tidak ada redaman optik untuk dipantau.</p>' : gauge(d.rxPower, d.badAt, d.rxLevel)}
            <div class="acs-mets">${metric('TX Power', d.txPower === null ? null : fmtDbm(d.txPower), 'dBm')}${metric('Suhu', d.temperature, '°C')}${metric('Tegangan', d.voltage, 'V')}${metric('Bias', d.biasCurrent, 'mA')}</div></div>
        </div>
        ${d.rxLevel === 'suspect' ? `<p class="acs-warnbox">${ic('alert', 15)}<span>Nilai RX positif tidak wajar untuk redaman. Parameter yang terbaca kemungkinan bukan daya optik. Lihat <b>Parameter terdeteksi</b> di bawah untuk memastikan, lalu buat Virtual Parameter <code>redaman</code> di GenieACS yang menunjuk ke parameter yang benar.</span></p>` : ''}

        <h3 class="acs-h">WiFi</h3>
        <div class="acs-wgrid">${wl('2g')}${wl('5g')}</div>

        <h3 class="acs-h" id="acsClientsH">Perangkat tersambung <span class="acs-count">${act.length}</span></h3>
        ${act.length ? `<ul class="acs-clients">${act.map(cRow).join('')}</ul>` : '<p class="muted">Belum ada perangkat terbaca. Tekan <b>Segarkan dari ONT</b> untuk meminta daftar terbaru langsung dari ONT.</p>'}
        ${idle.length ? `<button type="button" class="acs-linkbtn" data-idle>${showClientsOld.v ? 'Sembunyikan' : 'Tampilkan'} ${idle.length} perangkat tidak aktif</button>${showClientsOld.v ? `<ul class="acs-clients">${idle.map(cRow).join('')}</ul>` : ''}` : ''}

        <details class="acs-dbg"><summary>Parameter terdeteksi (untuk pengecekan)</summary>
          <p class="mod-note">Sumber nilai redaman: <code>${esc((o.rx && o.rx.path) || 'tidak ditemukan')}</code>${o.rx ? ` (nilai mentah: ${esc(o.rx.raw)})` : ''}</p>
          ${(o.candidates || []).length ? `<table class="as-tbl"><tbody>${o.candidates.map((c) => `<tr><td class="mono">${esc(c.path)}</td><td>${esc(c.value)}</td></tr>`).join('')}</tbody></table>` : '<p class="muted">Tidak ada parameter optik yang dikenali.</p>'}
        </details>`;

      // interaksi
      $$('[data-eye]', body).forEach((b) => b.addEventListener('click', () => {
        const sp = b.previousElementSibling; if (!sp) return;
        const shown = sp.dataset.shown === '1';
        sp.textContent = shown ? '••••••••' : sp.dataset.pass; sp.dataset.shown = shown ? '0' : '1';
      }));
      $$('[data-wifi]', body).forEach((b) => b.addEventListener('click', () => openWifiModal({ ...dev, ...det, id: dev.id, src: dev.src }, b.dataset.wifi, async () => { await reload(); })));
      const idleB = $('[data-idle]', body); if (idleB) idleB.addEventListener('click', () => { showClientsOld.v = !showClientsOld.v; paint(); });
      const asg = $('[data-assign]', body); if (asg) asg.addEventListener('click', () => openAssign(dev, det, async () => { await reload(); load(false); }));
      if (focus === 'clients') { const h = $('#acsClientsH', body); if (h) h.scrollIntoView({ block: 'start' }); focus = null; }
    }

    async function reload() { if (await fetchDetail()) paint(); }

    const btns = [
      { text: 'Segarkan dari ONT', icon: 'refresh', primary: true, onClick: async ({ btn }) => {
        const lbl = $('span', btn); const old = lbl.textContent;
        btn.disabled = true; lbl.textContent = 'Meminta data dari ONT…';
        const r = await api(`/api/acs/devices/${encodeURIComponent(dev.id)}/refresh`, 'POST', { src: dev.src });
        btn.disabled = false; lbl.textContent = old;
        if (!r.ok) { toast(r.error || 'Gagal menyegarkan data.', false); return; }
        toast(r.queued ? 'ONT belum merespons; permintaan masuk antrean, coba segarkan lagi sebentar.' : (r.partial ? 'Sebagian data berhasil disegarkan.' : 'Data terbaru dari ONT sudah dimuat.'), true);
        await reload(); load(true);
      } },
      { text: 'Reboot ONT', icon: 'zap', danger: true, onClick: async ({ btn }) => {
        if (!(await pulseConfirm('Internet pelanggan akan terputus sementara (biasanya 1–3 menit).', { title: 'Reboot ONT sekarang?', danger: true, okLabel: 'Reboot' }))) return;
        btn.disabled = true;
        const r = await api(`/api/acs/devices/${encodeURIComponent(dev.id)}/reboot`, 'POST', { src: dev.src });
        btn.disabled = false;
        toast(r.ok ? (r.queued ? 'Perintah reboot masuk antrean.' : 'Perintah reboot terkirim.') : ('Gagal reboot: ' + (r.error || 'kesalahan tidak diketahui')), !!r.ok);
      } },
      { text: 'Tutup', onClick: ({ close }) => close() },
    ];
    const foot2 = $('footer', m.ov); foot2.innerHTML = '';
    btns.forEach((b) => {
      const el = document.createElement('button'); el.type = 'button';
      el.className = (b.primary ? 'btn-login' : 'btn-collapse') + (b.danger ? ' acs-danger' : '');
      el.innerHTML = (b.icon ? ic(b.icon, 16) : '') + '<span>' + esc(b.text) + '</span>';
      el.style.cssText = 'flex:0 0 auto;width:auto;padding:10px 18px';
      el.onclick = () => b.onClick({ ov: m.ov, close: m.close, btn: el });
      foot2.appendChild(el);
    });
    await reload();
  }

  // ---------- Ubah nama & sandi WiFi ----------
  const PASS_CHARS = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  function genPass(n) {
    const a = new Uint32Array(n); crypto.getRandomValues(a);
    return [...a].map((x) => PASS_CHARS[x % PASS_CHARS.length]).join('');
  }

  function openWifiModal(dev, band, onDone) {
    const lbl = band === '2g' ? '2.4GHz' : '5GHz';
    const curSsid = (band === '2g' ? dev.ssid2g : dev.ssid5g) || '';
    const curEn = band === '2g' ? dev.ssid2gEnabled : dev.ssid5gEnabled;
    const canPass = band === '2g' ? dev.canWifiPass2g !== false : dev.canWifiPass5g !== false;
    const m = modal(`Ubah WiFi ${lbl}`, `
      <p class="acs-who">${esc([dev.manufacturer, dev.model].filter(Boolean).join(' '))} · <b>${esc(dev.serial)}</b>${dev.region ? ' · ' + esc(dev.region) : ''}</p>
      <label class="mod-lbl">Nama WiFi (SSID)
        <input type="text" id="acsSsid" value="${esc(curSsid)}" maxlength="32" autocomplete="off" autocapitalize="off" spellcheck="false" />
        <small class="acs-cnt"><span id="acsSsidN">${new Blob([curSsid]).size}</span>/32 karakter</small></label>
      <label class="mod-lbl">Sandi WiFi
        <div class="acs-passrow"><input type="password" id="acsPass" placeholder="${canPass ? 'kosongkan bila sandi tidak diubah' : 'parameter sandi tidak ditemukan di ONT ini'}" ${canPass ? '' : 'disabled'} maxlength="63" autocomplete="new-password" spellcheck="false" />
        <button type="button" class="acs-ib" id="acsEye" title="Tampilkan sandi" ${canPass ? '' : 'disabled'}>${ic('eye', 16)}</button>
        <button type="button" class="acs-ib" id="acsGen" title="Buat sandi acak" ${canPass ? '' : 'disabled'}>${ic('refresh', 16)}</button></div>
        <small class="acs-cnt">8–63 karakter, huruf/angka/simbol biasa.</small></label>
      <label class="acs-sw"><input type="checkbox" id="acsEn" ${curEn === false ? '' : 'checked'} /><span>WiFi ${lbl} aktif</span></label>
      <p class="acs-warnbox soft">${ic('info', 15)}<span>Setelah disimpan, HP/laptop yang sedang tersambung akan terputus dan harus menyambung ulang dengan nama/sandi baru. Pastikan pelanggan sudah diberi tahu.</span></p>
      <p class="mod-msg" id="acsWMsg"></p>`, [
      { text: 'Batal', onClick: ({ close }) => close() },
      { text: 'Simpan & kirim ke ONT', icon: 'save', primary: true, onClick: async ({ btn, close }) => {
        const msg = $('#acsWMsg', m.ov);
        const setMsg = (ok, t) => { msg.className = 'mod-msg ' + (ok ? 'ok' : 'err'); msg.textContent = t || ''; };
        const ssid = $('#acsSsid', m.ov).value;
        const pass = $('#acsPass', m.ov).value;
        const en = $('#acsEn', m.ov).checked;
        const body = { src: dev.src, band };
        if (ssid.trim() !== String(curSsid).trim()) {
          if (!ssid.trim()) return setMsg(false, 'Nama WiFi tidak boleh kosong.');
          if (new Blob([ssid]).size > 32) return setMsg(false, 'Nama WiFi maksimal 32 karakter.');
          body.ssid = ssid.trim();
        }
        if (pass) {
          if (pass.length < 8 || pass.length > 63) return setMsg(false, 'Sandi WiFi harus 8–63 karakter.');
          if (/[^\x20-\x7e]/.test(pass)) return setMsg(false, 'Sandi hanya boleh huruf, angka, dan simbol biasa.');
          body.password = pass;
        }
        if (curEn !== null && curEn !== undefined && en !== curEn) body.enabled = en;
        else if ((curEn === null || curEn === undefined) && !en) body.enabled = false;
        if (body.ssid === undefined && body.password === undefined && body.enabled === undefined) return setMsg(false, 'Belum ada yang diubah.');
        const lb = $('span', btn); const old = lb.textContent;
        btn.disabled = true; lb.textContent = 'Mengirim ke ONT…'; setMsg(true, 'Mengirim ke ONT, ini bisa memakan waktu hingga 15 detik…');
        const r = await api(`/api/acs/devices/${encodeURIComponent(dev.id)}/wifi`, 'POST', body);
        btn.disabled = false; lb.textContent = old;
        if (!r.ok) return setMsg(false, r.error || 'Gagal mengubah WiFi.');
        close();
        toast(r.queued ? `Perintah masuk antrean. WiFi ${lbl} akan berubah saat ONT terhubung ke ACS.` : `WiFi ${lbl} berhasil diubah.`, true);
        if (onDone) await onDone();
        load(true);
      } },
    ]);
    const ssidEl = $('#acsSsid', m.ov);
    ssidEl.addEventListener('input', () => { $('#acsSsidN', m.ov).textContent = new Blob([ssidEl.value]).size; });
    const passEl = $('#acsPass', m.ov);
    $('#acsEye', m.ov).addEventListener('click', () => { passEl.type = passEl.type === 'password' ? 'text' : 'password'; });
    $('#acsGen', m.ov).addEventListener('click', () => { passEl.value = genPass(10); passEl.type = 'text'; });
    setTimeout(() => { ssidEl.focus(); ssidEl.select(); }, 60);
    ssidEl.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); const pb = $$('footer button', m.ov).pop(); if (pb) pb.click(); } });
  }

  // ---------- Ubah wilayah ONT (ACS bersama) ----------
  function openAssign(dev, det, onDone) {
    const opts = S.regions.map((r) => `<option value="${esc(r)}" ${String(det.region || dev.region || '').toLowerCase() === r.toLowerCase() ? 'selected' : ''}>${esc(r)}</option>`).join('');
    const m = modal('Wilayah ONT', `
      <p class="acs-who"><b>${esc(dev.serial)}</b></p>
      <label class="mod-lbl">Wilayah<select id="acsAsgSel"><option value="">— otomatis (ikuti router / tag) —</option>${opts}</select></label>
      <p class="mod-note">Pulse otomatis memasukkan ONT ke wilayah router yang punya username PPPoE-nya. Pilihan manual di sini mengalahkan otomatis. Cara lain: beri tag <code>wilayah:NamaWilayah</code> di GenieACS. Wilayah juga menentukan siapa (admin wilayah) yang boleh melihat dan mengubah ONT ini.</p>
      <p class="mod-msg" id="acsAsgMsg"></p>`, [
      { text: 'Batal', onClick: ({ close }) => close() },
      { text: 'Simpan', primary: true, onClick: async ({ close }) => {
        const r = await api(`/api/acs/devices/${encodeURIComponent(dev.id)}/region`, 'POST', { src: dev.src, region: $('#acsAsgSel', m.ov).value });
        if (!r.ok) { const e = $('#acsAsgMsg', m.ov); e.className = 'mod-msg err'; e.textContent = r.error || 'Gagal menyimpan.'; return; }
        close(); toast('Wilayah ONT disimpan.', true); if (onDone) await onDone();
      } },
    ]);
  }

  // ---------- Pasang ----------
  function init() {
    mountPanel();
    const tab = $('.tab[data-tab="acs"]');
    if (tab) tab.addEventListener('click', () => { load(false); });
    // muat ulang otomatis tiap 60 detik selama tab ACS dibuka
    setInterval(() => { const p = $('#panel-acs'); if (p && p.classList.contains('active') && !document.hidden && !$('.acs-ov')) load(false); }, 60000);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();

  window.PulseAcs = { load, refreshOverview, openWifiModal };
})();
