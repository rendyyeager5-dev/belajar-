/* Pulse UI kit: set ikon SVG (tanpa emoji) + dropdown modern yang otomatis menggantikan <select> bawaan.
   Select asli tetap ada (tersembunyi) sehingga semua kode lama yang membaca .value / event "change" tetap jalan. */
(function () {
  const P = {
    plus: '<path d="M12 5v14M5 12h14"/>',
    edit: '<path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/>',
    x: '<path d="M18 6 6 18M6 6l12 12"/>',
    check: '<path d="M20 6 9 17l-5-5"/>',
    chevron: '<path d="m6 9 6 6 6-6"/>',
    user: '<path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/>',
    users: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75"/>',
    mail: '<rect width="20" height="16" x="2" y="4" rx="2"/><path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7"/>',
    phone: '<path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72c.13.96.36 1.9.7 2.81a2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45c.91.34 1.85.57 2.81.7A2 2 0 0 1 22 16.92z"/>',
    key: '<circle cx="7.5" cy="15.5" r="5.5"/><path d="m21 2-9.6 9.6M15.5 7.5l3 3L22 7l-3-3"/>',
    shield: '<path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/>',
    pin: '<path d="M20 10c0 6-8 12-8 12s-8-6-8-12a8 8 0 0 1 16 0Z"/><circle cx="12" cy="10" r="3"/>',
    zap: '<path d="M13 2 3 14h9l-1 8 10-12h-9l1-8z"/>',
    package: '<path d="m7.5 4.27 9 5.15"/><path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z"/><path d="m3.3 7 8.7 5 8.7-5M12 22V12"/>',
    up: '<path d="m5 12 7-7 7 7M12 19V5"/>',
    down: '<path d="M12 5v14m7-7-7 7-7-7"/>',
    router: '<rect width="20" height="8" x="2" y="14" rx="2"/><path d="M6.01 18H6M10.01 18H10M15 10v4M17.84 7.17a4 4 0 0 0-5.66 0M20.66 4.34a8 8 0 0 0-11.31 0"/>',
    server: '<rect width="20" height="8" x="2" y="2" rx="2"/><rect width="20" height="8" x="2" y="14" rx="2"/><path d="M6 6h.01M6 18h.01"/>',
    globe: '<circle cx="12" cy="12" r="10"/><path d="M2 12h20M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/>',
    eye: '<path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/>',
    eyeOff: '<path d="M9.88 9.88a3 3 0 1 0 4.24 4.24M10.73 5.08A10.43 10.43 0 0 1 12 5c7 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68M6.61 6.61A13.53 13.53 0 0 0 2 12s3 7 10 7a9.74 9.74 0 0 0 5.39-1.61M2 2l20 20"/>',
    trash: '<path d="M3 6h18M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2M10 11v6M14 11v6"/>',
    alert: '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/><path d="M12 9v4M12 17h.01"/>',
    ban: '<circle cx="12" cy="12" r="10"/><path d="m4.9 4.9 14.2 14.2"/>',
    calendar: '<rect width="18" height="18" x="3" y="4" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/>',
    sliders: '<path d="M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M1 14h6M9 8h6M17 16h6"/>',
    search: '<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>',
    database: '<ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M3 5v14a9 3 0 0 0 18 0V5"/><path d="M3 12a9 3 0 0 0 18 0"/>',
    network: '<rect x="16" y="16" width="6" height="6" rx="1"/><rect x="2" y="16" width="6" height="6" rx="1"/><rect x="9" y="2" width="6" height="6" rx="1"/><path d="M5 16v-3a1 1 0 0 1 1-1h12a1 1 0 0 1 1 1v3M12 12V8"/>',
    lock: '<rect width="18" height="11" x="3" y="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>',
    save: '<path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/><path d="M17 21v-8H7v8M7 3v5h8"/>',
    info: '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4M12 8h.01"/>',
    checkCircle: '<circle cx="12" cy="12" r="10"/><path d="m9 12 2 2 4-4"/>',
    arrowRight: '<path d="M5 12h14M12 5l7 7-7 7"/>',
    tag: '<path d="M12.59 2.59A2 2 0 0 0 11.17 2H4a2 2 0 0 0-2 2v7.17a2 2 0 0 0 .59 1.42l8.82 8.82a2 2 0 0 0 2.82 0l7.18-7.18a2 2 0 0 0 0-2.82z"/><path d="M7 7h.01"/>',
    refresh: '<path d="M21 12a9 9 0 1 1-3-6.7L21 8"/><path d="M21 3v5h-5"/>',
    wifi: '<path d="M5 12.55a11 11 0 0 1 14.08 0"/><path d="M1.42 9a16 16 0 0 1 21.16 0"/><path d="M8.53 16.11a6 6 0 0 1 6.95 0"/><path d="M12 20h.01"/>',
    userCog: '<circle cx="9" cy="7" r="4"/><path d="M3 21v-2a4 4 0 0 1 4-4h4M19 15v1.5M19 21.5V23M22.1 16.75l-1.3.75M17.2 20.5l-1.3.75M22.1 21.25l-1.3-.75M17.2 17.5l-1.3-.75"/><circle cx="19" cy="19" r="2.5"/>',
    clock: '<circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/>',
    copy: '<rect width="14" height="14" x="8" y="8" rx="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>',
    history: '<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5M12 7v5l3 2"/>',
    stop: '<rect x="6" y="6" width="12" height="12" rx="2"/>',
    activity: '<path d="M22 12h-4l-3 9L9 3l-3 9H2"/>',
  };
  const icon = (n, size, cls) => `<svg class="ui-i${cls ? ' ' + cls : ''}" width="${size || 18}" height="${size || 18}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${P[n] || ''}</svg>`;
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  // ---------- Dropdown modern ----------
  const valueDesc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');
  const idxDesc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'selectedIndex');
  let openMenu = null;
  function closeMenu() {
    if (!openMenu) return;
    openMenu.menu.remove(); openMenu.btn.setAttribute('aria-expanded', 'false'); openMenu.wrap.classList.remove('is-open');
    openMenu = null;
  }
  // Layar sentuh (HP/tablet): pilihan cukup di-tap, kotak cari tidak dibuka otomatis supaya keyboard tidak muncul
  const isTouch = () => !!(window.matchMedia && window.matchMedia('(hover: none), (pointer: coarse)').matches);
  document.addEventListener('pointerdown', (e) => { if (openMenu && !openMenu.menu.contains(e.target) && !openMenu.wrap.contains(e.target)) closeMenu(); }, true);
  // Menu mengikuti tombolnya saat layar di-scroll / ukuran berubah (mis. keyboard HP muncul), bukan langsung ditutup
  function placeMenu() {
    if (!openMenu) return;
    const { menu, btn } = openMenu;
    const r = btn.getBoundingClientRect();
    const vh = (window.visualViewport && window.visualViewport.height) || window.innerHeight;
    if (r.bottom < 0 || r.top > vh) { closeMenu(); return; } // tombol sudah keluar layar
    const mh = Math.min(menu.offsetHeight, 320);
    const below = vh - r.bottom, up = below < mh + 16 && r.top > below;
    menu.style.minWidth = r.width + 'px';
    menu.style.left = Math.max(8, Math.min(r.left, window.innerWidth - menu.offsetWidth - 8)) + 'px';
    menu.style.top = (up ? Math.max(8, r.top - mh - 6) : Math.min(r.bottom + 6, Math.max(8, vh - mh - 8))) + 'px';
    menu.classList.toggle('is-up', up);
  }
  let lastW = window.innerWidth;
  window.addEventListener('resize', () => {
    if (!openMenu) { lastW = window.innerWidth; return; }
    if (window.innerWidth !== lastW) { lastW = window.innerWidth; closeMenu(); return; } // rotasi layar
    placeMenu();
  });
  if (window.visualViewport) window.visualViewport.addEventListener('resize', placeMenu);
  window.addEventListener('scroll', (e) => { if (openMenu && !openMenu.menu.contains(e.target)) placeMenu(); }, true);

  // "Nama (terhubung)" / "Nama (default)" di teks option diubah jadi lencana
  function parseOpt(o) {
    let label = o.textContent.trim(), badge = o.dataset.badge || '';
    const m = label.match(/^(.*?)\s*\((terhubung|default)\)\s*$/i);
    if (m && !badge) { label = m[1]; badge = m[2][0].toUpperCase() + m[2].slice(1).toLowerCase(); }
    return { value: o.value, label, badge, sub: o.dataset.sub || '', icon: o.dataset.icon || '', disabled: o.disabled, selected: o.selected };
  }

  function enhance(sel) {
    if (sel.dataset.ps || sel.multiple || sel.size > 1 || sel.hasAttribute('data-native') || !sel.parentNode) return;
    sel.dataset.ps = '1';
    const wrap = document.createElement('div');
    wrap.className = 'ps' + (sel.classList.contains('co-select') || sel.classList.contains('search') ? ' ps--inline' : '');
    sel.parentNode.insertBefore(wrap, sel);
    wrap.appendChild(sel);
    sel.classList.add('ps-native'); sel.tabIndex = -1;
    const btn = document.createElement('button');
    btn.type = 'button'; btn.className = 'ps-btn'; btn.setAttribute('aria-haspopup', 'listbox'); btn.setAttribute('aria-expanded', 'false');
    if (sel.getAttribute('aria-label')) btn.setAttribute('aria-label', sel.getAttribute('aria-label'));
    wrap.appendChild(btn);

    const items = () => [...sel.options].map(parseOpt);
    function paint() {
      const cur = items().find((o) => o.selected) || items()[0];
      const ph = !cur || cur.value === '';
      btn.disabled = sel.disabled;
      wrap.classList.toggle('is-disabled', sel.disabled);
      btn.innerHTML = `${cur && cur.icon ? icon(cur.icon, 16, 'ps-lead') : ''}<span class="ps-val${ph ? ' is-ph' : ''}">${esc(cur ? cur.label : '')}</span>${cur && cur.badge ? `<span class="ps-badge">${esc(cur.badge)}</span>` : ''}${icon('chevron', 16, 'ps-chev')}`;
    }
    function choose(v) {
      valueDesc.set.call(sel, v);
      paint(); closeMenu(); if (!isTouch()) btn.focus({ preventScroll: true });
      sel.dispatchEvent(new Event('input', { bubbles: true }));
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    }
    function open() {
      if (sel.disabled) return;
      if (openMenu && openMenu.btn === btn) { closeMenu(); return; }
      closeMenu();
      const list = items();
      if (!list.length) return;
      const menu = document.createElement('div');
      menu.className = 'ps-menu'; menu.setAttribute('role', 'listbox');
      const searchable = list.length > 7 && !isTouch(); // di HP cukup scroll & tap, tanpa keyboard
      menu.innerHTML = (searchable ? `<div class="ps-search">${icon('search', 15)}<input type="text" placeholder="Cari…" autocomplete="off"/></div>` : '') +
        `<div class="ps-list">${list.map((o, i) => `<button type="button" role="option" class="ps-opt${o.selected ? ' is-sel' : ''}" data-i="${i}" ${o.disabled ? 'disabled' : ''} aria-selected="${o.selected}">
          ${o.icon ? icon(o.icon, 16, 'ps-lead') : ''}<span class="ps-txt"><span class="ps-lbl">${esc(o.label)}</span>${o.sub ? `<span class="ps-sub">${esc(o.sub)}</span>` : ''}</span>${o.badge ? `<span class="ps-badge">${esc(o.badge)}</span>` : ''}${o.selected ? icon('check', 16, 'ps-tick') : ''}</button>`).join('')}</div>`;
      document.body.appendChild(menu);
      wrap.classList.add('is-open'); btn.setAttribute('aria-expanded', 'true');
      openMenu = { menu, btn, wrap };
      placeMenu();
      const optEls = () => [...menu.querySelectorAll('.ps-opt:not([disabled]):not([hidden])')];
      menu.addEventListener('click', (e) => { const b = e.target.closest('.ps-opt'); if (b) choose(list[+b.dataset.i].value); });
      const focusOpt = (d) => { const els = optEls(); if (!els.length) return; const i = els.indexOf(document.activeElement); els[(i + d + els.length) % els.length].focus(); };
      menu.addEventListener('keydown', (e) => {
        if (e.key === 'ArrowDown') { e.preventDefault(); focusOpt(1); }
        else if (e.key === 'ArrowUp') { e.preventDefault(); focusOpt(-1); }
        else if (e.key === 'Escape') { e.preventDefault(); closeMenu(); btn.focus(); }
      });
      const si = menu.querySelector('.ps-search input');
      if (si) {
        si.addEventListener('input', () => { const q = si.value.trim().toLowerCase(); menu.querySelectorAll('.ps-opt').forEach((b) => { b.hidden = q && !list[+b.dataset.i].label.toLowerCase().includes(q); }); });
        si.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); const f = optEls()[0]; if (f) f.click(); } });
        si.focus({ preventScroll: true });
      } else if (!isTouch()) { const s = menu.querySelector('.is-sel') || optEls()[0]; if (s) s.focus({ preventScroll: true }); }
      const sc = menu.querySelector('.is-sel'); if (sc) sc.scrollIntoView({ block: 'nearest' });
    }
    btn.addEventListener('click', open);
    btn.addEventListener('keydown', (e) => { if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); open(); } });
    sel.addEventListener('focus', () => btn.focus());
    // perubahan dari kode lama (innerHTML / .value / disabled) ikut tersinkron
    Object.defineProperty(sel, 'value', { get() { return valueDesc.get.call(sel); }, set(v) { valueDesc.set.call(sel, v); paint(); }, configurable: true });
    Object.defineProperty(sel, 'selectedIndex', { get() { return idxDesc.get.call(sel); }, set(v) { idxDesc.set.call(sel, v); paint(); }, configurable: true });
    new MutationObserver(paint).observe(sel, { childList: true, subtree: true, attributes: true, characterData: true, attributeFilter: ['disabled', 'selected', 'data-badge', 'value'] });
    sel.addEventListener('change', paint);
    paint();
  }
  function scan(root) { (root.querySelectorAll ? root.querySelectorAll('select') : []).forEach(enhance); if (root.tagName === 'SELECT') enhance(root); }
  const start = () => {
    scan(document);
    new MutationObserver((ms) => ms.forEach((m) => m.addedNodes.forEach((n) => { if (n.nodeType === 1) scan(n); }))).observe(document.body, { childList: true, subtree: true });
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();

  window.PulseUI = { icon, esc, enhance, closeMenu };
})();

/* Tombol Informasi oranye + modal: teks/box informasi panjang di halaman diringkas menjadi tombol. */
(function () {
  if (window.PulseInfo) return;
  const icon = (n, s) => (window.PulseUI ? window.PulseUI.icon(n, s) : '');
  let seq = 0;
  function openInfo(title, html) {
    document.querySelectorAll('.mod-overlay.pnc-info-ov').forEach((o) => o.remove());
    const ov = document.createElement('div');
    ov.className = 'mod-overlay pnc-info-ov';
    const hid = 'pncInfoTitle' + (++seq);
    ov.innerHTML = `<div class="mod-dialog" role="dialog" aria-modal="true" aria-labelledby="${hid}">
      <header><span class="ui-hico">${icon('info', 20)}</span><h3 id="${hid}">${title || 'Informasi'}</h3><button type="button" class="mod-x" aria-label="Tutup">${icon('x', 18)}</button></header>
      <div class="mod-body"><div class="pnc-info-body"><div class="pkc-note blue"><span class="pkc-ni">${icon('info', 18)}</span><div>${html || ''}</div></div></div></div>
      <footer><button type="button" class="btn-login" style="flex:0 0 auto;width:auto;padding:10px 18px">Mengerti</button></footer></div>`;
    const close = () => {
      if (ov.classList.contains('closing')) return;
      ov.classList.add('closing');
      setTimeout(() => ov.remove(), 150);
    };
    ov.querySelector('.mod-x').onclick = close;
    ov.querySelector('footer .btn-login').onclick = close;
    ov.addEventListener('mousedown', (e) => { if (e.target === ov) close(); });
    document.body.appendChild(ov);
    const ok = ov.querySelector('footer .btn-login');
    if (ok) { try { ok.focus({ preventScroll: true }); } catch (_) { /* abaikan */ } }
  }
  window.PulseInfo = { open: openInfo };

  const INFO_SEL = 'p.mod-note, p.muted';
  const SKIP_SEL = 'table, label, .mod-overlay, .card-head, .mod-msg, .ui-msg, .pkc-form, .pkc-note, .pc-card, .olt-onu, .ac-row, .co-modal, .mod-actions, .mod-toolbar, .as-head, .as-tabs, .as-nav, .as-actions, .pg-bar, #ivPager, #pcPager, #pcStats, #oltStats, #pkStats, #nasList, #vpnStatus, .dt-sec, .dt-chips, .dt-conn, .login-overlay, [id$="Msg"], [id$="Hint"]';
  const BAD_RE = /^(memuat|belum ada|tidak ada|kosong\.?$|pilih |klik |tekan |halaman |menampilkan|total |tampil|saat ini|contoh|—|-)/i;

  function eligible(el) {
    if (!el || el.nodeType !== 1 || !el.matches(INFO_SEL)) return false;
    if (el.dataset.pnc === '1' || el.id || el.querySelector('[id]')) return false;
    if (el.querySelector('a[href], button, input, select, textarea')) return false;
    if (el.closest(SKIP_SEL)) return false;
    const panel = el.closest('section.panel');
    if (!panel || panel.id === 'panel-pppoe') return false;
    const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
    if (text.length < 30 || BAD_RE.test(text)) return false;
    return true;
  }
  function titleFor(el) {
    const card = el.closest('.card, .as-card');
    const h = card && card.querySelector('.card-head h2, .card-head h3, h3, h4');
    if (h) {
      const t = (h.textContent || '').replace(/\s+/g, ' ').trim();
      if (t) return 'Informasi — ' + t.slice(0, 80);
    }
    return 'Informasi';
  }
  const SEP = '<div class="pnc-info-sep"></div>';
  function convert(el) {
    const html = el.innerHTML;
    const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
    const host = el.closest('.card, .as-card') || el.closest('section.panel');
    // Satu tombol "Informasi" per kartu/panel: catatan lain digabung ke tombol yang sama supaya tidak menumpuk.
    const existing = host && [...host.children].find((c) => c.classList && c.classList.contains('pnc-info-row'));
    if (existing) {
      const b = existing.querySelector('.pnc-info-btn');
      if (b) {
        b._pncParts = (b._pncParts || []).concat(html);
        const n = b._pncParts.length;
        b.title = `${n} informasi — ` + (b._pncParts[0] || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 150);
        const sp = b.querySelector('span'); if (sp) sp.textContent = `Informasi (${n})`;
      }
      el.remove();
      return;
    }
    const row = document.createElement('div');
    row.className = 'pnc-info-row';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'pkc-btn warn pnc-info-btn';
    btn.innerHTML = icon('info', 16) + '<span>Informasi</span>';
    btn.title = text.slice(0, 180);
    btn.setAttribute('aria-label', 'Informasi: ' + text.slice(0, 90));
    const title = titleFor(el);
    btn._pncParts = [html];
    btn.addEventListener('click', () => openInfo(title, btn._pncParts.join(SEP)));
    row.appendChild(btn);
    el.replaceWith(row);
    // Tombol Informasi selalu diletakkan di bagian atas kartu/panel, bukan di bawah konten.
    if (host && host !== row.parentElement) {
      const head = [...host.children].find((c) => c.matches('.card-head, .ops-toolbar, .as-head, .as-tabs, header'));
      if (head) head.after(row); else host.prepend(row);
    } else if (host) {
      const head = [...host.children].find((c) => c.matches('.card-head, .ops-toolbar, .as-head, .as-tabs, header') && c !== row);
      if (head) head.after(row);
    }
  }
  function scan(root) {
    if (!root || root.nodeType !== 1) return;
    if (eligible(root)) { convert(root); return; }
    root.querySelectorAll(INFO_SEL).forEach((el) => { if (eligible(el)) convert(el); });
  }
  function boot() {
    scan(document.body);
    new MutationObserver((ms) => {
      for (const m of ms) for (const n of m.addedNodes) { if (n.nodeType === 1) scan(n); }
    }).observe(document.body, { childList: true, subtree: true });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot); else boot();
})();

/* Animasi ikon saat tombol diklik: ikon di dalam tombol/tab/menu melenting singkat */
(function () {
  const SEL = 'button, a.co-btn, .m-item, .m-subitem, .m-pm-item, .tab, .pc-sm, .ui-link';
  document.addEventListener('click', (e) => {
    if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const b = e.target.closest(SEL);
    if (!b || b.disabled || b.closest('.m-bottom, .ps-list')) return;
    const svg = b.querySelector('svg');
    if (!svg) return;
    svg.classList.remove('ico-tap');
    void svg.getBoundingClientRect(); // restart animasi bila diklik berulang
    svg.classList.add('ico-tap');
    setTimeout(() => svg.classList.remove('ico-tap'), 600);
  }, true);
})();

/* Pintasan keyboard untuk semua modal (.mod-overlay) di PC/laptop:
   Esc = batal/tutup, Enter = tombol utama (Simpan/Ya). Tidak aktif saat sedang mengetik di kolom teks panjang (textarea),
   saat dropdown kustom terbuka, atau saat fokus ada di tombol/link (Enter di sana tetap menekan tombol itu sendiri). */
(function () {
  const topOverlay = () => {
    const all = [...document.querySelectorAll('.mod-overlay')].filter((o) => !o.classList.contains('closing'));
    return all[all.length - 1] || null;
  };
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' && e.key !== 'Enter') return;
    if (e.isComposing || e.repeat || e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return;
    const ov = topOverlay(); if (!ov) return;
    if (document.querySelector('.ps-menu')) return; // dropdown kustom terbuka: biarkan ia menangani Esc/Enter sendiri
    const t = e.target;
    if (t !== document.body && t !== document.documentElement && !ov.contains(t)) return; // fokus di halaman belakang modal
    if (e.key === 'Escape') {
      const x = ov.querySelector('.mod-x') || ov.querySelector('footer .btn-collapse');
      if (x) { e.preventDefault(); e.stopPropagation(); x.click(); }
      return;
    }
    // Enter
    const tag = t && t.tagName;
    if (tag === 'TEXTAREA' || tag === 'BUTTON' || tag === 'A' || tag === 'SELECT' || (t && t.isContentEditable)) return;
    const ok = ov.querySelector('footer .btn-login:not([disabled])');
    if (ok) { e.preventDefault(); ok.click(); }
  }, true);
})();
