// Modul Pengingat Tagihan Otomatis (WhatsApp) Pulse v4.10.
// Mengirim pengingat bertahap relatif terhadap jatuh tempo pelanggan (mis. H-3, H, H+3, H+7), tanpa kirim dobel.
// Bawaan NONAKTIF: aktifkan per wilayah (atau global) lewat /api/reminders/config.
// Data: data/reminders.json (pengaturan), data/reminder-log.json (yang sudah terkirim + riwayat).
// Matikan penjadwal sepenuhnya dengan .env REMINDER_DISABLED=true (mis. bila ada lebih dari satu instance Pulse).
const fs = require('fs');
const path = require('path');

module.exports = function setup(ctx) {
  const { app, requireAuth, regionAllowed, dataDir, audit, hooks, loadRouters, fetchCustomersTemp, waSendRaw, normPhone, waConfigFor } = ctx;
  const mapLimit = ctx.mapWithConcurrency || (async (items, _n, fn) => Promise.all(items.map(fn)));
  const CFG = path.join(dataDir, 'reminders.json');
  const LOG = path.join(dataDir, 'reminder-log.json');

  const T_BEFORE = 'Halo {name}, pengingat dari {perusahaan}: layanan internet paket {paket} (ID {username}) jatuh tempo pada {jatuh_tempo} ({hari} hari lagi). Tagihan: {tagihan}. Terima kasih.';
  const T_TODAY = 'Halo {name}, layanan internet paket {paket} (ID {username}) jatuh tempo HARI INI ({jatuh_tempo}). Tagihan: {tagihan}. Mohon segera lakukan pembayaran. Terima kasih. - {perusahaan}';
  const T_LATE = 'Halo {name}, tagihan internet paket {paket} (ID {username}) sudah lewat jatuh tempo {hari} hari (jatuh tempo {jatuh_tempo}). Tunggakan: {tagihan}. Mohon segera dibayar agar layanan tidak terputus. - {perusahaan}';
  const T_LATE2 = 'Halo {name}, tagihan internet Anda (ID {username}) sudah menunggak {hari} hari. Tunggakan: {tagihan}. Layanan dapat diisolir sewaktu-waktu. Hubungi {perusahaan} bila ada kendala. Terima kasih.';
  const DEFAULTS = {
    enabled: false,
    steps: [{ offset: -3, template: T_BEFORE }, { offset: 0, template: T_TODAY }, { offset: 3, template: T_LATE }, { offset: 7, template: T_LATE2 }],
    hours: { from: 8, to: 20 }, graceDays: 2,
    // hanya global:
    maxPerRun: 100, delayMinMs: 1500, delayMaxMs: 4000, tz: 'Asia/Jakarta',
  };
  const POLICY_KEYS = ['enabled', 'steps', 'hours', 'graceDays'];
  const GLOBAL_ONLY = ['maxPerRun', 'delayMinMs', 'delayMaxMs', 'tz'];

  const readJson = (f, def) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return def; } };
  const writeJson = (f, v) => { fs.mkdirSync(dataDir, { recursive: true }); fs.writeFileSync(f, JSON.stringify(v, null, 2)); };
  const loadCfg = () => { const c = readJson(CFG, {}); return { global: c.global || {}, regions: c.regions || {} }; };
  const loadLog = () => {
    const l = readJson(LOG, {}); const out = { sent: l.sent || {}, attempts: l.attempts || {}, history: l.history || [], lastRun: l.lastRun || null };
    const cut = Date.now() - 120 * 86400000; // buang catatan lama
    Object.keys(out.sent).forEach((k) => { if (Date.parse(out.sent[k].at) < cut) delete out.sent[k]; });
    return out;
  };
  const fail = (res, e, code = 400) => res.status(code).json({ ok: false, error: (e && e.message) || String(e) });
  const isScoped = (u) => u.role !== 'admin' || (u.regions || []).length > 0;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const rp = (n) => 'Rp' + (Number(n) || 0).toLocaleString('id-ID');
  const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
  const dayDiff = (a, b) => Math.round((Date.parse(a + 'T00:00:00Z') - Date.parse(b + 'T00:00:00Z')) / 86400000);
  const regKey = (r) => String(r || '').toLowerCase();
  const mask = (p) => (p ? p.slice(0, 4) + '****' + p.slice(-3) : '');

  function localNow(tz) { // tanggal & jam di zona waktu operasional (jatuh tempo adalah tanggal lokal)
    const p = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' }).formatToParts(new Date());
    const g = (t) => p.find((x) => x.type === t).value;
    return { date: `${g('year')}-${g('month')}-${g('day')}`, hour: Number(g('hour')) };
  }

  // ---------- Pengaturan: bawaan < global < override wilayah ----------
  function effective(cfg, region) {
    const rk = Object.keys(cfg.regions).find((k) => regKey(k) === regKey(region));
    const e = { ...DEFAULTS, ...cfg.global, ...(rk ? cfg.regions[rk] : {}) };
    GLOBAL_ONLY.forEach((k) => { e[k] = cfg.global[k] !== undefined ? cfg.global[k] : DEFAULTS[k]; }); // opsi global tidak bisa ditimpa wilayah
    return e;
  }
  function cleanPolicy(b, isGlobal) {
    const o = {};
    if (b.enabled !== undefined) o.enabled = b.enabled === true || b.enabled === 'true';
    if (b.steps !== undefined) {
      if (!Array.isArray(b.steps) || b.steps.length < 1 || b.steps.length > 8) throw new Error('Tahap pengingat harus 1-8.');
      const seen = new Set();
      o.steps = b.steps.map((s) => {
        const offset = Number(s && s.offset); const template = String((s && s.template) || '').trim();
        if (!Number.isInteger(offset) || offset < -30 || offset > 60) throw new Error('Offset hari harus bilangan bulat -30 sampai 60 (negatif = sebelum jatuh tempo).');
        if (seen.has(offset)) throw new Error(`Offset ${offset} dobel.`); seen.add(offset);
        if (!template || template.length > 1000) throw new Error('Template wajib diisi (maks. 1000 karakter).');
        return { offset, template };
      }).sort((a, c) => a.offset - c.offset);
    }
    if (b.hours !== undefined) {
      const from = Number(b.hours && b.hours.from), to = Number(b.hours && b.hours.to);
      if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to > 24 || from >= to) throw new Error('Jam kirim tidak valid (0-24, dari < sampai).');
      o.hours = { from, to };
    }
    if (b.graceDays !== undefined) { const g = Number(b.graceDays); if (!Number.isInteger(g) || g < 0 || g > 7) throw new Error('Toleransi hari harus 0-7.'); o.graceDays = g; }
    if (isGlobal) {
      if (b.maxPerRun !== undefined) { const m = Number(b.maxPerRun); if (!Number.isInteger(m) || m < 1 || m > 1000) throw new Error('Maks. pesan per putaran 1-1000.'); o.maxPerRun = m; }
      const dmin = b.delayMinMs !== undefined ? Number(b.delayMinMs) : undefined, dmax = b.delayMaxMs !== undefined ? Number(b.delayMaxMs) : undefined;
      if (dmin !== undefined) { if (!(dmin >= 500 && dmin <= 30000)) throw new Error('Jeda minimum 500-30000 ms.'); o.delayMinMs = dmin; }
      if (dmax !== undefined) { if (!(dmax >= 500 && dmax <= 60000)) throw new Error('Jeda maksimum 500-60000 ms.'); o.delayMaxMs = dmax; }
      if (o.delayMinMs !== undefined && o.delayMaxMs !== undefined && o.delayMaxMs < o.delayMinMs) throw new Error('Jeda maksimum harus >= minimum.');
      if (b.tz !== undefined) { try { new Intl.DateTimeFormat('en', { timeZone: String(b.tz) }); } catch (e) { throw new Error('Zona waktu tidak dikenal.'); } o.tz = String(b.tz); }
    }
    return o;
  }

  // ---------- Data pendukung ----------
  function companyName(region) {
    const s = readJson(path.join(dataDir, 'app-settings.json'), {});
    const rg = s.regions && Object.entries(s.regions).find(([k]) => regKey(k) === regKey(region));
    return (rg && rg[1] && rg[1].company && rg[1].company.name) || (s.company && s.company.name) || (s.app && s.app.name) || 'Pulse';
  }
  function priceLookup() {
    const pr = readJson(path.join(dataDir, 'prices-region.json'), {}), pg = readJson(path.join(dataDir, 'prices.json'), {});
    return (region, profile) => {
      const rg = Object.entries(pr).find(([k]) => regKey(k) === regKey(region));
      const v = rg && rg[1] && rg[1][profile] != null ? rg[1][profile] : pg[profile];
      return Number(v) || 0;
    };
  }
  const render = (tpl, vars) => tpl.replace(/\{(\w+)\}/g, (_m, k) => (vars[k] != null ? String(vars[k]) : '')).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim();

  // ---------- Menyusun kandidat pengiriman ----------
  async function collect(opts) {
    const cfg = loadCfg(); const log = loadLog();
    const base = effective(cfg, '');
    const now = localNow(base.tz);
    const due = readJson(path.join(dataDir, 'due.json'), {});
    const priceOf = priceLookup();
    const routers = loadRouters();
    const failedRouters = [];
    const lists = await mapLimit(routers, 3, async (r) => { try { return await fetchCustomersTemp(r); } catch (e) { failedRouters.push({ id: r.id, label: r.label, error: (e && e.message) || String(e) }); return []; } });
    const owed = new Map(); // tunggakan nyata (cicilan sudah dikurangi) dari modul keuangan, bila tersedia
    if (typeof hooks.financeAging === 'function') {
      try { (await hooks.financeAging(now.date)).rows.forEach((r) => owed.set(`${r.username}|${regKey(r.region)}`, r.outstanding)); } catch (e) { /* pakai estimasi harga */ }
    }
    const stats = { customers: 0, noDue: 0, disabled: 0, outsideWindow: 0, noPhone: 0, notDue: 0, alreadySent: 0, gaveUp: 0 };
    const seen = new Set(); const cands = [];
    for (const arr of lists) for (const c of arr || []) {
      const dk = `${c.routerId}|${c.username}`; if (seen.has(dk)) continue; seen.add(dk);
      if (opts.filter && !opts.filter(c.region)) continue;
      stats.customers++;
      const dd = DATE_RE.test(due[c.username] || '') ? due[c.username] : '';
      if (!dd) { stats.noDue++; continue; }
      const eff = effective(cfg, c.region);
      if (!eff.enabled) { stats.disabled++; continue; }
      if (!opts.ignoreWindow && !(now.hour >= eff.hours.from && now.hour < eff.hours.to)) { stats.outsideWindow++; continue; }
      const offset = dayDiff(now.date, dd); // negatif = belum jatuh tempo
      const keyOf = (s) => `${c.username}|${regKey(c.region)}|${dd}|${s.offset}`;
      const maxSent = Math.max(-999, ...eff.steps.filter((s) => log.sent[keyOf(s)]).map((s) => s.offset));
      const elig = eff.steps.filter((s) => offset >= s.offset && offset <= s.offset + eff.graceDays && s.offset > maxSent);
      if (!elig.length) { if (eff.steps.some((s) => log.sent[keyOf(s)])) stats.alreadySent++; else stats.notDue++; continue; }
      const step = elig[elig.length - 1]; const key = keyOf(step);
      if ((log.attempts[key] || 0) >= 3) { stats.gaveUp++; continue; }
      const phone = normPhone(c.phone || '');
      if (!/^628\d{7,12}$/.test(phone)) { stats.noPhone++; continue; }
      const price = priceOf(c.region, c.profile);
      const amount = offset > 0 ? (owed.get(`${c.username}|${regKey(c.region)}`) || price * Math.max(1, Math.ceil(offset / 30))) : price;
      const text = render(step.template, { name: c.name || c.username, username: c.username, paket: c.profile || '-', wilayah: c.region || '', jatuh_tempo: dd, hari: Math.abs(offset), tagihan: amount ? rp(amount) : 'sesuai paket', perusahaan: companyName(c.region) });
      cands.push({ key, username: c.username, name: c.name || c.username, region: c.region || '', phone, offset, step: step.offset, due: dd, amount, text });
    }
    cands.sort((a, b) => regKey(a.region).localeCompare(regKey(b.region)) || b.offset - a.offset);
    return { cands, stats, failedRouters, cfg, log, base, now };
  }

  // ---------- Menjalankan ----------
  let running = false;
  async function runOnce({ source, dryRun, filter, ignoreWindow }) {
    if (running) throw new Error('Pengiriman sedang berjalan, coba lagi sebentar.');
    running = true;
    try {
      const { cands, stats, failedRouters, base } = await collect({ filter, ignoreWindow: ignoreWindow || !!dryRun });
      const batch = cands.slice(0, base.maxPerRun);
      const summary = { at: new Date().toISOString(), source, dryRun: !!dryRun, candidates: cands.length, deferred: Math.max(0, cands.length - batch.length), sent: 0, failed: 0, aborted: false, stats, failedRouters };
      if (dryRun) return { ...summary, preview: batch.map((x) => ({ username: x.username, name: x.name, region: x.region, phone: mask(x.phone), due: x.due, offset: x.offset, step: x.step, amount: x.amount, text: x.text })) };
      const log = loadLog(); let streak = 0;
      for (let i = 0; i < batch.length; i++) {
        const x = batch[i];
        const entry = { at: new Date().toISOString(), source, username: x.username, name: x.name, region: x.region, to: mask(x.phone), step: x.step, due: x.due };
        try {
          const wa = waConfigFor(x.region);
          if (!wa || !wa.apiUrl) throw new Error('Gateway WhatsApp belum diatur untuk wilayah ini.');
          await waSendRaw({ ...wa, target: x.phone }, x.text);
          log.sent[x.key] = { at: entry.at, step: x.step }; delete log.attempts[x.key];
          entry.ok = true; summary.sent++; streak = 0;
        } catch (e) {
          log.attempts[x.key] = (log.attempts[x.key] || 0) + 1;
          entry.ok = false; entry.error = String((e && e.message) || e).slice(0, 200); summary.failed++; streak++;
        }
        log.history.push(entry); if (log.history.length > 500) log.history = log.history.slice(-500);
        writeJson(LOG, { ...log, lastRun: log.lastRun });
        if (streak >= 5) { summary.aborted = true; break; } // gateway kemungkinan bermasalah: berhenti, coba lagi di putaran berikutnya
        if (i < batch.length - 1) await sleep(base.delayMinMs + Math.random() * Math.max(0, base.delayMaxMs - base.delayMinMs));
      }
      log.lastRun = summary; writeJson(LOG, log);
      return summary;
    } finally { running = false; }
  }

  // ---------- API ----------
  const scopeFilter = (req) => (isScoped(req.user) ? (r) => regionAllowed(req.user, r) : null);
  function regionParam(req, res, region) {
    if (isScoped(req.user) && (!region || !regionAllowed(req.user, region))) { fail(res, 'Pilih wilayah dalam akses akun Anda.', 403); return false; }
    return true;
  }

  app.get('/api/reminders/config', requireAuth, (req, res) => {
    const region = String(req.query.region || '').trim();
    if (!regionParam(req, res, region)) return;
    const cfg = loadCfg();
    const rk = Object.keys(cfg.regions).find((k) => regKey(k) === regKey(region));
    res.json({
      ok: true, region, defaults: DEFAULTS,
      global: isScoped(req.user) ? undefined : cfg.global,
      override: region && rk ? cfg.regions[rk] : undefined,
      effective: effective(cfg, region),
      placeholders: ['name', 'username', 'paket', 'wilayah', 'jatuh_tempo', 'hari', 'tagihan', 'perusahaan'],
    });
  });
  app.put('/api/reminders/config', requireAuth, (req, res) => {
    const b = req.body || {}; const region = String(b.region || '').trim();
    if (!region && isScoped(req.user)) return fail(res, 'Pengaturan global hanya untuk admin semua wilayah.', 403);
    if (!regionParam(req, res, region)) return;
    try {
      const cfg = loadCfg();
      if (!region) {
        cfg.global = { ...cfg.global, ...cleanPolicy(b.config || {}, true) };
      } else {
        const rk = Object.keys(cfg.regions).find((k) => regKey(k) === regKey(region)) || region;
        if (b.reset) delete cfg.regions[rk];
        else cfg.regions[rk] = { ...(cfg.regions[rk] || {}), ...cleanPolicy(b.config || {}, false) };
      }
      writeJson(CFG, cfg);
      audit(req, 'Ubah pengingat tagihan', region || 'global');
      res.json({ ok: true, effective: effective(cfg, region) });
    } catch (e) { fail(res, e); }
  });
  app.get('/api/reminders/preview', requireAuth, async (req, res) => { // siapa yang akan dikirimi (tanpa mengirim)
    const region = String(req.query.region || '').trim();
    if (region && !regionParam(req, res, region)) return;
    try {
      const f = scopeFilter(req);
      res.json({ ok: true, ...(await runOnce({ source: 'preview', dryRun: true, filter: region ? (r) => regKey(r) === regKey(region) && (!f || f(r)) : f })) });
    } catch (e) { fail(res, e, 409); }
  });
  app.post('/api/reminders/run', requireAuth, async (req, res) => { // kirim sekarang (manual)
    const region = String((req.body || {}).region || '').trim();
    if (isScoped(req.user) && !region) return fail(res, 'Pilih wilayah dalam akses akun Anda.', 403);
    if (region && !regionParam(req, res, region)) return;
    try {
      const f = scopeFilter(req);
      const out = await runOnce({ source: 'manual:' + req.user.username, ignoreWindow: (req.body || {}).ignoreWindow === true, filter: region ? (r) => regKey(r) === regKey(region) && (!f || f(r)) : f });
      audit(req, 'Kirim pengingat tagihan', `${region || 'semua'}: ${out.sent} terkirim, ${out.failed} gagal`);
      res.json({ ok: true, ...out });
    } catch (e) { fail(res, e, 409); }
  });
  app.get('/api/reminders/history', requireAuth, (req, res) => {
    const log = loadLog(); const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 100, 1), 500);
    const f = scopeFilter(req); const region = String(req.query.region || '').trim();
    const rows = log.history.filter((h) => (!f || f(h.region)) && (!region || regKey(h.region) === regKey(region))).slice(-limit).reverse();
    res.json({ ok: true, lastRun: isScoped(req.user) ? undefined : log.lastRun, running, data: rows });
  });

  // ---------- Penjadwal ----------
  if (process.env.REMINDER_DISABLED !== 'true') {
    const tick = async () => {
      if (global.__pulseLocked && global.__pulseLocked()) return; // lisensi terkunci
      try {
        const cfg = loadCfg();
        if (!cfg.global.enabled && !Object.values(cfg.regions).some((r) => r && r.enabled)) return;
        const out = await runOnce({ source: 'auto' });
        if (out.sent || out.failed) console.log(`[reminder] terkirim ${out.sent}, gagal ${out.failed}${out.aborted ? ' (dihentikan: gateway bermasalah)' : ''}`);
      } catch (e) { if (!/sedang berjalan/.test(e.message)) console.error('[reminder]', e.message); }
    };
    setTimeout(tick, 60000).unref();
    setInterval(tick, 15 * 60000).unref();
  }
  hooks.reminderRun = runOnce; // untuk modul lain / pengujian
};
