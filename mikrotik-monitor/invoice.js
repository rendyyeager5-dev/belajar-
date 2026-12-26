// Modul Invoice Pulse: tagihan per pelanggan dengan KODE INVOICE OTOMATIS (INV-0001, INV-0002, ...).
// Data: data/invoices.json  { settings:{prefix,pad,next,uniqueCode}, items:[...] }
// Pembayaran invoice dicatat juga ke data/finance.json (muncul di menu Keuangan) dan jatuh tempo pelanggan bisa diperpanjang.
// Hanya admin (operator tidak ada di daftar izin server.js). Admin wilayah hanya melihat/mengelola invoice di wilayahnya.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

module.exports = function setup(ctx) {
  const { hooks, app, requireAuth, regionAllowed, dataDir, audit, visibleRouters, fetchCustomersTemp, waSendRaw, normPhone, mapWithConcurrency } = ctx;
  const FILE = path.join(dataDir, 'invoices.json');
  const rd = (f, d) => { try { return JSON.parse(fs.readFileSync(path.join(dataDir, f), 'utf8')); } catch (e) { return d; } };
  const wr = (f, v) => { fs.mkdirSync(dataDir, { recursive: true }); fs.writeFileSync(path.join(dataDir, f), JSON.stringify(v, null, 2)); };

  // Identitas perusahaan (kop invoice), prefix kode, dan kode unik sekarang diatur di menu Pengaturan › Pengaturan
  // (modul appsettings.js). Tidak ada lagi data perusahaan bawaan yang tertulis permanen di sini.
  const FALLBACK_COMPANY = { name: 'Invoice', address: '', phone: '', email: '', website: '', logo: '/icons/icon-192.png' };
  const DEFAULTS = { prefix: 'INV', pad: 4, next: 1, uniqueCode: false };
  const load = () => {
    const d = rd('invoices.json', null) || {};
    const st = { ...DEFAULTS, ...(d.settings || {}) };
    const as = hooks && hooks.appSettings ? hooks.appSettings() : null;
    if (as) { st.prefix = as.company.invoicePrefix || st.prefix; st.uniqueCode = !!as.policy.uniqueCode; }
    st.company = hooks && hooks.company ? hooks.company() : { ...FALLBACK_COMPANY };
    st.companyByRegion = hooks && hooks.companiesByRegion ? hooks.companiesByRegion() : {}; // kop invoice khusus wilayah (kunci = nama wilayah huruf kecil)
    return { settings: st, items: Array.isArray(d.items) ? d.items : [] };
  };
  // company/companyByRegion hanya pelengkap tampilan dari appsettings (bisa berubah tiap saat);
  // jangan ikut ditulis ke invoices.json supaya berkas tidak membengkak / menyimpan data basi.
  const save = (d) => {
    const st = { ...(d.settings || {}) };
    delete st.company; delete st.companyByRegion;
    wr('invoices.json', { ...d, settings: st });
  };
  const invKey = (username, type, period, region) => `${norm(region)}|${username}|${type}|${period}`;
  // Kode unik mengikuti kebijakan efektif wilayah invoice (override wilayah, atau global)
  const uniqOn = (d, region) => { const pol = hooks && hooks.policy ? hooks.policy(region) : null; return pol ? !!pol.uniqueCode : !!d.settings.uniqueCode; };
  const cleanRegion = (r) => (r && r !== 'Tanpa wilayah' ? r : '');

  const fail = (res, e, code = 400) => res.status(code).json({ ok: false, error: (e && e.message) || String(e) });
  const norm = (x) => String(x || '').trim().toLowerCase();
  const isScoped = (u) => u.role !== 'admin' || (u.regions || []).length > 0;
  const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
  const PERIOD_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
  const TYPES = ['Perpanjangan', 'Prorata', 'Upgrade', 'SOD', 'Biaya Pasang'];
  const STATUSES = ['pending', 'paid', 'debt', 'expired'];
  const MONTHS = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];
  const perLabel = (p) => { const m = /^(\d{4})-(\d{2})$/.exec(p || ''); return m ? `${MONTHS[+m[2] - 1]} ${m[1]}` : p; };
  const todayIso = () => new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 10); // WIB
  const plusDays = (iso, n) => { const [y, m, d] = iso.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10); };
  const addMonth = (iso) => {
    const [y, m, d] = iso.split('-').map(Number);
    const t = new Date(Date.UTC(y, m, 1));
    const last = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate();
    t.setUTCDate(Math.min(d, last));
    return t.toISOString().slice(0, 10);
  };
  const rp = (n) => 'Rp ' + Number(n || 0).toLocaleString('id-ID');
  const money = (v) => { const n = Math.round(Number(String(v == null ? '' : v).replace(/[^\d.-]/g, ''))); return Number.isFinite(n) ? n : NaN; };

  // ---------- Kode invoice otomatis ----------
  const fmtCode = (s, n) => `${s.prefix}-${String(n).padStart(s.pad, '0')}`;
  function takeCode(d) { // ambil nomor berikutnya (dijamin unik), lalu naikkan counter
    const used = new Set(d.items.map((x) => x.code));
    let n = Math.max(1, parseInt(d.settings.next, 10) || 1);
    while (used.has(fmtCode(d.settings, n))) n++;
    d.settings.next = n + 1;
    return { code: fmtCode(d.settings, n), seq: n };
  }

  // Pajak dari Pengaturan (PPN/BHP/USO). Harga "sudah termasuk pajak" -> total tetap, pajak hanya dirinci; kalau tidak, pajak ditambahkan.
  function applyTax(inv, base) {
    const t = hooks && hooks.taxOf ? hooks.taxOf(base, inv.region) : null;
    if (!t) return;
    inv.tax = { included: t.included, rates: t.rates, dpp: t.dpp, ppn: t.ppn, bhp: t.bhp, uso: t.uso, total: t.taxTotal };
    inv.total = t.total + (inv.uniqueCode || 0);
  }

  // Data yang boleh dilihat akun ini
  const visible = (req, items) => (isScoped(req.user) ? items.filter((x) => regionAllowed(req.user, x.region)) : items);
  const isLate = (x) => (x.status === 'pending' || x.status === 'debt') && x.dueDate && x.dueDate < todayIso();

  // Tambah info reseller/fee (hanya tampilan, tidak disimpan di invoices.json)
  function enrich(x, fin) {
    const agents = Array.isArray(fin.agents) ? fin.agents : []; const aid = (fin.assign || {})[x.username] || '';
    const agent = agents.find((a) => a.id === aid);
    let commission = 0;
    if (x.status === 'paid') { const p = (fin.payments || []).find((q) => q.invoiceId === x.id); commission = p ? Number(p.commission) || 0 : 0; }
    else if (agent) commission = Math.min(x.total || 0, Math.round(agent.commissionType === 'flat' ? (Number(agent.commissionValue) || 0) : ((x.total || 0) * (Number(agent.commissionValue) || 0)) / 100));
    return { ...x, agentId: agent ? agent.id : '', agent: agent ? agent.name : '', commission };
  }

  // ---------- Daftar & ringkasan ----------
  app.get('/api/invoices', requireAuth, (req, res) => {
    const d = load();
    const all = visible(req, d.items);
    const q = norm(req.query.q);
    const status = String(req.query.status || '');
    const period = String(req.query.period || '');
    const year = String(req.query.year || '');
    const region = String(req.query.region || '');
    const fin = rd('finance.json', { payments: [], agents: [], assign: {} });
    // Tenant hanya melihat agen wilayahnya (agen wilayah lain & agen pusat disembunyikan)
    const agents = (Array.isArray(fin.agents) ? fin.agents : []).filter((a) => !isScoped(req.user) || (a.region && regionAllowed(req.user, a.region)));
    fin.agents = agents; const assign = fin.assign || {};
    const agentQ = String(req.query.agent || '');
    let rows = all.filter((x) => {
      if (agentQ && (assign[x.username] || '') !== agentQ) return false;
      if (status === 'late') { if (!isLate(x)) return false; } else if (status && x.status !== status) return false;
      if (PERIOD_RE.test(period) && x.period !== period) return false;
      if (/^\d{4}$/.test(year) && !String(x.period).startsWith(year)) return false;
      if (/^(0[1-9]|1[0-2])$/.test(String(req.query.month || '')) && String(x.period).slice(5) !== req.query.month) return false;
      if (region && norm(x.region) !== norm(region)) return false;
      if (!q) return true;
      return [x.code, x.username, x.name, x.phone, x.profile, x.region, x.area, x.type].some((v) => String(v || '').toLowerCase().includes(q));
    }).sort((a, b) => (b.seq || 0) - (a.seq || 0));
    const size = Math.min(Math.max(parseInt(req.query.size, 10) || 20, 1), 100);
    const pages = Math.max(1, Math.ceil(rows.length / size));
    const page = Math.min(Math.max(parseInt(req.query.page, 10) || 1, 1), pages);
    const pending = all.filter((x) => x.status === 'pending');
    const debt = all.filter((x) => x.status === 'debt');
    res.json({
      ok: true, data: rows.slice((page - 1) * size, page * size).map((x) => enrich(x, fin)), total: rows.length, page, pages, size,
      agents: agents.map((a) => ({ id: a.id, name: a.name })),
      summary: {
        pending: pending.length, late: all.filter(isLate).length, debt: debt.length,
        debtAmount: debt.reduce((a, x) => a + (x.total || 0), 0),
        total: all.length, totalAmount: all.reduce((a, x) => a + (x.total || 0), 0),
        paidAmount: all.filter((x) => x.status === 'paid').reduce((a, x) => a + (x.total || 0), 0),
      },
      years: [...new Set(all.map((x) => String(x.period).slice(0, 4)))].sort().reverse(),
      next: fmtCode(d.settings, d.settings.next),
      settings: d.settings,
    });
  });

  // ---------- Pengaturan kode ----------
  app.put('/api/invoices/settings', requireAuth, (req, res) => {
    if (isScoped(req.user)) return fail(res, 'Pengaturan invoice hanya untuk admin semua wilayah.', 403);
    const b = req.body || {};
    const d = load(); const s = d.settings;
    if (b.pad !== undefined) { const n = parseInt(b.pad, 10); if (!(n >= 1 && n <= 10)) return fail(res, 'Jumlah digit harus 1 sampai 10.'); s.pad = n; }
    if (b.next !== undefined) {
      const n = parseInt(b.next, 10);
      if (!(n >= 1 && n <= 999999999)) return fail(res, 'Nomor berikutnya harus angka positif.');
      if (d.items.some((x) => x.code === fmtCode(s, n))) return fail(res, `Kode ${fmtCode(s, n)} sudah terpakai. Pilih nomor yang lebih besar.`);
      s.next = n;
    }
    save(d);
    audit(req, 'Edit pengaturan invoice', `${s.prefix}, ${s.pad} digit, berikutnya ${fmtCode(s, s.next)}`);
    res.json({ ok: true, settings: s, next: fmtCode(s, s.next) });
  });


  // ---------- Hook: invoice otomatis saat Tambah Pelanggan (PSB + tagihan bulanan/prorata) ----------
  // specs: [{ type, period, description, amount, dueDate, noExtend, customer:{username,name,phone,region,area,profile} }]
  if (hooks) hooks.addInvoices = (req, specs) => {
    const d = load(); const out = [];
    for (const sp of specs) {
      const disc = Math.min(Math.max(0, Math.round(sp.discount || 0)), sp.amount || 0);
      if (!(sp.amount - disc > 0)) continue; // tagihan Rp 0 (diskon penuh) tidak dibuat
      const { code, seq } = takeCode(d);
      const unique = uniqOn(d, cleanRegion((sp.customer || {}).region)) ? (seq % 999) + 1 : 0;
      const c = sp.customer || {};
      const inv = {
        id: crypto.randomUUID(), code, seq, type: sp.type, period: sp.period, description: sp.description,
        username: c.username, name: c.name || c.username, phone: c.phone || '', region: c.region || '', area: c.area || '',
        profile: c.profile || '', amount: sp.amount, discount: disc, uniqueCode: unique, total: sp.amount - disc + unique, dueDate: sp.dueDate,
        status: 'pending', createdAt: new Date().toISOString(), by: (req.user && req.user.username) || '', source: 'pelanggan-baru',
      };
      applyTax(inv, sp.amount - disc);
      if (sp.noExtend) inv.noExtend = true;
      if (disc) inv.description += ` (diskon ${rp(disc)})`;
      d.items.push(inv); out.push(inv);
    }
    if (out.length) save(d);
    return out;
  };

  // ---------- Generate ----------
  // Harga mengikuti wilayah pelanggan (hooks.priceOf dari extra.js); cadangan: harga umum
  const priceOf = (profile, region) => (hooks && hooks.priceOf ? hooks.priceOf(profile, region) : (Number(rd('prices.json', {})[profile]) || 0));
  async function loadCustomers(req) {
    const list = visibleRouters(req);
    const results = await mapWithConcurrency(list, 3, async (r) => { try { return await fetchCustomersTemp(r); } catch (e) { return null; } });
    const failed = results.filter((x) => x === null).length;
    const areas = rd('customer-areas.json', {});
    let cs = [].concat(...results.filter(Boolean)).map((c) => ({ ...c, area: areas[c.username] || '' }));
    if (isScoped(req.user)) cs = cs.filter((c) => regionAllowed(req.user, c.region));
    return { customers: cs, failed, routers: list.length };
  }
  const defaultDesc = (period) => `Biaya Langganan Internet Bulan ${perLabel(period)}`;

  app.post('/api/invoices/generate', requireAuth, async (req, res) => {
    const b = req.body || {};
    const mode = b.mode === 'selected' ? 'selected' : 'all';
    const type = TYPES.includes(b.type) ? b.type : 'Perpanjangan';
    if (mode === 'all' && type !== 'Perpanjangan') return fail(res, 'Untuk semua pelanggan hanya jenis "Perpanjangan". Pilih "Pelanggan Tertentu" untuk jenis lain.');
    const period = PERIOD_RE.test(b.period || '') ? b.period : todayIso().slice(0, 7);
    const dueMode = b.dueMode === 'custom' ? 'custom' : 'default';
    if (dueMode === 'custom' && !DATE_RE.test(b.dueDate || '')) return fail(res, 'Tanggal jatuh tempo khusus belum diisi.');
    const desc = String(b.description || '').trim().slice(0, 200) || defaultDesc(period);
    const manualAmount = type === 'Perpanjangan' ? null : money(b.amount);
    if (type !== 'Perpanjangan' && !(manualAmount > 0)) return fail(res, `Isi jumlah tagihan untuk jenis ${type}.`);
    const wanted = new Set((Array.isArray(b.usernames) ? b.usernames : []).map(String));
    if (mode === 'selected' && !wanted.size) return fail(res, 'Pilih minimal satu pelanggan.');
    if (wanted.size > 2000) return fail(res, 'Maksimal 2000 pelanggan sekali generate.');

    let loaded;
    try { loaded = await loadCustomers(req); } catch (e) { return fail(res, e.code === 'NOT_AUTH' ? 'Belum terhubung ke router.' : e, 502); }
    if (!loaded.routers) return fail(res, 'Belum ada router yang bisa dibaca. Hubungkan router dulu.', 400);
    if (loaded.failed === loaded.routers) return fail(res, 'Semua router gagal dibaca, coba lagi sebentar.', 502);
    let targets = loaded.customers;
    if (mode === 'selected') targets = targets.filter((c) => wanted.has(c.username));
    const seen = new Set(); targets = targets.filter((c) => (seen.has(c.username) ? false : seen.add(c.username)));
    if (!targets.length) return fail(res, 'Tidak ada pelanggan yang cocok.');

    const d = load();
    const dueMap = rd('due.json', {});
    const existing = new Set(d.items.filter((x) => x.status !== 'cancelled').map((x) => invKey(x.username, x.type, x.period, x.region)));
    const created = []; const skipped = { duplicate: 0, noPrice: [] };
    for (const c of targets) {
      const key = invKey(c.username, type, period, c.region);
      if (type === 'Perpanjangan' && existing.has(key)) { skipped.duplicate++; continue; }
      const amount = type === 'Perpanjangan' ? priceOf(c.profile, cleanRegion(c.region)) : manualAmount;
      if (!(amount > 0)) { skipped.noPrice.push(c.username); continue; }
      const { code, seq } = takeCode(d);
      const unique = uniqOn(d, cleanRegion(c.region)) ? (seq % 999) + 1 : 0;
      const dueDate = dueMode === 'custom' ? b.dueDate : (DATE_RE.test(dueMap[c.username] || '') ? dueMap[c.username] : plusDays(todayIso(), 7));
      const inv = {
        id: crypto.randomUUID(), code, seq, type, period, description: desc,
        username: c.username, name: c.name || c.username, phone: c.phone || '', region: c.region && c.region !== 'Tanpa wilayah' ? c.region : '', area: c.area || '',
        profile: c.profile || '', amount, uniqueCode: unique, total: amount + unique, dueDate,
        status: 'pending', createdAt: new Date().toISOString(), by: (req.user && req.user.username) || '',
      };
      applyTax(inv, amount);
      d.items.push(inv); created.push(inv); existing.add(key);
    }
    if (created.length) save(d);
    audit(req, 'Generate invoice', `${created.length} dibuat (${type}, ${period})` + (created.length ? `: ${created[0].code}${created.length > 1 ? ' – ' + created[created.length - 1].code : ''}` : '') + (skipped.duplicate ? `, ${skipped.duplicate} sudah ada` : ''));
    let jobId = '';
    if (b.broadcast && created.length) jobId = startBroadcast(req, created, 'new');
    res.json({
      ok: true, created: created.length, skippedDuplicate: skipped.duplicate, skippedNoPrice: skipped.noPrice.length, noPriceSample: skipped.noPrice.slice(0, 5),
      firstCode: created[0] ? created[0].code : '', lastCode: created.length ? created[created.length - 1].code : '', jobId, routersFailed: loaded.failed,
    });
  });

  // ---------- Kirim WhatsApp (tagihan baru / pengingat) ----------
  const jobs = new Map();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const regionWa = (name) => { const r = (rd('regions.json', []) || []).find((x) => norm(x.name) === norm(name)); return r && r.wa && r.wa.apiUrl && r.wa.enabled !== false ? r.wa : null; };
  function message(inv, kind) {
    const lines = kind === 'remind'
      ? [`Halo ${inv.name}, pengingat tagihan internet Anda:`]
      : [`Halo ${inv.name}, tagihan internet Anda telah terbit:`];
    lines.push('', `No. Invoice : ${inv.code}`, `Paket : ${inv.profile || '-'}`, `Periode : ${perLabel(inv.period)}`, `Jumlah : ${rp(inv.total)}`, `Jatuh tempo : ${fmtDate(inv.dueDate)}`);
    if (inv.uniqueCode) lines.push('(sudah termasuk kode unik ' + rp(inv.uniqueCode) + ')');
    lines.push('', 'Mohon segera lakukan pembayaran agar layanan tetap aktif. Terima kasih.');
    return lines.join('\n');
  }
  const fmtDate = (iso) => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso || ''); return m ? `${+m[3]} ${MONTHS[+m[2] - 1]} ${m[1]}` : (iso || '-'); };
  function startBroadcast(req, invs, kind) {
    const job = { id: crypto.randomUUID(), total: invs.length, sent: 0, failed: 0, skipped: 0, errors: [], done: false };
    jobs.set(job.id, job);
    // Template vendor WhatsApp (event "Pengingat Tagihan" lalu "Pengingat Expired") dipakai bila gateway wilayah belum diatur.
    const vendorEvents = kind === 'expired' ? ['expired', 'bill'] : ['bill', 'expired'];
    const hasVendor = typeof hooks.waVendorReady === 'function' && hooks.waVendorReady(vendorEvents);
    (async () => {
      for (const inv of invs) {
        const wa = regionWa(inv.region); const to = normPhone(inv.phone);
        if ((!wa && !hasVendor) || !/^628\d{7,12}$/.test(to)) { job.skipped++; continue; }
        try {
          if (wa) await waSendRaw({ ...wa, target: to }, message(inv, kind));
          else {
            const hv = await hooks.sendWaVendor(vendorEvents, to, {
              id_customer: inv.username, name: inv.name || inv.username, username: inv.username, phone: to,
              invoice_id: inv.code, period: perLabel(inv.period), full_amount: rp(inv.total), due_date: fmtDate(inv.dueDate),
              package: inv.profile || '', package_price: rp(priceOf(inv.profile, cleanRegion(inv.region)) || inv.amount),
              wilayah_name: inv.region || '', region: inv.region || '', payment_link: '', customer_note: inv.description || '',
            });
            if (!hv) { job.skipped++; continue; }
          }
          job.sent++;
          const d = load(); const x = d.items.find((i) => i.id === inv.id); if (x) { x.sentAt = new Date().toISOString(); save(d); }
        } catch (e) { job.failed++; if (job.errors.length < 5) job.errors.push(`${inv.username}: ${e.message}`); }
        await sleep(1500);
      }
      job.done = true;
      setTimeout(() => jobs.delete(job.id), 3600000);
    })();
    return job.id;
  }
  app.get('/api/invoices/jobs/:id', requireAuth, (req, res) => {
    const j = jobs.get(req.params.id);
    if (!j) return fail(res, 'Job tidak ditemukan.', 404);
    res.json({ ok: true, ...j });
  });

  // ---------- Auto Invoice (dijalankan penjadwal di appsettings.js) ----------
  // Pelanggan yang jatuh temponya <= hari ini + N hari dibuatkan tagihan "Perpanjangan" periode bulan jatuh tempo.
  // Aman diulang: pelanggan yang sudah punya invoice Perpanjangan di periode itu dilewati.
  // Kebijakan mengikuti wilayah pelanggan: Auto Invoice aktif/tidaknya, jumlah hari, dan kirim WA diambil dari kebijakan efektif wilayah.
  // scheduled=true (penjadwal): pelanggan di wilayah yang Auto Invoice-nya mati dilewati. region diisi = hanya wilayah itu (tombol manual).
  if (hooks) hooks.autoInvoice = async ({ scheduled, region } = {}) => {
    const sys = { user: { username: 'sistem', role: 'admin', regions: [] } };
    const polOf = (rg) => (hooks.policy ? hooks.policy(rg) : { autoInvoice: true, autoInvoiceDays: 3, autoInvoiceWa: false });
    let routers = visibleRouters(sys);
    if (region) routers = routers.filter((r) => norm(r.region) === norm(region));
    if (!routers.length) return { created: 0, skippedNoPrice: 0, routersFailed: 0 };
    const results = await mapWithConcurrency(routers, 3, async (r) => { try { return await fetchCustomersTemp(r); } catch (e) { return null; } });
    const routersFailed = results.filter((x) => x === null).length;
    if (routersFailed === routers.length) throw new Error('semua router gagal dibaca');
    const areas = rd('customer-areas.json', {}); const dueMap = rd('due.json', {});
    const today = todayIso(); const oldest = plusDays(today, -45);
    const seen = new Set(); const targets = [];
    for (const c of [].concat(...results.filter(Boolean))) {
      if (seen.has(c.username)) continue; seen.add(c.username);
      const rg = cleanRegion(c.region);
      if (region && norm(rg) !== norm(region)) continue;
      const pol = polOf(rg);
      if (scheduled && !pol.autoInvoice) continue;
      const limit = plusDays(today, Math.max(0, Math.min(15, +pol.autoInvoiceDays || 0)));
      const due = dueMap[c.username];
      if (!DATE_RE.test(due || '') || due > limit || due < oldest) continue; // di luar jendela (terlalu jauh / data basi)
      targets.push({ ...c, area: areas[c.username] || '', due, sendWa: !!pol.autoInvoiceWa });
    }
    const d = load();
    const existing = new Set(d.items.filter((x) => x.status !== 'cancelled').map((x) => invKey(x.username, x.type, x.period, x.region)));
    const created = []; const forWa = []; let noPrice = 0;
    for (const c of targets) {
      const period = c.due.slice(0, 7);
      const key = invKey(c.username, 'Perpanjangan', period, c.region);
      if (existing.has(key)) continue;
      const amount = priceOf(c.profile, cleanRegion(c.region));
      if (!(amount > 0)) { noPrice++; continue; }
      const { code, seq } = takeCode(d);
      const unique = uniqOn(d, cleanRegion(c.region)) ? (seq % 999) + 1 : 0;
      const inv = {
        id: crypto.randomUUID(), code, seq, type: 'Perpanjangan', period, description: defaultDesc(period),
        username: c.username, name: c.name || c.username, phone: c.phone || '', region: cleanRegion(c.region), area: c.area,
        profile: c.profile || '', amount, uniqueCode: unique, total: amount + unique, dueDate: c.due,
        status: 'pending', createdAt: new Date().toISOString(), by: 'sistem', source: 'auto-invoice',
      };
      applyTax(inv, amount);
      d.items.push(inv); created.push(inv); existing.add(key); if (c.sendWa) forWa.push(inv);
    }
    if (created.length) { save(d); if (forWa.length) startBroadcast(sys, forWa, 'new'); }
    return { created: created.length, skippedNoPrice: noPrice, routersFailed };
  };

  // ---------- Aksi per invoice ----------
  function find(req, res) {
    const d = load(); const inv = d.items.find((x) => x.id === req.params.id);
    if (!inv) { fail(res, 'Invoice tidak ditemukan.', 404); return null; }
    if (isScoped(req.user) && !regionAllowed(req.user, inv.region)) { fail(res, 'Invoice di luar wilayah akun Anda.', 403); return null; }
    return { d, inv };
  }

  app.post('/api/invoices/:id/pay', requireAuth, async (req, res) => {
    const f = find(req, res); if (!f) return; const { d, inv } = f;
    if (inv.status === 'paid') return fail(res, 'Invoice ini sudah lunas.');
    const b = req.body || {};
    const date = DATE_RE.test(b.date || '') ? b.date : todayIso();
    const method = String(b.method || 'Tunai').trim().slice(0, 30);
    const fin = rd('finance.json', { payments: [], expenses: [], agents: [], assign: {}, settlements: [] });
    fin.payments = fin.payments || []; fin.agents = fin.agents || []; fin.assign = fin.assign || {};
    const agent = fin.agents.find((a) => a.id === fin.assign[inv.username]);
    const commission = agent ? Math.min(inv.total, Math.round(agent.commissionType === 'flat' ? (Number(agent.commissionValue) || 0) : (inv.total * (Number(agent.commissionValue) || 0)) / 100)) : 0;
    const p = {
      id: crypto.randomUUID(), username: inv.username, name: inv.name, region: inv.region, profile: inv.profile, amount: inv.total, date, period: inv.period,
      method, note: `Invoice ${inv.code}` + (b.note ? ' — ' + String(b.note).trim().slice(0, 150) : ''), agentId: agent ? agent.id : '', commission,
      invoiceId: inv.id, invoiceCode: inv.code, by: (req.user && req.user.username) || '', createdAt: new Date().toISOString(),
    };
    if (b.extend !== false && inv.type === 'Perpanjangan' && !inv.noExtend) { // perpanjang jatuh tempo 1 bulan dari jatuh tempo (atau hari ini bila sudah lewat)
      const due = rd('due.json', {}); const cur = DATE_RE.test(due[inv.username] || '') ? due[inv.username] : '';
      // Aturan paket (Katalog Paket): 'active' = masa aktif dihitung dari tanggal bayar; 'fix' tanpa geser = tanggal jatuh tempo tetap tiap bulan.
      // Paket di luar katalog: perilaku lama (geser ke hari ini bila sudah lewat).
      const rule = hooks && hooks.packageDueRule ? hooks.packageDueRule(inv.profile, inv.region) : null;
      const base = rule && rule.period === 'active' ? date : (rule && rule.shift === false && cur ? cur : (cur && cur >= todayIso() ? cur : todayIso()));
      due[inv.username] = addMonth(base); wr('due.json', due);
      p.newDue = due[inv.username];
    }
    fin.payments.push(p); wr('finance.json', fin);
    inv.paidAtIso = new Date().toISOString(); if (p.newDue) inv.newDue = p.newDue;
    inv.status = 'paid'; inv.paidAt = date; inv.method = method; inv.paymentId = p.id; inv.paidBy = p.by; inv.note = String(b.note || '').trim().slice(0, 200);
    save(d);
    audit(req, 'Bayar invoice', `${inv.code} ${inv.username} ${rp(inv.total)}`);
    // Setelah lunas: auto un-isolir + kuitansi WA otomatis (bila diaktifkan di kebijakan wilayah).
    let settled = null;
    if (hooks && typeof hooks.postPaymentSettled === 'function') {
      try { settled = await hooks.postPaymentSettled({ invoice: inv, payment: p, username: inv.username, region: inv.region, req }); }
      catch (e) { settled = { error: (e && e.message) || String(e) }; }
    }
    res.json({ ok: true, data: inv, newDue: p.newDue || '', settled });
  });

  app.post('/api/invoices/:id/debt', requireAuth, (req, res) => {
    const f = find(req, res); if (!f) return; const { d, inv } = f;
    if (inv.status === 'paid') return fail(res, 'Invoice sudah lunas.');
    if (hooks && hooks.debtAllowed && !hooks.debtAllowed(inv.region)) {
      const as = hooks.appSettings && hooks.appSettings(inv.region);
      return fail(res, as && as.policy.requirePrepaid ? 'Sistem diatur Wajib Prabayar: invoice tidak boleh dijadikan hutang (Pengaturan › Pengaturan Sistem & Kebijakan).' : 'Hutang tidak diizinkan (Pengaturan › Izinkan Hutang dimatikan).', 403);
    }
    inv.status = 'debt'; inv.note = String((req.body && req.body.note) || inv.note || '').trim().slice(0, 200); inv.debtAt = todayIso();
    save(d); audit(req, 'Invoice jadi hutang', `${inv.code} ${inv.username}`);
    res.json({ ok: true, data: inv });
  });

  app.post('/api/invoices/:id/expire', requireAuth, (req, res) => {
    const f = find(req, res); if (!f) return; const { d, inv } = f;
    if (inv.status === 'paid') return fail(res, 'Invoice sudah lunas.');
    inv.status = 'expired'; inv.expiredAt = todayIso();
    save(d); audit(req, 'Invoice expired', `${inv.code} ${inv.username}`);
    res.json({ ok: true, data: inv });
  });

  app.post('/api/invoices/:id/reopen', requireAuth, (req, res) => { // kembalikan hutang/expired ke pending
    const f = find(req, res); if (!f) return; const { d, inv } = f;
    if (inv.status === 'paid' || inv.status === 'pending') return fail(res, 'Invoice tidak bisa dibuka kembali.');
    inv.status = 'pending'; delete inv.debtAt; delete inv.expiredAt;
    save(d); audit(req, 'Buka kembali invoice', inv.code);
    res.json({ ok: true, data: inv });
  });

  app.post('/api/invoices/:id/remind', requireAuth, async (req, res) => {
    const f = find(req, res); if (!f) return; const { inv } = f;
    if (inv.status === 'paid') return fail(res, 'Invoice sudah lunas, tidak perlu pengingat.');
    const wa = regionWa(inv.region); const to = normPhone(inv.phone);
    if (!/^628\d{7,12}$/.test(to)) return fail(res, 'Nomor WhatsApp pelanggan belum ada / tidak valid.');
    const vendorEvents = ['bill', 'expired'];
    const hasVendor = typeof hooks.waVendorReady === 'function' && hooks.waVendorReady(vendorEvents);
    if (!wa && !hasVendor) return fail(res, 'WhatsApp belum diatur. Atur vendor di Pengaturan › WhatsApp External API atau gateway wilayah di Pengaturan › Devices.');
    try {
      if (wa) await waSendRaw({ ...wa, target: to }, message(inv, 'remind'));
      else {
        const hv = await hooks.sendWaVendor(vendorEvents, to, {
          id_customer: inv.username, name: inv.name || inv.username, username: inv.username, phone: to,
          invoice_id: inv.code, period: perLabel(inv.period), full_amount: rp(inv.total), due_date: fmtDate(inv.dueDate),
          package: inv.profile || '', package_price: rp(priceOf(inv.profile, cleanRegion(inv.region)) || inv.amount),
          wilayah_name: inv.region || '', region: inv.region || '', payment_link: '', customer_note: inv.description || '',
        });
        if (!hv) return fail(res, 'Vendor WhatsApp untuk pengingat tagihan belum aktif.', 400);
      }
    }
    catch (e) { return fail(res, e.message || e, 502); }
    const d = load(); const x = d.items.find((i) => i.id === inv.id); if (x) { x.remindedAt = new Date().toISOString(); save(d); }
    audit(req, 'Kirim pengingat invoice', `${inv.code} ${inv.username}`);
    res.json({ ok: true });
  });

  app.delete('/api/invoices/:id', requireAuth, (req, res) => {
    const f = find(req, res); if (!f) return; const { d, inv } = f;
    if (inv.status === 'paid') return fail(res, 'Invoice yang sudah lunas tidak bisa dihapus. Hapus pembayarannya di menu Keuangan dulu.');
    d.items = d.items.filter((x) => x.id !== inv.id); save(d);
    audit(req, 'Hapus invoice', `${inv.code} ${inv.username}`);
    res.json({ ok: true });
  });
};
