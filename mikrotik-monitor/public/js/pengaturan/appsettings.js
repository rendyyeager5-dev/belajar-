/* Menu Pengaturan › Pengaturan: Import & Export Pelanggan, Informasi Aplikasi (nama, deskripsi, logo),
   Informasi Perusahaan, Pengaturan Pajak, Pengaturan Sistem & Kebijakan. Memakai /api/app-settings/*.
   Juga menerapkan branding (nama & logo aplikasi) ke halaman login, header, dan drawer. */
(function () {
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const rp = (n) => 'Rp ' + Number(n || 0).toLocaleString('id-ID');
  const ic = (n, sz) => (window.PulseUI ? window.PulseUI.icon(n, sz) : '');
  async function j(url, method, body, raw) {
    const opt = { method: method || 'GET', credentials: 'same-origin' };
    if (raw !== undefined) { opt.body = raw.body; opt.headers = { 'Content-Type': raw.type }; }
    else if (body) { opt.headers = { 'Content-Type': 'application/json' }; opt.body = JSON.stringify(body); }
    try {
      const r = await fetch(url, opt);
      let d = null; try { d = await r.json(); } catch (e) { d = null; }
      if (d == null) return { ok: false, error: 'Server membalas tidak valid (HTTP ' + r.status + '). Pastikan server sudah di-restart dengan versi terbaru.' };
      return d;
    } catch (e) { return { ok: false, error: 'Tidak bisa menghubungi server aplikasi.' }; }
  }
  const setMsg = (el, ok, t) => { if (el) { el.className = 'mod-msg ' + (ok ? 'ok' : 'err'); el.textContent = t || ''; } };

  /* ================= Branding & kebijakan (dipakai seluruh aplikasi) ================= */
  const Brand = window.PulseBrand = { name: 'Pulse', description: '', logo: '' };
  const Policy = window.PulsePolicy = { ready: false, data: null, cbs: [], onReady(cb) { if (this.ready) cb(this.data); else this.cbs.push(cb); } };

  const authTitleName = () => (!Brand.name || /^pulse$/i.test(Brand.name)) ? 'Billing Radius' : Brand.name;
  function applyBrand() {
    const name = Brand.name || 'Pulse';
    document.title = name + ' — MikroTik Monitor';
    const apple = $('meta[name="apple-mobile-web-app-title"]'); if (apple) apple.setAttribute('content', name);
    $$('.brand-name, .m-brand-name').forEach((el) => { el.textContent = name.toUpperCase(); });
    const t = $('#appAuthTitle'); if (t && /^Login ke /.test(t.textContent)) t.textContent = 'Login ke ' + authTitleName();
    const foot = $('.auth-foot'); if (foot) foot.textContent = '© ' + new Date().getFullYear() + ' ' + name + ' · MikroTik Monitor';
    $$('.brand-mark').forEach((el) => {
      el.classList.toggle('has-logo', !!Brand.logo);
      const box = el.closest('.m-brand, .brand, .auth-brand');
      if (box) box.classList.toggle('has-logo-parent', !!Brand.logo);
      if (Brand.logo) {
        if (!el.dataset.orig) el.dataset.orig = el.textContent || '';
        el.innerHTML = '<img class="brand-logo" src="' + esc(Brand.logo) + '" alt="Logo" onerror="this.parentNode.classList.remove(\'has-logo\');this.parentNode.textContent=this.parentNode.dataset.orig||\'\'">';
      } else if (el.dataset.orig) { el.textContent = el.dataset.orig; }
    });
  }
  async function loadBrand() {
    try {
      const d = await fetch('/api/app-branding').then((r) => r.json());
      if (d && d.ok) { Brand.name = d.name || 'Pulse'; Brand.description = d.description || ''; Brand.logo = d.logo || ''; }
    } catch (e) { /* tetap pakai default */ }
    applyBrand();
  }
  Brand.apply = applyBrand;
  loadBrand();
  window.addEventListener('load', applyBrand);
  new MutationObserver(() => {
    const t = $('#appAuthTitle');
    if (t && t.textContent !== 'Login ke ' + authTitleName()) applyBrand();
  }).observe(document.body, { childList: true, subtree: true, characterData: true });

  let policyAt = 0;
  async function loadPolicy(force) {
    if (!force && Date.now() - policyAt < 20000) return;
    policyAt = Date.now();
    const d = await j('/api/app-settings/public');
    if (!d.ok) return;
    Policy.data = d; Policy.ready = true;
    Policy.cbs.splice(0).forEach((cb) => { try { cb(d); } catch (e) { /* abaikan */ } });
    applyPolicyToForms(d);
  }
  // Prorata dimatikan -> opsi prorata di form Tambah Pelanggan dikunci. Hutang dilarang -> sembunyikan tombol "Tandai Hutang" (server juga menolak).
  function applyPolicyToForms(d) {
    const pr = $('#caProrata');
    if (pr) {
      const off = !!d.policy && d.policy.prorata === false;
      pr.disabled = off; if (off) pr.checked = false;
      const lab = pr.closest('label');
      if (lab) lab.style.opacity = off ? '.55' : '';
      let n = $('#caProrataOff'); 
      if (off && !n && lab) { n = document.createElement('small'); n.id = 'caProrataOff'; n.className = 'mod-note'; n.textContent = 'Prorata dinonaktifkan di Pengaturan › Pengaturan Sistem & Kebijakan.'; lab.appendChild(n); }
      if (!off && n) n.remove();
    }
    document.body.classList.toggle('no-debt', !d.debtAllowed);
  }
  document.addEventListener('pulse:tab', () => loadPolicy(false));
  document.addEventListener('visibilitychange', () => { if (!document.hidden) loadPolicy(false); });
  setTimeout(() => loadPolicy(false), 1500);
  setInterval(() => loadPolicy(false), 60000);

  /* ================= Halaman Pengaturan ================= */
  const KEBIJAKAN = [
    // key, judul, deskripsi, ikon (warna), bantuan, status ('live' = sudah berefek, 'pending' = tersimpan, aktif saat modulnya tersedia)
    { k: 'autoInvoice', t: 'Auto Invoice', d: 'Generate otomatis', c: 'blue', live: true,
      h: 'Tiap jam, pelanggan yang jatuh temponya tinggal N hari (atau sudah lewat, maks. 45 hari) otomatis dibuatkan invoice Perpanjangan. Pelanggan yang sudah punya invoice periode itu dilewati.',
      extra: (p) => `<label class="as-sub">Hari sebelum jatuh tempo<input type="number" min="0" max="15" id="as_autoInvoiceDays" value="${p.autoInvoiceDays}"/></label>
        <label class="as-chk"><input type="checkbox" id="as_autoInvoiceWa" ${p.autoInvoiceWa ? 'checked' : ''}/> Kirim WhatsApp tagihan</label>
        <div class="as-run"><button type="button" class="btn-collapse" data-run="invoice">Jalankan sekarang</button><small class="mod-note" data-jobst="invoice"></small></div>` },
    { k: 'autoIsolir', t: 'Auto Isolir', d: 'Otomatis disable', c: 'red', live: true,
      h: `Tiap 30 menit, pelanggan yang lewat jatuh tempo + N hari dipindah ke profil isolir (${'${isolirProfile}'}) dan sesinya diputus. Pelanggan dengan invoice berstatus Hutang ditoleransi bila Izinkan Hutang aktif. Bila lebih dari 100 pelanggan akan diisolir sekaligus, proses dihentikan demi keamanan.`,
      extra: (p) => `<label class="as-sub">Hari setelah jatuh tempo<input type="number" min="0" max="15" id="as_isolirDays" value="${p.isolirDays}"/></label>
        <small class="mod-note">Min: 0 hari, Max: 15 hari. 0 = diisolir mulai sehari setelah tanggal jatuh tempo.</small>
        <div class="as-run"><button type="button" class="btn-collapse" data-run="isolir-dry">Simulasi</button><small class="mod-note" data-jobst="isolir"></small></div>` },
    { k: 'autoUnisolir', t: 'Auto Un-isolir', d: 'Aktif kembali setelah lunas', c: 'green', live: true,
      h: 'Setelah tagihan pelanggan lunas dan tidak ada tagihan lain yang belum dibayar, profil PPPoE dikembalikan dari profil isolir ke profil paket asal dan sesi lama diputus otomatis.' },
    { k: 'autoReceiptWa', t: 'Kuitansi WA Otomatis', d: 'Kirim bukti bayar via WhatsApp', c: 'blue', live: true,
      h: 'Setelah pembayaran dicatat lunas (manual, bukti transfer portal, payment gateway, atau rekonsiliasi bank), kuitansi dikirim otomatis ke WhatsApp pelanggan.' },
    { k: 'prorata', t: 'Prorata', d: 'Perhitungan proporsional', c: 'green', live: true, h: 'Jika dimatikan, opsi Prorata di form Tambah Pelanggan dikunci dan server menolak tagihan prorata.' },
    { k: 'changePackage', t: 'Ubah Paket', d: 'Akses pelanggan', c: 'purple', live: false, h: 'Izinkan pelanggan mengganti paket sendiri. Tersimpan, berlaku saat portal pelanggan tersedia.' },
    { k: 'uniqueCode', t: 'Kode Unik', d: 'Auto generate', c: 'orange', live: true, h: 'Menambahkan kode unik 1–999 ke total setiap invoice baru supaya mudah dicocokkan saat transfer.' },
    { k: 'requirePG', t: 'Wajib PG', d: 'Paksa online', c: 'indigo', live: false, h: 'Wajibkan pembayaran lewat Payment Gateway. Tersimpan, berlaku saat modul Payment Gateway tersedia.' },
    { k: 'allowDebt', t: 'Izinkan Hutang', d: 'Toleransi tunggakan', c: 'yellow', live: true, h: 'Jika dimatikan, invoice tidak bisa ditandai Hutang. Jika aktif, pelanggan berhutang tidak ikut diisolir otomatis. Tidak berlaku bila Wajib Prabayar aktif.' },
    { k: 'requirePrepaid', t: 'Wajib Prabayar', d: 'Paksa sistem pembayaran prabayar', c: 'pink', live: true, h: 'Pelanggan harus membayar sebelum masa aktif diperpanjang: invoice tidak boleh dijadikan Hutang (menimpa Izinkan Hutang).' },
    { k: 'customerUpdate', t: 'Izin Pelanggan memperbarui data', d: 'Memperbarui data pelanggan melalui aplikasi pelanggan', c: 'pink', live: false, h: 'Tersimpan, berlaku saat aplikasi pelanggan tersedia.' },
    { k: 'ticketAllTech', t: 'Tiket Ditampilkan ke Semua Teknisi', d: 'Atur visibilitas tiket untuk teknisi.', c: 'blue', live: false, h: 'Tersimpan, berlaku saat modul Tiket tersedia.' },
    { k: 'requireInventory', t: 'Wajib Inventory', d: 'Atur kewajiban inventory saat tambah pelanggan.', c: 'green', live: false, h: 'Tersimpan, berlaku saat modul Inventory tersedia.' },
  ];

  let S = null; let isolirProfile = 'EXPIRE_PULSE';

  function cardHtml(def, p) {
    const help = def.h.replace('${isolirProfile}', esc(isolirProfile));
    return `<div class="as-card${def.extra ? ' as-tall' : ''}" data-k="${def.k}"><div class="as-ch"><span class="as-ico as-${def.c}">${ic(def.live ? 'zap' : 'lock', 18)}</span>
      <div class="as-ct"><b>${def.t} <i class="as-q" title="${esc(help)}">?</i></b><small>${def.d}</small>${def.live ? '' : '<em class="as-soon">Tersimpan · aktif saat modul tersedia</em>'}</div>
      <label class="pk-sw"><input type="checkbox" id="as_${def.k}" ${p[def.k] ? 'checked' : ''}/><i></i></label></div>
      ${def.extra ? `<div class="as-body" data-body="${def.k}">${def.extra(p)}</div>` : ''}</div>`;
  }

  function taxExample() {
    const el = $('#as_taxEx'); if (!el) return;
    const ppn = +$('#as_ppn').value || 0, bhp = +$('#as_bhp').value || 0, uso = +$('#as_uso').value || 0, inc = $('#as_taxInc').checked;
    const sum = ppn + bhp + uso; const base = 100000;
    if (!(sum > 0)) { el.textContent = 'Pajak 0%: tagihan = harga paket, tanpa rincian pajak.'; return; }
    const dpp = inc ? Math.round(base / (1 + sum / 100)) : base;
    const a = Math.round(dpp * ppn / 100), b = Math.round(dpp * bhp / 100), c = Math.round(dpp * uso / 100);
    const total = inc ? base : base + a + b + c;
    el.innerHTML = `Contoh paket ${rp(base)}: ${inc ? 'harga <b>sudah termasuk</b> pajak → DPP ' + rp(total - a - b - c) : 'pajak <b>ditambahkan</b> di atas harga → DPP ' + rp(dpp)} + PPN ${rp(a)} + BHP ${rp(b)} + USO ${rp(c)} = <b>${rp(total)}</b>`;
  }

  function render(root) {
    const co = S.company, ap = S.app, tx = S.tax, po = S.policy;
    const regAdm = !!(window.pulseUser && window.pulseUser.regionAdmin);
    const iex = `<section class="as-sec"><header><h3>${ic('database', 18)} Import &amp; Export Pelanggan</h3></header><div class="as-body2">
        <div class="as-ie">
          <button type="button" class="as-big" id="asImport">${ic('up', 18)} Import Pelanggan</button>
          <button type="button" class="as-big" id="asExport">${ic('down', 18)} Export Pelanggan</button>
        </div>
        <input type="file" id="asFile" accept=".csv,text/csv,text/plain" hidden/>
        <p class="mod-note">Format CSV (judul kolom: username, password, name, phone, region, area, profile, static_ip, due). Import membuat PPPoE secret di <b>router yang sedang terhubung</b> dan selalu diperiksa dulu (pratinjau) sebelum disimpan. Export berisi pelanggan dari semua router tersimpan (tanpa password). <a href="#" id="asTpl">Unduh template CSV</a></p>
        <p class="mod-msg" id="asIeMsg"></p></div></section>`;
    if (regAdm) { root.innerHTML = iex + '<div id="asRegWrap"></div><p class="mod-note">Nama &amp; logo aplikasi serta prefix invoice hanya bisa diubah admin semua wilayah.</p>'; wireIE(root); initRegionSection(root); return; }
    root.innerHTML = `${iex}
      <section class="as-sec"><header><h3>${ic('info', 18)} Informasi Aplikasi</h3></header><div class="as-body2">
        <div class="mod-grid">
          <label class="mod-lbl">Nama Aplikasi<input type="text" id="as_appName" maxlength="60" value="${esc(ap.name)}" autocomplete="off"/></label>
          <label class="mod-lbl">Deskripsi Aplikasi<input type="text" id="as_appDesc" maxlength="200" placeholder="Deskripsi Aplikasi" value="${esc(ap.description)}" autocomplete="off"/></label>
        </div>
        <div class="mod-sec">Logo Perusahaan</div>
        <div class="as-logo"><div class="as-logo-box" id="asLogoBox"></div>
          <div class="as-logo-act"><button type="button" class="btn-collapse" id="asLogoBtn">${ic('up', 16)} Ganti Logo</button><button type="button" class="btn-collapse" id="asLogoDel">${ic('trash', 16)} Hapus Logo</button></div>
          <input type="file" id="asLogoFile" accept="image/png,image/jpeg,image/webp" hidden/>
          <div class="as-tip">${ic('info', 15)} Tips: Gunakan PNG latar transparan (maks 2MB). Logo mendatar maupun kotak sama-sama didukung.</div>
          <p class="mod-msg" id="asLogoMsg"></p></div></div></section>
      <section class="as-sec"><header><h3>${ic('server', 18)} Informasi Perusahaan</h3><small>Tampil di kop invoice cetak / PDF dan ucapan registrasi.</small></header><div class="as-body2"><div class="mod-grid">
        <label class="mod-lbl">Nama Perusahaan<input type="text" id="as_coName" maxlength="80" value="${esc(co.name)}" placeholder="${esc(ap.name)}" autocomplete="off"/></label>
        <label class="mod-lbl">Alamat<input type="text" id="as_coAddr" maxlength="200" value="${esc(co.address)}" autocomplete="off"/></label>
        <label class="mod-lbl">Telepon<input type="text" id="as_coPhone" maxlength="40" value="${esc(co.phone)}" autocomplete="off" inputmode="tel"/></label>
        <label class="mod-lbl">Email<input type="email" id="as_coMail" maxlength="80" value="${esc(co.email)}" autocomplete="off"/></label>
        <label class="mod-lbl">Website<input type="text" id="as_coWeb" maxlength="120" value="${esc(co.website)}" placeholder="https://" autocomplete="off"/></label>
        <label class="mod-lbl">Prefix Invoice<input type="text" id="as_coPrefix" maxlength="10" value="${esc(co.invoicePrefix)}" autocomplete="off"/><small class="mod-note">Kode berikutnya: ${esc(co.invoicePrefix)}-0001 dst. Nomor urut diatur di Invoice › Pengaturan kode.</small></label>
      </div></div></section>
      <section class="as-sec"><header><h3>${ic('tag', 18)} Pengaturan Pajak</h3><small>Konfigurasi pajak dan biaya tambahan pada tagihan</small></header><div class="as-body2"><div class="mod-grid">
        <label class="mod-lbl"><b>PPN (%)</b><input type="number" min="0" max="100" step="0.01" id="as_ppn" value="${tx.ppn}"/><small class="mod-note">Masukkan persentase PPN (misal: 11)</small></label>
        <label class="mod-lbl"><b>BHP (%)</b><input type="number" min="0" max="100" step="0.01" id="as_bhp" value="${tx.bhp}"/><small class="mod-note">Biaya Hak Penggunaan (BHP)</small></label>
        <label class="mod-lbl"><b>USO (%)</b><input type="number" min="0" max="100" step="0.01" id="as_uso" value="${tx.uso}"/><small class="mod-note">Biaya Universal Service Obligation (USO)</small></label>
        <div class="mod-lbl"><b>Sudah Termasuk Pajak</b><label class="pk-sw"><input type="checkbox" id="as_taxInc" ${tx.included ? 'checked' : ''}/><i></i></label><small class="mod-note">Jika aktif, harga sudah termasuk pajak (PPN, BHP, USO)</small></div>
        <p class="mod-note full" id="as_taxEx"></p>
      </div></div></section>
      <section class="as-sec"><header><h3>${ic('sliders', 18)} Pengaturan Sistem &amp; Kebijakan</h3><small>Konfigurasi sistem otomatis dan kebijakan operasional</small></header>
        <div class="as-body2"><div class="as-grid">${KEBIJAKAN.map((d) => cardHtml(d, po)).join('')}</div></div></section>
      <div class="mod-toolbar"><button type="button" class="btn-login" id="asSave" style="flex:0 0 auto;width:auto;padding:11px 22px">${ic('save', 16)} Simpan Semua Pengaturan</button></div>
      <p class="mod-msg" id="asMsg"></p>
      <div id="asRegWrap"></div>`;
    wireIE(root); wireMain(root); paintLogo(); taxExample(); paintJobs(); syncDebtCards(); initRegionSection(root);
  }

  function paintLogo() {
    const b = $('#asLogoBox'); if (!b) return;
    b.innerHTML = Brand.logo ? `<img src="${esc(Brand.logo)}" alt="Logo"/>` : '<span class="mod-note">Belum ada logo. Invoice memakai ikon aplikasi.</span>';
    const del = $('#asLogoDel'); if (del) del.style.display = Brand.logo ? '' : 'none';
  }
  function syncDebtCards() {
    const pre = $('#as_requirePrepaid'), debt = $('#as_allowDebt'); if (!pre || !debt) return;
    debt.disabled = pre.checked; const card = debt.closest('.as-card'); if (card) card.style.opacity = pre.checked ? '.6' : '';
  }
  function paintJobs() {
    const jobs = (S && S._jobs) || {};
    const set = (k, v) => { const el = $(`[data-jobst="${k}"]`); if (el) el.textContent = v && v.last ? `Terakhir ${new Date(v.last).toLocaleString('id-ID')}: ${v.summary}` : 'Belum pernah dijalankan.'; };
    set('invoice', jobs.invoice); set('isolir', jobs.isolir);
  }

  function collect() {
    const v = (id) => ($('#' + id) || {}).value;
    const ck = (id) => !!($('#' + id) || {}).checked;
    const policy = {};
    KEBIJAKAN.forEach((d) => { policy[d.k] = ck('as_' + d.k); });
    policy.autoInvoiceDays = v('as_autoInvoiceDays'); policy.autoInvoiceWa = ck('as_autoInvoiceWa'); policy.isolirDays = v('as_isolirDays');
    return {
      app: { name: v('as_appName'), description: v('as_appDesc') },
      company: { name: v('as_coName'), address: v('as_coAddr'), phone: v('as_coPhone'), email: v('as_coMail'), website: v('as_coWeb'), invoicePrefix: v('as_coPrefix') },
      tax: { ppn: v('as_ppn'), bhp: v('as_bhp'), uso: v('as_uso'), included: ck('as_taxInc') },
      policy,
    };
  }

  function dl(name, blob) {
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; document.body.appendChild(a); a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 500);
  }

  function wireIE(root) {
    const msg = $('#asIeMsg', root);
    $('#asTpl', root).addEventListener('click', async (e) => {
      e.preventDefault();
      const r = await fetch('/api/app-settings/customers/template', { credentials: 'same-origin' });
      if (r.ok) dl('template-import-pelanggan.csv', await r.blob()); else setMsg(msg, false, 'Gagal mengunduh template.');
    });
    $('#asExport', root).addEventListener('click', async (e) => {
      const b = e.currentTarget; b.disabled = true; setMsg(msg, true, 'Menyiapkan data pelanggan dari router…');
      try {
        const r = await fetch('/api/app-settings/customers/export', { credentials: 'same-origin' });
        if (!r.ok) { let d = null; try { d = await r.json(); } catch (x) { /* abaikan */ } setMsg(msg, false, (d && d.error) || 'Export gagal (HTTP ' + r.status + ').'); return; }
        const rows = r.headers.get('X-Export-Rows'); const bad = +r.headers.get('X-Export-Failed-Routers') || 0;
        dl('pelanggan-' + new Date().toISOString().slice(0, 10) + '.csv', await r.blob());
        setMsg(msg, true, `Export selesai: ${rows} pelanggan.` + (bad ? ` ${bad} router gagal dibaca, datanya belum lengkap.` : ''));
      } catch (x) { setMsg(msg, false, 'Tidak bisa menghubungi server.'); } finally { b.disabled = false; }
    });
    const file = $('#asFile', root);
    $('#asImport', root).addEventListener('click', () => { file.value = ''; file.click(); });
    file.addEventListener('change', async () => {
      const f = file.files && file.files[0]; if (!f) return;
      if (f.size > 3 * 1024 * 1024) return setMsg(msg, false, 'File terlalu besar (maks. 3 MB).');
      const text = await f.text();
      setMsg(msg, true, 'Memeriksa file…');
      const d = await j('/api/app-settings/customers/import?dry=1', 'POST', null, { body: text, type: 'text/csv' });
      if (!d.ok) return setMsg(msg, false, d.error);
      setMsg(msg, true, '');
      importDialog(d, text, msg);
    });
  }

  function importDialog(d, text, msg) {
    const ov = document.createElement('div'); ov.className = 'mod-overlay';
    const errs = d.errors.map((e) => `<li>Baris ${e.line}${e.username ? ' (' + esc(e.username) + ')' : ''}: ${esc(e.error)}</li>`).join('');
    const warns = (d.warnings || []).map((e) => `<li>Baris ${e.line}: ${esc(e.error)}</li>`).join('');
    ov.innerHTML = `<div class="mod-dialog" role="dialog" aria-modal="true"><header><h3>Pratinjau Import Pelanggan</h3><button class="mod-x" aria-label="Tutup">×</button></header>
      <div class="mod-body"><p><b>${d.valid}</b> dari ${d.total} baris siap diimport${d.invalid ? `, <b style="color:#b91c1c">${d.invalid}</b> bermasalah` : ''}.</p>
      ${errs ? `<div class="mod-sec">Baris bermasalah (tidak ikut diimport)</div><ul class="as-errs">${errs}</ul>${d.invalid > d.errors.length ? `<p class="mod-note">…dan ${d.invalid - d.errors.length} lainnya.</p>` : ''}` : ''}
      ${warns ? `<div class="mod-sec">Peringatan</div><ul class="as-errs">${warns}</ul>` : ''}
      <p class="mod-note">Pelanggan dibuat di router yang sedang terhubung. Tidak ada tagihan yang dibuat otomatis.</p><p class="mod-msg" id="asImpMsg"></p></div><footer></footer></div>`;
    const close = () => ov.remove();
    $('.mod-x', ov).onclick = close; ov.addEventListener('mousedown', (e) => { if (e.target === ov) close(); });
    const foot = $('footer', ov);
    const cancel = document.createElement('button'); cancel.type = 'button'; cancel.className = 'btn-collapse'; cancel.textContent = 'Batal'; cancel.style.cssText = 'flex:0 0 auto;width:auto;padding:9px 16px'; cancel.onclick = close; foot.appendChild(cancel);
    if (d.valid > 0) {
      const go = document.createElement('button'); go.type = 'button'; go.className = 'btn-login'; go.textContent = `Import ${d.valid} pelanggan`; go.style.cssText = 'flex:0 0 auto;width:auto;padding:9px 16px';
      go.onclick = async () => {
        go.disabled = true; cancel.disabled = true; setMsg($('#asImpMsg', ov), true, 'Membuat pelanggan di router… jangan tutup halaman ini.');
        const r = await j('/api/app-settings/customers/import', 'POST', null, { body: text, type: 'text/csv' });
        if (!r.ok) { go.disabled = false; cancel.disabled = false; return setMsg($('#asImpMsg', ov), false, r.error); }
        close();
        setMsg(msg, r.failed || r.invalid ? false : true, `Import selesai: ${r.created} pelanggan dibuat` + (r.invalid ? `, ${r.invalid} baris dilewati` : '') + (r.failed ? `, ${r.failed} gagal di router` : '') + '.');
      };
      foot.appendChild(go);
    }
    document.body.appendChild(ov);
  }

  function wireMain(root) {
    ['as_ppn', 'as_bhp', 'as_uso', 'as_taxInc'].forEach((id) => { $('#' + id, root).addEventListener('input', taxExample); $('#' + id, root).addEventListener('change', taxExample); });
    $('#as_requirePrepaid', root).addEventListener('change', syncDebtCards);
    // Logo
    const lf = $('#asLogoFile', root); const lm = $('#asLogoMsg', root);
    $('#asLogoBtn', root).addEventListener('click', () => { lf.value = ''; lf.click(); });
    lf.addEventListener('change', async () => {
      const f = lf.files && lf.files[0]; if (!f) return;
      if (!/^image\/(png|jpeg|webp)$/.test(f.type)) return setMsg(lm, false, 'Logo harus PNG, JPG, atau WebP.');
      if (f.size > 2 * 1024 * 1024) return setMsg(lm, false, 'Ukuran logo maksimal 2 MB.');
      setMsg(lm, true, 'Mengunggah…');
      const d = await j('/api/app-settings/logo', 'POST', null, { body: f, type: f.type });
      if (!d.ok) return setMsg(lm, false, d.error);
      Brand.logo = d.logo; paintLogo(); applyBrand(); setMsg(lm, true, 'Logo diganti. Dipakai di halaman login, menu, dan kop invoice.');
    });
    $('#asLogoDel', root).addEventListener('click', async () => {
      if (!(await pulseConfirm('Invoice akan memakai ikon aplikasi setelah logo dihapus.', { title: 'Hapus logo?', danger: true, okLabel: 'Hapus' }))) return;
      const d = await j('/api/app-settings/logo', 'DELETE');
      if (!d.ok) return setMsg(lm, false, d.error);
      Brand.logo = ''; paintLogo(); applyBrand(); setMsg(lm, true, 'Logo dihapus.');
    });
    // Jalankan sekarang / simulasi
    $$('[data-run]', root).forEach((b) => b.addEventListener('click', async () => {
      const kind = b.dataset.run; const dry = kind === 'isolir-dry'; const job = kind === 'invoice' ? 'invoice' : 'isolir';
      if (job === 'invoice' && !(await pulseConfirm('Memakai pengaturan yang TERSIMPAN. Invoice hanya dibuat untuk pelanggan yang jatuh temponya masuk jendela.', { title: 'Buat invoice otomatis sekarang?', okLabel: 'Buat sekarang' }))) return;
      b.disabled = true; const st = $(`[data-jobst="${job}"]`, root); if (st) st.textContent = 'Memproses… (membaca semua router)';
      const d = await j('/api/app-settings/run/' + job, 'POST', { dry });
      b.disabled = false;
      if (!d.ok) { if (st) st.textContent = d.error; return; }
      if (job === 'invoice') { if (st) st.textContent = `${d.created} invoice dibuat` + (d.skippedNoPrice ? `, ${d.skippedNoPrice} tanpa harga paket` : '') + (d.routersFailed ? `, ${d.routersFailed} router gagal dibaca` : '') + '.'; }
      else isolirResult(d, root);
      const s = await j('/api/app-settings'); if (s.ok) { S._jobs = s.jobs; paintJobs(); }
    }));
    $('#asSave', root).addEventListener('click', save);
  }

  function isolirResult(d, root, runUrl) {
    const ov = document.createElement('div'); ov.className = 'mod-overlay';
    const rows = d.candidates.map((c) => `<tr><td>${esc(c.username)}</td><td>${esc(c.due)}</td><td>${esc(c.profile)}</td><td>${esc(c.router)}</td></tr>`).join('');
    const errs = (d.routerErrors || []).map((e) => `<li>${esc(e)}</li>`).join('');
    ov.innerHTML = `<div class="mod-dialog" style="width:min(640px,100%)" role="dialog" aria-modal="true"><header><h3>${d.dry ? 'Simulasi Auto Isolir' : 'Hasil Isolir'}</h3><button class="mod-x" aria-label="Tutup">×</button></header>
      <div class="mod-body"><p>${d.dry ? `<b>${d.candidateCount}</b> pelanggan akan diisolir` : `<b>${d.isolated}</b> pelanggan diisolir`}${d.exempt ? `, ${d.exempt} ditoleransi (hutang)` : ''}.</p>
      ${d.dry ? '<p class="mod-note">Simulasi tidak mengubah apa pun. Perhitungan memakai jumlah hari yang <b>tersimpan</b>.</p>' : ''}
      ${errs ? `<ul class="as-errs">${errs}</ul>` : ''}
      ${rows ? `<div style="overflow:auto;max-height:42vh"><table class="as-tbl"><thead><tr><th>Username</th><th>Jatuh tempo</th><th>Paket</th><th>Router</th></tr></thead><tbody>${rows}</tbody></table></div>${d.candidateCount > d.candidates.length ? `<p class="mod-note">Menampilkan ${d.candidates.length} pertama.</p>` : ''}` : ''}
      </div><footer></footer></div>`;
    const close = () => ov.remove(); $('.mod-x', ov).onclick = close; ov.addEventListener('mousedown', (e) => { if (e.target === ov) close(); });
    const foot = $('footer', ov);
    const c = document.createElement('button'); c.type = 'button'; c.className = 'btn-collapse'; c.textContent = 'Tutup'; c.style.cssText = 'flex:0 0 auto;width:auto;padding:9px 16px'; c.onclick = close; foot.appendChild(c);
    if (d.dry && d.candidateCount > 0) {
      const g = document.createElement('button'); g.type = 'button'; g.className = 'btn-login'; g.style.cssText = 'flex:0 0 auto;width:auto;padding:9px 16px'; g.textContent = `Isolir ${d.candidateCount} sekarang`;
      g.onclick = async () => {
        if (!(await pulseConfirm(`Sesi PPPoE ${d.candidateCount} pelanggan akan diputus. Tindakan ini langsung diterapkan ke router.`, { title: 'Isolir sekarang?', danger: true, okLabel: 'Isolir' }))) return;
        g.disabled = true; const r = await j(runUrl || '/api/app-settings/run/isolir', 'POST', { dry: false, force: d.candidateCount > 100 });
        close(); if (r.ok) isolirResult(r, root, runUrl); else alert(r.error);
        const s = await j('/api/app-settings'); if (s.ok) { S._jobs = s.jobs; paintJobs(); }
      };
      foot.appendChild(g);
    }
    document.body.appendChild(ov);
  }

  async function save() {
    const msg = $('#asMsg'); const btn = $('#asSave'); btn.disabled = true; setMsg(msg, true, 'Menyimpan…');
    const body = collect();
    if (body.policy.autoIsolir && !S.policy.autoIsolir && !(await pulseConfirm('Auto Isolir akan memutus pelanggan yang lewat jatuh tempo secara otomatis. Disarankan klik "Simulasi" dulu untuk melihat siapa saja yang terkena.', { title: 'Aktifkan Auto Isolir?', danger: true, okLabel: 'Aktifkan' }))) { btn.disabled = false; setMsg(msg, true, ''); return; }
    const d = await j('/api/app-settings', 'PUT', body);
    btn.disabled = false;
    if (!d.ok) return setMsg(msg, false, d.error);
    const jobs = S && S._jobs; S = d.settings || S || { app: {}, company: {}, tax: {}, policy: {} }; S._jobs = jobs;
    Brand.name = S.app.name; Brand.description = S.app.description; applyBrand(); loadPolicy(true);
    setMsg(msg, true, 'Pengaturan tersimpan.');
  }


  /* ================= Pengaturan per Wilayah ================= */
  // Admin semua wilayah: semua wilayah. Admin wilayah: hanya wilayahnya. Bagian (perusahaan / pajak / kebijakan) yang tidak diaktifkan ikut global.
  async function initRegionSection(root) {
    const wrap = $('#asRegWrap', root); if (!wrap) return;
    const r = await j('/api/regions');
    const names = (r.ok && Array.isArray(r.data) ? r.data : []).map((x) => x.name);
    wrap.innerHTML = `<section class="as-sec"><header><h3>${ic('sliders', 18)} Pengaturan per Wilayah</h3><small>Informasi perusahaan (kop invoice), pajak, dan kebijakan khusus satu wilayah. Bagian yang tidak diaktifkan ikut pengaturan global. Prefix &amp; nomor urut invoice tetap satu untuk semua.</small></header>
      <div class="as-body2">${names.length
        ? `<label class="mod-lbl">Wilayah<select id="asrSel"><option value="">— pilih wilayah —</option>${names.map((n) => `<option value="${esc(n)}">${esc(n)}</option>`).join('')}</select></label><div id="asrBody"></div>`
        : '<p class="mod-note">Belum ada wilayah yang bisa Anda atur. Tambahkan wilayah di Pengaturan › Wilayah.</p>'}</div></section>`;
    const sel = $('#asrSel', wrap); if (!sel) return;
    const load = async (name) => {
      const body = $('#asrBody', wrap);
      if (!name) { body.innerHTML = ''; return; }
      body.innerHTML = '<p class="mod-note">Memuat…</p>';
      const d = await j('/api/app-settings/region/' + encodeURIComponent(name));
      if (!d.ok) { body.innerHTML = `<p class="mod-msg err">${esc(d.error || 'Gagal memuat.')}</p>`; return; }
      renderRegion(body, d);
    };
    sel.addEventListener('change', () => load(sel.value));
    if (names.length === 1) { sel.value = names[0]; load(names[0]); }
  }

  function renderRegion(body, d) {
    const o = d.override, g = d.global, e = d.effective;
    const co = o.company || {}; const tx = o.tax || e.tax; const po = o.policy || e.policy;
    const name = d.region; const url = '/api/app-settings/region/' + encodeURIComponent(name);
    const sw = (id, on, label) => `<label class="as-chk"><input type="checkbox" id="${id}" ${on ? 'checked' : ''}/> ${label}</label>`;
    const fld = (id, label, val, ph, extra) => `<label class="mod-lbl">${label}<input type="text" id="${id}" value="${esc(val || '')}" placeholder="${esc(ph || '')}" autocomplete="off" ${extra || ''}/></label>`;
    const num = (id, label, val, min, max, step) => `<label class="mod-lbl"><b>${label}</b><input type="number" id="${id}" min="${min}" max="${max}" ${step ? `step="${step}"` : ''} value="${val}"/></label>`;
    body.innerHTML = `
      <div class="mod-sec">Logo Wilayah</div>
      <div class="as-logo"><div class="as-logo-box" id="asrLogoBox"></div>
        <div class="as-logo-act"><button type="button" class="btn-collapse" id="asrLogoBtn">${ic('up', 16)} Ganti Logo</button><button type="button" class="btn-collapse" id="asrLogoDel">${ic('trash', 16)} Hapus Logo</button></div>
        <input type="file" id="asrLogoFile" accept="image/png,image/jpeg,image/webp" hidden/>
        <div class="as-tip">${ic('info', 15)} Tampil di kop invoice pelanggan wilayah ${esc(name)} (PNG latar transparan, maks 2MB). Tanpa logo wilayah, invoice memakai logo aplikasi. Logo disimpan terpisah dan tidak ikut hilang saat "Kembali ke global".</div>
        <p class="mod-msg" id="asrLogoMsg"></p></div>
      <div class="mod-sec">Informasi Perusahaan ${sw('asr_coOn', !!o.company, 'Khusus wilayah ' + esc(name))}</div>
      <div class="mod-grid" data-asr-box="co">
        ${fld('asr_coName', 'Nama Perusahaan', co.name, g.company.name || 'ikut global')}
        ${fld('asr_coAddr', 'Alamat', co.address, g.company.address || 'ikut global')}
        ${fld('asr_coPhone', 'Telepon', co.phone, g.company.phone || 'ikut global', 'inputmode="tel"')}
        ${fld('asr_coMail', 'Email', co.email, g.company.email || 'ikut global')}
        ${fld('asr_coWeb', 'Website', co.website, g.company.website || 'https://')}
      </div>
      <p class="mod-note">Dipakai di kop invoice cetak/PDF untuk pelanggan wilayah ini. Kolom kosong ikut data global.</p>
      <div class="mod-sec">Pajak ${sw('asr_txOn', !!o.tax, 'Khusus wilayah ' + esc(name))}</div>
      <div class="mod-grid" data-asr-box="tx">
        ${num('asr_ppn', 'PPN (%)', tx.ppn, 0, 100, 0.01)}${num('asr_bhp', 'BHP (%)', tx.bhp, 0, 100, 0.01)}${num('asr_uso', 'USO (%)', tx.uso, 0, 100, 0.01)}
        <div class="mod-lbl"><b>Sudah Termasuk Pajak</b><label class="pk-sw"><input type="checkbox" id="asr_taxInc" ${tx.included ? 'checked' : ''}/><i></i></label></div>
      </div>
      <div class="mod-sec">Kebijakan ${sw('asr_poOn', !!o.policy, 'Khusus wilayah ' + esc(name))}</div>
      <div class="mod-grid" data-asr-box="po">
        <div class="full">${sw('asr_autoInvoice', po.autoInvoice, '<b>Auto Invoice</b>')}
          <label class="as-sub">Hari sebelum jatuh tempo<input type="number" min="0" max="15" id="asr_autoInvoiceDays" value="${po.autoInvoiceDays}"/></label>
          ${sw('asr_autoInvoiceWa', po.autoInvoiceWa, 'Kirim WhatsApp tagihan')}</div>
        <div class="full">${sw('asr_autoIsolir', po.autoIsolir, '<b>Auto Isolir</b>')}
          <label class="as-sub">Hari setelah jatuh tempo (0–15)<input type="number" min="0" max="15" id="asr_isolirDays" value="${po.isolirDays}"/></label></div>
        <div>${sw('asr_prorata', po.prorata, '<b>Prorata</b>')}</div>
        <div>${sw('asr_uniqueCode', po.uniqueCode, '<b>Kode Unik</b>')}</div>
        <div>${sw('asr_allowDebt', po.allowDebt, '<b>Izinkan Hutang</b>')}</div>
        <div>${sw('asr_requirePrepaid', po.requirePrepaid, '<b>Wajib Prabayar</b>')}</div>
      </div>
      <p class="mod-note">Auto Isolir berlaku untuk router yang wilayahnya ${esc(name)}; Auto Invoice untuk pelanggan di wilayah ini. Klik Simulasi dulu sebelum mengaktifkan Auto Isolir.</p>
      <div class="mod-toolbar">
        <button type="button" class="btn-login" id="asrSave" style="flex:0 0 auto;width:auto;padding:10px 20px">${ic('save', 16)} Simpan wilayah ${esc(name)}</button>
        <button type="button" class="btn-collapse" id="asrDry">Simulasi Isolir</button>
        <button type="button" class="btn-collapse" id="asrInv">Jalankan Auto Invoice</button>
        <button type="button" class="btn-collapse" id="asrReset">Kembali ke global</button>
      </div>
      <p class="mod-msg" id="asrMsg"></p>`;
    const sync = () => {
      [['co', 'asr_coOn'], ['tx', 'asr_txOn'], ['po', 'asr_poOn']].forEach(([k, on]) => {
        const box = $(`[data-asr-box="${k}"]`, body); const act = $('#' + on, body).checked;
        $$('input,select', box).forEach((i) => { i.disabled = !act; }); box.style.opacity = act ? '' : '.55';
      });
      const pre = $('#asr_requirePrepaid', body), debt = $('#asr_allowDebt', body);
      if ($('#asr_poOn', body).checked && pre.checked) debt.disabled = true;
    };
    ['asr_coOn', 'asr_txOn', 'asr_poOn', 'asr_requirePrepaid'].forEach((id) => $('#' + id, body).addEventListener('change', sync)); sync();
    const msg = $('#asrMsg', body);
    // Logo wilayah (langsung tersimpan saat diunggah; tidak menyentuh isian lain yang belum disimpan)
    const lm = $('#asrLogoMsg', body); const lf = $('#asrLogoFile', body);
    const paintLogo = (logo) => {
      $('#asrLogoBox', body).innerHTML = logo ? `<img src="${esc(logo)}" alt="Logo wilayah"/>` : '<span class="mod-note">Belum ada logo wilayah. Memakai logo aplikasi.</span>';
      $('#asrLogoDel', body).style.display = logo ? '' : 'none';
    };
    paintLogo(d.logo);
    $('#asrLogoBtn', body).onclick = () => { lf.value = ''; lf.click(); };
    lf.onchange = async () => {
      const f = lf.files && lf.files[0]; if (!f) return;
      if (!/^image\/(png|jpeg|webp)$/.test(f.type)) return setMsg(lm, false, 'Logo harus PNG, JPG, atau WebP.');
      if (f.size > 2 * 1024 * 1024) return setMsg(lm, false, 'Ukuran logo maksimal 2 MB.');
      setMsg(lm, true, 'Mengunggah…');
      const r = await j(url + '/logo', 'POST', null, { body: f, type: f.type });
      if (!r.ok) return setMsg(lm, false, r.error);
      paintLogo(r.logo); setMsg(lm, true, 'Logo wilayah diganti. Dipakai di kop invoice wilayah ini.');
    };
    $('#asrLogoDel', body).onclick = async () => {
      if (!(await pulseConfirm(`Logo wilayah ${name} akan dihapus. Invoice wilayah ini memakai logo aplikasi.`, { title: 'Hapus logo wilayah?', danger: true, okLabel: 'Hapus' }))) return;
      const r = await j(url + '/logo', 'DELETE');
      if (!r.ok) return setMsg(lm, false, r.error);
      paintLogo(''); setMsg(lm, true, 'Logo wilayah dihapus.');
    };
    const ck = (id) => !!$('#' + id, body).checked; const v = (id) => $('#' + id, body).value;
    const put = async (payload, okText) => {
      const r = await j(url, 'PUT', payload);
      if (!r.ok) { setMsg(msg, false, r.error); return null; }
      renderRegion(body, r); setMsg($('#asrMsg', body), true, okText); loadPolicy(true); return r;
    };
    $('#asrSave', body).onclick = async () => {
      const payload = {
        company: ck('asr_coOn') ? { name: v('asr_coName'), address: v('asr_coAddr'), phone: v('asr_coPhone'), email: v('asr_coMail'), website: v('asr_coWeb') } : null,
        tax: ck('asr_txOn') ? { ppn: v('asr_ppn'), bhp: v('asr_bhp'), uso: v('asr_uso'), included: ck('asr_taxInc') } : null,
        policy: ck('asr_poOn') ? { autoInvoice: ck('asr_autoInvoice'), autoInvoiceDays: v('asr_autoInvoiceDays'), autoInvoiceWa: ck('asr_autoInvoiceWa'), autoIsolir: ck('asr_autoIsolir'), isolirDays: v('asr_isolirDays'), prorata: ck('asr_prorata'), uniqueCode: ck('asr_uniqueCode'), allowDebt: ck('asr_allowDebt'), requirePrepaid: ck('asr_requirePrepaid') } : null,
      };
      const wasIso = !!(e.policy && e.policy.autoIsolir);
      if (payload.policy && payload.policy.autoIsolir && !wasIso && !(await pulseConfirm(`Auto Isolir akan memutus pelanggan di router wilayah ${name} yang lewat jatuh tempo secara otomatis. Disarankan klik "Simulasi Isolir" dulu.`, { title: 'Aktifkan Auto Isolir wilayah?', danger: true, okLabel: 'Aktifkan' }))) return;
      setMsg(msg, true, 'Menyimpan…');
      await put(payload, 'Pengaturan wilayah tersimpan.');
    };
    $('#asrReset', body).onclick = async () => {
      if (!(await pulseConfirm(`Semua pengaturan khusus wilayah ${name} akan dihapus dan kembali mengikuti pengaturan global.`, { title: 'Kembali ke pengaturan global?', danger: true, okLabel: 'Kembalikan' }))) return;
      await put({ company: null, tax: null, policy: null }, 'Wilayah kembali memakai pengaturan global.');
    };
    $('#asrDry', body).onclick = async (ev) => {
      const b = ev.currentTarget; b.disabled = true; setMsg(msg, true, 'Memproses… (membaca router wilayah ini)');
      const r = await j(url + '/run/isolir', 'POST', { dry: true }); b.disabled = false;
      if (!r.ok) return setMsg(msg, false, r.error);
      setMsg(msg, true, ''); isolirResult(r, body, url + '/run/isolir');
    };
    $('#asrInv', body).onclick = async (ev) => {
      if (!(await pulseConfirm(`Memakai pengaturan wilayah ${name} yang TERSIMPAN. Invoice hanya dibuat untuk pelanggan yang jatuh temponya masuk jendela.`, { title: 'Buat invoice otomatis wilayah ini?', okLabel: 'Buat sekarang' }))) return;
      const b = ev.currentTarget; b.disabled = true; setMsg(msg, true, 'Memproses… (membaca router wilayah ini)');
      const r = await j(url + '/run/invoice', 'POST', {}); b.disabled = false;
      if (!r.ok) return setMsg(msg, false, r.error);
      setMsg(msg, true, `${r.created} invoice dibuat` + (r.skippedNoPrice ? `, ${r.skippedNoPrice} tanpa harga paket` : '') + (r.routersFailed ? `, ${r.routersFailed} router gagal dibaca` : '') + '.');
    };
  }

  /* ================= Daftarkan tab ================= */
  function addTab(id, label, onShow) {
    const nav = $('nav.tabs'); if (!nav) return;
    const b = document.createElement('button');
    b.className = 'tab'; b.dataset.tab = id; b.textContent = label; b.setAttribute('data-admin-only', '');
    nav.appendChild(b);
    const p = document.createElement('section');
    p.className = 'panel'; p.id = 'panel-' + id; p.setAttribute('data-admin-only', '');
    p.innerHTML = `<div class="as-head"><h2>Pengaturan Aplikasi</h2><p>Konfigurasi pengaturan sistem dan preferensi aplikasi</p></div><div id="asRoot"><p class="mod-note">Memuat…</p></div>`;
    $('#panel-account').parentNode.appendChild(p);
    b.addEventListener('click', () => {
      if (typeof window.pulseActivateTab === 'function') window.pulseActivateTab(b);
      else {
        $$('.tab').forEach((t) => t.classList.remove('active'));
        $$('.panel').forEach((x) => x.classList.remove('active'));
        b.classList.add('active'); p.classList.add('active');
        const crumb = $('#crumbCurrent'); if (crumb) crumb.textContent = label;
      }
      document.dispatchEvent(new Event('pulse:tab'));
      onShow();
    });
  }
  addTab('pengaturan', 'Pengaturan', async () => {
    const root = $('#asRoot');
    const regAdm = !!(window.pulseUser && window.pulseUser.regionAdmin);
    if (regAdm) { S = { app: {}, company: {}, tax: {}, policy: {} }; render(root); return; }
    const d = await j('/api/app-settings');
    if (!d.ok) { root.innerHTML = `<p class="mod-msg err">${esc(d.error || 'Gagal memuat pengaturan.')}</p>`; return; }
    S = d.settings || { app: {}, company: {}, tax: {}, policy: {} }; S._jobs = d.jobs; isolirProfile = d.isolirProfile || isolirProfile;
    Brand.logo = d.logo || ''; render(root);
  });
})();
