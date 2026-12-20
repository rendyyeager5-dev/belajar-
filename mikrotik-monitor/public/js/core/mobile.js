/* Shell mobile: header (hamburger + judul + avatar), sidebar drawer, bottom navigation.
   Hanya menambah elemen & memanggil .click() pada tab/tombol yang sudah ada,
   jadi logika di app.js tidak diubah. Dipakai di semua ukuran layar (HP dan PC). */
(function () {
  const svg = (d) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
  const ICON = {
    home: svg('<path d="M3 10.5 12 3l9 7.5"/><path d="M5 9.5V21h14V9.5"/><path d="M10 21v-6h4v6"/>'),
    users: svg('<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c.6-3.6 3.2-5.5 6.5-5.5s5.9 1.9 6.5 5.5"/><path d="M16 4.6a3.5 3.5 0 0 1 0 6.8"/><path d="M18.5 14.8c1.6.8 2.7 2.4 3 5.2"/>'),
    list: svg('<rect x="3" y="4" width="18" height="6" rx="1.5"/><rect x="3" y="14" width="18" height="6" rx="1.5"/><path d="M7 7h.01M7 17h.01"/>'),
    chart: svg('<path d="M3 3v18h18"/><path d="m7 15 4-4 3 3 5-6"/>'),
    router: svg('<rect x="3" y="14" width="18" height="6" rx="2"/><path d="M7 17h.01M11 17h.01"/><path d="M8 10.5a5.5 5.5 0 0 1 8 0"/><path d="M5.5 8a9 9 0 0 1 13 0"/>'),
    bell: svg('<path d="M6 8a6 6 0 0 1 12 0c0 7 3 8 3 8H3s3-1 3-8"/><path d="M10.3 21a1.9 1.9 0 0 0 3.4 0"/>'),
    receipt: svg('<path d="M5 3h14v18l-3-2-2 1.5L12 19l-2 1.5L8 19l-3 2V3Z"/><path d="M9 8h6M9 12h6M9 16h3"/>'),
    network: svg('<rect x="9" y="3" width="6" height="5" rx="1"/><rect x="2" y="16" width="6" height="5" rx="1"/><rect x="16" y="16" width="6" height="5" rx="1"/><path d="M12 8v4M5 16v-4h14v4"/>'),
    server: svg('<rect x="3" y="3" width="18" height="7" rx="2"/><rect x="3" y="14" width="18" height="7" rx="2"/><path d="M7 6.5h.01M7 17.5h.01"/>'),
    user: svg('<circle cx="12" cy="8" r="4"/><path d="M4 21c.8-4 3.8-6 8-6s7.2 2 8 6"/>'),
    swap: svg('<path d="M7 4 3 8l4 4"/><path d="M3 8h14"/><path d="m17 20 4-4-4-4"/><path d="M21 16H7"/>'),
    out: svg('<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="m16 17 5-5-5-5"/><path d="M21 12H9"/>'),
    chat: svg('<path d="M21 11.5a8.4 8.4 0 0 1-12.4 7.4L3 20.5l1.6-5.2A8.4 8.4 0 1 1 21 11.5Z"/>'),
    send: svg('<path d="M21.5 3 10.2 14.3"/><path d="M21.5 3 14.6 21l-4.4-6.7L3.5 9.9 21.5 3Z"/>'),
    gear: svg('<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1Z"/>'),
    caret: svg('<path d="m6 9 6 6 6-6"/>'),
    burger: svg('<path d="M4 7h16M4 12h16M4 17h16"/>'),
  };

  // id tab, label menu, label bottom-nav (kosong = tidak ditampilkan), ikon, admin-only
  const ITEMS = [
    { tab: 'overview',   label: 'Dashboard',  nav: 'Home',       icon: 'home' },
    { tab: 'pppoe',      label: 'PPPoE',      nav: 'Pelanggan', icon: 'users' },
    { tab: 'interfaces', label: 'Interfaces', nav: 'Interface',  icon: 'network',   admin: true },
    { tab: 'traffic',    label: 'Traffic',    nav: 'Traffic',    icon: 'chart',  admin: true },
    { tab: 'acs',        label: 'ONT / ACS',  nav: '',           icon: 'router', admin: true },
    { tab: 'notif',      label: 'Notifikasi', nav: '',           icon: 'bell',   admin: true },
    { tab: 'routers',    label: 'Router',     nav: '',           icon: 'server', admin: true },
    { tab: 'nas',        label: 'NAS',        nav: '',           icon: 'network', admin: true },
    { tab: 'account',    label: 'Akun',       nav: 'Akun',       icon: 'user' },
  ];
  // menu drawer bergrup (mirip referensi): Pelanggan, Whatsapp, Telegram, Pengaturan punya submenu
  const MENU = [
    { tab: 'overview', label: 'Dashboard', icon: 'home' },
    { label: 'Pelanggan', icon: 'users', children: [
      { tab: 'cust-add', label: 'Tambah Pelanggan' },
      { tab: 'pppoe', label: 'Semua Pelanggan' },
      { tab: 'paket', label: 'Paket Internet' },
      { tab: 'interfaces', label: 'Interfaces', admin: true },
      { tab: 'psb', label: 'PSB (Pendaftaran)' },
      { tab: 'anomali', label: 'Anomali Login', admin: true } ] },
    { tab: 'traffic', label: 'Traffic', icon: 'chart', admin: true },
    { tab: 'acs', label: 'ONT / ACS', icon: 'router', admin: true },
    { tab: 'keuangan', label: 'Keuangan', icon: 'chart', admin: true },
    { tab: 'invoice', label: 'Invoice', icon: 'receipt', admin: true },
    { label: 'Operasional ISP', icon: 'list', children: [
      { tab: 'tickets', label: 'Tiket Gangguan' },
      { tab: 'business', label: 'Mitra ISP' },
      { tab: 'hotspot', label: 'Hotspot & Voucher' } ] },
    { tab: 'olt', label: 'OLT', icon: 'server', admin: true },
    { label: 'Servers', icon: 'server', children: [
      { tab: 'nas', label: 'NAS', admin: true },
      { tab: 'portforward', label: 'Port Forwarding', admin: true },
      { tab: 'routers', label: 'Mikrotik', admin: true } ] },
    { label: 'Whatsapp', icon: 'chat', children: [
      { tab: 'wa-broadcast', label: 'Broadcast' },
      { tab: 'wa-api', label: 'WhatsApp External API', admin: true },
      { tab: 'wa-template', label: 'Template', admin: true },
      { tab: 'wa-devices', label: 'Devices', admin: true } ] },
    { label: 'Telegram', icon: 'send', children: [
      { tab: 'tg-broadcast', label: 'Broadcast' },
      { tab: 'tg-devices', label: 'Devices', admin: true } ] },
    { label: 'Pengaturan', icon: 'gear', children: [
      { tab: 'pengaturan', label: 'Pengaturan', admin: true },
      { tab: 'notif', label: 'Notifikasi', admin: true },
      { tab: 'areas', label: 'Daerah' },
      { tab: 'integrations', label: 'Integrasi & API', admin: true },
      { tab: 'account', label: 'Akun Saya' },
      { tab: 'log', label: 'Log', admin: true } ] },
  ];
  const adm = (a) => (a ? '" data-admin-only="' : '');
  const menuHtml = () => MENU.map((m) => m.children
    ? `<div class="m-group"><button type="button" class="m-item m-gbtn" data-group aria-expanded="false">${ICON[m.icon]}<span>${m.label}</span><i class="m-caret">${ICON.caret}</i></button><div class="m-sub">${m.children.map((c) => `<button type="button" class="m-item m-subitem${adm(c.admin)}" data-go="${c.tab}"><span>${c.label}</span></button>`).join('')}</div></div>`
    : `<button type="button" class="m-item${adm(m.admin)}" data-go="${m.tab}">${ICON[m.icon]}<span>${m.label}</span></button>`).join('');

  const TITLES = { overview: 'Dashboard', nas: 'NAS', routers: 'Mikrotik', portforward: 'Port Forwarding' };
  const $ = (s) => document.querySelector(s);

  function build() {
    const topbar = $('.topbar');
    if (!topbar || document.getElementById('mDrawer')) return;

    // header: hamburger kiri, judul tengah
    const burger = document.createElement('button');
    burger.type = 'button'; burger.className = 'm-burger'; burger.id = 'mBurger';
    burger.setAttribute('aria-label', 'Buka menu'); burger.innerHTML = ICON.burger;
    const title = document.createElement('div');
    title.className = 'm-title'; title.id = 'mTitle'; title.textContent = 'Dashboard';
    topbar.insertBefore(title, topbar.firstChild);
    topbar.insertBefore(burger, topbar.firstChild);

    // drawer
    const drawer = document.createElement('aside');
    drawer.id = 'mDrawer'; drawer.className = 'm-drawer'; drawer.setAttribute('aria-hidden', 'true');
    drawer.innerHTML = `
      <div class="m-brand"><span class="brand-mark">${svg('<path d="M5 12.55a11 11 0 0 1 14.08 0"/><path d="M1.42 9a16 16 0 0 1 21.16 0"/><path d="M8.53 16.11a6 6 0 0 1 6.95 0"/><circle cx="12" cy="20" r="1" fill="currentColor"/>')}</span><span class="m-brand-name">PULSE</span><span class="m-brand-sub">mikrotik monitor</span></div>
      <div class="m-scroll">
        <div class="m-profile">
          <span class="m-avatar" id="mdAvatar">U</span>
          <span class="m-pinfo"><b id="mdName">—</b><small id="mdRole">—</small></span>
        </div>
        <div class="m-conn" id="mdConn"><span class="dot dot--pending"></span><span id="mdConnText">menghubungkan…</span></div>
        <div class="m-label">MENU UTAMA</div>
        <nav class="m-menu" id="mMenu">
          ${menuHtml()}
        </nav>
        <div class="m-label">ROUTER</div>
        <nav class="m-menu">
          <button type="button" class="m-item" id="mdSwitch">${ICON.swap}<span>Ganti Router</span></button>
        </nav>
      </div>
      <button type="button" class="m-logout" id="mdLogout">${ICON.out}<span>Keluar</span></button>`;
    const scrim = document.createElement('div');
    scrim.id = 'mScrim'; scrim.className = 'm-scrim';

    // bottom navigation
    const nav = document.createElement('nav');
    nav.className = 'm-bottom'; nav.id = 'mBottom'; nav.setAttribute('aria-label', 'Navigasi utama');
    nav.innerHTML = ITEMS.filter((i) => i.nav).map((i) =>
      `<button type="button" class="m-bn${i.admin ? '" data-admin-only="' : ''}" data-go="${i.tab}">${ICON[i.icon]}<span>${i.nav}</span></button>`).join('') + '<span class="m-bn-ink" id="mInk" aria-hidden="true"></span>';

    document.body.append(scrim, drawer, nav);
    nav.addEventListener('click', (e) => bnAnim(e.target.closest('.m-bn')));

    const open = (on) => {
      document.body.classList.toggle('m-drawer-open', on);
      drawer.setAttribute('aria-hidden', String(!on));
    };
    const wide = () => window.matchMedia && matchMedia('(min-width:1024px)').matches;
    try { if (localStorage.getItem('pulseSbCollapsed') === '1') document.body.classList.add('sb-collapsed'); } catch (e) {}
    burger.addEventListener('click', () => {
      if (wide()) { // PC: sidebar tetap, ☰ hanya menyembunyikan/menampilkan
        const c = document.body.classList.toggle('sb-collapsed');
        try { localStorage.setItem('pulseSbCollapsed', c ? '1' : '0'); } catch (e) {}
        return;
      }
      open(!document.body.classList.contains('m-drawer-open'));
    });
    scrim.addEventListener('click', () => open(false));
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') open(false); });

    drawer.addEventListener('click', (e) => {
      const g = e.target.closest('[data-group]');
      if (!g) return;
      const grp = g.parentElement; const on = !grp.classList.contains('open');
      grp.classList.toggle('open', on); g.setAttribute('aria-expanded', String(on));
    });
    document.body.addEventListener('click', (e) => {
      const go = e.target.closest('[data-go]');
      if (!go) return;
      const tab = document.querySelector(`.tab[data-tab="${go.dataset.go}"]`);
      if (tab) tab.click();
      open(false);
      window.scrollTo({ top: 0 });
    });
    $('#mdSwitch').addEventListener('click', () => { open(false); $('#switchRouterBtn').click(); });
    $('#mdLogout').addEventListener('click', () => { open(false); $('#logoutBtn').click(); });

    // dropdown profil di avatar header (Profil/Akun, Ganti Router, Keluar)
    const chip = $('#userChip');
    const menu = document.createElement('div');
    menu.id = 'mProfileMenu'; menu.className = 'm-pmenu'; menu.hidden = true;
    menu.innerHTML = `
      <div class="m-pm-head"><b id="pmName">—</b><small id="pmRole">—</small><small id="pmContact"></small></div>
      <button type="button" class="m-pm-item" data-pm="account">${ICON.user}<span>Profil &amp; Akun</span></button>
      <button type="button" class="m-pm-item" data-pm="switch">${ICON.swap}<span>Ganti Router</span></button>
      <button type="button" class="m-pm-item m-pm-danger" data-pm="logout">${ICON.out}<span>Keluar</span></button>`;
    document.body.appendChild(menu);
    const pm = (on) => { menu.hidden = !on; if (chip) chip.setAttribute('aria-expanded', String(on)); };
    if (chip) {
      chip.setAttribute('role', 'button'); chip.setAttribute('tabindex', '0'); chip.setAttribute('aria-haspopup', 'menu');
      const toggle = (e) => {
        e.stopPropagation();
        if (menu.hidden) {
          $('#pmName').textContent = ($('#userName') || {}).textContent || '—';
          $('#pmRole').textContent = ($('#roleBadge') || {}).textContent || '';
          const u = window.pulseUser || {};
          $('#pmContact').textContent = [u.email, u.phone].filter(Boolean).join(' · ');
        }
        pm(menu.hidden);
      };
      chip.addEventListener('click', toggle);
      chip.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(e); } });
    }
    menu.addEventListener('click', (e) => {
      const b = e.target.closest('[data-pm]'); if (!b) return;
      pm(false);
      if (b.dataset.pm === 'account') { const t = document.querySelector('.tab[data-tab="account"]'); if (t) t.click(); window.scrollTo({ top: 0 }); }
      else if (b.dataset.pm === 'switch') $('#switchRouterBtn').click();
      else if (b.dataset.pm === 'logout') $('#logoutBtn').click();
    });
    document.addEventListener('click', (e) => { if (!menu.hidden && !menu.contains(e.target)) pm(false); });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') pm(false); });

    syncActive();
    // sinkronkan profil & status koneksi dari elemen yang sudah diisi app.js
    const mirror = () => {
      const nm = $('#userName'), av = $('#userAvatar'), rb = $('#roleBadge');
      if (nm && nm.textContent) $('#mdName').textContent = nm.textContent;
      if (av) { $('#mdAvatar').textContent = av.textContent; }
      if (rb && rb.textContent) $('#mdRole').textContent = rb.textContent;
      const ct = $('#connStatus .conn-text'), dot = $('#connStatus .dot');
      if (ct) $('#mdConnText').textContent = ct.textContent;
      if (dot) $('#mdConn .dot').className = dot.className;
    };
    ['#userName', '#userAvatar', '#roleBadge', '#connStatus'].forEach((sel) => {
      const n = $(sel);
      if (n) new MutationObserver(mirror).observe(n, { childList: true, subtree: true, characterData: true, attributes: true });
    });
    mirror();
  }

  // kotak kuning penanda tab geser mengikuti tombol yang aktif
  let inkReady = false;
  function placeInk() {
    const ink = document.getElementById('mInk'); if (!ink) return;
    const b = document.querySelector('#mBottom .m-bn.active');
    if (!b || !b.offsetWidth) { ink.style.opacity = '0'; return; }
    ink.style.opacity = '1';
    ink.style.width = b.offsetWidth + 'px'; ink.style.height = b.offsetHeight + 'px';
    ink.style.transform = `translate(${b.offsetLeft}px, ${b.offsetTop}px)`;
    if (!inkReady) { inkReady = true; requestAnimationFrame(() => ink.classList.add('ready')); }
  }
  window.addEventListener('resize', placeInk);
  window.addEventListener('orientationchange', placeInk);

  // animasi ikon bottom nav: tiap menu punya gerakan sendiri; jalan juga saat tab diklik ulang
  function bnAnim(b) {
    if (!b || b.classList.contains('tapped')) return;
    if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const svg = b.querySelector('svg'); if (!svg) return;
    svg.dataset.k = b.dataset.go;
    svg.classList.remove('bn-a'); void svg.getBoundingClientRect();
    svg.classList.add('bn-a'); b.classList.add('tapped');
    setTimeout(() => { svg.classList.remove('bn-a'); b.classList.remove('tapped'); }, 650);
  }
  let lastKey = null;

  function syncActive() {
    const active = document.querySelector('.tab.active');
    const key = active ? active.dataset.tab : 'overview';
    document.querySelectorAll('[data-go]').forEach((b) => b.classList.toggle('active', b.dataset.go === key));
    document.querySelectorAll('#mDrawer .m-group').forEach((g) => { if (g.querySelector('.m-subitem.active')) { g.classList.add('open'); g.querySelector('[data-group]').setAttribute('aria-expanded', 'true'); } });
    placeInk();
    if (lastKey !== null && lastKey !== key) bnAnim(document.querySelector(`#mBottom .m-bn[data-go="${key}"]`));
    lastKey = key;
    const t = document.getElementById('mTitle');
    if (t && active) t.textContent = TITLES[key] || active.textContent.replace(/^\d+\s*·\s*/, '').trim();
  }

  function init() {
    build();
    document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', syncActive));
    document.addEventListener('pulse:tab', syncActive); // tab yang dibuat modules.js
    // role operator menyembunyikan tab admin setelah login -> hitung ulang posisi
    new MutationObserver(() => requestAnimationFrame(placeInk)).observe(document.body, { attributes: true, attributeFilter: ['class'] });
    setTimeout(placeInk, 300);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();
