/* Katalog Paket Internet: kartu paket dikelompokkan per Wilayah, filter, modal Informasi, form Tambah/Edit.
   Memakai helper dari modules.js lewat window.PulseMod. API: /api/catalog (lihat catalog.js di server). */
(function () {
  const UNIT_NAME = { k: 'Kbps', M: 'Mbps', G: 'Gbps' };
  const S = { list: [], regions: [], usage: null, usageErr: [], status: null, statusErr: [], q: '', status: '', region: '', sel: new Set(), loaded: false, busy: false };
  let M = null; let root = null;

  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const norm = (x) => String(x || '').trim().toLowerCase();
  const sp = (o) => (o ? `${o.v} ${UNIT_NAME[o.u] || o.u}` : '—');
  const ic = (n, s, c) => M.ic(n, s, c);

  function mount(el, helpers) { M = helpers; root = el; build(); }
  async function show() { if (!root) return; await load(); }

  // ---------- Kerangka ----------
  function build() {
    root.innerHTML = `
      <div class="pkc-head">
        <div class="pkc-title"><h2>Paket Internet</h2><span class="pkc-cnt" id="pkcTotal"></span><span class="pkc-cnt on" id="pkcActive"></span></div>
        <div class="pkc-btns">
          <button type="button" class="pkc-btn warn" id="pkcInfo">${ic('info', 16)}Informasi</button>
          <button type="button" class="pkc-btn" id="pkcRefresh">${ic('refresh', 16)}Refresh</button>
          <button type="button" class="pkc-btn" id="pkcImport">${ic('database', 16)}Impor dari Router</button>
          <button type="button" class="pkc-btn dark" id="pkcAdd">${ic('plus', 16)}Tambah</button>
        </div>
      </div>
      <p class="mod-msg" id="pkcMsg"></p>
      <div class="pkc-filters">
        <label class="ui-in pkc-search">${ic('search', 17)}<input type="search" id="pkcQ" placeholder="Cari nama paket…" autocomplete="off"/></label>
        <select id="pkcStatus" aria-label="Status"><option value="">Semua Status</option><option value="on">Aktif</option><option value="off">Nonaktif</option></select>
        <select id="pkcRegion" aria-label="Wilayah"><option value="">Semua Wilayah</option></select>
        <button type="button" class="ui-link" id="pkcReset">Reset Filter</button>
      </div>
      <div class="pkc-bulk" id="pkcBulk" hidden>
        <span class="pkc-bulk-n" id="pkcBulkN"></span>
        <button type="button" class="pkc-btn" id="pkcBulkAll">Pilih semua hasil</button>
        <button type="button" class="pkc-btn" id="pkcBulkClear">Batal pilih</button>
        <button type="button" class="pkc-btn dark" id="pkcBulkDel">Hapus terpilih</button>
      </div>
      <div id="pkcBody"></div>`;
    const $ = (s) => root.querySelector(s);
    $('#pkcInfo').onclick = openInfo;
    $('#pkcRefresh').onclick = () => load(true);
    $('#pkcAdd').onclick = () => openForm(null);
    $('#pkcImport').onclick = openImport;
    $('#pkcQ').addEventListener('input', (e) => { S.q = norm(e.target.value); render(); });
    $('#pkcStatus').addEventListener('change', (e) => { S.status = e.target.value; render(); });
    $('#pkcRegion').addEventListener('change', (e) => { S.region = e.target.value; render(); });
    $('#pkcReset').onclick = () => {
      S.q = ''; S.status = ''; S.region = '';
      $('#pkcQ').value = ''; $('#pkcStatus').value = ''; $('#pkcRegion').value = ''; render();
    };
    $('#pkcBulkAll').onclick = () => { filtered().forEach((p) => S.sel.add(p.id)); render(); };
    $('#pkcBulkClear').onclick = () => { S.sel.clear(); render(); };
    $('#pkcBulkDel').onclick = removeSelected;
    $('#pkcBody').addEventListener('change', (e) => {
      const c = e.target.closest('[data-pkc-sel]'); if (!c) return;
      if (c.checked) S.sel.add(c.dataset.pkcSel); else S.sel.delete(c.dataset.pkcSel);
      paintBulk();
      const cardEl = c.closest('.pkc-card'); if (cardEl) cardEl.classList.toggle('sel', c.checked);
    });
    $('#pkcBody').addEventListener('click', (e) => {
      const ed = e.target.closest('[data-pkc-edit]'); const del = e.target.closest('[data-pkc-del]');
      if (ed) { const p = S.list.find((x) => x.id === ed.dataset.pkcEdit); if (p) openForm(p); }
      if (del) { const p = S.list.find((x) => x.id === del.dataset.pkcDel); if (p) removePkg(p); }
    });
  }

  const flash = (ok, t) => { const el = root.querySelector('#pkcMsg'); M.msg(el, ok, t); };

  async function load(fresh) {
    if (S.busy) return; S.busy = true;
    const body = root.querySelector('#pkcBody');
    if (!S.loaded) body.innerHTML = '<p class="mod-note">Memuat paket…</p>';
    const d = await M.j('/api/catalog');
    S.busy = false;
    if (!d.ok) { body.innerHTML = ''; flash(false, d.error || 'Gagal memuat paket.'); return; }
    S.list = d.data || []; S.regions = d.regions || []; S.loaded = true;
    S.sel = new Set([...S.sel].filter((id) => S.list.some((p) => p.id === id)));
    const sel = root.querySelector('#pkcRegion'); const cur = S.region;
    sel.innerHTML = '<option value="">Semua Wilayah</option>' + S.regions.map((r) => `<option value="${esc(r.name)}">${esc(r.name)}</option>`).join('');
    sel.value = cur;
    if (fresh) flash(true, '');
    render();
    loadUsage(!!fresh);
    loadStatus(!!fresh);
  }
  async function loadStatus(fresh) {
    const d = await M.j('/api/catalog/status' + (fresh ? '?fresh=1' : ''));
    if (!d.ok) { S.status = null; S.statusErr = [d.error || 'gagal']; }
    else {
      S.status = { byId: new Map((d.routers || []).map((r) => [r.id, r])) };
      S.statusErr = d.errors || [];
    }
    if (S.loaded) render();
  }
  async function loadUsage(fresh) {
    const d = await M.j('/api/catalog/usage' + (fresh ? '?fresh=1' : ''));
    if (!d.ok) { S.usage = null; S.usageErr = [d.error || 'gagal']; } else { S.usage = d.usage || {}; S.usageErr = d.errors || []; }
    paintUsage();
  }
  function usageOf(p) {
    if (!S.usage) return null;
    const g = S.usage[norm(p.region)]; if (!g) return null;
    return g[p.profileName] || 0;
  }
  function paintUsage() {
    root.querySelectorAll('[data-pkc-users]').forEach((el) => {
      const p = S.list.find((x) => x.id === el.dataset.pkcUsers); if (!p) return;
      const n = usageOf(p);
      el.querySelector('b').textContent = S.usage == null ? '—' : (n == null ? '—' : n);
    });
    if (S.usageErr.length) flash(false, 'Sebagian jumlah pelanggan gagal dibaca: ' + S.usageErr.join('; '));
  }

  // ---------- Daftar ----------
  function filtered() {
    return S.list.filter((p) => {
      if (S.q && !(norm(p.name) + ' ' + norm(p.profileName)).includes(S.q)) return false;
      if (S.status === 'on' && p.active === false) return false;
      if (S.status === 'off' && p.active !== false) return false;
      if (S.region && norm(p.region) !== norm(S.region)) return false;
      return true;
    });
  }
  const priceTxt = (n) => (Number(n) > 0 ? M.rp(n) : 'Gratis');
  const rateLimitOf = (p) => {
    if (p.rateLimit) return p.rateLimit;
    if (!p.up || !p.down) return '—';
    const f = (o) => `${o.v}${o.u}`;
    let s = `${f(p.up)}/${f(p.down)}`;
    if (p.speedType === 'burst' && p.burst) {
      const b = p.burst;
      s += ` ${f(b.up)}/${f(b.down)} ${f(b.thrUp)}/${f(b.thrDown)} ${b.time}/${b.time}`;
    }
    return s;
  };
  const feeTxt = (n) => M.rp(Number(n) || 0);
  const normRate = (s) => String(s || '').trim().toLowerCase().replace(/\s+/g, '');
  function sameQT(profQT, p) {
    const rx = p.queueTypeRx || '', tx = p.queueTypeTx || '';
    const want = rx || tx ? `${rx || 'default'}/${tx || 'default'}` : String(p.queueType || '');
    if (!want) return true;
    const cur = String(profQT || '');
    if (!cur) return false;
    if (cur.toLowerCase() === want.toLowerCase()) return true;
    if (!want.includes('/')) return cur.toLowerCase().startsWith(want.toLowerCase() + '/') || cur.toLowerCase().endsWith('/' + want.toLowerCase());
    return false;
  }
  function routersOfPkg(p) {
    const reg = S.regions.find((r) => norm(r.name) === norm(p.region));
    const list = (reg && reg.routerList) || [];
    const ids = Array.isArray(p.routerIds) ? p.routerIds.filter(Boolean) : [];
    if (ids.length) return ids.map((id) => { const r = list.find((x) => x.id === id); return r ? { id: r.id, label: r.label } : { id, label: 'Router tidak aktif' }; });
    return list.map((r) => ({ id: r.id, label: r.label }));
  }
  function routerLines(p, prof, r) {
    const local = (prof && prof.local) || p.local || '';
    const pool = p.pool || '';
    const rangeCatalog = p.ranges || '';
    const remote = (prof && prof.remote) || pool || rangeCatalog || '';
    let poolTxt = '';
    if (pool) poolTxt = `Pool ${pool}`;
    else if (rangeCatalog) poolTxt = `Range ${rangeCatalog}`;
    else if (remote) poolTxt = `Remote ${remote}`;
    const line1 = [local ? `Local address ${local}` : '', poolTxt].filter(Boolean).join(' · ');
    const poolRange = (r && r.poolRanges && pool && r.poolRanges[pool]) || rangeCatalog || '';
    return [...new Set([line1 || `Profile ${p.profileName}`, poolRange].filter(Boolean))];
  }
  function routerState(p, rt) {
    if (!S.status) return { cls: 'wait', label: 'Memeriksa…', lines: routerLines(p, null, null) };
    const r = S.status.byId.get(rt.id);
    if (!r) return { cls: 'wait', label: 'Memeriksa…', lines: routerLines(p, null, null) };
    if (!r.ok) return { cls: 'bad', label: 'Gagal dibaca', lines: routerLines(p, null, r), note: r.error || '' };
    const prof = r.profiles && r.profiles[p.profileName];
    if (!prof) return { cls: 'bad', label: 'Belum ada profile', lines: routerLines(p, null, r), note: `Profile "${p.profileName}" belum dibuat di router ini.` };
    const diffs = [];
    if (normRate(prof.rateLimit) !== normRate(rateLimitOf(p))) diffs.push('rate limit');
    if (p.local && (prof.local || '') !== p.local) diffs.push('local address');
    const remoteWant = p.pool || p.ranges || '';
    if (remoteWant && (prof.remote || '') !== remoteWant) diffs.push('pool/range');
    if (p.parentQueue && (prof.parentQueue || '') !== p.parentQueue) diffs.push('parent queue');
    if ((p.queueType || p.queueTypeRx || p.queueTypeTx) && !sameQT(prof.queueType, p)) diffs.push('queue type');
    return {
      cls: diffs.length ? 'warn' : 'ok',
      label: diffs.length ? 'Belum sinkron' : 'Tersinkron',
      lines: routerLines(p, prof, r),
      note: diffs.length ? `Beda: ${diffs.join(', ')}.` : '',
    };
  }
  function routerBlock(p, rt) {
    const st = routerState(p, rt);
    return `<div class="pkc-rtblk" data-pkc-rt="${esc(rt.id)}">
      <div class="pkc-rthead"><span class="pkc-rtname">${esc(rt.label)}</span><span class="pkc-sync ${st.cls}" title="${esc(st.note || st.label)}"><i></i>${esc(st.label)}</span></div>
      ${st.lines.map((l) => `<div class="pkc-rtline">${esc(l)}</div>`).join('')}
      ${st.note ? `<div class="pkc-rtnote">${esc(st.note)}</div>` : ''}
    </div>`;
  }

  function card(p) {
    const off = p.active === false;
    const sel = S.sel.has(p.id);
    const unit = p.down ? (UNIT_NAME[p.down.u] || p.down.u) : '';
    const speedSub = p.speedType === 'burst' ? 'Burst · Internet broadband' : 'Up to · Internet broadband';
    const extra = [];
    if (p.showUpgrade) extra.push('<span class="pkc-bd green-s">Tampil Upgrade</span>');
    if (p.selfChange) extra.push('<span class="pkc-bd green-s">Pindah sendiri</span>');
    if (p.legacy) extra.push('<span class="pkc-bd gray">Legacy</span>');
    if (p.public === false) extra.push('<span class="pkc-bd gray">Tidak tampil publik</span>');
    const rts = routersOfPkg(p);
    return `<article class="pkc-card${off ? ' is-off' : ''}${sel ? ' sel' : ''}">
      <div class="pkc-cardtop">
        <span class="pkc-ico">${ic('wifi', 20)}</span>
        <span class="pkc-bd ${off ? 'gray' : 'green pkc-live'}">${off ? 'Nonaktif' : 'Aktif'}</span>
      </div>
      <div class="pkc-cardhead">
        <h4 title="${esc(p.name)}">${esc(p.name)}</h4>
        ${extra.length ? `<div class="pkc-badges">${extra.join('')}</div>` : ''}
      </div>
      <div class="pkc-bigspd"><b>${esc(p.down ? p.down.v : '—')}</b><span>${esc(unit)}</span></div>
      <div class="pkc-upto">${esc(speedSub)}${p.up ? `<span class="pkc-upspd">${ic('up', 12)}${esc(sp(p.up))}</span>` : ''}</div>
      ${p.description ? `<div class="pkc-desc" title="${esc(p.description)}">${esc(p.description)}</div>` : ''}
      <div class="pkc-hr"></div>
      <div class="pkc-bigprice"><b>${esc(priceTxt(p.price))}</b>${Number(p.price) > 0 ? ' <small>/ bulan</small>' : ''}</div>
      <div class="pkc-provline">${Number(p.providerPrice) > 0 ? `Harga Provider ${esc(priceTxt(p.providerPrice))}` : '&nbsp;'}</div>
      <div class="pkc-rows">
        <div><span>Profil MikroTik</span><b>${esc(p.profileName)}</b></div>
        <div><span>Rate limit</span><b>${esc(rateLimitOf(p))}</b></div>
        <div><span>Fee PIC per perpanjangan</span><b>${esc(feeTxt(p.picFee))}</b></div>
        <div><span>PPN</span><b>${Number(p.tax) > 0 ? esc(p.tax) + '%' : 'Nonaktif'}</b></div>
        <div><span>BHP / USO</span><b>${p.bhp ? 'Aktif' : 'Nonaktif'}</b></div>
        <div data-pkc-users="${esc(p.id)}"><span>Pelanggan terdaftar</span><b>…</b></div>
      </div>
      <div class="pkc-rts">${rts.length ? rts.map((rt) => routerBlock(p, rt)).join('') : '<div class="pkc-rt-empty">Belum ada router aktif di wilayah ini.</div>'}</div>
      <div class="pkc-foot">
        <label class="pkc-selwrap" title="Pilih ${esc(p.name)}"><input type="checkbox" data-pkc-sel="${esc(p.id)}" ${sel ? 'checked' : ''}/><span>Pilih</span></label>
        <div class="pkc-act">
          <button type="button" class="pkc-ib" data-pkc-edit="${esc(p.id)}" aria-label="Edit ${esc(p.name)}" title="Edit">${ic('edit', 15)}</button>
          <button type="button" class="pkc-ib del" data-pkc-del="${esc(p.id)}" aria-label="Hapus ${esc(p.name)}" title="Hapus">${ic('trash', 15)}</button>
        </div>
      </div>
    </article>`;
  }

  function render() {
    const list = filtered();
    root.querySelector('#pkcTotal').textContent = `${S.list.length} total`;
    root.querySelector('#pkcActive').innerHTML = `${ic('checkCircle', 13)}${S.list.filter((p) => p.active !== false).length} aktif`;
    const body = root.querySelector('#pkcBody');
    if (!list.length) {
      body.innerHTML = `<div class="pk-empty">${ic('package', 34)}<div>${S.list.length ? 'Tidak ada paket yang cocok dengan filter.' : (S.regions.length ? 'Belum ada paket. Tekan Tambah untuk membuat yang pertama, atau Impor dari Router untuk memakai PPP profile yang sudah ada.' : 'Belum ada wilayah. Buat wilayah dulu di menu Wilayah.')}</div></div>`;
      return;
    }
    const groups = new Map();
    list.forEach((p) => { const k = norm(p.region); if (!groups.has(k)) groups.set(k, { name: p.region, items: [] }); groups.get(k).items.push(p); });
    const html = [...groups.values()].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true })).map((g) => {
      g.items.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
      const act = g.items.filter((p) => p.active !== false).length;
      return `<section class="pkc-group">
        <header><h3>${ic('pin', 17)}${esc(g.name)}</h3><span class="pkc-chip">${g.items.length} Paket</span><span class="pkc-gact">${ic('checkCircle', 13)}${act} aktif</span></header>
        <div class="pkc-grid">${g.items.map(card).join('')}</div></section>`;
    }).join('');
    body.innerHTML = html;
    paintUsage();
    paintBulk();
  }

  function paintBulk() {
    const bar = root.querySelector('#pkcBulk'); if (!bar) return;
    const n = S.sel.size;
    bar.hidden = n === 0;
    const cnt = root.querySelector('#pkcBulkN');
    if (cnt) cnt.textContent = `${n} paket dipilih`;
  }

  async function removeSelected() {
    const ids = [...S.sel];
    if (!ids.length) return flash(false, 'Belum ada paket yang dipilih.');
    if (!(await pulseConfirm('Profile PPPoE di MikroTik, harga, dan pelanggan yang memakainya TIDAK ikut dihapus.', { title: `Hapus ${ids.length} paket terpilih?`, danger: true, okLabel: 'Hapus' }))) return;
    const d = await M.j('/api/catalog/bulk-delete', 'POST', { ids });
    if (!d.ok) return flash(false, d.error || 'Gagal menghapus paket.');
    S.sel.clear();
    const extra = d.skipped && d.skipped.length ? ` ${d.skipped.length} dilewati.` : '';
    flash(true, `${d.removed} paket dihapus dari katalog.${extra}`);
    load();
  }

  async function removePkg(p) {
    if (!(await pulseConfirm(`Profile "${p.profileName}" di MikroTik, harga, dan pelanggan yang memakainya TIDAK ikut dihapus.`, { title: `Hapus paket "${p.name}"?`, danger: true, okLabel: 'Hapus' }))) return;
    const d = await M.j('/api/catalog/' + encodeURIComponent(p.id), 'DELETE');
    if (!d.ok) return flash(false, d.error || 'Gagal menghapus paket.');
    flash(true, `Paket ${p.name} dihapus dari katalog.`);
    load();
  }

  // ---------- Modal Informasi ----------
  function openInfo() {
    const li = (t) => `<li>${ic('checkCircle', 15)}<span>${t}</span></li>`;
    M.modal('Konfigurasi Wilayah Paket Internet', `
      <p class="pkc-sub">Panduan pemilihan wilayah untuk paket internet</p>
      <div class="pkc-note blue"><span class="pkc-ni">${ic('pin', 18)}</span><div><b>Pemilihan Wilayah</b><p>Setiap paket internet wajib ditetapkan ke wilayah spesifik agar pengelolaan terstruktur. Pengaitan wilayah memungkinkan pemisahan data keuangan, tagihan, dan operasional berdasarkan area geografis.</p></div></div>
      <div class="pkc-note amber"><span class="pkc-ni">${ic('alert', 18)}</span><div><b>Keuntungan Operasional</b><p>Konfigurasi wilayah yang tepat memberikan manfaat signifikan:</p><ul>${li('Pelaporan keuangan terpisah antar wilayah')}${li('Evaluasi performa bisnis berdasarkan wilayah')}${li('Pembagian tanggung jawab pengelolaan yang jelas')}${li('Analisis pendapatan per area yang akurat')}</ul></div></div>
      <div class="pkc-note green"><span class="pkc-ni">${ic('info', 18)}</span><div><b>Best Practice</b><p>Pastikan wilayah yang dipilih sudah aktif dan memiliki konfigurasi yang lengkap (minimal satu router) sebelum menambahkan paket internet.</p></div></div>
      <div class="pkc-note gray"><span class="pkc-ni">${ic('router', 18)}</span><div><b>Cara kerja di Pulse</b><p>Saat paket disimpan, PPP profile dengan <i>Profile Name</i> yang sama dibuat/diperbarui di <b>router yang dicentang</b> pada form paket (default semua router wilayah). Edit Paket menyinkronkan rate limit, local address, IP pool/range, parent queue, dan queue type (Rx/Tx otomatis mengikuti versi RouterOS: 7.18+ memakai dua Queue Type, versi lama satu). Baca IP Pool / Parent Queue / Queue Type juga hanya dari router yang dicentang. Harga pelanggan dipakai invoice, auto invoice, prorata, dan broadcast. Menghapus paket hanya menghapus dari katalog, bukan dari MikroTik.</p></div></div>`,
    [{ text: 'Mengerti', primary: true, onClick: (c) => c.close() }], { icon: 'pin' });
  }

  // ---------- Impor ----------
  function openImport() {
    if (!S.regions.length) return flash(false, 'Belum ada wilayah yang bisa Anda kelola.');
    const pre = S.region || (S.regions.length === 1 ? S.regions[0].name : '');
    const m = M.modal('Impor dari Router', `
      <p class="pkc-sub">Membaca PPP profile dari semua router di wilayah yang dipilih, lalu menambahkannya ke katalog. Profile yang sudah ada di katalog dilewati dan tidak ada yang diubah di router.</p>
      <label class="ui-f"><span class="ui-fl">Wilayah</span><select id="pkcImpRegion"><option value="">— pilih wilayah —</option>${S.regions.map((r) => `<option value="${esc(r.name)}" ${r.name === pre ? 'selected' : ''}>${esc(r.name)} (${r.routers} router)</option>`).join('')}</select></label>
      <p class="ui-hint" style="margin-top:10px">Paket hasil impor memakai harga yang sudah tersimpan (harga wilayah/umum) dan berlaku untuk semua router wilayah. Harga Provider diisi sama dengan harga paket, silakan sesuaikan lewat Edit (termasuk memilih router yang berlaku). Aturan jatuh tempo mengikuti perilaku saat ini (tanggal tetap, bergeser bila telat bayar).</p>
      <p class="ui-msg" id="pkcImpErr"></p>`,
    [{ text: 'Batal', onClick: (c) => c.close() }, { text: 'Impor', icon: 'database', primary: true, onClick: async (c) => {
      const err = m.ov.querySelector('#pkcImpErr'); err.className = 'ui-msg';
      const region = m.ov.querySelector('#pkcImpRegion').value;
      if (!region) { err.className = 'ui-msg err'; err.textContent = 'Pilih wilayah dulu.'; return; }
      c.btn.disabled = true; c.btn.textContent = 'Mengimpor…';
      const d = await M.j('/api/catalog/import', 'POST', { region });
      if (!d.ok) { c.btn.disabled = false; c.btn.textContent = 'Impor'; err.className = 'ui-msg err'; err.textContent = d.error || 'Gagal mengimpor.'; return; }
      c.close();
      const extra = [d.skipped.length ? `${d.skipped.length} dilewati: ${d.skipped.slice(0, 5).join(', ')}${d.skipped.length > 5 ? '…' : ''}` : '', d.errors.length ? 'Router gagal dibaca: ' + d.errors.join('; ') : ''].filter(Boolean).join(' · ');
      flash(!d.errors.length, `${d.added.length} paket diimpor ke wilayah ${region}.${extra ? ' ' + extra : ''}`);
      load(true);
    } }], { icon: 'database' });
  }

  // ---------- Form Tambah / Edit ----------
  function openForm(p) {
    const edit = !!p;
    const cur = p || {};
    const rawRegions = S.regions;
    if (!rawRegions.length) return flash(false, 'Belum ada wilayah yang bisa Anda kelola. Buat wilayah dulu.');
    const st = { type: cur.speedType || 'fix', period: cur.period || 'fix', profileTouched: edit && !cur.useProfileName };
    const unitSel = (id, u) => `<select id="${id}" data-native class="pkc-unit">${['k', 'M', 'G'].map((x) => `<option value="${x}" ${x === u ? 'selected' : ''}>${UNIT_NAME[x]}</option>`).join('')}</select>`;
    const rate = (id, label, icon, o, defU) => `<div class="pkc-rate"><span class="ui-fl pkc-rl">${ic(icon, 14)}${label}</span><div class="pkc-rrow"><span class="ui-in"><input id="${id}" type="number" min="0" step="any" inputmode="decimal" placeholder="10" value="${o ? esc(o.v) : ''}"/></span>${unitSel(id + 'U', o ? o.u : defU)}</div></div>`;
    const chk = (id, label, hint, on, extra) => `<div class="pkc-chk"><label><input type="checkbox" id="${id}" ${on ? 'checked' : ''} ${extra || ''}/><span>${label}</span></label>${hint ? `<p class="ui-hint">${hint}</p>` : ''}</div>`;
    const b = cur.burst || {};
    const m = M.modal(edit ? 'Edit Paket Internet' : 'Tambah Paket Internet', `
      <p class="pkc-sub" style="margin-top:-4px">${edit ? 'Ubah pengaturan paket internet' : 'Buat paket internet baru untuk pelanggan'}</p>
      <div class="pkc-form">
        <label class="ui-f"><span class="ui-fl">Nama Paket <b class="req">*</b></span><span class="ui-in"><input id="pkcName" type="text" maxlength="64" value="${esc(cur.name || '')}" placeholder="Contoh: Basic 10 Mbps" autocomplete="off"/></span></label>
        <label class="ui-f"><span class="ui-fl">Deskripsi</span><span class="ui-in"><input id="pkcDesc" type="text" maxlength="240" value="${esc(cur.description || '')}" placeholder="Contoh: Internet rumah 10 Mbps tanpa FUP" autocomplete="off"/></span></label>
        <label class="ui-f"><span class="ui-fl">Tipe Kecepatan <b class="req">*</b></span>
          <select id="pkcType" data-native class="pkc-sel"><option value="fix" ${st.type === 'fix' ? 'selected' : ''}>Fix Speed (Kecepatan Tetap)</option><option value="burst" ${st.type === 'burst' ? 'selected' : ''}>Burst Speed (Kecepatan Burst)</option></select>
          <div class="pkc-hintbox" id="pkcTypeHint"></div></label>
        <div class="pkc-box blue" id="pkcSpeedBox">
          <div class="pkc-boxh" id="pkcSpeedTitle"></div>
          <div class="pkc-two">${rate('pkcDown', 'Download', 'down', cur.down, 'M')}${rate('pkcUp', 'Upload', 'up', cur.up, 'M')}</div>
          <div id="pkcBurstBox" hidden>
            <div class="pkc-boxh sub">Burst limit <small>kecepatan puncak sementara</small></div>
            <div class="pkc-two">${rate('pkcBDown', 'Burst Download', 'down', b.down, 'M')}${rate('pkcBUp', 'Burst Upload', 'up', b.up, 'M')}</div>
            <div class="pkc-boxh sub">Burst threshold <small>batas rata-rata sebelum burst berhenti</small></div>
            <div class="pkc-two">${rate('pkcTDown', 'Threshold Download', 'down', b.thrDown, 'M')}${rate('pkcTUp', 'Threshold Upload', 'up', b.thrUp, 'M')}</div>
            <label class="ui-f" style="margin-top:10px"><span class="ui-fl">Burst time <em>detik</em></span><span class="ui-in"><input id="pkcBTime" type="number" min="1" max="3600" step="1" inputmode="numeric" placeholder="10" value="${esc(b.time || '')}"/></span></label>
          </div>
          <div class="pkc-prev"><span>Rate-limit ke MikroTik</span><code id="pkcPrev"></code></div>
        </div>
        <label class="ui-f"><span class="ui-fl">Periode Aktif</span>
          <select id="pkcPeriod" data-native class="pkc-sel"><option value="fix" ${st.period === 'fix' ? 'selected' : ''}>Fix (Jatuh Tempo Tetap)</option><option value="active" ${st.period === 'active' ? 'selected' : ''}>Masa Aktif (Dihitung dari Hari Pembayaran)</option></select></label>
        <div class="pkc-box blue" id="pkcShiftBox">${chk('pkcShift', 'Geser Jatuh Tempo Otomatis Saat Telat Bayar', 'Jika diaktifkan, ketika pelanggan telat bayar, maka tanggal jatuh tempo bulan berikutnya akan bergeser mengikuti tanggal pembayaran. Jika tidak diaktifkan, jatuh tempo tetap pada tanggal yang sama setiap bulan.', cur.shiftDue)}</div>
        <p class="ui-hint"><b>Fix:</b> Jatuh tempo tetap di tanggal yang sama setiap bulan. <b>Masa Aktif:</b> Dihitung dari hari pembayaran.</p>
        ${chk('pkcUseProf', 'Gunakan Profile Name', 'Centang untuk mengisi sendiri nama PPP profile di MikroTik. Jika tidak dicentang, nama profile dibuat otomatis dari kecepatan.', cur.useProfileName)}
        <label class="ui-f" id="pkcProfWrap"><span class="ui-fl">Profile Name di MikroTik</span><span class="ui-in"><input id="pkcProf" type="text" maxlength="64" value="${esc(cur.profileName || '')}" placeholder="Contoh: 10Mbps" autocomplete="off"/></span>
          <span class="ui-hint">Isi nama PPP profile yang sudah ada di MikroTik bila ingin memakainya (tidak ditimpa), atau nama baru untuk dibuat otomatis.</span></label>
        ${chk('pkcUpg', 'Tampilkan di Halaman Upgrade Aplikasi Pelanggan', 'Paket akan ditampilkan di halaman upgrade aplikasi pelanggan.', cur.showUpgrade)}
        ${chk('pkcLegacy', 'Paket Legacy', 'Tandai jika paket ini merupakan paket lama (legacy).', cur.legacy)}
        ${chk('pkcActive', 'Paket Aktif', 'Paket nonaktif tetap tersimpan tetapi ditandai Nonaktif di katalog.', edit ? cur.active !== false : true)}
        ${chk('pkcPublic', 'Tampilkan di halaman paket publik', 'Centang agar paket muncul di halaman /<wilayah>/paket dan portal pelanggan.', cur.public !== false)}
        ${chk('pkcSelf', 'Pelanggan boleh pindah ke paket ini', 'Izinkan pelanggan memilih paket ini sendiri dari portal.', cur.selfChange)}
        <div class="pkc-two">
          <label class="ui-f"><span class="ui-fl">PPN <em>%</em></span><span class="ui-in"><input id="pkcTax" type="number" min="0" max="100" step="any" inputmode="decimal" value="${esc(cur.tax || 0)}" placeholder="0"/></span><span class="ui-hint">Informasi pajak di katalog. Tidak mengubah nominal invoice yang sudah berjalan.</span></label>
          <label class="ui-f"><span class="ui-fl">Fee PIC per perpanjangan</span><span class="ui-in"><input id="pkcPic" type="text" inputmode="numeric" value="${esc(cur.picFee || 0)}" placeholder="0"/></span><span class="ui-hint">Komisi petugas/agen saat perpanjangan.</span></label>
        </div>
        ${chk('pkcBhp', 'BHP / USO aktif', 'Tandai paket yang dikenakan BHP/USO sesuai pengaturan pajak aplikasi.', cur.bhp)}
        <div class="pkc-two">
          <label class="ui-f"><span class="ui-fl">Harga Provider <b class="req">*</b></span><span class="ui-in"><input id="pkcProv" type="text" inputmode="numeric" placeholder="Contoh: 120000" value="${edit ? esc(cur.providerPrice) : ''}"/></span><span class="ui-hint">Harga yang dikenakan kepada reseller saat acc tagihan.</span></label>
          <label class="ui-f"><span class="ui-fl">Harga Reseller <b class="req">*</b></span><span class="ui-in"><input id="pkcPrice" type="text" inputmode="numeric" placeholder="Contoh: 150000" value="${edit ? esc(cur.price) : ''}"/></span><span class="ui-hint">Harga untuk pelanggan (dipakai invoice). Isi 0 untuk paket gratis.</span></label>
        </div>
        <label class="ui-f"><span class="ui-fl">Wilayah <b class="req">*</b></span>
          <select id="pkcReg" ${edit ? 'disabled' : ''}><option value="">- pilih wilayah -</option>${rawRegions.map((r) => `<option value="${esc(r.name)}" data-icon="pin" data-sub="${r.routers} router" ${norm(r.name) === norm(cur.region || S.region || (rawRegions.length === 1 ? rawRegions[0].name : '')) ? 'selected' : ''}>${esc(r.name)}</option>`).join('')}</select>
          <span class="ui-hint">${edit ? 'Wilayah paket tidak bisa dipindah.' : 'Pilih wilayah untuk paket ini (wajib).'}</span></label>
        <div class="pkc-box blue" id="pkcRtBox">
          <div class="pkc-boxh">${ic('router', 16)}Router yang Berlaku <small id="pkcRtCount"></small></div>
          <div class="pkc-rgrid" id="pkcRouters"></div>
          <p class="ui-hint" id="pkcRtHint"></p>
        </div>
        <div class="pkc-two">
          <label class="ui-f"><span class="ui-fl">Local Address</span><span class="ui-in"><input id="pkcLocal" type="text" value="${esc(cur.local || '')}" placeholder="10.10.0.1" autocomplete="off"/></span></label>
          <div class="ui-f pkc-qfield">
            <span class="ui-fl">Queue Type <em>dari MikroTik</em><span class="pkc-qtmode" id="pkcQMode"></span></span>
            <div id="pkcQTSingleWrap"><select id="pkcQT" data-native class="pkc-sel"><option value="">— default router —</option></select></div>
            <div id="pkcQTDualWrap" hidden>
              <div class="pkc-qpair">
                <label class="pkc-qsel"><span>Rx</span><select id="pkcQTRx" data-native class="pkc-sel"><option value="">— default —</option></select></label>
                <label class="pkc-qsel"><span>Tx</span><select id="pkcQTTx" data-native class="pkc-sel"><option value="">— default —</option></select></label>
              </div>
            </div>
            <span class="ui-hint" id="pkcQTHint">Pilih dari daftar Queue Type di router.</span>
          </div>
        </div>
        <details class="pkc-adv" id="pkcAdv" ${cur.local || cur.pool || cur.ranges || cur.parentQueue || cur.queueType || cur.queueTypeRx || cur.queueTypeTx || cur.insertQueue ? 'open' : ''}><summary>Pengaturan lanjutan MikroTik (opsional)</summary>
          <p class="ui-hint">Dipakai saat PPP profile dibuat atau diperbarui di router. Perubahan disinkronkan ke profile yang sudah ada.</p>
          <div class="pkc-two">
            <label class="ui-f"><span class="ui-fl">IP Pool <em>dari MikroTik</em></span><select id="pkcPool" data-native class="pkc-sel"><option value="">— tanpa pool —</option></select><span class="ui-hint" id="pkcPoolHint">Pilih IP Pool yang ada di router.</span></label>
            <label class="ui-f"><span class="ui-fl">Parent Queue <em>dari MikroTik</em></span><select id="pkcParent" data-native class="pkc-sel"><option value="">— tanpa parent queue —</option></select><span class="ui-hint" id="pkcParentHint">Antrean induk tempat queue dinamis pelanggan paket ini ditempatkan.</span></label>
          </div>
          <label class="ui-f" style="margin-top:10px"><span class="ui-fl">Range IP <em>opsional, terisi otomatis dari pool</em></span><span class="ui-in"><input id="pkcRanges" type="text" value="${esc(cur.ranges || '')}" placeholder="10.20.0.10-10.20.0.200" autocomplete="off"/></span><span class="ui-hint" id="pkcRangesHint">Opsional, terisi otomatis dari pool yang dipilih.</span></label>
          <label class="ui-f" style="margin-top:10px"><span class="ui-fl">Insert Queue Before</span><select id="pkcIQ" data-native class="pkc-sel"><option value="">— none —</option><option value="first">first</option><option value="bottom">bottom</option></select><span class="ui-hint">Disimpan untuk konfigurasi queue; tidak mengubah profile yang sudah ada.</span></label>
          <div style="margin-top:10px"><button type="button" class="ui-link" id="pkcOptReload">Muat ulang daftar pool &amp; parent queue dari router</button></div>
          <p class="ui-hint" id="pkcOptMsg"></p>
        </details>
      </div>
      <p class="ui-msg" id="pkcErr"></p>`,
    [{ text: 'Batal', onClick: (c) => c.close() }, { text: edit ? 'Simpan' : 'Tambah', icon: edit ? 'save' : 'plus', primary: true, onClick: (c) => save(c) }], { icon: edit ? 'edit' : 'plus', full: true });

    // PC: isi penuh area konten (sidebar & header tetap terlihat). Ukuran diukur dari elemen yang tampil.
    const fitFull = () => {
      let l = 0, t = 0;
      if (window.innerWidth >= 900) {
        const vis = (el) => { if (!el) return null; const cs = getComputedStyle(el); if (cs.display === 'none' || cs.visibility === 'hidden') return null; const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 ? r : null; };
        const side = vis(document.querySelector('#mDrawer')) || vis(document.querySelector('aside')) || vis(document.querySelector('.sidebar'));
        if (side && side.left <= 1 && side.right > 0 && side.right < window.innerWidth * 0.5) l = Math.round(side.right);
        const top = vis(document.querySelector('.topbar')) || vis(document.querySelector('header.m-top'));
        if (top && top.top <= 1) t = Math.round(top.bottom);
      }
      m.ov.style.setProperty('--pkc-l', l + 'px'); m.ov.style.setProperty('--pkc-t', t + 'px');
    };
    fitFull();
    const onResize = () => { if (!m.ov.isConnected) return window.removeEventListener('resize', onResize); fitFull(); };
    window.addEventListener('resize', onResize);

    const q = (s) => m.ov.querySelector(s);
    const val = (id) => q('#' + id).value.trim();
    const num = (id) => { const v = val(id); return v === '' ? null : Number(v); };
    const rateOf = (id) => { const v = num(id); return v ? { v, u: q('#' + id + 'U').value } : null; };

    function autoProf() {
      const d = rateOf('pkcDown'), u = rateOf('pkcUp'); if (!d || !u) return '';
      const n = (o) => `${o.v}${UNIT_NAME[o.u]}`;
      return (d.v === u.v && d.u === u.u ? n(d) : `${n(d)}-${n(u)}`) + (q('#pkcType').value === 'burst' ? '-Burst' : '');
    }
    function rateText() {
      const d = rateOf('pkcDown'), u = rateOf('pkcUp'); if (!d || !u) return 'belum lengkap';
      let s = `${u.v}${u.u}/${d.v}${d.u}`;
      if (q('#pkcType').value === 'burst') {
        const bd = rateOf('pkcBDown'), bu = rateOf('pkcBUp'), td = rateOf('pkcTDown'), tu = rateOf('pkcTUp'), t = num('pkcBTime');
        if (!bd || !bu || !td || !tu || !t) return s + ' + burst (belum lengkap)';
        s += ` ${bu.v}${bu.u}/${bd.v}${bd.u} ${tu.v}${tu.u}/${td.v}${td.u} ${t}/${t}`;
      }
      return s;
    }
    function refresh() {
      const burst = q('#pkcType').value === 'burst';
      q('#pkcBurstBox').hidden = !burst;
      q('#pkcTypeHint').textContent = burst ? 'Burst Speed: kecepatan boleh melonjak di atas batas dasar untuk waktu singkat bila trafik masih di bawah threshold.' : 'Fix Speed: Kecepatan internet tetap sesuai paket yang dipilih';
      q('#pkcSpeedTitle').innerHTML = `${ic('wifi', 16)}Konfigurasi Kecepatan ${burst ? 'Burst' : 'Fix'}`;
      const active = q('#pkcPeriod').value === 'active';
      q('#pkcShiftBox').classList.toggle('is-off', active); q('#pkcShift').disabled = active; if (active) q('#pkcShift').checked = false;
      const use = q('#pkcUseProf').checked;
      q('#pkcProfWrap').hidden = !use;
      q('#pkcProf').disabled = !use;
      q('#pkcPrev').textContent = rateText();
    }
    // Data lama: profile kustom yang dulu disimpan tanpa centang tetap dianggap diisi manual
    if (edit && !cur.useProfileName && cur.profileName && cur.profileName !== autoProf()) q('#pkcUseProf').checked = true;
    m.ov.addEventListener('input', refresh);
    m.ov.addEventListener('change', refresh);
    refresh();

    // ---- Pilihan IP Pool, Parent Queue, Queue Type langsung dari router wilayah ----
    const OPT = { pools: [], queues: [], queueTypes: [], versions: [], queueMode: 'single', loaded: false, errors: [], seq: 0 };
    const initQTraw = String(cur.queueType || '').trim();
    let initRx = String(cur.queueTypeRx || '').trim();
    let initTx = String(cur.queueTypeTx || '').trim();
    if (!initRx && !initTx && initQTraw.includes('/')) {
      const pp = initQTraw.split('/'); initRx = pp[0].trim(); initTx = pp.slice(1).join('/').trim();
    } else if (!initRx && !initTx && initQTraw) initRx = initQTraw;
    const setSel = (id, html, value) => {
      const el = q('#' + id); if (!el) return;
      el.innerHTML = html;
      el.value = value && [...el.options].some((o) => o.value === value) ? value : '';
    };
    function paintOpts() {
      const poolNames = OPT.pools.map((x) => x.name);
      const queueNames = OPT.queues.map((x) => x.name);
      const prevPool = q('#pkcPool').value, prevParent = q('#pkcParent').value, prevIQ = q('#pkcIQ').value;
      const prevQT = q('#pkcQT').value, prevRx = q('#pkcQTRx').value, prevTx = q('#pkcQTTx').value;
      const autoPoolOpt = edit ? '' : '<option value="__new__">+ Buat IP pool baru dari billing (POOL-nama paket)</option>';
      const wantPool = prevPool || (edit ? (cur.pool || '') : '__new__');
      const wantParent = prevParent || (edit ? (cur.parentQueue || '') : '');
      const wantQT = prevQT || (edit ? (initRx && !initTx ? initRx : initQTraw) : '');
      const wantRx = prevRx || (edit ? initRx : '');
      const wantTx = prevTx || (edit ? initTx : '');
      const wantIQ = prevIQ || (edit ? (cur.insertQueue || '') : '');
      setSel('pkcPool', '<option value="">- tanpa pool -</option>' + autoPoolOpt + OPT.pools.map((x) => `<option value="${esc(x.name)}">${esc(x.name)}${x.ranges ? ' - ' + esc(x.ranges) : ''}</option>`).join('') + (wantPool !== '__new__' && wantPool && !poolNames.includes(wantPool) ? `<option value="${esc(wantPool)}">${esc(wantPool)}</option>` : ''), wantPool);
      setSel('pkcParent', '<option value="">- tanpa parent queue -</option>' + OPT.queues.map((x) => `<option value="${esc(x.name)}">${esc(x.name)}${x.type ? ' (' + esc(x.type) + ')' : ''}</option>`).join('') + (wantParent && !queueNames.includes(wantParent) ? `<option value="${esc(wantParent)}">${esc(wantParent)}</option>` : ''), wantParent);
      const qtOpts = (ph) => `<option value="">${ph}</option>` + OPT.queueTypes.map((x) => `<option value="${esc(x)}">${esc(x)}</option>`).join('');
      setSel('pkcQT', qtOpts('— default router —') + (wantQT && !OPT.queueTypes.includes(wantQT) ? `<option value="${esc(wantQT)}">${esc(wantQT)}</option>` : ''), wantQT);
      setSel('pkcQTRx', qtOpts('— default —') + (wantRx && !OPT.queueTypes.includes(wantRx) ? `<option value="${esc(wantRx)}">${esc(wantRx)}</option>` : ''), wantRx);
      setSel('pkcQTTx', qtOpts('— default —') + (wantTx && !OPT.queueTypes.includes(wantTx) ? `<option value="${esc(wantTx)}">${esc(wantTx)}</option>` : ''), wantTx);
      setSel('pkcIQ', '<option value="">- none -</option><option value="first">first</option><option value="bottom">bottom</option>' + OPT.queues.map((x) => `<option value="${esc(x.name)}">${esc(x.name)}</option>`).join('') + (wantIQ && wantIQ !== 'bottom' && wantIQ !== 'first' && !queueNames.includes(wantIQ) ? `<option value="${esc(wantIQ)}">${esc(wantIQ)}</option>` : ''), wantIQ);
      const dual = OPT.queueMode !== 'single';
      const sw = q('#pkcQTSingleWrap'), dw = q('#pkcQTDualWrap');
      if (sw) sw.hidden = dual;
      if (dw) dw.hidden = !dual;
      const vers = OPT.versions || [];
      const modeEl = q('#pkcQMode');
      if (modeEl) {
        modeEl.textContent = OPT.loaded ? (dual ? 'Rx/Tx · ROS 7.18+' : 'Single') : '';
        modeEl.title = vers.map((v) => `${v.label}: ${v.version || '?'}`).join('\n');
      }
      const err = (re) => OPT.errors.find((x) => re.test(x)) || '';
      const pErr = err(/^IP pool/i), qErr = err(/^(Queue Tree|Simple Queue)/i), tErr = err(/^Queue Type/i);
      const pHint = q('#pkcPoolHint'), qHint = q('#pkcParentHint'), tHint = q('#pkcQTHint');
      if (pHint) pHint.textContent = pErr ? 'Gagal memuat IP pool: ' + pErr.replace(/^[^:]+:\s*/, '') : (OPT.pools.length ? OPT.pools.length + ' IP pool tersedia di router.' : 'Router belum punya IP pool (buat dulu di IP > Pool).');
      if (qHint) qHint.textContent = qErr ? 'Gagal memuat parent queue: ' + qErr.replace(/^[^:]+:\s*/, '') : (OPT.queues.length ? OPT.queues.length + ' queue tersedia di router.' : 'Router belum punya Queue Tree / Simple Queue untuk dijadikan parent.');
      const vTxt = vers.filter((v) => v.version).map((v) => `${v.label} ${v.version}`).join(', ');
      if (tHint) tHint.textContent = tErr ? 'Gagal memuat Queue Type: ' + tErr.replace(/^[^:]+:\s*/, '') : (OPT.queueTypes.length ? `${OPT.queueTypes.length} Queue Type tersedia${dual ? ' (Rx/Tx terdeteksi otomatis)' : ''}${vTxt ? ' · ' + vTxt : ''}.` : 'Daftar Queue Type router kosong.');
      syncPoolUi();
    }
    const autoPoolName = () => ('POOL-' + String(val('pkcName') || '').trim().replace(/\s+/g, '-')).slice(0, 64);
    function syncPoolUi() {
      const poolEl = q('#pkcPool'), rEl = q('#pkcRanges'), pHint = q('#pkcPoolHint');
      if (!poolEl || !rEl) return;
      const isNew = !edit && poolEl.value === '__new__';
      rEl.required = isNew;
      if (pHint) {
        const pErr = OPT.errors.find((x) => /^IP pool/i.test(x));
        if (pErr) pHint.textContent = 'Gagal memuat IP pool: ' + pErr.replace(/^[^:]+:\s*/, '');
        else if (isNew) pHint.textContent = `IP pool "${autoPoolName() || 'POOL-nama-paket'}" akan dibuat otomatis di router memakai Range IP di bawah.`;
        else if (OPT.pools.length) pHint.textContent = OPT.pools.length + ' IP pool tersedia di router.';
        else pHint.textContent = 'Router belum punya IP pool (buat dulu di IP > Pool).';
      }
      const rHint = q('#pkcRangesHint');
      if (rHint) rHint.textContent = isNew ? 'Wajib diisi untuk membuat IP pool otomatis. Contoh: 10.20.0.10-10.20.0.200' : 'Opsional, terisi otomatis dari pool yang dipilih.';
    }
    async function loadOpts() {
      const reg = q('#pkcReg').value, msgEl = q('#pkcOptMsg');
      const ids = [...RT.ids];
      if (!reg) { OPT.pools = []; OPT.queues = []; OPT.queueTypes = []; OPT.versions = []; OPT.queueMode = 'single'; OPT.loaded = false; OPT.errors = []; paintOpts(); if (msgEl) msgEl.textContent = 'Pilih wilayah dulu untuk memuat pilihan dari router.'; return; }
      if (!ids.length) { OPT.pools = []; OPT.queues = []; OPT.queueTypes = []; OPT.versions = []; OPT.queueMode = 'single'; OPT.loaded = false; OPT.errors = []; paintOpts(); if (msgEl) msgEl.textContent = 'Centang minimal satu router untuk memuat pilihan dari router.'; return; }
      const seq = ++OPT.seq;
      if (msgEl) msgEl.textContent = 'Memuat pool, queue, dan versi RouterOS…';
      const d = await M.j('/api/catalog/options?region=' + encodeURIComponent(reg) + '&routerIds=' + encodeURIComponent(ids.join(',')));
      if (seq !== OPT.seq || !m.ov.isConnected) return;
      if (!d || !d.ok) {
        OPT.pools = []; OPT.queues = []; OPT.queueTypes = []; OPT.versions = []; OPT.queueMode = 'single'; OPT.loaded = false; OPT.errors = [(d && d.error) || 'Gagal memuat pilihan dari router.'];
        paintOpts(); if (msgEl) msgEl.textContent = 'Gagal: ' + OPT.errors[0]; return;
      }
      OPT.pools = d.pools || []; OPT.queues = d.queues || []; OPT.queueTypes = d.queueTypes || []; OPT.errors = d.errors || [];
      OPT.versions = d.versions || []; OPT.queueMode = d.queueMode || 'single'; OPT.loaded = true;
      paintOpts();
      if (msgEl) msgEl.textContent = OPT.errors.length ? 'Sebagian pilihan gagal dimuat: ' + OPT.errors[0] : (d.router ? 'Pilihan dimuat dari router ' + d.router.label + '.' : 'Tidak ada router aktif yang dicentang di wilayah ini.');
    }
    // ---- Ceklis router yang berlaku (hanya router dalam wilayah terpilih) ----
    const RT = { ids: new Set() };
    const regionOf = (name) => rawRegions.find((r) => norm(r.name) === norm(name));
    function rtHint() {
      const regName = q('#pkcReg').value, reg = regionOf(regName), list = (reg && reg.routerList) || [];
      const cnt = q('#pkcRtCount'), hint = q('#pkcRtHint');
      if (cnt) cnt.textContent = list.length ? `${RT.ids.size}/${list.length} dipilih` : '';
      if (hint) hint.textContent = !regName ? 'Pilih wilayah dulu untuk menampilkan daftar router.' : !list.length ? 'Wilayah ini belum punya router aktif. Tambahkan router dulu di menu Router.' : RT.ids.size ? `${RT.ids.size} dari ${list.length} router dicentang. PPP profile dan pilihan pool/queue hanya disinkronkan/dibaca dari router yang dicentang.` : 'Centang minimal satu router.';
    }
    function paintRouters(reset) {
      const regName = q('#pkcReg').value, reg = regionOf(regName), list = (reg && reg.routerList) || [];
      const wrapEl = q('#pkcRouters');
      if (reset) {
        const curIds = Array.isArray(cur.routerIds) ? cur.routerIds.filter(Boolean) : [];
        RT.ids = new Set(list.filter((r) => !curIds.length || curIds.includes(r.id)).map((r) => r.id));
      }
      RT.ids = new Set([...RT.ids].filter((id) => list.some((r) => r.id === id)));
      if (!regName) wrapEl.innerHTML = '<span class="pkc-rtempty">Pilih wilayah dulu untuk menampilkan daftar router.</span>';
      else if (!list.length) wrapEl.innerHTML = '<span class="pkc-rtempty">Belum ada router aktif di wilayah ini.</span>';
      else wrapEl.innerHTML = list.map((r) => `<label class="pkc-rtchk"><input type="checkbox" value="${esc(r.id)}" ${RT.ids.has(r.id) ? 'checked' : ''}/><span><b>${esc(r.label)}</b>${r.host ? `<small>${esc(r.host)}</small>` : ''}</span></label>`).join('');
      rtHint();
    }
    q('#pkcRouters').addEventListener('change', (e) => {
      const cb = e.target.closest('input[type=checkbox]'); if (!cb) return;
      if (cb.checked) RT.ids.add(cb.value); else RT.ids.delete(cb.value);
      rtHint(); loadOpts();
    });
    paintRouters(true);
    paintOpts();
    loadOpts();
    q('#pkcReg').addEventListener('change', () => { paintRouters(true); setTimeout(loadOpts, 30); });
    q('#pkcOptReload').addEventListener('click', () => loadOpts());
    q('#pkcPool').addEventListener('change', () => {
      const sel = q('#pkcPool').value;
      const p = OPT.pools.find((x) => x.name === sel);
      const rEl = q('#pkcRanges');
      if (rEl && p && p.ranges && (!rEl.value.trim() || /^\d+\.\d+\.\d+\.\d+-/.test(rEl.value.trim()))) rEl.value = p.ranges;
      syncPoolUi();
    });
    q('#pkcName').addEventListener('input', syncPoolUi);

    if (!edit && !(window.matchMedia && matchMedia('(pointer:coarse)').matches)) setTimeout(() => { const f = q('#pkcName'); if (f) f.focus({ preventScroll: true }); }, 60);

    async function save(c) {
      const err = q('#pkcErr'); err.className = 'ui-msg';
      const bad = (t) => { err.className = 'ui-msg err'; err.innerHTML = ic('alert', 16) + '<span>' + esc(t) + '</span>'; };
      const name = val('pkcName'); if (!name) return bad('Nama paket wajib diisi.');
      const down = rateOf('pkcDown'), up = rateOf('pkcUp'); if (!down || !up) return bad('Isi kecepatan download dan upload.');
      const reg = q('#pkcReg').value; if (!reg) return bad('Wilayah wajib dipilih.');
      const regObj = regionOf(reg), regRouters = (regObj && regObj.routerList) || [];
      const routerIds = [...RT.ids].filter((id) => regRouters.some((r) => r.id === id));
      if (!routerIds.length) return bad(regRouters.length ? 'Centang minimal satu router untuk paket ini.' : 'Wilayah ini belum punya router aktif. Tambahkan router dulu di menu Router.');
      if (val('pkcProv') === '' || val('pkcPrice') === '') return bad('Harga Provider dan Harga Reseller wajib diisi.');
      const use = q('#pkcUseProf').checked;
      const profName = use ? val('pkcProf') : autoProf();
      if (use && !profName) return bad('Profile Name di MikroTik wajib diisi bila dicentang.');
      const dual = OPT.queueMode !== 'single';
      let queueType = '', queueTypeRx = '', queueTypeTx = '';
      if (dual) {
        queueTypeRx = val('pkcQTRx'); queueTypeTx = val('pkcQTTx');
        if (queueTypeRx && queueTypeTx) queueType = `${queueTypeRx}/${queueTypeTx}`;
        else if (queueTypeRx) queueType = queueTypeRx;
        else if (queueTypeTx) queueType = `default/${queueTypeTx}`;
      } else if (OPT.loaded || !edit) {
        queueType = val('pkcQT');
      } else {
        queueType = initQTraw; queueTypeRx = initRx; queueTypeTx = initTx;
      }
      const selPool = val('pkcPool');
      const createPool = !edit && selPool === '__new__';
      const ranges = val('pkcRanges');
      if (createPool) {
        if (!ranges) return bad('Range IP wajib diisi untuk membuat IP pool otomatis (POOL-' + name.replace(/\s+/g, '-') + ').');
        if (!/^\s*\d{1,3}(?:\.\d{1,3}){3}(?:-\d{1,3}(?:\.\d{1,3}){3})?(?:\s*,\s*\d{1,3}(?:\.\d{1,3}){3}(?:-\d{1,3}(?:\.\d{1,3}){3})?)*\s*$/.test(ranges)) return bad('Format Range IP tidak valid. Contoh: 10.20.0.10-10.20.0.200');
      }
      const body = {
        name, region: reg, speedType: q('#pkcType').value, down, up, period: q('#pkcPeriod').value, shiftDue: q('#pkcShift').checked,
        useProfileName: use, profileName: profName, showUpgrade: q('#pkcUpg').checked, legacy: q('#pkcLegacy').checked, active: q('#pkcActive').checked,
        description: val('pkcDesc'), public: q('#pkcPublic').checked, selfChange: q('#pkcSelf').checked,
        tax: num('pkcTax'), picFee: val('pkcPic'), bhp: q('#pkcBhp').checked,
        providerPrice: val('pkcProv'), price: val('pkcPrice'), local: val('pkcLocal'), pool: createPool ? '' : selPool,
        ranges, parentQueue: val('pkcParent'), queueType, queueTypeRx, queueTypeTx, insertQueue: val('pkcIQ'), routerIds,
      };
      if (createPool) body.createPool = true;
      if (body.speedType === 'burst') body.burst = { down: rateOf('pkcBDown'), up: rateOf('pkcBUp'), thrDown: rateOf('pkcTDown'), thrUp: rateOf('pkcTUp'), time: num('pkcBTime') };
      c.btn.disabled = true;
      const d = edit ? await M.j('/api/catalog/' + encodeURIComponent(p.id), 'PUT', body) : await M.j('/api/catalog', 'POST', body);
      c.btn.disabled = false;
      if (!d.ok) return bad(d.error || 'Gagal menyimpan paket.');
      c.close();
      const made = (d.sync || []).filter((x) => x.status === 'dibuat' || x.status === 'diperbarui').length;
      const poolTxt = d.poolName ? ` IP pool ${d.poolName} siap di MikroTik.` : '';
      flash(!d.warning, `Paket ${name} ${edit ? 'diperbarui' : 'ditambahkan'}${made ? `; profile di ${made} router disinkronkan` : ''}.${poolTxt}${d.warning ? ' ' + d.warning : ''}`);
      load(true);
    }
  }

  window.PulseCatalog = { mount, show };
})();
