// Paket Halaman Publik: daftar paket yang tampil di /paket, dikelola manual
// (nama, kecepatan Mbps, harga) dan TIDAK terikat ke PPP profile router.
// Disimpan terpisah di data/public-packages.json agar tidak mengubah katalog billing/router.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

module.exports = function setup(ctx) {
  const { app, dataDir, regionAllowed, loadRouters, audit, hooks } = ctx;

  const FILE = 'public-packages.json';
  const rd = (f, d) => { try { const v = JSON.parse(fs.readFileSync(path.join(dataDir, f), 'utf8')); return v == null ? d : v; } catch (e) { return d; } };
  const wr = (f, v) => { fs.mkdirSync(dataDir, { recursive: true }); fs.writeFileSync(path.join(dataDir, f), JSON.stringify(v, null, 2)); };
  const norm = (x) => String(x == null ? '' : x).trim().toLowerCase();
  const text = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
  const flag = (v) => v === true || v === 'true' || v === 1 || v === '1' || v === 'on';
  const nowIso = () => new Date().toISOString();
  const uid = () => crypto.randomUUID();
  const FAIL = (res, e, code = 500) => res.status(code).json({ ok: false, error: (e && e.message) || String(e) });

  const regionsAll = () => { const l = rd('regions.json', []); return Array.isArray(l) ? l : []; };
  const regionName = (v) => { const r = regionsAll().find((x) => norm(x.name) === norm(v)); return r ? r.name : ''; };
  const routersOf = (region) => loadRouters().filter((r) => norm(r.region) === norm(region) && r.enabled !== false);
  const isScoped = (req) => !!req.user && (req.user.role !== 'admin' || (req.user.regions || []).length > 0);
  const canSee = (req, region) => !isScoped(req) || regionAllowed(req.user, region);

  const list = () => { const l = rd(FILE, []); return Array.isArray(l) ? l : []; };
  const save = (l) => wr(FILE, l);

  const INTERNAL_PKG = /(expire|isolir|blokir|block|remote|vpn|dummy|test)/i;
  const sellableCatalog = (p) => !!p && p.active !== false && p.public !== false
    && !INTERNAL_PKG.test(String(p.name || '')) && !INTERNAL_PKG.test(String(p.profileName || ''));
  const UNITS = { k: 1e3, M: 1e6, G: 1e9 };
  const mbpsOf = (rate) => (rate && rate.v && UNITS[rate.u] ? Math.round((Number(rate.v) * UNITS[rate.u]) / 1e5) / 10 : 0);

  const sortRows = (rows) => rows.sort((a, b) =>
    String(a.region).localeCompare(String(b.region), 'id', { numeric: true })
    || (Number(a.order) || 0) - (Number(b.order) || 0)
    || String(a.name).localeCompare(String(b.name), 'id', { numeric: true }));

  function clean(b, cur) {
    const o = {};
    o.region = regionName(b.region);
    if (!o.region) return { error: 'Wilayah wajib dipilih.' };
    o.name = text(b.name, 80);
    if (!o.name) return { error: 'Nama paket wajib diisi.' };
    const mbps = Number(String(b.mbps == null ? '' : b.mbps).replace(',', '.'));
    if (!(mbps > 0) || mbps > 100000) return { error: 'Kecepatan (Mbps) wajib diisi angka lebih dari 0.' };
    o.mbps = Math.round(mbps * 1000) / 1000;
    const up = Number(String(b.up == null ? '' : b.up).replace(',', '.'));
    o.up = up > 0 ? Math.round(up * 1000) / 1000 : 0; // 0 = sama dengan download
    if (o.up > 100000) return { error: 'Kecepatan upload terlalu besar.' };
    const price = Number(String(b.price == null ? '' : b.price).replace(/[^\d.-]/g, ''));
    if (!Number.isFinite(price) || price < 0 || price > 1e10) return { error: 'Harga tidak valid.' };
    o.price = price;
    o.description = text(b.description, 240);
    o.profile = text(b.profile, 64); // opsional: hanya untuk prefill Tambah Pelanggan
    o.active = b.active === undefined ? (cur ? cur.active !== false : true) : flag(b.active);
    const ord = Number(b.order);
    o.order = Number.isFinite(ord) ? Math.round(ord) : (cur ? Number(cur.order) || 0 : 0);
    return { o };
  }

  // ---------- API admin ----------
  app.get('/api/public-packages', (req, res) => {
    try {
      const data = sortRows(list().filter((x) => canSee(req, x.region)));
      const regions = regionsAll().filter((r) => canSee(req, r.name)).map((r) => ({ name: r.name, routers: routersOf(r.name).length }));
      res.json({ ok: true, data, regions });
    } catch (e) { FAIL(res, e); }
  });

  app.post('/api/public-packages', (req, res) => {
    try {
      const n = clean(req.body || {});
      if (n.error) return FAIL(res, n.error, 400);
      if (!canSee(req, n.o.region)) return FAIL(res, 'Wilayah ini di luar akses akun Anda.', 403);
      const rows = list();
      const dup = rows.find((x) => norm(x.region) === norm(n.o.region) && norm(x.name) === norm(n.o.name));
      if (dup) return FAIL(res, 'Nama paket itu sudah ada di wilayah tersebut.', 400);
      const row = { id: uid(), ...n.o, createdAt: nowIso(), updatedAt: nowIso() };
      rows.push(row); save(rows);
      try { audit(req, 'Tambah paket publik', `${row.name} (${row.region}, ${row.mbps} Mbps)`); } catch (e) { /* abaikan */ }
      res.json({ ok: true, data: row });
    } catch (e) { FAIL(res, e); }
  });

  app.put('/api/public-packages/:id', (req, res) => {
    try {
      const rows = list(); const i = rows.findIndex((x) => x.id === req.params.id);
      if (i < 0) return FAIL(res, 'Paket tidak ditemukan.', 404);
      const old = rows[i];
      if (!canSee(req, old.region)) return FAIL(res, 'Paket ini di luar akses akun Anda.', 403);
      const n = clean(req.body || {}, old);
      if (n.error) return FAIL(res, n.error, 400);
      if (!canSee(req, n.o.region)) return FAIL(res, 'Wilayah ini di luar akses akun Anda.', 403);
      const dup = rows.find((x) => x.id !== old.id && norm(x.region) === norm(n.o.region) && norm(x.name) === norm(n.o.name));
      if (dup) return FAIL(res, 'Nama paket itu sudah ada di wilayah tersebut.', 400);
      const row = { ...old, ...n.o, id: old.id, updatedAt: nowIso() };
      rows[i] = row; save(rows);
      try { audit(req, 'Edit paket publik', `${row.name} (${row.region}, ${row.mbps} Mbps)`); } catch (e) { /* abaikan */ }
      res.json({ ok: true, data: row });
    } catch (e) { FAIL(res, e); }
  });

  app.delete('/api/public-packages/:id', (req, res) => {
    try {
      const rows = list(); const i = rows.findIndex((x) => x.id === req.params.id);
      if (i < 0) return FAIL(res, 'Paket tidak ditemukan.', 404);
      const row = rows[i];
      if (!canSee(req, row.region)) return FAIL(res, 'Paket ini di luar akses akun Anda.', 403);
      rows.splice(i, 1); save(rows);
      try { audit(req, 'Hapus paket publik', `${row.name} (${row.region})`); } catch (e) { /* abaikan */ }
      res.json({ ok: true });
    } catch (e) { FAIL(res, e); }
  });

  // Impor awal dari Katalog Paket (nilai bisa diedit/dihapus setelah masuk).
  app.post('/api/public-packages/import', (req, res) => {
    try {
      const rows = list();
      const cat = rd('packages-catalog.json', []);
      const regions = regionsAll();
      let added = 0;
      (Array.isArray(cat) ? cat : []).forEach((p, idx) => {
        if (!sellableCatalog(p)) return;
        const region = regionName(p.region);
        if (!region) return;
        const rg = regions.find((x) => norm(x.name) === norm(region));
        if (!rg) return;
        if (!routersOf(region).length) return;
        if (!canSee(req, region)) return;
        if (rows.some((x) => norm(x.region) === norm(region) && norm(x.name) === norm(p.name))) return;
        let price = 0;
        try { price = hooks && hooks.priceOf ? Number(hooks.priceOf(p.profileName || p.name, region)) || 0 : 0; } catch (e) { price = 0; }
        if (!price) price = Math.max(0, Number(p.price) || 0);
        rows.push({
          id: uid(), region, name: text(p.name, 80), mbps: mbpsOf(p.down) || 0,
          up: mbpsOf(p.up) && mbpsOf(p.up) !== mbpsOf(p.down) ? mbpsOf(p.up) : 0,
          price, description: text(p.description, 240), profile: text(p.profileName || '', 64),
          active: true, order: idx, createdAt: nowIso(), updatedAt: nowIso(),
        });
        added++;
      });
      save(rows);
      try { audit(req, 'Impor paket publik dari katalog', `${added} paket`); } catch (e) { /* abaikan */ }
      res.json({ ok: true, added, total: rows.length });
    } catch (e) { FAIL(res, e); }
  });
};
