/* Panel UI: pencarian menu, sapaan dashboard, dan pemindahan persentase
   pelanggan ke kartu total. Tidak mengubah logika tab/router yang sudah ada. */
(function () {
  const $ = (s, r) => (r || document).querySelector(s);
  const $$ = (s, r) => Array.from((r || document).querySelectorAll(s));
  const svg = (d) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;

  function go(tab) {
    const b = document.querySelector(`.tab[data-tab="${tab}"]`);
    // Tab bisa dibuat belakangan oleh modul lain (mis. cust-add/invoice setelah data wilayah termuat).
    if (b && !b.hidden && getComputedStyle(b).display !== 'none') b.click();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function buildSearch() {
    const menu = $('#mMenu');
    const scroll = $('#mDrawer .m-scroll');
    if (!menu || !scroll || $('#pnMenuSearch')) return;

    const box = document.createElement('div');
    box.className = 'pn-search';
    box.innerHTML = svg('<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>') +
      '<input id="pnMenuSearch" type="search" placeholder="Cari menu…" autocomplete="off" aria-label="Cari menu">' +
      '<kbd>Ctrl K</kbd>';
    scroll.insertBefore(box, scroll.firstChild);

    const input = $('#pnMenuSearch', box);
    const groups = $$('.m-group', menu);
    const topItems = $$(':scope > .m-item', menu);

    const apply = () => {
      const q = input.value.trim().toLowerCase();
      topItems.forEach((b) => { b.hidden = !!q && !b.textContent.toLowerCase().includes(q); });
      groups.forEach((g) => {
        const head = $('.m-gbtn', g);
        const headMatch = !q || (head && head.textContent.toLowerCase().includes(q));
        let visible = 0;
        $$('.m-subitem', g).forEach((s) => {
          const show = !q || headMatch || s.textContent.toLowerCase().includes(q);
          s.hidden = !show;
          if (show) visible++;
        });
        const showGroup = !q || headMatch || visible > 0;
        g.hidden = !showGroup;
        if (q && showGroup && head) {
          g.classList.add('open');
          head.setAttribute('aria-expanded', 'true');
        }
      });
    };

    input.addEventListener('input', apply);
    document.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && String(e.key).toLowerCase() === 'k') {
        e.preventDefault();
        document.body.classList.add('m-drawer-open');
        setTimeout(() => input.focus(), 40);
      } else if (e.key === 'Escape' && document.activeElement === input) {
        input.value = '';
        apply();
        input.blur();
      }
    });
  }

  function buildHero() {
    const panel = $('#panel-overview');
    if (!panel || $('.pn-hero', panel)) return;

    const hero = document.createElement('div');
    hero.className = 'pn-hero';
    hero.innerHTML =
      '<div>' +
        '<span class="pn-eyebrow">Dashboard</span>' +
        '<h1>Selamat datang, <span id="pnHeroName">Pengelola</span></h1>' +
        '<p id="pnHeroSub">Ringkasan jaringan, pelanggan, dan layanan Anda hari ini.</p>' +
      '</div>' +
      '<div class="pn-actions">' +
        '<button type="button" class="pn-btn primary" data-pn-go="cust-add">' + svg('<path d="M12 5v14M5 12h14"/>') + 'Tambah Pelanggan</button>' +
        '<button type="button" class="pn-btn" data-pn-go="pppoe">' + svg('<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c.6-3.6 3.2-5.5 6.5-5.5s5.9 1.9 6.5 5.5"/><path d="M16 4.6a3.5 3.5 0 0 1 0 6.8"/>') + 'Pelanggan</button>' +
        '<button type="button" class="pn-btn" data-pn-go="invoice">' + svg('<path d="M5 3h14v18l-3-2-2 1.5L12 19l-2 1.5L8 19l-3 2V3Z"/><path d="M9 8h6M9 12h6M9 16h3"/>') + 'Tagihan</button>' +
      '</div>';
    panel.insertBefore(hero, panel.firstChild);

    $$('[data-pn-go]', hero).forEach((b) => {
      const tab = b.dataset.pnGo;
      // Jangan sembunyikan tombol saat tab belum dibuat; resolve tab saat diklik.
      b.addEventListener('click', () => go(tab));
    });

    syncHeroName();
  }

  function syncHeroName() {
    const nameEl = $('#userName');
    const heroName = $('#pnHeroName');
    if (!heroName) return;
    const name = ((nameEl && nameEl.textContent) || (window.pulseUser && window.pulseUser.username) || '').trim();
    if (name && name !== '—') heroName.textContent = name;
    const sub = $('#pnHeroSub');
    if (sub && !sub.dataset.set) {
      try {
        const d = new Date();
        const date = new Intl.DateTimeFormat('id-ID', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }).format(d);
        sub.textContent = 'Ringkasan jaringan, pelanggan, dan layanan Anda · ' + date;
        sub.dataset.set = '1';
      } catch (_) { /* biarkan teks bawaan */ }
    }
  }

  function movePct() {
    const pct = $('#custPct');
    const total = $('.cust-total');
    if (pct && total && pct.parentElement !== total) total.appendChild(pct);
  }

  function init() {
    buildSearch();
    buildHero();
    movePct();
    const nameEl = $('#userName');
    if (nameEl) new MutationObserver(syncHeroName).observe(nameEl, { childList: true, characterData: true, subtree: true });
    document.addEventListener('pulse:tab', () => { movePct(); syncHeroName(); });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
