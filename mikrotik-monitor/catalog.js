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
  // Deteksi versi RouterOS dari /system/resource/print. Sejak 7.18 PPP profile memakai
  // Queue Type Rx dan Tx terpisah (di API tetap satu properti `queue-type` berformat rx/tx).
  function parseRosVersion(v) {
    const m = /^(\d+)\.(\d+)(?:\.(\d+))?/.exec(String(v || '').trim());
    if (!m) return null;
    return { major: +m[1], minor: +m[2], patch: +(m[3] || 0), text: `${m[1]}.${m[2]}${m[3] !== undefined ? '.' + m[3] : ''}` };
  }
  const isDualQueueVersion = (v) => { const x = parseRosVersion(v); return !!x && (x.major > 7 || (x.major === 7 && x.minor >= 18)); };
  // Bentuk nilai queue-type untuk ditulis ke satu router sesuai versi RouterOS-nya.
  // ROS 7.18+: rx/tx (mis. "SFq - PKT/default-small"). ROS lama: satu nilai.
  function queueTypeFor(pk, dual) {
    const rx = text(pk.queueTypeRx, 64);
    const tx = text(pk.queueTypeTx, 64);
    const legacy = text(pk.queueType, 64);
    if (dual) {
      if (rx || tx) return `${rx || 'default'}/${tx || 'default'}`;
      return legacy;
    }
    if (rx) return rx;
    if (tx) return tx;
    if (legacy.includes('/')) return legacy.split('/')[0].trim() || legacy;
    return legacy;
  }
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
  // Nama IP pool otomatis dari billing: POOL-<nama paket> (spasi diganti tanda hubung).
  function autoPoolName(name) {
    return ('POOL-' + String(name || '').trim().replace(/\s+/g, '-')).slice(0, 64);
  }
  // Validasi rentang IP pool IPv4 RouterOS: "10.10.0.2-10.10.0.254" atau beberapa dipisah koma.
  const POOL_RANGE_RE = /^\s*\d{1,3}(?:\.\d{1,3}){3}(?:-\d{1,3}(?:\.\d{1,3}){3})?(?:\s*,\s*\d{1,3}(?:\.\d{1,3}){3}(?:-\d{1,3}(?:\.\d{1,3}){3})?)*\s*$/;
  const validPoolRange = (s) => POOL_RANGE_RE.test(String(s || '')) && String(s).split(/[.,-]/).every((n) => { const v = Number(String(n).trim()); return String(n).trim() === '' || (Number.isInteger(v) && v >= 0 && v <= 255); });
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
    const qRx = b.queueTypeRx === undefined ? (cur ? text(cur.queueTypeRx, 64) : '') : text(b.queueTypeRx, 64);
    const qTx = b.queueTypeTx === undefined ? (cur ? text(cur.queueTypeTx, 64) : '') : text(b.queueTypeTx, 64);
    o.queueTypeRx = qRx; o.queueTypeTx = qTx;
    if (b.queueType === undefined) {
      // Klien lama hanya mengirim queueType (mungkin sudah berformat rx/tx).
      if (!o.queueType && cur) o.queueType = text(cur.queueType, 64);
      if (o.queueType && !o.queueTypeRx && !o.queueTypeTx && !cur) {
        if (o.queueType.includes('/')) { const p = o.queueType.split('/'); o.queueTypeRx = p[0].trim(); o.queueTypeTx = p.slice(1).join('/').trim(); }
        else o.queueTypeRx = o.queueType;
      }
    } else if (b.queueType === '' && (qRx || qTx)) {
      o.queueType = qRx && qTx ? `${qRx}/${qTx}` : (qRx || qTx);
    }
    if (/[\s"]/.test(o.local) || BAD_NAME.test(o.pool) || BAD_NAME.test(o.parentQueue) || BAD_NAME.test(o.queueType) || BAD_NAME.test(o.queueTypeRx) || BAD_NAME.test(o.queueTypeTx) || BAD_NAME.test(o.insertQueue) || BAD_NAME.test(o.ranges)) {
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
  async function readRosVersion(conn) {
    try {
      const r = await rosWrite(conn, '/system/resource/print', ['=.proplist=version'], 10000);
      return (r && r[0] && r[0].version) || '';
    } catch (e) { return ''; }
  }
  const normRate = (s) => String(s || '').trim().toLowerCase().replace(/\s+/g, '');
  function desiredProfileFields(pk, dual) {
    return {
      'rate-limit': buildRateLimit(pk),
      'local-address': text(pk.local, 45),
      'remote-address': text(pk.pool, 64) || text(pk.ranges, 200),
      'parent-queue': text(pk.parentQueue, 64),
      'queue-type': queueTypeFor(pk, dual),
      'insert-queue-before': text(pk.insertQueue, 64),
    };
  }
  function oldCatalogValue(old, key) {
    if (!old) return '';
    if (key === 'local-address') return text(old.local, 45);
    if (key === 'remote-address') return text(old.pool, 64) || text(old.ranges, 200);
    if (key === 'parent-queue') return text(old.parentQueue, 64);
    if (key === 'queue-type') {
      if (old.queueTypeRx || old.queueTypeTx) return `${old.queueTypeRx || 'default'}/${old.queueTypeTx || 'default'}`;
      return text(old.queueType, 64);
    }
    if (key === 'insert-queue-before') return text(old.insertQueue, 64);
    if (key === 'rate-limit') return buildRateLimit(old);
    return '';
  }
  function sameQueueType(cur, want, dual) {
    const c = String(cur || '').trim(), w = String(want || '').trim();
    if (!w) return !c;
    if (c === w || c.toLowerCase() === w.toLowerCase()) return true;
    if (dual && !w.includes('/') && c.toLowerCase().startsWith(w.toLowerCase() + '/')) return true;
    if (dual && w.includes('/')) {
      const [wr, wt] = w.split('/');
      const [cr, ct] = c.split('/');
      return (cr || '').toLowerCase() === (wr || '').toLowerCase() && (ct || '').toLowerCase() === (wt || '').toLowerCase();
    }
    return false;
  }
  async function syncProfile(pk, { old, ensurePool } = {}) {
    const rows = await mapWithConcurrency(routersFor(pk.region, pk.routerIds), 3, async (r) => {
      let conn;
      try {
        conn = await connectWithCreds({ host: r.host, user: r.user, password: r.password || '', port: r.port, ssl: !!r.ssl });
        const version = await readRosVersion(conn);
        const dual = isDualQueueVersion(version);
        let poolStatus = '';
        if (ensurePool && pk.pool) {
          const existing = await rosWrite(conn, '/ip/pool/print', ['?name=' + pk.pool, '=.proplist=.id,name,ranges'], 15000);
          if (!existing.length) {
            await rosWrite(conn, '/ip/pool/add', ['=name=' + pk.pool, '=ranges=' + text(pk.ranges, 200)], 15000);
            poolStatus = 'dibuat';
          } else {
            poolStatus = 'sudah ada';
          }
        }
        const found = await rosWrite(conn, '/ppp/profile/print', ['?name=' + pk.profileName, '=.proplist=.id,name,rate-limit,local-address,remote-address,parent-queue,queue-type,insert-queue-before'], 15000);
        const want = desiredProfileFields(pk, dual);
        if (!found.length) {
          const p = ['=name=' + pk.profileName, '=rate-limit=' + want['rate-limit']];
          if (want['local-address']) p.push('=local-address=' + want['local-address']);
          if (want['remote-address']) p.push('=remote-address=' + want['remote-address']);
          if (want['parent-queue']) p.push('=parent-queue=' + want['parent-queue']);
          if (want['queue-type']) p.push('=queue-type=' + want['queue-type']);
          if (want['insert-queue-before']) p.push('=insert-queue-before=' + want['insert-queue-before']);
          await rosWrite(conn, '/ppp/profile/add', p, 15000);
          return { router: r.label, status: 'dibuat', version, queueMode: dual ? 'dual' : 'single', pool: poolStatus };
        }
        const cur = found[0];
        const params = ['=.id=' + cur['.id']];
        const changed = [];
        for (const k of ['rate-limit', 'local-address', 'remote-address', 'parent-queue', 'queue-type', 'insert-queue-before']) {
          const wantV = want[k];
          const curV = String(cur[k] == null ? '' : cur[k]).trim();
          if (wantV) {
            const same = k === 'rate-limit' ? normRate(curV) === normRate(wantV)
              : k === 'queue-type' ? sameQueueType(curV, wantV, dual)
              : curV === wantV;
            if (same) continue;
            params.push(`=${k}=${wantV}`);
            changed.push(k);
          } else if (oldCatalogValue(old, k)) {
            // Dikosongkan lewat Edit Paket -> kembalikan ke default router.
            if (k === 'rate-limit') continue;
            if (!curV || curV.toLowerCase() === 'none') continue;
            if (k === 'parent-queue' || k === 'insert-queue-before') params.push(`=${k}=none`);
            else if (k === 'queue-type') params.push('=queue-type=default');
            else params.push(`=${k}=`);
            changed.push(k);
          }
        }
        if (changed.length) {
          await rosWrite(conn, '/ppp/profile/set', params, 15000);
          return { router: r.label, status: 'diperbarui', changes: changed, version, queueMode: dual ? 'dual' : 'single', pool: poolStatus };
        }
        return { router: r.label, status: 'sudah ada', version, queueMode: dual ? 'dual' : 'single', pool: poolStatus };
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

  // Pilihan IP Pool, Parent Queue, dan Queue Type dibaca langsung dari router wilayah (form katalog).
  // Versi RouterOS tiap router dideteksi untuk menentukan mode Queue Type (single vs Rx/Tx sejak 7.18).
  app.get('/api/catalog/options', async (req, res) => {
    try {
      const region = text(req.query.region, 80);
      if (!region) return fail(res, 'Wilayah wajib dipilih.', 400);
      if (!canSee(req, region)) return fail(res, 'Wilayah ini di luar akses akun Anda.', 403);
      const reg = regionsAll().find((x) => norm(x.name) === norm(region));
      if (!reg) return fail(res, 'Wilayah tidak ditemukan.', 404);
      const selIds = req.query.routerIds !== undefined ? String(req.query.routerIds || '').split(',').map((x) => x.trim()).filter(Boolean) : null;
      const routers = selIds && selIds.length ? routersFor(reg.name, selIds) : routersOf(reg.name);
      if (!routers.length) return res.json({ ok: true, region: reg.name, router: null, pools: [], queues: [], queueTypes: [], versions: [], queueMode: 'single', errors: [selIds && selIds.length ? 'Router yang dicentang tidak aktif di wilayah ini.' : 'Belum ada router aktif di wilayah ini.'] });
      const results = await mapWithConcurrency(routers, 3, async (r) => {
        let conn; const errors = []; const pools = []; const queues = []; const queueTypes = []; let version = '';
        try {
          conn = await connectWithCreds({ host: r.host, user: r.user, password: r.password || '', port: r.port, ssl: !!r.ssl });
          const run = async (label, cmd, params) => {
            try { return await rosWrite(conn, cmd, params, 15000); }
            catch (e) { try { return await rosWrite(conn, cmd, [], 15000); } catch (e2) { errors.push(`${label} (${r.label}): ${(e2 && e2.message) || e2}`); return []; } }
          };
          const sys = await run('Versi RouterOS', '/system/resource/print', ['=.proplist=version']);
          version = (sys[0] && sys[0].version) || '';
          const poolsRaw = await run('IP pool', '/ip/pool/print', ['=.proplist=name,ranges']);
          const tree = await run('Queue Tree', '/queue/tree/print', ['=.proplist=name']);
          const simple = await run('Simple Queue', '/queue/simple/print', ['=.proplist=name,dynamic']);
          const qTypes = await run('Queue Type', '/queue/type/print', ['=.proplist=name']);
          const seen = new Set();
          tree.filter((x) => x.name).forEach((x) => { if (!seen.has(x.name)) { seen.add(x.name); queues.push({ name: x.name, type: 'Queue Tree' }); } });
          simple.filter((x) => x.dynamic !== 'true' && x.name).forEach((x) => { if (!seen.has(x.name)) { seen.add(x.name); queues.push({ name: x.name, type: 'Simple Queue' }); } });
          poolsRaw.filter((x) => x.name).forEach((x) => pools.push({ name: x.name, ranges: x.ranges || '' }));
          qTypes.map((x) => x.name).filter(Boolean).forEach((x) => queueTypes.push(x));
          return { ok: true, id: r.id, label: r.label, version, dual: isDualQueueVersion(version), pools, queues, queueTypes, errors };
        } catch (e) {
          errors.push(`${r.label}: ${(e && e.message) || e}`);
          return { ok: false, id: r.id, label: r.label, version, dual: isDualQueueVersion(version), pools, queues, queueTypes, errors };
        } finally { if (conn) { try { safeClose(conn); } catch (e) { /* abaikan */ } } }
      });
      const poolMap = new Map(); const queueMap = new Map(); const qtSet = new Set(); const errors = [];
      const versions = [];
      results.forEach((x) => {
        versions.push({ id: x.id, label: x.label, version: x.version || '', dual: !!x.dual });
        (x.errors || []).forEach((e) => errors.push(e));
        x.pools.forEach((p) => { if (!poolMap.has(p.name)) poolMap.set(p.name, p); });
        x.queues.forEach((q) => { if (!queueMap.has(q.name)) queueMap.set(q.name, q); });
        x.queueTypes.forEach((q) => qtSet.add(q));
      });
      const dualCount = results.filter((x) => x.dual).length;
      const queueMode = dualCount === 0 ? 'single' : (dualCount === results.length ? 'dual' : 'mixed');
      const firstOk = results.find((x) => x.ok);
      res.json({
        ok: true, region: reg.name,
        router: firstOk ? { id: firstOk.id, label: firstOk.label } : null,
        pools: [...poolMap.values()],
        queues: [...queueMap.values()],
        queueTypes: [...qtSet],
        versions,
        queueMode,
        errors,
      });
    } catch (e) { fail(res, e); }
  });

  // Status PPP profile di tiap router yang terlihat (untuk badge Tersinkron & info local/pool/range di kartu paket)
  const statusCache = new Map();
  app.get('/api/catalog/status', async (req, res) => {
    try {
      const routers = visibleRouters(req); const now = Date.now();
      const results = await mapWithConcurrency(routers, 3, async (r) => {
        const hit = statusCache.get(r.id);
        if (hit && now - hit.t < 30000 && !req.query.fresh) return { r, ...hit.v };
        let conn;
        try {
          conn = await connectWithCreds({ host: r.host, user: r.user, password: r.password || '', port: r.port, ssl: !!r.ssl });
          const version = await readRosVersion(conn);
          const rows = await rosWrite(conn, '/ppp/profile/print', ['=.proplist=name,local-address,remote-address,rate-limit,parent-queue,queue-type,insert-queue-before'], 20000);
          const profiles = {};
          rows.forEach((x) => {
            if (!x.name) return;
            profiles[x.name] = {
              local: x['local-address'] || '', remote: x['remote-address'] || '', rateLimit: x['rate-limit'] || '',
              parentQueue: x['parent-queue'] || '', queueType: x['queue-type'] || '', insertQueue: x['insert-queue-before'] || '',
            };
          });
          const poolRanges = {};
          try {
            const pr = await rosWrite(conn, '/ip/pool/print', ['=.proplist=name,ranges'], 15000);
            pr.forEach((x) => { if (x.name) poolRanges[x.name] = x.ranges || ''; });
          } catch (e) { /* pool opsional */ }
          const v = { ok: true, version, dual: isDualQueueVersion(version), profiles, poolRanges };
          statusCache.set(r.id, { t: now, v });
          return { r, ...v };
        } catch (e) {
          return { r, ok: false, version: '', dual: false, profiles: {}, poolRanges: {}, error: (e && e.message) || String(e) };
        } finally { if (conn) safeClose(conn); }
      });
      const list = results.map(({ r, ok, version, dual, profiles, poolRanges, error }) => ({
        id: r.id, label: r.label, region: r.region, ok: !!ok, version: version || '', dual: !!dual,
        profiles: profiles || {}, poolRanges: poolRanges || {}, error: error || '',
      }));
      res.json({ ok: true, routers: list, errors: list.filter((x) => !x.ok).map((x) => `${x.label}: ${x.error}`) });
    } catch (e) { fail(res, e); }
  });

  app.post('/api/catalog', async (req, res) => {
    const n = normalizeBody(req.body || {});
    if (n.error) return fail(res, n.error, n.code || 400);
    const o = n.o;
    if (!canSee(req, o.region)) return fail(res, 'Wilayah ini di luar akses akun Anda.', 403);
    const list = load();
    const c = conflict(list, o); if (c) return fail(res, c, 400);
    // Buat IP pool baru dari billing: POOL-<nama paket> memakai rentang Range IP.
    const createPool = flag((req.body || {}).createPool);
    if (createPool) {
      const poolName = autoPoolName(o.name);
      if (BAD_NAME.test(poolName) || !poolName || poolName.length > 64) return fail(res, 'Nama IP pool otomatis tidak valid.', 400);
      if (!o.ranges) return fail(res, 'Range IP wajib diisi untuk membuat IP pool otomatis.', 400);
      if (!validPoolRange(o.ranges)) return fail(res, 'Format Range IP tidak valid. Contoh: 10.20.0.10-10.20.0.200', 400);
      o.pool = poolName;
    }
    const pk = { id: crypto.randomUUID(), ...o, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
    try {
      list.push(pk); save(list); savePrice(pk, pk.price);
      const sync = await syncProfile(pk, { ensurePool: createPool });
      if (createPool) {
        const made = sync.filter((x) => x.pool === 'dibuat').length;
        const notes = [`IP pool "${pk.pool}" ${made ? `dibuat di ${made} router` : 'sudah tersedia/tidak dibuat baru'}.`];
        const bad = syncTxt(sync);
        audit(req, 'Tambah paket katalog', `${pk.name} (profile ${pk.profileName}, pool ${pk.pool}, wilayah ${pk.region})`);
        return res.json({ ok: true, data: pub(pk), sync, poolName: pk.pool, warning: (bad ? bad + ' ' : '') + notes.join(' ') });
      }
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
      const sync = await syncProfile(pk, { old });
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
