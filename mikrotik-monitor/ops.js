// Modul Operasional ISP: PSB, Tiket gangguan, Mitra ISP, Hotspot & Voucher,
// Konfigurasi MikroTik (read-only), dan Integrasi & API.
// Semua data operasional disimpan di data/*.json. Tidak mengubah data billing yang sudah ada.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

module.exports = function setup(ctx) {
  const { app, dataDir, regionAllowed, audit, loadRouters, visibleRouters, connectWithCreds, safeClose, rosWrite, mapWithConcurrency, hooks } = ctx;

  const FAIL = (res, e, code = 500) => res.status(code).json({ ok: false, error: (e && e.message) || String(e) });
  const rd = (f, d) => { try { const v = JSON.parse(fs.readFileSync(path.join(dataDir, f), 'utf8')); return v == null ? d : v; } catch (e) { return d; } };
  const wr = (f, v) => { fs.mkdirSync(dataDir, { recursive: true }); fs.writeFileSync(path.join(dataDir, f), JSON.stringify(v, null, 2)); };
  const norm = (x) => String(x == null ? '' : x).trim().toLowerCase();
  const text = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
  const num = (v, d = 0) => { const n = Number(String(v == null ? '' : v).replace(/[^\d.-]/g, '')); return Number.isFinite(n) ? n : d; };
  const nowIso = () => new Date().toISOString();
  const uid = () => crypto.randomUUID();
  const isScoped = (req) => !!req.user && (req.user.role !== 'admin' || (req.user.regions || []).length > 0);
  const canSee = (req, region) => !isScoped(req) || regionAllowed(req.user, region);
  const globalAdmin = (req) => !!req.user && req.user.role === 'admin' && !(req.user.regions || []).length;
  const regionsAll = () => Array.isArray(rd('regions.json', [])) ? rd('regions.json', []) : [];
  const regionName = (v) => { const r = regionsAll().find((x) => norm(x.name) === norm(v)); return r ? r.name : ''; };
  const routersOf = (region) => loadRouters().filter((r) => norm(r.region) === norm(region) && r.enabled !== false);
  const visibleRoutersSafe = (req) => { try { return visibleRouters(req) || []; } catch (e) { return []; } };
  const digits = (v) => String(v == null ? '' : v).replace(/\D/g, '');
  const catalogAll = () => { const l = rd('packages-catalog.json', []); return Array.isArray(l) ? l : []; };
  // Profil administratif (expire/isolir/VPN/remote/dummy) tidak boleh muncul
  // di halaman pendaftaran publik, walau tetap ada di katalog admin.
  const INTERNAL_PKG = /(expire|isolir|blokir|block|remote|vpn|dummy|test)/i;
  const sellable = (p) => !!p && p.active !== false && p.public !== false
    && !INTERNAL_PKG.test(String(p.name || '')) && !INTERNAL_PKG.test(String(p.profileName || ''));
  const priceOf = (profile, region) => { try { return hooks && hooks.priceOf ? Number(hooks.priceOf(profile, region)) || 0 : 0; } catch (e) { return 0; } };
  const salePriceOf = (pkg, region) => priceOf(pkg.profileName || pkg.name, region) || Math.max(0, Number(pkg.price) || 0);
  // Daftar paket yang tampil di halaman publik: pakai daftar manual
  // (data/public-packages.json) bila sudah diisi; bila masih kosong, pakai
  // katalog lama sebagai cadangan supaya halaman tidak kosong.
  const RATE_UNITS = { k: 1e3, M: 1e6, G: 1e9 };
  const mbpsOfRate = (r) => (r && r.v && RATE_UNITS[r.u] ? Math.round((Number(r.v) * RATE_UNITS[r.u]) / 1e5) / 10 : 0);
  const publicRows = () => { const l = rd('public-packages.json', []); return Array.isArray(l) ? l : []; };
  const publicEffective = () => {
    const all = publicRows();
    const rows = all.filter((x) => x && x.active !== false
      && regionName(x.region) && routersOf(regionName(x.region)).length);
    // Begitu daftar manual diisi (walau hasilnya kosong karena semua dinonaktifkan),
    // halaman publik memakai daftar manual dan tidak lagi menampilkan katalog admin.
    if (all.length) {
      return rows.map((x) => ({
        id: x.id, region: regionName(x.region), name: text(x.name, 80), description: text(x.description, 240),
        mbps: Number(x.mbps) || 0, up: Number(x.up) || 0, price: Number(x.price) || 0,
        profile: text(x.profile, 64), source: 'public',
      }));
    }
    return catalogAll().filter(sellable)
      .filter((p) => regionName(p.region) && routersOf(regionName(p.region)).length)
      .map((p) => ({
        id: p.id, region: regionName(p.region), name: text(p.name, 80), description: text(p.description, 240),
        mbps: mbpsOfRate(p.down), up: mbpsOfRate(p.up), price: salePriceOf(p, p.region),
        profile: text(p.profileName || p.name, 64), source: 'catalog',
      }));
  };

  // Pembatas sederhana untuk endpoint publik (per alamat IP, jendela 1 jam).
  const PUBLIC_WINDOW = 60 * 60 * 1000;
  const publicHits = new Map();
  function publicLimit(ip, max) {
    const now = Date.now();
    if (publicHits.size > 5000) { for (const [k, v] of publicHits) if (v.reset < now) publicHits.delete(k); }
    const key = String(ip || '?');
    const cur = publicHits.get(key);
    if (!cur || cur.reset < now) { publicHits.set(key, { n: 1, reset: now + PUBLIC_WINDOW }); return true; }
    if (cur.n >= max) return false;
    cur.n++; return true;
  }
  const maskName = (v) => {
    const s = String(v || '').trim(); if (!s) return '-';
    return s.split(/\s+/).map((w, i) => (i === 0 ? w : w.slice(0, 1) + '***')).join(' ');
  };

  function code(prefix, n = 6) {
    const hex = crypto.randomBytes(n / 2 | 0).toString('hex').toUpperCase();
    return `${prefix}-${hex}`;
  }
  function dateCode(prefix) {
    const d = new Date();
    const ymd = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
    return `${prefix}-${ymd}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
  }

  // ============================ PSB ============================
  const PSB_FILE = 'psb.json';
  const PSB_STATUS = ['baru', 'ditugaskan', 'dikerjakan', 'menunggu_aktivasi', 'aktif', 'batal'];
  const psbList = () => { const l = rd(PSB_FILE, []); return Array.isArray(l) ? l : []; };
  const psbSave = (l) => wr(PSB_FILE, l);

  function psbClean(b, cur) {
    const o = {};
    o.name = text(b.name, 100);
    if (!o.name) return { error: 'Nama calon pelanggan wajib diisi.' };
    o.phone = text(b.phone, 30);
    o.email = b.email === undefined ? (cur ? text(cur.email, 120) : '') : text(b.email, 120);
    o.address = text(b.address, 240);
    o.region = regionName(b.region);
    if (!o.region) return { error: 'Wilayah wajib dipilih.' };
    o.packageName = text(b.packageName, 80);
    o.packageProfile = text(b.packageProfile, 64) || o.packageName;
    o.packagePrice = Math.max(0, num(b.packagePrice, 0));
    o.notes = text(b.notes, 500);
    o.technician = text(b.technician, 60);
    o.schedule = text(b.schedule, 80);
    o.source = text(b.source, 30) || 'manual';
    o.status = PSB_STATUS.includes(b.status) ? b.status : (cur ? cur.status : 'baru');
    o.customerUsername = text(b.customerUsername, 64) || (cur ? cur.customerUsername || '' : '');
    return { o };
  }

  app.get('/api/psb', (req, res) => {
    const stats = { total: 0, baru: 0, ditugaskan: 0, dikerjakan: 0, menunggu_aktivasi: 0, aktif: 0, batal: 0 };
    const data = psbList().filter((x) => canSee(req, x.region));
    data.forEach((x) => { stats.total++; if (stats[x.status] != null) stats[x.status]++; });
    res.json({ ok: true, data, stats, regions: regionsAll().filter((r) => canSee(req, r.name)).map((r) => r.name) });
  });

  app.post('/api/psb', (req, res) => {
    try {
      const n = psbClean(req.body || {});
      if (n.error) return FAIL(res, n.error, 400);
      if (!canSee(req, n.o.region)) return FAIL(res, 'Wilayah di luar akses akun Anda.', 403);
      const list = psbList();
      const row = { id: uid(), code: dateCode('PSB'), ...n.o, progress: [], createdAt: nowIso(), updatedAt: nowIso(), createdBy: (req.user && req.user.username) || '' };
      list.push(row); psbSave(list);
      try { audit(req, 'Tambah PSB', `${row.code} ${row.name} (${row.region})`); } catch (e) {}
      res.json({ ok: true, data: row });
    } catch (e) { FAIL(res, e); }
  });

  app.put('/api/psb/:id', (req, res) => {
    try {
      const list = psbList(); const i = list.findIndex((x) => x.id === req.params.id);
      if (i < 0) return FAIL(res, 'Data PSB tidak ditemukan.', 404);
      if (!canSee(req, list[i].region)) return FAIL(res, 'Di luar akses akun Anda.', 403);
      const n = psbClean(req.body || {}, list[i]);
      if (n.error) return FAIL(res, n.error, 400);
      if (!canSee(req, n.o.region)) return FAIL(res, 'Wilayah di luar akses akun Anda.', 403);
      const row = { ...list[i], ...n.o, id: list[i].id, code: list[i].code, updatedAt: nowIso() };
      list[i] = row; psbSave(list);
      try { audit(req, 'Edit PSB', `${row.code} ${row.name}`); } catch (e) {}
      res.json({ ok: true, data: row });
    } catch (e) { FAIL(res, e); }
  });

  app.post('/api/psb/:id/progress', (req, res) => {
    try {
      const list = psbList(); const i = list.findIndex((x) => x.id === req.params.id);
      if (i < 0) return FAIL(res, 'Data PSB tidak ditemukan.', 404);
      const row = list[i];
      if (!canSee(req, row.region)) return FAIL(res, 'Di luar akses akun Anda.', 403);
      const t = text((req.body || {}).text, 500);
      if (!t) return FAIL(res, 'Catatan progres wajib diisi.', 400);
      const st = (req.body || {}).status;
      if (st && PSB_STATUS.includes(st)) row.status = st;
      row.progress = row.progress || [];
      row.progress.push({ at: nowIso(), by: (req.user && req.user.username) || '', text: t, status: row.status });
      row.updatedAt = nowIso();
      psbSave(list);
      res.json({ ok: true, data: row });
    } catch (e) { FAIL(res, e); }
  });

  app.delete('/api/psb/:id', (req, res) => {
    const list = psbList(); const row = list.find((x) => x.id === req.params.id);
    if (!row) return FAIL(res, 'Data PSB tidak ditemukan.', 404);
    if (!canSee(req, row.region)) return FAIL(res, 'Di luar akses akun Anda.', 403);
    psbSave(list.filter((x) => x.id !== row.id));
    try { audit(req, 'Hapus PSB', `${row.code} ${row.name}`); } catch (e) {}
    res.json({ ok: true });
  });

  // Hubungkan PSB ke pelanggan yang baru dibuat dari menu Tambah Pelanggan.
  app.post('/api/psb/:id/link', (req, res) => {
    try {
      const list = psbList(); const i = list.findIndex((x) => x.id === req.params.id);
      if (i < 0) return FAIL(res, 'Data PSB tidak ditemukan.', 404);
      const row = list[i];
      if (!canSee(req, row.region)) return FAIL(res, 'Di luar akses akun Anda.', 403);
      const username = text((req.body || {}).username, 64);
      if (!username) return FAIL(res, 'Username pelanggan wajib diisi.', 400);
      row.status = 'aktif';
      row.customerUsername = username;
      row.updatedAt = nowIso();
      row.progress = row.progress || [];
      row.progress.push({ at: nowIso(), by: (req.user && req.user.username) || '', text: `Pelanggan dibuat lewat Tambah Pelanggan: ${username}`, status: 'aktif' });
      list[i] = row; psbSave(list);
      try { audit(req, 'Hubungkan PSB ke pelanggan', `${row.code} -> ${username}`); } catch (e) {}
      res.json({ ok: true, data: row });
    } catch (e) { FAIL(res, e); }
  });

  // ---------- Halaman publik /paket (tanpa login) ----------
  // Daftar paket yang boleh tampil di halaman pendaftaran publik. Harga diambil dari
  // harga wilayah yang sama dengan invoice supaya tidak ada dua sumber harga.
  app.get('/api/public/packages', (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      const grouped = new Map();
      publicEffective().forEach((p) => {
        if (!grouped.has(p.region)) grouped.set(p.region, []);
        grouped.get(p.region).push({
          id: p.id, name: p.name, description: p.description,
          down: { v: p.mbps, u: 'M' }, up: { v: p.up || p.mbps, u: 'M' },
          speedType: 'fix', price: p.price,
        });
      });
      const data = [...grouped.entries()].map(([name, packages]) => ({
        name, packages: packages.sort((a, b) => (Number(a.down.v) || 0) - (Number(b.down.v) || 0) || String(a.name).localeCompare(String(b.name), 'id', { numeric: true })),
      })).sort((a, b) => a.name.localeCompare(b.name, 'id', { numeric: true }));
      res.json({ ok: true, regions: data });
    } catch (e) { FAIL(res, e); }
  });

  app.post('/api/public/psb', (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      const ip = req.ip || (req.socket && req.socket.remoteAddress) || '?';
      const b = req.body || {};
      if (publicLimit('psb:' + ip, 8) === false) return FAIL(res, 'Terlalu banyak pendaftaran dari jaringan ini. Coba lagi nanti.', 429);
      if (text(b.website, 80)) return res.json({ ok: true, code: '' }); // honeypot
      const name = text(b.name, 100);
      const phone = text(b.phone, 30);
      const email = text(b.email, 120);
      const address = text(b.address, 240);
      const notes = text(b.notes, 500);
      const pkg = publicEffective().find((x) => String(x.id) === String(b.packageId || ''));
      if (!pkg) return FAIL(res, 'Paket yang dipilih tidak tersedia.', 400);
      const region = pkg.region;
      if (!region) return FAIL(res, 'Wilayah paket tidak ditemukan.', 400);
      if (!routersOf(region).length) return FAIL(res, 'Pemasangan di wilayah ini belum tersedia. Silakan hubungi admin.', 400);
      if (name.length < 2) return FAIL(res, 'Nama lengkap wajib diisi.', 400);
      if (digits(phone).length < 9) return FAIL(res, 'Nomor WhatsApp tidak valid.', 400);
      if (address.length < 5) return FAIL(res, 'Alamat pemasangan wajib diisi.', 400);
      if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return FAIL(res, 'Format email tidak valid.', 400);
      const list = psbList();
      const recent = list.find((x) => digits(x.phone) === digits(phone) && (Date.now() - new Date(x.createdAt || 0).getTime()) < 10 * 60e3);
      if (recent) return FAIL(res, `Pendaftaran dengan nomor ini sudah masuk (${recent.code || 'PSB'}). Tim kami akan menghubungi Anda.`, 409);
      const row = {
        id: uid(), code: dateCode('PSB'), name, phone, email, address, region,
        packageName: text(pkg.name, 80), packageProfile: text(pkg.profile, 64),
        packagePrice: Number(pkg.price) || 0, packageMbps: Number(pkg.mbps) || 0, notes, source: 'web', status: 'baru',
        progress: [], createdAt: nowIso(), updatedAt: nowIso(), createdBy: 'pendaftaran-web',
      };
      list.push(row); psbSave(list);
      try { audit({ user: { username: 'publik' }, ip }, 'PSB dari halaman publik', `${row.code} ${row.name} (${region})`); } catch (e) {}
      res.json({ ok: true, code: row.code, packageName: row.packageName, region });
    } catch (e) { FAIL(res, e); }
  });

  app.post('/api/public/psb/check', (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      const ip = req.ip || (req.socket && req.socket.remoteAddress) || '?';
      if (publicLimit('check:' + ip, 30) === false) return FAIL(res, 'Terlalu banyak percobaan. Coba lagi nanti.', 429);
      const code = text((req.body || {}).code, 40).toUpperCase();
      const phone = digits((req.body || {}).phone);
      if (!code || phone.length < 9) return FAIL(res, 'Kode PSB dan nomor WhatsApp wajib diisi.', 400);
      const row = psbList().find((x) => String(x.code || '').toUpperCase() === code && digits(x.phone) === phone);
      if (!row) return FAIL(res, 'Pendaftaran tidak ditemukan. Periksa kembali kode dan nomor WhatsApp.', 404);
      res.json({ ok: true, data: {
        code: row.code, name: maskName(row.name), status: row.status,
        packageName: row.packageName || '', region: row.region || '', createdAt: row.createdAt,
      } });
    } catch (e) { FAIL(res, e); }
  });

  // Aktivasi: ...
  app.post('/api/psb/:id/activate', async (req, res) => {
    let conn;
    try {
      const list = psbList(); const i = list.findIndex((x) => x.id === req.params.id);
      if (i < 0) return FAIL(res, 'Data PSB tidak ditemukan.', 404);
      const row = list[i];
      if (!canSee(req, row.region)) return FAIL(res, 'Di luar akses akun Anda.', 403);
      const b = req.body || {};
      const username = text(b.username, 64);
      const password = text(b.password, 64);
      const profile = text(b.profile, 64) || row.packageProfile;
      const create = b.createSecret !== false;
      if (create) {
        if (!username || !password) return FAIL(res, 'Username & password PPPoE wajib diisi untuk membuat secret.', 400);
        if (!profile) return FAIL(res, 'Profile PPPoE wajib diisi.', 400);
        if (/[\s"]/.test(username)) return FAIL(res, 'Username tidak boleh mengandung spasi atau tanda kutip.', 400);
        const routers = routersOf(row.region);
        const r = b.routerId ? routers.find((x) => x.id === b.routerId) : routers[0];
        if (!r) return FAIL(res, `Wilayah ${row.region} belum punya router.`, 400);
        conn = await connectWithCreds({ host: r.host, user: r.user, password: r.password || '', port: r.port, ssl: !!r.ssl });
        const found = await rosWrite(conn, '/ppp/secret/print', ['?name=' + username, '=.proplist=.id,name'], 10000);
        if (found.length) return FAIL(res, `Username ${username} sudah ada di router ${r.label}.`, 400);
        await rosWrite(conn, '/ppp/secret/add', [
          '=name=' + username, '=password=' + password, '=service=pppoe', '=profile=' + profile,
          '=comment=' + `Pulse PSB ${row.code} ${row.name}`.slice(0, 120),
        ], 10000);
        row.customerUsername = username;
        row.activatedRouter = r.label;
      }
      row.status = 'aktif';
      row.activatedAt = nowIso();
      row.updatedAt = nowIso();
      row.progress = row.progress || [];
      row.progress.push({ at: nowIso(), by: (req.user && req.user.username) || '', text: create ? `Layanan diaktifkan (secret ${username}).` : 'Layanan diaktifkan.', status: 'aktif' });
      psbSave(list);
      try { audit(req, 'Aktivasi PSB', `${row.code} ${row.name} -> ${username || 'tanpa secret'}`); } catch (e) {}
      res.json({ ok: true, data: row });
    } catch (e) { FAIL(res, e); }
    finally { if (conn) safeClose(conn); }
  });

  // ============================ TIKET ============================
  const TK_FILE = 'tickets.json';
  const TK_STATUS = ['baru', 'ditugaskan', 'ditangani', 'menunggu', 'selesai', 'batal'];
  const TK_PRIORITY = ['rendah', 'normal', 'tinggi', 'darurat'];
  const tkList = () => { const l = rd(TK_FILE, []); return Array.isArray(l) ? l : []; };
  const tkSave = (l) => wr(TK_FILE, l);

  function tkClean(b, cur) {
    const o = {};
    o.title = text(b.title, 160);
    if (!o.title) return { error: 'Judul gangguan wajib diisi.' };
    o.description = text(b.description, 1000);
    o.customerName = text(b.customerName, 100);
    o.username = text(b.username, 64);
    o.phone = text(b.phone, 30);
    o.region = regionName(b.region);
    if (!o.region) return { error: 'Wilayah wajib dipilih.' };
    o.category = text(b.category, 40) || 'Internet';
    o.priority = TK_PRIORITY.includes(b.priority) ? b.priority : (cur ? cur.priority : 'normal');
    o.status = TK_STATUS.includes(b.status) ? b.status : (cur ? cur.status : 'baru');
    o.assignee = text(b.assignee, 60);
    return { o };
  }

  app.get('/api/tickets', (req, res) => {
    const stats = { total: 0, baru: 0, ditugaskan: 0, ditangani: 0, menunggu: 0, selesai: 0, batal: 0 };
    const data = tkList().filter((x) => canSee(req, x.region)).sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
    data.forEach((x) => { stats.total++; if (stats[x.status] != null) stats[x.status]++; });
    res.json({ ok: true, data, stats, regions: regionsAll().filter((r) => canSee(req, r.name)).map((r) => r.name) });
  });

  app.post('/api/tickets', (req, res) => {
    try {
      const n = tkClean(req.body || {});
      if (n.error) return FAIL(res, n.error, 400);
      if (!canSee(req, n.o.region)) return FAIL(res, 'Wilayah di luar akses akun Anda.', 403);
      const list = tkList();
      const row = { id: uid(), code: code('GGN', 8), ...n.o, comments: [], createdAt: nowIso(), updatedAt: nowIso(), createdBy: (req.user && req.user.username) || '' };
      list.push(row); tkSave(list);
      try { audit(req, 'Buat tiket', `${row.code} ${row.title} (${row.region})`); } catch (e) {}
      res.json({ ok: true, data: row });
    } catch (e) { FAIL(res, e); }
  });

  app.put('/api/tickets/:id', (req, res) => {
    try {
      const list = tkList(); const i = list.findIndex((x) => x.id === req.params.id);
      if (i < 0) return FAIL(res, 'Tiket tidak ditemukan.', 404);
      if (!canSee(req, list[i].region)) return FAIL(res, 'Di luar akses akun Anda.', 403);
      const n = tkClean(req.body || {}, list[i]);
      if (n.error) return FAIL(res, n.error, 400);
      if (!canSee(req, n.o.region)) return FAIL(res, 'Wilayah di luar akses akun Anda.', 403);
      const row = { ...list[i], ...n.o, id: list[i].id, code: list[i].code, updatedAt: nowIso() };
      if (row.status === 'selesai' && !row.closedAt) row.closedAt = nowIso();
      if (row.status !== 'selesai') row.closedAt = '';
      list[i] = row; tkSave(list);
      try { audit(req, 'Edit tiket', `${row.code} ${row.status}`); } catch (e) {}
      res.json({ ok: true, data: row });
    } catch (e) { FAIL(res, e); }
  });

  app.post('/api/tickets/:id/comment', (req, res) => {
    try {
      const list = tkList(); const i = list.findIndex((x) => x.id === req.params.id);
      if (i < 0) return FAIL(res, 'Tiket tidak ditemukan.', 404);
      const row = list[i];
      if (!canSee(req, row.region)) return FAIL(res, 'Di luar akses akun Anda.', 403);
      const t = text((req.body || {}).text, 800);
      if (!t) return FAIL(res, 'Catatan wajib diisi.', 400);
      const st = (req.body || {}).status;
      if (st && TK_STATUS.includes(st)) row.status = st;
      row.comments = row.comments || [];
      row.comments.push({ at: nowIso(), by: (req.user && req.user.username) || '', text: t, status: row.status });
      if (row.status === 'selesai' && !row.closedAt) row.closedAt = nowIso();
      row.updatedAt = nowIso();
      tkSave(list);
      res.json({ ok: true, data: row });
    } catch (e) { FAIL(res, e); }
  });

  app.delete('/api/tickets/:id', (req, res) => {
    const list = tkList(); const row = list.find((x) => x.id === req.params.id);
    if (!row) return FAIL(res, 'Tiket tidak ditemukan.', 404);
    if (!canSee(req, row.region)) return FAIL(res, 'Di luar akses akun Anda.', 403);
    tkSave(list.filter((x) => x.id !== row.id));
    try { audit(req, 'Hapus tiket', `${row.code} ${row.title}`); } catch (e) {}
    res.json({ ok: true });
  });

  // ============================ MITRA ISP ============================
  const BZ_FILE = 'business.json';
  const bzData = () => { const d = rd(BZ_FILE, {}); return { pops: Array.isArray(d.pops) ? d.pops : [], clients: Array.isArray(d.clients) ? d.clients : [] }; };
  const bzSave = (d) => wr(BZ_FILE, d);

  app.get('/api/business', (req, res) => {
    const d = bzData();
    const pops = d.pops.filter((x) => canSee(req, x.region));
    const popIds = new Set(pops.map((x) => x.id));
    const clients = d.clients.filter((x) => canSee(req, x.region) && (!x.popId || popIds.has(x.popId)));
    res.json({ ok: true, pops, clients, regions: regionsAll().filter((r) => canSee(req, r.name)).map((r) => r.name), routers: visibleRoutersSafe(req).map((r) => ({ id: r.id, label: r.label, region: r.region || '' })) });
  });

  app.post('/api/business/pops', (req, res) => {
    try {
      const b = req.body || {};
      const o = { id: uid(), name: text(b.name, 80), region: regionName(b.region), routerId: text(b.routerId, 80), address: text(b.address, 200), notes: text(b.notes, 300), createdAt: nowIso() };
      if (!o.name) return FAIL(res, 'Nama perangkat POP wajib diisi.', 400);
      if (!o.region) return FAIL(res, 'Wilayah wajib dipilih.', 400);
      if (!canSee(req, o.region)) return FAIL(res, 'Di luar akses akun Anda.', 403);
      const d = bzData(); d.pops.push(o); bzSave(d);
      res.json({ ok: true, data: o });
    } catch (e) { FAIL(res, e); }
  });

  app.put('/api/business/pops/:id', (req, res) => {
    try {
      const d = bzData(); const i = d.pops.findIndex((x) => x.id === req.params.id);
      if (i < 0) return FAIL(res, 'Perangkat POP tidak ditemukan.', 404);
      if (!canSee(req, d.pops[i].region)) return FAIL(res, 'Di luar akses akun Anda.', 403);
      const b = req.body || {};
      const o = { ...d.pops[i] };
      o.name = text(b.name, 80) || o.name;
      o.region = regionName(b.region) || o.region;
      if (!canSee(req, o.region)) return FAIL(res, 'Di luar akses akun Anda.', 403);
      o.routerId = text(b.routerId, 80); o.address = text(b.address, 200); o.notes = text(b.notes, 300);
      d.pops[i] = o; bzSave(d);
      res.json({ ok: true, data: o });
    } catch (e) { FAIL(res, e); }
  });

  app.delete('/api/business/pops/:id', (req, res) => {
    const d = bzData(); const p = d.pops.find((x) => x.id === req.params.id);
    if (!p) return FAIL(res, 'Perangkat POP tidak ditemukan.', 404);
    if (!canSee(req, p.region)) return FAIL(res, 'Di luar akses akun Anda.', 403);
    if (d.clients.some((x) => x.popId === p.id)) return FAIL(res, 'POP masih punya mitra. Pindahkan/hapus mitra dulu.', 400);
    bzSave({ ...d, pops: d.pops.filter((x) => x.id !== p.id) });
    res.json({ ok: true });
  });

  app.post('/api/business/clients', (req, res) => {
    try {
      const b = req.body || {};
      const o = {
        id: uid(), name: text(b.name, 100), popId: text(b.popId, 80), region: regionName(b.region),
        connection: ['static', 'pppoe', 'dhcp'].includes(b.connection) ? b.connection : 'static',
        ip: text(b.ip, 64), username: text(b.username, 64), packageName: text(b.packageName, 80),
        upLimit: text(b.upLimit, 30), downLimit: text(b.downLimit, 30), status: text(b.status, 20) || 'unknown',
        notes: text(b.notes, 300), createdAt: nowIso(),
      };
      if (!o.name) return FAIL(res, 'Nama mitra wajib diisi.', 400);
      if (!o.region) return FAIL(res, 'Wilayah wajib dipilih.', 400);
      if (!canSee(req, o.region)) return FAIL(res, 'Di luar akses akun Anda.', 403);
      const d = bzData(); d.clients.push(o); bzSave(d);
      res.json({ ok: true, data: o });
    } catch (e) { FAIL(res, e); }
  });

  app.put('/api/business/clients/:id', (req, res) => {
    try {
      const d = bzData(); const i = d.clients.findIndex((x) => x.id === req.params.id);
      if (i < 0) return FAIL(res, 'Mitra tidak ditemukan.', 404);
      if (!canSee(req, d.clients[i].region)) return FAIL(res, 'Di luar akses akun Anda.', 403);
      const b = req.body || {}; const o = { ...d.clients[i] };
      o.name = text(b.name, 100) || o.name;
      o.region = regionName(b.region) || o.region;
      if (!canSee(req, o.region)) return FAIL(res, 'Di luar akses akun Anda.', 403);
      o.popId = text(b.popId, 80);
      o.connection = ['static', 'pppoe', 'dhcp'].includes(b.connection) ? b.connection : o.connection;
      o.ip = text(b.ip, 64); o.username = text(b.username, 64); o.packageName = text(b.packageName, 80);
      o.upLimit = text(b.upLimit, 30); o.downLimit = text(b.downLimit, 30);
      o.status = text(b.status, 20) || o.status; o.notes = text(b.notes, 300);
      d.clients[i] = o; bzSave(d);
      res.json({ ok: true, data: o });
    } catch (e) { FAIL(res, e); }
  });

  app.delete('/api/business/clients/:id', (req, res) => {
    const d = bzData(); const c = d.clients.find((x) => x.id === req.params.id);
    if (!c) return FAIL(res, 'Mitra tidak ditemukan.', 404);
    if (!canSee(req, c.region)) return FAIL(res, 'Di luar akses akun Anda.', 403);
    bzSave({ ...d, clients: d.clients.filter((x) => x.id !== c.id) });
    res.json({ ok: true });
  });

  // Cek koneksi mitra lewat router POP (ping IP atau cari sesi PPP).
  app.post('/api/business/clients/:id/check', async (req, res) => {
    let conn;
    try {
      const d = bzData(); const c = d.clients.find((x) => x.id === req.params.id);
      if (!c) return FAIL(res, 'Mitra tidak ditemukan.', 404);
      if (!canSee(req, c.region)) return FAIL(res, 'Di luar akses akun Anda.', 403);
      const pop = d.pops.find((x) => x.id === c.popId);
      const routers = routersOf(c.region);
      const r = (pop && routers.find((x) => x.id === pop.routerId)) || routers[0];
      if (!r) return FAIL(res, 'Router wilayah ini belum dikonfigurasi.', 400);
      conn = await connectWithCreds({ host: r.host, user: r.user, password: r.password || '', port: r.port, ssl: !!r.ssl });
      let online = false, latency = null, detail = '';
      if (c.username) {
        const act = await rosWrite(conn, '/ppp/active/print', ['?name=' + c.username, '=.proplist=name,address,uptime'], 10000);
        if (act.length) { online = true; detail = `PPPoE aktif · ${act[0].address || ''} · ${act[0].uptime || ''}`; }
        else detail = 'Sesi PPPoE tidak aktif';
      }
      if (!online && c.ip) {
        const ping = await rosWrite(conn, '/ping', ['=address=' + c.ip, '=count=2'], 12000);
        if (ping.length) {
          online = true;
          const times = ping.map((x) => String(x.time || '')).filter(Boolean);
          latency = times.length ? times[times.length - 1] : null;
          detail = `Ping ${c.ip} berhasil`;
        } else detail = `Ping ${c.ip} tidak merespons`;
      }
      c.status = online ? 'online' : 'offline';
      c.lastCheck = nowIso(); c.lastDetail = detail;
      bzSave(d);
      res.json({ ok: true, data: c, router: r.label, online, latency, detail });
    } catch (e) { FAIL(res, e); }
    finally { if (conn) safeClose(conn); }
  });

  // ============================ HOTSPOT & VOUCHER ============================
  const HS_FILE = 'hotspot.json';
  const hsData = () => { const d = rd(HS_FILE, {}); return { vouchers: Array.isArray(d.vouchers) ? d.vouchers : [] }; };
  const hsSave = (d) => wr(HS_FILE, d);
  const hsCache = new Map();
  const CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

  function makeCode(len, prefix, used) {
    for (let tries = 0; tries < 50; tries++) {
      let s = prefix || '';
      while (s.length < len) s += CHARS[crypto.randomInt(0, CHARS.length)];
      if (!used.has(s)) return s;
    }
    return prefix + crypto.randomBytes(6).toString('hex').toUpperCase();
  }

  async function hotspotProfiles(req, fresh) {
    const routers = visibleRoutersSafe(req);
    const out = [];
    const now = Date.now();
    await mapWithConcurrency(routers, 3, async (r) => {
      const hit = hsCache.get(r.id);
      if (!fresh && hit && now - hit.t < 120000) { out.push({ router: r.label, routerId: r.id, region: r.region || '', ...hit.v }); return; }
      let conn;
      const t0 = Date.now();
      try {
        conn = await connectWithCreds({ host: r.host, user: r.user, password: r.password || '', port: r.port, ssl: !!r.ssl });
        const profiles = await rosWrite(conn, '/ip/hotspot/user/profile/print', ['=.proplist=name,rate-limit,shared-users'], 15000);
        const servers = await rosWrite(conn, '/ip/hotspot/print', ['=.proplist=name,interface,address-pool,disabled'], 15000);
        const v = { ok: true, ms: Date.now() - t0, profiles: profiles.map((x) => ({ name: x.name, rateLimit: x['rate-limit'] || '', sharedUsers: x['shared-users'] || '' })), servers: servers.map((x) => ({ name: x.name, iface: x.interface || '', pool: x['address-pool'] || '', disabled: x.disabled === 'true' })) };
        hsCache.set(r.id, { t: now, v });
        out.push({ router: r.label, routerId: r.id, region: r.region || '', ...v });
      } catch (e) {
        out.push({ router: r.label, routerId: r.id, region: r.region || '', ok: false, error: (e && e.message) || String(e), profiles: [], servers: [] });
      } finally { if (conn) safeClose(conn); }
    });
    return out;
  }

  app.get('/api/hotspot', (req, res) => {
    const d = hsData();
    const data = d.vouchers.filter((x) => canSee(req, x.region)).sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
    const stats = { total: 0, active: 0, unused: 0, expired: 0, value: 0 };
    data.forEach((x) => {
      stats.total++;
      if (x.status === 'aktif') stats.active++;
      else if (x.status === 'belum') { stats.unused++; stats.value += Number(x.price) || 0; }
      else if (x.status === 'habis') stats.expired++;
    });
    res.json({ ok: true, data, stats, regions: regionsAll().filter((r) => canSee(req, r.name)).map((r) => r.name), routers: visibleRoutersSafe(req).filter((r) => canSee(req, r.region)).map((r) => ({ id: r.id, label: r.label, region: r.region || '' })) });
  });

  app.get('/api/hotspot/profiles', async (req, res) => {
    try { res.json({ ok: true, data: await hotspotProfiles(req, !!req.query.fresh) }); }
    catch (e) { FAIL(res, e); }
  });

  app.post('/api/hotspot/vouchers', (req, res) => {
    try {
      const b = req.body || {};
      const count = Math.max(1, Math.min(200, Math.round(num(b.count, 10))));
      const len = Math.max(6, Math.min(16, Math.round(num(b.length, 6))));
      const prefix = text(b.prefix, 6).toUpperCase().replace(/[^A-Z0-9]/g, '');
      const region = regionName(b.region);
      if (!region) return FAIL(res, 'Wilayah wajib dipilih.', 400);
      if (!canSee(req, region)) return FAIL(res, 'Di luar akses akun Anda.', 403);
      const profile = text(b.profile, 80);
      if (!profile) return FAIL(res, 'Profil hotspot wajib dipilih.', 400);
      const price = Math.max(0, num(b.price, 0));
      const d = hsData();
      const used = new Set(d.vouchers.map((x) => x.code));
      const batch = text(b.batch, 60) || `BATCH-${new Date().toISOString().slice(0, 10)}`;
      const added = [];
      for (let i = 0; i < count; i++) {
        const code = makeCode(len, prefix, used);
        used.add(code);
        const row = { id: uid(), code, region, routerId: text(b.routerId, 80), profile, price, batch, status: 'belum', comment: text(b.comment, 120), createdAt: nowIso() };
        d.vouchers.push(row); added.push(row);
      }
      hsSave(d);
      try { audit(req, 'Buat voucher hotspot', `${count} voucher ${profile} (${region}) batch ${batch}`); } catch (e) {}
      res.json({ ok: true, data: added });
    } catch (e) { FAIL(res, e); }
  });

  app.post('/api/hotspot/vouchers/:id/sync', async (req, res) => {
    let conn;
    try {
      const d = hsData(); const v = d.vouchers.find((x) => x.id === req.params.id);
      if (!v) return FAIL(res, 'Voucher tidak ditemukan.', 404);
      if (!canSee(req, v.region)) return FAIL(res, 'Di luar akses akun Anda.', 403);
      const routers = routersOf(v.region).filter((r) => visibleRoutersSafe(req).some((x) => x.id === r.id));
      const r = (req.body && req.body.routerId ? routers.find((x) => x.id === req.body.routerId) : null) || routers.find((x) => x.id === v.routerId) || routers[0];
      if (!r) return FAIL(res, 'Router wilayah ini belum dikonfigurasi.', 400);
      conn = await connectWithCreds({ host: r.host, user: r.user, password: r.password || '', port: r.port, ssl: !!r.ssl });
      const found = await rosWrite(conn, '/ip/hotspot/user/print', ['?name=' + v.code, '=.proplist=.id,name'], 10000);
      if (!found.length) {
        await rosWrite(conn, '/ip/hotspot/user/add', [
          '=name=' + v.code, '=password=' + v.code, '=profile=' + v.profile,
          '=comment=' + (v.comment || `Pulse voucher ${v.batch}`).slice(0, 100),
        ], 10000);
      }
      v.routerId = r.id; v.syncedAt = nowIso(); v.syncRouter = r.label;
      hsSave(d);
      res.json({ ok: true, data: v, already: found.length > 0, router: r.label });
    } catch (e) { FAIL(res, e); }
    finally { if (conn) safeClose(conn); }
  });

  app.post('/api/hotspot/vouchers/sync-batch', async (req, res) => {
    const b = req.body || {};
    const batch = text(b.batch, 60);
    if (!batch) return FAIL(res, 'Batch wajib dipilih.', 400);
    const d = hsData();
    const list = d.vouchers.filter((x) => x.batch === batch && canSee(req, x.region) && !x.syncedAt);
    if (!list.length) return FAIL(res, 'Tidak ada voucher belum tersinkron di batch ini.', 400);
    let ok = 0, failed = 0;
    for (const v of list) {
      let conn;
      try {
        const routers = routersOf(v.region).filter((r) => visibleRoutersSafe(req).some((x) => x.id === r.id));
        const r = routers[0];
        if (!r) throw new Error('router wilayah belum ada');
        conn = await connectWithCreds({ host: r.host, user: r.user, password: r.password || '', port: r.port, ssl: !!r.ssl });
        const found = await rosWrite(conn, '/ip/hotspot/user/print', ['?name=' + v.code, '=.proplist=.id,name'], 10000);
        if (!found.length) await rosWrite(conn, '/ip/hotspot/user/add', ['=name=' + v.code, '=password=' + v.code, '=profile=' + v.profile, '=comment=' + (v.comment || batch).slice(0, 100)], 10000);
        v.routerId = r.id; v.syncedAt = nowIso(); v.syncRouter = r.label; ok++;
      } catch (e) { failed++; v.syncError = (e && e.message) || String(e); }
      finally { if (conn) safeClose(conn); }
    }
    hsSave(d);
    res.json({ ok: true, synced: ok, failed, data: list });
  });

  app.delete('/api/hotspot/vouchers/:id', (req, res) => {
    const d = hsData(); const v = d.vouchers.find((x) => x.id === req.params.id);
    if (!v) return FAIL(res, 'Voucher tidak ditemukan.', 404);
    if (!canSee(req, v.region)) return FAIL(res, 'Di luar akses akun Anda.', 403);
    hsSave({ vouchers: d.vouchers.filter((x) => x.id !== v.id) });
    res.json({ ok: true });
  });

  // ============================ KONFIGURASI MIKROTIK (read-only) ============================
  const cfgCache = new Map();
  async function readRouterConfig(r) {
    let conn;
    const t0 = Date.now();
    try {
      conn = await connectWithCreds({ host: r.host, user: r.user, password: r.password || '', port: r.port, ssl: !!r.ssl });
      const [ident, res, ppp, hsProf, hsSrv, pools, queues, active] = await Promise.all([
        rosWrite(conn, '/system/identity/print', ['=.proplist=name'], 12000),
        rosWrite(conn, '/system/resource/print', ['=.proplist=uptime,cpu-load,free-memory,total-memory,version,board-name'], 12000),
        rosWrite(conn, '/ppp/profile/print', ['=.proplist=name,rate-limit,local-address,remote-address'], 15000).catch(() => []),
        rosWrite(conn, '/ip/hotspot/user/profile/print', ['=.proplist=name,rate-limit,shared-users'], 15000).catch(() => []),
        rosWrite(conn, '/ip/hotspot/print', ['=.proplist=name,interface,address-pool,disabled'], 15000).catch(() => []),
        rosWrite(conn, '/ip/pool/print', ['=.proplist=name,ranges'], 15000).catch(() => []),
        rosWrite(conn, '/queue/simple/print', ['=.proplist=name,target,max-limit'], 15000).catch(() => []),
        rosWrite(conn, '/ppp/active/print', ['=.proplist=name,address,uptime,caller-id,service'], 15000).catch(() => []),
      ]);
      const v = {
        ok: true, ms: Date.now() - t0,
        identity: ident[0] ? ident[0].name : r.label,
        enabled: r.enabled !== false,
        ttlPppoe: r.ttlPppoe || '',
        portalIsolir: r.portalIsolir || '',
        resource: res[0] ? { uptime: res[0].uptime || '', cpu: res[0]['cpu-load'] || '', freeMem: res[0]['free-memory'] || '', totalMem: res[0]['total-memory'] || '', version: res[0].version || '', board: res[0]['board-name'] || '' } : null,
        pppProfiles: ppp.map((x) => ({ name: x.name, rateLimit: x['rate-limit'] || '', local: x['local-address'] || '', pool: x['remote-address'] || '' })),
        hotspotProfiles: hsProf.map((x) => ({ name: x.name, rateLimit: x['rate-limit'] || '', sharedUsers: x['shared-users'] || '' })),
        hotspotServers: hsSrv.map((x) => ({ name: x.name, iface: x.interface || '', pool: x['address-pool'] || '', disabled: x.disabled === 'true' })),
        pools: pools.map((x) => ({ name: x.name, ranges: x.ranges || '' })),
        queues: queues.map((x) => ({ name: x.name, target: x.target || '', maxLimit: x['max-limit'] || '' })),
        activeSessions: active.slice(0, 60).map((x) => ({ name: x.name, address: x.address || '', uptime: x.uptime || '', caller: x['caller-id'] || '', service: x.service || '' })),
        sessionCount: active.length,
      };
      cfgCache.set(r.id, { t: Date.now(), v });
      return v;
    } catch (e) {
      return { ok: false, ms: Date.now() - t0, error: (e && e.message) || String(e) };
    } finally { if (conn) safeClose(conn); }
  }

  app.get('/api/mikrotik/config', async (req, res) => {
    const routers = visibleRoutersSafe(req);
    const now = Date.now();
    const data = [];
    await mapWithConcurrency(routers, 3, async (r) => {
      const hit = cfgCache.get(r.id);
      let v;
      if (!req.query.fresh && hit && now - hit.t < 60000) v = hit.v;
      else v = await readRouterConfig(r);
      data.push({ id: r.id, label: r.label, region: r.region || '', host: r.host || '', port: r.port || '', ...v });
    });
    data.sort((a, b) => String(a.region).localeCompare(String(b.region)) || String(a.label).localeCompare(String(b.label)));
    res.json({ ok: true, data });
  });

  // ============================ INTEGRASI & API ============================
  const KEY_FILE = 'api-keys.json';
  const keyList = () => { const l = rd(KEY_FILE, []); return Array.isArray(l) ? l : []; };
  const keySave = (l) => wr(KEY_FILE, l);
  const hashCode = (t) => crypto.createHash('sha256').update(t).digest('hex');

  // Konfigurasi penyedia integrasi (payment gateway, mutasi bank, WA, ACS).
  // Disimpan terpisah di data/integrations.json; rahasia tidak pernah dikirim balik ke browser.
  const INT_FILE = 'integrations.json';
  const intStore = () => {
    const d = rd(INT_FILE, {});
    const providers = d && typeof d.providers === 'object' && d.providers ? d.providers : {};
    return { providers };
  };
  const intSave = (d) => wr(INT_FILE, d);
  const hasWa = () => {
    try { const st = rd('settings.json', {}); if (st && st.notifications && st.notifications.wa && st.notifications.wa.apiUrl) return true; } catch (e) {}
    return regionsAll().some((r) => r && r.wa && r.wa.apiUrl);
  };
  const hasTg = () => {
    try { const st = rd('settings.json', {}); if (st && st.notifications && st.notifications.telegram && st.notifications.telegram.botToken) return true; } catch (e) {}
    return regionsAll().some((r) => r && r.telegram && r.telegram.botToken);
  };
  const hasAcs = () => loadRouters().some((r) => r && r.acsUrl);
  const PROVIDERS = [
    { key: 'duitku', name: 'Duitku', kind: 'Payment gateway', desc: 'VA, QRIS, dan metode pembayaran melalui API merchant.', fields: [
      { key: 'merchantCode', label: 'Merchant code' }, { key: 'apiKey', label: 'API key', secret: true }, { key: 'baseUrl', label: 'Base URL', ph: 'https://api-prod.duitku.com' }] },
    { key: 'midtrans', name: 'Midtrans', kind: 'Payment gateway', desc: 'Pembayaran Snap dengan verifikasi status transaksi.', fields: [
      { key: 'merchantId', label: 'Merchant ID' }, { key: 'clientKey', label: 'Client key' }, { key: 'serverKey', label: 'Server key', secret: true }, { key: 'baseUrl', label: 'Base URL', ph: 'https://app.midtrans.com' }] },
    { key: 'xendit', name: 'Xendit', kind: 'Payment gateway', desc: 'Payment link dan fixed virtual account per pelanggan.', fields: [
      { key: 'apiKey', label: 'Secret API key', secret: true }, { key: 'callbackToken', label: 'Callback token', secret: true }, { key: 'baseUrl', label: 'Base URL', ph: 'https://api.xendit.co' }] },
    { key: 'payment-method', name: 'Metode pembayaran pelanggan', kind: 'Payment gateway', desc: 'Atur gateway voucher hotspot dan tagihan PPPoE.', fields: [
      { key: 'hotspotGateway', label: 'Gateway voucher hotspot', ph: 'duitku / midtrans / xendit' }, { key: 'invoiceGateway', label: 'Gateway tagihan PPPoE', ph: 'duitku / midtrans / xendit' }] },
    { key: 'manual-transfer', name: 'Transfer manual', kind: 'Payment gateway', desc: 'Rekening tujuan untuk pembayaran yang diverifikasi admin.', fields: [
      { key: 'bankName', label: 'Nama bank', ph: 'BCA / Mandiri' }, { key: 'accountNumber', label: 'Nomor rekening' }, { key: 'accountName', label: 'Atas nama' }, { key: 'notes', label: 'Catatan transfer' }] },
    { key: 'bni', name: 'Transfer langsung BNI', kind: 'Mutasi rekening', desc: 'Rekening tujuan dan koneksi mutasi untuk kode unik.', fields: [
      { key: 'accountNumber', label: 'Nomor rekening' }, { key: 'accountName', label: 'Atas nama' }, { key: 'apiKey', label: 'API key mutasi', secret: true }, { key: 'baseUrl', label: 'Base URL mutasi' }] },
    { key: 'bri', name: 'Transfer langsung BRI', kind: 'Mutasi rekening', desc: 'Rekening tujuan dan koneksi mutasi untuk kode unik.', fields: [
      { key: 'accountNumber', label: 'Nomor rekening' }, { key: 'accountName', label: 'Atas nama' }, { key: 'apiKey', label: 'API key mutasi', secret: true }, { key: 'baseUrl', label: 'Base URL mutasi' }] },
    { key: 'whatsapp', name: 'WhatsApp / Fonnte', kind: 'Komunikasi', desc: 'Pesan voucher lunas, tahapan PSB, tagihan, dan pemberitahuan layanan.', seed: hasWa, note: 'Pengiriman aktual memakai konfigurasi WhatsApp per wilayah (menu Wilayah).', fields: [
      { key: 'apiUrl', label: 'API URL gateway', ph: 'https://api.fonnte.com/send' }, { key: 'apiKey', label: 'Token / API key', secret: true }, { key: 'sender', label: 'Nomor pengirim' }] },
    { key: 'telegram', name: 'Telegram', kind: 'Komunikasi', desc: 'Notifikasi gangguan, tagihan, dan ringkasan operasional.', seed: hasTg, note: 'Bot aktif memakai konfigurasi Telegram per wilayah.', fields: [
      { key: 'botToken', label: 'Bot token', secret: true }, { key: 'chatId', label: 'Chat ID default' }] },
    { key: 'genieacs', name: 'GenieACS', kind: 'Device management', desc: 'Monitor ONU, parameter TR-069, pengaturan WiFi, dan reboot dari jarak jauh.', seed: hasAcs, note: 'URL ACS juga diatur per router di menu Mikrotik.', fields: [
      { key: 'url', label: 'NBI URL', ph: 'http://127.0.0.1:7557' }, { key: 'username', label: 'Username' }, { key: 'password', label: 'Password', secret: true }] },
  ];
  function providerOut(def, saved) {
    const cfg = (saved && saved.config) || {};
    const fields = def.fields.map((f) => ({
      key: f.key, label: f.label, ph: f.ph || '', secret: !!f.secret,
      value: f.secret ? '' : String(cfg[f.key] || ''),
      hasValue: !!(cfg[f.key] || ''),
    }));
    const hasAny = fields.some((f) => f.hasValue);
    const seeded = typeof def.seed === 'function' ? !!def.seed() : false;
    const configured = hasAny || seeded;
    return {
      key: def.key, name: def.name, kind: def.kind, desc: def.desc,
      note: def.note || '', fields,
      configured,
      enabled: configured && (saved ? saved.enabled !== false : true),
      source: hasAny ? 'integrasi' : seeded ? 'sistem' : '',
      updatedAt: (saved && saved.updatedAt) || '',
    };
  }

  app.get('/api/integrations', (req, res) => {
    const keys = keyList().map((k) => ({ id: k.id, name: k.name, prefix: k.prefix, createdAt: k.createdAt, lastUsedAt: k.lastUsedAt || '', revokedAt: k.revokedAt || '' }));
    const store = intStore();
    const providers = PROVIDERS.map((p) => providerOut(p, store.providers[p.key]));
    const info = {
      version: '4.3', baseUrl: `${req.protocol}://${req.get('host')}`,
      endpoints: [
        { method: 'GET', path: '/api/public/status', auth: 'tanpa kunci', desc: 'Ringkasan status publik (angka agregat, tanpa data pelanggan).' },
        { method: 'GET', path: '/api/public/ext/summary', auth: 'Bearer API key', desc: 'Ringkasan integrasi: jumlah router, wilayah, versi, waktu server.' },
        { method: 'GET', path: '/api/catalog', auth: 'sesi login', desc: 'Katalog paket internet per wilayah.' },
        { method: 'GET', path: '/api/ppp/customers?scope=all', auth: 'sesi login', desc: 'Daftar pelanggan PPPoE semua wilayah.' },
      ],
      keys, providers,
    };
    res.json({ ok: true, ...info, admin: !!req.user && req.user.role === 'admin', keysAdmin: !!req.user && req.user.role === 'admin' });
  });

  app.put('/api/integrations/providers/:key', (req, res) => {
    if (!req.user || req.user.role !== 'admin') return FAIL(res, 'Hanya admin yang bisa mengubah integrasi.', 403);
    const def = PROVIDERS.find((p) => p.key === req.params.key);
    if (!def) return FAIL(res, 'Penyedia integrasi tidak dikenal.', 404);
    try {
      const store = intStore();
      const cur = store.providers[def.key] || {};
      const cfg = { ...(cur.config || {}) };
      const b = req.body || {};
      const input = b.config && typeof b.config === 'object' ? b.config : {};
      def.fields.forEach((f) => {
        if (!Object.prototype.hasOwnProperty.call(input, f.key)) return;
        const v = text(input[f.key], 500);
        if (f.secret && (!v || /^\*+$/.test(v))) return; // jangan menimpa rahasia dengan kosong / mask
        cfg[f.key] = v;
      });
      store.providers[def.key] = {
        config: cfg,
        enabled: b.enabled === undefined ? (cur.enabled !== false) : !!b.enabled,
        updatedAt: nowIso(),
        updatedBy: (req.user && req.user.username) || '',
      };
      intSave(store);
      try { audit(req, 'Simpan integrasi', def.name); } catch (e) {}
      res.json({ ok: true, data: providerOut(def, store.providers[def.key]) });
    } catch (e) { FAIL(res, e); }
  });

  app.post('/api/integrations/keys', (req, res) => {
    if (!req.user || req.user.role !== 'admin') return FAIL(res, 'Hanya admin yang bisa membuat API key.', 403);
    const name = text((req.body || {}).name, 80);
    if (!name) return FAIL(res, 'Nama integrasi wajib diisi.', 400);
    const token = 'pulse_' + crypto.randomBytes(24).toString('hex');
    const row = { id: uid(), name, prefix: token.slice(0, 14), hash: hashCode(token), createdAt: nowIso() };
    const list = keyList(); list.push(row); keySave(list);
    try { audit(req, 'Buat API key', name); } catch (e) {}
    res.json({ ok: true, data: { id: row.id, name, token, prefix: row.prefix, createdAt: row.createdAt } });
  });

  app.delete('/api/integrations/keys/:id', (req, res) => {
    if (!req.user || req.user.role !== 'admin') return FAIL(res, 'Hanya admin yang bisa mencabut API key.', 403);
    const list = keyList(); const k = list.find((x) => x.id === req.params.id);
    if (!k) return FAIL(res, 'API key tidak ditemukan.', 404);
    k.revokedAt = nowIso();
    keySave(list);
    try { audit(req, 'Cabut API key', k.name); } catch (e) {}
    res.json({ ok: true });
  });

  // Endpoint publik dengan Bearer API key. Didaftarkan di PUBLIC_AUTH_PATHS server.js.
  app.get('/api/public/ext/summary', (req, res) => {
    res.set('Cache-Control', 'no-store');
    const auth = String(req.headers.authorization || '');
    const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    if (!token) return res.status(401).json({ ok: false, error: 'API key wajib dikirim lewat header Authorization: Bearer <token>.' });
    const list = keyList(); const k = list.find((x) => !x.revokedAt && x.hash === hashCode(token));
    if (!k) return res.status(401).json({ ok: false, error: 'API key tidak valid atau sudah dicabut.' });
    k.lastUsedAt = nowIso(); keySave(list);
    res.json({
      ok: true, app: 'Pulse MikroTik Monitor', version: '4.3', time: nowIso(),
      routers: loadRouters().length, regions: regionsAll().length,
    });
  });

  // ============================ RINGKASAN WILAYAH ============================
  app.get('/api/region-stats', (req, res) => {
    const routers = visibleRoutersSafe(req);
    const cat = (() => { try { return rd('packages-catalog.json', []); } catch (e) { return []; } })();
    const psb = psbList(); const tk = tkList(); const vouchers = hsData().vouchers;
    const data = regionsAll().filter((r) => canSee(req, r.name)).map((r) => ({
      name: r.name,
      routers: routers.filter((x) => norm(x.region) === norm(r.name)).length,
      packages: (Array.isArray(cat) ? cat : []).filter((p) => norm(p.region) === norm(r.name)).length,
      psbOpen: psb.filter((x) => norm(x.region) === norm(r.name) && !['aktif', 'batal'].includes(x.status)).length,
      ticketsOpen: tk.filter((x) => norm(x.region) === norm(r.name) && !['selesai', 'batal'].includes(x.status)).length,
      vouchers: vouchers.filter((x) => norm(x.region) === norm(r.name)).length,
    }));
    res.json({ ok: true, data });
  });
};
