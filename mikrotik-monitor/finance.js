// Modul Keuangan Pulse (v4.9): pembayaran (penuh/cicilan), refund, pengeluaran, Reseller & Biller (komisi + setoran),
// laporan tunggakan (aging), rekap bulanan (CSV / cetak PDF), kuitansi + kirim WhatsApp.
// Data utama di data/finance.json (skema lama tidak diubah, jadi aman dipakai bersama invoice.js).
// Data baru (refund, nomor kuitansi, status kirim WA) di data/finance-ext.json.
// Hanya admin (operator tidak ada di daftar izin server.js).
// Admin yang dibatasi wilayah hanya melihat pembayaran/agen di wilayahnya.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

module.exports = function setup(ctx) {
  const { app, requireAuth, regionAllowed, dataDir, audit, hooks } = ctx;
  // Opsional (diberikan server.js): dipakai untuk laporan tunggakan & kirim kuitansi WhatsApp
  const { visibleRouters, fetchCustomersTemp, waSendRaw, normPhone, waConfigFor } = ctx;
  const mapLimit = ctx.mapWithConcurrency || (async (items, _n, fn) => Promise.all(items.map(fn)));

  const FILE = path.join(dataDir, 'finance.json');
  const EXT = path.join(dataDir, 'finance-ext.json');
  const DUE = path.join(dataDir, 'due.json');

  const empty = () => ({ payments: [], expenses: [], agents: [], assign: {}, settlements: [] });
  const load = () => { try { return { ...empty(), ...JSON.parse(fs.readFileSync(FILE, 'utf8')) }; } catch (e) { return empty(); } };
  const save = (d) => { fs.mkdirSync(dataDir, { recursive: true }); fs.writeFileSync(FILE, JSON.stringify(d, null, 2)); };
  const emptyExt = () => ({ refunds: [], receipts: {}, seq: 0 });
  const loadExt = () => { try { return { ...emptyExt(), ...JSON.parse(fs.readFileSync(EXT, 'utf8')) }; } catch (e) { return emptyExt(); } };
  const saveExt = (x) => { fs.mkdirSync(dataDir, { recursive: true }); fs.writeFileSync(EXT, JSON.stringify(x, null, 2)); };
  const readJson = (name, def) => { try { return JSON.parse(fs.readFileSync(path.join(dataDir, name), 'utf8')); } catch (e) { return def; } };
  const readDue = () => readJson('due.json', {});
  const writeDue = (v) => { fs.mkdirSync(dataDir, { recursive: true }); fs.writeFileSync(DUE, JSON.stringify(v, null, 2)); };

  const fail = (res, e, code = 400) => res.status(code).json({ ok: false, error: (e && e.message) || String(e) });
  const uid = () => crypto.randomUUID();
  const isScoped = (u) => u.role !== 'admin' || (u.regions || []).length > 0;
  const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
  const PERIOD_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
  const money = (v) => { if (v === undefined || v === null || v === '') return NaN; let s = String(v).replace(/rp|\s/gi, ''); if (/^\d{1,3}(\.\d{3})+(,\d+)?$/.test(s)) s = s.replace(/\./g, '').replace(',', '.'); else s = s.replace(',', '.'); if (!/^\d+(\.\d+)?$/.test(s)) return NaN; return Math.round(Number(s)); };
  const today = () => new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 10); // WIB (sama dengan invoice/appsettings)
  const curPeriod = () => today().slice(0, 7);
  const rp = (n) => 'Rp' + (Number(n) || 0).toLocaleString('id-ID');
  const sum = (arr, k) => arr.reduce((a, x) => a + (x[k] || 0), 0);
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  // cegah formula injection di Excel
  const cell = (x) => { let s = String(x == null ? '' : x); if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; return '"' + s.replace(/"/g, '""') + '"'; };
  const csv = (rows) => '\ufeff' + rows.map((r) => r.map(cell).join(',')).join('\r\n');
  const shiftMonth = (iso, delta) => {
    const [y, m, d] = iso.split('-').map(Number);
    const t = new Date(Date.UTC(y, m - 1 + delta, 1));
    const last = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate();
    t.setUTCDate(Math.min(d, last));
    return t.toISOString().slice(0, 10);
  };
  const addMonth = (iso) => shiftMonth(iso, 1);
  const dayDiff = (a, b) => Math.round((Date.parse(a + 'T00:00:00Z') - Date.parse(b + 'T00:00:00Z')) / 86400000); // a - b (hari)
  const monthsBack = (n) => {
    const out = []; const now = new Date(Date.now() + 7 * 3600e3); // bulan berjalan menurut WIB
    for (let i = n - 1; i >= 0; i--) { const x = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1)); out.push(x.toISOString().slice(0, 7)); }
    return out;
  };

  const commissionOf = (agent, amount) => {
    if (!agent) return 0;
    const v = Number(agent.commissionValue) || 0;
    return Math.min(amount, Math.round(agent.commissionType === 'flat' ? v : (amount * v) / 100));
  };

  // ---------- Terbilang (untuk kuitansi) ----------
  const SATUAN = ['', 'satu', 'dua', 'tiga', 'empat', 'lima', 'enam', 'tujuh', 'delapan', 'sembilan', 'sepuluh', 'sebelas'];
  function terbilang(n) {
    n = Math.floor(Math.abs(Number(n) || 0));
    if (n < 12) return SATUAN[n];
    if (n < 20) return terbilang(n - 10) + ' belas';
    if (n < 100) return terbilang(Math.floor(n / 10)) + ' puluh' + (n % 10 ? ' ' + terbilang(n % 10) : '');
    if (n < 200) return 'seratus' + (n - 100 ? ' ' + terbilang(n - 100) : '');
    if (n < 1000) return terbilang(Math.floor(n / 100)) + ' ratus' + (n % 100 ? ' ' + terbilang(n % 100) : '');
    if (n < 2000) return 'seribu' + (n - 1000 ? ' ' + terbilang(n - 1000) : '');
    if (n < 1e6) return terbilang(Math.floor(n / 1000)) + ' ribu' + (n % 1000 ? ' ' + terbilang(n % 1000) : '');
    if (n < 1e9) return terbilang(Math.floor(n / 1e6)) + ' juta' + (n % 1e6 ? ' ' + terbilang(n % 1e6) : '');
    if (n < 1e12) return terbilang(Math.floor(n / 1e9)) + ' miliar' + (n % 1e9 ? ' ' + terbilang(n % 1e9) : '');
    return String(n);
  }
  const terbilangRp = (n) => { const t = terbilang(n) || 'nol'; return t.charAt(0).toUpperCase() + t.slice(1) + ' rupiah'; };

  // ---------- Data yang boleh dilihat akun ini ----------
  function visible(req, d, ext) {
    const scoped = isScoped(req.user);
    const payments = d.payments.filter((p) => !scoped || regionAllowed(req.user, p.region));
    const payIds = new Set(payments.map((p) => p.id));
    const agents = d.agents.filter((a) => !scoped || (a.region && regionAllowed(req.user, a.region))); // agen tanpa wilayah = milik pusat
    const ids = new Set(agents.map((a) => a.id));
    return {
      scoped, payments, agents,
      refunds: (ext.refunds || []).filter((r) => payIds.has(r.paymentId)),
      settlements: d.settlements.filter((s) => ids.has(s.agentId)),
      expenses: scoped ? d.expenses.filter((e) => e.region && regionAllowed(req.user, e.region)) : d.expenses, // pengeluaran per wilayah (tenant)
      assign: Object.fromEntries(Object.entries(d.assign).filter(([, id]) => ids.has(id))),
    };
  }

  // ---------- Grup tagihan: satu pelanggan + satu periode + satu wilayah (cicilan = beberapa pembayaran dalam grup yang sama) ----------
  const gkey = (p) => `${p.username}|${p.period}|${String(p.region || '').toLowerCase()}`;
  function buildGroups(payments, refunds) {
    const refBy = {};
    refunds.forEach((r) => { refBy[r.paymentId] = (refBy[r.paymentId] || 0) + r.amount; });
    const g = new Map();
    payments.forEach((p) => {
      const k = gkey(p); let x = g.get(k);
      if (!x) { x = { key: k, username: p.username, name: p.name, period: p.period, region: p.region, profile: p.profile, billed: 0, paid: 0, refunded: 0, ids: [] }; g.set(k, x); }
      x.billed = Math.max(x.billed, p.billAmount || p.amount); // pembayaran lama (tanpa billAmount) dianggap lunas
      x.paid += p.amount; x.refunded += refBy[p.id] || 0; x.ids.push(p.id);
    });
    g.forEach((x) => {
      x.net = x.paid - x.refunded;
      x.remaining = Math.max(0, x.billed - x.net);
      x.status = x.net <= 0 ? 'refunded' : x.remaining > 0 ? 'partial' : 'paid';
    });
    return g;
  }

  function reopenInvoice(p) { // pembayaran berasal dari invoice -> invoicenya kembali belum lunas
    if (!p.invoiceId) return;
    try {
      const f = path.join(dataDir, 'invoices.json'); const iv = JSON.parse(fs.readFileSync(f, 'utf8'));
      const x = (iv.items || []).find((i) => i.id === p.invoiceId);
      if (x && x.status === 'paid') { x.status = 'pending'; delete x.paidAt; delete x.paidAtIso; delete x.method; delete x.paymentId; delete x.paidBy; fs.writeFileSync(f, JSON.stringify(iv, null, 2)); }
    } catch (e) { /* invoice tidak ada: abaikan */ }
  }
  // Kebalikan reopenInvoice: bila refund dibatalkan dan pembayaran kembali menutup penuh tagihan, invoice kembali lunas.
  function restoreInvoicePaid(p, d, ext) {
    if (!p || !p.invoiceId) return;
    try {
      const grp = buildGroups(d.payments, ext.refunds).get(gkey(p));
      if (!grp || grp.remaining > 0) return;
      const f = path.join(dataDir, 'invoices.json'); const iv = JSON.parse(fs.readFileSync(f, 'utf8'));
      const x = (iv.items || []).find((i) => i.id === p.invoiceId);
      if (!x || x.status === 'paid') return;
      x.status = 'paid'; x.paidAt = p.date; x.paidAtIso = p.createdAt || new Date().toISOString();
      x.method = p.method; x.paymentId = p.id; x.paidBy = p.by;
      if (p.newDue) x.newDue = p.newDue;
      fs.writeFileSync(f, JSON.stringify(iv, null, 2));
    } catch (e) { /* invoice tidak ada: abaikan */ }
  }

  // ---------- Kuitansi ----------
  function receiptNo(ext, p) { // nomor dibuat sekali, lalu tetap
    let r = ext.receipts[p.id];
    if (!r) {
      ext.seq = (ext.seq || 0) + 1;
      r = ext.receipts[p.id] = { no: `KW-${(p.date || today()).replace(/-/g, '').slice(0, 6)}-${String(ext.seq).padStart(5, '0')}` };
    }
    return r;
  }
  function companyOf(region) { // data kop: perusahaan global, ditimpa override wilayah bila ada (data/app-settings.json)
    const s = readJson('app-settings.json', {});
    const base = s.company || {};
    const rg = s.regions && Object.entries(s.regions).find(([k]) => k.toLowerCase() === String(region || '').toLowerCase());
    const over = (rg && rg[1] && rg[1].company) || {};
    const pick = (k) => (over[k] != null && over[k] !== '' ? over[k] : base[k]) || '';
    let logo = '';
    try { const eff = hooks && hooks.company ? hooks.company(region) : null; if (eff && eff.logo) logo = eff.logo; } catch (e) { /* abaikan */ }
    return { name: pick('name') || (s.app && s.app.name) || 'Pulse', address: pick('address'), phone: pick('phone'), email: pick('email'), website: pick('website'), logo };
  }
  function receiptText(p, grp, no) {
    const co = companyOf(p.region);
    const lines = [
      `*KUITANSI PEMBAYARAN*`, co.name, '',
      `No: ${no}`, `Tanggal: ${p.date}`,
      `Pelanggan: ${p.name || p.username} (${p.username})`,
      p.profile ? `Paket: ${p.profile}` : null,
      `Periode: ${p.period}`,
      `Jumlah dibayar: ${rp(p.amount)}`,
      `Metode: ${p.method || '-'}`,
    ].filter((x) => x !== null);
    if (grp && grp.remaining > 0) lines.push('', `Status: CICILAN (terbayar ${rp(grp.net)} dari ${rp(grp.billed)})`, `Sisa tagihan: ${rp(grp.remaining)}`);
    else lines.push('', 'Status: LUNAS');
    if (p.newDue) lines.push(`Jatuh tempo berikutnya: ${p.newDue}`);
    lines.push('', 'Terima kasih atas pembayaran Anda.');
    return lines.join('\n');
  }
  function receiptHtml(p, grp, no, refunds) {
    const co = companyOf(p.region);
    const refd = refunds.reduce((a, r) => a + r.amount, 0);
    const status = grp && grp.status === 'refunded' ? 'DIREFUND' : grp && grp.remaining > 0 ? 'CICILAN' : 'LUNAS';
    const tone = status === 'LUNAS' ? { color: '#15803d', bg: '#dcfce7', rgb: '22,163,74' } : status === 'CICILAN' ? { color: '#b45309', bg: '#fef3c7', rgb: '217,119,6' } : { color: '#475569', bg: '#e2e8f0', rgb: '100,116,139' };
    const totals = [];
    if (grp) totals.push(['Total tagihan periode', rp(grp.billed)], ['Terbayar (setelah refund)', rp(grp.net)], ['Sisa tagihan', rp(grp.remaining)]);
    if (refd > 0) totals.push(['Refund atas pembayaran ini', rp(refd)]);
    totals.push(['Jumlah Dibayar', rp(p.amount), 'strong']);
    const contact = [co.phone, co.email, co.website].filter(Boolean).join(' | ');
    const data = {
      format: 'a4', company: co, title: 'KUITANSI PEMBAYARAN', subtitle: 'No. ' + no,
      watermark: status, watermarkColor: tone.rgb, badge: { text: status, color: tone.color, bg: tone.bg },
      metaRight: ['Tanggal: ' + p.date].concat(p.newDue ? ['Jatuh tempo berikutnya: ' + p.newDue] : []),
      sections: [
        { title: 'Informasi Kuitansi', rows: [['No. Kuitansi', no], ['Tanggal', p.date], ['Metode', p.method || '-']] },
        { title: 'Informasi Pelanggan', rows: [['Diterima dari', `${p.name || p.username} (${p.username})`], ['Paket', p.profile || ''], ['Periode', p.period || ''], ['Wilayah', p.region || ''], ['Catatan', p.note || '']] },
      ],
      table: { head: ['DESKRIPSI', 'JUMLAH'], rows: [[`Pembayaran ${p.period || ''}`.trim(), rp(p.amount)]] },
      totals: totals,
      notes: [{ title: 'Terbilang', text: terbilangRp(p.amount), tone: 'gray' }],
      footer: 'Terima kasih atas pembayaran Anda.' + (contact ? '\n' + contact : ''),
    };
    const json = JSON.stringify(data).replace(/</g, '\\u003c');
    const fname = ('Kuitansi_' + no).replace(/[^\w.-]+/g, '_');
    return `<!doctype html><html lang="id"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Kuitansi ${esc(no)}</title>
<style>*{box-sizing:border-box}html,body{margin:0;padding:0}body{background:#e2e8f0;font-family:'Segoe UI',Arial,sans-serif;color:#0f172a}
.bar{position:fixed;top:10px;right:12px;display:flex;gap:8px;z-index:9}.bar button{padding:8px 15px;font:600 13px 'Segoe UI',Arial,sans-serif;border:1px solid #cbd5e1;border-radius:8px;background:#fff;cursor:pointer;box-shadow:0 2px 8px rgba(15,23,42,.12)}
.wrap{margin:16px auto;width:210mm;max-width:100%;background:#fff;box-shadow:0 4px 24px rgba(15,23,42,.18)}.wrap canvas{display:block;width:100%;height:auto}
@media print{@page{size:A4;margin:0}body{background:#fff}.bar{display:none}.wrap{margin:0;box-shadow:none;width:210mm;max-width:none}}</style></head><body>
<div class="bar"><button type="button" id="pfPrint">Cetak / Simpan PDF</button><button type="button" id="pfDl">Unduh PNG</button></div>
<div class="wrap"><canvas id="pf"></canvas></div>
<p style="max-width:210mm;margin:10px auto 24px;padding:0 12px;font-size:12px;color:#64748b;text-align:center">Bukti pembayaran berupa gambar (PNG) sehingga tidak dapat diedit.</p>
<script src="/js/keuangan/proof.js"><\/script>
<script>(function(){var cv=document.getElementById('pf');PulseProof.paint(cv,${json}).then(function(r){document.getElementById('pfPrint').onclick=function(){window.print()};document.getElementById('pfDl').onclick=function(){var a=document.createElement('a');a.href=r.dataUrl;a.download=${JSON.stringify(fname + '.png')};document.body.appendChild(a);a.click();a.remove()};});})()<\/script></body></html>`;
  }

  async function findPhone(req, p) {
    if (p.phone) return p.phone;
    if (!visibleRouters || !fetchCustomersTemp) return '';
    const list = visibleRouters(req);
    const hits = await mapLimit(list, 3, async (r) => { try { return await fetchCustomersTemp(r); } catch (e) { return []; } });
    for (const arr of hits) {
      const c = (arr || []).find((x) => x.username === p.username && (!p.region || String(x.region || '').toLowerCase() === String(p.region).toLowerCase()) && x.phone);
      if (c) return c.phone;
    }
    return '';
  }
  // Kirim kuitansi via WhatsApp. Mengembalikan {sent, error?}; tidak pernah melempar (dipakai juga saat auto-kirim).
  async function sendReceipt(req, p, phoneIn) {
    try {
      if (!waSendRaw || !waConfigFor || !normPhone) return { sent: false, error: 'WhatsApp belum terhubung ke modul keuangan.' };
      const phone = normPhone(phoneIn || (await findPhone(req, p)));
      if (!/^628\d{7,12}$/.test(phone)) return { sent: false, error: 'Nomor WhatsApp pelanggan tidak ada/tidak valid.' };
      const cfg = waConfigFor(p.region);
      if (!cfg || !cfg.apiUrl) return { sent: false, error: 'Gateway WhatsApp belum diatur untuk wilayah ini.' };
      const d = load(); const ext = loadExt();
      const grp = buildGroups(d.payments, ext.refunds).get(gkey(p));
      const r = receiptNo(ext, p);
      await waSendRaw({ ...cfg, target: phone }, receiptText(p, grp, r.no));
      r.sentAt = new Date().toISOString(); r.sentTo = phone; delete r.error; saveExt(ext);
      return { sent: true, no: r.no, to: phone };
    } catch (e) {
      return { sent: false, error: (e && e.message) || String(e) };
    }
  }

  // Hook dipakai modul billing (gateway / bukti transfer / rekonsiliasi / bayar invoice)
  // supaya kuitansi WA otomatis bisa dikirim tanpa sesi browser admin.
  if (hooks) hooks.sendReceiptByPayment = async (paymentId, phoneIn) => {
    try {
      const d = load();
      const p = (d.payments || []).find((x) => x.id === paymentId);
      if (!p) return { sent: false, error: 'Pembayaran tidak ditemukan untuk kuitansi.' };
      const sysReq = { user: { username: 'sistem', role: 'admin', regions: [] }, session: {} };
      return await sendReceipt(sysReq, p, phoneIn || p.phone || '');
    } catch (e) { return { sent: false, error: (e && e.message) || String(e) }; }
  };

  // ---------- Ringkasan keuangan periode ----------
  app.get('/api/finance', requireAuth, (req, res) => {
    const period = PERIOD_RE.test(req.query.period || '') ? req.query.period : curPeriod();
    const ext = loadExt();
    const v = visible(req, load(), ext);
    const groups = buildGroups(v.payments, v.refunds);
    const inPeriod = (x) => (x.date || '').slice(0, 7) === period;
    const refBy = {}; v.refunds.forEach((r) => { refBy[r.paymentId] = (refBy[r.paymentId] || 0) + r.amount; });
    const pay = v.payments.filter((p) => p.period === period).sort((a, b) => (b.date + b.createdAt).localeCompare(a.date + a.createdAt))
      .map((p) => { const g = groups.get(gkey(p)); return { ...p, refunded: refBy[p.id] || 0, groupStatus: g.status, billed: g.billed, remaining: g.remaining, receiptNo: (ext.receipts[p.id] || {}).no || '', receiptSentAt: (ext.receipts[p.id] || {}).sentAt || '' }; });
    const exp = v.expenses.filter(inPeriod).sort((a, b) => b.date.localeCompare(a.date));
    const refP = v.refunds.filter(inPeriod).sort((a, b) => b.date.localeCompare(a.date));

    const agents = v.agents.map((a) => {
      const mine = v.payments.filter((p) => p.agentId === a.id);
      const mineIds = new Set(mine.map((p) => p.id));
      const myRef = v.refunds.filter((r) => mineIds.has(r.paymentId));
      const collected = sum(mine, 'amount') - sum(myRef, 'amount');
      const commission = sum(mine, 'commission') - sum(myRef, 'commissionReversed');
      const settled = sum(v.settlements.filter((s) => s.agentId === a.id), 'amount');
      const inP = mine.filter((p) => p.period === period);
      return {
        ...a, customers: Object.values(v.assign).filter((id) => id === a.id).length,
        collected, commission, settled, owed: collected - commission - settled,
        collectedPeriod: sum(inP, 'amount'), commissionPeriod: sum(inP, 'commission'), countPeriod: inP.length,
      };
    });

    const trend = monthsBack(6).map((m) => {
      const rm = v.refunds.filter((r) => (r.date || '').slice(0, 7) === m);
      return {
        period: m,
        income: sum(v.payments.filter((p) => p.period === m), 'amount'),
        refund: sum(rm, 'amount'),
        commission: sum(v.payments.filter((p) => p.period === m), 'commission') - sum(rm, 'commissionReversed'),
        expense: sum(v.expenses.filter((e) => (e.date || '').slice(0, 7) === m), 'amount'),
      };
    });

    const income = sum(pay, 'amount'), refund = sum(refP, 'amount');
    const commission = sum(pay, 'commission') - sum(refP, 'commissionReversed'), expense = sum(exp, 'amount');
    const byMethod = {}; pay.forEach((p) => { byMethod[p.method || '-'] = (byMethod[p.method || '-'] || 0) + p.amount; });
    const byCat = {}; exp.forEach((e) => { byCat[e.category || '-'] = (byCat[e.category || '-'] || 0) + e.amount; });
    const byRegion = {}; pay.forEach((p) => { byRegion[p.region || '-'] = (byRegion[p.region || '-'] || 0) + p.amount; });
    const partialCount = new Set(pay.filter((p) => p.groupStatus === 'partial').map(gkey)).size;

    res.json({
      ok: true, period, scoped: v.scoped,
      // income = pembayaran kotor, refund dikurangkan di net
      summary: { income, refund, commission, expense, net: income - refund - commission - expense, count: pay.length, partialCount },
      payments: pay, refunds: refP, expenses: exp, agents, assign: v.assign, trend, byMethod, byCat, byRegion,
      paidUsers: [...new Set(pay.filter((p) => p.groupStatus === 'paid').map((p) => p.username))], // hanya yang lunas
    });
  });

  // ---------- Pembayaran (penuh atau cicilan) ----------
  // Body: username, amount, [billAmount = total tagihan periode; bila > amount maka ini cicilan], date, period, region, profile, method, note,
  //       agentId, extend (perpanjang jatuh tempo, baru berlaku saat tagihan lunas), phone, sendReceipt (true/false)
  app.post('/api/finance/payments', requireAuth, async (req, res) => {
    const b = req.body || {};
    const username = String(b.username || '').trim();
    if (!username) return fail(res, 'Username pelanggan wajib diisi.');
    const amount = money(b.amount);
    if (!(amount > 0)) return fail(res, 'Jumlah pembayaran harus lebih dari 0.');
    const date = DATE_RE.test(b.date || '') ? b.date : today();
    const period = PERIOD_RE.test(b.period || '') ? b.period : date.slice(0, 7);
    const region = String(b.region || '').trim();
    if (isScoped(req.user) && !regionAllowed(req.user, region)) return fail(res, 'Wilayah di luar akses akun Anda.', 403);
    const d = load(); const ext = loadExt();
    const agent = b.agentId ? d.agents.find((a) => a.id === b.agentId) : null;
    if (b.agentId && !agent) return fail(res, 'Reseller/Biller tidak ditemukan.');
    if (agent && isScoped(req.user) && !regionAllowed(req.user, agent.region)) return fail(res, 'Reseller/Biller di luar wilayah akun Anda.', 403);

    // Pengecekan dobel hanya di dalam wilayah yang sama (username yang sama di wilayah lain bukan pelanggan yang sama).
    // Pembayaran berikutnya diizinkan bila grup periode itu masih cicilan (belum lunas).
    const probe = { username, period, region };
    const before = buildGroups(d.payments, ext.refunds).get(gkey(probe));
    let billed;
    if (before) {
      if (!b.force && before.remaining <= 0) return res.status(409).json({ ok: false, duplicate: true, error: `${username} sudah tercatat membayar periode ${period}.` });
      billed = before.billed;
      if (b.billAmount !== undefined && b.billAmount !== '' && !b.force) {
        const nb = money(b.billAmount);
        if (!(nb > 0)) return fail(res, 'Total tagihan tidak valid.');
        if (nb !== before.billed) return fail(res, `Total tagihan periode ini sudah ${rp(before.billed)}; tidak bisa diubah saat cicilan berjalan.`);
      }
      if (!b.force && amount > before.remaining) return fail(res, `Jumlah melebihi sisa tagihan (${rp(before.remaining)}).`);
    } else {
      billed = b.billAmount !== undefined && b.billAmount !== '' ? money(b.billAmount) : amount;
      if (!(billed > 0)) return fail(res, 'Total tagihan tidak valid.');
      if (amount > billed) return fail(res, `Jumlah bayar (${rp(amount)}) melebihi total tagihan (${rp(billed)}).`);
    }

    const p = {
      id: uid(), username, name: String(b.name || '').trim(), region, profile: String(b.profile || '').trim(),
      amount, billAmount: billed, installment: before ? before.ids.length + 1 : 1,
      date, period, method: String(b.method || 'Tunai').trim().slice(0, 30), note: String(b.note || '').trim().slice(0, 200),
      agentId: agent ? agent.id : '', commission: commissionOf(agent, amount), by: (req.user && req.user.username) || '', createdAt: new Date().toISOString(),
    };
    const ph = b.phone && normPhone ? normPhone(b.phone) : '';
    if (/^628\d{7,12}$/.test(ph)) p.phone = ph;
    d.payments.push(p);
    const after = buildGroups(d.payments, ext.refunds).get(gkey(p));
    // Perpanjang jatuh tempo hanya sekali, tepat saat tagihan menjadi lunas (cicilan belum memperpanjang)
    if (b.extend && after.remaining <= 0 && !(before && before.remaining <= 0)) {
      const due = readDue(); const cur = DATE_RE.test(due[username] || '') ? due[username] : '';
      due[username] = addMonth(cur && cur >= today() ? cur : today()); writeDue(due);
      p.newDue = due[username];
    }
    if (agent && d.assign[username] !== agent.id) d.assign[username] = agent.id;
    save(d);
    audit(req, 'Catat pembayaran', `${username} ${rp(amount)} (${period})` + (after.remaining > 0 ? ` cicilan, sisa ${rp(after.remaining)}` : '') + (agent ? ` via ${agent.name}` : ''));

    let receipt;
    const auto = b.sendReceipt === undefined ? process.env.FINANCE_AUTO_RECEIPT === 'true' : b.sendReceipt === true || b.sendReceipt === 'true';
    if (auto) receipt = await sendReceipt(req, p, ph);
    res.json({ ok: true, data: { ...p, groupStatus: after.status, remaining: after.remaining }, receipt });
  });
  app.delete('/api/finance/payments/:id', requireAuth, (req, res) => {
    const d = load(); const p = d.payments.find((x) => x.id === req.params.id);
    if (!p) return fail(res, 'Pembayaran tidak ditemukan.', 404);
    if (isScoped(req.user) && !regionAllowed(req.user, p.region)) return fail(res, 'Di luar wilayah akun Anda.', 403);
    d.payments = d.payments.filter((x) => x.id !== p.id); save(d);
    const ext = loadExt(); // refund & kuitansi milik pembayaran ini ikut dihapus
    ext.refunds = ext.refunds.filter((r) => r.paymentId !== p.id); delete ext.receipts[p.id]; saveExt(ext);
    reopenInvoice(p);
    audit(req, 'Hapus pembayaran', `${p.username} (${p.period})`);
    res.json({ ok: true });
  });

  // ---------- Refund ----------
  // Body: amount (kosong = seluruh sisa yang bisa direfund), reason (wajib), date, revertDue (mundurkan jatuh tempo bila cocok)
  app.post('/api/finance/payments/:id/refund', requireAuth, (req, res) => {
    const b = req.body || {};
    const d = load(); const ext = loadExt();
    const p = d.payments.find((x) => x.id === req.params.id);
    if (!p) return fail(res, 'Pembayaran tidak ditemukan.', 404);
    if (isScoped(req.user) && !regionAllowed(req.user, p.region)) return fail(res, 'Di luar wilayah akun Anda.', 403);
    const already = sum(ext.refunds.filter((r) => r.paymentId === p.id), 'amount');
    const left = p.amount - already;
    if (left <= 0) return fail(res, 'Pembayaran ini sudah direfund seluruhnya.');
    const amount = b.amount === undefined || b.amount === '' ? left : money(b.amount);
    if (!(amount > 0)) return fail(res, 'Jumlah refund harus lebih dari 0.');
    if (amount > left) return fail(res, `Jumlah refund melebihi sisa yang bisa direfund (${rp(left)}).`);
    const reason = String(b.reason || '').trim();
    if (!reason) return fail(res, 'Alasan refund wajib diisi.');
    const agent = p.agentId ? d.agents.find((a) => a.id === p.agentId) : null;
    // Komisi dibalik proporsional, tidak melebihi sisa komisi pembayaran ini
    const commLeft = (p.commission || 0) - sum(ext.refunds.filter((r) => r.paymentId === p.id), 'commissionReversed');
    const commissionReversed = agent || p.commission ? Math.min(commLeft, Math.round(((p.commission || 0) * amount) / p.amount)) : 0;
    const r = { id: uid(), paymentId: p.id, username: p.username, region: p.region, amount, commissionReversed, reason: reason.slice(0, 200), date: DATE_RE.test(b.date || '') ? b.date : today(), by: req.user.username, createdAt: new Date().toISOString() };
    ext.refunds.push(r);
    if (b.revertDue && p.newDue) { // mundurkan jatuh tempo 1 bulan hanya bila belum diubah setelah pembayaran ini
      const due = readDue();
      if (due[p.username] === p.newDue) { due[p.username] = shiftMonth(p.newDue, -1); writeDue(due); r.dueReverted = due[p.username]; }
    }
    saveExt(ext);
    if (amount === left) reopenInvoice(p);
    audit(req, 'Refund pembayaran', `${p.username} ${rp(amount)} (${p.period}) - ${r.reason}`);
    const g = buildGroups(d.payments, ext.refunds).get(gkey(p));
    res.json({ ok: true, data: r, group: { billed: g.billed, net: g.net, remaining: g.remaining, status: g.status } });
  });
  app.get('/api/finance/refunds', requireAuth, (req, res) => {
    const period = PERIOD_RE.test(req.query.period || '') ? req.query.period : curPeriod();
    const v = visible(req, load(), loadExt());
    res.json({ ok: true, period, data: v.refunds.filter((r) => (r.date || '').slice(0, 7) === period).sort((a, b) => b.date.localeCompare(a.date)) });
  });
  app.delete('/api/finance/refunds/:id', requireAuth, (req, res) => { // batalkan catatan refund (salah input)
    const ext = loadExt(); const r = ext.refunds.find((x) => x.id === req.params.id);
    if (!r) return fail(res, 'Refund tidak ditemukan.', 404);
    if (isScoped(req.user) && !regionAllowed(req.user, r.region)) return fail(res, 'Di luar wilayah akun Anda.', 403);
    ext.refunds = ext.refunds.filter((x) => x.id !== r.id); saveExt(ext);
    const d = load(); const pay = (d.payments || []).find((p) => p.id === r.paymentId);
    restoreInvoicePaid(pay, d, ext);
    audit(req, 'Batalkan refund', `${r.username} ${rp(r.amount)}`); res.json({ ok: true });
  });

  // ---------- Kuitansi ----------
  function loadPayment(req, res) {
    const d = load(); const p = d.payments.find((x) => x.id === req.params.id);
    if (!p) { fail(res, 'Pembayaran tidak ditemukan.', 404); return null; }
    if (isScoped(req.user) && !regionAllowed(req.user, p.region)) { fail(res, 'Di luar wilayah akun Anda.', 403); return null; }
    return { d, p };
  }
  app.get('/api/finance/payments/:id/receipt', requireAuth, (req, res) => { // halaman cetak (Ctrl+P / Simpan PDF)
    const x = loadPayment(req, res); if (!x) return;
    const ext = loadExt(); const r = receiptNo(ext, x.p); saveExt(ext);
    const grp = buildGroups(x.d.payments, ext.refunds).get(gkey(x.p));
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.send(receiptHtml(x.p, grp, r.no, ext.refunds.filter((f) => f.paymentId === x.p.id)));
  });
  app.get('/api/finance/payments/:id/receipt.json', requireAuth, (req, res) => {
    const x = loadPayment(req, res); if (!x) return;
    const ext = loadExt(); const r = receiptNo(ext, x.p); saveExt(ext);
    const grp = buildGroups(x.d.payments, ext.refunds).get(gkey(x.p));
    res.json({ ok: true, no: r.no, sentAt: r.sentAt || '', sentTo: r.sentTo || '', text: receiptText(x.p, grp, r.no), terbilang: terbilangRp(x.p.amount) });
  });
  app.post('/api/finance/payments/:id/receipt/send', requireAuth, async (req, res) => {
    const x = loadPayment(req, res); if (!x) return;
    const ext = loadExt(); const cur = ext.receipts[x.p.id];
    if (cur && cur.sentAt && Date.now() - Date.parse(cur.sentAt) < 30000) return fail(res, 'Kuitansi baru saja dikirim. Tunggu 30 detik sebelum kirim ulang.', 429);
    const out = await sendReceipt(req, x.p, req.body && req.body.phone);
    if (!out.sent) return fail(res, out.error, 502);
    audit(req, 'Kirim kuitansi WA', `${x.p.username} (${out.no})`);
    res.json({ ok: true, ...out });
  });

  // ---------- Laporan tunggakan & umur piutang (aging) ----------
  const BUCKETS = ['current', '1-7', '8-30', '31-60', '61-90', '>90'];
  const bucketOf = (days) => (days <= 0 ? 'current' : days <= 7 ? '1-7' : days <= 30 ? '8-30' : days <= 60 ? '31-60' : days <= 90 ? '61-90' : '>90');
  const priceLookup = () => {
    const pr = readJson('prices-region.json', {}), pg = readJson('prices.json', {});
    return (region, profile) => {
      const rg = Object.entries(pr).find(([k]) => k.toLowerCase() === String(region || '').toLowerCase());
      const v = rg && rg[1] && rg[1][profile] != null ? rg[1][profile] : pg[profile];
      return Number(v) || 0;
    };
  };

  async function buildAging(req, asOf) {
    const ext = loadExt(); const v = visible(req, load(), ext);
    const groups = buildGroups(v.payments, v.refunds);
    const due = readDue(); const expired = readJson('expired.json', {});
    const priceOf = priceLookup();
    const failedRouters = [];
    let customers = [];
    if (visibleRouters && fetchCustomersTemp) {
      const list = visibleRouters(req);
      const out = await mapLimit(list, 3, async (r) => {
        try { return { r, data: await fetchCustomersTemp(r) }; } catch (e) { failedRouters.push({ id: r.id, label: r.label, error: (e && e.message) || String(e) }); return { r, data: [] }; }
      });
      const seen = new Set();
      out.forEach(({ data }) => (data || []).forEach((c) => {
        const k = `${c.routerId}|${c.username}`; if (seen.has(k)) return; seen.add(k);
        if (!isScoped(req.user) || regionAllowed(req.user, c.region)) customers.push(c);
      }));
    }
    const agentName = Object.fromEntries(v.agents.map((a) => [a.id, a.name]));
    const ukey = (u, r) => `${u}|${String(r || '').toLowerCase()}`;
    // cicilan berjalan per pelanggan: sisa tagihan & uang yang sudah masuk
    const partial = new Map();
    groups.forEach((g) => {
      if (g.status !== 'partial') return;
      const k = ukey(g.username, g.region); const x = partial.get(k) || { remaining: 0, credit: 0, g };
      x.remaining += g.remaining; x.credit += g.net; partial.set(k, x);
    });

    const rows = []; const used = new Set();
    customers.forEach((c) => {
      const dd = DATE_RE.test(due[c.username] || '') ? due[c.username] : '';
      if (!dd) return;
      const days = dayDiff(asOf, dd);
      if (days <= 0) return;
      const k = ukey(c.username, c.region); const pt = partial.get(k);
      const months = Math.max(1, Math.ceil(days / 30));
      const price = priceOf(c.region, c.profile);
      const estimate = price * months, credit = pt ? pt.credit : 0;
      const outstanding = price ? Math.max(0, estimate - credit) : (pt ? pt.remaining : 0);
      if (pt) used.add(k);
      const aid = v.assign[c.username] || '';
      rows.push({ kind: 'overdue', username: c.username, name: c.name, region: c.region, profile: c.profile, phone: c.phone || '', router: c.router || '', due: dd, daysOver: days, months, price, estimate, credit, outstanding, bucket: bucketOf(days), priceMissing: !price, isolated: !!expired[c.username], agentId: aid, agentName: agentName[aid] || '' });
    });
    partial.forEach((pt, k) => { // cicilan yang belum jatuh tempo / pelanggan tidak terbaca router
      if (used.has(k)) return;
      const g = pt.g; const aid = v.assign[g.username] || '';
      const c = customers.find((x) => ukey(x.username, x.region) === k) || {};
      rows.push({ kind: 'installment', username: g.username, name: g.name || c.name || g.username, region: g.region, profile: g.profile || c.profile || '', phone: c.phone || '', router: c.router || '', due: due[g.username] || '', daysOver: 0, months: 0, price: 0, estimate: 0, credit: pt.credit, outstanding: pt.remaining, bucket: 'current', priceMissing: false, isolated: !!expired[g.username], agentId: aid, agentName: agentName[aid] || '' });
    });

    const q = String(req.query.q || '').toLowerCase().trim();
    const fRegion = String(req.query.region || '').toLowerCase();
    const filtered = rows.filter((r) =>
      (!req.query.bucket || r.bucket === req.query.bucket) && (!fRegion || String(r.region || '').toLowerCase() === fRegion) &&
      (!req.query.agentId || r.agentId === req.query.agentId) &&
      (!q || [r.username, r.name, r.phone].some((s) => String(s || '').toLowerCase().includes(q)))
    ).sort((a, b) => b.daysOver - a.daysOver || b.outstanding - a.outstanding);

    const buckets = Object.fromEntries(BUCKETS.map((b) => [b, { count: 0, amount: 0 }]));
    const byRegion = {}, byAgent = {};
    filtered.forEach((r) => {
      buckets[r.bucket].count++; buckets[r.bucket].amount += r.outstanding;
      const rg = r.region || '-'; (byRegion[rg] = byRegion[rg] || { count: 0, amount: 0 }); byRegion[rg].count++; byRegion[rg].amount += r.outstanding;
      const ag = r.agentName || '(tanpa agen)'; (byAgent[ag] = byAgent[ag] || { count: 0, amount: 0 }); byAgent[ag].count++; byAgent[ag].amount += r.outstanding;
    });
    return {
      asOf, rows: filtered, buckets, byRegion, byAgent, failedRouters, routersRead: !!(visibleRouters && fetchCustomersTemp),
      total: { count: filtered.length, amount: sum(filtered, 'outstanding') },
      note: 'Nilai tunggakan adalah ESTIMASI: harga paket x jumlah bulan lewat jatuh tempo, dikurangi cicilan yang sudah masuk. Paket tanpa harga ditandai priceMissing.',
    };
  }
  // dipakai modul pengingat (reminder.js) untuk nilai tunggakan nyata (cicilan sudah dikurangi)
  if (hooks) hooks.financeAging = (asOf) => buildAging({ user: { username: 'system', role: 'admin', regions: [] }, query: {} }, asOf || today());
  app.get('/api/finance/aging', requireAuth, async (req, res) => {
    try {
      const asOf = DATE_RE.test(req.query.asOf || '') ? req.query.asOf : today();
      const a = await buildAging(req, asOf);
      const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 500, 1), 5000);
      res.json({ ok: true, ...a, truncated: a.rows.length > limit, rows: a.rows.slice(0, limit) });
    } catch (e) { fail(res, e, 500); }
  });
  app.get('/api/finance/aging/export', requireAuth, async (req, res) => {
    try {
      const asOf = DATE_RE.test(req.query.asOf || '') ? req.query.asOf : today();
      const a = await buildAging(req, asOf);
      const rows = [['Username', 'Nama', 'Wilayah', 'Paket', 'Telepon', 'Jatuh Tempo', 'Telat (hari)', 'Bulan', 'Harga/bulan', 'Estimasi', 'Cicilan Masuk', 'Tunggakan', 'Umur', 'Jenis', 'Terisolir', 'Agen']];
      a.rows.forEach((r) => rows.push([r.username, r.name, r.region, r.profile, r.phone, r.due, r.daysOver, r.months, r.price, r.estimate, r.credit, r.outstanding, r.bucket, r.kind === 'installment' ? 'Cicilan' : 'Lewat jatuh tempo', r.isolated ? 'Ya' : '', r.agentName]));
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="tunggakan-${asOf}.csv"`);
      res.send(csv(rows));
    } catch (e) { fail(res, e, 500); }
  });

  // ---------- Rekap bulanan (per wilayah / agen / metode / paket) ----------
  const GROUPS = { region: 'Wilayah', agent: 'Agen', method: 'Metode', profile: 'Paket' };
  function buildReport(req, period, groupBy) {
    const ext = loadExt(); const v = visible(req, load(), ext);
    const agentName = Object.fromEntries(v.agents.map((a) => [a.id, a.name]));
    const label = (p) => (groupBy === 'region' ? p.region : groupBy === 'agent' ? agentName[p.agentId] || '(langsung)' : groupBy === 'method' ? p.method : p.profile) || '-';
    const payById = Object.fromEntries(v.payments.map((p) => [p.id, p]));
    const rows = new Map();
    const row = (k) => { if (!rows.has(k)) rows.set(k, { key: k, count: 0, gross: 0, refund: 0, commission: 0, expense: 0 }); return rows.get(k); };
    const pays = v.payments.filter((p) => p.period === period);
    pays.forEach((p) => { const r = row(label(p)); r.count++; r.gross += p.amount; r.commission += p.commission || 0; });
    const refs = v.refunds.filter((f) => (f.date || '').slice(0, 7) === period);
    refs.forEach((f) => { const p = payById[f.paymentId]; if (!p) return; const r = row(label(p)); r.refund += f.amount; r.commission -= f.commissionReversed || 0; });
    const exps = v.expenses.filter((e) => (e.date || '').slice(0, 7) === period);
    if (groupBy === 'region') exps.forEach((e) => { row(e.region || '(Umum)').expense += e.amount; });
    const list = [...rows.values()].map((r) => ({ ...r, net: r.gross - r.refund - r.commission - r.expense })).sort((a, b) => b.gross - a.gross);
    const totals = list.reduce((t, r) => ({ count: t.count + r.count, gross: t.gross + r.gross, refund: t.refund + r.refund, commission: t.commission + r.commission, expense: t.expense + r.expense, net: t.net + r.net }), { count: 0, gross: 0, refund: 0, commission: 0, expense: 0, net: 0 });
    if (groupBy !== 'region') { // pengeluaran per wilayah tidak bisa dipecah per agen/metode/paket: ditampilkan sebagai total saja
      totals.expense = sum(exps, 'amount'); totals.net = totals.gross - totals.refund - totals.commission - totals.expense;
    }
    return { period, groupBy, groupLabel: GROUPS[groupBy], rows: list, totals, pays, refs, exps, agentName, expenseByGroup: groupBy === 'region' };
  }
  const reportParams = (req) => ({ period: PERIOD_RE.test(req.query.period || '') ? req.query.period : curPeriod(), groupBy: GROUPS[req.query.groupBy] ? req.query.groupBy : 'region' });

  app.get('/api/finance/report', requireAuth, (req, res) => {
    const { period, groupBy } = reportParams(req);
    const r = buildReport(req, period, groupBy);
    res.json({ ok: true, period, groupBy, groupLabel: r.groupLabel, rows: r.rows, totals: r.totals, expenseByGroup: r.expenseByGroup });
  });
  app.get('/api/finance/report/export', requireAuth, (req, res) => {
    const { period, groupBy } = reportParams(req);
    const r = buildReport(req, period, groupBy);
    const out = [[`Rekap ${period} per ${r.groupLabel}`], [r.groupLabel, 'Transaksi', 'Pemasukan', 'Refund', 'Komisi', 'Pengeluaran', 'Bersih']];
    r.rows.forEach((x) => out.push([x.key, x.count, x.gross, x.refund, x.commission, x.expense, x.net]));
    out.push(['TOTAL', r.totals.count, r.totals.gross, r.totals.refund, r.totals.commission, r.totals.expense, r.totals.net], [], ['Rincian transaksi']);
    out.push(['Jenis', 'Tanggal', 'Periode', 'Username/Kategori', 'Nama', 'Wilayah', 'Paket', 'Metode', 'Agen', 'Jumlah', 'Komisi', 'Catatan']);
    r.pays.forEach((p) => out.push(['Pemasukan', p.date, p.period, p.username, p.name, p.region, p.profile, p.method, r.agentName[p.agentId] || '', p.amount, p.commission, p.note]));
    r.refs.forEach((f) => out.push(['Refund', f.date, period, f.username, '', f.region, '', '', '', -f.amount, -(f.commissionReversed || 0), f.reason]));
    r.exps.forEach((e) => out.push(['Pengeluaran', e.date, period, e.category, '', e.region || '', '', '', '', e.amount, 0, e.note]));
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="rekap-${groupBy}-${period}.csv"`);
    res.send(csv(out));
  });
  app.get('/api/finance/report/print', requireAuth, (req, res) => { // halaman cetak -> Ctrl+P / Simpan sebagai PDF
    const { period, groupBy } = reportParams(req);
    const r = buildReport(req, period, groupBy);
    const co = companyOf(isScoped(req.user) ? (req.user.regions || [])[0] : '');
    const tr = (x, b) => `<tr${b ? ' class="t"' : ''}><td>${esc(x.key)}</td><td class="n">${x.count}</td><td class="n">${rp(x.gross)}</td><td class="n">${rp(x.refund)}</td><td class="n">${rp(x.commission)}</td><td class="n">${rp(x.expense)}</td><td class="n">${rp(x.net)}</td></tr>`;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.send(`<!doctype html><html lang="id"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Rekap ${esc(period)}</title>
<style>body{font-family:system-ui,Arial,sans-serif;margin:24px;color:#111}h1{font-size:20px;margin:0}small{color:#555}table{width:100%;border-collapse:collapse;margin-top:14px;font-size:13px}th,td{border:1px solid #bbb;padding:6px 8px;text-align:left}th{background:#eee}td.n,th.n{text-align:right}tr.t td{font-weight:700;background:#f5f5f5}button{padding:8px 16px;margin-bottom:10px}.note{margin-top:10px;font-size:12px;color:#555}@media print{button{display:none}body{margin:0}}</style></head><body>
<button onclick="window.print()">Cetak / Simpan PDF</button><h1>${esc(co.name)} — Rekap Keuangan ${esc(period)}</h1><small>Dikelompokkan per ${esc(r.groupLabel)} · dicetak ${esc(today())}${isScoped(req.user) ? ' · wilayah: ' + esc((req.user.regions || []).join(', ')) : ''}</small>
<table><tr><th>${esc(r.groupLabel)}</th><th class="n">Transaksi</th><th class="n">Pemasukan</th><th class="n">Refund</th><th class="n">Komisi</th><th class="n">Pengeluaran</th><th class="n">Bersih</th></tr>
${r.rows.map((x) => tr(x)).join('')}${tr({ key: 'TOTAL', ...r.totals }, true)}</table>
${r.expenseByGroup ? '' : '<p class="note">Pengeluaran dihitung sebagai total (tidak bisa dipecah per ' + esc(r.groupLabel) + ').</p>'}</body></html>`);
  });

  // ---------- Pengeluaran (per wilayah: admin wilayah mencatat untuk wilayahnya sendiri; admin pusat boleh tanpa wilayah) ----------
  app.post('/api/finance/expenses', requireAuth, (req, res) => {
    const b = req.body || {}; const amount = money(b.amount);
    let region = String(b.region || '').trim();
    if (isScoped(req.user)) {
      if (!region && (req.user.regions || []).length === 1) region = req.user.regions[0];
      if (!region || !regionAllowed(req.user, region)) return fail(res, 'Pilih wilayah dalam akses akun Anda.', 403);
    }
    if (!(amount > 0)) return fail(res, 'Jumlah pengeluaran harus lebih dari 0.');
    const category = String(b.category || '').trim();
    if (!category) return fail(res, 'Kategori wajib diisi.');
    const d = load();
    const e = { id: uid(), region, category: category.slice(0, 40), amount, date: DATE_RE.test(b.date || '') ? b.date : today(), note: String(b.note || '').trim().slice(0, 200), by: req.user.username, createdAt: new Date().toISOString() };
    d.expenses.push(e); save(d);
    audit(req, 'Catat pengeluaran', `${e.category} ${rp(amount)}`);
    res.json({ ok: true, data: e });
  });
  app.delete('/api/finance/expenses/:id', requireAuth, (req, res) => {
    const d = load(); const ex = d.expenses.find((x) => x.id === req.params.id);
    if (!ex) return fail(res, 'Pengeluaran tidak ditemukan.', 404);
    if (isScoped(req.user) && !(ex.region && regionAllowed(req.user, ex.region))) return fail(res, 'Di luar wilayah akun Anda.', 403);
    d.expenses = d.expenses.filter((x) => x.id !== ex.id); save(d);
    audit(req, 'Hapus pengeluaran', req.params.id); res.json({ ok: true });
  });

  // ---------- Reseller & Biller ----------
  function agentFields(b) {
    const name = String(b.name || '').trim();
    if (!name) return { error: 'Nama wajib diisi.' };
    const type = b.type === 'biller' ? 'biller' : 'reseller';
    const commissionType = b.commissionType === 'flat' ? 'flat' : 'percent';
    const commissionValue = Number(b.commissionValue) || 0;
    if (commissionValue < 0 || (commissionType === 'percent' && commissionValue > 100)) return { error: 'Komisi tidak valid (persen 0-100).' };
    return { v: { name: name.slice(0, 60), type, phone: String(b.phone || '').trim().slice(0, 20), region: String(b.region || '').trim(), commissionType, commissionValue, note: String(b.note || '').trim().slice(0, 200), active: b.active !== false } };
  }
  app.post('/api/finance/agents', requireAuth, (req, res) => {
    const f = agentFields(req.body || {}); if (f.error) return fail(res, f.error);
    if (isScoped(req.user) && !regionAllowed(req.user, f.v.region)) return fail(res, 'Pilih wilayah dalam akses akun Anda.', 403);
    const d = load(); const a = { id: uid(), ...f.v, createdAt: new Date().toISOString() };
    d.agents.push(a); save(d); audit(req, 'Tambah ' + a.type, a.name); res.json({ ok: true, data: a });
  });
  app.put('/api/finance/agents/:id', requireAuth, (req, res) => {
    const d = load(); const a = d.agents.find((x) => x.id === req.params.id);
    if (!a) return fail(res, 'Tidak ditemukan.', 404);
    if (isScoped(req.user) && !regionAllowed(req.user, a.region)) return fail(res, 'Di luar wilayah akun Anda.', 403);
    const f = agentFields({ ...a, ...(req.body || {}) });
    if (f.error) return fail(res, f.error);
    if (isScoped(req.user) && !regionAllowed(req.user, f.v.region)) return fail(res, 'Pilih wilayah dalam akses akun Anda.', 403);
    Object.assign(a, f.v); save(d); audit(req, 'Edit ' + a.type, a.name); res.json({ ok: true, data: a });
  });
  app.delete('/api/finance/agents/:id', requireAuth, (req, res) => {
    const d = load(); const a = d.agents.find((x) => x.id === req.params.id);
    if (!a) return fail(res, 'Tidak ditemukan.', 404);
    if (isScoped(req.user) && !regionAllowed(req.user, a.region)) return fail(res, 'Di luar wilayah akun Anda.', 403);
    if (d.payments.some((p) => p.agentId === a.id)) return fail(res, 'Sudah punya riwayat pembayaran. Nonaktifkan saja (Edit > nonaktif) agar riwayat tetap utuh.');
    d.agents = d.agents.filter((x) => x.id !== a.id);
    Object.keys(d.assign).forEach((u) => { if (d.assign[u] === a.id) delete d.assign[u]; });
    d.settlements = d.settlements.filter((s) => s.agentId !== a.id);
    save(d); audit(req, 'Hapus ' + a.type, a.name); res.json({ ok: true });
  });
  // Tetapkan pelanggan ke agen (agentId kosong = lepas)
  app.put('/api/finance/assign', requireAuth, (req, res) => {
    const { username, agentId } = req.body || {};
    if (!username) return fail(res, 'Username wajib diisi.');
    const d = load();
    const ag = agentId ? d.agents.find((a) => a.id === agentId) : null;
    if (agentId && !ag) return fail(res, 'Agen tidak ditemukan.');
    if (ag && isScoped(req.user) && !regionAllowed(req.user, ag.region)) return fail(res, 'Agen di luar wilayah akun Anda.', 403);
    const curAg = d.agents.find((a) => a.id === d.assign[username]);
    if (curAg && isScoped(req.user) && !regionAllowed(req.user, curAg.region)) return fail(res, 'Pelanggan ini ditangani agen wilayah lain.', 403);
    if (agentId) d.assign[username] = agentId; else delete d.assign[username];
    save(d); res.json({ ok: true });
  });
  // Setoran agen ke pemilik (mengurangi "harus disetor")
  app.post('/api/finance/settlements', requireAuth, (req, res) => {
    const b = req.body || {}; const amount = money(b.amount);
    if (!(amount > 0)) return fail(res, 'Jumlah setoran harus lebih dari 0.');
    const d = load(); const a = d.agents.find((x) => x.id === b.agentId);
    if (!a) return fail(res, 'Agen tidak ditemukan.');
    if (isScoped(req.user) && !regionAllowed(req.user, a.region)) return fail(res, 'Di luar wilayah akun Anda.', 403);
    const s = { id: uid(), agentId: a.id, amount, date: DATE_RE.test(b.date || '') ? b.date : today(), note: String(b.note || '').trim().slice(0, 200), by: req.user.username, createdAt: new Date().toISOString() };
    d.settlements.push(s); save(d);
    audit(req, 'Setoran ' + a.type, `${a.name} ${rp(amount)}`); res.json({ ok: true, data: s });
  });
  app.get('/api/finance/agents/:id/settlements', requireAuth, (req, res) => {
    const v = visible(req, load(), loadExt());
    res.json({ ok: true, data: v.settlements.filter((s) => s.agentId === req.params.id).sort((a, b) => b.date.localeCompare(a.date)) });
  });
  app.delete('/api/finance/settlements/:id', requireAuth, (req, res) => {
    const d = load(); const s = d.settlements.find((x) => x.id === req.params.id);
    if (!s) return fail(res, 'Tidak ditemukan.', 404);
    const a = d.agents.find((x) => x.id === s.agentId);
    if (isScoped(req.user) && a && !regionAllowed(req.user, a.region)) return fail(res, 'Di luar wilayah akun Anda.', 403);
    d.settlements = d.settlements.filter((x) => x.id !== s.id); save(d); res.json({ ok: true });
  });

  // ---------- Ekspor CSV (pembayaran + refund + pengeluaran periode) ----------
  app.get('/api/finance/export', requireAuth, (req, res) => {
    const period = PERIOD_RE.test(req.query.period || '') ? req.query.period : curPeriod();
    const v = visible(req, load(), loadExt());
    const agentName = Object.fromEntries(v.agents.map((a) => [a.id, a.name]));
    const rows = [['Jenis', 'Tanggal', 'Periode', 'Username/Kategori', 'Nama', 'Wilayah', 'Paket', 'Metode', 'Agen', 'Jumlah', 'Komisi', 'Catatan']];
    v.payments.filter((p) => p.period === period).forEach((p) => rows.push(['Pemasukan', p.date, p.period, p.username, p.name, p.region, p.profile, p.method, agentName[p.agentId] || '', p.amount, p.commission, p.note]));
    v.refunds.filter((f) => (f.date || '').slice(0, 7) === period).forEach((f) => rows.push(['Refund', f.date, period, f.username, '', f.region, '', '', '', -f.amount, -(f.commissionReversed || 0), f.reason]));
    v.expenses.filter((e) => (e.date || '').slice(0, 7) === period).forEach((e) => rows.push(['Pengeluaran', e.date, period, e.category, '', e.region || '', '', '', '', e.amount, 0, e.note]));
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="keuangan-${period}.csv"`);
    res.send(csv(rows));
  });
};
