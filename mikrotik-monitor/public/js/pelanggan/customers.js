/* Ringkasan pelanggan + modal "Pelanggan Offline" (daftar & statistik per wilayah) */
(function () {
  const ICON = {
    wifi: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.55a11 11 0 0 1 14.08 0"/><path d="M1.42 9a16 16 0 0 1 21.16 0"/><path d="M8.53 16.11a6 6 0 0 1 6.95 0"/><circle cx="12" cy="20" r="1" fill="currentColor"/></svg>',
    wifiOff: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h.01"/><path d="M8.5 16.43a6 6 0 0 1 7 0"/><path d="M5 12.86a10 10 0 0 1 5.17-2.7"/><path d="M19 12.86a10 10 0 0 0-2.0-1.52"/><path d="M2 8.82a15 15 0 0 1 4.17-2.65"/><path d="M10.66 5c4.01-.36 8.14.9 11.34 3.76"/><path d="M2 2l20 20"/></svg>',
    search: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="M21 21l-4.3-4.3"/></svg>',
    clock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>',
    info: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/></svg>',
    chev: '<svg class="chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg>',
    wa: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 11.5a8.4 8.4 0 0 1-12.4 7.4L3 20.5l1.7-5.4A8.4 8.4 0 1 1 21 11.5z"/><path d="M9 8.5c0 3.3 2.7 6 6 6l1.2-1.4-2-1-1 .7a4 4 0 0 1-1.9-1.9l.7-1-1-2z" fill="currentColor" stroke="none"/></svg>',
    ok: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M8 12.5l2.7 2.7L16 9.5"/></svg>',
  };

  const esc = (v) => (v == null ? '' : String(v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])));
  // fetch sendiri: tidak memicu layar login seperti getJSON, dan status HTTP-nya bisa dibaca
  async function fetchJSON(url) {
    const ac = new AbortController(); const tm = setTimeout(() => ac.abort(), 50000);
    let res;
    try { res = await fetch(url, { credentials: 'same-origin', cache: 'no-store', signal: ac.signal }); } finally { clearTimeout(tm); }
    let body = null;
    try { body = await res.json(); } catch (e) { body = null; }
    return { status: res.status, body };
  }
  const REDUCED = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  let customers = [];
  let offlineSeen = new Set();
  let firstLoad = true;
  let fetchedAt = Date.now();
  let modalOpen = false;
  let activeView = 'list';
  const state = { q: '', region: '', area: '', expired: false };
  let allAreas = []; // semua daerah terdaftar: [{name, region}] (dari /api/areas)
  const NOAREA = 'Tanpa daerah';
  const areaOf = (c) => c.area || NOAREA;
  let scope = 'one';
  let routerId = ''; // dipakai saat scope === 'router' (router lain selain yang terhubung)
  let routerInfo = [];

  // ---------- util ----------
  const el = (id) => document.getElementById(id);
  const fmtNum = (n) => Number(n).toLocaleString('id-ID');

  function countUp(node, to) {
    const from = parseInt((node.dataset.v || '0'), 10) || 0;
    node.dataset.v = String(to);
    if (REDUCED || from === to) { node.textContent = fmtNum(to); return; }
    const t0 = performance.now(), dur = 900;
    const step = (t) => {
      const p = Math.min(1, (t - t0) / dur);
      const e = 1 - Math.pow(1 - p, 3);
      node.textContent = fmtNum(Math.round(from + (to - from) * e));
      if (p < 1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }

  function fmtOffline(sec) {
    if (sec === null || sec === undefined) return 'tidak diketahui';
    sec = Math.max(0, Math.floor(sec));
    const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), d = sec % 60;
    if (h >= 48) return `${Math.floor(h / 24)} hari ${h % 24} jam`;
    return `${h} jam ${m} menit ${d} detik`;
  }

  function waLink(phone, name) {
    if (!phone) return '';
    let p = phone.replace(/\D/g, '');
    if (p.startsWith('0')) p = '62' + p.slice(1);
    const text = encodeURIComponent(`Halo ${name}, kami melihat koneksi internet Anda sedang terputus. Apakah ada kendala yang bisa kami bantu?`);
    return `https://wa.me/${p}?text=${text}`;
  }

  // Profil isolir/expired: pakai flag server bila ada, kalau tidak cocokkan nama profil
  // (mis. prof-expire, EXPIRE_PULSE, EXPIRE, isolir).
  const ISOLIR_RE = /(expire|expired|isolir)/i;
  const isIsolir = (c) => !!(c && (c.isolir === true || ISOLIR_RE.test(String(c.profile || ''))));
  const allOffline = () => customers.filter((c) => !c.online);
  const expiredOffline = () => allOffline().filter(isIsolir);
  const offlineList = () => (state.expired ? expiredOffline() : allOffline().filter((c) => !isIsolir(c)));

  // ---------- ringkasan di Overview ----------
  function updateSummary() {
    const total = customers.length;
    const online = customers.filter((c) => c.online).length;
    const offline = total - online;
    countUp(el('custTotalNum'), total);
    countUp(el('custOnline'), online);
    countUp(el('custOffline'), offline);
    el('custPct').textContent = total ? `${Math.round((offline / total) * 100)}% dari total` : '';
    requestAnimationFrame(() => { el('custSplit').firstElementChild.style.width = total ? `${(online / total) * 100}%` : '0%'; });
  }

  let loadError = '';
  function updateWarn() {
    const box = el('custWarn');
    if (!box) return;
    const bad = scope === 'all' ? routerInfo.filter((x) => !x.ok) : [];
    if (loadError) {
      box.hidden = false;
      box.innerHTML = `Data pelanggan gagal dimuat: ${esc(loadError)} <button type="button" class="cust-retry" id="custRetry">Coba lagi</button>`;
      const b = el('custRetry'); if (b) b.onclick = () => { setLoading(true); load(); };
    } else if (bad.length) {
      box.hidden = false;
      box.textContent = `Router tidak terjangkau: ${bad.map((x) => x.label).join(', ')}. Angka di atas belum termasuk router ini.`;
    } else {
      box.hidden = true;
    }
  }
  function setLoading(on) {
    const bar = el('custBar');
    if (bar) bar.classList.toggle('cust-loading', on);
  }

  async function setupScope() {
    try {
      const res = (await fetchJSON('/api/routers')).body;
      const list = (res && res.data) || [];
      let activeId = res && res.active;
      const box = el('custScope');
      if (list.length < 2) { scope = 'one'; box.hidden = true; return; }
      box.hidden = false;
      scope = 'all';
      const sel = el('custScopeSelect');
      const build = () => {
        sel.innerHTML = `<option value="all">Semua router</option>` + list.map((r) =>
          `<option value="${esc(r.id)}">${esc(r.label)}${r.id === activeId ? ' (terhubung)' : ''}</option>`).join('');
      };
      build();
      sel.value = 'all';
      let prev = 'all';
      sel.addEventListener('change', async () => {
        const v = sel.value;
        if (v !== 'all' && v !== activeId) {
          // memilih router lain = benar-benar berpindah koneksi, supaya status "(terhubung)" dan dashboard ikut berubah
          sel.disabled = true; setLoading(true);
          let ok = false, err = '';
          try {
            const r = await fetch(`/api/routers/${encodeURIComponent(v)}/connect`, { method: 'POST' });
            const d = await r.json(); ok = !!d.ok; err = d.error || '';
          } catch (e) { err = 'Tidak bisa menghubungi server aplikasi.'; }
          sel.disabled = false;
          if (!ok) { setLoading(false); sel.value = prev; alert(err || 'Gagal terhubung ke router.'); return; }
          activeId = v; build();
          try { if (typeof window.pulseAfterRouterConnect === 'function') window.pulseAfterRouterConnect(); else { if (typeof startPolling === 'function') startPolling(); if (typeof tick === 'function') tick(); } } catch (e) { /* dashboard menyegarkan sendiri pada siklus berikutnya */ }
        }
        sel.value = v; prev = v;
        if (v === 'all') { scope = 'all'; routerId = ''; } else { scope = 'one'; routerId = ''; }
        firstLoad = true; offlineSeen = new Set();
        setLoading(true);
        load().then((r) => { if (modalOpen && (r === 'ok' || customers.length)) { renderRegions(); renderAreas(); renderList(true); if (activeView === 'stats') renderStats(); if (activeView === 'astats') renderAreaStats(); } });
      });
    } catch (e) { scope = 'one'; }
  }

  // ---------- modal ----------
  function buildModal() {
    const wrap = document.createElement('div');
    wrap.className = 'co-overlay';
    wrap.id = 'coOverlay';
    wrap.innerHTML = `
      <div class="co-modal" role="dialog" aria-modal="true" aria-labelledby="coTitle">
        <div class="co-head">
          <h2 id="coTitle"><span class="ico-wrap ico-wrap--off">${ICON.wifiOff}</span>Pelanggan Offline</h2>
          <p>Daftar pelanggan yang sedang tidak terhubung ke jaringan</p>
          <button class="co-x" id="coX" aria-label="Tutup"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18M6 6l12 12"/></svg></button>
        </div>
        <div class="co-tabs" id="coTabs" role="tablist">
          <button class="co-tab active" data-view="list" role="tab">Daftar Pelanggan</button>
          <button class="co-tab" data-view="stats" role="tab">Statistik per Wilayah</button>
          <button class="co-tab" data-view="astats" role="tab">Statistik per Daerah</button>
          <span class="co-ink" id="coInk"></span>
        </div>
        <div class="co-body">
          <div class="co-view active" id="coViewList">
            <div class="co-sticky" id="coSticky">
            <div class="co-search"><input id="coSearch" type="search" placeholder="Cari username, nama, atau telepon..." autocomplete="off" />${ICON.search}</div>
            <div class="co-filter">
              <span class="co-count">${ICON.wifiOff.replace('<svg', '<svg width="16" height="16"')}<b id="coCount">0</b>&nbsp;<span id="coCountLabel">Pelanggan Offline</span></span>
              <button type="button" class="co-chip" id="coExpired" aria-pressed="false" title="Tampilkan pelanggan yang sudah expired/isolir">${ICON.clock}<span>Expired</span><b id="coExpiredCount">0</b></button>
              <select class="co-select" id="coRegion"><option value="">Semua Wilayah</option></select>
              <select class="co-select" id="coArea"><option value="">Semua Daerah</option></select>
            </div>
            </div>
            <table class="co-table">
              <thead><tr><th>USERNAME</th><th>NAMA</th><th>WILAYAH</th><th>DAERAH</th><th>PAKET</th><th>TERAKHIR AKTIF</th><th>ALASAN</th><th style="text-align:center">AKSI</th></tr></thead>
              <tbody id="coRows"></tbody>
            </table>
          </div>
          <div class="co-view" id="coViewStats"><div class="co-stats" id="coStats"></div></div>
          <div class="co-view" id="coViewAStats"><div class="co-stats" id="coAStats"></div></div>
        </div>
        <div class="co-foot"><span>${ICON.info}<span id="coFootTxt"></span></span><button class="co-close" id="coClose">Tutup</button></div>
      </div>`;
    document.body.appendChild(wrap);

    // tinggi blok cari+filter dipakai agar header tabel menempel tepat di bawahnya
    const stick = el('coSticky');
    const syncStick = () => wrap.style.setProperty('--co-stick', stick.offsetHeight + 'px');
    if (window.ResizeObserver) new ResizeObserver(syncStick).observe(stick);
    window.addEventListener('resize', syncStick);
    requestAnimationFrame(syncStick);

    el('coX').onclick = el('coClose').onclick = closeModal;
    wrap.addEventListener('click', (e) => { if (e.target === wrap) closeModal(); });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && modalOpen) closeModal(); });

    el('coTabs').addEventListener('click', (e) => {
      const b = e.target.closest('.co-tab'); if (b) switchView(b.dataset.view);
    });
    let tmr;
    el('coSearch').addEventListener('input', (e) => {
      clearTimeout(tmr);
      tmr = setTimeout(() => { state.q = e.target.value.trim().toLowerCase(); renderList(true); }, 160);
    });
    el('coRegion').addEventListener('change', (e) => { state.region = e.target.value; renderAreas(); renderList(true); });
    el('coArea').addEventListener('change', (e) => { state.area = e.target.value; renderList(true); });
    el('coExpired').addEventListener('click', () => {
      state.expired = !state.expired;
      const b = el('coExpired');
      b.classList.toggle('active', state.expired);
      b.setAttribute('aria-pressed', String(state.expired));
      renderRegions(); renderAreas(); renderList(true);
      if (activeView === 'stats') renderStats();
      if (activeView === 'astats') renderAreaStats();
    });

    el('coRows').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-detail]'); if (!btn) return;
      const row = el('coRows').querySelector(`tr.co-detail[data-u="${CSS.escape(btn.dataset.detail)}"]`);
      if (!row) return;
      const open = !row.classList.contains('open');
      row.classList.toggle('open', open);
      btn.setAttribute('aria-expanded', String(open));
    });
    el('coStats').addEventListener('click', (e) => {
      const b = e.target.closest('[data-region]'); if (!b) return;
      el('coRegion').value = b.dataset.region; state.region = b.dataset.region; renderAreas();
      switchView('list'); renderList(true);
    });
    el('coAStats').addEventListener('click', (e) => {
      const b = e.target.closest('[data-area]'); if (!b) return;
      el('coArea').value = b.dataset.area; state.area = el('coArea').value;
      switchView('list'); renderList(true);
    });
  }

  function moveInk() {
    const t = el('coTabs').querySelector('.co-tab.active'), ink = el('coInk');
    ink.style.left = t.offsetLeft + 'px'; ink.style.width = t.offsetWidth + 'px';
  }

  function switchView(v) {
    activeView = v;
    el('coTabs').querySelectorAll('.co-tab').forEach((t) => t.classList.toggle('active', t.dataset.view === v));
    el('coViewList').classList.toggle('active', v === 'list');
    el('coViewStats').classList.toggle('active', v === 'stats');
    el('coViewAStats').classList.toggle('active', v === 'astats');
    moveInk();
    if (v === 'stats') renderStats();
    if (v === 'astats') renderAreaStats();
  }

  function renderRegions() {
    const sel = el('coRegion'), cur = state.region;
    const regs = [...new Set(offlineList().map((c) => c.region))].sort((a, b) => a.localeCompare(b, 'id'));
    sel.innerHTML = '<option value="">Semua Wilayah</option>' + regs.map((r) => `<option value="${esc(r)}">${esc(r)}</option>`).join('');
    sel.value = regs.includes(cur) ? cur : '';
    state.region = sel.value;
  }

  // Dropdown daerah: SEMUA daerah terdaftar + yang dipakai pelanggan, dengan jumlah offline masing-masing.
  // Kalau wilayah dipilih, hanya daerah milik wilayah itu (+ daerah umum tanpa wilayah).
  function renderAreas() {
    const sel = el('coArea'), cur = state.area;
    const inRegion = (c) => !state.region || c.region === state.region;
    const offBy = {}; offlineList().filter(inRegion).forEach((c) => { const a = areaOf(c); offBy[a] = (offBy[a] || 0) + 1; });
    const names = new Set();
    allAreas.forEach((a) => { if (!state.region || !a.region || a.region.toLowerCase() === state.region.toLowerCase()) names.add(a.name); });
    customers.filter(inRegion).forEach((c) => names.add(areaOf(c)));
    const list = [...names].filter((n) => n !== NOAREA).sort((a, b) => a.localeCompare(b, 'id', { numeric: true }));
    list.push(NOAREA);
    sel.innerHTML = '<option value="">Semua Daerah</option>' + list.map((n) => `<option value="${esc(n)}">${esc(n)} (${fmtNum(offBy[n] || 0)})</option>`).join('');
    sel.value = list.includes(cur) ? cur : '';
    state.area = sel.value;
  }

  function filtered() {
    return offlineList()
      .filter((c) => !state.region || c.region === state.region)
      .filter((c) => !state.area || areaOf(c) === state.area)
      .filter((c) => !state.q || [c.username, c.name, c.phone, c.router, c.area].some((x) => (x || '').toLowerCase().includes(state.q)))
      .sort((a, b) => (a.offlineSec ?? 1e12) - (b.offlineSec ?? 1e12));
  }

  function renderList(animate) {
    const list = filtered();
    const tbody = el('coRows');
    const expCount = expiredOffline().length;
    countUp(el('coCount'), list.length);
    const lbl = el('coCountLabel'); if (lbl) lbl.textContent = state.expired ? 'Pelanggan Expired' : 'Pelanggan Offline';
    const eb = el('coExpiredCount'); if (eb) eb.textContent = fmtNum(expCount);
    const expBtn = el('coExpired'); if (expBtn) { expBtn.classList.toggle('active', state.expired); expBtn.setAttribute('aria-pressed', String(state.expired)); }
    el('coFootTxt').textContent = state.expired
      ? `${fmtNum(list.length)} pelanggan isolir/expired sedang offline`
      : `${fmtNum(offlineList().length)} pelanggan offline` + (expCount ? ` · ${fmtNum(expCount)} isolir (klik Expired)` : '');
    if (!list.length) {
      const empty = state.expired
        ? { t: 'Tidak ada pelanggan expired', d: 'Semua pelanggan dengan profil isolir sedang online atau belum ada yang expired.' }
        : { t: state.q || state.region || state.area ? 'Tidak ada hasil' : 'Semua pelanggan online', d: state.q || state.region || state.area ? 'Coba kata kunci, wilayah, atau daerah lain.' : 'Tidak ada pelanggan yang terputus saat ini.' };
      tbody.innerHTML = `<tr><td colspan="8"><div class="co-empty">${ICON.ok}<div><b>${empty.t}</b></div><div>${empty.d}</div></div></td></tr>`;
      return;
    }
    const openSet = new Set([...tbody.querySelectorAll('tr.co-detail.open')].map((r) => r.dataset.u));
    tbody.innerHTML = list.map((c, i) => {
      const fresh = !animate && !firstLoad && !offlineSeen.has(c.username);
      const wa = waLink(c.phone, c.name);
      const dup = String(c.username).trim().toLowerCase() === String(c.name || '').trim().toLowerCase();
      const cls = 'co-row' + (fresh ? ' flash' : '');
      const style = animate ? `style="--i:${Math.min(i, 14)}"` : 'style="animation:none"';
      return `<tr class="${cls}" ${style}>
        <td class="co-user${dup ? ' co-dup' : ''}">${esc(c.username)}</td>
        <td class="co-name"><span class="co-nm">${esc(c.name)}</span><span class="co-un${dup ? ' co-dup' : ''}">${esc(c.username)}</span><div class="co-m"><div class="co-m1"><span class="co-time">${ICON.clock}<span class="co-t"${c.offlineSec == null ? '' : ` data-sec="${c.offlineSec}" data-at="${fetchedAt}"`}>${esc(fmtOffline(c.offlineSec))}</span></span><span class="co-m-rs">${esc(c.reason || '—')}</span><span class="co-m-pkg">${esc(c.profile)}</span></div><div class="co-m2">${esc(c.region)}${scope !== 'one' && scope !== 'router' && c.router ? `<small class="co-sub">${esc(c.router)}</small>` : ''}${c.area ? ' · ' + esc(c.area) : ''}</div></div></td>
        <td class="co-muted" data-label="Wilayah">${esc(c.region)}${scope !== 'one' && scope !== 'router' && c.router ? `<small class="co-sub">${esc(c.router)}</small>` : ''}</td>
        <td data-label="Daerah">${c.area ? esc(c.area) : '<span class="co-muted">—</span>'}</td>
        <td data-label="Paket">${esc(c.profile)}</td>
        <td data-label="Terakhir aktif"><span class="co-time">${ICON.clock}<span class="co-t"${c.offlineSec == null ? '' : ` data-sec="${c.offlineSec}" data-at="${fetchedAt}"`}>${esc(fmtOffline(c.offlineSec))}</span></span></td>
        <td class="co-reason" data-label="Alasan">${esc(c.reason || '—')}</td>
        <td><div class="co-actions">
          <button class="co-btn" title="Detail" aria-label="Detail" data-detail="${esc(c.username)}" aria-expanded="${openSet.has(c.username)}">${ICON.info}Detail</button>
          ${wa ? `<a class="co-btn co-btn--wa" title="WhatsApp" aria-label="WhatsApp" href="${wa}" target="_blank" rel="noopener">${ICON.wa}WA</a>` : `<span class="co-btn co-btn--wa" aria-disabled="true" title="Nomor telepon tidak ada di comment">${ICON.wa}WA</span>`}
        </div></td>
      </tr>
      <tr class="co-detail${openSet.has(c.username) ? ' open' : ''}" data-u="${esc(c.username)}"><td colspan="8"><div class="co-detail-in"><div><dl class="co-detail-grid">
        <div><dt>Caller ID terakhir</dt><dd>${esc(c.callerId || '—')}</dd></div>
        <div><dt>Terakhir logout</dt><dd>${esc(c.lastLoggedOut || '—')}</dd></div>
        <div><dt>Telepon</dt><dd>${esc(c.phone || '—')}</dd></div>
        <div><dt>Comment</dt><dd>${esc(c.comment || '—')}</dd></div>
      </dl></div></div></td></tr>`;
    }).join('');
  }

  function renderStats() {
    const off = offlineList();
    const mode = state.expired ? 'expired' : 'offline';
    const totalBy = {};
    customers.forEach((c) => { totalBy[c.region] = (totalBy[c.region] || 0) + 1; });
    const offBy = {};
    off.forEach((c) => { offBy[c.region] = (offBy[c.region] || 0) + 1; });
    const rows = Object.keys(offBy).map((r) => ({ r, off: offBy[r], total: totalBy[r] })).sort((a, b) => b.off - a.off);
    const max = rows.length ? rows[0].off : 1;
    const box = el('coStats');
    box.innerHTML = rows.map((x, i) => `
      <button class="co-stat" style="--i:${Math.min(i, 14)}" data-region="${esc(x.r)}">
        <span class="co-stat-name">${esc(x.r)}</span>
        <span class="co-bar"><i style="--i:${Math.min(i, 14)}" data-w="${(x.off / max) * 100}"></i></span>
        <span class="co-stat-n"><b>${fmtNum(x.off)}</b> ${mode} dari ${fmtNum(x.total)} (${Math.round((x.off / x.total) * 100)}%)</span>
      </button>`).join('') || `<div class="co-empty">${ICON.ok}<div><b>${state.expired ? 'Tidak ada pelanggan expired' : 'Semua pelanggan online'}</b></div></div>`;
    requestAnimationFrame(() => requestAnimationFrame(() => box.querySelectorAll('.co-bar i').forEach((b) => { b.style.width = b.dataset.w + '%'; })));
  }

  function renderAreaStats() {
    const off = offlineList();
    const mode = state.expired ? 'expired' : 'offline';
    const totalBy = {}, offBy = {};
    customers.forEach((c) => { const a = areaOf(c); totalBy[a] = (totalBy[a] || 0) + 1; });
    off.forEach((c) => { const a = areaOf(c); offBy[a] = (offBy[a] || 0) + 1; });
    allAreas.forEach((a) => { if (totalBy[a.name] === undefined) totalBy[a.name] = 0; });
    const rows = Object.keys(totalBy).map((r) => ({ r, off: offBy[r] || 0, total: totalBy[r] }))
      .sort((a, b) => b.off - a.off || a.r.localeCompare(b.r, 'id', { numeric: true }));
    const max = Math.max(1, ...rows.map((x) => x.off));
    const box = el('coAStats');
    box.innerHTML = rows.map((x, i) => `
      <button class="co-stat" style="--i:${Math.min(i, 14)}" data-area="${esc(x.r)}">
        <span class="co-stat-name">${esc(x.r)}</span>
        <span class="co-bar"><i style="--i:${Math.min(i, 14)}" data-w="${(x.off / max) * 100}"></i></span>
        <span class="co-stat-n"><b>${fmtNum(x.off)}</b> ${mode} dari ${fmtNum(x.total)} (${x.total ? Math.round((x.off / x.total) * 100) : 0}%)</span>
      </button>`).join('') || `<div class="co-empty">${ICON.ok}<div><b>${state.expired ? 'Tidak ada pelanggan expired' : 'Belum ada data daerah'}</b></div></div>`;
    requestAnimationFrame(() => requestAnimationFrame(() => box.querySelectorAll('.co-bar i').forEach((b) => { b.style.width = b.dataset.w + '%'; })));
  }

  function openModal() {
    if (!el('coOverlay')) buildModal();
    modalOpen = true;
    const ov = el('coOverlay');
    ov.classList.remove('closing');
    el('coSearch').value = ''; state.q = ''; state.region = ''; state.area = ''; state.expired = false;
    const eb = el('coExpired'); if (eb) { eb.classList.remove('active'); eb.setAttribute('aria-pressed', 'false'); }
    el('coRows').innerHTML = Array.from({ length: 6 }, () => `<tr class="co-skel">${'<td><i></i></td>'.repeat(8)}</tr>`).join('');
    requestAnimationFrame(() => { ov.classList.add('open'); switchView('list'); });
    Promise.all([load(), loadAreas()]).then(([r]) => {
      if (r === 'ok' || customers.length) { renderRegions(); renderAreas(); renderList(true); if (activeView === 'stats') renderStats(); if (activeView === 'astats') renderAreaStats(); }
      else if (r === 'wait') { loadError = 'belum terhubung ke router'; showModalError(); loadError = ''; }
    });
    document.body.style.overflow = 'hidden';
  }

  function closeModal() {
    const ov = el('coOverlay'); modalOpen = false;
    ov.classList.add('closing'); ov.classList.remove('open');
    document.body.style.overflow = '';
    setTimeout(() => ov.classList.remove('closing'), 320);
  }

  // ---------- data ----------
  // return: 'ok' | 'wait' (belum login / belum terhubung ke router) | 'error'
  // daftar semua daerah (hanya yang boleh dilihat akun ini); gagal = pakai daerah dari data pelanggan saja
  async function loadAreas() {
    try {
      const { body } = await fetchJSON('/api/areas');
      if (body && body.ok && Array.isArray(body.data)) allAreas = body.data.filter((a) => a && a.name).map((a) => ({ name: a.name, region: a.region || '' }));
    } catch (e) { /* abaikan */ }
  }

  async function load() {
    try {
      const { status, body } = await fetchJSON('/api/ppp/customers' + (scope === 'all' ? '?scope=all' : scope === 'router' ? '?router=' + encodeURIComponent(routerId) : ''));
      if (status === 401) { setLoading(true); const p = el('custPct'); if (p) p.textContent = 'menunggu koneksi router…'; return 'wait'; }
      if (!body || !body.ok) {
        loadError = status === 404
          ? 'HTTP 404 — endpoint pelanggan tidak ada di server (pakai server.js terbaru, lalu restart)'
          : ((body && body.error) || `HTTP ${status}`);
        setLoading(false); updateWarn();
        if (status === 404) await fallbackFromActive();
        if (modalOpen && !customers.length) showModalError();
        return 'error';
      }
      loadError = '';
      setLoading(false);
      const prevOffline = new Set(offlineList().map((c) => c.username));
      customers = body.data || [];
      fetchedAt = Date.now();
      routerInfo = body.routers || [];
      updateSummary();
      updateWarn();
      if (modalOpen) {
        renderRegions(); renderAreas();
        offlineSeen = prevOffline;
        renderList(false);
        if (activeView === 'stats') renderStats();
      }
      offlineSeen = new Set(offlineList().map((c) => c.username));
      firstLoad = false;
      return 'ok';
    } catch (e) {
      loadError = e && e.name === 'AbortError' ? 'router terlalu lama merespons (lebih dari 50 detik)' : 'tidak bisa menghubungi server';
      setLoading(false); updateWarn();
      if (modalOpen && !customers.length) showModalError();
      return 'error';
    }
  }

  // Server lama tanpa /api/ppp/customers: minimal tampilkan jumlah PPPoE yang sedang online
  async function fallbackFromActive() {
    try {
      const { body } = await fetchJSON('/api/ppp/active');
      if (!body || !body.ok) return;
      countUp(el('custOnline'), (body.data || []).length);
      el('custTotalNum').textContent = '—';
      el('custOffline').textContent = '—';
      el('custPct').textContent = 'hanya data online';
    } catch (e) { /* abaikan */ }
  }

  function showModalError() {
    const tb = el('coRows');
    if (tb) tb.innerHTML = `<tr><td colspan="8"><div class="co-empty"><div><b>Gagal memuat pelanggan</b></div><div>${esc(loadError)}</div></div></td></tr>`;
  }

  // durasi offline berdetak tiap detik selama modal terbuka
  setInterval(() => {
    if (!modalOpen) return;
    const now = Date.now();
    document.querySelectorAll('#coRows .co-t[data-sec]').forEach((n) => {
      n.textContent = fmtOffline(Number(n.dataset.sec) + (now - Number(n.dataset.at)) / 1000);
    });
  }, 1000);

  // Muat berulang: cepat (4 dtk) selagi belum berhasil/belum terhubung, lalu tiap 15 dtk.
  // Tidak bergantung pada variabel milik app.js, jadi tetap jalan walau layout dashboard diubah.
  async function cycle() {
    const r = await load();
    setTimeout(cycle, r === 'ok' ? 15000 : r === 'wait' ? 4000 : 8000);
  }

  function init() {
    const btn = el('custOfflineBtn');
    if (!btn) return;
    btn.addEventListener('click', openModal);
    setLoading(true);
    setupScope().finally(cycle);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();
