// Katalog Paket Internet per Wilayah (tampilan kartu seperti panel ISP).
// Paket = metadata di Pulse (data/packages-catalog.json) yang menunjuk ke satu PPP profile di router wilayahnya.
//  - Harga pelanggan tetap disimpan lewat harga wilayah (prices-region.json) supaya invoice, auto invoice,
//    prorata, dan broadcast otomatis memakai harga yang sama.
//  - Saat paket dibuat/diubah, PPP profile dibuat/diperbarui di semua router milik wilayah itu (gagal di satu router
//    tidak membatalkan penyimpanan; hasil per router dikembalikan ke layar).
//  - Aturan Periode Aktif / Geser Jatuh Tempo dipakai invoice.js saat pembayaran lewat hooks.packageDueRule.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

module.exports = function setup(ctx) {
  const { hooks, app, loadRouters, visibleRouters, regionAllowed, connectWithCreds, safeClose, rosWrite, mapWithConcurrency, dataDir, audit } = ctx;

  const FILE = 'packages-catalog.json';
  const rd = (f, d) => { try { return JSON.parse(fs.readFileSync(path.join(dataDir, f), 'utf8')); } catch (e) { return d; } };
  const wr = (f, v) => { fs.mkdirSync(dataDir, { recursive: true }); fs.writeFileSync(path.join(dataDir, f), JSON.stringify(v, null, 2)); };
  const norm = (x) => String(x || '').trim().toLowerCase();
  const fail = (res, e, code = 500) => res.status(code).json({ ok: false, error: (e && e.message) || String(e) });
  const isScoped = (req) => !!req.user && (req.user.role !== 'admin' || (req.user.regions || []).length > 0);
  const load = () => { const l = rd(FILE, []); return Array.isArray(l) ? l : []; };
  const save = (l) => wr(FILE, l);
  const regionsAll = () => (rd('regions.json', []) || []);
  const canSee = (req, region) => !isScoped(req) || regionAllowed(req.user, region);

  // ---------- Kecepatan ----------
  const UNITS = { k: 1e3, M: 1e6, G: 1e9 };
  const UNIT_NAME = { k: 'Kbps', M: 'Mbps', G: 'Gbps' };
  const cleanUnit = (u) => ({ k: 'k', m: 'M', g: 'G' }[String(u || '').toLowerCase()] || null);
  const toRate = (o) => {
    if (!o) return null;
    const v = Number(o.v); const u = cleanUnit(o.u);
    if (!(v > 0) || !u || v > 1e6) return null;
    return { v: Math.round(v * 1000) / 1000, u };
  };
  const rateTxt = (o) => `${o.v}${o.u}`;
  const bps = (o) => o.v * UNITS[o.u];
  // rate-limit MikroTik: rx(upload)/tx(download) [burst-limit [threshold [time]]]
  function buildRateLimit(pk) {
    let s = `${rateTxt(pk.up)}/${rateTxt(pk.down)}`;
    if (pk.speedType === 'burst' && pk.burst) {
      const b = pk.burst;
      s += ` ${rateTxt(b.up)}/${rateTxt(b.down)} ${rateTxt(b.thrUp)}/${rateTxt(b.thrDown)} ${b.time}/${b.time}`;
    }
    return s;
  }
  function autoProfileName(pk) {
    const n = (o) => `${o.v}${UNIT_NAME[o.u]}`;
    const same = pk.down.v === pk.up.v && pk.down.u === pk.up.u;
    return (same ? n(pk.down) : `${n(pk.down)}-${n(pk.up)}`) + (pk.speedType === 'burst' ? '-Burst' : '');
  }
  // "10M/10M 20M/20M 8M/8M 8/8" -> objek (null jika tidak dikenali)
  function parseOne(tok) {
    const m = /^(\d+(?:\.\d+)?)([kKmMgG]?)$/.exec(tok || ''); if (!m) return null;
    let b = parseFloat(m[1]) * ({ '': 1, k: 1e3, m: 1e6, g: 1e9 }[m[2].toLowerCase()]);
    if (!(b > 0)) return null;
    for (const [u, f] of [['G', 1e9], ['M', 1e6], ['k', 1e3]]) if (b >= f && b % f === 0) return { v: b / f, u };
    return { v: Math.round((b / 1e3) * 1000) / 1000, u: 'k' };
  }
  function parseRateLimit(rl) {
    const parts = String(rl || '').trim().split(/\s+/).filter(Boolean);
    if (!parts.length || parts.length > 4) return null;
    const pair = (t) => { const x = String(t || '').split('/'); if (x.length !== 2) return null; const a = parseOne(x[0]), b = parseOne(x[1]); return a && b ? { up: a, down: b } : null; };
    const base = pair(parts[0]); if (!base) return null;
    const out = { speedType: 'fix', up: base.up, down: base.down };
    if (parts.length >= 2) {
      const bl = pair(parts[1]); if (!bl) return null;
      const th = parts[2] ? pair(parts[2]) : { up: base.up, down: base.down };
      const tm = parts[3] ? String(parts[3]).split('/')[0] : '10';
      if (!th || !/^\d+$/.test(tm)) return null;
      out.speedType = 'burst'; out.burst = { up: bl.up, down: bl.down, thrUp: th.up, thrDown: th.down, time: Math.min(3600, Math.max(1, +tm)) };
    }
    return out;
  }

  // ---------- Validasi & bentuk data ----------
  const money = (v) => { if (v === undefined || v === null || v === '') return NaN; const n = Number(String(v).replace(/[^\d]/g, '')); return Number.isFinite(n) && String(v).replace(/[^\d]/g, '') !== '' ? n : NaN; };
  const flag = (v) => v === true || v === 'true' || v === 1;
  const text = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
  const BAD_NAME = /[\x00-\x1f"]/;

  function normalizeBody(b, cur) {
    const o = {};
    o.name = text(b.name, 64);
    if (!o.name) return { error: 'Nama paket wajib diisi.' };
    if (BAD_NAME.test(o.name)) return { error: 'Nama paket tidak boleh mengandung tanda kutip ganda atau karakter kontrol.' };
    o.region = text(b.region, 80);
    if (!o.region) return { error: 'Wilayah wajib dipilih.' };
    const reg = regionsAll().find((x) => norm(x.name) === norm(o.region));
    if (!reg) return { error: 'Wilayah tidak ditemukan.', code: 404 };
    o.region = reg.name;
    o.speedType = b.speedType === 'burst' ? 'burst' : 'fix';
    o.down = toRate(b.down); o.up = toRate(b.up);
    if (!o.down || !o.up) return { error: 'Kecepatan download dan upload wajib diisi (angka lebih dari 0).' };
    if (o.speedType === 'burst') {
      const bb = b.burst || {};
      const bd = toRate(bb.down), bu = toRate(bb.up), td = toRate(bb.thrDown), tu = toRate(bb.thrUp); const time = Math.round(Number(bb.time));
      if (!bd || !bu || !td || !tu) return { error: 'Lengkapi Burst limit dan Burst threshold (download & upload).' };
      if (!(time >= 1 && time <= 3600)) return { error: 'Burst time harus 1–3600 detik.' };
      if (bps(bd) < bps(o.down) || bps(bu) < bps(o.up)) return { error: 'Burst limit tidak boleh lebih kecil dari kecepatan dasar.' };
      if (bps(td) > bps(bd) || bps(tu) > bps(bu)) return { error: 'Burst threshold tidak boleh lebih besar dari burst limit.' };
      o.burst = { down: bd, up: bu, thrDown: td, thrUp: tu, time };
    }
    o.period = b.period === 'active' ? 'active' : 'fix';
    o.shiftDue = o.period === 'fix' && flag(b.shiftDue);
    o.useProfileName = flag(b.useProfileName);
    o.profileName = text(b.profileName, 64) || (o.useProfileName ? o.name : autoProfileName(o));
    if (BAD_NAME.test(o.profileName)) return { error: 'Profile name tidak boleh mengandung tanda kutip ganda atau karakter kontrol.' };
    o.showUpgrade = flag(b.showUpgrade); o.legacy = flag(b.legacy);
    o.active = b.active === undefined ? (cur ? cur.active !== false : true) : flag(b.active);
    o.description = text(b.description, 240);
    o.public = b.public === undefined ? (cur ? cur.public !== false : true) : flag(b.public);
    o.selfChange = b.selfChange === undefined ? (cur ? !!cur.selfChange : false) : flag(b.selfChange);
    const pic = money(b.picFee);
    o.picFee = Number.isNaN(pic) ? (cur ? Number(cur.picFee) || 0 : 0) : Math.max(0, pic);
    o.tax = b.tax === undefined ? (cur ? Number(cur.tax) || 0 : 0) : Math.max(0, Math.min(100, Number(b.tax) || 0));
    o.bhp = b.bhp === undefined ? (cur ? !!cur.bhp : false) : flag(b.bhp);
    const prov = money(b.providerPrice), price = money(b.price);
    if (Number.isNaN(prov)) return { error: 'Harga Provider wajib diisi (angka, 0 = gratis).' };
    if (Number.isNaN(price)) return { error: 'Harga Reseller wajib diisi (angka, 0 = gratis).' };
    if (prov > 1e10 || price > 1e10) return { error: 'Harga terlalu besar.' };
    o.providerPrice = prov; o.price = price;
    o.local = text(b.local, 45); o.pool = text(b.pool, 64);
    // Parent queue tidak lagi diatur dari katalog (sudah ada di PPP profile router).
    // Bila field tidak dikirim, nilai lama dipertahankan supaya edit lain tidak menghapusnya.
    o.parentQueue = b.parentQueue === undefined ? (cur ? text(cur.parentQueue, 64) : '') : text(b.parentQueue, 64);
    o.ranges = text(b.ranges, 200); o.queueType = text(b.queueType, 64); o.insertQueue = text(b.insertQueue, 64);
    if (/[\s"]/.test(o.local) || BAD_NAME.test(o.pool) || BAD_NAME.test(o.parentQueue) || BAD_NAME.test(o.queueType) || BAD_NAME.test(o.insertQueue) || BAD_NAME.test(o.ranges)) {
      return { error: 'Local address / IP pool / range / parent queue / queue type tidak valid.' };
    }
    // Router yang berlaku untuk paket (ceklis di form). Kosong = semua router wilayah (data lama).
    const regRouters = routersOf(o.region);
    if (b.routerIds === undefined) {
      o.routerIds = cur && Array.isArray(cur.routerIds) ? cur.routerIds.filter((id) => regRouters.some((r) => r.id === id)) : [];
    } else {
      const raw = Array.isArray(b.routerIds) ? b.routerIds : [];
      const ids = [...new Set(raw.map((x) => text(x, 80)).filter(Boolean))];
      if (!ids.length) return { error: 'Centang minimal satu router untuk paket ini.' };
      if (ids.some((id) => !regRouters.some((r) => r.id === id))) return { error: 'Router yang dipilih tidak termasuk wilayah paket.' };
      o.routerIds = ids;
    }
    return { o };
  }

  const pub = (p) => ({ ...p, routerIds: Array.isArray(p.routerIds) ? p.routerIds : [], rateLimit: buildRateLimit(p) });

  // ---------- Sinkron PPP profile ke router wilayah ----------
  // Router yang dinonaktifkan tidak ikut disinkronkan/dibaca modul billing.
  const routersOf = (region) => loadRouters().filter((r) => norm(r.region) === norm(region) && r.enabled !== false);
  // routerIds kosong = semua router aktif wilayah; bila berisi, hanya router terpilih.
  const routersFor = (region, ids) => {
    const all = routersOf(region);
    const want = Array.isArray(ids) ? ids.filter(Boolean) : [];
    if (!want.length) return all;
    const set = new Set(want);
    return all.filter((r) => set.has(r.id));
  };
  async function syncProfile(pk, { forceRate }) {
    const rate = buildRateLimit(pk);
    const rows = await mapWithConcurrency(routersFor(pk.region, pk.routerIds), 3, async (r) => {
      let conn;
      try {
        conn = await connectWithCreds({ host: r.host, user: r.user, password: r.password || '', port: r.port, ssl: !!r.ssl });
        const found = await rosWrite(conn, '/ppp/profile/print', ['?name=' + pk.profileName, '=.proplist=.id,rate-limit'], 15000);
        if (!found.length) {
          const p = ['=name=' + pk.profileName, '=rate-limit=' + rate];
          if (pk.local) p.push('=local-address=' + pk.local);
          if (pk.pool) p.push('=remote-address=' + pk.pool);
          else if (pk.ranges) p.push('=remote-address=' + pk.ranges);
          if (pk.parentQueue) p.push('=parent-queue=' + pk.parentQueue);
          if (pk.queueType) p.push('=queue-type=' + pk.queueType);
          await rosWrite(conn, '/ppp/profile/add', p, 15000);
          return { router: r.label, status: 'dibuat' };
        }
        if (forceRate && (found[0]['rate-limit'] || '') !== rate) {
          await rosWrite(conn, '/ppp/profile/set', ['=.id=' + found[0]['.id'], '=rate-limit=' + rate], 15000);
          return { router: r.label, status: 'diperbarui' };
        }
        return { router: r.label, status: 'sudah ada' };
      } catch (e) { return { router: r.label, status: 'gagal', error: (e && e.message) || String(e) }; }
      finally { if (conn) safeClose(conn); }
    });
    return rows;
  }
  const syncTxt = (rows) => {
    if (!rows.length) return 'Wilayah ini belum punya router, profile belum dibuat di MikroTik.';
    const bad = rows.filter((x) => x.status === 'gagal');
    return bad.length ? `Profile gagal disinkronkan di: ${bad.map((x) => `${x.router} (${x.error})`).join('; ')}.` : '';
  };

  function savePrice(pk, price) { if (hooks.setRegionPrice) hooks.setRegionPrice(pk.region, pk.profileName, price); }

  // Satu profile hanya boleh dimiliki satu paket per wilayah (harga invoice dikunci dengan nama profile)
  function conflict(list, o, exceptId) {
    const same = (x) => x.id !== exceptId && norm(x.region) === norm(o.region);
    if (list.some((x) => same(x) && norm(x.name) === norm(o.name))) return 'Nama paket sudah ada di wilayah ini.';
    if (list.some((x) => same(x) && norm(x.profileName) === norm(o.profileName))) return `Profile name "${o.profileName}" sudah dipakai paket lain di wilayah ini.`;
    return '';
  }

  // ---------- API ----------
  app.get('/api/catalog', (req, res) => {
    const list = load().filter((p) => canSee(req, p.region));
    const regions = regionsAll().filter((r) => canSee(req, r.name)).map((r) => {
      const rs = routersOf(r.name);
      return { name: r.name, routers: rs.length, routerList: rs.map((x) => ({ id: x.id, label: x.label, host: x.host || '' })) };
    });
    res.json({ ok: true, regions, data: list.map(pub) });
  });

  // Pilihan IP Pool, Parent Queue, dan Queue Type dibaca langsung dari router wilayah (form katalog)
  app.get('/api/catalog/options', async (req, res) => {
    try {
      const region = text(req.query.region, 80);
      if (!region) return fail(res, 'Wilayah wajib dipilih.', 400);
      if (!canSee(req, region)) return fail(res, 'Wilayah ini di luar akses akun Anda.', 403);
      const reg = regionsAll().find((x) => norm(x.name) === norm(region));
      if (!reg) return fail(res, 'Wilayah tidak ditemukan.', 404);
      const selIds = req.query.routerIds !== undefined ? String(req.query.routerIds || '').split(',').map((x) => x.trim()).filter(Boolean) : null;
      const routers = selIds && selIds.length ? routersFor(reg.name, selIds) : routersOf(reg.name);
      if (!routers.length) return res.json({ ok: true, region: reg.name, router: null, pools: [], queues: [], queueTypes: [], errors: [selIds && selIds.length ? 'Router yang dicentang tidak aktif di wilayah ini.' : 'Belum ada router aktif di wilayah ini.'] });
      const errors = [];
      for (const r of routers) {
        let conn;
        try {
          conn = await connectWithCreds({ host: r.host, user: r.user, password: r.password || '', port: r.port, ssl: !!r.ssl });
          const run = async (label, cmd, params) => {
            try { return await rosWrite(conn, cmd, params, 15000); }
            catch (e) { try { return await rosWrite(conn, cmd, [], 15000); } catch (e2) { errors.push(`${label}: ${(e2 && e2.message) || e2}`); return []; } }
          };
          const poolsRaw = await run('IP pool', '/ip/pool/print', ['=.proplist=name,ranges']);
          const tree = await run('Queue Tree', '/queue/tree/print', ['=.proplist=name']);
          const simple = await run('Simple Queue', '/queue/simple/print', ['=.proplist=name,dynamic']);
          const qTypes = await run('Queue Type', '/queue/type/print', ['=.proplist=name']);
          const seen = new Set();
          const queues = [];
          tree.filter((x) => x.name).forEach((x) => { if (!seen.has(x.name)) { seen.add(x.name); queues.push({ name: x.name, type: 'Queue Tree' }); } });
          simple.filter((x) => x.dynamic !== 'true' && x.name).forEach((x) => { if (!seen.has(x.name)) { seen.add(x.name); queues.push({ name: x.name, type: 'Simple Queue' }); } });
          return res.json({
            ok: true, region: reg.name,
            router: { id: r.id, label: r.label },
            pools: poolsRaw.filter((x) => x.name).map((x) => ({ name: x.name, ranges: x.ranges || '' })),
            queues,
            queueTypes: qTypes.map((x) => x.name).filter(Boolean),
            errors,
          });
        } catch (e) {
          errors.push(`${r.label}: ${(e && e.message) || e}`);
        } finally { if (conn) { try { safeClose(conn); } catch (e) { /* abaikan */ } } }
      }
      res.json({ ok: true, region: reg.name, router: null, pools: [], queues: [], queueTypes: [], errors });
    } catch (e) { fail(res, e); }
  });

  app.post('/api/catalog', async (req, res) => {
    const n = normalizeBody(req.body || {});
    if (n.error) return fail(res, n.error, n.code || 400);
    const o = n.o;
    if (!canSee(req, o.region)) return fail(res, 'Wilayah ini di luar akses akun Anda.', 403);
    const list = load();
    const c = conflict(list, o); if (c) return fail(res, c, 400);
    const pk = { id: crypto.randomUUID(), ...o, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
    try {
      list.push(pk); save(list); savePrice(pk, pk.price);
      const sync = await syncProfile(pk, { forceRate: false });
      audit(req, 'Tambah paket katalog', `${pk.name} (profile ${pk.profileName}, wilayah ${pk.region})`);
      res.json({ ok: true, data: pub(pk), sync, warning: syncTxt(sync) });
    } catch (e) { fail(res, e); }
  });

  app.put('/api/catalog/:id', async (req, res) => {
    const list = load(); const i = list.findIndex((x) => x.id === req.params.id);
    if (i < 0) return fail(res, 'Paket tidak ditemukan.', 404);
    const old = list[i];
    if (!canSee(req, old.region)) return fail(res, 'Paket ini di luar akses akun Anda.', 403);
    const n = normalizeBody(req.body || {}, old);
    if (n.error) return fail(res, n.error, n.code || 400);
    const o = n.o;
    if (!canSee(req, o.region)) return fail(res, 'Wilayah ini di luar akses akun Anda.', 403);
    if (norm(o.region) !== norm(old.region)) return fail(res, 'Wilayah paket tidak bisa dipindah. Buat paket baru di wilayah tujuan.', 400);
    const c = conflict(list, o, old.id); if (c) return fail(res, c, 400);
    const pk = { ...old, ...o, id: old.id, updatedAt: new Date().toISOString() };
    try {
      list[i] = pk; save(list); savePrice(pk, pk.price);
      const rateChanged = buildRateLimit(old) !== buildRateLimit(pk) || old.profileName !== pk.profileName;
      const sync = await syncProfile(pk, { forceRate: rateChanged });
      audit(req, 'Edit paket katalog', `${pk.name} (profile ${pk.profileName}, wilayah ${pk.region})`);
      const note = old.profileName !== pk.profileName ? `Profile lama "${old.profileName}" di MikroTik tidak diubah/dihapus (masih dipakai pelanggan lama). ` : '';
      res.json({ ok: true, data: pub(pk), sync, warning: note + syncTxt(sync) });
    } catch (e) { fail(res, e); }
  });

  // Hapus dari katalog saja; PPP profile di router dan harga wilayah tidak disentuh supaya pelanggan & invoice aman
  app.delete('/api/catalog/:id', (req, res) => {
    const list = load(); const p = list.find((x) => x.id === req.params.id);
    if (!p) return fail(res, 'Paket tidak ditemukan.', 404);
    if (!canSee(req, p.region)) return fail(res, 'Paket ini di luar akses akun Anda.', 403);
    save(list.filter((x) => x.id !== p.id));
    audit(req, 'Hapus paket katalog', `${p.name} (wilayah ${p.region})`);
    res.json({ ok: true });
  });

  // Hapus banyak paket sekaligus dari katalog. Router, harga, dan pelanggan tidak disentuh.
  app.post('/api/catalog/bulk-delete', (req, res) => {
    try {
      const ids = [...new Set((Array.isArray(req.body && req.body.ids) ? req.body.ids : []).map(String))].slice(0, 500);
      if (!ids.length) return fail(res, 'Pilih minimal satu paket.', 400);
      const list = load();
      const allowed = []; const skipped = [];
      for (const id of ids) {
        const p = list.find((x) => x.id === id);
        if (!p) { skipped.push({ id, reason: 'tidak ditemukan' }); continue; }
        if (!canSee(req, p.region)) { skipped.push({ id, name: p.name, reason: 'di luar wilayah akun' }); continue; }
        allowed.push(p);
      }
      if (!allowed.length) return fail(res, 'Tidak ada paket yang bisa dihapus.', 403);
      const del = new Set(allowed.map((p) => p.id));
      save(list.filter((x) => !del.has(x.id)));
      audit(req, 'Hapus paket katalog (massal)', `${allowed.length} paket: ${allowed.slice(0, 10).map((p) => p.name).join(', ')}${allowed.length > 10 ? '…' : ''}`);
      res.json({ ok: true, removed: allowed.length, skipped });
    } catch (e) { fail(res, e); }
  });

  // Jumlah pelanggan per profile, per wilayah (dibaca dari PPP secret tiap router; cache 60 dtk)
  const usageCache = new Map();
  app.get('/api/catalog/usage', async (req, res) => {
    try {
      const routers = visibleRouters(req); const now = Date.now();
      const results = await mapWithConcurrency(routers, 3, async (r) => {
        const hit = usageCache.get(r.id);
        if (hit && now - hit.t < 60000 && !req.query.fresh) return { r, ...hit.v };
        let conn;
        try {
          conn = await connectWithCreds({ host: r.host, user: r.user, password: r.password || '', port: r.port, ssl: !!r.ssl });
          const rows = await rosWrite(conn, '/ppp/secret/print', ['=.proplist=profile'], 20000);
          const cnt = {}; rows.forEach((x) => { cnt[x.profile] = (cnt[x.profile] || 0) + 1; });
          const v = { ok: true, cnt }; usageCache.set(r.id, { t: now, v }); return { r, ...v };
        } catch (e) { return { r, ok: false, error: (e && e.message) || String(e), cnt: {} }; }
        finally { if (conn) safeClose(conn); }
      });
      const usage = {}; const errors = [];
      results.forEach(({ r, ok, cnt, error }) => {
        const k = norm(r.region); usage[k] = usage[k] || {};
        Object.keys(cnt).forEach((n) => { usage[k][n] = (usage[k][n] || 0) + cnt[n]; });
        if (!ok) errors.push(`${r.label}: ${error}`);
      });
      res.json({ ok: true, usage, errors });
    } catch (e) { fail(res, e); }
  });

  // Impor PPP profile yang sudah ada di router wilayah ke katalog (yang sudah terdaftar dilewati)
  app.post('/api/catalog/import', async (req, res) => {
    const region = text((req.body || {}).region, 80);
    const reg = regionsAll().find((x) => norm(x.name) === norm(region));
    if (!reg) return fail(res, 'Pilih wilayah yang valid.', 400);
    if (!canSee(req, reg.name)) return fail(res, 'Wilayah ini di luar akses akun Anda.', 403);
    const routers = routersOf(reg.name);
    if (!routers.length) return fail(res, 'Wilayah ini belum punya router.', 400);
    try {
      const found = new Map(); const errors = [];
      await mapWithConcurrency(routers, 3, async (r) => {
        let conn;
        try {
          conn = await connectWithCreds({ host: r.host, user: r.user, password: r.password || '', port: r.port, ssl: !!r.ssl });
          const rows = await rosWrite(conn, '/ppp/profile/print', ['=.proplist=name,rate-limit,local-address,remote-address,parent-queue'], 20000);
          rows.forEach((x) => { if (x.name && !found.has(x.name)) found.set(x.name, x); });
        } catch (e) { errors.push(`${r.label}: ${(e && e.message) || e}`); }
        finally { if (conn) safeClose(conn); }
      });
      const list = load(); const added = []; const skipped = [];
      const priceOf = hooks.priceOf || (() => 0);
      for (const [name, x] of found) {
        if (/^default(-encryption)?$/i.test(name)) continue;
        if (list.some((p) => norm(p.region) === norm(reg.name) && (norm(p.profileName) === norm(name) || norm(p.name) === norm(name)))) continue;
        const sp = parseRateLimit(x['rate-limit']);
        if (!sp) { skipped.push(`${name} (rate-limit ${x['rate-limit'] ? 'tidak dikenali' : 'kosong'})`); continue; }
        const price = Number(priceOf(name, reg.name)) || 0;
        const pk = {
          id: crypto.randomUUID(), name, region: reg.name, ...sp, period: 'fix', shiftDue: true, useProfileName: true, profileName: name,
          showUpgrade: false, legacy: false, active: true, providerPrice: price, price,
          description: '', public: true, selfChange: false, picFee: 0, tax: 0, bhp: false,
          local: x['local-address'] || '', pool: x['remote-address'] || '', parentQueue: x['parent-queue'] && x['parent-queue'] !== 'none' ? x['parent-queue'] : '',
          ranges: '', queueType: '', insertQueue: '',
          createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
        };
        list.push(pk); added.push(name);
      }
      if (added.length) save(list);
      audit(req, 'Impor paket ke katalog', `${added.length} paket dari wilayah ${reg.name}`);
      res.json({ ok: true, added, skipped, errors });
    } catch (e) { fail(res, e); }
  });

  // ---------- Hook untuk modul lain ----------
  // invoice.js: aturan jatuh tempo saat pembayaran. null = paket tidak ada di katalog (perilaku lama).
  hooks.packageDueRule = (profile, region) => {
    const p = load().find((x) => norm(x.region) === norm(region) && x.profileName === profile);
    return p ? { period: p.period, shift: !!p.shiftDue } : null;
  };
  hooks.renameCatalogRegion = (from, to) => {
    const l = load(); let ch = false;
    l.forEach((p) => { if (norm(p.region) === norm(from)) { p.region = to; ch = true; } });
    if (ch) save(l);
  };
  hooks.catalogCount = (region) => load().filter((p) => norm(p.region) === norm(region)).length;
  // Nama paket Internet (katalog) untuk sebuah PPP profile di wilayah tertentu.
  hooks.catalogPackageName = (region, profile) => {
    if (!profile) return '';
    const p = load().find((x) => norm(x.region) === norm(region) && x.profileName === profile);
    return p ? p.name : '';
  };
};
