// Modul tambahan Pulse: wilayah (dropdown), WA/Telegram per wilayah, template & broadcast,
// paket internet (PPP profile), tambah pelanggan, anomali login, log aktivitas, ubah akun lengkap.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

module.exports = function setup(ctx) {
  const {
    hooks, app, api, requireAuth, loadUsers, saveUsers, loadRouters, saveRouters, visibleRouters,
    fetchCustomersTemp, waSendRaw, telegramSendRaw, regionAllowed, hashPassword, checkContact,
    normPhone, effectiveUser, publicUser, mapWithConcurrency, parseCustomerComment, dataDir,
    connectWithCreds, safeClose, rosWrite,
  } = ctx;

  const rd = (f, d) => { try { return JSON.parse(fs.readFileSync(path.join(dataDir, f), 'utf8')); } catch (e) { return d; } };
  const wr = (f, v) => { fs.mkdirSync(dataDir, { recursive: true }); fs.writeFileSync(path.join(dataDir, f), JSON.stringify(v, null, 2)); };
  const norm = (x) => String(x || '').trim().toLowerCase();
  const isAdmin = (req) => req.user && req.user.role === 'admin';
  const fail = (res, e, code = 500) => res.status(code).json({ ok: false, error: (e && e.message) || String(e) });

  // ---------- Log aktivitas ----------
  function audit(req, action, detail) {
    try {
      const l = rd('audit.json', []);
      const who = (req && req.user && req.user.username) || (req && req.session && req.session.user && req.session.user.username) || '-';
      const scope = req && req.user && (req.user.regions || []).length ? req.user.regions : undefined; // wilayah pelaku (untuk log per tenant)
      l.unshift({ t: new Date().toISOString(), user: who, action, detail: detail || '', ...(scope ? { scope } : {}) });
      wr('audit.json', l.slice(0, 1000));
    } catch (e) { /* log tidak boleh mengganggu proses utama */ }
  }
  app.get('/api/logs', (req, res) => {
    const limit = Math.min(parseInt(req.query.limit, 10) || 200, 1000);
    let rows = rd('audit.json', []);
    // Admin wilayah: hanya aktivitas akun di wilayahnya (dirinya + operatornya); aktivitas admin pusat/wilayah lain tidak terlihat
    if (isScopedUser(req)) rows = rows.filter((e) => Array.isArray(e.scope) && e.scope.some((r) => regionAllowed(req.user, r)));
    res.json({ ok: true, data: rows.slice(0, limit) });
  });

// ---------- Daerah pelanggan (terpisah dari Wilayah akun/router) ----------
  // areas.json = daftar [{id,name}] ; customer-areas.json = { username: namaArea }
  const loadAreas = () => rd('areas.json', []);
  const saveAreas = (a) => wr('areas.json', a);
  const areaByName = (n) => loadAreas().find((a) => norm(a.name) === norm(n));
  function setCustomerArea(username, area) {
    const m = rd('customer-areas.json', {});
    if (area) m[username] = area; else delete m[username];
    wr('customer-areas.json', m);
  }
  // Daerah terikat ke satu wilayah (area.region). Area lama tanpa wilayah = "umum" (terlihat semua akun,
  // hanya admin semua-wilayah yang boleh mengubah/memberinya wilayah). Nama daerah tetap unik secara global.
  const areaVisible = (req, a) => !a.region || regionAllowed(req.user, a.region);
  const isScopedUser = (req) => !!req.user && (req.user.role !== 'admin' || (req.user.regions || []).length > 0);
  const areaEditable = (req, a) => (a.region ? regionAllowed(req.user, a.region) : !isScopedUser(req));
  const cleanAreaName = (v) => String(v || '').trim().replace(/\s+/g, ' ');
  const areaNameErr = (name) => (!name ? 'Nama daerah wajib diisi.' : (name.length > 60 || /[|=]/.test(name)) ? 'Nama daerah maksimal 60 karakter dan tanpa tanda | atau =.' : '');
  // Daerah boleh dipakai pelanggan di wilayah tertentu? (area umum boleh di mana saja)
  const areaFitsRegion = (area, region) => !area.region || norm(area.region) === norm(region);
  app.get('/api/areas', (req, res) => {
    const m = rd('customer-areas.json', {});
    const cnt = {}; Object.values(m).forEach((n) => { cnt[norm(n)] = (cnt[norm(n)] || 0) + 1; });
    const only = norm(req.query.region);
    // Daftar akun yang dibatasi ke wilayah daerah ini: hanya dikirim ke admin semua-wilayah (yang memang boleh melihat daftar akun)
    const withAcc = !isScopedUser(req);
    const scopedUsers = withAcc ? loadUsers().map((u) => effectiveUser(u)).filter((e) => e.regions.length) : [];
    const accountsOf = (region) => (region ? scopedUsers.filter((e) => e.regions.some((r) => norm(r) === norm(region))).map((e) => e.username) : null);
    const list = loadAreas()
      .filter((a) => areaVisible(req, a))
      .filter((a) => !only || !a.region || norm(a.region) === only)
      .map((a) => ({ id: a.id, name: a.name, region: a.region || '', orphan: !!a.region && !regionByName(a.region), customers: cnt[norm(a.name)] || 0, ...(withAcc ? { accounts: accountsOf(a.region) } : {}) }))
      .sort((x, y) => (x.region || '').localeCompare(y.region || '', 'id') || x.name.localeCompare(y.name, 'id', { numeric: true }));
    res.json({ ok: true, data: list });
  });
  app.post('/api/areas', (req, res) => {
    const name = cleanAreaName(req.body && req.body.name);
    const err = areaNameErr(name); if (err) return fail(res, err, 400);
    const regIn = String((req.body && req.body.region) || '').trim();
    const reg = regIn ? regionByName(regIn) : null;
    if (!reg) return fail(res, 'Pilih wilayah untuk daerah ini.', 400);
    if (!regionAllowed(req.user, reg.name)) return fail(res, 'Wilayah di luar akses akun Anda.', 403);
    const all = loadAreas();
    if (all.some((a) => norm(a.name) === norm(name))) return fail(res, 'Daerah sudah ada.', 400);
    const a = { id: crypto.randomUUID(), name, region: reg.name };
    all.push(a); saveAreas(all);
    audit(req, 'Tambah daerah', `${name} (${reg.name})`);
    res.json({ ok: true, data: a });
  });
  app.put('/api/areas/:id', (req, res) => {
    const all = loadAreas(); const a = all.find((x) => x.id === req.params.id);
    if (!a || !areaVisible(req, a)) return fail(res, 'Daerah tidak ditemukan.', 404);
    if (!areaEditable(req, a)) return fail(res, 'Daerah ini di luar wilayah akun Anda.', 403);
    const body = req.body || {};
    const m = rd('customer-areas.json', {});
    const used = Object.values(m).filter((n) => norm(n) === norm(a.name)).length;
    const name = body.name !== undefined ? cleanAreaName(body.name) : a.name;
    const err = areaNameErr(name); if (err) return fail(res, err, 400);
    if (all.some((x) => x.id !== a.id && norm(x.name) === norm(name))) return fail(res, 'Daerah sudah ada.', 400);
    if (body.region !== undefined && norm(body.region) !== norm(a.region)) {
      const reg = regionByName(String(body.region || '').trim());
      if (!reg) return fail(res, 'Pilih wilayah dari daftar.', 400);
      if (!regionAllowed(req.user, reg.name)) return fail(res, 'Wilayah di luar akses akun Anda.', 403);
      const stale = a.region && !regionByName(a.region); // wilayah lama sudah diganti/dihapus -> boleh diperbaiki
      if (a.region && used && !stale) return fail(res, `Wilayah tidak bisa dipindah, masih dipakai ${used} pelanggan. Pindahkan pelanggannya dulu.`, 400);
      a.region = reg.name;
    }
    const old = a.name; a.name = name; saveAreas(all);
    let ch = false;
    Object.keys(m).forEach((u) => { if (norm(m[u]) === norm(old)) { m[u] = name; ch = true; } });
    if (ch) wr('customer-areas.json', m);
    audit(req, 'Edit daerah', `${old} → ${name}${a.region ? ' (' + a.region + ')' : ''}`);
    res.json({ ok: true });
  });
  app.delete('/api/areas/:id', (req, res) => {
    const all = loadAreas(); const a = all.find((x) => x.id === req.params.id);
    if (!a || !areaVisible(req, a)) return fail(res, 'Daerah tidak ditemukan.', 404);
    if (!areaEditable(req, a)) return fail(res, 'Daerah ini di luar wilayah akun Anda.', 403);
    const m = rd('customer-areas.json', {});
    const used = Object.values(m).filter((n) => norm(n) === norm(a.name)).length;
    if (used) return fail(res, `Masih dipakai ${used} pelanggan. Pindahkan pelanggannya dulu.`, 400);
    saveAreas(all.filter((x) => x.id !== a.id));
    audit(req, 'Hapus daerah', a.name);
    res.json({ ok: true });
  });

  const delAreaOf = (u) => { const m = rd('customer-areas.json', {}); if (m[u] !== undefined) { delete m[u]; wr('customer-areas.json', m); } };

  // ---------- Wilayah ----------
  const newRegion = (name) => ({
    id: crypto.randomUUID(), name,
    wa: { enabled: false, apiUrl: '', apiKey: '', target: '', authHeader: 'Authorization', authPrefix: '', targetField: 'target', messageField: 'message', contentType: 'json' },
    telegram: { enabled: false, botToken: '', chatId: '' },
    acs: { url: '', user: '', password: '', onlineThresholdSec: 600 },
  });
  function loadRegions() {
    let r = rd('regions.json', null);
    if (!r) { // migrasi: ambil wilayah yang sudah terlanjur dipakai router & akun
      const names = new Map();
      loadRouters().forEach((x) => { if (x.region && x.region.trim()) names.set(norm(x.region), x.region.trim()); });
      loadUsers().forEach((u) => (u.regions || []).forEach((n) => { if (n && n.trim()) names.set(norm(n), n.trim()); }));
      r = [...names.values()].map(newRegion);
      wr('regions.json', r);
    }
    return r;
  }
  const saveRegions = (r) => wr('regions.json', r);
  function pubRegion(r) {
    const { apiKey, ...wa } = r.wa; const { botToken, ...tg } = r.telegram;
    const { password: acsPass, ...acs } = r.acs || {};
    return { id: r.id, name: r.name, wa: { ...wa, hasApiKey: !!apiKey }, telegram: { ...tg, hasBotToken: !!botToken }, acs: { url: '', user: '', onlineThresholdSec: 600, ...acs, hasPassword: !!acsPass } };
  }
  const regionByName = (n) => loadRegions().find((r) => norm(r.name) === norm(n));

  // Dipakai background monitor untuk mengirim alarm ke kanal wilayah (fallback ke global bila kosong).
  hooks.regionNotify = (name) => {
    const r = regionByName(name);
    return r ? { wa: r.wa || null, telegram: r.telegram || null } : null;
  };

  app.get('/api/regions', (req, res) => {
    const all = loadRegions();
    if (isAdmin(req)) {
      const routers = loadRouters();
      return res.json({ ok: true, data: all.filter((r) => regionAllowed(req.user, r.name)).map((r) => ({ ...pubRegion(r), routers: routers.filter((x) => norm(x.region) === norm(r.name)).length })) });
    }
    res.json({ ok: true, data: all.filter((r) => regionAllowed(req.user, r.name)).map((r) => ({ id: r.id, name: r.name })) });
  });

  app.post('/api/regions', (req, res) => {
    if (isScopedUser(req)) return fail(res, 'Hanya admin semua wilayah yang boleh membuat wilayah.', 403);
    const name = String((req.body && req.body.name) || '').trim();
    if (!name) return fail(res, 'Nama wilayah wajib diisi.', 400);
    const all = loadRegions();
    if (all.some((r) => norm(r.name) === norm(name))) return fail(res, 'Nama wilayah sudah ada.', 400);
    const r = newRegion(name);
    all.push(r); saveRegions(all);
    audit(req, 'Tambah wilayah', name);
    res.json({ ok: true, data: pubRegion(r) });
  });

  app.put('/api/regions/:id', (req, res) => {
    const all = loadRegions();
    const r = all.find((x) => x.id === req.params.id);
    if (!r) return fail(res, 'Wilayah tidak ditemukan.', 404);
    if (isScopedUser(req) && !regionAllowed(req.user, r.name)) return fail(res, 'Wilayah ini di luar akses akun Anda.', 403);
    const b = req.body || {};
    if (b.name !== undefined && isScopedUser(req) && String(b.name).trim() !== r.name) return fail(res, 'Nama wilayah hanya bisa diubah admin semua wilayah.', 403);
    if (b.name !== undefined) {
      const name = String(b.name).trim();
      if (!name) return fail(res, 'Nama wilayah wajib diisi.', 400);
      if (all.some((x) => x.id !== r.id && norm(x.name) === norm(name))) return fail(res, 'Nama wilayah sudah ada.', 400);
      if (name !== r.name) { // ganti nama -> ikut mengubah router & akun yang memakainya
        const routers = loadRouters(); let ch = false;
        routers.forEach((x) => { if (norm(x.region) === norm(r.name)) { x.region = name; ch = true; } });
        if (ch) saveRouters(routers);
        const users = loadUsers(); let cu = false;
        users.forEach((u) => { if ((u.regions || []).some((n) => norm(n) === norm(r.name))) { u.regions = u.regions.map((n) => (norm(n) === norm(r.name) ? name : n)); cu = true; } });
        if (cu) saveUsers(users);
        const areasAll = loadAreas(); let ca = false; // daerah yang terikat wilayah ini ikut nama baru
        areasAll.forEach((a) => { if (a.region && norm(a.region) === norm(r.name)) { a.region = name; ca = true; } });
        if (ca) saveAreas(areasAll);
        if (hooks && hooks.renameCatalogRegion) hooks.renameCatalogRegion(r.name, name); // paket katalog ikut nama baru
        if (hooks && hooks.renameRegionSettings) hooks.renameRegionSettings(r.name, name); // override pengaturan wilayah ikut nama baru
        if (hooks && hooks.renameAcsRegion) hooks.renameAcsRegion(r.name, name); // penetapan wilayah ONT ikut nama baru
        r.name = name;
      }
    }
    if (b.wa) { // kunci API kosong = tidak diubah
      const keep = r.wa.apiKey;
      r.wa = { ...r.wa, ...b.wa, apiKey: b.wa.apiKey ? b.wa.apiKey : keep };
      delete r.wa.hasApiKey;
      r.wa.enabled = !!r.wa.enabled;
    }
    if (b.telegram) {
      const keep = r.telegram.botToken;
      r.telegram = { ...r.telegram, ...b.telegram, botToken: b.telegram.botToken ? b.telegram.botToken : keep };
      delete r.telegram.hasBotToken;
      r.telegram.enabled = !!r.telegram.enabled;
    }
    if (b.acs) { // ACS (GenieACS) wilayah ini; sandi kosong = tidak diubah
      const a = b.acs; const cur = r.acs || {};
      let url = String(a.url || '').trim().replace(/\/+$/, '');
      if (url && !/^https?:\/\//i.test(url)) url = 'http://' + url;
      if (url) { try { new URL(url); } catch (e) { return fail(res, 'URL ACS tidak valid. Contoh: http://127.0.0.1:7557', 400); } }
      const user = String(a.user || '').trim();
      const th = parseInt(a.onlineThresholdSec, 10);
      r.acs = { url, user, password: a.password ? String(a.password) : (url && user === (cur.user || '') ? (cur.password || '') : ''), onlineThresholdSec: th > 0 ? th : 600 };
    }
    saveRegions(all);
    audit(req, 'Edit wilayah', r.name);
    res.json({ ok: true, data: pubRegion(r) });
  });

  app.delete('/api/regions/:id', (req, res) => {
    const all = loadRegions();
    const r = all.find((x) => x.id === req.params.id);
    if (!r) return fail(res, 'Wilayah tidak ditemukan.', 404);
    if (isScopedUser(req)) return fail(res, 'Hanya admin semua wilayah yang boleh menghapus wilayah.', 403);
    const usedR = loadRouters().filter((x) => norm(x.region) === norm(r.name)).length;
    const usedU = loadUsers().filter((u) => (u.regions || []).some((n) => norm(n) === norm(r.name))).length;
    if (usedR || usedU) return fail(res, `Wilayah masih dipakai ${usedR} router dan ${usedU} akun. Pindahkan dulu.`, 400);
    const usedP = hooks && hooks.catalogCount ? hooks.catalogCount(r.name) : 0;
    if (usedP) return fail(res, `Wilayah masih punya ${usedP} paket di Paket Internet. Hapus paketnya dulu.`, 400);
    saveRegions(all.filter((x) => x.id !== r.id));
    if (hooks && hooks.dropRegionSettings) hooks.dropRegionSettings(r.name);
    audit(req, 'Hapus wilayah', r.name);
    res.json({ ok: true });
  });

  app.post('/api/regions/:id/test', async (req, res) => {
    const r = loadRegions().find((x) => x.id === req.params.id);
    if (!r) return fail(res, 'Wilayah tidak ditemukan.', 404);
    if (isScopedUser(req) && !regionAllowed(req.user, r.name)) return fail(res, 'Wilayah ini di luar akses akun Anda.', 403);
    const { channel, to } = req.body || {};
    try {
      if (channel === 'wa') await waSendRaw({ ...r.wa, target: to ? normPhone(to) : r.wa.target }, `✅ Test WhatsApp wilayah ${r.name} dari Pulse berhasil.`);
      else if (channel === 'telegram') await telegramSendRaw(r.telegram, `✅ Test Telegram wilayah ${r.name} dari Pulse berhasil.`);
      else return fail(res, 'channel harus "wa" atau "telegram".', 400);
      audit(req, 'Tes kirim ' + channel, r.name);
      res.json({ ok: true });
    } catch (e) { fail(res, e); }
  });

  // ---------- Template pesan ----------
  // Kategori: reminder, expired, promo, info, umum. Tiap kategori boleh punya satu template "default".
  const TPL_CATS = ['reminder', 'expired', 'promo', 'info', 'umum'];
  const setDefaultTpl = (list, t) => { list.forEach((x) => { if ((x.category || 'umum') === t.category) x.isDefault = false; }); t.isDefault = true; };
  const SEED_TEMPLATES = [
    { name: 'Notifikasi Expired Peringatan', category: 'expired', isDefault: true, body: '⚠️ *PERINGATAN ISOLIR* ⚠️\n\nYth. {name},\n\nLayanan internet Anda dengan username {username} telah ISOLIR karena masa aktif berakhir.\n\nSegera lakukan pembayaran untuk mengaktifkan kembali layanan Anda.\n\nTerima kasih.' },
    { name: 'Ucapan Registrasi', category: 'info', isDefault: false, body: 'Selamat datang di {company}!\nTerima kasih telah melakukan pendaftaran layanan internet bersama kami.\n\nBerikut adalah detail pendaftaran Anda:\n\n🗓 Tanggal Pendaftaran: {install_date}\n👤 Nama: {name}\n📦 Paket: {package}\n💰 Tarif Bulanan: {package_price}\n📆 Jatuh Tempo Setiap Bulan: Tanggal {billing_day}\n\nTerima kasih telah bergabung bersama kami.' },
  ];
  app.get('/api/wa/templates', (req, res) => {
    let l = rd('templates.json', null);
    if (!l) { l = SEED_TEMPLATES.map((t) => ({ id: crypto.randomUUID(), ...t })); wr('templates.json', l); }
    res.json({ ok: true, data: l.map((t) => ({ ...t, category: t.category || 'umum', isDefault: !!t.isDefault })) });
  });
  app.post('/api/wa/templates', (req, res) => {
    const { name, body, category, isDefault } = req.body || {};
    if (!String(name || '').trim() || !String(body || '').trim()) return fail(res, 'Nama dan isi template wajib diisi.', 400);
    const l = rd('templates.json', []);
    const t = { id: crypto.randomUUID(), name: String(name).trim(), body: String(body), category: TPL_CATS.includes(category) ? category : 'umum', isDefault: false };
    l.push(t);
    if (isDefault) setDefaultTpl(l, t);
    wr('templates.json', l);
    audit(req, 'Tambah template', t.name);
    res.json({ ok: true, data: t });
  });
  app.put('/api/wa/templates/:id', (req, res) => {
    const l = rd('templates.json', []);
    const t = l.find((x) => x.id === req.params.id);
    if (!t) return fail(res, 'Template tidak ditemukan.', 404);
    const { name, body, category, isDefault } = req.body || {};
    if (!String(name || '').trim() || !String(body || '').trim()) return fail(res, 'Nama dan isi template wajib diisi.', 400);
    t.name = String(name).trim(); t.body = String(body);
    if (TPL_CATS.includes(category)) t.category = category;
    if (isDefault === true) setDefaultTpl(l, t); else if (isDefault === false) t.isDefault = false;
    wr('templates.json', l);
    audit(req, 'Edit template', t.name);
    res.json({ ok: true, data: t });
  });
  app.delete('/api/wa/templates/:id', (req, res) => {
    wr('templates.json', rd('templates.json', []).filter((x) => x.id !== req.params.id));
    audit(req, 'Hapus template', req.params.id);
    res.json({ ok: true });
  });


  // ---------- WhatsApp External API (vendor gateway, per wilayah/label) ----------
  const EVENTS = [
    ['expired', 'Pengingat Expired'], ['bill', 'Pengingat Tagihan'], ['otp', 'OTP'],
    ['register', 'Ucapan Registrasi'], ['paid', 'Ucapan Setelah Bayar'], ['ticket', 'Tiket'], ['ticketGroup', 'Tiket Group'],
  ];
  // Preset: mengisi endpoint, header auth, dan field JSON sesuai format vendor. Vendor lain -> pakai "Custom".
  const PRESETS = {
    fonnte: { label: 'Fonnte', endpoint: 'https://api.fonnte.com/send', authHeader: 'Authorization', authPrefix: '', target: 'target', container: '', messageField: 'message', extra: [] },
    wablas: { label: 'Wablas', endpoint: 'https://<domain-wablas-anda>/api/send-message', authHeader: 'Authorization', authPrefix: '', target: 'phone', container: '', messageField: 'message', extra: [] },
    starsender: { label: 'Starsender', endpoint: 'https://api.starsender.online/api/send', authHeader: 'Authorization', authPrefix: '', target: 'to', container: '', messageField: 'body', extra: [{ name: 'messageType', value: 'text' }] },
    watzap: { label: 'Watzap', endpoint: 'https://api.watzap.id/v1/send_message', authHeader: '', authPrefix: '', target: 'phone_no', container: '', messageField: 'message', extra: [{ name: 'api_key', value: '{api_key}' }, { name: 'number_key', value: '' }] },
    custom: { label: 'Custom', endpoint: '', authHeader: 'Authorization', authPrefix: '', target: 'target', container: '', messageField: 'message', extra: [] },
  };
  // Teks bawaan per event (dipakai saat template masih kosong)
  const DEFAULT_EVENT_TPL = {
    expired: '🚨 PEMBERITAHUAN PENTING 🚨\n\nKepada Yth. {name},\n\nLayanan internet Anda saat ini dalam status ISOLIR.\n\nDetail Layanan:\n- Username: {username}\n- Paket: {package}\n- Invoice: {invoice_id}\n- Periode: {period}\n- Tagihan: {full_amount}\n\n⚠️ SEGERA lakukan pembayaran untuk mengaktifkan kembali layanan Anda.\n\nLink Pembayaran:\n{payment_link}\n\nTerima kasih,\n{company_name}',
    bill: 'Kepada Yth. {name},\n\nDengan hormat,\n\nBerikut tagihan internet Anda:\n\nID Tagihan: {invoice_id}\nUsername: {username}\nPaket Internet: {package}\nPeriode: {period}\nJumlah Tagihan: {full_amount}\nJatuh Tempo: {due_date}\n\nLink Pembayaran:\n{payment_link}\n\nMohon melakukan pembayaran sebelum tanggal jatuh tempo. Terima kasih.\n\n{company_name}',
    otp: 'KODE OTP Anda Adalah : {otp}',
    register: 'Selamat datang di {company_name}!\n\nTerima kasih telah mendaftar layanan internet bersama kami.\n\nNama: {name}\nPaket: {package}\nTarif Bulanan: {package_price}\nJatuh Tempo Setiap Bulan: Tanggal {billing_day}\nBiaya Pasang: {install_fee}\n\nTerima kasih telah bergabung bersama kami.',
    paid: 'Terima kasih {name}, pembayaran tagihan Anda telah kami terima.\n\nID Tagihan: {invoice_id}\nPeriode: {period}\nJumlah: {full_amount}\n\nLayanan internet Anda kembali aktif. Terima kasih.\n\n{company_name}',
    ticket: 'Halo {name}, tiket gangguan Anda sudah kami terima.\n\nDetail: {customer_note}\n\nTim teknisi kami akan segera menindaklanjuti. Terima kasih.\n\n{company_name}',
    ticketGroup: 'Tiket gangguan baru dari {name} ({phone}).\n\nDetail: {customer_note}\n\n{company_name}',
  };
  const newEvent = (key) => ({
    enabled: false, vendorPreset: 'custom', endpoint: '', authHeader: 'Authorization', authPrefix: '', apiKey: '',
    auto: false, delayMin: 5, delayMax: 10,
    fields: [{ name: 'target', value: '{phone}' }],
    useContainer: true, containerName: 'message', individualMode: false, template: DEFAULT_EVENT_TPL[key] || '', items: [],
  });
  const newVendor = (name, label) => ({ id: crypto.randomUUID(), name: name || 'Vendor', label: label || '', events: Object.fromEntries(EVENTS.map(([k]) => [k, newEvent(k)])) });
  const loadVendors = () => {
    const l = rd('wa_vendors.json', []);
    l.forEach((v) => EVENTS.forEach(([k]) => {
      v.events[k] = { ...newEvent(k), ...(v.events[k] || {}) };
      if (!String(v.events[k].template || '').trim() && DEFAULT_EVENT_TPL[k]) v.events[k].template = DEFAULT_EVENT_TPL[k];
    }));
    return l;
  };
  const pubVendor = (v) => ({ ...v, events: Object.fromEntries(Object.entries(v.events).map(([k, e]) => { const { apiKey, ...r } = e; return [k, { ...r, hasApiKey: !!apiKey }]; })) });

  const SAMPLE = {
    id_customer: 'BR_1234', name: 'John Doe', phone: '08123456789', email: 'john@email.com', address: 'Jl. Contoh No. 123',
    username: 'johndoe', customer_note: 'Catatan', otp: '123456', wilayah_name: 'Jakarta Selatan',
    package: 'Paket 20 Mbps', package_price: 'Rp 150.000', invoice_id: 'INV-0001', period: 'Oktober 2026', full_amount: 'Rp 150.000',
    payment_link: 'https://contoh.id/bayar/INV-0001', install_date: '01-10-2026', billing_type: 'Prabayar', billing_day: '5',
    install_fee: '250.000', logistic: '0', app_email: 'john@email.com', apk: 'https://contoh.id/apk', company: 'ISP Anda', company_name: 'ISP Anda', due_date: '10-10-2026',
  };
  const companyName = () => { try { const st = rd('app-settings.json', {}) || {}; return String((st.company && st.company.name) || (st.app && st.app.name) || '').trim(); } catch (e) { return ''; } };
  const fill = (tpl, vars) => String(tpl == null ? '' : tpl).replace(/\{(\w+)\}/g, (m, k) => (vars[k] === undefined ? m : vars[k]));
  const rnd = (a, b) => Math.round(a + Math.random() * Math.max(0, b - a)) * 1000;

  // Bangun request dari konfigurasi event. Dipakai tombol Tes, dan bisa dipanggil modul lain.
  function buildRequest(ev, vars) {
    const headers = { 'Content-Type': 'application/json' };
    if (ev.authHeader && ev.apiKey) headers[ev.authHeader] = (ev.authPrefix ? ev.authPrefix + ' ' : '') + ev.apiKey;
    const v = { ...vars, api_key: ev.apiKey || '' };
    const payload = {};
    (ev.fields || []).forEach((f) => { if (String(f.name || '').trim()) payload[f.name.trim()] = fill(f.value, v); });
    if (ev.useContainer && String(ev.containerName || '').trim()) {
      if (ev.individualMode) {
        const o = {}; (ev.items || []).forEach((f) => { if (String(f.name || '').trim()) o[f.name.trim()] = fill(f.value, v); });
        payload[ev.containerName.trim()] = o;
      } else payload[ev.containerName.trim()] = fill(ev.template, v);
    }
    return { url: ev.endpoint, headers, body: JSON.stringify(payload), payload };
  }
  async function sendEvent(ev, vars) {
    if (!ev.endpoint) throw new Error('Endpoint URL belum diisi.');
    const r = buildRequest(ev, vars);
    const res = await fetch(r.url, { method: 'POST', headers: r.headers, body: r.body, signal: AbortSignal.timeout(15000) });
    const text = await res.text();
    if (!res.ok) throw new Error(`Vendor merespon ${res.status}: ${text.slice(0, 200)}`);
    return text;
  }

  app.get('/api/wa/external/meta', (req, res) => res.json({ ok: true, events: EVENTS.map(([key, label]) => ({ key, label })), presets: PRESETS, sample: { ...SAMPLE, company_name: companyName() || SAMPLE.company_name } }));
  // Status gateway WhatsApp yang siap dipakai (dipakai modal Generate Invoice). Vendor aktif untuk event tagihan
  // atau gateway wilayah lama. Tidak membocorkan API key / endpoint.
  const eventReady = (e) => !!(e && e.enabled && String(e.endpoint || '').trim());
  function pickVendorEvent(events) {
    const list = loadVendors();
    for (const ev of events) for (const v of list) { const cfg = v.events[ev]; if (eventReady(cfg)) return { vendor: v, event: ev, cfg }; }
    return null;
  }
  app.get('/api/wa/send-status', (req, res) => {
    const evs = ['bill', 'expired'];
    const vendors = loadVendors().map((v) => ({ id: v.id, name: v.name, label: v.label || '', events: evs.filter((k) => eventReady(v.events[k])) })).filter((v) => v.events.length);
    const regions = loadRegions().filter((r) => regionAllowed(req.user, r.name) && r.wa && r.wa.apiUrl && r.wa.enabled !== false).map((r) => r.name);
    res.json({ ok: true, vendors, regions });
  });
  app.get('/api/wa/external', (req, res) => res.json({ ok: true, data: loadVendors().map(pubVendor) }));
  app.post('/api/wa/external', (req, res) => {
    const { name, label } = req.body || {};
    if (!String(name || '').trim()) return fail(res, 'Nama vendor wajib diisi.', 400);
    const l = loadVendors(); const v = newVendor(String(name).trim(), String(label || '').trim());
    l.push(v); wr('wa_vendors.json', l);
    audit(req, 'Tambah vendor WA', v.name);
    res.json({ ok: true, data: pubVendor(v) });
  });
  app.put('/api/wa/external/:id', (req, res) => {
    const l = loadVendors(); const v = l.find((x) => x.id === req.params.id);
    if (!v) return fail(res, 'Vendor tidak ditemukan.', 404);
    const b = req.body || {};
    if (typeof b.name === 'string' && b.name.trim()) v.name = b.name.trim();
    if (typeof b.label === 'string') v.label = b.label.trim();
    if (b.event && EVENTS.some(([k]) => k === b.event) && b.config) {
      const old = v.events[b.event]; const c = b.config;
      const clean = (a) => (Array.isArray(a) ? a.map((f) => ({ name: String(f.name || ''), value: String(f.value == null ? '' : f.value) })) : []);
      const dmin = Math.max(5, parseInt(c.delayMin, 10) || 5);
      const dmax = Math.max(10, dmin, parseInt(c.delayMax, 10) || 10);
      v.events[b.event] = {
        ...old,
        enabled: !!c.enabled, vendorPreset: PRESETS[c.vendorPreset] ? c.vendorPreset : 'custom',
        endpoint: String(c.endpoint || '').trim(), authHeader: String(c.authHeader || '').trim(), authPrefix: String(c.authPrefix || '').trim(),
        apiKey: c.apiKey ? String(c.apiKey).trim() : old.apiKey, // kosong = pertahankan key lama
        auto: !!c.auto, delayMin: dmin, delayMax: dmax,
        fields: clean(c.fields), useContainer: !!c.useContainer, containerName: String(c.containerName || '').trim(),
        individualMode: !!c.individualMode, template: String(c.template || ''), items: clean(c.items),
      };
    }
    wr('wa_vendors.json', l);
    audit(req, 'Edit vendor WA', `${v.name}${b.event ? ' / ' + b.event : ''}`);
    res.json({ ok: true, data: pubVendor(v) });
  });
  app.delete('/api/wa/external/:id', (req, res) => {
    wr('wa_vendors.json', loadVendors().filter((x) => x.id !== req.params.id));
    audit(req, 'Hapus vendor WA', req.params.id);
    res.json({ ok: true });
  });
  // Pratinjau payload (tanpa mengirim) dan tes kirim nyata ke satu nomor
  app.post('/api/wa/external/:id/preview', (req, res) => {
    const v = loadVendors().find((x) => x.id === req.params.id);
    const { event, config } = req.body || {};
    if (!v || !EVENTS.some(([k]) => k === event)) return fail(res, 'Vendor/event tidak valid.', 404);
    const ev = { ...v.events[event], ...(config || {}), apiKey: (config && config.apiKey) || v.events[event].apiKey };
    const r = buildRequest(ev, SAMPLE);
    const masked = { ...r.headers }; Object.keys(masked).forEach((k) => { if (k !== 'Content-Type') masked[k] = '••••••'; });
    res.json({ ok: true, url: r.url, headers: masked, payload: r.payload });
  });
  app.post('/api/wa/external/:id/test', async (req, res) => {
    const v = loadVendors().find((x) => x.id === req.params.id);
    const { event, to } = req.body || {};
    if (!v || !EVENTS.some(([k]) => k === event)) return fail(res, 'Vendor/event tidak valid.', 404);
    const phone = normPhone(to);
    if (!/^628\d{7,12}$/.test(phone)) return fail(res, 'Nomor tujuan tes tidak valid (contoh: 08123456789).', 400);
    try {
      const out = await sendEvent(v.events[event], { ...SAMPLE, phone });
      audit(req, 'Tes vendor WA', `${v.name} / ${event} -> ${phone}`);
      res.json({ ok: true, response: out.slice(0, 300) });
    } catch (e) { fail(res, e, 502); }
  });

  // ---------- Broadcast ----------
  const jobs = new Map();
  const VARS = (c) => ({ harga: (() => { const v = priceFor(c.profile, c.region); return v ? 'Rp ' + Number(v).toLocaleString('id-ID') : ''; })(), nama: c.name, name: c.name, username: c.username, paket: c.profile, package: c.profile, wilayah: c.region, wilayah_name: c.region, phone: c.phone, status: c.online ? 'online' : 'offline' });
  const render = (tpl, c) => String(tpl).replace(/\{(\w+)\}/g, (m, k) => { const v = VARS(c)[k]; return v === undefined ? m : v; });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  async function regionCustomers(req, regionName, filter) {
    const list = visibleRouters(req);
    const results = await mapWithConcurrency(list, 3, async (r) => { try { return await fetchCustomersTemp(r); } catch (e) { return []; } });
    let cs = [].concat(...results).filter((c) => norm(c.region) === norm(regionName));
    if (filter === 'online') cs = cs.filter((c) => c.online);
    if (filter === 'offline') cs = cs.filter((c) => !c.online);
    return cs;
  }

  app.post('/api/wa/broadcast', async (req, res) => {
    const { region, channel, message, filter, dryRun } = req.body || {};
    const reg = regionByName(region);
    if (!reg) return fail(res, 'Pilih wilayah terlebih dahulu.', 400);
    if (!regionAllowed(req.user, reg.name)) return fail(res, 'Wilayah di luar akses akun Anda.', 403);
    try {
      if (channel === 'telegram') {
        if (dryRun) return res.json({ ok: true, recipients: 1, note: 'Telegram dikirim ke grup/chat wilayah (1 pesan).' });
        if (!String(message || '').trim()) return fail(res, 'Isi pesan wajib diisi.', 400);
        await telegramSendRaw(reg.telegram, String(message).replace(/\{\w+\}/g, '').trim());
        audit(req, 'Broadcast Telegram', reg.name);
        return res.json({ ok: true, sent: 1 });
      }
      if (channel !== 'wa') return fail(res, 'Channel tidak dikenal.', 400);
      const cs = (await regionCustomers(req, reg.name, filter)).map((c) => ({ ...c, wa: normPhone(c.phone) })).filter((c) => /^628\d{7,12}$/.test(c.wa));
      if (dryRun) return res.json({ ok: true, recipients: cs.length });
      if (!String(message || '').trim()) return fail(res, 'Isi pesan wajib diisi.', 400);
      if (!reg.wa.apiUrl) return fail(res, 'WhatsApp wilayah ini belum diatur (menu Devices / Wilayah).', 400);
      if (!cs.length) return fail(res, 'Tidak ada pelanggan dengan nomor WhatsApp valid di wilayah ini.', 400);
      const job = { id: crypto.randomUUID(), total: cs.length, sent: 0, failed: 0, errors: [], done: false, owner: (req.user && req.user.id) || '' };
      jobs.set(job.id, job);
      audit(req, 'Broadcast WhatsApp', `${reg.name}: ${cs.length} penerima`);
      (async () => {
        for (const c of cs) {
          try { await waSendRaw({ ...reg.wa, target: c.wa }, render(message, c)); job.sent++; }
          catch (e) { job.failed++; if (job.errors.length < 5) job.errors.push(`${c.username}: ${e.message}`); }
          await sleep(1500); // jeda supaya nomor gateway tidak diblokir
        }
        job.done = true;
        setTimeout(() => jobs.delete(job.id), 3600000);
      })();
      res.json({ ok: true, jobId: job.id, total: job.total });
    } catch (e) { fail(res, e); }
  });
  app.get('/api/wa/broadcast/:id', (req, res) => {
    const j = jobs.get(req.params.id);
    if (!j || (isScopedUser(req) && j.owner && j.owner !== req.user.id)) return fail(res, 'Job tidak ditemukan.', 404);
    const { owner, ...pub } = j;
    res.json({ ok: true, ...pub });
  });

  // ---------- Paket internet (PPP profile) ----------
  // Daftar IP pool & parent queue untuk dropdown. Dipisah dari hitung pelanggan karena hitung secret
  // (ribuan baris) bisa timeout, dan timeout menutup koneksi bersama -> perintah lain yang sedang jalan ikut gagal.
  async function loadPoolsAndQueues(req) {
    const errors = [];
    const tryRun = async (label, cmd, params) => {
      try { return await api(req, cmd, params, 15000); }
      catch (e) {
        // sekali lagi tanpa proplist (beberapa versi RouterOS menolak properti tertentu)
        try { return await api(req, cmd, [], 15000); } catch (e2) { errors.push(`${label}: ${(e2 && e2.message) || e2}`); return []; }
      }
    };
    const pools = await tryRun('IP pool', '/ip/pool/print', ['=.proplist=name,ranges']);
    const qTree = await tryRun('Queue Tree', '/queue/tree/print', ['=.proplist=name']);
    const qSimple = await tryRun('Simple Queue', '/queue/simple/print', ['=.proplist=name,dynamic']);
    const queues = [
      ...qTree.filter((x) => x.name).map((x) => ({ name: x.name, type: 'Queue Tree' })),
      ...qSimple.filter((x) => x.dynamic !== 'true' && x.name).map((x) => ({ name: x.name, type: 'Simple Queue' })),
    ];
    return { pools: pools.filter((x) => x.name).map((x) => ({ name: x.name, ranges: x.ranges || '' })), queues, errors };
  }

  app.get('/api/ppp/profiles', requireAuth, async (req, res) => {
    try {
      // 1) paket (wajib) 2) pool & parent queue (berurutan, tiap error dilaporkan) 3) jumlah pelanggan (boleh gagal)
      const p = await api(req, '/ppp/profile/print', ['=.proplist=.id,name,rate-limit,local-address,remote-address,parent-queue'], 20000)
        .catch((e) => (e && e.code === 'CMD_TIMEOUT' ? Promise.reject(e) : api(req, '/ppp/profile/print', [], 20000)));
      const { pools, queues, errors } = await loadPoolsAndQueues(req);
      let usersOk = false; let s = [];
      try { s = await api(req, '/ppp/secret/print', ['=.proplist=profile'], 8000); usersOk = true; } catch (e) { s = []; }
      const cnt = {}; s.forEach((x) => { cnt[x.profile] = (cnt[x.profile] || 0) + 1; });
      const poolMap = {}; pools.forEach((x) => { poolMap[x.name] = x.ranges || ''; });
      const region = activeRegion(req);
      // Peta harga untuk klien (estimasi tagihan lintas wilayah): umum + harga tiap wilayah yang boleh dilihat akun ini
      const allReg = rd('prices-region.json', {}); const priceMap = { general: rd('prices.json', {}), regions: {} };
      Object.keys(allReg).forEach((k) => { if (regionAllowed(req.user, k) || !isScopedUser(req)) priceMap.regions[k] = allReg[k]; });
      res.json({
        ok: true,
        region,
        priceMap,
        pools,
        queues,
        optionErrors: errors, // pesan kalau daftar pool / parent queue gagal dimuat
        data: p.map((x) => ({ id: x['.id'], name: x.name, rateLimit: x['rate-limit'] || '', local: x['local-address'] || '', remote: x['remote-address'] || '', parentQueue: x['parent-queue'] && x['parent-queue'] !== 'none' ? x['parent-queue'] : '', remoteRanges: poolMap[x['remote-address']] || '', users: usersOk ? (cnt[x.name] || 0) : null, price: priceFor(x.name, region), priceSource: priceSource(x.name, region) })),
      });
    } catch (e) { fail(res, e); }
  });
  // Muat ulang hanya pilihan pool & parent queue (dipakai form saat daftar masih kosong)
  app.get('/api/ppp/profile-options', requireAuth, async (req, res) => {
    try { const r = await loadPoolsAndQueues(req); res.json({ ok: true, pools: r.pools, queues: r.queues, optionErrors: r.errors }); }
    catch (e) { fail(res, e); }
  });
  const profParams = (b) => {
    const p = [];
    if (b.rateLimit !== undefined) p.push('=rate-limit=' + String(b.rateLimit).trim());
    if (b.local) p.push('=local-address=' + String(b.local).trim());
    if (b.remote) p.push('=remote-address=' + String(b.remote).trim());
    // parent queue: kosong = 'none' (lepas dari parent)
    if (b.parentQueue !== undefined) p.push('=parent-queue=' + (String(b.parentQueue).trim() || 'none'));
    return p;
  };
  // Harga paket disimpan di Pulse (prices.json: nama paket -> rupiah per bulan), bukan di router.
  const parseMoney = (v) => { if (v === undefined || v === null || v === '') return NaN; let s = String(v).replace(/rp|\s/gi, ''); if (/^\d{1,3}(\.\d{3})+(,\d+)?$/.test(s)) s = s.replace(/\./g, '').replace(',', '.'); else s = s.replace(',', '.'); if (!/^\d+(\.\d+)?$/.test(s)) return NaN; return Math.round(Number(s)); };
  const parsePrice = (v) => (v === undefined || v === null || v === '' ? 0 : parseMoney(v));
  const setPrice = (name, price) => { const m = rd('prices.json', {}); if (price > 0) m[name] = price; else delete m[name]; wr('prices.json', m); };
  // ---- Multi-tenant: harga paket per wilayah ----
  // prices.json = harga umum (cadangan untuk semua wilayah); prices-region.json = { <wilayah huruf kecil>: { <paket>: harga } }.
  // Harga wilayah menang atas harga umum. Router tanpa wilayah memakai & menyimpan harga umum.
  const setRegionPrice = (region, name, price) => {
    const m = rd('prices-region.json', {}); const k = norm(region);
    m[k] = m[k] || {};
    if (price > 0) m[k][name] = price; else delete m[k][name];
    if (!Object.keys(m[k]).length) delete m[k];
    wr('prices-region.json', m);
  };
  // Harga yang dipakai untuk satu router/pelanggan di wilayah tertentu dari sisi akun: admin wilayah tidak boleh menyentuh harga umum
  function savePriceFor(req, region, name, price) {
    if (region) { setRegionPrice(region, name, price); return; }
    if (isScopedUser(req)) { const e = new Error('Router ini belum punya wilayah, harga umum hanya bisa diubah admin semua wilayah.'); e.status = 403; throw e; }
    setPrice(name, price);
  }
  const activeRegion = (req) => { const r = loadRouters().find((x) => x.id === req.session.activeRouterId); return r ? String(r.region || '').trim() : ''; };
  function priceFor(profile, region) {
    const rp = region ? (rd('prices-region.json', {})[norm(region)] || {}) : {};
    return Number(rp[profile]) > 0 ? Number(rp[profile]) : (Number(rd('prices.json', {})[profile]) || 0);
  }
  function priceSource(profile, region) {
    const rp = region ? (rd('prices-region.json', {})[norm(region)] || {}) : {};
    return Number(rp[profile]) > 0 ? 'wilayah' : (Number(rd('prices.json', {})[profile]) > 0 ? 'umum' : '');
  }
  if (hooks) hooks.setRegionPrice = setRegionPrice;
  if (hooks) hooks.priceOf = priceFor; // dipakai invoice.js (invoice & auto invoice mengikuti harga wilayah pelanggan)

  // Daftar paket + harga per wilayah (tanpa harus pindah router). Hanya router yang boleh dilihat akun ini.
  app.get('/api/packages', async (req, res) => {
    try {
      const only = req.query.region !== undefined ? String(req.query.region).trim() : null;
      const routers = visibleRouters(req).filter((r) => only === null || norm(r.region) === norm(only));
      const results = await mapWithConcurrency(routers, 3, async (r) => {
        let conn;
        try {
          conn = await connectWithCreds({ host: r.host, user: r.user, password: r.password || '', port: r.port, ssl: !!r.ssl });
          // paket lengkap seperti daftar router aktif; bila proplist ditolak (RouterOS tertentu) ulang tanpa proplist
          const rows = await rosWrite(conn, '/ppp/profile/print', ['=.proplist=name,rate-limit,local-address,remote-address,parent-queue'], 15000)
            .catch((e) => (e && e.code === 'CMD_TIMEOUT' ? Promise.reject(e) : rosWrite(conn, '/ppp/profile/print', [], 15000)));
          // pool & jumlah pelanggan boleh gagal: daftar paket tetap tampil
          const pools = await rosWrite(conn, '/ip/pool/print', ['=.proplist=name,ranges'], 8000).catch(() => []);
          let users = null;
          try { const sec = await rosWrite(conn, '/ppp/secret/print', ['=.proplist=profile'], 12000); users = {}; sec.forEach((x) => { users[x.profile] = (users[x.profile] || 0) + 1; }); } catch (e) { users = null; }
          return { r, ok: true, rows, pools, users };
        } catch (e) { return { r, ok: false, error: (e && e.message) || String(e), rows: [], pools: [], users: null }; }
        finally { if (conn) safeClose(conn); }
      });
      const regs = new Map();
      results.forEach(({ r, ok, error, rows, pools, users }) => {
        const key = norm(r.region);
        if (!regs.has(key)) regs.set(key, { region: String(r.region || '').trim(), routers: [], pk: new Map() });
        const g = regs.get(key);
        g.routers.push({ id: r.id, label: r.label, ok, error: ok ? undefined : error, total: rows.length });
        const poolMap = {}; (pools || []).forEach((x) => { if (x.name) poolMap[x.name] = x.ranges || ''; });
        rows.forEach((x) => {
          if (!x.name) return;
          const e = g.pk.get(x.name) || { name: x.name, rateLimit: x['rate-limit'] || '', local: '', remote: '', remoteRanges: '', parentQueue: '', users: null, routers: [] };
          // router pertama yang punya nilai menentukan tampilan; pelanggan dijumlahkan lintas router satu wilayah
          if (!e.local && x['local-address']) e.local = x['local-address'];
          if (!e.remote && x['remote-address']) { e.remote = x['remote-address']; e.remoteRanges = poolMap[x['remote-address']] || ''; }
          if (!e.parentQueue && x['parent-queue'] && x['parent-queue'] !== 'none') e.parentQueue = x['parent-queue'];
          if (users) e.users = (e.users || 0) + (users[x.name] || 0);
          e.routers.push(r.label); g.pk.set(x.name, e);
        });
      });
      const data = [...regs.values()].sort((a, b) => a.region.localeCompare(b.region)).map((g) => ({
        region: g.region, routers: g.routers,
        packages: [...g.pk.values()].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true })).map((p) => ({ ...p, price: priceFor(p.name, g.region), priceSource: priceSource(p.name, g.region) })),
        canEditPrice: !!g.region || !isScopedUser(req),
      }));
      res.json({ ok: true, regions: data });
    } catch (e) { fail(res, e); }
  });
  // Ubah harga satu paket untuk satu wilayah. price 0/kosong = hapus harga wilayah (kembali ke harga umum).
  app.put('/api/packages/price', (req, res) => {
    const b = req.body || {};
    const region = String(b.region || '').trim(); const name = String(b.profile || '').trim();
    if (!name) return fail(res, 'Nama paket wajib diisi.', 400);
    const price = parsePrice(b.price);
    if (Number.isNaN(price)) return fail(res, 'Harga paket tidak valid.', 400);
    if (region) {
      const reg = (rd('regions.json', []) || []).find((x) => norm(x.name) === norm(region));
      if (!reg) return fail(res, 'Wilayah tidak ditemukan.', 404);
      if (!regionAllowed(req.user, reg.name)) return fail(res, 'Wilayah ini di luar akses akun Anda.', 403);
    }
    try {
      savePriceFor(req, region, name, price);
      audit(req, 'Ubah harga paket', `${name}: ${price ? rupiah(price) : 'ikut harga umum'}${region ? ' (wilayah ' + region + ')' : ' (umum)'}`);
      res.json({ ok: true, price: priceFor(name, region), priceSource: priceSource(name, region) });
    } catch (e) { fail(res, e, e && e.status); }
  });
  const rupiah = (n) => 'Rp ' + Number(n || 0).toLocaleString('id-ID');
  app.post('/api/ppp/profiles', requireAuth, async (req, res) => {
    const b = req.body || {};
    const name = String(b.name || '').trim();
    if (!name) return fail(res, 'Nama paket wajib diisi.', 400);
    if (name.length > 64 || /[\x00-\x1f"]/.test(name)) return fail(res, 'Nama paket maksimal 64 karakter, tanpa tanda kutip ganda.', 400);
    const price = parsePrice(b.price);
    if (Number.isNaN(price)) return fail(res, 'Harga paket tidak valid.', 400);
    const region = activeRegion(req);
    if (!region && isScopedUser(req)) return fail(res, 'Router ini belum punya wilayah.', 403);
    const routers = routersForRegion(req, region);
    if (!routers.length) return fail(res, 'Tidak ada router aktif di wilayah ini.', 400);
    try {
      const errors = [];
      for (const r of routers) {
        try {
          await withRouter(req, r.id, async (x, call) => {
            const found = await call('/ppp/profile/print', ['?name=' + name, '=.proplist=.id']).catch(() => []);
            if (found.length) await call('/ppp/profile/set', ['=.id=' + found[0]['.id'], ...profParams(b)]);
            else await call('/ppp/profile/add', ['=name=' + name, ...profParams(b)]);
          });
        } catch (e) { errors.push(`${r.label || r.host}: ${(e && e.message) || e}`); }
      }
      if (errors.length === routers.length) return fail(res, errors.join('; '));
      savePriceFor(req, region, name, price);
      audit(req, 'Tambah paket', name + (price ? ` (${rupiah(price)}${region ? ', wilayah ' + region : ''})` : '') + ` — ${routers.length - errors.length}/${routers.length} router`);
      res.json({ ok: true, applied: routers.length - errors.length, routers: routers.length, errors });
    } catch (e) { fail(res, e, e && e.status); }
  });
  app.put('/api/ppp/profiles/:id', requireAuth, async (req, res) => {
    const b = req.body || {};
    const price = b.price === undefined ? undefined : parsePrice(b.price);
    if (Number.isNaN(price)) return fail(res, 'Harga paket tidak valid.', 400);
    const name = String(b.name || '').trim();
    if (!name) return fail(res, 'Nama paket wajib diisi.', 400);
    const region = activeRegion(req);
    if (price !== undefined && !region && isScopedUser(req)) return fail(res, 'Router ini belum punya wilayah.', 403);
    const routers = routersForRegion(req, region);
    if (!routers.length) return fail(res, 'Tidak ada router aktif di wilayah ini.', 400);
    try {
      const errors = [];
      for (const r of routers) {
        try {
          await withRouter(req, r.id, async (x, call) => {
            const found = await call('/ppp/profile/print', ['?name=' + name, '=.proplist=.id']).catch(() => []);
            if (found.length) await call('/ppp/profile/set', ['=.id=' + found[0]['.id'], ...profParams(b)]);
            else await call('/ppp/profile/add', ['=name=' + name, ...profParams(b)]);
          });
        } catch (e) { errors.push(`${r.label || r.host}: ${(e && e.message) || e}`); }
      }
      if (errors.length === routers.length) return fail(res, errors.join('; '));
      if (price !== undefined) savePriceFor(req, region, name, price);
      audit(req, 'Edit paket', name + (price ? ` (${rupiah(price)}${region ? ', wilayah ' + region : ''})` : '') + ` — ${routers.length - errors.length}/${routers.length} router`);
      res.json({ ok: true, applied: routers.length - errors.length, routers: routers.length, errors });
    } catch (e) { fail(res, e, e && e.status); }
  });

  // IP statik pelanggan = remote-address pada PPP secret (kosong = ambil dari pool paket)
  const IPV4_RE = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
  async function checkStaticIp(req, ip, exceptName, call) {
    if (!IPV4_RE.test(ip) || ip.startsWith('0.') || ip.startsWith('127.') || /^2(2[4-9]|[3-5]\d)\./.test(ip)) return 'IP statik tidak valid (contoh 10.20.30.40).';
    const run = call || ((cmd, params) => api(req, cmd, params));
    const rows = await run('/ppp/secret/print', ['?remote-address=' + ip, '=.proplist=name']).catch(() => []);
    const dup = rows.find((x) => x.name !== exceptName);
    return dup ? `IP ${ip} sudah dipakai pelanggan lain (${dup.name}).` : '';
  }

  // Koneksi sementara ke router tertentu (bukan hanya router yang sedang aktif di sesi).
  // Dipakai agar akun wilayah yang punya beberapa router bisa mengelola pelanggan di router mana pun.
  async function withRouter(req, routerId, fn) {
    const routers = visibleRouters(req, { includeDisabled: true }) || [];
    const want = String(routerId || '').trim();
    const r = (want && routers.find((x) => x.id === want)) || routers.find((x) => x.id === (req.session && req.session.activeRouterId));
    if (!r) { const e = new Error('Router pelanggan tidak ditemukan atau di luar akses akun Anda.'); e.status = 404; throw e; }
    if (r.enabled === false) { const e = new Error('Router sedang nonaktif.'); e.status = 400; throw e; }
    let conn = null;
    try {
      conn = await connectWithCreds({ host: r.host, user: r.user, password: r.password || '', port: r.port, ssl: !!r.ssl });
      const call = (cmd, params, ms) => rosWrite(conn, cmd, params, ms);
      return await fn(r, call);
    } finally { if (conn) safeClose(conn); }
  }

  // Semua router aktif dalam satu wilayah. Dipakai agar paket/profil yang dibuat
  // atau diubah langsung tersedia di semua router wilayah itu (bukan hanya router aktif).
  function routersForRegion(req, region) {
    const all = (loadRouters() || []).filter((r) => r.enabled !== false && regionAllowed(req.user, r.region));
    if (region) return all.filter((r) => norm(r.region) === norm(region));
    const active = all.find((r) => r.id === (req.session && req.session.activeRouterId));
    return active ? [active] : all.filter((r) => !norm(r.region));
  }

  // ---------- Tambah pelanggan (PPP secret) ----------
  const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
  const todayIso = () => new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 10); // WIB
  const utc = (iso) => { const [y, m, d] = iso.split('-').map(Number); return Date.UTC(y, m - 1, d); };
  const addMonths = (iso, n) => { // geser bulan, tanggal dijepit ke akhir bulan
    const [y, m, d] = iso.split('-').map(Number);
    const last = new Date(Date.UTC(y, m - 1 + n + 1, 0)).getUTCDate();
    return new Date(Date.UTC(y, m - 1 + n, Math.min(d, last))).toISOString().slice(0, 10);
  };
  const rupiah2 = (n) => 'Rp ' + Number(n || 0).toLocaleString('id-ID');
  const dmy = (iso) => iso.split('-').reverse().join('-');
  // Prorata = harga paket x (hari dari tanggal pasang sampai jatuh tempo) / (hari dalam satu siklus bulan), dibulatkan ke Rp 100
  function calcProrata(price, installDate, dueDate) {
    const days = Math.round((utc(dueDate) - utc(installDate)) / 86400000);
    const cycle = Math.round((utc(dueDate) - utc(addMonths(dueDate, -1))) / 86400000);
    if (days <= 0) return { error: 'Tanggal jatuh tempo harus setelah tanggal pasang agar prorata bisa dihitung.' };
    if (days >= cycle) return { amount: price, days: cycle, cycle };
    return { amount: Math.min(price, Math.round((price * days) / cycle / 100) * 100), days, cycle };
  }
  const regionWaCfg = (name) => { const r = (rd('regions.json', []) || []).find((x) => norm(x.name) === norm(name)); return r && r.wa && r.wa.apiUrl && r.wa.enabled !== false ? r.wa : null; };
  // Ucapan registrasi: pakai vendor WA (event "Ucapan Registrasi") bila aktif, kalau tidak pakai WhatsApp wilayah + template "Ucapan Registrasi".
  async function sendWelcomeWa(vars, regionName) {
    const vendor = loadVendors().find((v) => v.events.register && v.events.register.enabled && v.events.register.endpoint);
    if (vendor) { await sendEvent(vendor.events.register, vars); return; }
    const wa = regionWaCfg(regionName);
    if (!wa) throw new Error('WhatsApp wilayah belum diatur (menu Devices / Wilayah) dan vendor "Ucapan Registrasi" belum aktif.');
    const tpl = (rd('templates.json', null) || SEED_TEMPLATES).find((t) => norm(t.name) === 'ucapan registrasi') || SEED_TEMPLATES[1];
    await waSendRaw({ ...wa, target: vars.phone }, fill(tpl.body, vars));
  }

  // Hitung rencana tagihan awal (dipakai form untuk pratinjau & oleh POST)
  function signupPlan(b, profile) {
    const price = priceFor(profile, b.region);
    const installDate = DATE_RE.test(b.installDate || '') ? b.installDate : todayIso();
    const due = DATE_RE.test(b.due || '') ? b.due : '';
    const psbFree = b.psbFree === true || b.psbFree === 'true';
    const psbFee = psbFree ? 0 : Math.round(Number(String(b.psbFee == null ? '' : b.psbFee).replace(/[^\d.-]/g, '')) || 0);
    const prorata = b.prorata === true || b.prorata === 'true';
    if (prorata && hooks && hooks.policy && hooks.policy(b.region).prorata === false) return { error: 'Prorata dinonaktifkan di Pengaturan › Pengaturan Sistem & Kebijakan.' };
    if (psbFee < 0) return { error: 'Biaya PSB tidak boleh negatif.' };
    let pr = null;
    if (prorata) {
      if (!(price > 0)) return { error: 'Prorata butuh harga paket. Isi harga paket di menu Paket Internet dulu.' };
      if (!due) return { error: 'Prorata butuh tanggal jatuh tempo (tanggal tagihan bulanan).' };
      pr = calcProrata(price, installDate, due); if (pr.error) return { error: pr.error };
    }
    // Diskon: nominal (Rp) atau persen, berlaku untuk PSB / tagihan bulan pertama / semua tagihan awal
    const dType = b.discountType === 'percent' ? 'percent' : 'rp';
    const dVal = Math.max(0, Number(String(b.discountValue == null ? '' : b.discountValue).replace(/[^\d.]/g, '')) || 0);
    const dTarget = ['psb', 'monthly', 'all'].includes(b.discountTarget) ? b.discountTarget : 'all';
    if (dType === 'percent' && dVal > 100) return { error: 'Diskon persen maksimal 100%.' };
    const monthly = prorata ? pr.amount : price;
    const psbAmt = (psbFree || psbFee === 0) ? 0 : psbFee;
    let psbDisc = 0; let monDisc = 0;
    if (dVal > 0) {
      if (dType === 'percent') {
        if (dTarget !== 'monthly') psbDisc = Math.round((psbAmt * dVal) / 100);
        if (dTarget !== 'psb') monDisc = Math.round((monthly * dVal) / 100);
      } else if (dTarget === 'psb') psbDisc = Math.min(dVal, psbAmt);
      else if (dTarget === 'monthly') monDisc = Math.min(dVal, monthly);
      else { psbDisc = Math.min(dVal, psbAmt); monDisc = Math.min(dVal - psbDisc, monthly); } // nominal "semua": habiskan di PSB dulu, sisanya ke bulanan
    }
    return { price, installDate, due, psbFree: psbFree || psbFee === 0, psbFee, prorata, pr, monthly, psbDisc, monDisc, discountType: dType, discountValue: dVal, discountTarget: dTarget };
  }

  // ---------- Batas client paket (maxClients) ----------
  // Pelanggan = username PPP secret unik di semua router tenant ini (akun RADIUS tidak terhitung). Router yang tak terjangkau memakai hitungan terakhir;
  // bila belum pernah terhitung sama sekali, penambahan tetap diizinkan (fail-open) supaya gangguan jaringan tidak menghentikan pendaftaran.
  const clientCache = { t: 0, n: null, per: new Map() };
  async function countClients(force) {
    if (!force && clientCache.n != null && Date.now() - clientCache.t < 60000) return clientCache.n;
    const routers = loadRouters();
    await mapWithConcurrency(routers, 3, async (r) => {
      let conn;
      try {
        conn = await connectWithCreds({ host: r.host, user: r.user, password: r.password || '', port: r.port, ssl: !!r.ssl });
        const rows = await rosWrite(conn, '/ppp/secret/print', ['=.proplist=name'], 15000);
        clientCache.per.set(r.id, new Set(rows.map((x) => x.name)));
      } catch (err) { /* pakai hitungan terakhir router ini */ }
      finally { if (conn) safeClose(conn); }
    });
    const ids = new Set(routers.map((r) => r.id)); const all = new Set();
    for (const [id, set] of clientCache.per) if (ids.has(id)) set.forEach((n) => all.add(n));
    clientCache.n = all.size; clientCache.t = Date.now(); global.__pulseClientsN = clientCache.n;
    return clientCache.n;
  }
  global.__pulseCountClients = countClients; // dipakai license.js untuk melapor jumlah client ke cloud
  async function clientLimitError() {
    const lic = typeof global.__pulseLicense === 'function' ? global.__pulseLicense() : null;
    if (!lic || lic.mode !== 'on' || lic.maxClients == null) return null;
    let n = await countClients(false);
    if (n >= lic.maxClients - 3) n = await countClients(true); // dekat batas: hitung ulang supaya akurat
    return n >= lic.maxClients ? `Batas paket ${lic.plan} tercapai (${lic.maxClients} pelanggan). Upgrade paket untuk menambah pelanggan.` : null;
  }

  app.post('/api/ppp/secrets', requireAuth, async (req, res) => {
    const b = req.body || {};
    const username = String(b.username || '').trim();
    if (!username || !b.password || !b.profile) return fail(res, 'Username, password, dan paket wajib diisi.', 400);
    const regName = String(b.region || '').trim();
    if (!regName || !regionByName(regName)) return fail(res, 'Pilih wilayah dari daftar.', 400);
    if (!regionAllowed(req.user, regName)) return fail(res, 'Wilayah di luar akses akun Anda.', 403);
    const phone = b.phone ? normPhone(b.phone) : '';
    if (b.phone && !/^628\d{7,12}$/.test(phone)) return fail(res, 'Nomor telepon tidak valid (contoh 08123456789).', 400);
    const sendWelcome = b.sendWelcome === true || b.sendWelcome === 'true';
    if (sendWelcome && !phone) return fail(res, 'Isi nomor WhatsApp pelanggan untuk mengirim ucapan registrasi, atau hapus centang kirim WA.', 400);
    const areaIn = String(b.area || '').trim(); const areaRow = areaIn ? areaByName(areaIn) : null;
    if (areaIn && !areaRow) return fail(res, 'Pilih daerah dari daftar.', 400);
    if (areaRow && !areaFitsRegion(areaRow, regName)) return fail(res, `Daerah ${areaRow.name} khusus wilayah ${areaRow.region}.`, 400);
    const sep = ` ${process.env.CUSTOMER_COMMENT_SEPARATOR || '|'} `;
    const custName = String(b.name || username).trim();
    const comment = [custName, regName, phone].filter((x, i) => i < 2 || x).join(sep);
    const staticIp = String(b.staticIp || '').trim();
    const due = String(b.due || '').trim();
    if (due && !DATE_RE.test(due)) return fail(res, 'Tanggal jatuh tempo tidak valid.', 400);
    const plan = signupPlan(b, b.profile);
    if (plan.error) return fail(res, plan.error, 400);
    const wantInvoices = b.createInvoices !== false && hooks && hooks.addInvoices;
    const limErr = await clientLimitError().catch(() => null);
    if (limErr) return fail(res, limErr, 402);
    try {
      if (staticIp) { const err = await checkStaticIp(req, staticIp, username); if (err) return fail(res, err, 400); }
      const params = ['=name=' + username, '=password=' + b.password, '=profile=' + b.profile, '=service=pppoe', '=comment=' + comment];
      if (staticIp) params.push('=remote-address=' + staticIp);
      await api(req, '/ppp/secret/add', params);
      if (clientCache.n != null) { clientCache.n++; global.__pulseClientsN = clientCache.n; }
      if (due) { const dm = rd('due.json', {}); dm[username] = due; wr('due.json', dm); }
      if (areaRow) setCustomerArea(username, areaRow.name);

      // Tagihan awal: Biaya Pasang (kalau PSB tidak gratis) + tagihan bulanan pertama (Prorata atau Perpanjangan penuh)
      const result = { ok: true, invoices: [], welcome: 'tidak dikirim', warnings: [] };
      let created = [];
      if (wantInvoices) {
        const cust = { username, name: custName, phone, region: regName, area: areaRow ? areaRow.name : '', profile: b.profile };
        const period = plan.installDate.slice(0, 7);
        const dueInv = plan.due || plan.installDate;
        const specs = [];
        if (!plan.psbFree) specs.push({ type: 'Biaya Pasang', period, description: 'Biaya Pasang Baru (PSB)', amount: plan.psbFee, discount: plan.psbDisc, dueDate: plan.installDate, customer: cust });
        if (plan.prorata) specs.push({ type: 'Prorata', period, description: `Prorata ${dmy(plan.installDate)} s/d ${dmy(plan.due)} (${plan.pr.days}/${plan.pr.cycle} hari)`, amount: plan.pr.amount, discount: plan.monDisc, dueDate: dueInv, noExtend: true, customer: cust });
        else if (plan.price > 0) specs.push({ type: 'Perpanjangan', period, description: 'Biaya Langganan Internet Bulan Pertama', amount: plan.price, discount: plan.monDisc, dueDate: dueInv, noExtend: true, customer: cust });
        else result.warnings.push('Harga paket belum diisi, tagihan bulanan tidak dibuat.');
        created = hooks.addInvoices(req, specs);
        result.invoices = created.map((x) => ({ code: x.code, type: x.type, total: x.total }));
      }

      if (sendWelcome) {
        const first = created[0];
        const vars = {
          ...SAMPLE, name: custName, username, phone, wilayah_name: regName, package: b.profile, package_price: rupiah2(plan.price),
          install_date: dmy(plan.installDate), billing_day: plan.due ? String(+plan.due.slice(8, 10)) : '-', billing_type: 'Prabayar',
          install_fee: plan.psbFree ? 'Gratis' : plan.psbFee.toLocaleString('id-ID'), company: (hooks && hooks.appSettings && hooks.appSettings(regName).company.name) || process.env.COMPANY_NAME || regName,
          invoice_id: first ? first.code : '', full_amount: first ? rupiah2(first.total) : '', period: plan.installDate.slice(0, 7),
          id_customer: username, address: '', customer_note: '', otp: '', payment_link: '', logistic: '0', app_email: '', apk: '',
        };
        try { await sendWelcomeWa(vars, regName); result.welcome = 'terkirim'; }
        catch (e) { result.welcome = 'gagal'; result.warnings.push('Ucapan registrasi WA gagal dikirim: ' + ((e && e.message) || e)); }
      }
      audit(req, 'Tambah pelanggan', `${username} (${regName}${areaRow ? ' / ' + areaRow.name : ''})` + (staticIp ? ` IP statik ${staticIp}` : '') + (due ? ` jatuh tempo ${due}` : '')
        + (created.length ? ` | invoice ${created.map((x) => x.code + ' ' + x.type).join(', ')}` : '') + (plan.psbFree ? ' | PSB gratis' : '') + (plan.psbDisc + plan.monDisc ? ` | diskon ${rupiah2(plan.psbDisc + plan.monDisc)}` : '') + (sendWelcome ? ` | WA registrasi ${result.welcome}` : ''));
      res.json(result);
    } catch (e) { fail(res, e); }
  });
  // Pratinjau tagihan awal untuk form (tanpa menyimpan apa pun)
  app.post('/api/ppp/signup-preview', requireAuth, (req, res) => {
    const b = req.body || {}; const plan = signupPlan(b, String(b.profile || ''));
    if (plan.error) return res.json({ ok: false, error: plan.error });
    res.json({ ok: true, price: plan.price, psbFee: plan.psbFee, psbFree: plan.psbFree, prorata: plan.prorata ? plan.pr : null, monthly: plan.monthly, psbDisc: plan.psbDisc, monDisc: plan.monDisc, total: plan.psbFee + plan.monthly - plan.psbDisc - plan.monDisc });
  });


  // ---------- Aksi massal pelanggan (hapus / expired / aktifkan / jatuh tempo) ----------
  const ISOLIR = String(process.env.ISOLIR_PROFILE || 'EXPIRE_PULSE').trim();
  // Halaman isolir: satu halaman yang sama untuk semua pelanggan (lihat isolir.js + isolir.html). MikroTik me-redirect HTTP pelanggan expired ke sini.
  require('../portal-pelanggan/isolir')();
  // Username milik tenant ini (dari router yang boleh dilihat akun). null = admin semua wilayah (tanpa filter).
  const namesCache = new Map();
  async function visibleUsernames(req) {
    if (!isScopedUser(req)) return null;
    const sets = await mapWithConcurrency(visibleRouters(req), 3, async (r) => {
      const hit = namesCache.get(r.id);
      if (hit && Date.now() - hit.t < 30000) return hit.names;
      let conn;
      try {
        conn = await connectWithCreds({ host: r.host, user: r.user, password: r.password || '', port: r.port, ssl: !!r.ssl });
        const rows = await rosWrite(conn, '/ppp/secret/print', ['=.proplist=name'], 15000);
        const names = new Set(rows.map((x) => x.name));
        namesCache.set(r.id, { t: Date.now(), names }); return names;
      } catch (e) { return hit ? hit.names : new Set(); }
      finally { if (conn) safeClose(conn); }
    });
    const all = new Set(); sets.forEach((s) => s.forEach((n) => all.add(n))); return all;
  }
  const pickBy = (obj, allow) => (allow ? Object.fromEntries(Object.entries(obj).filter(([k]) => allow.has(k))) : obj);
  app.get('/api/ppp/due', requireAuth, async (req, res) => {
    // Profil isolir/expired mengikuti profil router aktif (mis. prof-expire / EXPIRE_PULSE / EXPIRE),
    // bukan hanya env ISOLIR_PROFILE. Pelanggan berprofil isolir (termasuk yang sedang offline)
    // dikenali sebagai expired.
    const active = (visibleRouters(req, { includeDisabled: true }) || []).find((r) => r.id === req.session.activeRouterId) || null;
    const isoName = String((active && active.isolirProfile) || ISOLIR).trim();
    const isIso = (p) => { const s = String(p || '').trim(); return !!s && (s === isoName || /(expire|isolir)/i.test(s)); };
    // dua pencarian ini boleh gagal/lambat; dijalankan paralel dengan batas 10 detik agar halaman pelanggan tidak ikut tertahan
    const [expired, stopped] = await Promise.all([
      api(req, '/ppp/secret/print', ['=.proplist=name,profile,disabled'], 10000).then((r) => r.filter((x) => x.disabled !== 'true' && isIso(x.profile)).map((x) => x.name)).catch(() => []),
      api(req, '/ppp/secret/print', ['?disabled=yes', '=.proplist=name'], 10000).then((r) => r.map((x) => x.name)).catch(() => []),
    ]);
    const allow = await visibleUsernames(req).catch(() => new Set());
    res.json({ ok: true, data: pickBy(rd('due.json', {}), allow), expired, stopped, isolir: isoName });
  });
  app.post('/api/ppp/bulk', requireAuth, async (req, res) => {
    const b = req.body || {}; const action = b.action;
    const names = [...new Set((Array.isArray(b.usernames) ? b.usernames : []).map((x) => String(x)))].slice(0, 500);
    if (!['delete', 'expire', 'stop', 'activate', 'due'].includes(action)) return fail(res, 'Aksi tidak dikenal.', 400);
    if (!names.length) return fail(res, 'Pilih minimal satu pelanggan.', 400);
    if (action === 'delete' && !isAdmin(req)) return fail(res, 'Hanya admin yang boleh menghapus pelanggan.', 403);
    const due = String(b.due || '');
    if (action === 'due' && due && !/^\d{4}-\d{2}-\d{2}$/.test(due)) return fail(res, 'Tanggal jatuh tempo tidak valid.', 400);

    const done = []; const failed = [];
    const dueMap = rd('due.json', {}); const notes = rd('notes.json', {}); const orig = rd('expired.json', {});

    // ---------- Jatuh tempo: data lokal Pulse (tidak perlu konek router) ----------
    if (action === 'due') {
      try {
        const allow = await visibleUsernames(req).catch(() => null);
        for (const u of names) {
          if (allow && !allow.has(u)) { failed.push({ u, error: 'di luar wilayah akun' }); continue; }
          if (due) dueMap[u] = due; else delete dueMap[u];
          done.push(u);
        }
        wr('due.json', dueMap);
        // Invoice yang belum dibayar ikut disegarkan agar tampilannya langsung berubah.
        const inv = rd('invoices.json', null);
        if (inv && Array.isArray(inv.items)) {
          let touched = 0;
          for (const it of inv.items) {
            if (!it || !done.includes(it.username)) continue;
            if (it.status !== 'pending' && it.status !== 'debt') continue;
            if (due) { it.dueDate = due; touched++; } else if (it.dueDate) { delete it.dueDate; touched++; }
          }
          if (touched) wr('invoices.json', inv);
        }
        audit(req, 'Aksi massal: due', `${done.length} berhasil, ${failed.length} gagal (${due || 'dihapus'})`);
        return res.json({ ok: true, done: done.length, failed });
      } catch (e) { return fail(res, e); }
    }

    // ---------- Aksi router: kelompokkan pelanggan per router asal ----------
    // UI mengirim { username, routerId } supaya akun wilayah yang punya beberapa
    // router bisa mengelola pelanggan di router mana pun, bukan hanya router aktif.
    const targets = Array.isArray(b.targets) ? b.targets : [];
    const targetRouter = new Map();
    targets.forEach((t) => { if (t && t.username) targetRouter.set(String(t.username), String(t.routerId || '').trim()); });
    const routers = visibleRouters(req, { includeDisabled: true }) || [];
    const activeId = String((req.session && req.session.activeRouterId) || '');
    const pickRouter = (routerId) => (routerId && routers.find((r) => r.id === routerId))
      || routers.find((r) => r.id === activeId) || null;
    const groups = new Map();
    for (const u of names) {
      const router = pickRouter(targetRouter.get(u));
      if (!router) { failed.push({ u, error: 'router tidak ditemukan atau di luar akses akun' }); continue; }
      if (router.enabled === false) { failed.push({ u, error: 'router sedang nonaktif' }); continue; }
      if (!groups.has(router.id)) groups.set(router.id, { router, names: [] });
      groups.get(router.id).names.push(u);
    }

    try {
      for (const { router, names: groupNames } of groups.values()) {
        const isolir = String(router.isolirProfile || ISOLIR).trim() || ISOLIR;
        try {
          await withRouter(req, router.id, async (r, call) => {
            if (action === 'expire') {
              const pf = await call('/ppp/profile/print', ['?name=' + isolir, '=.proplist=name']).catch(() => []);
              if (!pf.length) {
                groupNames.forEach((u) => failed.push({ u, error: `profil isolir "${isolir}" belum ada di router ${router.label || router.host}` }));
                return;
              }
            }
            const rows = await call('/ppp/secret/print', ['=.proplist=.id,name,comment,profile,disabled']);
            const byName = new Map(rows.map((row) => [row.name, row]));
            const act = await call('/ppp/active/print', ['=.proplist=.id,name']).catch(() => []);
            for (const u of groupNames) {
              const row = byName.get(u);
              if (!row) { failed.push({ u, error: 'tidak ditemukan di ' + (router.label || router.host) }); continue; }
              if (!regionAllowed(req.user, parseCustomerComment(row.comment, u, router.region || '').region)) { failed.push({ u, error: 'di luar wilayah akun' }); continue; }
              try {
                if (action === 'delete') { await call('/ppp/secret/remove', ['=.id=' + row['.id']]); delete orig[u]; }
                else if (action === 'expire') {
                  if (row.profile === isolir) { failed.push({ u, error: 'sudah expired' }); continue; }
                  orig[u] = row.profile;
                  await call('/ppp/secret/set', ['=.id=' + row['.id'], '=profile=' + isolir]);
                } else if (action === 'stop') {
                  if (row.disabled === 'true') { failed.push({ u, error: 'sudah berhenti' }); continue; }
                  await call('/ppp/secret/disable', ['=.id=' + row['.id']]);
                } else {
                  const wasOff = row.disabled === 'true', wasIso = row.profile === isolir;
                  if (!wasOff && !wasIso) { failed.push({ u, error: 'tidak sedang expired/berhenti' }); continue; }
                  if (wasIso && !orig[u]) { failed.push({ u, error: 'paket asal tidak diketahui, ubah lewat Edit' }); continue; }
                  if (wasIso) { await call('/ppp/secret/set', ['=.id=' + row['.id'], '=profile=' + orig[u]]); delete orig[u]; }
                  if (wasOff) await call('/ppp/secret/enable', ['=.id=' + row['.id']]);
                }
                for (const x of act.filter((a) => a.name === u)) await call('/ppp/active/remove', ['=.id=' + x['.id']]).catch(() => {});
                if (action === 'delete') { delete dueMap[u]; delete notes[u]; delAreaOf(u); }
                done.push(u);
              } catch (e) { failed.push({ u, error: (e && e.message) || String(e) }); }
            }
          });
        } catch (e) {
          groupNames.forEach((u) => failed.push({ u, error: (e && e.message) || String(e) }));
        }
      }
      wr('expired.json', orig);
      if (action === 'delete') { wr('due.json', dueMap); wr('notes.json', notes); }
      audit(req, 'Aksi massal: ' + action, `${done.length} berhasil, ${failed.length} gagal`);
      res.json({ ok: true, done: done.length, failed });
    } catch (e) { fail(res, e); }
  });

  // ---------- Catatan pelanggan ----------
  app.get('/api/notes', async (req, res) => {
    const allow = await visibleUsernames(req).catch(() => new Set());
    res.json({ ok: true, data: pickBy(rd('notes.json', {}), allow) });
  });
  app.put('/api/notes/:username', async (req, res) => {
    const allow = await visibleUsernames(req).catch(() => new Set());
    if (allow && !allow.has(req.params.username)) return fail(res, 'Pelanggan di luar wilayah akun Anda.', 403);
    const n = rd('notes.json', {}); const note = String((req.body && req.body.note) || '').trim().slice(0, 1000);
    if (note) n[req.params.username] = note; else delete n[req.params.username];
    wr('notes.json', n);
    audit(req, 'Catatan pelanggan', req.params.username);
    res.json({ ok: true });
  });

  // ---------- Edit pelanggan (nama, wilayah, telepon, paket, password) ----------
  app.put('/api/ppp/secrets/:username', requireAuth, async (req, res) => {
    const b = req.body || {}; const u = req.params.username;
    let conn = null;
    try {
      const routerId = String(b.routerId || '').trim();
      const routers = visibleRouters(req, { includeDisabled: true }) || [];
      const router = (routerId && routers.find((x) => x.id === routerId)) || routers.find((x) => x.id === (req.session && req.session.activeRouterId));
      if (!router) return fail(res, 'Router pelanggan tidak ditemukan atau di luar akses akun Anda.', 404);
      if (router.enabled === false) return fail(res, 'Router sedang nonaktif.', 400);
      conn = await connectWithCreds({ host: router.host, user: router.user, password: router.password || '', port: router.port, ssl: !!router.ssl });
      const call = (cmd, params, ms) => rosWrite(conn, cmd, params, ms);
      const rows = await call('/ppp/secret/print', ['?name=' + u, '=.proplist=.id,name,comment,profile,remote-address']);
      const row = rows[0];
      if (!row) return fail(res, 'Secret PPPoE tidak ditemukan di router ' + (router.label || router.host) + ' (akun mungkin dikelola RADIUS).', 404);
      const curRouter = router; // wilayah router = cadangan bila comment berisi nama wilayah lama
      const cur = parseCustomerComment(row.comment, u, curRouter ? curRouter.region : '');
      if (!regionAllowed(req.user, cur.region)) return fail(res, 'Pelanggan di luar wilayah akun Anda.', 403);
      const name = b.name !== undefined ? String(b.name).trim() || u : cur.name;
      let region = cur.region;
      if (b.region !== undefined) {
        region = String(b.region).trim();
        if (region && !regionByName(region)) return fail(res, 'Pilih wilayah dari daftar.', 400);
        if (region && !regionAllowed(req.user, region)) return fail(res, 'Wilayah di luar akses akun Anda.', 403);
      }
      let newArea; // undefined = tidak diubah
      if (b.area !== undefined) {
        const a = String(b.area || '').trim(); const row2 = a ? areaByName(a) : null;
        if (a && !row2) return fail(res, 'Pilih daerah dari daftar.', 400);
        newArea = row2 ? row2.name : '';
        if (row2 && region && region !== 'Tanpa wilayah' && !areaFitsRegion(row2, region)) return fail(res, `Daerah ${row2.name} khusus wilayah ${row2.region}.`, 400);
      } else if (region && norm(region) !== norm(cur.region)) { // wilayah pindah -> daerah lama yang beda wilayah dilepas
        const curArea = rd('customer-areas.json', {})[u]; const ca = curArea ? areaByName(curArea) : null;
        if (ca && !areaFitsRegion(ca, region)) newArea = '';
      }
      let newDue; // undefined = tidak diubah; '' = hapus jatuh tempo
      if (b.due !== undefined) {
        const dv = String(b.due || '').trim();
        if (dv && !/^\d{4}-\d{2}-\d{2}$/.test(dv)) return fail(res, 'Tanggal jatuh tempo tidak valid.', 400);
        newDue = dv;
      }
      let phone = cur.phone;
      if (b.phone !== undefined) {
        phone = b.phone ? normPhone(b.phone) : '';
        if (phone && !/^628\d{7,12}$/.test(phone)) return fail(res, 'Nomor telepon tidak valid (contoh 08123456789).', 400);
      }
      const sep = ` ${process.env.CUSTOMER_COMMENT_SEPARATOR || '|'} `;
      const realRegion = region && region !== 'Tanpa wilayah' ? region : '';
      const comment = [name, realRegion, phone].filter((x, i) => i === 0 || x).join(sep);
      const params = ['=.id=' + row['.id'], '=comment=' + comment];
      const act = await call('/ppp/active/print', ['?name=' + u, '=.proplist=.id']).catch(() => []);
      const online = act.length > 0;
      // Username & password hanya boleh diubah saat pelanggan OFFLINE
      const newName = b.username !== undefined ? String(b.username).trim() : u;
      const renamed = newName !== u;
      if (renamed) {
        if (!/^[^\s=,"'<>|]{1,64}$/.test(newName)) return fail(res, 'Username tidak valid (tanpa spasi atau karakter khusus).', 400);
        const dup = await call('/ppp/secret/print', ['?name=' + newName, '=.proplist=.id']).catch(() => []);
        if (dup.length) return fail(res, `Username ${newName} sudah dipakai.`, 400);
      }
      if ((renamed || b.password) && online) return fail(res, 'Username dan password hanya bisa diubah saat pelanggan offline. Putuskan dulu sesinya atau tunggu pelanggan offline.', 409);
      if (renamed) params.push('=name=' + newName);
      if (b.password) params.push('=password=' + b.password);
      const profileChanged = b.profile && b.profile !== row.profile;
      if (b.profile) params.push('=profile=' + b.profile);
      // Validasi IP statik dulu, supaya IP yang salah tidak membuat perubahan lain tersimpan sebagian
      const newIp = b.staticIp !== undefined ? String(b.staticIp || '').trim() : null;
      const ipChanged = newIp !== null && newIp !== (row['remote-address'] || '');
      if (ipChanged && newIp) { const err = await checkStaticIp(req, newIp, u, call); if (err) return fail(res, err, 400); }
      await call('/ppp/secret/set', params);
      if (ipChanged) {
        if (newIp) await call('/ppp/secret/set', ['=.id=' + row['.id'], '=remote-address=' + newIp]);
        else await call('/ppp/secret/unset', ['=.id=' + row['.id'], '=value-name=remote-address']);
      }
      if (renamed) { // catatan pelanggan ikut pindah ke username baru
        const n = rd('notes.json', {});
        if (n[u]) { n[newName] = n[u]; delete n[u]; wr('notes.json', n); }
        const am = rd('customer-areas.json', {}); // daerah ikut pindah ke username baru
        if (am[u]) { am[newName] = am[u]; delete am[u]; wr('customer-areas.json', am); }
      }
      if (newArea !== undefined) setCustomerArea(renamed ? newName : u, newArea);
      // Jatuh tempo: bisa diubah langsung dari Edit pelanggan; ikut berpindah bila username diganti.
      if (newDue !== undefined || renamed) {
        const dm = rd('due.json', {});
        const from = renamed ? u : null, to = renamed ? newName : u;
        const val = newDue !== undefined ? newDue : (from ? dm[from] : dm[to]);
        if (from) delete dm[from];
        if (val) dm[to] = val; else delete dm[to];
        wr('due.json', dm);
        if (newDue !== undefined) {
          const inv = rd('invoices.json', null);
          if (inv && Array.isArray(inv.items)) {
            let touched = 0;
            for (const it of inv.items) {
              if (!it || it.username !== to) continue;
              if (it.status !== 'pending' && it.status !== 'debt') continue;
              if (newDue) { it.dueDate = newDue; touched++; } else if (it.dueDate) { delete it.dueDate; touched++; }
            }
            if (touched) wr('invoices.json', inv);
          }
        }
      }
      // Paket / IP berubah -> sesi aktif langsung diputus supaya konfigurasi baru berlaku
      let kicked = 0;
      if ((profileChanged || ipChanged) && online) {
        for (const x of act) { await call('/ppp/active/remove', ['=.id=' + x['.id']]).then(() => { kicked++; }).catch(() => {}); }
      }
      audit(req, 'Edit pelanggan', u + (renamed ? ` → ${newName}` : '') + (b.password ? ' (password diganti)' : '') + (profileChanged ? ` (paket → ${b.profile})` : '') + (ipChanged ? ` (IP statik → ${b.staticIp || 'pool'})` : ''));
      res.json({ ok: true, disconnected: kicked > 0 });
    } catch (e) { fail(res, e, e && e.status); }
    finally { if (conn) safeClose(conn); }
  });

  // ---------- Anomali login ----------
  // Pola pesan gagal login PPPoE (lokal maupun RADIUS) yang umum muncul di log RouterOS.
  const FAIL_RE = /authentication failed|auth(?:entication)? fail|login failed|invalid (?:password|user|username)|wrong password|bad password|no such user|access[- ]reject|reject(?:ed)?|denied|not allowed|disabled|already (?:logged|connected|active)|radius.*(?:fail|timeout|reject)/i;
  // Ambil username dari berbagai bentuk pesan: "user abc authentication failed", "<pppoe-abc>: ...", "abc: authentication failed"
  function userFromLog(m) {
    let x = /\buser\s+['"]?([^\s'",;:<>]+)/i.exec(m)
      || /<pppoe-([^>]+)>/i.exec(m)
      || /<([^>\s]+)>/.exec(m)
      || /\blogin(?: failed)?(?: for)?\s*[:=]?\s*['"]?([^\s'",;:<>]+)/i.exec(m)
      || /^\s*(?:pppoe-in\d*|[\w-]*pppoe[\w-]*)\s*[:,-]?\s*([^\s:,]+)\s*:/i.exec(m);
    return x ? x[1] : '';
  }
  app.get('/api/ppp/anomalies', requireAuth, async (req, res) => {
    try {
      let logError = '';
      const [logs, active] = await Promise.all([
        api(req, '/log/print', ['=.proplist=time,topics,message']).catch((e) => { logError = (e && e.message) || String(e); return []; }),
        api(req, '/ppp/active/print', ['=.proplist=name,address,caller-id,uptime,radius,service']),
      ]);
      const failed = {};
      let pppLines = 0;
      logs.forEach((l) => {
        const m = String(l.message || '');
        const topics = String(l.topics || '');
        const isPpp = /ppp|radius|account/i.test(topics) || /pppoe|ppp\b|radius/i.test(m);
        if (!isPpp) return;
        pppLines++;
        if (!FAIL_RE.test(m)) return;
        const u = userFromLog(m);
        if (!u) return;
        const f = failed[u] || (failed[u] = { username: u, count: 0, last: '', message: '' });
        f.count++; f.last = l.time || f.last; f.message = m;
      });
      const byName = {}; const byCaller = {};
      active.forEach((a) => {
        const src = (a.radius === 'true' || a.radius === 'yes') ? 'RADIUS' : 'Local';
        (byName[a.name] = byName[a.name] || []).push({ address: a.address || '', callerId: a['caller-id'] || '', uptime: a.uptime || '', source: src });
        if (a['caller-id']) (byCaller[a['caller-id']] = byCaller[a['caller-id']] || new Set()).add(a.name);
      });
      // Petunjuk bila log tidak bisa dibaca / kosong, supaya tidak terlihat seperti "tidak ada anomali"
      let note = '';
      if (logError) note = `Log router tidak bisa dibaca (${logError}). Pastikan user API router punya policy "read", lalu muat ulang.`;
      else if (!logs.length) note = 'Log router kosong. Aktifkan log PPP di router: /system logging add topics=ppp,pppoe,radius,error,info action=memory';
      else if (!pppLines) note = 'Log router tidak berisi baris PPP/PPPoE. Aktifkan: /system logging add topics=ppp,pppoe,radius,error,info action=memory';
      res.json({
        ok: true, note,
        logLines: logs.length,
        failed: Object.values(failed).sort((a, b) => b.count - a.count).slice(0, 100),
        duplicate: Object.entries(byName).filter(([, v]) => v.length > 1).map(([username, sessions]) => ({ username, sessions })),
        sharedCaller: Object.entries(byCaller).filter(([, v]) => v.size > 1).map(([callerId, v]) => ({ callerId, users: [...v] })),
      });
    } catch (e) { fail(res, e); }
  });

  // ---------- Edit akun lengkap: username, password, email, telepon, peran, wilayah ----------
  app.put('/api/auth/users/:id', (req, res) => {
    const users = loadUsers();
    const t = users.find((u) => u.id === req.params.id);
    const mineOnly = (u) => { const e = effectiveUser(u); return e.role === 'operator' && e.regions.length > 0 && e.regions.every((r) => regionAllowed(req.user, r)); };
    if (!t || (isScopedUser(req) && !mineOnly(t))) return fail(res, 'Akun tidak ditemukan.', 404);
    const b = req.body || {};
    if (isScopedUser(req) && ((b.role !== undefined && b.role !== 'operator') || b.regionAdmin === true)) return fail(res, 'Admin wilayah hanya boleh mengelola akun operator.', 403);
    const fullAdmin = (u) => { const e = effectiveUser(u); return e.role === 'admin' && !e.regions.length; };
    const admins = users.filter(fullAdmin).length;

    if (b.username !== undefined) {
      const uname = String(b.username).trim();
      if (!uname) return fail(res, 'Username tidak boleh kosong.', 400);
      if (users.some((u) => u.id !== t.id && norm(u.username) === norm(uname))) return fail(res, 'Username sudah dipakai.', 400);
      t.username = uname;
    }
    if (b.password) {
      if (String(b.password).length < 6) return fail(res, 'Password baru minimal 6 karakter.', 400);
      const h = hashPassword(b.password); t.salt = h.salt; t.hash = h.hash;
    }
    if (b.email !== undefined || b.phone !== undefined) {
      const c = checkContact({ email: b.email !== undefined ? b.email : t.email, phone: b.phone !== undefined ? b.phone : t.phone }, !t.owner);
      if (c.error) return fail(res, c.error, 400);
      if (c.email && users.some((u) => u.id !== t.id && u.email && norm(u.email) === c.email)) return fail(res, 'Email sudah dipakai akun lain.', 400);
      t.email = c.email; t.phone = c.phone;
    }
    if (b.role !== undefined || b.regions !== undefined) {
      const role = (b.role !== undefined ? b.role : effectiveUser(t).role) === 'operator' ? 'operator' : 'admin';
      const known = loadRegions();
      const regs = t.owner ? [] : [...new Set((Array.isArray(b.regions) ? b.regions : String(b.regions || '').split(',')).map((x) => String(x).trim()).filter(Boolean)
          .map((n) => (known.find((r) => norm(r.name) === norm(n)) || {}).name).filter(Boolean))];
      if (isScopedUser(req) && !regs.every((r) => regionAllowed(req.user, r))) return fail(res, 'Wilayah operator harus berada di dalam wilayah Anda.', 403);
      if (role === 'operator' && !regs.length) return fail(res, 'Akun operator wajib punya minimal satu wilayah (pilih dari daftar).', 400);
      if (role === 'admin' && b.regionAdmin === true && !regs.length) return fail(res, 'Admin wilayah wajib punya minimal satu wilayah (pilih dari daftar).', 400);
      if ((role !== 'admin' || regs.length) && fullAdmin(t) && admins <= 1) return fail(res, 'Tidak bisa menurunkan admin (semua wilayah) terakhir.', 400);
      if (t.owner && role !== 'admin') return fail(res, 'Akun owner harus tetap Admin.', 400);
      t.role = role; t.regions = regs;
    }
    saveUsers(users);
    if (req.session.user && req.session.user.id === t.id) req.session.user.username = t.username;
    audit(req, 'Edit akun', t.username + (b.password ? ' (password diganti)' : ''));
    res.json({ ok: true, data: publicUser(t) });
  });

  // ---------- Gateway WhatsApp untuk modul lain (invoice, reminder, keuangan) ----------
  // Gateway wilayah lama (regions.json) terbaca lebih dulu oleh pemanggil; vendor WhatsApp External API jadi cadangan.
  hooks.waConfig = (region) => {
    try {
      const r = regionByName(region);
      if (r && r.wa && r.wa.enabled !== false && r.wa.apiUrl) return r.wa;
    } catch (e) { /* abaikan */ }
    return null;
  };
  const vendorVars = (phone, extra) => {
    const co = companyName();
    return { ...SAMPLE, company: co || SAMPLE.company, company_name: co || SAMPLE.company_name, phone: phone || SAMPLE.phone, ...(extra || {}) };
  };
  hooks.waVendorReady = (events) => !!pickVendorEvent(events || ['bill', 'expired']);
  hooks.sendWaVendor = async (events, phone, vars) => {
    const hit = pickVendorEvent(events || ['bill', 'expired']);
    if (!hit) return null;
    await sendEvent(hit.cfg, vendorVars(phone, vars));
    return { vendor: hit.vendor.name, label: hit.vendor.label || '', event: hit.event };
  };

  return { audit, sendWaEvent: async (vendorId, event, vars) => { const v = loadVendors().find((x) => x.id === vendorId); if (!v || !v.events[event] || !v.events[event].enabled) throw new Error('Vendor/event tidak aktif.'); return sendEvent(v.events[event], vendorVars((vars && vars.phone) || '', vars)); }, waDelayMs: rnd };
};
