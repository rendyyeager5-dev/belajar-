/* Menu Invoice: daftar tagihan, generate (semua / pelanggan tertentu) dengan kode invoice otomatis,
   bayar / hutang / expired / reminder / detail / cetak. Memakai endpoint /api/invoices/*. */
(function () {
  const ic = (n, sz) => (window.PulseUI ? window.PulseUI.icon(n, sz) : '');
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  async function j(url, method, body) {
    const opt = { method: method || 'GET', credentials: 'same-origin', headers: body ? { 'Content-Type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined };
    try {
      const ac = new AbortController(); const tm = setTimeout(() => ac.abort(), 90000);
      let r; try { r = await fetch(url, { ...opt, signal: ac.signal }); } finally { clearTimeout(tm); }
      let d = null; try { d = await r.json(); } catch (e) { d = null; }
      if (d == null) return { ok: false, error: 'Server membalas tidak valid (HTTP ' + r.status + '). Pastikan server sudah di-restart dengan versi terbaru.' };
      return d;
    } catch (e) {
      return { ok: false, error: e && e.name === 'AbortError' ? 'Server terlalu lama merespons. Coba lagi sebentar.' : 'Tidak bisa menghubungi server aplikasi.' };
    }
  }
  const rp = (n) => 'Rp ' + Number(n || 0).toLocaleString('id-ID');
  const MONTHS = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];
  const todayIso = () => { const d = new Date(); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); };
  const fmtDate = (iso) => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso || ''); return m ? `${+m[3]} ${MONTHS[+m[2] - 1]} ${m[1]}` : (iso || '—'); };
  const perLabel = (p) => { const m = /^(\d{4})-(\d{2})$/.exec(p || ''); return m ? `${MONTHS[+m[2] - 1]} ${m[1]}` : (p || ''); };
  const TYPES = ['Perpanjangan', 'Prorata', 'Upgrade', 'SOD', 'Biaya Pasang'];
  const METHODS = ['Tunai', 'Transfer Bank', 'DANA', 'OVO', 'GoPay', 'QRIS', 'Lainnya'];
  const STATUS = { pending: ['Pending', 'warn'], paid: ['Lunas', 'on'], debt: ['Hutang', 'bad'], expired: ['Expired', 'bad'] };
  const setMsg = (el, ok, t) => { if (el) { el.className = 'mod-msg ' + (ok ? 'ok' : 'err'); el.textContent = t || ''; } };

  function modal(title, bodyHtml, buttons, opts) {
    opts = opts || {};
    const ov = document.createElement('div');
    ov.className = 'mod-overlay';
    ov.innerHTML = `<div class="mod-dialog${opts.wide ? ' iv-wide' : ''}" role="dialog" aria-modal="true"><header><h3>${esc(title)}</h3><button class="mod-x" aria-label="Tutup">×</button></header><div class="mod-body">${bodyHtml}</div><footer></footer></div>`;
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

  const I = { q: '', status: '', month: '', year: '', region: '', agent: '', page: 1, size: 20, d: null, regions: [], areas: [], loading: false, gateways: [], orders: [] };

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

  // ---------- muat & render daftar ----------
  async function load(keepMsg) {
    if (I.loading) return; I.loading = true;
    const qs = new URLSearchParams({ page: I.page, size: I.size });
    ['q', 'status', 'month', 'year', 'region', 'agent'].forEach((k) => { if (I[k]) qs.set(k, I[k]); });
    const [d, rg, og] = await Promise.all([j('/api/invoices?' + qs), I.regions.length ? null : j('/api/regions'), j('/api/payment-orders').catch(() => null)]);
    I.loading = false;
    if (rg && rg.ok) I.regions = rg.data || [];
    if (og && og.ok) { I.gateways = Array.isArray(og.gateways) ? og.gateways : []; I.orders = Array.isArray(og.data) ? og.data : []; }
    if (!d.ok) { setMsg($('#ivMsg'), false, d.error || 'Gagal memuat invoice.'); return; }
    I.d = d; I.page = d.page;
    if (keepMsg !== true) setMsg($('#ivMsg'), true, '');
    render();
  }
  function fillSelect(sel, html, val) { const el = $(sel); if (!el) return; if (el.dataset.sig !== html) { el.innerHTML = html; el.dataset.sig = html; } el.value = val; }
  function render() {
    const d = I.d; if (!d || !d.summary) return;
    const s = d.summary;
    $('#ivStats').innerHTML = `<span class="iv-chip warn"><b>${s.pending}</b> pending</span><span class="iv-chip bad"><b>${s.late}</b> terlambat</span><span class="iv-chip bad"><b>${s.debt}</b> hutang</span><span class="iv-chip bad"><b>${rp(s.debtAmount)}</b> hutang</span><span class="iv-chip ok"><b>${rp(s.totalAmount)}</b> total</span>`;
    fillSelect('#ivStatus', '<option value="">Semua Status</option><option value="pending">Pending</option><option value="late">Terlambat</option><option value="debt">Hutang</option><option value="paid">Lunas</option><option value="expired">Expired</option>', I.status);
    fillSelect('#ivMonth', '<option value="">Semua Periode</option>' + MONTHS.map((m, i) => `<option value="${String(i + 1).padStart(2, '0')}">${m}</option>`).join(''), I.month);
    fillSelect('#ivYear', '<option value="">Semua Tahun</option>' + (d.years || []).map((y) => `<option>${y}</option>`).join(''), I.year);
    fillSelect('#ivRegion', '<option value="">Semua Wilayah</option>' + I.regions.map((r) => `<option value="${esc(r.name)}">${esc(r.name)}</option>`).join(''), I.region);
    $('#ivSettings').hidden = false;
    fillSelect('#ivAgent', '<option value="">Semua Reseller</option>' + (d.agents || []).map((r) => `<option value="${esc(r.id)}">${esc(r.name)}</option>`).join(''), I.agent);
    const SV = (p) => `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${p}</svg>`;
    const IC = { card: SV('<rect x="2" y="5" width="20" height="14" rx="2"/><path d="M2 10h20"/>'), warn: SV('<circle cx="12" cy="12" r="10"/><path d="M12 8v5M12 16h.01"/>'), send: SV('<path d="m22 2-7 20-4-9-9-4z"/><path d="M22 2 11 13"/>'), open: SV('<path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><path d="m15 3h6v6M10 14 21 3"/>') };
    const LBL = { Perpanjangan: 'Biaya Langganan', Prorata: 'Biaya Langganan (Prorata)', Upgrade: 'Biaya Upgrade', SOD: 'Biaya SOD', 'Biaya Pasang': 'Biaya Pasang' };
    const timeOf = (iso) => { try { return iso ? new Date(iso).toLocaleTimeString('id-ID', { timeZone: 'Asia/Jakarta', hour12: false }) : ''; } catch (e) { return ''; } };
    $('#ivTable').innerHTML = d.data.length ? d.data.map((x) => {
      const st = STATUS[x.status] || [x.status, ''];
      const late = (x.status === 'pending' || x.status === 'debt') && x.dueDate && x.dueDate < todayIso();
      const open = x.status !== 'paid';
      const disc = Math.max(0, (x.amount || 0) + (x.uniqueCode || 0) - (x.total || 0));
      const dot = x.status === 'paid' ? 'ok' : (late ? 'bad' : 'warn');
      const btn = (k, ico, t) => `<button class="iv-act" data-iv="${k}" data-id="${esc(x.id)}">${ico}${t}</button>`;
      return `<tr>
        <td data-label="ID Invoice"><div class="iv-c"><b class="iv-code">${esc(x.code)}</b><div><span class="iv-pre">Prepaid</span></div><div class="mod-note">${esc(fmtDate((x.createdAt || '').slice(0, 10)))}</div></div></td>
        <td data-label="Pelanggan"><div class="iv-c"><span class="iv-blue">${esc(x.customerId || x.area || x.region || '')}</span><b class="iv-uname">${esc(x.username)}</b><div class="mod-note">${esc(x.name)}</div><div class="mod-note">${esc(x.phone)}</div></div></td>
        <td data-label="Jumlah"><div class="iv-c"><b class="iv-tot">${rp(x.total)}</b><div class="iv-lines"><div><span>${esc(LBL[x.type] || x.type)}</span><b>${rp(x.amount)}</b></div>${x.uniqueCode ? `<div class="iv-blue"><span>+ Kode Unik</span><b>${rp(x.uniqueCode)}</b></div>` : ''}${disc ? `<div class="iv-red"><span>- Diskon</span><b>${rp(disc)}</b></div>` : ''}${x.commission ? `<div class="iv-red"><span>- Fee Reseller${x.agent ? ' (' + esc(x.agent) + ')' : ''}</span><b>${rp(x.commission)}</b></div>` : ''}</div></div></td>
        <td data-label="Paket"><div class="iv-c"><b>${esc(x.profile) || '—'}</b><div class="iv-blue">${esc(x.type)}</div><span class="iv-chipp">${esc(perLabel(x.period))}</span></div></td>
        <td data-label="Metode"><div class="iv-c">${esc(x.method) || '-'}</div></td>
        <td data-label="Status"><div class="iv-c"><span class="mod-pill ${st[1]}">${st[0]}</span>${late ? ' <span class="mod-pill bad">Terlambat</span>' : ''}${x.status === 'paid' && x.newDue ? `<div class="mod-note">Jatuh Tempo Selanjutnya</div><b>${esc(fmtDate(x.newDue))}</b>` : ''}</div></td>
        <td data-label="Jatuh tempo / Paid / Acc By"><div class="iv-c">${x.status === 'paid' ? `<div class="iv-due ok"><i></i><span>${esc(fmtDate(x.paidAt))}${x.paidAtIso ? '<br>' + esc(timeOf(x.paidAtIso)) : ''}</span></div>${x.paidBy ? `<div class="mod-note iv-up">${esc(x.paidBy)}</div>` : ''}` : `<div class="iv-due ${dot}"><i></i><span>${esc(fmtDate(x.dueDate))}</span></div>`}</div></td>
        <td data-label=""><div class="iv-c"><div class="iv-acts2">${open ? (I.gateways.length ? btn('online', IC.card, 'Bayar Online') : '') + btn('pay', IC.card, 'Bayar / Hutang') + btn('expire', IC.warn, 'Expired') + btn('remind', IC.send, 'Reminder') : ''}${btn('detail', IC.open, 'Detail')}</div></div></td></tr>`;
    }).join('') : `<tr><td colspan="8" class="muted">${d.summary.total ? 'Tidak ada invoice yang cocok dengan filter.' : 'Belum ada tagihan. Tekan Generate Tagihan untuk membuat yang pertama.'}</td></tr>`;
    $('#ivPager').innerHTML = d.pages > 1 ? `<button class="btn-mini" data-pg="${d.page - 1}" ${d.page <= 1 ? 'disabled' : ''}>‹ Sebelumnya</button><span class="mod-note">Halaman ${d.page} dari ${d.pages} · ${d.total} invoice</span><button class="btn-mini" data-pg="${d.page + 1}" ${d.page >= d.pages ? 'disabled' : ''}>Berikutnya ›</button>` : `<span class="mod-note">${d.total} invoice · kode berikutnya <b>${esc(d.next)}</b></span>`;
  }
  const byId = (id) => (I.d ? I.d.data.find((x) => x.id === id) : null);

  // ---------- Bayar / Hutang ----------
  function payModal(inv) {
    const m = modal('Bayar / Hutang — ' + inv.code, `<div class="mod-grid">
      <div class="mod-lbl full iv-sum"><b>${esc(inv.name)}</b> (${esc(inv.username)})<br>${esc(inv.type)} · ${esc(perLabel(inv.period))} · <b>${rp(inv.total)}</b><br><span class="mod-note">Jatuh tempo ${esc(fmtDate(inv.dueDate))}</span></div>
      <label class="mod-lbl">Metode<select id="ivPMethod">${METHODS.map((x) => `<option>${x}</option>`).join('')}</select></label>
      <label class="mod-lbl">Tanggal bayar<input type="date" id="ivPDate" value="${todayIso()}"/></label>
      <label class="mod-lbl full">Catatan (opsional)<input type="text" id="ivPNote" maxlength="150" autocomplete="off" value="${esc(inv.note || '')}"/></label>
      ${inv.type === 'Perpanjangan' ? '<label class="pk-sw full"><input type="checkbox" id="ivPExt" checked/><i></i>Perpanjang jatuh tempo pelanggan 1 bulan</label>' : ''}
      </div><p class="mod-msg" id="ivPMsg"></p><p class="mod-note">Pembayaran otomatis tercatat di menu Keuangan. <b>Hutang</b> menandai invoice belum dibayar tapi sudah disetujui ditunda.</p>`, [
      { text: 'Batal', onClick: (c) => c.close() },
      ...(inv.status === 'debt' || (window.PulsePolicy && window.PulsePolicy.data && window.PulsePolicy.data.debtAllowed === false) ? [] : [{ text: 'Tandai Hutang', onClick: async (c) => {
        c.btn.disabled = true;
        const d = await j('/api/invoices/' + encodeURIComponent(inv.id) + '/debt', 'POST', { note: $('#ivPNote', c.ov).value });
        c.btn.disabled = false;
        if (!d.ok) return setMsg($('#ivPMsg', c.ov), false, d.error); c.close(); setMsg($('#ivMsg'), true, `${inv.code} ditandai hutang.`); load(true);
      } }]),
      { text: 'Catat Lunas', primary: true, onClick: async (c) => {
        c.btn.disabled = true;
        const ext = $('#ivPExt', c.ov);
        const d = await j('/api/invoices/' + encodeURIComponent(inv.id) + '/pay', 'POST', { method: $('#ivPMethod', c.ov).value, date: $('#ivPDate', c.ov).value, note: $('#ivPNote', c.ov).value, extend: ext ? ext.checked : false });
        c.btn.disabled = false;
        if (!d.ok) return setMsg($('#ivPMsg', c.ov), false, d.error);
        c.close(); setMsg($('#ivMsg'), true, `${inv.code} lunas.` + (d.newDue ? ` Jatuh tempo baru ${fmtDate(d.newDue)}.` : '')); load(true);
      } },
    ]);
    return m;
  }

  async function expireInvoice(inv) {
    if (!(await pulseConfirm(`Pelanggan dipindah ke profil isolir dan sesi aktifnya diputus. Invoice ${inv.code} ditandai Expired.`, { title: `Expired-kan ${inv.username}?`, danger: true, okLabel: 'Expired-kan' }))) return;
    const b = await j('/api/ppp/bulk', 'POST', { action: 'expire', usernames: [inv.username] });
    if (!b.ok) return alert(b.error || 'Gagal meng-expired-kan pelanggan.');
    const already = (b.failed || []).find((f) => f.u === inv.username && /sudah expired/.test(f.error));
    if ((b.failed || []).length && !already) return alert('Gagal: ' + b.failed[0].error);
    const d = await j('/api/invoices/' + encodeURIComponent(inv.id) + '/expire', 'POST');
    if (!d.ok) return alert(d.error);
    setMsg($('#ivMsg'), true, `${inv.username} di-expired-kan, ${inv.code} ditandai Expired.`); load(true);
  }
  async function remind(inv, btn) {
    if (btn) btn.disabled = true;
    const d = await j('/api/invoices/' + encodeURIComponent(inv.id) + '/remind', 'POST');
    if (btn) btn.disabled = false;
    setMsg($('#ivMsg'), !!d.ok, d.ok ? `Pengingat ${inv.code} terkirim ke ${inv.phone}.` : (d.error || 'Gagal mengirim pengingat.'));
  }

  // ---------- Pembayaran online (payment gateway) ----------
  const onlineOrderOf = (inv) => (I.orders || []).filter((o) => o && (o.invoiceId === inv.id || o.invoiceCode === inv.code))
    .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))[0] || null;

  function onlinePayModal(inv) {
    const gws = I.gateways || [];
    if (!gws.length) { setMsg($('#ivMsg'), false, 'Belum ada payment gateway aktif. Atur Duitku/Midtrans/Xendit di menu Integrasi.'); return; }
    const hasDuitku = gws.some((g) => g.key === 'duitku');
    const m = modal('Bayar Online — ' + inv.code, `<div class="mod-grid">
      <div class="mod-lbl full iv-sum"><b>${esc(inv.name)}</b> (${esc(inv.username)})<br>${esc(inv.type)} · ${esc(perLabel(inv.period))} · <b>${rp(inv.total)}</b><br><span class="mod-note">Jatuh tempo ${esc(fmtDate(inv.dueDate))}</span></div>
      <label class="mod-lbl">Gateway<select id="ivOgw">${gws.map((g) => `<option value="${esc(g.key)}">${esc(g.label || g.key)}</option>`).join('')}</select></label>
      ${hasDuitku ? '<label class="mod-lbl">Channel Duitku (opsional)<input type="text" id="ivOch" maxlength="20" placeholder="BC / VA / QRIS" autocomplete="off"/></label>' : '<div class="mod-lbl"><span class="mod-note">Link / VA / QR dibuat oleh gateway. Tagihan otomatis lunas setelah callback diterima.</span></div>'}
      </div><p class="mod-msg" id="ivOMsg"></p>`, [
      { text: 'Batal', onClick: (c) => c.close() },
      { text: 'Buat Pembayaran', primary: true, onClick: async (c) => {
        c.btn.disabled = true; setMsg($('#ivOMsg', c.ov), true, 'Menghubungi gateway…');
        const provider = $('#ivOgw', c.ov).value; const ch = $('#ivOch', c.ov) ? $('#ivOch', c.ov).value.trim() : '';
        const d = await j('/api/invoices/' + encodeURIComponent(inv.id) + '/pay-online', 'POST', { provider, channel: ch });
        c.btn.disabled = false;
        if (!d.ok) { setMsg($('#ivOMsg', c.ov), false, d.error || 'Gagal membuat pembayaran online.'); return; }
        c.close(); onlineOrderModal(inv, d.data);
      } },
    ]);
    return m;
  }

  function onlineOrderModal(inv, o) {
    if (!o) return;
    const pill = (s) => s === 'paid' ? '<span class="mod-pill on">Lunas</span>' : (s === 'expired' ? '<span class="mod-pill bad">Kedaluwarsa</span>' : '<span class="mod-pill warn">Menunggu pembayaran</span>');
    const body = `<div class="iv-online">
      <div class="iv-online-head"><div><b>${esc(o.invoiceCode || inv.code)}</b><div class="mod-note">${esc(o.providerLabel || o.provider || '')} · ${esc(o.orderId || '')}</div></div><b>${rp(o.amount)}</b></div>
      ${o.vaNumber ? `<div class="iv-online-box"><small>Nomor Virtual Account</small><b>${esc(o.vaNumber)}</b></div>` : ''}
      ${o.qrString ? `<div class="iv-online-box"><small>Kode QRIS</small><b class="iv-online-qr">${esc(o.qrString)}</b></div>` : ''}
      ${o.payUrl ? `<a class="btn-collapse iv-online-link" href="${esc(o.payUrl)}" target="_blank" rel="noopener noreferrer">${ic('card', 16)}Buka Halaman Pembayaran</a>` : ''}
      <div class="mod-note" id="ivOStat">${pill(o.status)} ${o.expiresAt ? '· kedaluwarsa ' + esc(String(o.expiresAt)) : ''}</div>
    </div><p class="mod-msg" id="ivOMsg2"></p>`;
    const m = modal('Pembayaran Online — ' + (o.invoiceCode || inv.code), body, [
      { text: 'Tutup', onClick: (c) => c.close() },
      ...(o.status === 'paid' ? [] : [{ text: 'Cek Status', primary: true, onClick: async (c) => {
        c.btn.disabled = true;
        const d = await j('/api/payment-orders/' + encodeURIComponent(o.orderId));
        c.btn.disabled = false;
        if (!d.ok) { setMsg($('#ivOMsg2', c.ov), false, d.error || 'Gagal mengecek status.'); return; }
        const cur = d.data || {};
        const st = $('#ivOStat', c.ov); if (st) st.innerHTML = pill(cur.status) + (cur.paidAt ? ' · dibayar ' + esc(String(cur.paidAt).slice(0, 19).replace('T', ' ')) : '');
        if (cur.status === 'paid') { setMsg($('#ivOMsg2', c.ov), true, 'Pembayaran diterima. Invoice otomatis lunas.'); load(true); }
        else setMsg($('#ivOMsg2', c.ov), true, 'Pembayaran belum diterima.');
      } }]),
    ]);
    if (o.status === 'paid') return m;
    const tm = setInterval(async () => {
      if (!document.body.contains(m.ov)) { clearInterval(tm); return; }
      const d = await j('/api/payment-orders/' + encodeURIComponent(o.orderId));
      if (!d.ok || !d.data) return;
      const cur = d.data; const st = $('#ivOStat', m.ov);
      if (st) st.innerHTML = pill(cur.status) + (cur.paidAt ? ' · dibayar ' + esc(String(cur.paidAt).slice(0, 19).replace('T', ' ')) : '');
      if (cur.status === 'paid') { clearInterval(tm); setMsg($('#ivOMsg2', m.ov), true, 'Pembayaran diterima. Invoice otomatis lunas.'); load(true); }
    }, 5000);
    return m;
  }

  // ---------- Detail & cetak ----------
  function detailModal(inv) {
    const st = STATUS[inv.status] || [inv.status, ''];
    const row = (a, b) => (b ? `<div class="pc-r"><dt>${a}</dt><dd>${b}</dd></div>` : '');
    const oo = onlineOrderOf(inv);
    const ooHtml = oo ? `${esc(oo.providerLabel || oo.provider || '')} · ${esc(oo.orderId || '')} · ${rp(oo.amount)} · ${oo.status === 'paid' ? '<span class="mod-pill on">Lunas</span>' : oo.status === 'expired' ? '<span class="mod-pill bad">Kedaluwarsa</span>' : '<span class="mod-pill warn">Menunggu</span>'}` : '';
    const m = modal('Detail ' + inv.code, `<dl class="iv-dl">
      ${row('ID Invoice', `<b>${esc(inv.code)}</b>`)}${row('Status', `<span class="mod-pill ${st[1]}">${st[0]}</span>`)}${row('Jenis', esc(inv.type))}${row('Periode', esc(perLabel(inv.period)))}
      ${row('Deskripsi', esc(inv.description))}${row('Pelanggan', `${esc(inv.name)} (${esc(inv.username)})`)}${row('Telepon', esc(inv.phone))}${row('Wilayah', esc(inv.region))}${row('Daerah', esc(inv.area))}${row('Paket', esc(inv.profile))}
      ${row('Tagihan', rp(inv.amount))}${row('Kode unik', inv.uniqueCode ? rp(inv.uniqueCode) : '')}${row('Total', `<b>${rp(inv.total)}</b>`)}
      ${row('Jatuh tempo', esc(fmtDate(inv.dueDate)))}${row('Dibuat', esc(fmtDate((inv.createdAt || '').slice(0, 10))) + (inv.by ? ' oleh ' + esc(inv.by) : ''))}
      ${row('Dibayar', inv.paidAt ? esc(fmtDate(inv.paidAt)) + ' · ' + esc(inv.method || '') : '')}${row('Pembayaran online', ooHtml)}${row('Catatan', esc(inv.note))}
      ${row('Pesan terkirim', inv.sentAt ? esc(new Date(inv.sentAt).toLocaleString('id-ID')) : '')}${row('Pengingat terakhir', inv.remindedAt ? esc(new Date(inv.remindedAt).toLocaleString('id-ID')) : '')}
      </dl><p class="mod-msg" id="ivDMsg"></p>`, [
      { text: 'Tutup', onClick: (c) => c.close() },
      ...(inv.status === 'debt' || inv.status === 'expired' ? [{ text: 'Buka Kembali', onClick: async (c) => { const d = await j('/api/invoices/' + encodeURIComponent(inv.id) + '/reopen', 'POST'); if (!d.ok) return setMsg($('#ivDMsg', c.ov), false, d.error); c.close(); load(true); } }] : []),
      ...(inv.status !== 'paid' ? [{ text: 'Hapus', onClick: async (c) => { if (!(await pulseConfirm(`Nomor kode ${inv.code} tidak dipakai lagi setelah dihapus.`, { title: `Hapus invoice ${inv.code}?`, danger: true, okLabel: 'Hapus' }))) return; const d = await j('/api/invoices/' + encodeURIComponent(inv.id), 'DELETE'); if (!d.ok) return setMsg($('#ivDMsg', c.ov), false, d.error); c.close(); setMsg($('#ivMsg'), true, `${inv.code} dihapus.`); load(true); } }] : []),
      { text: 'Cetak', primary: true, onClick: () => printDialog(inv) },
    ]);
    return m;
  }
  // ---------- Dialog "Cetak Invoice": pilih format ----------
  const PRINT_FMT = {
    a4: { label: 'A4 (Standar)', title: 'Format A4', desc: 'Cetak invoice standar dengan ukuran A4 untuk dokumentasi resmi.', size: '210 × 297 mm', orient: 'Portrait' },
    a5: { label: 'A5 (Ringkas)', title: 'Format A5', desc: 'Versi ringkas setengah A4, hemat kertas, tampilan sama dengan A4.', size: '148 × 210 mm', orient: 'Portrait' },
    '80': { label: 'Struk Thermal 80 mm', title: 'Struk 80 mm', desc: 'Struk untuk printer kasir thermal lebar 80 mm, panjang kertas menyesuaikan isi.', size: 'Lebar 80 mm', orient: 'Portrait (otomatis)' },
    '58': { label: 'Struk Thermal 58 mm', title: 'Struk 58 mm', desc: 'Struk untuk printer kasir thermal lebar 58 mm, panjang kertas menyesuaikan isi.', size: 'Lebar 58 mm', orient: 'Portrait (otomatis)' },
  };
  function printDialog(inv) {
    const last = (() => { try { return localStorage.getItem('iv-print-fmt'); } catch (e) { return null; } })();
    const cur = PRINT_FMT[last] ? last : 'a4';
    const m = modal('Cetak Invoice', `<p class="mod-note" style="margin:0 0 12px">Pilih format cetak untuk invoice ${esc(inv.code)}</p>
      <label class="mod-lbl">Format Cetak<select id="ivPF">${Object.entries(PRINT_FMT).map(([k, f]) => `<option value="${k}" ${k === cur ? 'selected' : ''}>${esc(f.label)}</option>`).join('')}</select></label>
      <div class="iv-pf-card" id="ivPFCard"></div>`, [
      { text: 'Batal', onClick: (c) => c.close() },
      { text: 'Cetak Sekarang', primary: true, onClick: (c) => { const f = $('#ivPF', c.ov).value; try { localStorage.setItem('iv-print-fmt', f); } catch (e) { /* abaikan */ } printInvoice(inv, f); c.close(); } },
    ]);
    const draw = () => {
      const f = PRINT_FMT[$('#ivPF', m.ov).value];
      $('#ivPFCard', m.ov).innerHTML = `<b>${esc(f.title)}</b><p>${esc(f.desc)}</p><div class="iv-pf-grid"><div><small>Ukuran Kertas</small><b>${esc(f.size)}</b></div><div><small>Orientasi</small><b>${esc(f.orient)}</b></div></div>`;
    };
    $('#ivPF', m.ov).addEventListener('change', draw); draw();
  }

  // Kop invoice: pakai data perusahaan khusus wilayah invoice bila ada, selain itu data global
  function companyOf(inv) {
    const st = (I.d && I.d.settings) || {};
    const by = st.companyByRegion || {};
    return by[String((inv && inv.region) || '').trim().toLowerCase()] || st.company || {};
  }
  function printReceipt(inv, fmt, w) { // struk thermal 58/80 mm
    const co = companyOf(inv);
    const wide = fmt === '80'; const paid = inv.status === 'paid';
    const st = (STATUS[inv.status] || [inv.status])[0].toUpperCase();
    const disc = inv.discount != null ? inv.discount : Math.max(0, (inv.amount || 0) + (inv.uniqueCode || 0) - (inv.total || 0));
    const tx = inv.tax || null;
    const kv = (a, v) => (v ? `<div class="kv"><span>${a}</span><b>${v}</b></div>` : '');
    const css = `@page{size:${wide ? 80 : 58}mm auto;margin:0}*{box-sizing:border-box}html,body{margin:0}
      body{font:${wide ? 12 : 10.5}px/1.35 'Courier New',Consolas,monospace;color:#000;width:${wide ? 80 : 58}mm;padding:${wide ? 4 : 3}mm;-webkit-print-color-adjust:exact;print-color-adjust:exact}
      .c{text-align:center}.n{font-size:${wide ? 15 : 13}px;font-weight:700}.hr{border-top:1px dashed #000;margin:6px 0}
      .kv{display:flex;justify-content:space-between;gap:8px;margin:1px 0}.kv span{flex:none}.kv b{font-weight:400;text-align:right;overflow-wrap:anywhere}
      .tot{font-size:${wide ? 14 : 12}px;font-weight:700}.st{display:inline-block;border:2px solid #000;padding:1px 10px;font-weight:700;letter-spacing:.06em;margin:4px 0}
      .bar{position:fixed;top:6px;right:6px}.bar button{padding:6px 12px;font:600 12px Arial;border:1px solid #999;border-radius:6px;background:#fff;cursor:pointer}@media print{.bar{display:none}}`;
    w.document.write(`<!doctype html><html lang="id"><head><meta charset="utf-8"><title>${esc(paid ? 'Bukti_Bayar_' + inv.username : 'Invoice_' + inv.code)}</title><style>${css}</style></head><body>
      <div class="bar"><button onclick="print()">Cetak</button></div>
      <div class="c"><div class="n">${esc(co.name || 'Invoice')}</div>${co.address ? `<div>${esc(co.address)}</div>` : ''}${co.phone ? `<div>Telp: ${esc(co.phone)}</div>` : ''}</div>
      <div class="hr"></div><div class="c"><b>${paid ? 'BUKTI PEMBAYARAN' : 'INVOICE'}</b></div><div class="hr"></div>
      ${kv('No.', esc(inv.code))}${kv('Terbit', esc(fmtDate((inv.createdAt || '').slice(0, 10))))}${kv('Jth tempo', esc(fmtDate(inv.dueDate)))}${kv('Bayar', inv.paidAt ? esc(fmtDate(inv.paidAt)) : '')}
      <div class="hr"></div>
      ${kv('Nama', esc(inv.name))}${kv('User', esc(inv.username))}${kv('Telp', esc(inv.phone))}${kv('Paket', esc(inv.profile))}${kv('Periode', esc(perLabel(inv.period)))}
      <div class="hr"></div>
      <div>${esc(inv.description)}</div>
      ${kv('Harga', rp(inv.amount))}${inv.uniqueCode ? kv('Kode unik', rp(inv.uniqueCode)) : ''}${disc ? kv('Diskon', '- ' + rp(disc)) : ''}${tx ? kv('PPN ' + tx.rates.ppn + '%', tx.ppn ? rp(tx.ppn) : '') + kv('BHP ' + tx.rates.bhp + '%', tx.bhp ? rp(tx.bhp) : '') + kv('USO ' + tx.rates.uso + '%', tx.uso ? rp(tx.uso) : '') + (tx.included ? '<div>(harga sudah termasuk pajak)</div>' : '') : ''}
      <div class="hr"></div><div class="kv tot"><span>TOTAL</span><b>${rp(inv.total)}</b></div><div class="hr"></div>
      <div class="c"><div class="st">${esc(st)}</div></div>
      ${paid ? kv('Metode', esc(inv.method || '-')) + kv('Acc by', esc(inv.paidBy)) : ''}${inv.note ? `<div style="margin-top:4px">Cat: ${esc(inv.note)}</div>` : ''}
      <div class="hr"></div><div class="c">Terima kasih atas kepercayaan Anda.${co.phone ? `<br>${esc(co.phone)}` : ''}</div><div style="height:6mm"></div>
      <script>setTimeout(function(){var h=Math.ceil(document.body.scrollHeight*25.4/96)+3,st=document.createElement('style');st.textContent='@page{size:${wide ? 80 : 58}mm '+h+'mm;margin:0}';document.head.appendChild(st);print()},300)<\/script></body></html>`);
    w.document.close();
  }

  // Data bukti pembayaran non-editable (dirender ke gambar PNG oleh PulseProof).
  function proofData(inv, fmt) {
    const co = companyOf(inv);
    const logo = co.logo ? (/^https?:|^data:/.test(co.logo) ? co.logo : location.origin + co.logo) : '';
    const created = (inv.createdAt || '').slice(0, 10);
    const place = [inv.area, inv.region].filter(Boolean).join(' / ');
    const disc = inv.discount != null ? inv.discount : Math.max(0, (inv.amount || 0) + (inv.uniqueCode || 0) - (inv.total || 0));
    const tx = inv.tax || null;
    const totals = [['Harga', rp(inv.amount)]];
    if (inv.uniqueCode) totals.push(['Kode Unik', rp(inv.uniqueCode)]);
    if (disc) totals.push(['Diskon', '- ' + rp(disc)]);
    if (tx) {
      if (tx.dpp) totals.push(['DPP', rp(tx.dpp)]);
      if (tx.ppn) totals.push(['PPN (' + tx.rates.ppn + '%)', rp(tx.ppn)]);
      if (tx.bhp) totals.push(['BHP (' + tx.rates.bhp + '%)', rp(tx.bhp)]);
      if (tx.uso) totals.push(['USO (' + tx.rates.uso + '%)', rp(tx.uso)]);
    }
    totals.push(['Total', rp(inv.total), 'strong']);
    const contact = [co.phone, co.email].filter(Boolean).join(' | ');
    return {
      format: fmt, company: Object.assign({}, co, { logo: logo }),
      title: 'BUKTI PEMBAYARAN', subtitle: 'No. ' + (inv.code || '-'),
      watermark: 'LUNAS', watermarkColor: '22,163,74',
      badge: { text: 'LUNAS', color: '#15803d', bg: '#dcfce7' },
      metaRight: [inv.paidAt ? 'Tanggal Bayar: ' + fmtDate(inv.paidAt) : '', inv.method ? 'Metode: ' + inv.method : ''].filter(Boolean),
      sections: [
        { title: 'Informasi Pelanggan', rows: [['ID Pelanggan', inv.customerId || ''], ['Username', inv.username || ''], ['Nama', inv.name || ''], ['Alamat', inv.address || place], ['Telepon', inv.phone || ''], ['Paket', inv.profile || '']] },
        { title: 'Informasi Tagihan', rows: [['ID Invoice', inv.code || ''], ['Periode', perLabel(inv.period)], ['Terbit', fmtDate(created)], ['Jatuh Tempo', fmtDate(inv.dueDate)], ['Tanggal Bayar', inv.paidAt ? fmtDate(inv.paidAt) : '']] },
      ],
      table: { head: ['DESKRIPSI', 'JUMLAH'], rows: [[inv.description || 'Tagihan internet', rp(inv.amount)]] },
      totals: totals,
      notes: inv.note ? [{ title: 'Catatan', text: inv.note, tone: 'warn' }] : [],
      pay: [['Metode Pembayaran', inv.method || '-'], inv.paidBy ? ['Acc by', inv.paidBy] : null].filter(Boolean),
      footer: 'Terima kasih atas kepercayaan Anda menggunakan layanan ' + (co.name || 'kami') + '.' + (contact ? '\nUntuk pertanyaan: ' + contact : ''),
    };
  }

  function printInvoice(inv, fmt) {
    fmt = PRINT_FMT[fmt] ? fmt : 'a4';
    const paid = inv.status === 'paid';
    if (paid && window.PulseProof) {
      window.PulseProof.show(proofData(inv, fmt), (paid ? 'Bukti_Bayar_' : 'Invoice_') + (inv.username || inv.code || 'pelanggan')).catch(() => alert('Gagal membuat gambar bukti pembayaran.'));
      return;
    }
    const w = window.open('', '_blank'); if (!w) return alert('Pop-up diblokir browser. Izinkan pop-up untuk mencetak.');
    if (fmt === '80' || fmt === '58') return printReceipt(inv, fmt, w);
    const co = companyOf(inv);
    const WM = { paid: ['LUNAS', '22,163,74'], pending: ['BELUM LUNAS', '217,119,6'], debt: ['HUTANG', '220,38,38'], expired: ['EXPIRED', '100,116,139'] };
    const wm = WM[inv.status] || WM.pending;
    const row = (a, v) => (v ? `<div class="r"><span>${a}</span><b>${v}</b></div>` : '');
    const logo = co.logo ? (/^https?:|^data:/.test(co.logo) ? co.logo : location.origin + co.logo) : '';
    const created = (inv.createdAt || '').slice(0, 10);
    const place = [inv.area, inv.region].filter(Boolean).join(' / ');
    const disc = inv.discount != null ? inv.discount : Math.max(0, (inv.amount || 0) + (inv.uniqueCode || 0) - (inv.total || 0));
    const tx = inv.tax || null; const txLine = (a, v) => (v ? `<div><span>${a}</span><span class="m">${rp(v)}</span></div>` : '');
    const taxRows = tx ? (txLine('DPP', tx.dpp) + txLine('PPN (' + tx.rates.ppn + '%)', tx.ppn) + txLine('BHP (' + tx.rates.bhp + '%)', tx.bhp) + txLine('USO (' + tx.rates.uso + '%)', tx.uso) + (tx.included ? '<div><span>Harga sudah termasuk pajak</span><span class="m"></span></div>' : '')) : '';
    const title = paid ? 'Bukti_Bayar_' + inv.username : 'Invoice_' + inv.code;
    const css = `@page{size:${fmt === 'a5' ? 'A5' : 'A4'};margin:0}*{box-sizing:border-box}html,body{margin:0}
      body{font:14px/1.4 Arial,Helvetica,sans-serif;color:#1e293b;-webkit-print-color-adjust:exact;print-color-adjust:exact}
      .pg{position:relative;width:210mm;min-height:297mm;margin:0 auto;padding:16mm 20mm;overflow:hidden}
      .wm{position:absolute;left:0;right:0;top:95mm;text-align:center;font-size:120px;font-weight:700;letter-spacing:.08em;color:rgba(${wm[1]},.17);transform:rotate(-35deg);pointer-events:none;white-space:nowrap}
      .logo{height:62px;display:block;margin-bottom:14px}.co b{display:block;font-size:16px;color:#334155}.co small{display:block;font-size:12.5px;color:#64748b;line-height:1.35}
      .hr{border-top:2px solid #e2e8f0;margin:16px 0 0}.hr+.hr{margin-top:10px}
      .cards{display:grid;grid-template-columns:1fr 1fr;gap:16px;margin-top:22px}
      .card{border:1.5px solid #dbe1ea;border-radius:3px;padding:14px 15px 10px}.card h4{margin:0 0 10px;font-size:14px;letter-spacing:.09em;text-transform:uppercase;color:#64748b}
      .r{display:flex;gap:6px;margin:0 0 7px;font-size:14px}.r span{flex:none;width:100px;font-size:12.5px;color:#64748b;padding-top:1px}.r b{font-weight:400;overflow-wrap:anywhere}
      .tb{margin-top:20px;border:1.5px solid #dbe1ea;border-radius:5px;overflow:hidden}
      .tb .h,.tb .d{display:flex;justify-content:space-between;gap:16px;padding:10px 10px}.tb .h{font-size:12px;font-weight:700;letter-spacing:.08em;color:#64748b;border-bottom:1.5px solid #dbe1ea}
      .tot{width:50%;margin:12px 0 0 auto}.tot div{display:flex;justify-content:space-between;padding:5px 0;border-bottom:1.5px solid #e2e8f0;font-size:14px;color:#64748b}
      .tot .m{font-family:Consolas,'Courier New',monospace;font-size:13.5px;color:#334155}.tot .t{font-size:16px;font-weight:700;border:0}.tot .t .m{font-size:15px;font-weight:700;color:#334155}
      .note{margin-top:22px;width:calc(100% - 20mm);border:1px solid #fde7a8;background:#fffdf5;border-radius:5px;padding:12px 14px;font-size:12.5px;color:#c2410c}.note b{display:block;font-size:14px;color:#92400e;margin-bottom:5px}
      .pay{display:flex;gap:40px;margin-top:20px;font-size:14px}.pay b{font-weight:700}
      .ft{margin-top:24px;border-top:3px solid #e5e7eb;padding-top:12px;text-align:center;font-size:12.5px;color:#64748b;line-height:1.5}
      .bar{position:fixed;top:10px;right:12px;display:flex;gap:8px;z-index:9}.bar button{padding:8px 16px;font:600 13px Arial;border:1px solid #cbd5e1;border-radius:8px;background:#fff;cursor:pointer}
      @media print{.bar{display:none}.pg{margin:0}}@media screen{body{background:#e2e8f0}.pg{background:#fff;margin:16px auto;box-shadow:0 4px 24px rgba(15,23,42,.18)}}${fmt === 'a5' ? '.pg{zoom:.7}' : ''}`;
    w.document.write(`<!doctype html><html lang="id"><head><meta charset="utf-8"><title>${esc(title)}</title><style>${css}</style></head><body>
      <div class="bar"><button onclick="print()">Cetak / Simpan PDF</button></div>
      <div class="pg"><div class="wm">${esc(wm[0])}</div>
        ${logo ? `<img class="logo" id="lg" src="${esc(logo)}" alt="" onerror="this.remove()">` : ''}
        <div class="co"><b>${esc(co.name || 'Invoice')}</b>${co.address ? `<small>${esc(co.address)}</small>` : ''}${co.phone ? `<small>Telp: ${esc(co.phone)}</small>` : ''}</div>
        <div class="hr"></div><div class="hr"></div>
        <div class="cards">
          <div class="card"><h4>Informasi Pelanggan</h4>${row('ID Pelanggan:', esc(inv.customerId))}${row('Username:', esc(inv.username))}${row('Nama:', esc(inv.name))}${row('Alamat:', esc(inv.address || place))}${row('Telepon:', esc(inv.phone))}${row('Paket:', esc(inv.profile))}</div>
          <div class="card"><h4>Informasi Tagihan</h4>${row('ID Invoice:', esc(inv.code))}${row('Periode:', esc(perLabel(inv.period)))}${row('Terbit:', esc(fmtDate(created)))}${row('Jatuh Tempo:', esc(fmtDate(inv.dueDate)))}${row('Tanggal Bayar:', inv.paidAt ? esc(fmtDate(inv.paidAt)) : '')}</div>
        </div>
        <div class="tb"><div class="h"><span>DESKRIPSI</span><span>JUMLAH</span></div><div class="d"><span>${esc(inv.description)}</span><span>${rp(inv.amount)}</span></div></div>
        <div class="tot"><div><span>Harga</span><span class="m">${rp(inv.amount)}</span></div>${inv.uniqueCode ? `<div><span>Kode Unik</span><span class="m">${rp(inv.uniqueCode)}</span></div>` : ''}${disc ? `<div><span>Diskon</span><span class="m">- ${rp(disc)}</span></div>` : ''}${taxRows}<div class="t"><span>Total</span><span class="m">${rp(inv.total)}</span></div></div>
        ${inv.note ? `<div class="note"><b>Catatan:</b>${esc(inv.note)}</div>` : ''}
        ${paid ? `<div class="pay"><span><b>Metode Pembayaran:</b> ${esc(inv.method || '-')}</span>${inv.paidBy ? `<span><b>Acc by:</b> ${esc(inv.paidBy)}</span>` : ''}</div>` : ''}
        <div class="ft">Terima kasih atas kepercayaan Anda menggunakan layanan ${esc(co.name || 'kami')}.${co.phone || co.email ? `<br>Untuk pertanyaan: ${[co.phone, co.email].filter(Boolean).map(esc).join(' | ')}` : ''}</div>
      </div>
      <script>(function(){var g=document.getElementById('lg'),go=function(){setTimeout(function(){print()},300)};if(!g||g.complete)go();else{g.onload=go;g.onerror=go}})()<\/script></body></html>`);
    w.document.close();
  }

  // ---------- Pengaturan kode ----------
  function settingsModal() {
    const s = I.d.settings;
    modal('Pengaturan Kode Invoice', `<div class="mod-grid">
      <label class="mod-lbl">Awalan<input type="text" id="ivSPrefix" value="${esc(s.prefix)}" disabled/></label>
      <label class="mod-lbl">Jumlah digit<input type="number" id="ivSPad" min="1" max="10" value="${s.pad}"/></label>
      <label class="mod-lbl full">Nomor berikutnya<input type="number" id="ivSNext" min="1" value="${s.next}"/><small class="mod-note">Contoh bila pindah dari billing lama yang terakhir INV-1757: isi 1758.</small></label>
      </div><div class="iv-sum">Kode berikutnya: <b id="ivSPrev"></b></div>
      <p class="mod-note">Awalan kode, kode unik, pajak, nama/alamat/logo di kop invoice kini diatur di <a href="#" id="ivSGo"><b>Pengaturan › Pengaturan</b></a>.</p><p class="mod-msg" id="ivSMsg"></p>`, [
      { text: 'Batal', onClick: (c) => c.close() },
      { text: 'Simpan', primary: true, onClick: async (c) => {
        const d = await j('/api/invoices/settings', 'PUT', { pad: $('#ivSPad', c.ov).value, next: $('#ivSNext', c.ov).value });
        if (!d.ok) return setMsg($('#ivSMsg', c.ov), false, d.error);
        c.close(); setMsg($('#ivMsg'), true, 'Pengaturan disimpan. Kode berikutnya ' + d.next + '.'); load(true);
      } },
    ]);
    const prev = () => { $('#ivSPrev').textContent = s.prefix + '-' + String($('#ivSNext').value || 1).padStart(+$('#ivSPad').value || 1, '0'); };
    ['#ivSPad', '#ivSNext'].forEach((x) => $(x).addEventListener('input', prev)); prev();
    $('#ivSGo').addEventListener('click', (e) => { e.preventDefault(); const o = document.querySelector('.mod-overlay'); if (o) o.remove(); const t = document.querySelector('.tab[data-tab="pengaturan"]'); if (t) t.click(); });
  }

  // ---------- Generate ----------
  async function generateModal() {
    const [cu, pr, ar, ws] = await Promise.all([j('/api/ppp/customers?scope=all'), j('/api/ppp/profiles'), j('/api/areas'), j('/api/wa/send-status')]);
    const customers = cu.ok ? (cu.data || []) : [];
    const pm = pr.priceMap || null;
    // Samakan dengan harga di server: harga wilayah pelanggan > harga umum, tanpa cadangan profile router
    const priceOfC = (c) => {
      const rg = String(c.region && c.region !== 'Tanpa wilayah' ? c.region : '').trim().toLowerCase();
      if (pm) { const rp = rg && pm.regions && pm.regions[rg]; if (rp && rp[c.profile] > 0) return rp[c.profile]; if (pm.general && pm.general[c.profile] > 0) return pm.general[c.profile]; }
      return 0;
    };
    const areas = (ar.data || []).map((a) => a.name);
    // Gateway WhatsApp siap dipakai: vendor WhatsApp External API (event tagihan) atau gateway wilayah lama.
    const waSt = ws && ws.ok ? ws : {};
    // Server sudah menyaring gateway wilayah sesuai hak akses akun; daftar wilayah lama (I.regions) jadi cadangan.
    const regionReady = Array.isArray(waSt.regions) ? waSt.regions
      : (I.regions || []).filter((r) => r.wa && r.wa.apiUrl && r.wa.enabled !== false).map((r) => r.name);
    const waVendors = Array.isArray(waSt.vendors) ? waSt.vendors : [];
    const waReady = [...regionReady.map((n) => 'wilayah ' + n), ...waVendors.map((v) => 'vendor ' + v.name + (v.label ? ' (' + v.label + ')' : ''))];
    const waTotal = (I.regions || []).length;
    const now = new Date(); const years = [now.getFullYear() - 1, now.getFullYear(), now.getFullYear() + 1];
    const G = { mode: 'all', picked: new Set(), q: '', region: '', area: '', descEdited: false };
    const m = modal('Generate Invoice', `<div class="iv-gen">
      <div class="iv-gen-l">
        <div class="ui-seg" id="ivGMode"><button type="button" data-m="all" class="on">Semua Pelanggan</button><button type="button" data-m="selected">Pelanggan Tertentu</button></div>
        <p class="mod-note" id="ivGModeHint">Generate untuk semua pelanggan aktif.</p>
        <label class="mod-lbl">Jenis invoice<select id="ivGType">${TYPES.map((t) => `<option>${t}</option>`).join('')}</select><small class="mod-note" id="ivGTypeHint">Hanya jenis "Perpanjangan" yang tersedia untuk semua pelanggan. Pilih "Pelanggan Tertentu" untuk opsi lainnya.</small></label>
        <label class="mod-lbl" id="ivGAmtWrap" hidden>Jumlah tagihan (Rp)<input type="text" id="ivGAmt" inputmode="numeric" placeholder="150000" autocomplete="off"/></label>
        <div class="iv-two"><label class="mod-lbl">Bulan<select id="ivGMonth">${MONTHS.map((x, i) => `<option value="${String(i + 1).padStart(2, '0')}" ${i === now.getMonth() ? 'selected' : ''}>${x}</option>`).join('')}</select></label>
        <label class="mod-lbl">Tahun<select id="ivGYear">${years.map((y) => `<option ${y === now.getFullYear() ? 'selected' : ''}>${y}</option>`).join('')}</select></label></div>
        <div class="ui-seg" id="ivGDue"><button type="button" data-d="default" class="on">Default Pelanggan</button><button type="button" data-d="custom">Tanggal Khusus</button></div>
        <p class="mod-note" id="ivGDueHint">Jatuh tempo mengikuti data pelanggan; bila belum ada, 7 hari dari hari ini.</p>
        <label class="mod-lbl" id="ivGDueWrap" hidden>Jatuh tempo<input type="date" id="ivGDueDate" value="${todayIso()}"/></label>
        <label class="mod-lbl">Deskripsi tagihan<input type="text" id="ivGDesc" maxlength="200" autocomplete="off"/><small class="mod-note">Otomatis mengikuti perubahan periode.</small></label>
        <label class="pk-sw"><input type="checkbox" id="ivGBc" ${waReady.length ? 'checked' : 'disabled'}/><i></i>Broadcast tagihan via WhatsApp</label>
        <small class="mod-note" id="ivGBcHint">${waReady.length ? `Tagihan akan dikirim lewat ${waReady.join(', ')}. Pelanggan tanpa nomor WhatsApp valid atau tanpa gateway dilewati.` : 'Gateway WhatsApp belum aktif. Atur vendor di Pengaturan › WhatsApp External API atau gateway di Pengaturan › Devices.'}</small>
        <div class="iv-prev"><b>Preview</b><div id="ivGPrev"></div></div>
      </div>
      <div class="iv-gen-r" id="ivGRight" hidden>
        <div class="iv-pick-bar"><label class="ui-in">${ic('search', 17)}<input type="search" id="ivGQ" placeholder="Cari nama, username, atau telepon" autocomplete="off"/></label>
          <select id="ivGRegion"><option value="">Semua wilayah</option>${[...new Set(customers.map((c) => c.region).filter(Boolean))].sort().map((r) => `<option>${esc(r)}</option>`).join('')}</select>
          <select id="ivGArea"><option value="">Semua daerah</option>${areas.map((r) => `<option>${esc(r)}</option>`).join('')}</select>
          <button type="button" class="btn-collapse" id="ivGAll">Pilih Semua</button></div>
        <div class="iv-pick-count mod-note" id="ivGCount"></div>
        <div class="iv-pick-list" id="ivGList"></div>
      </div></div><p class="mod-msg" id="ivGMsg"></p>`, [
      { text: 'Batal', onClick: (c) => c.close() },
      { text: 'Generate Invoice', primary: true, onClick: async (c) => {
        const type = $('#ivGType', c.ov).value; const period = $('#ivGYear', c.ov).value + '-' + $('#ivGMonth', c.ov).value;
        const msgEl = $('#ivGMsg', c.ov);
        if (!cu.ok) return setMsg(msgEl, false, cu.error || 'Hubungkan router dulu.');
        const body = { mode: G.mode, type, period, description: $('#ivGDesc', c.ov).value, dueMode: $('#ivGDue .on', c.ov).dataset.d, dueDate: $('#ivGDueDate', c.ov).value, broadcast: $('#ivGBc', c.ov).checked, amount: $('#ivGAmt', c.ov).value, usernames: [...G.picked] };
        const chosen = G.mode === 'all' ? customers : customers.filter((c) => G.picked.has(c.username));
        const billed = type === 'Perpanjangan' ? chosen.filter((c) => priceOfC(c) > 0) : chosen;
        const n = billed.length;
        if (!n) return setMsg(msgEl, false, G.mode === 'all'
          ? (customers.length ? 'Belum ada pelanggan dengan harga paket. Isi harga di menu Paket Internet dulu.' : 'Tidak ada pelanggan aktif.')
          : (type === 'Perpanjangan' ? 'Pelanggan terpilih belum punya harga paket.' : 'Pilih minimal satu pelanggan.'));
        if (!(await pulseConfirm(`Buat ${n} invoice ${type} periode ${perLabel(period)}${body.broadcast ? ' dan kirim WhatsApp ke pelanggan' : ''}?`, { title: 'Generate invoice', okLabel: 'Generate' }))) return;
        c.btn.disabled = true; c.btn.textContent = 'Membuat…';
        const d = await j('/api/invoices/generate', 'POST', body);
        c.btn.disabled = false; c.btn.textContent = 'Generate Invoice';
        if (!d.ok) return setMsg(msgEl, false, d.error);
        c.close();
        let t = d.created ? `${d.created} invoice dibuat (${d.firstCode}${d.created > 1 ? ' – ' + d.lastCode : ''}).` : 'Tidak ada invoice baru dibuat.';
        if (d.skippedDuplicate) t += ` ${d.skippedDuplicate} dilewati karena invoice periode ini sudah ada.`;
        if (d.skippedNoPrice) t += ` ${d.skippedNoPrice} dilewati karena paketnya belum diberi harga (${d.noPriceSample.join(', ')}${d.skippedNoPrice > d.noPriceSample.length ? ', …' : ''}).`;
        if (d.jobId) t += ' WhatsApp sedang dikirim di latar belakang.';
        I.status = ''; I.page = 1; setMsg($('#ivMsg'), d.created > 0, t); load(true);
      } },
    ], { wide: true });

    const q = (s) => $(s, m.ov);
    const periodStr = () => q('#ivGYear').value + '-' + q('#ivGMonth').value;
    const syncDesc = () => { if (!G.descEdited) q('#ivGDesc').value = `Biaya Langganan Internet Bulan ${perLabel(periodStr())}`; };
    function preview() {
      const type = q('#ivGType').value; let n, total;
      const amt = Math.round(Number(String(q('#ivGAmt').value).replace(/[^\d]/g, ''))) || 0;
      const chosen = G.mode === 'all' ? customers : customers.filter((c) => G.picked.has(c.username));
      if (type === 'Perpanjangan') { const ok = chosen.filter((c) => priceOfC(c) > 0); n = ok.length; total = ok.reduce((a, c) => a + priceOfC(c), 0); }
      else { n = chosen.length; total = amt * n; }
      const skip = chosen.length - n;
      const miss = {};
      if (skip) chosen.forEach((c) => { if (!(priceOfC(c) > 0)) { const k = `${c.profile || '-'}${c.region ? ' · ' + c.region : ''}`; miss[k] = (miss[k] || 0) + 1; } });
      const missTop = Object.entries(miss).sort((a, b) => b[1] - a[1]).slice(0, 6);
      const missTxt = skip ? `<div class="mod-note">${skip} pelanggan dilewati karena paket belum diberi harga: ${missTop.map(([k, v]) => `${esc(k)} (${v})`).join(', ')}${Object.keys(miss).length > missTop.length ? ', …' : ''}. Isi di <b>Paket Internet &gt; Katalog Paket &gt; edit paket &gt; isi harga wilayah</b>.</div>` : '';
      q('#ivGPrev').innerHTML = `<div>Jenis: <b>${esc(type)}</b> · Periode: <b>${esc(perLabel(periodStr()))}</b></div><div>Jumlah invoice: <b>${n}</b> · Perkiraan total: <b>${rp(total)}</b></div>${missTxt}<div class="mod-note">Kode invoice dibuat otomatis berurutan (berikutnya ${esc(I.d ? I.d.next : 'INV-0001')}).</div>`;
    }
    function filtered() {
      const s = G.q.trim().toLowerCase();
      return customers.filter((c) => (!G.region || c.region === G.region) && (!G.area || c.area === G.area) && (!s || [c.username, c.name, c.phone].some((v) => String(v || '').toLowerCase().includes(s))));
    }
    function list() {
      const f = filtered();
      q('#ivGList').innerHTML = f.length ? f.slice(0, 200).map((c) => `<label class="iv-pick${G.picked.has(c.username) ? ' on' : ''}"><input type="checkbox" data-u="${esc(c.username)}" ${G.picked.has(c.username) ? 'checked' : ''}/><span><b>${esc(c.name || c.username)}</b><small>${esc(c.username)}</small><em>${esc(c.profile)}${c.area ? ' · ' + esc(c.area) : ''}${c.region ? ' · ' + esc(c.region) : ''}</em></span></label>`).join('') : `<p class="mod-note">${cu.ok ? 'Tidak ada pelanggan yang cocok.' : esc(cu.error || 'Router belum terhubung.')}</p>`;
      q('#ivGCount').textContent = `${G.picked.size} dipilih · menampilkan ${Math.min(f.length, 200)} dari ${f.length} pelanggan`;
      const allOn = f.length && f.every((c) => G.picked.has(c.username)); q('#ivGAll').textContent = allOn ? 'Batal Pilih' : 'Pilih Semua';
      preview();
    }
    function applyMode() {
      $$('#ivGMode button', m.ov).forEach((b) => b.classList.toggle('on', b.dataset.m === G.mode));
      const dlg = $('.mod-dialog', m.ov); if (dlg) dlg.classList.toggle('iv-narrow', G.mode !== 'selected');
      q('#ivGRight').hidden = G.mode !== 'selected';
      q('#ivGModeHint').textContent = G.mode === 'all' ? 'Generate untuk semua pelanggan aktif.' : 'Pilih pelanggan secara spesifik di sebelah kanan.';
      const t = q('#ivGType');
      if (G.mode === 'all') t.value = 'Perpanjangan';
      [...t.options].forEach((o) => { o.disabled = G.mode === 'all' && o.value !== 'Perpanjangan'; });
      q('#ivGTypeHint').hidden = G.mode !== 'all';
      q('#ivGAmtWrap').hidden = t.value === 'Perpanjangan';
      list();
    }
    q('#ivGMode').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) { G.mode = b.dataset.m; applyMode(); } });
    q('#ivGType').addEventListener('change', () => { q('#ivGAmtWrap').hidden = q('#ivGType').value === 'Perpanjangan'; preview(); });
    q('#ivGAmt').addEventListener('input', preview);
    ['#ivGMonth', '#ivGYear'].forEach((s) => q(s).addEventListener('change', () => { syncDesc(); preview(); }));
    q('#ivGDesc').addEventListener('input', () => { G.descEdited = true; });
    q('#ivGDue').addEventListener('click', (e) => { const b = e.target.closest('button'); if (!b) return; $$('#ivGDue button', m.ov).forEach((x) => x.classList.toggle('on', x === b)); q('#ivGDueWrap').hidden = b.dataset.d !== 'custom'; q('#ivGDueHint').hidden = b.dataset.d === 'custom'; });
    let st; q('#ivGQ').addEventListener('input', (e) => { clearTimeout(st); st = setTimeout(() => { G.q = e.target.value; list(); }, 150); });
    q('#ivGRegion').addEventListener('change', (e) => { G.region = e.target.value; list(); });
    q('#ivGArea').addEventListener('change', (e) => { G.area = e.target.value; list(); });
    q('#ivGAll').addEventListener('click', () => { const f = filtered(); const allOn = f.every((c) => G.picked.has(c.username)); f.forEach((c) => (allOn ? G.picked.delete(c.username) : G.picked.add(c.username))); list(); });
    q('#ivGList').addEventListener('change', (e) => { const u = e.target.dataset.u; if (!u) return; if (e.target.checked) G.picked.add(u); else G.picked.delete(u); e.target.closest('.iv-pick').classList.toggle('on', e.target.checked); list(); });
    if (!cu.ok) setMsg(q('#ivGMsg'), false, cu.error || 'Router belum terhubung: daftar pelanggan tidak tersedia.');
    syncDesc(); applyMode();
  }

  // ---------- init ----------
  function init() {
    if (!$('#panel-account') || !$('nav.tabs')) return;
    addTab('invoice', 'Invoice', `
      <div class="fn-top"><div class="iv-stats"><h2 class="iv-h">Semua Tagihan</h2><span id="ivStats" class="iv-stats-in"></span></div>
        <div class="fn-btns"><button type="button" class="btn-collapse" id="ivSettings" data-iv-settings hidden>Pengaturan Kode</button><button type="button" class="btn-collapse" id="ivUnpaid">${ic('alert', 16)}Belum Bayar</button><button type="button" class="pk-add" id="ivGen">${ic('plus', 18)}Generate Tagihan</button></div></div>
      <p class="mod-msg" id="ivMsg"></p>
      <div class="iv-filters"><label class="ui-in">${ic('search', 17)}<input type="search" id="ivQ" placeholder="Cari kode, nama, username, telepon" autocomplete="off"/></label>
        <select id="ivStatus"></select><select id="ivMonth"></select><select id="ivYear"></select><select id="ivRegion"></select><select id="ivAgent"></select>
        <button type="button" class="btn-collapse" id="ivReset">Reset Filter</button></div>
      <div class="table-wrap"><table class="table-stack"><thead><tr><th>ID Invoice</th><th>Pelanggan</th><th>Jumlah</th><th>Paket</th><th>Metode</th><th>Status</th><th>Jatuh Tempo Periode / Paid / Acc By</th><th>Aksi</th></tr></thead><tbody id="ivTable"></tbody></table></div>
      <div class="iv-pager" id="ivPager"></div>`, () => load());
    $('#ivGen').onclick = () => generateModal();
    $('#ivUnpaid').onclick = () => { I.status = 'pending'; I.page = 1; load(true); };
    $('#ivSettings').onclick = () => I.d && settingsModal();
    let st; $('#ivQ').addEventListener('input', (e) => { clearTimeout(st); st = setTimeout(() => { I.q = e.target.value.trim(); I.page = 1; load(true); }, 300); });
    [['#ivStatus', 'status'], ['#ivMonth', 'month'], ['#ivYear', 'year'], ['#ivRegion', 'region'], ['#ivAgent', 'agent']].forEach(([s, k]) => $(s).addEventListener('change', (e) => { I[k] = e.target.value; I.page = 1; load(true); }));
    $('#ivReset').onclick = () => { Object.assign(I, { q: '', status: '', month: '', year: '', region: '', agent: '', page: 1 }); $('#ivQ').value = ''; $$('.iv-filters select').forEach((x) => { x.dataset.sig = ''; }); load(true); };
    $('#ivPager').addEventListener('click', (e) => { const b = e.target.closest('[data-pg]'); if (!b || b.disabled) return; I.page = +b.dataset.pg; load(true); });
    $('#ivTable').addEventListener('click', (e) => {
      const b = e.target.closest('[data-iv]'); if (!b) return;
      const inv = byId(b.dataset.id); if (!inv) return;
      if (b.dataset.iv === 'pay') payModal(inv); else if (b.dataset.iv === 'online') onlinePayModal(inv); else if (b.dataset.iv === 'expire') expireInvoice(inv);
      else if (b.dataset.iv === 'remind') remind(inv, b); else if (b.dataset.iv === 'detail') detailModal(inv);
    });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();
