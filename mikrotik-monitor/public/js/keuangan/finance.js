/* Menu Keuangan: ringkasan, pembayaran, tagihan, pengeluaran, Reseller & Biller.
   Berdiri sendiri; memakai endpoint /api/finance/*, /api/ppp/customers, /api/ppp/profiles, /api/ppp/due. */
(function () {
  const ic = (n, sz) => (window.PulseUI ? window.PulseUI.icon(n, sz) : '');
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  async function j(url, method, body) {
    const opt = { method: method || 'GET', credentials: 'same-origin', headers: body ? { 'Content-Type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined };
    let lastErr = null;
    // GET diulang sekali bila jaringan HP sempat putus sesaat
    for (let i = 0; i < ((opt.method === 'GET') ? 2 : 1); i++) {
      try {
        const ac = new AbortController(); const tm = setTimeout(() => ac.abort(), 50000);
        let r;
        try { r = await fetch(url, { ...opt, signal: ac.signal }); } finally { clearTimeout(tm); }
        let d = null;
        try { d = await r.json(); } catch (e) { d = null; }
        if (d == null) return { ok: false, error: 'Server membalas tidak valid (HTTP ' + r.status + '). Coba muat ulang.' };
        
        return d;
      } catch (e) {
        lastErr = e;
        if (e && e.name === 'AbortError') return { ok: false, error: 'Router/server terlalu lama merespons (lebih dari 50 detik). Coba lagi sebentar.' };
        if (i === 0 && opt.method === 'GET') await new Promise((ok) => setTimeout(ok, 600));
      }
    }
    return { ok: false, error: 'Tidak bisa menghubungi server aplikasi.' };
  }
  const rp = (n) => 'Rp ' + Number(n || 0).toLocaleString('id-ID');
  const todayIso = () => { const d = new Date(); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); };
  const fmtDate = (iso) => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso || ''); return m ? `${m[3]}/${m[2]}/${m[1]}` : (iso || '—'); };
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
  const perLabel = (p) => { const m = /^(\d{4})-(\d{2})$/.exec(p || ''); return m ? `${MONTHS[+m[2] - 1]} ${m[1]}` : p; };
  const METHODS = ['Tunai', 'Transfer Bank', 'DANA', 'OVO', 'GoPay', 'QRIS', 'Lainnya'];
  const CATS = ['Gaji', 'Listrik', 'Sewa', 'Bandwidth / Upstream', 'Perangkat', 'Transport', 'Pemasaran', 'Lainnya'];

  function modal(title, bodyHtml, buttons) {
    const ov = document.createElement('div');
    ov.className = 'mod-overlay';
    ov.innerHTML = `<div class="mod-dialog" role="dialog" aria-modal="true"><header><h3>${esc(title)}</h3><button class="mod-x" aria-label="Tutup">×</button></header><div class="mod-body">${bodyHtml}</div><footer></footer></div>`;
    const close = () => ov.remove();
    $('.mod-x', ov).onclick = close;
    ov.addEventListener('mousedown', (e) => { if (e.target === ov) close(); });
    (buttons || []).forEach((b) => {
      const el = document.createElement('button');
      el.type = 'button'; el.className = b.primary ? 'btn-login' : 'btn-collapse'; el.textContent = b.text;
      el.style.cssText = 'flex:0 0 auto;width:auto;padding:9px 16px';
      el.onclick = () => b.onClick({ ov, close, btn: el });
      $('footer', ov).appendChild(el);
    });
    document.body.appendChild(ov);
    return { ov, close };
  }
  const setMsg = (el, ok, t) => { if (el) { el.className = 'mod-msg ' + (ok ? 'ok' : 'err'); el.textContent = t || ''; } };

  const F = { period: todayIso().slice(0, 7), sub: 'ringkasan', d: null, customers: [], profiles: [], due: {}, custOk: false, q: '', onlyUnpaid: true, proofs: null, proofSummary: {}, recon: null, reconSummary: {} };

  function addTab(id, label, html, onShow) {
    const nav = $('nav.tabs');
    const b = document.createElement('button');
    b.className = 'tab'; b.dataset.tab = id; b.textContent = label; b.setAttribute('data-admin-only', '');
    nav.appendChild(b);
    const p = document.createElement('section');
    p.className = 'panel'; p.id = 'panel-' + id; p.setAttribute('data-admin-only', '');
    p.innerHTML = html;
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
      if (onShow) onShow();
    });
    return p;
  }

  // ---------- muat data ----------
  async function load(keepMsg) {
    const [d, pr, cu, du] = await Promise.all([j('/api/finance?period=' + F.period), j('/api/ppp/profiles'), j('/api/ppp/customers?scope=all'), j('/api/ppp/due')]);
    if (!d.ok) { setMsg($('#fnMsg'), false, d.error || 'Gagal memuat data keuangan.'); return; }
    F.d = d; F.profiles = pr.data || []; F.priceMap = pr.priceMap || null; F.customers = cu.data || []; F.custOk = !!cu.ok; F.due = (du && du.data) || {};
    if (!keepMsg) setMsg($('#fnMsg'), true, F.custOk ? '' : 'Router belum terhubung: daftar tagihan dan pilihan pelanggan tidak tersedia, pembayaran tetap bisa dicatat manual.');
    render();
  }
  // Harga mengikuti wilayah pelanggan (harga wilayah > harga umum), sama dengan perhitungan server
  const price = (profile, region) => {
    const m = F.priceMap; const rg = String(region && region !== 'Tanpa wilayah' ? region : '').trim().toLowerCase();
    if (m) { const rp = rg && m.regions && m.regions[rg]; if (rp && rp[profile] > 0) return rp[profile]; if (m.general && m.general[profile] > 0) return m.general[profile]; }
    return 0;
  };
  const agentById = (id) => (F.d.agents || []).find((a) => a.id === id);

  // ---------- render ----------
  function render() {
    const d = F.d; if (!d || !d.summary) return;
    const s = d.summary;
    $('#fnPeriod').value = F.period;
    $('#fnStats').innerHTML = [
      ['tag', 'Pemasukan', rp(s.income), 'in'], ['users', 'Komisi agen', rp(s.commission), ''],
      ['package', 'Pengeluaran', rp(s.expense), 'out'], ['check', 'Laba bersih', rp(s.net), s.net < 0 ? 'out' : 'in'],
    ].map((x) => `<div class="pk-stat fn-${x[3]}"><span class="ico">${ic(x[0], 20)}</span><div><small>${x[1]}</small><b>${x[2]}</b></div></div>`).join('');
    $$('#fnSub button').forEach((b) => b.classList.toggle('on', b.dataset.s === F.sub));
    $('#fnExpTab').hidden = !!d.scoped;
    const body = $('#fnBody');
    ({ ringkasan: rRingkasan, pembayaran: rPembayaran, tagihan: rTagihan, pengeluaran: rPengeluaran, agen: rAgen, bukti: rBukti, rekonsiliasi: rRekon }[F.sub] || rRingkasan)(body);
  }

  function bars(trend) {
    const max = Math.max(1, ...trend.map((t) => Math.max(t.income, t.expense + t.commission)));
    return `<div class="fn-bars">${trend.map((t) => `<div class="fn-col${t.period === F.period ? ' cur' : ''}" title="${perLabel(t.period)}: masuk ${rp(t.income)}, keluar ${rp(t.expense + t.commission)}">
      <div class="fn-pair"><i class="in" style="height:${Math.round((t.income / max) * 100)}%"></i><i class="out" style="height:${Math.round(((t.expense + t.commission) / max) * 100)}%"></i></div>
      <span>${MONTHS[+t.period.slice(5) - 1]}</span></div>`).join('')}</div>
      <div class="fn-legend"><span><i class="in"></i>Pemasukan</span><span><i class="out"></i>Pengeluaran + komisi</span></div>`;
  }
  const list = (obj, empty) => {
    const e = Object.entries(obj || {}).sort((a, b) => b[1] - a[1]);
    return e.length ? e.map(([k, v]) => `<div class="fn-row"><span>${esc(k)}</span><b>${rp(v)}</b></div>`).join('') : `<p class="mod-note">${empty}</p>`;
  };
  function rRingkasan(el) {
    const d = F.d;
    el.innerHTML = `<div class="mod-card"><h3>Tren 6 bulan</h3>${bars(d.trend)}</div>
      <div class="fn-grid">
        <div class="mod-card"><h3>Pemasukan per metode</h3>${list(d.byMethod, 'Belum ada pembayaran.')}</div>
        <div class="mod-card"><h3>Pemasukan per wilayah</h3>${list(d.byRegion, 'Belum ada pembayaran.')}</div>
        <div class="mod-card"><h3>Pengeluaran per kategori</h3>${list(d.byCat, 'Belum ada pengeluaran.')}</div>
      </div>`;
  }

  function rPembayaran(el) {
    const d = F.d;
    el.innerHTML = `<div class="table-wrap"><table class="table-stack"><thead><tr><th>Tanggal</th><th>Pelanggan</th><th>Wilayah</th><th>Metode</th><th>Agen</th><th>Jumlah</th><th>Komisi</th><th></th></tr></thead><tbody>${
      d.payments.length ? d.payments.map((p) => { const a = agentById(p.agentId); return `<tr>
        <td data-label="Tanggal">${fmtDate(p.date)}</td>
        <td data-label="Pelanggan"><b>${esc(p.username)}</b>${p.name && p.name !== p.username ? `<div class="mod-note">${esc(p.name)}</div>` : ''}<div class="mod-note">${esc(p.profile)}${p.note ? ' · ' + esc(p.note) : ''}</div></td>
        <td data-label="Wilayah">${esc(p.region) || '—'}</td><td data-label="Metode">${esc(p.method)}</td>
        <td data-label="Agen">${a ? esc(a.name) + ` <span class="mod-pill">${a.type === 'biller' ? 'Biller' : 'Reseller'}</span>` : '—'}</td>
        <td data-label="Jumlah"><b>${rp(p.amount)}</b></td><td data-label="Komisi">${p.commission ? rp(p.commission) : '—'}</td>
        <td data-label=""><button class="btn-mini" data-fn-delpay="${esc(p.id)}">${ic('trash', 14)}Hapus</button></td></tr>`; }).join('')
        : '<tr><td colspan="8" class="muted">Belum ada pembayaran di periode ini.</td></tr>'}</tbody></table></div>`;
  }

  function unpaidRows() {
    const paid = new Set(F.d.paidUsers);
    const q = F.q.toLowerCase();
    return F.customers.map((c) => ({ c, amount: price(c.profile, c.region), paid: paid.has(c.username), due: F.due[c.username] || '' }))
      .filter((x) => x.amount > 0 && (!F.onlyUnpaid || !x.paid)
        && (!q || (x.c.username + ' ' + (x.c.name || '') + ' ' + (x.c.region || '') + ' ' + x.c.profile).toLowerCase().includes(q)))
      .sort((a, b) => (a.due || '9999').localeCompare(b.due || '9999'));
  }
  function rTagihan(el) {
    if (!F.custOk) { el.innerHTML = '<div class="mod-card"><p class="mod-note">Hubungkan router dulu untuk melihat tagihan pelanggan. Harga diatur di menu Paket Internet.</p></div>'; return; }
    const rows = unpaidRows();
    const total = rows.filter((x) => !x.paid).reduce((a, x) => a + x.amount, 0);
    const missing = F.customers.filter((c) => !price(c.profile, c.region) && c.profile).length;
    el.innerHTML = `<div class="fn-toolbar"><label class="ui-in">${ic('search', 17)}<input type="search" id="fnQ" placeholder="Cari username, nama, wilayah, paket" value="${esc(F.q)}" autocomplete="off"/></label>
      <label class="pk-sw"><input type="checkbox" id="fnUnpaid" ${F.onlyUnpaid ? 'checked' : ''}/><i></i>Hanya belum bayar</label></div>
      <p class="mod-note">Belum dibayar periode ${perLabel(F.period)}: <b>${rows.filter((x) => !x.paid).length} pelanggan, ${rp(total)}</b>.${missing ? ` ${missing} pelanggan dilewati karena paketnya belum diberi harga.` : ''}</p>
      <div class="table-wrap"><table class="table-stack"><thead><tr><th>Pelanggan</th><th>Paket</th><th>Jatuh tempo</th><th>Tagihan</th><th>Status</th><th></th></tr></thead><tbody>${
        rows.length ? rows.slice(0, 300).map((x) => { const late = !x.paid && x.due && x.due < todayIso(); return `<tr>
          <td data-label="Pelanggan"><b>${esc(x.c.username)}</b><div class="mod-note">${esc(x.c.name || '')}${x.c.region ? ' · ' + esc(x.c.region) : ''}</div></td>
          <td data-label="Paket">${esc(x.c.profile)}</td>
          <td data-label="Jatuh tempo">${x.due ? `<span class="${late ? 'fn-late' : ''}">${fmtDate(x.due)}${late ? ' (lewat)' : ''}</span>` : '—'}</td>
          <td data-label="Tagihan">${rp(x.amount)}</td>
          <td data-label="Status">${x.paid ? '<span class="mod-pill on">Lunas</span>' : '<span class="mod-pill bad">Belum bayar</span>'}</td>
          <td data-label="">${x.paid ? '' : `<button class="btn-mini" data-fn-pay="${esc(x.c.username)}">${ic('plus', 14)}Bayar</button>`}</td></tr>`; }).join('')
          : '<tr><td colspan="6" class="muted">Tidak ada data.</td></tr>'}</tbody></table></div>`;
    $('#fnQ').addEventListener('input', (e) => { F.q = e.target.value; const pos = e.target.selectionStart; rTagihan(el); const n = $('#fnQ'); n.focus(); n.setSelectionRange(pos, pos); });
    $('#fnUnpaid').addEventListener('change', (e) => { F.onlyUnpaid = e.target.checked; rTagihan(el); });
  }

  function rPengeluaran(el) {
    const d = F.d;
    el.innerHTML = `<div class="table-wrap"><table class="table-stack"><thead><tr><th>Tanggal</th><th>Wilayah</th><th>Kategori</th><th>Catatan</th><th>Jumlah</th><th></th></tr></thead><tbody>${
      d.expenses.length ? d.expenses.map((e) => `<tr><td data-label="Tanggal">${fmtDate(e.date)}</td><td data-label="Wilayah">${esc(e.region) || '<span class="muted">Umum</span>'}</td><td data-label="Kategori"><b>${esc(e.category)}</b></td><td data-label="Catatan">${esc(e.note) || '—'}</td><td data-label="Jumlah"><b>${rp(e.amount)}</b></td>
        <td data-label=""><button class="btn-mini" data-fn-delexp="${esc(e.id)}">${ic('trash', 14)}Hapus</button></td></tr>`).join('')
        : '<tr><td colspan="6" class="muted">Belum ada pengeluaran di periode ini.</td></tr>'}</tbody></table></div>`;
  }

  function rAgen(el) {
    const d = F.d;
    el.innerHTML = `<p class="mod-note">Reseller dan Biller mengumpulkan pembayaran pelanggan dan mendapat komisi. Kolom <b>Harus disetor</b> = total terkumpul − komisi − setoran yang sudah dicatat.</p>
      <div class="table-wrap"><table class="table-stack"><thead><tr><th>Nama</th><th>Komisi</th><th>Pelanggan</th><th>Bulan ini</th><th>Komisi bulan ini</th><th>Harus disetor</th><th></th></tr></thead><tbody>${
        d.agents.length ? d.agents.map((a) => `<tr>
          <td data-label="Nama"><b>${esc(a.name)}</b> <span class="mod-pill">${a.type === 'biller' ? 'Biller' : 'Reseller'}</span>${a.active === false ? ' <span class="mod-pill bad">Nonaktif</span>' : ''}<div class="mod-note">${esc(a.phone)}${a.region ? ' · ' + esc(a.region) : ''}</div></td>
          <td data-label="Komisi">${a.commissionType === 'flat' ? rp(a.commissionValue) + '/bayar' : a.commissionValue + '%'}</td>
          <td data-label="Pelanggan">${a.customers}</td>
          <td data-label="Bulan ini">${rp(a.collectedPeriod)} <span class="mod-note">(${a.countPeriod}×)</span></td><td data-label="Komisi bulan ini">${rp(a.commissionPeriod)}</td>
          <td data-label="Harus disetor"><b class="${a.owed > 0 ? 'fn-late' : ''}">${rp(a.owed)}</b></td>
          <td data-label=""><div class="mod-actions"><button class="btn-mini" data-fn-settle="${esc(a.id)}">Setor</button><button class="btn-mini" data-fn-histo="${esc(a.id)}">Riwayat</button><button class="btn-mini" data-fn-agent="${esc(a.id)}">Edit</button><button class="btn-mini" data-fn-delagent="${esc(a.id)}">Hapus</button></div></td></tr>`).join('')
          : '<tr><td colspan="7" class="muted">Belum ada Reseller/Biller. Tekan "Tambah Reseller/Biller".</td></tr>'}</tbody></table></div>`;
  }

  // ---------- Bukti transfer portal ----------
  async function loadProofs() {
    const d = await j('/api/payment-proofs');
    if (!d.ok) { F.proofs = []; F.proofSummary = {}; F.proofErr = d.error || 'Gagal memuat bukti transfer.'; }
    else { F.proofs = d.data || []; F.proofSummary = d.summary || {}; F.proofErr = ''; }
    if (F.sub === 'bukti') render();
  }
  async function loadRecon() {
    const d = await j('/api/reconciliation');
    if (!d.ok) { F.recon = []; F.reconSummary = {}; F.reconErr = d.error || 'Gagal memuat rekonsiliasi bank.'; }
    else { F.recon = d.data || []; F.reconSummary = d.summary || {}; F.reconErr = ''; }
    if (F.sub === 'rekonsiliasi') render();
  }
  const proofPill = (s) => s === 'disetujui' ? '<span class="mod-pill on">Disetujui</span>' : (s === 'ditolak' ? '<span class="mod-pill bad">Ditolak</span>' : '<span class="mod-pill warn">Menunggu verifikasi</span>');

  function rBukti(el) {
    if (F.proofs == null) {
      el.innerHTML = `<div class="mod-card"><div class="fn-loading"><i></i><i></i><i></i><span>Memuat bukti transfer…</span></div></div>`;
      return;
    }
    if (F.proofErr) {
      el.innerHTML = `<p class="mod-msg err">${esc(F.proofErr)}</p><button class="btn-collapse" data-fn-proofreload>${ic('refresh', 16)}Muat Ulang</button>`;
      return;
    }
    const s = F.proofSummary || {}; const rows = F.proofs || [];
    el.innerHTML = `<div class="fn-proof-top">
        <div class="fn-proof-chips"><span class="fn-chip warn"><b>${s.menunggu || 0}</b> menunggu</span><span class="fn-chip ok"><b>${s.disetujui || 0}</b> disetujui</span><span class="fn-chip bad"><b>${s.ditolak || 0}</b> ditolak</span></div>
        <button class="btn-collapse" data-fn-proofreload>${ic('refresh', 16)}Muat Ulang</button>
      </div>
      <p class="mod-note">Bukti transfer yang diunggah pelanggan lewat Client Area. <b>Setujui</b> = invoice otomatis lunas, lalu auto un-isolir &amp; kuitansi WA berjalan sesuai kebijakan wilayah. <b>Tolak</b> bila nominal/tanggal/bukti tidak valid.</p>
      ${rows.length ? `<div class="fn-proofs">${rows.map((p) => `<div class="fn-proof">
        <div class="fn-proof-head">
          <div><b>${esc(p.invoiceCode || '')}</b> <span class="mod-note">${esc(p.username || '')}${p.name ? ' · ' + esc(p.name) : ''}</span>
            <div class="mod-note">${esc(p.provider || 'Bank')}${p.date ? ' · ' + fmtDate(p.date) : ''}${p.sender ? ' · pengirim ' + esc(p.sender) : ''}${p.region ? ' · ' + esc(p.region) : ''}</div>
          </div>
          <div class="fn-proof-amt"><b>${rp(p.amount)}</b>${proofPill(p.status)}</div>
        </div>
        ${p.note ? `<div class="mod-note">Catatan pelanggan: ${esc(p.note)}</div>` : ''}
        ${p.status === 'ditolak' && p.reason ? `<div class="fn-proof-reason">Alasan penolakan: ${esc(p.reason)}</div>` : ''}
        ${p.status === 'disetujui' ? `<div class="mod-note">Disetujui ${esc(String(p.approvedAt || '').slice(0, 16).replace('T', ' '))}${p.method ? ' · ' + esc(p.method) : ''}</div>` : ''}
        <div class="fn-proof-foot">
          <a class="btn-mini" href="/api/payment-proofs/${encodeURIComponent(p.id)}/file" target="_blank" rel="noopener">${ic('eye', 14)}Lihat File</a>
          <span class="mod-note fn-proof-file">${esc(p.fileName || '')}${p.uploadedAt ? ' · ' + esc(String(p.uploadedAt).slice(0, 16).replace('T', ' ')) : ''}</span>
          ${p.status === 'menunggu' ? `<span class="fn-proof-acts"><button class="btn-mini" data-fn-approveproof="${esc(p.id)}">${ic('check', 14)}Setujui</button><button class="btn-mini" data-fn-rejectproof="${esc(p.id)}">${ic('x', 14)}Tolak</button></span>` : ''}
        </div>
      </div>`).join('')}</div>` : '<div class="mod-card"><p class="mod-note">Belum ada bukti transfer yang diunggah pelanggan.</p></div>'}`;
  }

  function approveProofModal(p) {
    const m = modal('Setujui Bukti Transfer', `<div class="mod-grid">
      <div class="full iv-sum"><b>${esc(p.invoiceCode || '')}</b> · ${esc(p.username || '')}<br>Nominal <b>${rp(p.amount)}</b> · tanggal transfer ${esc(fmtDate(p.date))}${p.sender ? ' · pengirim ' + esc(p.sender) : ''}</div>
      <label class="mod-lbl">Metode pembayaran<select id="fpvMethod">${METHODS.map((x) => `<option ${x === 'Transfer Bank' ? 'selected' : ''}>${x}</option>`).join('')}</select></label>
      <label class="mod-lbl">Tanggal lunas<input type="date" id="fpvDate" value="${esc(p.date || todayIso())}"/></label>
      <label class="mod-lbl full">Catatan (opsional)<input type="text" id="fpvNote" maxlength="150" placeholder="mis. transfer BCA a.n. Budi" autocomplete="off"/></label>
    </div><p class="mod-note">Invoice akan ditandai <b>LUNAS</b> dan pembayaran tercatat di menu Keuangan. Auto un-isolir dan kuitansi WA otomatis mengikuti kebijakan wilayah.</p><p class="mod-msg" id="fpvMsg"></p>`, [
      { text: 'Batal', onClick: (c) => c.close() },
      { text: 'Setujui & Lunasi', primary: true, onClick: async (c) => {
        c.btn.disabled = true;
        const d = await j('/api/payment-proofs/' + encodeURIComponent(p.id) + '/approve', 'POST', { method: $('#fpvMethod', c.ov).value, date: $('#fpvDate', c.ov).value, note: $('#fpvNote', c.ov).value });
        c.btn.disabled = false;
        if (!d.ok) { setMsg($('#fpvMsg', c.ov), false, d.error || 'Gagal menyetujui bukti transfer.'); return; }
        c.close(); setMsg($('#fnMsg'), true, `Bukti ${p.invoiceCode || ''} disetujui. Invoice ditandai lunas.`);
        await load(true); loadProofs();
      } },
    ]);
    return m;
  }

  async function rejectProof(p) {
    const reason = await pulsePrompt('Tulis alasan penolakan bukti transfer (boleh dikosongkan).', '', { title: 'Tolak bukti ' + (p.invoiceCode || ''), okLabel: 'Tolak Bukti', danger: true, required: false });
    if (reason === null || reason === undefined) return;
    const d = await j('/api/payment-proofs/' + encodeURIComponent(p.id) + '/reject', 'POST', { reason: String(reason || '').trim() });
    if (!d.ok) { setMsg($('#fnMsg'), false, d.error || 'Gagal menolak bukti transfer.'); return; }
    setMsg($('#fnMsg'), true, `Bukti ${p.invoiceCode || ''} ditolak.`);
    loadProofs();
  }

  // ---------- Rekonsiliasi mutasi bank ----------
  function rRekon(el) {
    if (F.recon == null) {
      el.innerHTML = `<div class="mod-card"><div class="fn-loading"><i></i><i></i><i></i><span>Memuat rekonsiliasi bank…</span></div></div>`;
      return;
    }
    const s = F.reconSummary || {}; const rows = F.recon || [];
    el.innerHTML = `${F.reconErr ? `<p class="mod-msg err">${esc(F.reconErr)}</p>` : ''}
      <div class="mod-card">
        <h3>Impor Mutasi Bank / QRIS</h3>
        <div class="fn-recon-form">
          <label class="mod-lbl">Sumber / Bank<select id="fnReconProv"><option value="bank">Bank (umum)</option><option value="bni">BNI</option><option value="bri">BRI</option><option value="bca">BCA</option><option value="mandiri">Mandiri</option><option value="bsi">BSI</option></select></label>
          <label class="mod-lbl">File CSV/TSV<input type="file" id="fnReconFile" accept=".csv,.txt,.tsv,text/csv,text/plain,text/tab-separated-values"/></label>
        </div>
        <label class="mod-lbl">Atau tempel isi mutasi di sini
          <textarea id="fnReconCsv" rows="4" placeholder="Tanggal;Keterangan;Jumlah&#10;2026-12-01;TRANSFER INV-0001 BUDI;150000"></textarea>
        </label>
        <div class="fn-recon-actions">
          <button class="pk-add" id="fnReconImport" data-fn-reconimport>${ic('database', 16)}Impor &amp; Cocokkan Otomatis</button>
          <button class="btn-collapse" data-fn-reconreload>${ic('refresh', 16)}Muat Ulang</button>
        </div>
        <p class="mod-note">Impor membaca mutasi masuk (kredit/positif), mencocokkan nominal/kode invoice dengan tagihan terbuka, lalu menandai lunas + auto un-isolir + kuitansi WA. Baris yang belum cocok bisa dicocokkan manual.</p>
        <p class="mod-msg" id="fnReconMsg"></p>
      </div>
      <div class="fn-proof-top">
        <div class="fn-proof-chips"><span class="fn-chip"><b>${s.total || 0}</b> baris</span><span class="fn-chip ok"><b>${s.matched || 0}</b> cocok</span><span class="fn-chip bad"><b>${s.unmatched || 0}</b> belum cocok</span></div>
      </div>
      <div class="table-wrap"><table class="table-stack"><thead><tr><th>Tanggal</th><th>Sumber</th><th>Keterangan</th><th>Jumlah</th><th>Status</th><th>Aksi</th></tr></thead><tbody>${
        rows.length ? rows.slice(0, 400).map((r) => `<tr>
          <td data-label="Tanggal">${fmtDate(r.date)}</td>
          <td data-label="Sumber"><span class="mod-pill">${esc(String(r.provider || 'bank').toUpperCase())}</span></td>
          <td data-label="Keterangan"><div>${esc(r.description || '')}</div>${r.ref ? `<div class="mod-note">Ref: ${esc(r.ref)}</div>` : ''}${r.note ? `<div class="mod-note">${esc(r.note)}</div>` : ''}</td>
          <td data-label="Jumlah"><b>${rp(r.amount)}</b></td>
          <td data-label="Status">${r.status === 'matched' ? `<span class="mod-pill on">Cocok</span>${r.invoiceCode ? `<div class="mod-note">${esc(r.invoiceCode)}${r.matchType ? ' · ' + esc(r.matchType) : ''}</div>` : ''}` : '<span class="mod-pill bad">Belum cocok</span>'}</td>
          <td data-label="Aksi">${r.status === 'matched' ? '—' : `<button class="btn-mini" data-fn-reconmatch="${esc(r.id)}">${ic('check', 14)}Cocokkan</button>`}</td>
        </tr>`).join('') : '<tr><td colspan="6" class="muted">Belum ada mutasi bank yang diimpor.</td></tr>'
      }</tbody></table></div>`;
    const fi = $('#fnReconFile', el);
    if (fi) fi.addEventListener('change', async () => {
      const f = fi.files && fi.files[0]; if (!f) return;
      if (f.size > 2 * 1024 * 1024) { setMsg($('#fnReconMsg', el), false, 'Ukuran file mutasi maksimal 2 MB.'); fi.value = ''; return; }
      try {
        const text = await f.text();
        $('#fnReconCsv', el).value = text;
        setMsg($('#fnReconMsg', el), true, `File ${f.name} dimuat. Tekan Impor & Cocokkan Otomatis.`);
      } catch (e) { setMsg($('#fnReconMsg', el), false, 'Gagal membaca file mutasi.'); }
    });
  }

  async function reconMatchModal(entry) {
    const d = await j('/api/invoices?size=100&status=');
    if (!d.ok) { setMsg($('#fnReconMsg'), false, d.error || 'Gagal memuat invoice.'); return; }
    const open = (d.data || []).filter((x) => x.status !== 'paid');
    const m = modal('Cocokkan Mutasi Manual', `<div class="mod-grid">
      <div class="full iv-sum"><b>${rp(entry.amount)}</b> · ${esc(fmtDate(entry.date))} · ${esc(String(entry.provider || 'bank').toUpperCase())}<br><span class="mod-note">${esc(entry.description || '')}${entry.ref ? ' · Ref ' + esc(entry.ref) : ''}</span></div>
      <label class="mod-lbl full">Pilih invoice terbuka
        <select id="frmInv">${open.length ? open.map((x) => `<option value="${esc(x.id)}">${esc(x.code)} · ${esc(x.username)} · ${esc(x.name || '')} · ${rp(x.total)} (${esc(x.status)})</option>`).join('') : '<option value="">Tidak ada invoice terbuka</option>'}</select>
      </label>
      <p class="mod-note full">Nominal mutasi harus sama dengan total invoice. Setelah dicocokkan, invoice ditandai lunas dan tercatat di Keuangan (auto un-isolir &amp; kuitansi WA sesuai kebijakan).</p>
    </div><p class="mod-msg" id="frmMsg"></p>`, [
      { text: 'Batal', onClick: (c) => c.close() },
      { text: 'Cocokkan', primary: true, onClick: async (c) => {
        const id = $('#frmInv', c.ov).value; if (!id) { setMsg($('#frmMsg', c.ov), false, 'Pilih invoice terbuka terlebih dahulu.'); return; }
        c.btn.disabled = true;
        const r = await j('/api/reconciliation/' + encodeURIComponent(entry.id) + '/match', 'POST', { invoiceId: id });
        c.btn.disabled = false;
        if (!r.ok) { setMsg($('#frmMsg', c.ov), false, r.error || 'Gagal mencocokkan mutasi.'); return; }
        c.close(); setMsg($('#fnReconMsg'), true, 'Mutasi berhasil dicocokkan dengan invoice dan ditandai lunas.');
        await load(true); loadRecon();
      } },
    ]);
    return m;
  }

  // ---------- form ----------
  const fld = (id, label, inner) => `<label class="mod-lbl">${label}${inner}</label>`;
  const opts = (arr, sel) => arr.map((x) => `<option ${x === sel ? 'selected' : ''}>${esc(x)}</option>`).join('');

  function payModal(username) {
    const cust = F.customers.find((c) => c.username === username);
    const m = modal('Catat Pembayaran', `<div class="mod-grid">
      <div class="full">${fld('fpUser', 'Username pelanggan', `<input type="text" id="fpUser" list="fpUsers" autocomplete="off" value="${esc(username || '')}"/><datalist id="fpUsers">${F.customers.map((c) => `<option value="${esc(c.username)}">${esc(c.name || '')}</option>`).join('')}</datalist>`)}<small class="mod-note" id="fpInfo"></small></div>
      ${fld('fpAmount', 'Jumlah (Rp)', '<input type="text" id="fpAmount" inputmode="numeric" autocomplete="off"/>')}
      ${fld('fpDate', 'Tanggal bayar', `<input type="date" id="fpDate" value="${todayIso()}"/>`)}
      ${fld('fpPeriod', 'Untuk periode', `<input type="month" id="fpPeriod" value="${F.period}"/>`)}
      ${fld('fpMethod', 'Metode', `<select id="fpMethod">${opts(METHODS)}</select>`)}
      <div class="full">${fld('fpAgent', 'Diterima lewat (Reseller/Biller)', `<select id="fpAgent"><option value="">— langsung ke pemilik —</option>${F.d.agents.filter((a) => a.active !== false).map((a) => `<option value="${esc(a.id)}">${esc(a.name)} (${a.type === 'biller' ? 'Biller' : 'Reseller'}, ${a.commissionType === 'flat' ? rp(a.commissionValue) : a.commissionValue + '%'})</option>`).join('')}</select>`)}</div>
      <div class="full">${fld('fpNote', 'Catatan', '<input type="text" id="fpNote" maxlength="200" autocomplete="off"/>')}</div>
      <div class="full"><label class="pk-sw"><input type="checkbox" id="fpExtend" checked/><i></i>Perpanjang jatuh tempo 1 bulan</label></div>
    </div><p class="mod-msg" id="fpMsg"></p>`, [
      { text: 'Batal', onClick: (c) => c.close() },
      { text: 'Simpan', primary: true, onClick: async (c) => {
        const u = $('#fpUser', c.ov).value.trim(); const cu = F.customers.find((x) => x.username === u);
        const body = { username: u, name: cu ? cu.name : '', region: cu ? cu.region : '', profile: cu ? cu.profile : '', amount: $('#fpAmount', c.ov).value, date: $('#fpDate', c.ov).value, period: $('#fpPeriod', c.ov).value, method: $('#fpMethod', c.ov).value, agentId: $('#fpAgent', c.ov).value, note: $('#fpNote', c.ov).value, extend: $('#fpExtend', c.ov).checked };
        c.btn.disabled = true;
        let d = await j('/api/finance/payments', 'POST', body);
        if (d.duplicate && (await pulseConfirm(d.error + '\nTetap catat pembayaran lagi?', { title: 'Pembayaran mungkin ganda', okLabel: 'Tetap catat' }))) d = await j('/api/finance/payments', 'POST', { ...body, force: true });
        c.btn.disabled = false;
        if (!d.ok) return setMsg($('#fpMsg', c.ov), false, d.error || 'Gagal menyimpan.');
        c.close(); load(true);
      } }]);
    const fill = () => {
      const u = $('#fpUser', m.ov).value.trim(); const cu = F.customers.find((x) => x.username === u);
      const pr = cu ? price(cu.profile, cu.region) : 0;
      $('#fpInfo', m.ov).textContent = cu ? `${cu.name || ''} · ${cu.profile}${cu.region ? ' · ' + cu.region : ''}${pr ? ' · tagihan ' + rp(pr) : ' · harga paket belum diisi'}` : '';
      if (cu && pr) $('#fpAmount', m.ov).value = pr;
      const as = F.d.assign[u]; if (as) $('#fpAgent', m.ov).value = as;
    };
    $('#fpUser', m.ov).addEventListener('change', fill); fill();
    setTimeout(() => $(username ? '#fpAmount' : '#fpUser', m.ov).focus(), 60);
  }

  async function expModal() {
    // Pengeluaran milik wilayah: admin wilayah wajib memilih wilayahnya; admin pusat boleh "Umum" (tanpa wilayah)
    const rg = await j('/api/regions'); const names = ((rg.ok && rg.data) || []).map((x) => x.name);
    const scoped = !!(F.d && F.d.scoped);
    const regionFld = fld('feRegion', 'Wilayah', `<select id="feRegion">${scoped ? '' : '<option value="">Umum (semua wilayah)</option>'}${names.map((n) => `<option value="${esc(n)}">${esc(n)}</option>`).join('')}</select>`);
    const m = modal('Catat Pengeluaran', `<div class="mod-grid">
      ${regionFld}
      ${fld('feCat', 'Kategori', `<input type="text" id="feCat" list="feCats" autocomplete="off"/><datalist id="feCats">${CATS.map((x) => `<option value="${esc(x)}">`).join('')}</datalist>`)}
      ${fld('feAmount', 'Jumlah (Rp)', '<input type="text" id="feAmount" inputmode="numeric" autocomplete="off"/>')}
      ${fld('feDate', 'Tanggal', `<input type="date" id="feDate" value="${todayIso()}"/>`)}
      ${fld('feNote', 'Catatan', '<input type="text" id="feNote" maxlength="200" autocomplete="off"/>')}
    </div><p class="mod-msg" id="feMsg"></p>`, [
      { text: 'Batal', onClick: (c) => c.close() },
      { text: 'Simpan', primary: true, onClick: async (c) => {
        const d = await j('/api/finance/expenses', 'POST', { region: $('#feRegion', c.ov).value, category: $('#feCat', c.ov).value, amount: $('#feAmount', c.ov).value, date: $('#feDate', c.ov).value, note: $('#feNote', c.ov).value });
        if (!d.ok) return setMsg($('#feMsg', c.ov), false, d.error);
        c.close(); load(true);
      } }]);
    setTimeout(() => $('#feCat', m.ov).focus(), 60);
  }

  function agentModal(a) {
    const edit = !!a; a = a || { type: 'reseller', commissionType: 'percent', commissionValue: 10, active: true };
    const regions = [...new Set(F.customers.map((c) => c.region).filter(Boolean))];
    const m = modal(edit ? 'Edit ' + (a.type === 'biller' ? 'Biller' : 'Reseller') : 'Tambah Reseller/Biller', `<div class="mod-grid">
      ${fld('faType', 'Jenis', `<select id="faType"><option value="reseller" ${a.type === 'reseller' ? 'selected' : ''}>Reseller</option><option value="biller" ${a.type === 'biller' ? 'selected' : ''}>Biller (penagih)</option></select>`)}
      ${fld('faName', 'Nama', `<input type="text" id="faName" maxlength="60" value="${esc(a.name || '')}" autocomplete="off"/>`)}
      ${fld('faPhone', 'Telepon / WhatsApp', `<input type="text" id="faPhone" value="${esc(a.phone || '')}" autocomplete="off"/>`)}
      ${fld('faRegion', 'Wilayah (opsional)', `<input type="text" id="faRegion" list="faRegions" value="${esc(a.region || '')}" autocomplete="off"/><datalist id="faRegions">${regions.map((r) => `<option value="${esc(r)}">`).join('')}</datalist>`)}
      ${fld('faCType', 'Jenis komisi', `<select id="faCType"><option value="percent" ${a.commissionType === 'percent' ? 'selected' : ''}>Persen dari pembayaran</option><option value="flat" ${a.commissionType === 'flat' ? 'selected' : ''}>Nominal tetap per pembayaran</option></select>`)}
      ${fld('faCVal', 'Nilai komisi', `<input type="number" id="faCVal" min="0" step="any" value="${esc(a.commissionValue)}"/>`)}
      <div class="full">${fld('faNote', 'Catatan', `<input type="text" id="faNote" maxlength="200" value="${esc(a.note || '')}" autocomplete="off"/>`)}</div>
      <div class="full"><label class="pk-sw"><input type="checkbox" id="faActive" ${a.active !== false ? 'checked' : ''}/><i></i>Aktif</label></div>
    </div><p class="mod-note">Komisi dihitung dan dikunci saat pembayaran dicatat, jadi mengubah nilai ini tidak mengubah pembayaran lama.</p><p class="mod-msg" id="faMsg"></p>`, [
      { text: 'Batal', onClick: (c) => c.close() },
      { text: 'Simpan', primary: true, onClick: async (c) => {
        const q = (id) => $(id, c.ov);
        const body = { type: q('#faType').value, name: q('#faName').value, phone: q('#faPhone').value, region: q('#faRegion').value, commissionType: q('#faCType').value, commissionValue: q('#faCVal').value, note: q('#faNote').value, active: q('#faActive').checked };
        const d = edit ? await j('/api/finance/agents/' + encodeURIComponent(a.id), 'PUT', body) : await j('/api/finance/agents', 'POST', body);
        if (!d.ok) return setMsg(q('#faMsg'), false, d.error);
        c.close(); load(true);
      } }]);
    setTimeout(() => $('#faName', m.ov).focus(), 60);
  }

  function settleModal(a) {
    modal('Setoran — ' + a.name, `<p class="mod-note">Harus disetor saat ini: <b>${rp(a.owed)}</b></p><div class="mod-grid">
      ${fld('fsAmount', 'Jumlah setoran (Rp)', `<input type="text" id="fsAmount" inputmode="numeric" value="${a.owed > 0 ? a.owed : ''}" autocomplete="off"/>`)}
      ${fld('fsDate', 'Tanggal', `<input type="date" id="fsDate" value="${todayIso()}"/>`)}
      <div class="full">${fld('fsNote', 'Catatan', '<input type="text" id="fsNote" maxlength="200" autocomplete="off"/>')}</div>
    </div><p class="mod-msg" id="fsMsg"></p>`, [
      { text: 'Batal', onClick: (c) => c.close() },
      { text: 'Simpan', primary: true, onClick: async (c) => {
        const d = await j('/api/finance/settlements', 'POST', { agentId: a.id, amount: $('#fsAmount', c.ov).value, date: $('#fsDate', c.ov).value, note: $('#fsNote', c.ov).value });
        if (!d.ok) return setMsg($('#fsMsg', c.ov), false, d.error);
        c.close(); load(true);
      } }]);
  }

  async function histModal(a) {
    const r = await j('/api/finance/agents/' + encodeURIComponent(a.id) + '/settlements');
    const m = modal('Riwayat setoran — ' + a.name, `<div class="table-wrap"><table class="table-stack"><thead><tr><th>Tanggal</th><th>Jumlah</th><th>Catatan</th><th></th></tr></thead><tbody>${
      (r.data || []).length ? r.data.map((s) => `<tr><td data-label="Tanggal">${fmtDate(s.date)}</td><td data-label="Jumlah"><b>${rp(s.amount)}</b></td><td data-label="Catatan">${esc(s.note) || '—'}</td><td data-label=""><button class="btn-mini" data-del-set="${esc(s.id)}">Hapus</button></td></tr>`).join('')
        : '<tr><td colspan="4" class="muted">Belum ada setoran.</td></tr>'}</tbody></table></div>`, [{ text: 'Tutup', onClick: (c) => c.close() }]);
    m.ov.addEventListener('click', async (e) => {
      const b = e.target.closest('[data-del-set]'); if (!b || !(await pulseConfirm('Setoran ini akan dihapus dari riwayat.', { title: 'Hapus setoran?', danger: true, okLabel: 'Hapus' }))) return;
      const d = await j('/api/finance/settlements/' + encodeURIComponent(b.dataset.delSet), 'DELETE');
      if (d.ok) { m.close(); await load(true); histModal(a); } else alert(d.error || 'Gagal menghapus.');
    });
  }

  // ---------- panel ----------
  function init() {
    if (!$('#panel-account') || !$('nav.tabs')) return;
    addTab('keuangan', 'Keuangan', `
      <div class="card-head loose"><h2>Keuangan</h2><span class="muted">Pembayaran, pengeluaran, Reseller &amp; Biller</span></div>
      <div class="fn-top">
        <label class="mod-lbl fn-per">Periode<input type="month" id="fnPeriod"/></label>
        <div class="fn-btns">
          <button type="button" class="pk-add" id="fnAddPay">${ic('plus', 18)}Catat Pembayaran</button>
          <button type="button" class="btn-collapse" id="fnAddAgent">Tambah Reseller/Biller</button>
          <button type="button" class="btn-collapse" id="fnAddExp">Catat Pengeluaran</button>
          <button type="button" class="btn-collapse" id="fnCsv">Ekspor CSV</button>
        </div>
      </div>
      <p class="mod-msg" id="fnMsg"></p>
      <div class="pk-stats" id="fnStats"></div>
      <div class="ui-seg fn-sub" id="fnSub"><button type="button" data-s="ringkasan">Ringkasan</button><button type="button" data-s="pembayaran">Pembayaran</button><button type="button" data-s="tagihan">Tagihan</button><button type="button" id="fnExpTab" data-s="pengeluaran">Pengeluaran</button><button type="button" data-s="agen">Reseller &amp; Biller</button><button type="button" data-s="bukti">Bukti Transfer</button><button type="button" data-s="rekonsiliasi">Rekonsiliasi Bank</button></div>
      <div id="fnBody"></div>`, () => load());

    $('#fnPeriod').addEventListener('change', (e) => { if (/^\d{4}-\d{2}$/.test(e.target.value)) { F.period = e.target.value; load(true); } });
    $('#fnSub').addEventListener('click', (e) => {
      const b = e.target.closest('button'); if (!b) return;
      F.sub = b.dataset.s;
      if (F.sub === 'bukti') { F.proofs = null; render(); loadProofs(); }
      else if (F.sub === 'rekonsiliasi') { F.recon = null; render(); loadRecon(); }
      else render();
    });
    $('#fnAddPay').onclick = () => F.d && payModal('');
    $('#fnAddExp').onclick = () => F.d && expModal();
    $('#fnAddAgent').onclick = () => F.d && agentModal(null);
    $('#fnCsv').onclick = () => { window.location.href = '/api/finance/export?period=' + encodeURIComponent(F.period); };
    $('#panel-keuangan').addEventListener('click', async (e) => {
      const t = (a) => e.target.closest('[' + a + ']');
      let b;
      if ((b = t('data-fn-pay'))) return payModal(b.dataset.fnPay);
      if ((b = t('data-fn-delpay'))) { if (!(await pulseConfirm('Jatuh tempo pelanggan tidak ikut dikembalikan.', { title: 'Hapus pembayaran ini?', danger: true, okLabel: 'Hapus' }))) return; const d = await j('/api/finance/payments/' + encodeURIComponent(b.dataset.fnDelpay), 'DELETE'); return d.ok ? load(true) : alert(d.error); }
      if ((b = t('data-fn-delexp'))) { if (!(await pulseConfirm('Pengeluaran ini akan dihapus dari laporan.', { title: 'Hapus pengeluaran?', danger: true, okLabel: 'Hapus' }))) return; const d = await j('/api/finance/expenses/' + encodeURIComponent(b.dataset.fnDelexp), 'DELETE'); return d.ok ? load(true) : alert(d.error); }
      if ((b = t('data-fn-agent'))) return agentModal(agentById(b.dataset.fnAgent));
      if ((b = t('data-fn-settle'))) return settleModal(agentById(b.dataset.fnSettle));
      if ((b = t('data-fn-histo'))) return histModal(agentById(b.dataset.fnHisto));
      if ((b = t('data-fn-delagent'))) { if (!(await pulseConfirm('Reseller/Biller ini akan dihapus. Riwayat pembayaran yang sudah tercatat tetap ada.', { title: 'Hapus data reseller/biller?', danger: true, okLabel: 'Hapus' }))) return; const d = await j('/api/finance/agents/' + encodeURIComponent(b.dataset.fnDelagent), 'DELETE'); return d.ok ? load(true) : alert(d.error); }
      if ((b = t('data-fn-proofreload'))) return loadProofs();
      if ((b = t('data-fn-approveproof'))) { const p = (F.proofs || []).find((x) => x.id === b.dataset.fnApproveproof); return p && approveProofModal(p); }
      if ((b = t('data-fn-rejectproof'))) { const p = (F.proofs || []).find((x) => x.id === b.dataset.fnRejectproof); return p && rejectProof(p); }
      if ((b = t('data-fn-reconreload'))) return loadRecon();
      if ((b = t('data-fn-reconmatch'))) { const r = (F.recon || []).find((x) => x.id === b.dataset.fnReconmatch); return r && reconMatchModal(r); }
      if ((b = t('data-fn-reconimport'))) {
        const el = $('#panel-keuangan'); const csv = ($('#fnReconCsv', el) || {}).value || '';
        if (!csv.trim()) { setMsg($('#fnReconMsg', el), false, 'Tempel isi mutasi atau pilih file CSV terlebih dahulu.'); return; }
        b.disabled = true; setMsg($('#fnReconMsg', el), true, 'Mengimpor dan mencocokkan mutasi…');
        const d = await j('/api/reconciliation/import', 'POST', { provider: ($('#fnReconProv', el) || {}).value || 'bank', csv });
        b.disabled = false;
        if (!d.ok) { setMsg($('#fnReconMsg', el), false, d.error || 'Gagal mengimpor mutasi.'); return; }
        const s = d.summary || {};
        setMsg($('#fnReconMsg', el), true, `Selesai: ${s.matched || 0} cocok, ${s.unmatched || 0} belum cocok, ${s.duplicate || 0} duplikat dari ${s.rows || 0} baris.`);
        await load(true); await loadRecon();
        return;
      }
    });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();
