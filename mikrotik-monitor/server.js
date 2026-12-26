require('dotenv').config();
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const tls = require('tls');
const path = require('path');
const net = require('net');
const { execFile } = require('child_process');
const express = require('express');
const session = require('express-session');
const cors = require('cors');
const { RouterOSAPI } = require('node-routeros');

// TAMBALAN RouterOS 7.18+: untuk hasil kosong router mengirim sentence "!empty" (disusul "!done").
// node-routeros 1.6.9 (versi terakhir) tidak mengenalnya -> melempar error di dalam handler socket dan
// perintah itu TIDAK PERNAH selesai (halaman "Memuat pelanggan..." tanpa akhir, daftar paket kosong).
// Di sini "!empty" cukup diabaikan; "!done" yang menyusul menyelesaikan perintah dengan hasil [].
try {
  const { Channel } = require('node-routeros/dist/Channel');
  if (!Channel.prototype.__emptyPatched) {
    const origProcess = Channel.prototype.processPacket;
    Channel.prototype.processPacket = function (packet) {
      if (Array.isArray(packet) && packet[0] === '!empty') return undefined;
      return origProcess.call(this, packet);
    };
    Channel.prototype.__emptyPatched = true;
  }
} catch (e) {
  console.warn('[patch !empty] gagal dipasang:', e && e.message);
}

// Jaga proses tetap hidup: error tak tertangani (mis. router putus mendadak) hanya dicatat, tidak mematikan server.
process.on('unhandledRejection', (e) => console.error('[unhandledRejection]', e && e.stack ? e.stack : e));
process.on('uncaughtException', (e) => console.error('[uncaughtException]', e && e.stack ? e.stack : e));

const app = express();
let audit = () => {}; // diisi oleh extra.js
// CORS: bawaan same-origin (frontend dilayani server ini). Origin lain hanya bila didaftarkan di CORS_ORIGINS (pisah koma).
const CORS_ORIGINS = String(process.env.CORS_ORIGINS || '').split(',').map((x) => x.trim()).filter(Boolean);
if (CORS_ORIGINS.length) app.use(cors({ origin: (o, cb) => cb(null, !o || CORS_ORIGINS.includes(o)), credentials: true }));
app.use(express.json());

// Proteksi CSRF ringan: cookie sesi SameSite=Lax, plus tolak request tulis dari origin lain.
// Tidak mengubah cara kerja form yang sudah ada (same-origin tetap lolos).
app.use((req, res, next) => {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
  const origin = req.get('origin');
  if (origin) {
    try {
      const o = new URL(origin);
      const host = req.get('host');
      if (o.host !== host) return res.status(403).json({ ok: false, error: 'csrf_origin_mismatch' });
    } catch (e) {
      return res.status(403).json({ ok: false, error: 'csrf_origin_invalid' });
    }
  }
  next();
});

const PORT = process.env.SERVER_PORT || 4000;
const DATA_DIR = path.join(__dirname, 'data');
// Secret sesi disimpan di data/session-secret.txt kalau SESSION_SECRET tidak diisi,
// supaya cookie login tetap valid setelah server restart.
function persistentSecret() {
  if (process.env.SESSION_SECRET) return process.env.SESSION_SECRET;
  const f = path.join(DATA_DIR, 'session-secret.txt');
  try { return fs.readFileSync(f, 'utf8').trim() || (() => { throw new Error('kosong'); })(); } catch (e) {
    const sec = crypto.randomBytes(32).toString('hex');
    try { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(f, sec, { mode: 0o600 }); } catch (e2) { /* pakai in-memory */ }
    return sec;
  }
}
const SESSION_SECRET = persistentSecret();

// Penyimpanan sesi berbasis file: login (akun web & router terpilih) bertahan walau server restart/di-watch ulang.
class FileSessionStore extends session.Store {
  constructor(file) {
    super();
    this.file = file; this.timer = null;
    try { this.data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { this.data = {}; }
  }
  _save() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      const now = Date.now();
      Object.keys(this.data).forEach((k) => { if (this.data[k].exp < now) delete this.data[k]; });
      try {
        fs.mkdirSync(path.dirname(this.file), { recursive: true });
        const tmp = this.file + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify(this.data), { mode: 0o600 });
        fs.renameSync(tmp, this.file);
      } catch (e) { /* abaikan */ }
    }, 400);
  }
  get(sid, cb) {
    const r = this.data[sid];
    if (!r) return cb(null, null);
    if (r.exp < Date.now()) { delete this.data[sid]; return cb(null, null); }
    cb(null, r.sess);
  }
  set(sid, sess, cb) {
    const exp = sess.cookie && sess.cookie.expires ? new Date(sess.cookie.expires).getTime() : Date.now() + 8 * 3600 * 1000;
    this.data[sid] = { sess, exp };
    this._save(); if (cb) cb();
  }
  // touch hanya memperpanjang masa berlaku. JANGAN menimpa isi sesi: request polling yang mulai sebelum ganti router
  // memegang salinan sesi lama dan akan mengembalikan router lama saat selesai.
  touch(sid, sess, cb) {
    const r = this.data[sid];
    if (r) { r.exp = sess.cookie && sess.cookie.expires ? new Date(sess.cookie.expires).getTime() : Date.now() + 8 * 3600 * 1000; this._save(); }
    if (cb) cb();
  }
  destroy(sid, cb) { delete this.data[sid]; this._save(); if (cb) cb(); }
}

app.use(session({
  store: new FileSessionStore(path.join(DATA_DIR, 'sessions.json')),
  secret: SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  rolling: true, // setiap aktivitas memperpanjang sesi
  cookie: {
    httpOnly: true,
    maxAge: 1000 * 60 * 60 * 8, // 8 jam sejak aktivitas terakhir
    sameSite: 'lax',
  },
}));

// File tampilan (html/js/css) selalu divalidasi ulang supaya update langsung terpakai, tidak tersangkut cache lama
app.use(express.static(__dirname + '/public', {
  setHeaders: (res, file) => { if (/\.(html|js|css|json)$/.test(file)) res.setHeader('Cache-Control', 'no-cache'); },
}));

// Halaman publik katalog paket + pendaftaran PSB (tanpa login).
app.get(['/paket', '/paket/'], (req, res) => {
  res.set('Cache-Control', 'no-cache');
  res.sendFile(path.join(__dirname, 'public', 'paket.html'));
});

// Katalog paket per wilayah: /jatipancur/paket, /ciawi-japura/paket, dst.
// Halaman yang sama, tetapi hanya menampilkan paket wilayah tersebut.
app.get(['/:slug/paket', '/:slug/paket/'], (req, res) => {
  const slug = String(req.params.slug || '').toLowerCase();
  const regions = (() => { try { return JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'regions.json'), 'utf8')) || []; } catch (e) { return []; } })();
  const hit = (Array.isArray(regions) ? regions : []).find((r) => String(r.name || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') === slug);
  if (!hit) return res.status(404).type('text/plain').send('Wilayah tidak ditemukan.');
  res.set('Cache-Control', 'no-cache');
  res.sendFile(path.join(__dirname, 'public', 'paket.html'));
});


// ---------- Login satu pintu pemilik (SSO owner) ----------
// Panel Admin menandatangani token singkat (HMAC-SHA256, berlaku 60 detik, sekali pakai). Layanan ini memverifikasinya
// dengan kunci acak yang dibuat otomatis oleh Panel Admin di /opt/pulse-app/.sso-owner-secret (chmod 600, folder induk
// aplikasi). Tidak ada yang perlu diisi manual. SSO_OWNER_SECRET di .env tetap boleh dipakai bila ingin kunci sendiri.
const ownerSso = (() => {
  const crypto = require('crypto'), fsx = require('fs'), pathx = require('path');
  const file = process.env.SSO_OWNER_SECRET_FILE || pathx.join(__dirname, '..', '.sso-owner-secret');
  const used = new Map();
  let cached = String(process.env.SSO_OWNER_SECRET || '');
  const load = (create) => {
    if (cached.length >= 32) return cached;
    try { const v = fsx.readFileSync(file, 'utf8').trim(); if (v.length >= 32) return (cached = v); } catch (e) { /* belum ada */ }
    if (create) {
      try { const v = crypto.randomBytes(32).toString('hex'); fsx.writeFileSync(file, v + '\n', { mode: 0o600, flag: 'wx' }); return (cached = v); }
      catch (e) { try { const v = fsx.readFileSync(file, 'utf8').trim(); if (v.length >= 32) return (cached = v); } catch (e2) { /* tidak bisa menulis */ } }
    }
    return '';
  };
  const b64 = (b) => Buffer.from(b).toString('base64url');
  const mac = (k, p) => crypto.createHmac('sha256', k).update(p).digest();
  const o = {
    CREATE: false,
    get enabled() { return load(o.CREATE).length >= 32; },
    sign(aud) {
      const k = load(o.CREATE); if (k.length < 32) return '';
      const p = b64(JSON.stringify({ aud, exp: Date.now() + 60000, jti: crypto.randomBytes(12).toString('hex') }));
      return p + '.' + b64(mac(k, p));
    },
    verify(token, aud) {
      const k = load(false);
      if (k.length < 32 || typeof token !== 'string' || token.length > 400) return false;
      const i = token.indexOf('.'); if (i < 1) return false;
      const p = token.slice(0, i), sig = Buffer.from(token.slice(i + 1), 'base64url'), want = mac(k, p);
      if (sig.length !== want.length || !crypto.timingSafeEqual(sig, want)) return false;
      let d; try { d = JSON.parse(Buffer.from(p, 'base64url').toString()); } catch (e) { return false; }
      if (!d || d.aud !== aud || !(d.exp > Date.now()) || typeof d.jti !== 'string' || used.has(d.jti)) return false;
      const now = Date.now(); for (const [kk, v] of used) if (v < now) used.delete(kk);
      used.set(d.jti, d.exp + 1000);
      return true;
    },
  };
  return o;
})();

const ssoFails = new Map();
app.get('/sso/owner', (req, res) => {
  const ip = req.ip || '?', f = ssoFails.get(ip);
  if (f && f.n >= 10 && f.until > Date.now()) return res.status(429).send('Terlalu banyak percobaan.');
  if (!ownerSso.enabled || !ownerSso.verify(String(req.query.t || ''), 'monitor')) {
    const cur = f && f.until > Date.now() ? f : { n: 0 };
    ssoFails.set(ip, { n: cur.n + 1, until: Date.now() + 10 * 60e3 });
    return res.redirect('/');
  }
  const owner = loadUsers().find((u) => u.owner);
  if (!owner) return res.redirect('/');
  req.session.user = { id: owner.id, username: owner.username };
  try { audit(req, 'Login SSO', owner.username); } catch (e) { /* abaikan */ }
  req.session.save(() => res.redirect('/'));
});

// ================= Akun Web (login aplikasi, terpisah dari kredensial MikroTik) =================
// Gerbang ini menjaga SEMUA endpoint /api/* (termasuk /api/routers, /api/login MikroTik, /api/settings, dst)
// supaya cuma bisa diakses oleh browser yang sudah login sebagai akun web Pulse.
// Endpoint di bawah ini dikecualikan karena dipakai justru untuk proses login/setup akun itu sendiri.
const PUBLIC_AUTH_PATHS = new Set(['/api/auth/session', '/api/auth/login', '/api/auth/setup', '/api/auth/logout', '/api/auth/captcha', '/api/auth/captcha/verify', '/api/auth/register', '/api/app-branding', '/api/public/status', '/api/public/ext/summary', '/api/public/packages', '/api/public/psb', '/api/public/psb/check']);
app.use((req, res, next) => {
  if (!req.path.startsWith('/api/')) return next();
  if (PUBLIC_AUTH_PATHS.has(req.path) || req.path.startsWith('/api/payments/callback/')) return next();
  if (!req.session.user) return res.status(401).json({ ok: false, error: 'not_logged_in' });
  // Selalu baca peran terbaru dari data/users.json (bukan snapshot sesi) supaya perubahan role/wilayah langsung berlaku
  const fresh = loadUsers().find((u) => u.id === req.session.user.id);
  if (!fresh) return res.status(401).json({ ok: false, error: 'not_logged_in' });
  // "Keluar dari semua perangkat": versi sesi naik, sesi lama otomatis ditolak.
  const sessSv = Number(req.session.user.sv || 1);
  if (sessSv !== Number(fresh.sessionVersion || 1)) {
    return req.session.destroy(() => res.status(401).json({ ok: false, error: 'session_revoked' }));
  }
  req.user = effectiveUser(fresh);
  if (req.user.role !== 'admin' && !operatorAllowed(req)) {
    return res.status(403).json({ ok: false, error: 'forbidden', message: 'Akun operator tidak punya akses ke fitur ini.' });
  }
  if (isRegionAdmin(req.user) && regionAdminDenied(req)) {
    return res.status(403).json({ ok: false, error: 'forbidden', message: 'Admin Wilayah tidak punya akses ke fitur ini (khusus Admin semua wilayah).' });
  }
  next();
});

// ---- Lisensi SaaS (aktif hanya bila LICENSE_REQUIRED=true) ----
require('./license')({ app, loadRouters: () => loadRouters(), loadUsers: () => loadUsers(), dataDir: DATA_DIR });

// ---- Peran akun: admin (akses penuh) & operator (dibatasi wilayah) ----
function effectiveUser(u) {
  const role = u.role === 'operator' ? 'operator' : 'admin'; // akun lama tanpa role = admin
  return { id: u.id, username: u.username, role, regions: Array.isArray(u.regions) ? u.regions : [], email: u.email || '', phone: u.phone || '', owner: !!u.owner };
}
const normRegion = (x) => String(x || '').trim().toLowerCase();
// Operator selalu dibatasi wilayah. Admin tanpa wilayah = semua wilayah; admin dengan wilayah = dibatasi seperti operator.
const isScoped = (user) => !!user && (user.role !== 'admin' || (user.regions || []).length > 0);
function regionAllowed(user, region) {
  if (!isScoped(user)) return true;
  return user.regions.some((r) => normRegion(r) === normRegion(region));
}
// Daftar endpoint yang boleh diakses operator (selain itu -> 403)
const OPERATOR_ALLOWED = [
  ['GET', /^\/api\/session$/],
  ['POST', /^\/api\/logout$/],
  ['GET', /^\/api\/auth\/security$/],
  ['POST', /^\/api\/auth\/2fa\/(setup|enable|disable)$/],
  ['POST', /^\/api\/auth\/sessions\/revoke$/],
  ['GET', /^\/api\/status$/],
  ['GET', /^\/api\/ppp\/customers$/],
  ['GET', /^\/api\/ppp\/active$/],
  ['GET', /^\/api\/routers$/],
  ['GET', /^\/api\/routers\/status$/],
  ['POST', /^\/api\/routers\/[^/]+\/connect$/],
  ['POST', /^\/api\/auth\/change-password$/],
  ['GET', /^\/api\/regions$/],
  ['GET', /^\/api\/areas$/],
  ['GET', /^\/api\/app-settings\/public$/],
  ['GET', /^\/api\/ppp\/profiles$/],
  ['POST', /^\/api\/ppp\/secrets$/],
  ['PUT', /^\/api\/ppp\/secrets\/[^/]+$/],
  ['GET', /^\/api\/notes$/],
  ['PUT', /^\/api\/notes\/[^/]+$/],
  ['GET', /^\/api\/wa\/templates$/],
  ['POST', /^\/api\/wa\/broadcast$/],
  ['GET', /^\/api\/wa\/broadcast\/[^/]+$/],
  // Monitoring: operator boleh melihat & menangani insiden di wilayahnya (difilter di handler).
  ['GET', /^\/api\/monitor(\/|$)/],
  ['POST', /^\/api\/monitor\/incidents\/[^/]+\/(ack|note|resolve|assign)$/],
  ['GET', /^\/api\/history$/],
  ['GET', /^\/api\/alerts$/],
  ['GET', /^\/api\/reports\/daily\/preview$/],
];
function operatorAllowed(req) {
  return OPERATOR_ALLOWED.some(([m, re]) => m === req.method && re.test(req.path));
}

// ---- Admin Wilayah: admin yang dibatasi ke wilayah tertentu ----
// Boleh mengelola router, pelanggan, paket, keuangan, dan broadcast di wilayahnya saja.
// Tidak boleh menyentuh pengaturan global: akun, notifikasi, log, vendor WhatsApp, template, & konfigurasi wilayah.
// Owner selalu punya akses fitur penuh. Batas wilayah tetap dipakai untuk
// menyaring data pelanggan/router, tetapi tidak lagi mengunci menu global.
const isRegionAdmin = (user) => !!user && user.role === 'admin' && !user.owner && (user.regions || []).length > 0;
const REGION_ADMIN_DENIED = [
  // /api/auth/users & /api/logs: admin wilayah boleh, tapi hanya operator di wilayahnya / log timnya (dibatasi di handler)
  [null, /^\/api\/settings$/],
  [null, /^\/api\/notifications(\/|$)/],
  [null, /^\/api\/wa\/external(\/|$)/],
  [null, /^\/api\/login$/],            // login langsung dengan kredensial bebas; pakai router tersimpan di wilayahnya
  // Wilayah: admin wilayah hanya boleh mengedit (WA/Telegram) & mengetes wilayahnya sendiri; buat/hapus wilayah & ganti nama = admin semua wilayah
  ['POST', /^\/api\/regions$/],
  ['DELETE', /^\/api\/regions\/[^/]+$/],
  [['POST', 'PUT', 'DELETE'], /^\/api\/wa\/templates(\/|$)/],
];
// Multi-tenant: admin wilayah hanya mengelola akun OPERATOR yang seluruh wilayahnya ada di dalam wilayah admin itu sendiri
function operatorOfMine(actor, target) {
  const e = effectiveUser(target);
  return e.role === 'operator' && e.regions.length > 0 && e.regions.every((r) => regionAllowed(actor, r));
}
function regionAdminDenied(req) {
  return REGION_ADMIN_DENIED.some(([methods, re]) => (!methods || methods.includes(req.method)) && re.test(req.path));
}

// Nilai default untuk mengisi form login (opsional, boleh dikosongkan)
const DEFAULTS = {
  host: process.env.MIKROTIK_HOST || '',
  port: parseInt(process.env.MIKROTIK_API_PORT, 10) || 8728,
  ssl: String(process.env.MIKROTIK_USE_SSL || 'false').toLowerCase() === 'true',
  timeout: parseInt(process.env.MIKROTIK_TIMEOUT, 10) || 10,
};

const ACS_DEFAULTS = {
  url: process.env.GENIEACS_NBI_URL || '',
  user: process.env.GENIEACS_NBI_USER || '',
  onlineThresholdSec: parseInt(process.env.GENIEACS_ONLINE_THRESHOLD_SEC, 10) || 600,
};

// sessionID -> RouterOSAPI connection (live socket per browser session)
const connections = new Map();

function buildConn(creds) {
  return new RouterOSAPI({
    host: creds.host,
    user: creds.user,
    password: creds.password,
    port: creds.port,
    tls: creds.ssl ? {} : undefined,
    timeout: DEFAULTS.timeout,
  });
}

async function connectWithCreds(creds) {
  const c = buildConn(creds);
  await c.connect();
  return c;
}

// Koneksi yang sedang dibuka per sesi. Halaman seperti PPPoE/Paket memanggil beberapa endpoint sekaligus;
// tanpa ini, tiap request membuka koneksi API sendiri-sendiri (boros, bisa ditolak router, lalu error).
const connecting = new Map();

// Kredensial terbaru dari routers.json (bukan salinan lama di sesi), supaya perubahan
// user/password router langsung terpakai saat koneksi disambung ulang.
function currentCreds(req) {
  const id = req.session.activeRouterId;
  if (id) {
    const r = loadRouters().find((x) => x.id === id);
    if (r) {
      const creds = { host: r.host, user: r.user, password: r.password || '', port: r.port, ssl: !!r.ssl };
      req.session.mikrotik = creds;
      return creds;
    }
  }
  return req.session.mikrotik || null;
}

async function getConnection(req) {
  const sid = req.sessionID;
  const existing = connections.get(sid);
  if (existing && existing.connected) return existing;
  if (connecting.has(sid)) return connecting.get(sid);

  const creds = currentCreds(req);
  if (!creds) {
    const err = new Error('not_authenticated');
    err.code = 'NOT_AUTH';
    throw err;
  }

  const p = (async () => {
    const c = await connectWithCreds(creds);
    const drop = () => { if (connections.get(sid) === c) connections.delete(sid); };
    c.on('close', drop);
    c.on('error', drop);
    connections.set(sid, c);
    return c;
  })();
  connecting.set(sid, p);
  try { return await p; } finally { connecting.delete(sid); }
}

const isConnDrop = (e) => /closed|ECONNRESET|EPIPE|not connected|socket|SOCKTMOUT|timeout/i.test(String((e && (e.code || e.errno)) || '') + ' ' + String((e && e.message) || ''));
// RouterOS membalas "not enough permissions" bila izin sesi API belum mencakup perintah
// (mis. user router baru saja diubah ke grup full saat sesi lama masih terbuka).
const isPermErr = (e) => /not enough permissions|permission denied/i.test(String((e && (e.code || e.errno)) || '') + ' ' + String((e && e.message) || ''));

// Buang koneksi sesi lalu sambung ulang dengan kredensial terbaru.
async function reconnect(req, old) {
  const sid = req.sessionID;
  if (!old || connections.get(sid) === old) connections.delete(sid);
  if (old) safeClose(old);
  return getConnection(req);
}

// Batas waktu per perintah ke router. Tanpa ini, router yang lambat/macet membuat request menggantung
// selamanya (halaman "Memuat pelanggan..." tidak pernah selesai). Bisa diubah lewat MIKROTIK_CMD_TIMEOUT (detik).
const CMD_TIMEOUT_MS = (parseInt(process.env.MIKROTIK_CMD_TIMEOUT, 10) || 30) * 1000;

// Jalankan satu perintah dengan batas waktu. Jika lewat batas, koneksi ditutup (supaya request
// berikutnya membuka koneksi baru yang bersih) dan error CMD_TIMEOUT dilempar.
// close() milik node-routeros mengembalikan Promise yang bisa reject ("Connection already closing") -> telan saja
function safeClose(c) { try { Promise.resolve(c.close()).catch(() => {}); } catch (_) { /* abaikan */ } }

function rosWrite(conn, command, params = [], ms = CMD_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      safeClose(conn);
      const err = new Error(`router tidak merespons perintah ${command} (timeout ${Math.round(ms / 1000)} dtk)`);
      err.code = 'CMD_TIMEOUT';
      reject(err);
    }, ms);
    conn.write(command, params).then(
      (r) => { clearTimeout(timer); resolve(r); },
      (e) => { clearTimeout(timer); reject(e); },
    );
  });
}

async function api(req, command, params = [], timeoutMs) {
  const c = await getConnection(req);
  try {
    return await rosWrite(c, command, params, timeoutMs);
  } catch (e) {
    if (e && e.code === 'CMD_TIMEOUT') { // jangan diulang: koneksi sudah ditutup, biar UI menampilkan error cepat
      if (connections.get(req.sessionID) === c) connections.delete(req.sessionID);
      throw e;
    }
    // koneksi lama ke router mati (idle/putus) atau izin sesi API belum terbarui
    // (mis. user router baru diubah ke full): buang lalu coba sekali lagi dengan koneksi baru
    if ((!isConnDrop(e) && !isPermErr(e)) || (e && e.code === 'NOT_AUTH')) throw e;
    if (connections.get(req.sessionID) === c) connections.delete(req.sessionID);
    safeClose(c);
    const c2 = await getConnection(req);
    return rosWrite(c2, command, params, timeoutMs);
  }
}

function requireAuth(req, res, next) {
  if (!req.session.mikrotik) {
    return res.status(401).json({ ok: false, error: 'not_authenticated' });
  }
  // Router aktif harus masih berada di wilayah akun yang sedang login.
  // Koneksi sisa dari akun sebelumnya dibuang supaya data tidak bocor.
  if (req.session.activeRouterId && req.user) {
    const allowed = visibleRouters(req, { includeDisabled: true }).some((r) => r.id === req.session.activeRouterId);
    if (!allowed) {
      const sid = req.sessionID;
      const c = connections.get(sid);
      if (c) { try { c.close(); } catch (e) { /* abaikan */ } connections.delete(sid); }
      delete req.session.mikrotik;
      delete req.session.activeRouterId;
      delete req.session.acs;
      return res.status(401).json({ ok: false, error: 'not_authenticated', message: 'Pilih router wilayah Anda.' });
    }
  }
  next();
}

// Fitur global (riwayat metrik, alarm, laporan) cukup butuh login web admin,
// tidak perlu koneksi MikroTik. Admin wilayah tidak boleh melihat data semua wilayah.
function requireGlobalAdmin(req, res, next) {
  if (!req.session.user) return res.status(401).json({ ok: false, error: 'not_logged_in' });
  if (isScoped(req.user) && !req.user.owner) return res.status(403).json({ ok: false, error: 'forbidden' });
  next();
}

// ================= GenieACS (TR-069 ACS) =================
// Sejak 4.16 seluruh logika ONT/ACS (per wilayah, ubah WiFi + sandi, redaman, perangkat tersambung)
// ada di acs.js dan dipasang di bawah (require('./acs')). Endpoint: /api/acs/*
// ================= End GenieACS =================

// ---- Auth ----
app.get('/api/session', (req, res) => {
  if (req.session.mikrotik) {
    res.json({
      authenticated: true,
      host: req.session.mikrotik.host,
      port: req.session.mikrotik.port,
      ssl: req.session.mikrotik.ssl,
      acsEnabled: !!(req.session.acs && req.session.acs.url),
      acsUrl: req.session.acs ? req.session.acs.url : '',
    });
  } else {
    res.json({ authenticated: false, defaults: DEFAULTS, acsDefaults: ACS_DEFAULTS });
  }
});

app.post('/api/login', async (req, res) => {
  const { host, user, password, port, ssl, acsUrl, acsUser, acsPassword } = req.body || {};
  if (!host || !user) {
    return res.status(400).json({ ok: false, error: 'Host dan user wajib diisi.' });
  }

  const creds = {
    host: String(host).trim(),
    user: String(user).trim(),
    password: password || '',
    port: parseInt(port, 10) || (ssl ? 8729 : 8728),
    ssl: !!ssl,
  };

  try {
    const c = await connectWithCreds(creds);
    // simpan kredensial di sesi & pasang koneksi untuk sesi ini
    req.session.mikrotik = creds;
    const sid = req.sessionID;
    const old = connections.get(sid);
    if (old) { try { old.close(); } catch (e) {} }
    c.on('close', () => connections.delete(sid));
    c.on('error', () => connections.delete(sid));
    connections.set(sid, c);

    // ACS bersifat opsional - tidak divalidasi di sini supaya login MikroTik
    // tidak gagal hanya gara-gara ACS sedang tidak bisa diakses.
    if (acsUrl && String(acsUrl).trim()) {
      req.session.acs = {
        url: String(acsUrl).trim(),
        user: acsUser ? String(acsUser).trim() : '',
        password: acsPassword || '',
        onlineThresholdSec: ACS_DEFAULTS.onlineThresholdSec,
      };
    } else {
      req.session.acs = null;
    }

    const [identity] = await c.write('/system/identity/print');
    res.json({ ok: true, host: creds.host, port: creds.port, ssl: creds.ssl, identity: identity ? identity.name : null });
  } catch (err) {
    res.status(401).json({ ok: false, error: err.message || 'Gagal terhubung ke router. Cek host/port/user/password.' });
  }
});

// Putus koneksi MikroTik saja. Sesi akun web (req.session.user) TETAP dipertahankan,
// supaya ganti router tidak memaksa login ulang.
app.post('/api/logout', (req, res) => {
  const sid = req.sessionID;
  const c = connections.get(sid);
  if (c) { try { c.close(); } catch (e) {} connections.delete(sid); }
  delete req.session.mikrotik;
  delete req.session.acs;
  delete req.session.activeRouterId;
  req.session.save(() => res.json({ ok: true }));
});

app.post('/api/acs/logout', requireAuth, (req, res) => {
  req.session.acs = null;
  res.json({ ok: true });
});

// ================= Akun Web: endpoint auth & manajemen user =================

const USERS_PATH = path.join(__dirname, 'data', 'users.json');

function loadUsers() {
  try {
    if (!fs.existsSync(USERS_PATH)) {
      fs.mkdirSync(path.dirname(USERS_PATH), { recursive: true });
      fs.writeFileSync(USERS_PATH, JSON.stringify([], null, 2));
      return [];
    }
    return JSON.parse(fs.readFileSync(USERS_PATH, 'utf-8'));
  } catch (e) {
    console.error('Gagal membaca data/users.json:', e.message);
    return [];
  }
}

function saveUsers(users) {
  fs.mkdirSync(path.dirname(USERS_PATH), { recursive: true });
  fs.writeFileSync(USERS_PATH, JSON.stringify(users, null, 2));
}

function hashPassword(password, salt) {
  salt = salt || crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return { salt, hash };
}

function verifyPassword(password, salt, hash) {
  try {
    const check = crypto.scryptSync(String(password), salt, 64).toString('hex');
    return crypto.timingSafeEqual(Buffer.from(check, 'hex'), Buffer.from(hash, 'hex'));
  } catch (e) {
    return false;
  }
}

// ---- 2FA TOTP (Google Authenticator / Authy) ----
const B32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function base32Encode(buf) {
  let bits = 0, value = 0, out = '';
  for (const b of buf) {
    value = (value << 8) | b; bits += 8;
    while (bits >= 5) { out += B32_ALPHABET[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}
function base32Decode(str) {
  const clean = String(str || '').toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0, value = 0;
  const out = [];
  for (const ch of clean) {
    const idx = B32_ALPHABET.indexOf(ch);
    if (idx < 0) continue;
    value = (value << 5) | idx; bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 0xff); bits -= 8; }
  }
  return Buffer.from(out);
}
function totpAt(secret, counter) {
  const key = base32Decode(secret);
  const buf = Buffer.alloc(8);
  buf.writeUInt32BE(Math.floor(counter / 0x100000000), 0);
  buf.writeUInt32BE(counter >>> 0, 4);
  const mac = crypto.createHmac('sha1', key).update(buf).digest();
  const off = mac[mac.length - 1] & 0x0f;
  const num = ((mac[off] & 0x7f) << 24) | (mac[off + 1] << 16) | (mac[off + 2] << 8) | mac[off + 3];
  return String(num % 1000000).padStart(6, '0');
}
function verifyTotp(secret, code) {
  const c = String(code || '').replace(/\s+/g, '');
  if (!/^\d{6}$/.test(c) || !secret) return false;
  const step = Math.floor(Date.now() / 30000);
  for (const d of [-1, 0, 1]) if (totpAt(secret, step + d) === c) return true;
  return false;
}
function newTotpSecret() { return base32Encode(crypto.randomBytes(20)); }
function otpauthUrl(username, secret) {
  const label = encodeURIComponent(`Pulse:${username}`);
  return `otpauth://totp/${label}?secret=${secret}&issuer=Pulse&algorithm=SHA1&digits=6&period=30`;
}

function publicUser(u) {
  const e = effectiveUser(u);
  return { id: u.id, username: u.username, createdAt: u.createdAt, role: e.role, regions: e.regions, email: e.email, phone: e.phone, owner: e.owner, pending: !!u.pending, twoFactorEnabled: !!u.twoFactorEnabled };
}

function parseRegions(input) {
  const arr = Array.isArray(input) ? input : String(input || '').split(',');
  return [...new Set(arr.map((x) => String(x).trim()).filter(Boolean))];
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// Nomor WhatsApp -> format 628xxxxxxxxxx (terima 08xx, +62 8xx, 62 8xx)
function normPhone(v) {
  let p = String(v || '').replace(/\D/g, '');
  if (p.startsWith('0062')) p = p.slice(2);          // 0062852... -> 62852...
  if (p.startsWith('620')) p = '62' + p.slice(3);    // +62 0852... -> 62852...
  if (p.startsWith('0')) p = '62' + p.slice(1);
  else if (p.startsWith('8')) p = '62' + p;
  return p;
}
const PHONE_RE = /^628\d{7,12}$/;
// Validasi email + WhatsApp. required=false (owner) -> boleh kosong, tapi kalau diisi tetap harus valid.
function checkContact(body, required) {
  const email = String((body && body.email) || '').trim().toLowerCase();
  const phone = normPhone(body && body.phone);
  if (required && !email) return { error: 'Email wajib diisi.' };
  if (required && !phone) return { error: 'Nomor WhatsApp wajib diisi.' };
  if (email && !EMAIL_RE.test(email)) return { error: 'Format email tidak valid.' };
  if (phone && !PHONE_RE.test(phone)) return { error: 'Nomor WhatsApp tidak valid (contoh: 08123456789).' };
  return { email, phone };
}

// ---- Captcha & pendaftaran akun mandiri ----
// Tantangan aritmetika sederhana berupa gambar SVG + token verifikasi sekali pakai.
const captchaChallenges = new Map();
const captchaVerified = new Map();
function pruneCaptchaMaps() {
  const now = Date.now();
  for (const [k, v] of captchaChallenges) if (!v || v.exp < now) captchaChallenges.delete(k);
  for (const [k, v] of captchaVerified) {
    const exp = v && typeof v === 'object' ? v.exp : v;
    if (!exp || exp < now) captchaVerified.delete(k);
  }
}
function makeCaptcha() {
  pruneCaptchaMaps();
  const a = crypto.randomInt(2, 10), b = crypto.randomInt(1, 10);
  const plus = crypto.randomInt(0, 2) === 0;
  let x = plus ? a + b : a - b;
  let y = plus ? 0 : 0;
  let q = `${a} + ${b}`;
  if (!plus) {
    const hi = Math.max(a, b), lo = Math.min(a, b);
    q = `${hi} - ${lo}`;
    x = hi - lo;
  }
  const id = crypto.randomBytes(12).toString('hex');
  const rot = crypto.randomInt(-12, 13);
  const lines = Array.from({ length: 6 }, () => {
    const x1 = crypto.randomInt(0, 190), y1 = crypto.randomInt(0, 58), x2 = crypto.randomInt(0, 190), y2 = crypto.randomInt(0, 58);
    return `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="#93c5fd" stroke-width="1.2" opacity=".7"/>`;
  }).join('');
  const dots = Array.from({ length: 14 }, () => `<circle cx="${crypto.randomInt(4, 186)}" cy="${crypto.randomInt(4, 54)}" r="${crypto.randomInt(1, 3)}" fill="#c7d2fe" opacity=".8"/>`).join('');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="190" height="58" viewBox="0 0 190 58"><rect width="190" height="58" rx="10" fill="#eef2ff"/>${lines}${dots}<text x="95" y="39" text-anchor="middle" font-family="Arial,Helvetica,sans-serif" font-size="29" font-weight="700" fill="#1e3a8a" transform="rotate(${rot} 95 29)">${q} = ?</text></svg>`;
  captchaChallenges.set(id, { answer: String(x), exp: Date.now() + 5 * 60 * 1000, tries: 0 });
  return { id, image: 'data:image/svg+xml;base64,' + Buffer.from(svg).toString('base64'), expiresIn: 300 };
}
function peekCaptchaToken(token) {
  pruneCaptchaMaps();
  const t = String(token || '').trim();
  if (!t) return false;
  const v = captchaVerified.get(t);
  const exp = v && typeof v === 'object' ? v.exp : v;
  return !!(exp && exp >= Date.now());
}
function consumeCaptchaToken(token) {
  if (!peekCaptchaToken(token)) return false;
  captchaVerified.delete(String(token).trim());
  return true;
}
function touchCaptchaToken(token, max) {
  const t = String(token || '').trim();
  const v = captchaVerified.get(t);
  if (!v || typeof v !== 'object') return false;
  v.tries = (v.tries || 0) + 1;
  if (v.tries >= (max || 8)) { captchaVerified.delete(t); return false; }
  return true;
}
app.get('/api/auth/captcha', (req, res) => {
  const c = makeCaptcha();
  res.set('Cache-Control', 'no-store');
  res.json({ ok: true, id: c.id, image: c.image, expiresIn: c.expiresIn });
});
app.post('/api/auth/captcha/verify', (req, res) => {
  pruneCaptchaMaps();
  const { id, answer } = req.body || {};
  const ch = captchaChallenges.get(String(id || ''));
  if (!ch) return res.status(400).json({ ok: false, error: 'Captcha kedaluwarsa. Muat ulang captcha.' });
  if (ch.exp < Date.now()) { captchaChallenges.delete(String(id)); return res.status(400).json({ ok: false, error: 'Captcha kedaluwarsa. Muat ulang captcha.' }); }
  ch.tries = (ch.tries || 0) + 1;
  if (String(answer || '').trim() !== ch.answer) {
    if (ch.tries >= 5) captchaChallenges.delete(String(id));
    return res.status(400).json({ ok: false, error: ch.tries >= 5 ? 'Terlalu banyak percobaan. Muat ulang captcha.' : 'Jawaban captcha salah.' });
  }
  captchaChallenges.delete(String(id));
  const token = crypto.randomBytes(24).toString('hex');
  captchaVerified.set(token, { exp: Date.now() + 5 * 60 * 1000, tries: 0 });
  res.json({ ok: true, token });
});
// Pendaftaran akun baru: akun tersimpan dengan status menunggu persetujuan admin/owner.
app.post('/api/auth/register', (req, res) => {
  if (!peekCaptchaToken(req.body && req.body.captchaToken)) {
    return res.status(400).json({ ok: false, error: 'Verifikasi keamanan belum selesai atau kedaluwarsa. Ulangi captcha.', captchaRequired: true });
  }
  const username = String((req.body && req.body.username) || '').trim();
  const email = String((req.body && req.body.email) || '').trim().toLowerCase();
  const password = String((req.body && req.body.password) || '');
  const phoneRaw = (req.body && req.body.phone) || '';
  if (!/^[A-Za-z0-9_.-]{3,32}$/.test(username)) return res.status(400).json({ ok: false, error: 'Username 3-32 karakter, hanya huruf, angka, titik, garis bawah, atau strip.' });
  if (!EMAIL_RE.test(email)) return res.status(400).json({ ok: false, error: 'Format email tidak valid.' });
  if (password.length < 6) return res.status(400).json({ ok: false, error: 'Password minimal 6 karakter.' });
  const phone = phoneRaw ? normPhone(phoneRaw) : '';
  if (phone && !PHONE_RE.test(phone)) return res.status(400).json({ ok: false, error: 'Nomor WhatsApp tidak valid (contoh: 08123456789).' });
  const users = loadUsers();
  if (users.some((u) => String(u.username || '').toLowerCase() === username.toLowerCase())) return res.status(400).json({ ok: false, error: 'Username sudah dipakai.' });
  if (users.some((u) => u.email && String(u.email).toLowerCase() === email)) return res.status(400).json({ ok: false, error: 'Email sudah dipakai akun lain.' });
  if (!consumeCaptchaToken(req.body && req.body.captchaToken)) {
    return res.status(400).json({ ok: false, error: 'Verifikasi keamanan sudah kedaluwarsa. Ulangi captcha.', captchaRequired: true });
  }
  const { salt, hash } = hashPassword(password);
  const user = {
    id: crypto.randomUUID(), username, salt, hash, role: 'operator', regions: [], email, phone,
    pending: true, createdAt: new Date().toISOString(),
  };
  users.push(user);
  saveUsers(users);
  try { audit(req, 'Pendaftaran akun', username + ' (menunggu persetujuan)'); } catch (e) { /* abaikan */ }
  res.json({ ok: true, pending: true, message: 'Pendaftaran berhasil. Akun menunggu persetujuan admin/owner sebelum bisa login.' });
});

// Cek status login akun web + apakah perlu setup akun admin pertama (kalau belum ada akun sama sekali)
app.get('/api/auth/session', (req, res) => {
  if (req.session.user) {
    const fresh = loadUsers().find((u) => u.id === req.session.user.id);
    if (!fresh) return res.json({ authenticated: false, needsSetup: false });
    const e = effectiveUser(fresh);
    return res.json({ authenticated: true, needsSetup: false, username: e.username, role: e.role, regions: e.regions, regionAdmin: isRegionAdmin(e), email: e.email, phone: e.phone, owner: e.owner });
  }
  res.json({ authenticated: false, needsSetup: loadUsers().length === 0 });
});

// Hanya bisa dipakai SEKALI, saat belum ada akun sama sekali (instalasi baru)
app.post('/api/auth/setup', (req, res) => {
  const users = loadUsers();
  if (users.length > 0) {
    return res.status(400).json({ ok: false, error: 'Akun admin sudah pernah dibuat. Silakan login.' });
  }
  const { username, password } = req.body || {};
  if (!username || !String(username).trim() || !password || String(password).length < 6) {
    return res.status(400).json({ ok: false, error: 'Username wajib diisi dan password minimal 6 karakter.' });
  }
  const contact = checkContact(req.body, false); // owner: email & WhatsApp opsional
  if (contact.error) return res.status(400).json({ ok: false, error: contact.error });
  const { salt, hash } = hashPassword(password);
  const user = {
    id: crypto.randomUUID(),
    username: String(username).trim(),
    salt,
    hash,
    role: 'admin',
    owner: true,
    email: contact.email,
    phone: contact.phone,
    regions: [],
    createdAt: new Date().toISOString(),
  };
  saveUsers([user]);
  req.session.user = { id: user.id, username: user.username };
  res.json({ ok: true, username: user.username });
});

app.post('/api/auth/login', (req, res) => {
  const { username, password, code, captchaToken } = req.body || {};
  if (!username || !password) {
    return res.status(400).json({ ok: false, error: 'Username dan password wajib diisi.' });
  }
  if (!peekCaptchaToken(captchaToken)) {
    return res.status(400).json({ ok: false, error: 'Verifikasi keamanan belum selesai atau kedaluwarsa. Ulangi captcha.', captchaRequired: true });
  }
  const users = loadUsers();
  const ident = String(username).trim().toLowerCase();
  const user = users.find((u) => u.username.toLowerCase() === ident || (u.email && String(u.email).toLowerCase() === ident));
  if (!user || !verifyPassword(password, user.salt, user.hash)) {
    consumeCaptchaToken(captchaToken);
    return res.status(401).json({ ok: false, error: 'Email/username atau password salah.' });
  }
  if (user.pending) {
    consumeCaptchaToken(captchaToken);
    return res.status(403).json({ ok: false, error: 'Akun Anda masih menunggu persetujuan admin/owner.' });
  }
  if (user.twoFactorEnabled) {
    if (!code) return res.status(401).json({ ok: false, error: '2fa_required', twoFactorRequired: true });
    if (!verifyTotp(user.twoFactorSecret, code)) {
      const stillOk = touchCaptchaToken(captchaToken, 8);
      return res.status(401).json({ ok: false, error: stillOk ? 'Kode 2FA salah atau kedaluwarsa.' : 'Terlalu banyak percobaan. Ulangi captcha.', twoFactorRequired: true, captchaRequired: !stillOk });
    }
  }
  if (!consumeCaptchaToken(captchaToken)) {
    return res.status(400).json({ ok: false, error: 'Verifikasi keamanan kedaluwarsa. Ulangi captcha.', captchaRequired: true });
  }
  // Jangan mewarisi koneksi MikroTik/router dari akun sebelumnya di browser
  // yang sama. Tanpa ini, akun wilayah bisa melihat router/angka pelanggan
  // milik akun lain yang login sebelumnya.
  const prevSid = req.sessionID;
  const prevConn = connections.get(prevSid);
  if (prevConn) { try { prevConn.close(); } catch (e) { /* abaikan */ } connections.delete(prevSid); }
  delete req.session.mikrotik;
  delete req.session.activeRouterId;
  delete req.session.acs;
  req.session.user = { id: user.id, username: user.username, sv: Number(user.sessionVersion || 1) };
  audit(req, 'Login', user.username + (user.twoFactorEnabled ? ' (2FA)' : ''));
  res.json({ ok: true, username: user.username });
});

// ---- Keamanan akun: 2FA + cabut sesi ----
app.get('/api/auth/security', (req, res) => {
  const user = loadUsers().find((u) => u.id === req.session.user.id) || {};
  res.json({ ok: true, twoFactorEnabled: !!user.twoFactorEnabled, sessionVersion: Number(user.sessionVersion || 1) });
});

app.post('/api/auth/2fa/setup', (req, res) => {
  const users = loadUsers();
  const user = users.find((u) => u.id === req.session.user.id);
  if (!user) return res.status(404).json({ ok: false, error: 'not_found' });
  const secret = newTotpSecret();
  user.twoFactorPending = secret;
  saveUsers(users);
  res.json({ ok: true, secret, otpauth: otpauthUrl(user.username, secret) });
});

app.post('/api/auth/2fa/enable', (req, res) => {
  const { code } = req.body || {};
  const users = loadUsers();
  const user = users.find((u) => u.id === req.session.user.id);
  if (!user || !user.twoFactorPending) return res.status(400).json({ ok: false, error: 'Mulai pengaturan 2FA terlebih dahulu.' });
  if (!verifyTotp(user.twoFactorPending, code)) return res.status(400).json({ ok: false, error: 'Kode salah. Pastikan jam perangkat akurat.' });
  user.twoFactorSecret = user.twoFactorPending;
  user.twoFactorEnabled = true;
  delete user.twoFactorPending;
  saveUsers(users);
  try { audit(req, 'Aktifkan 2FA', user.username); } catch (e) { /* abaikan */ }
  res.json({ ok: true, twoFactorEnabled: true });
});

app.post('/api/auth/2fa/disable', (req, res) => {
  const { code, password } = req.body || {};
  const users = loadUsers();
  const user = users.find((u) => u.id === req.session.user.id);
  if (!user) return res.status(404).json({ ok: false, error: 'not_found' });
  if (!verifyPassword(password || '', user.salt, user.hash)) return res.status(401).json({ ok: false, error: 'Password salah.' });
  if (user.twoFactorEnabled && !verifyTotp(user.twoFactorSecret, code)) return res.status(400).json({ ok: false, error: 'Kode 2FA salah.' });
  user.twoFactorEnabled = false;
  delete user.twoFactorSecret;
  delete user.twoFactorPending;
  saveUsers(users);
  try { audit(req, 'Nonaktifkan 2FA', user.username); } catch (e) { /* abaikan */ }
  res.json({ ok: true, twoFactorEnabled: false });
});

app.post('/api/auth/sessions/revoke', (req, res) => {
  const all = !!(req.body && req.body.all);
  const users = loadUsers();
  const user = users.find((u) => u.id === req.session.user.id);
  if (!user) return res.status(404).json({ ok: false, error: 'not_found' });
  user.sessionVersion = Number(user.sessionVersion || 1) + 1;
  saveUsers(users);
  try { audit(req, all ? 'Cabut semua sesi' : 'Cabut sesi lain', user.username); } catch (e) { /* abaikan */ }
  if (all) {
    const sid = req.sessionID;
    const c = connections.get(sid);
    if (c) { try { c.close(); } catch (e) {} connections.delete(sid); }
    return req.session.destroy(() => res.json({ ok: true, loggedOut: true, sessionVersion: user.sessionVersion }));
  }
  req.session.user.sv = user.sessionVersion;
  res.json({ ok: true, loggedOut: false, sessionVersion: user.sessionVersion });
});


// Logout akun web sekaligus tutup koneksi MikroTik sesi ini (kalau ada)
app.post('/api/auth/logout', (req, res) => {
  const sid = req.sessionID;
  const c = connections.get(sid);
  if (c) { try { c.close(); } catch (e) {} connections.delete(sid); }
  req.session.destroy(() => res.json({ ok: true }));
});

app.get('/api/auth/users', (req, res) => {
  const list = isRegionAdmin(req.user) ? loadUsers().filter((u) => operatorOfMine(req.user, u)) : loadUsers();
  res.json({ ok: true, data: list.map(publicUser) });
});

app.post('/api/auth/users', (req, res) => {
  const { username, password, role, regions, regionAdmin } = req.body || {};
  if (!username || !String(username).trim() || !password || String(password).length < 6) {
    return res.status(400).json({ ok: false, error: 'Username wajib diisi dan password minimal 6 karakter.' });
  }
  const users = loadUsers();
  const uname = String(username).trim();
  if (users.some((u) => u.username.toLowerCase() === uname.toLowerCase())) {
    return res.status(400).json({ ok: false, error: 'Username sudah dipakai.' });
  }
  const roleVal = role === 'operator' ? 'operator' : 'admin';
  const regionList = parseRegions(regions); // admin boleh dibatasi wilayah (kosong = semua wilayah)
  if (isRegionAdmin(req.user)) { // admin wilayah: hanya boleh membuat operator di dalam wilayahnya sendiri
    if (roleVal !== 'operator' || regionAdmin === true) return res.status(403).json({ ok: false, error: 'Admin wilayah hanya boleh membuat akun operator.' });
    if (!regionList.every((r) => regionAllowed(req.user, r))) return res.status(403).json({ ok: false, error: 'Wilayah operator harus berada di dalam wilayah Anda.' });
  }
  if (roleVal === 'operator' && !regionList.length) {
    return res.status(400).json({ ok: false, error: 'Akun operator wajib punya minimal satu wilayah.' });
  }
  if (roleVal === 'admin' && regionAdmin === true && !regionList.length) {
    return res.status(400).json({ ok: false, error: 'Admin wilayah wajib punya minimal satu wilayah.' });
  }
  const contact = checkContact(req.body, true); // selain owner: email & WhatsApp wajib
  if (contact.error) return res.status(400).json({ ok: false, error: contact.error });
  if (users.some((u) => u.email && String(u.email).toLowerCase() === contact.email)) {
    return res.status(400).json({ ok: false, error: 'Email sudah dipakai akun lain.' });
  }
  const { salt, hash } = hashPassword(password);
  const user = { id: crypto.randomUUID(), username: uname, salt, hash, role: roleVal, regions: regionList, email: contact.email, phone: contact.phone, createdAt: new Date().toISOString() };
  users.push(user);
  saveUsers(users);
  audit(req, 'Tambah akun', user.username);
  res.json({ ok: true, data: publicUser(user) });
});

app.put('/api/auth/users/:id', (req, res) => {
  const users = loadUsers();
  const target = users.find((u) => u.id === req.params.id);
  if (!target || (isRegionAdmin(req.user) && !operatorOfMine(req.user, target))) return res.status(404).json({ ok: false, error: 'Akun tidak ditemukan.' });
  const { role, regions, regionAdmin, password } = req.body || {};
  const newPassword = password ? String(password) : '';
  if (newPassword && newPassword.length < 6) {
    return res.status(400).json({ ok: false, error: 'Password baru minimal 6 karakter.' });
  }
  const applyPassword = () => {
    if (!newPassword) return;
    const h = hashPassword(newPassword);
    target.salt = h.salt;
    target.hash = h.hash;
    if (!req.session.user || req.session.user.id !== target.id) {
      target.sessionVersion = Number(target.sessionVersion || 1) + 1;
    }
  };
  const contact = checkContact(req.body, !target.owner);
  if (contact.error) return res.status(400).json({ ok: false, error: contact.error });
  if (contact.email && users.some((u) => u.id !== target.id && u.email && String(u.email).toLowerCase() === contact.email)) {
    return res.status(400).json({ ok: false, error: 'Email sudah dipakai akun lain.' });
  }
  if (target.owner) {
    target.email = contact.email;
    target.phone = contact.phone;
    applyPassword();
    saveUsers(users);
    audit(req, 'Edit akun', target.username + (newPassword ? ' (reset password)' : ''));
    return res.json({ ok: true, data: publicUser(target) });
  }
  const roleVal = role === 'operator' ? 'operator' : 'admin';
  const regionList = parseRegions(regions);
  if (isRegionAdmin(req.user)) {
    if (roleVal !== 'operator' || regionAdmin === true) return res.status(403).json({ ok: false, error: 'Admin wilayah hanya boleh mengubah operator.' });
    if (!regionList.every((r) => regionAllowed(req.user, r))) return res.status(403).json({ ok: false, error: 'Wilayah operator harus berada di dalam wilayah Anda.' });
  }
  if (roleVal === 'operator' && !regionList.length) return res.status(400).json({ ok: false, error: 'Akun operator wajib punya minimal satu wilayah.' });
  if (roleVal === 'admin' && regionAdmin === true && !regionList.length) return res.status(400).json({ ok: false, error: 'Admin wilayah wajib punya minimal satu wilayah.' });
  target.role = roleVal;
  target.regions = regionList;
  target.email = contact.email;
  target.phone = contact.phone;
  applyPassword();
  saveUsers(users);
  audit(req, 'Edit akun', target.username + (newPassword ? ' (reset password)' : ''));
  res.json({ ok: true, data: publicUser(target) });
});

app.post('/api/auth/users/:id/approve', (req, res) => {
  if (isRegionAdmin(req.user)) return res.status(403).json({ ok: false, error: 'Hanya owner/admin penuh yang bisa menyetujui akun baru.' });
  const users = loadUsers();
  const target = users.find((u) => u.id === req.params.id);
  if (!target) return res.status(404).json({ ok: false, error: 'Akun tidak ditemukan.' });
  const regionList = parseRegions((req.body && req.body.regions) || target.regions);
  const roleVal = req.body && req.body.role === 'admin' ? 'admin' : 'operator';
  if (roleVal === 'operator' && !regionList.length) return res.status(400).json({ ok: false, error: 'Tentukan minimal satu wilayah untuk akun operator ini.' });
  target.pending = false;
  target.role = roleVal;
  target.regions = regionList;
  saveUsers(users);
  audit(req, 'Setujui akun', target.username);
  res.json({ ok: true, data: publicUser(target) });
});

app.delete('/api/auth/users/:id', (req, res) => {
  const users = loadUsers();
  const target = users.find((u) => u.id === req.params.id);
  if (!target || (isRegionAdmin(req.user) && !operatorOfMine(req.user, target))) return res.status(404).json({ ok: false, error: 'Akun tidak ditemukan.' });
  if (users.length <= 1) {
    return res.status(400).json({ ok: false, error: 'Tidak bisa menghapus satu-satunya akun yang tersisa.' });
  }
  if (target.owner) {
    return res.status(400).json({ ok: false, error: 'Akun owner tidak bisa dihapus.' });
  }
  const fullAdmin = (u) => { const e = effectiveUser(u); return e.role === 'admin' && !e.regions.length; };
  if (fullAdmin(target) && users.filter(fullAdmin).length <= 1) {
    return res.status(400).json({ ok: false, error: 'Tidak bisa menghapus admin (semua wilayah) terakhir.' });
  }
  saveUsers(users.filter((u) => u.id !== req.params.id));
  audit(req, 'Hapus akun', target.username);
  if (req.session.user && req.session.user.id === req.params.id) {
    return req.session.destroy(() => res.json({ ok: true, selfDeleted: true }));
  }
  res.json({ ok: true });
});

app.post('/api/auth/change-password', (req, res) => {
  const { currentPassword, newPassword } = req.body || {};
  if (!newPassword || String(newPassword).length < 6) {
    return res.status(400).json({ ok: false, error: 'Password baru minimal 6 karakter.' });
  }
  const users = loadUsers();
  const user = users.find((u) => u.id === req.session.user.id);
  if (!user || !verifyPassword(currentPassword || '', user.salt, user.hash)) {
    return res.status(401).json({ ok: false, error: 'Password saat ini salah.' });
  }
  const updated = hashPassword(newPassword);
  user.salt = updated.salt;
  user.hash = updated.hash;
  saveUsers(users);
  res.json({ ok: true });
});

// ================= Router Tersimpan: tambah / hapus / pilih router =================

const ROUTERS_PATH = path.join(__dirname, 'data', 'routers.json');

function loadRouters() {
  try {
    if (!fs.existsSync(ROUTERS_PATH)) {
      fs.mkdirSync(path.dirname(ROUTERS_PATH), { recursive: true });
      fs.writeFileSync(ROUTERS_PATH, JSON.stringify([], null, 2));
      return [];
    }
    const list = JSON.parse(fs.readFileSync(ROUTERS_PATH, 'utf-8'));
    return Array.isArray(list) ? list.map((r) => ({ ...r, enabled: r.enabled !== false })) : [];
  } catch (e) {
    console.error('Gagal membaca data/routers.json:', e.message);
    return [];
  }
}

function saveRouters(routers) {
  fs.mkdirSync(path.dirname(ROUTERS_PATH), { recursive: true });
  fs.writeFileSync(ROUTERS_PATH, JSON.stringify(routers, null, 2));
}

// Password TIDAK pernah dikirim balik ke browser - dipakai server-side saja saat /connect
function publicRouter(r) {
  const { password, acsPassword, ...rest } = r;
  return { ...rest, hasPassword: !!password, hasAcsPassword: !!acsPassword };
}

// Router ber-IP privat hanya boleh dijangkau lewat tunnel VPN Pulse (WireGuard).
// Router dengan IP publik milik sendiri boleh langsung. VPN pihak ketiga tidak didukung.
function isPrivateHost(host) {
  const s = String(host || '').trim();
  return /^10\./.test(s)
    || /^192\.168\./.test(s)
    || /^172\.(1[6-9]|2\d|3[01])\./.test(s)
    || /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(s)
    || /^127\./.test(s) || s === 'localhost';
}

// Peer VPN Pulse untuk sebuah router (dibaca dari store modul VPN).
// Router yang terhubung ke NAS mandiri memakai kunci akun VPN milik NAS.
function routerVpnAccountKey(routerOrId) {
  const routers = loadRouters();
  const router = typeof routerOrId === 'string' ? routers.find((r) => r.id === routerOrId) : routerOrId;
  const fallback = (router && router.id) || (typeof routerOrId === 'string' ? routerOrId : '');
  if (router && router.nasId) {
    try {
      const file = path.join(DATA_DIR, 'nas.json');
      const d = JSON.parse(fs.readFileSync(file, 'utf8'));
      const items = Array.isArray(d) ? d : (d && Array.isArray(d.items) ? d.items : []);
      const nas = items.find((n) => n && n.id === router.nasId);
      if (nas) return String(nas.accountKey || nas.id || fallback);
    } catch (e) { /* pakai id router */ }
  }
  return fallback;
}
function pulsePeerFor(routerOrId) {
  const routerId = routerVpnAccountKey(routerOrId);
  try {
    const file = path.join(DATA_DIR, 'wireguard-peers.json');
    const d = JSON.parse(fs.readFileSync(file, 'utf8'));
    const peers = Array.isArray(d && d.peers) ? d.peers : [];
    const peer = peers.find((p) => p.routerId === routerId);
    if (peer) return peer;
  } catch (e) { /* lanjut cek SoftEther */ }
  // RouterOS 6 memakai akun SoftEther (SSTP/L2TP), bukan peer WireGuard.
  try {
    const file = path.join(DATA_DIR, 'softether-users.json');
    const d = JSON.parse(fs.readFileSync(file, 'utf8'));
    const u = d && d.users && d.users[routerId];
    if (u && u.username) return { softether: true, username: u.username };
  } catch (e) { /* tidak ada */ }
  // Akun OpenVPN (TCP 1194) dengan IP tunnel tetap dari CCD.
  try {
    const file = path.join(DATA_DIR, 'openvpn-users.json');
    const d = JSON.parse(fs.readFileSync(file, 'utf8'));
    const u = d && d.users && d.users[routerId];
    if (u && u.username) return { openvpn: true, username: u.username, address: u.address || '' };
  } catch (e) { /* tidak ada */ }
  return null;
}

// Konversi rentang IP pool (mis. 10.10.0.2-10.10.0.254) menjadi daftar CIDR
// agar bisa dipakai sebagai address-list di router.
function ipv4ToInt(ip) {
  return ip.split('.').reduce((a, b) => ((a << 8) + (parseInt(b, 10) & 255)) >>> 0, 0);
}
function intToIpv4(n) {
  return [24, 16, 8, 0].map((s) => Math.floor(n / Math.pow(2, s)) % 256).join('.');
}
function rangeToCidrs(startIp, endIp) {
  let s = ipv4ToInt(startIp);
  const e = ipv4ToInt(endIp);
  const out = [];
  while (s <= e && out.length < 200) {
    let chosen = 32;
    for (let p = 0; p <= 32; p++) {
      const size = Math.pow(2, 32 - p);
      if (s % size === 0 && s + size - 1 <= e) { chosen = p; break; }
    }
    const size = Math.pow(2, 32 - chosen);
    out.push(intToIpv4(s) + '/' + chosen);
    s += size;
  }
  return out;
}

// Router yang boleh dilihat user: admin = semua, operator = hanya router yang wilayahnya cocok.
// Router yang dinonaktifkan (enabled === false) tidak dipakai modul billing/invoice/keuangan,
// tetapi tetap ditampilkan di halaman pengelolaan router supaya bisa diaktifkan kembali.
function visibleRouters(req, opts) {
  const includeDisabled = !!(opts && opts.includeDisabled);
  return loadRouters().filter((r) => regionAllowed(req.user, r.region) && (includeDisabled || r.enabled !== false));
}

app.get('/api/routers', (req, res) => {
  res.json({ ok: true, data: visibleRouters(req, { includeDisabled: true }).map(publicRouter), active: req.session.activeRouterId || null });
});

// Cek cepat apakah host:port bisa dijangkau (TCP connect saja, tanpa login RouterOS API -
// supaya cepat dan tidak memicu percobaan login/lockout di router).
function checkHostOnline(host, port, timeoutMs = 2500) {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let done = false;
    const finish = (online) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(online);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
    try {
      socket.connect(port, host);
    } catch (e) {
      finish(false);
    }
  });
}

// Status online/offline semua router tersimpan, dicek paralel lewat TCP connect ke host:port.
// Router nonaktif tetap ditampilkan (tanpa dicek) supaya bisa diaktifkan kembali dari UI.
app.get('/api/routers/status', async (req, res) => {
  const routers = visibleRouters(req, { includeDisabled: true });
  const results = await Promise.all(
    routers.map(async (r) => ({
      id: r.id,
      enabled: r.enabled !== false,
      online: r.enabled === false ? false : await checkHostOnline(r.host, r.port),
    }))
  );
  res.json({ ok: true, data: results });
});

app.post('/api/routers', async (req, res) => {
  const { label, host, user, password, port, ssl, acsUrl, acsUser, acsPassword, region, enabled, ttlPppoe, portalIsolir, isolirProfile, description, connectionMode, nasVpn, vpnType, nasId } = req.body || {};
  if (!label || !String(label).trim() || !user || !String(user).trim()) {
    return res.status(400).json({ ok: false, error: 'Nama perangkat dan username wajib diisi.' });
  }
  const nasKind = String(nasVpn || vpnType || '').toLowerCase();
  const mode = String(connectionMode || (nasKind ? 'vpn' : 'public')).toLowerCase() === 'vpn' ? 'vpn' : 'public';
  if (mode === 'public' && (!host || !String(host).trim())) {
    return res.status(400).json({ ok: false, error: 'IP Address / host wajib diisi untuk mode IP Public.' });
  }
  let hostClean = host ? String(host).trim() : '';
  if (mode === 'public' && (/^https?:\/\//i.test(hostClean) || /[\/\s]/.test(hostClean))) {
    return res.status(400).json({ ok: false, error: 'Host diisi IP atau domain saja, tanpa http://, port, atau spasi.' });
  }
  // Admin Wilayah: router baru wajib berada di salah satu wilayahnya
  if (isScoped(req.user)) {
    if (!region || !String(region).trim()) return res.status(400).json({ ok: false, error: 'Pilih wilayah router.' });
    if (!regionAllowed(req.user, region)) return res.status(403).json({ ok: false, error: 'Wilayah di luar akses akun Anda.' });
  }
  if (mode === 'vpn') {
    if (!region || !String(region).trim()) return res.status(400).json({ ok: false, error: 'Pilih wilayah router.' });
    const vpnApi = req.app.locals.pulseVpn;
    const nasIdClean = nasId ? String(nasId).trim() : '';
    if (nasIdClean) {
      // NAS mandiri: akun VPN sudah diprovisi saat NAS dibuat. Router cukup memakai
      // alamat tunnel NAS tersebut (satu NAS untuk satu router).
      if (!vpnApi || typeof vpnApi.getNas !== 'function') {
        return res.status(500).json({ ok: false, error: 'Modul VPN server belum siap. Muat ulang server Pulse.' });
      }
      const nas = vpnApi.getNas(nasIdClean);
      const routersNow = loadRouters();
      if (!nas) return res.status(400).json({ ok: false, error: 'NAS yang dipilih tidak ditemukan. Muat ulang daftar NAS.' });
      if (!regionAllowed(req.user, nas.region)) return res.status(403).json({ ok: false, error: 'NAS berada di wilayah yang tidak bisa diakses akun Anda.' });
      if (!nas.address) return res.status(400).json({ ok: false, error: 'NAS ini belum memiliki alamat tunnel. Buat NAS baru atau migrasikan ulang.' });
      const usedBy = routersNow.find((r) => r.nasId === nas.id);
      if (usedBy) return res.status(409).json({ ok: false, error: `NAS "${nas.name || nas.id}" sudah dipakai router ${usedBy.label || usedBy.host}. Satu NAS hanya untuk satu router.` });
      const proto = String(nas.protocol || 'openvpn').toLowerCase();
      const draft = {
        id: crypto.randomUUID(),
        label: String(label).trim(),
        region: String(region).trim(),
        host: String(nas.address),
        user: String(user).trim(),
        password: password || '',
        port: parseInt(port, 10) || (ssl ? 8729 : 8728),
        ssl: !!ssl,
        enabled: enabled === undefined ? true : !!enabled,
        vpnRequired: true,
        vpnType: proto,
        nasVpn: proto,
        nasId: nas.id,
        connectionMode: 'vpn',
        description: description === undefined ? '' : String(description).trim().slice(0, 240),
        isolirProfile: isolirProfile === undefined ? '' : String(isolirProfile).trim().slice(0, 80),
      };
      const router = {
        ...draft,
        ttlPppoe: ttlPppoe === undefined ? '' : String(ttlPppoe).trim().slice(0, 40),
        portalIsolir: portalIsolir === undefined ? '' : String(portalIsolir).trim().slice(0, 240),
        acsUrl: acsUrl ? String(acsUrl).trim() : '',
        acsUser: acsUser ? String(acsUser).trim() : '',
        acsPassword: acsPassword || '',
        createdAt: new Date().toISOString(),
      };
      routersNow.push(router);
      saveRouters(routersNow);
      // NAS sudah menyimpan akun VPN yang siap dipakai router. Jangan kirim skrip lagi
      // ke form tambah router supaya admin tidak ditawari menempel ulang skrip.
      const vpnOut = null;
      audit(req, 'Tambah router', `${router.label} (NAS ${nas.name || nas.id} · ${router.host})`);
      return res.json({ ok: true, data: publicRouter(router), vpn: vpnOut });
    }
    if (!nasKind) return res.status(400).json({ ok: false, error: 'Pilih NAS untuk mode koneksi VPN.' });
    if (!vpnApi || typeof vpnApi.provisionRouterVpn !== 'function') {
      return res.status(500).json({ ok: false, error: 'Modul VPN server belum siap. Muat ulang server Pulse.' });
    }
    const routersNow = loadRouters();
    const id = crypto.randomUUID();
    const draft = {
      id,
      label: String(label).trim(),
      region: String(region).trim(),
      host: '',
      user: String(user).trim(),
      password: password || '',
      port: parseInt(port, 10) || (ssl ? 8729 : 8728),
      ssl: !!ssl,
      enabled: enabled === undefined ? true : !!enabled,
      vpnRequired: true,
      vpnType: nasKind,
      connectionMode: 'vpn',
      description: description === undefined ? '' : String(description).trim().slice(0, 240),
      isolirProfile: isolirProfile === undefined ? '' : String(isolirProfile).trim().slice(0, 80),
    };
    try {
      const vpn = await vpnApi.provisionRouterVpn(draft, nasKind);
      draft.host = vpn.host;
      draft.vpnType = vpn.vpnType || nasKind;
      draft.nasVpn = draft.vpnType;
      const router = {
        ...draft,
        ttlPppoe: ttlPppoe === undefined ? '' : String(ttlPppoe).trim().slice(0, 40),
        portalIsolir: portalIsolir === undefined ? '' : String(portalIsolir).trim().slice(0, 240),
        acsUrl: acsUrl ? String(acsUrl).trim() : '',
        acsUser: acsUser ? String(acsUser).trim() : '',
        acsPassword: acsPassword || '',
        createdAt: new Date().toISOString(),
      };
      routersNow.push(router);
      saveRouters(routersNow);
      audit(req, 'Tambah router', `${router.label} (VPN ${vpn.kindName || draft.vpnType} ${router.host})`);
      return res.json({ ok: true, data: publicRouter(router), vpn });
    } catch (e) {
      return res.status(500).json({ ok: false, error: (e && e.message) || 'Gagal menyiapkan akun VPN router.' });
    }
  }
  const routers = loadRouters();
  const router = {
    id: crypto.randomUUID(),
    label: String(label).trim(),
    region: region ? String(region).trim() : '',
    host: hostClean,
    user: String(user).trim(),
    password: password || '',
    port: parseInt(port, 10) || (ssl ? 8729 : 8728),
    ssl: !!ssl,
    enabled: enabled === undefined ? true : !!enabled,
    // Router privat wajib memakai tunnel VPN Pulse sebelum bisa dihubungkan.
    vpnRequired: isPrivateHost(hostClean),
    connectionMode: 'public',
    description: description === undefined ? '' : String(description).trim().slice(0, 240),
    ttlPppoe: ttlPppoe === undefined ? '' : String(ttlPppoe).trim().slice(0, 40),
    portalIsolir: portalIsolir === undefined ? '' : String(portalIsolir).trim().slice(0, 240),
    isolirProfile: isolirProfile === undefined ? '' : String(isolirProfile).trim().slice(0, 80),
    acsUrl: acsUrl ? String(acsUrl).trim() : '',
    acsUser: acsUser ? String(acsUser).trim() : '',
    acsPassword: acsPassword || '',
    createdAt: new Date().toISOString(),
  };
  routers.push(router);
  saveRouters(routers);
  audit(req, 'Tambah router', router.label);
  res.json({ ok: true, data: publicRouter(router) });
});

// Buka sandi router hanya saat diminta (tombol mata di kartu perangkat).
app.get('/api/routers/:id/credentials', (req, res) => {
  const routers = loadRouters();
  const target = routers.find((r) => r.id === req.params.id);
  if (!target) return res.status(404).json({ ok: false, error: 'Router tidak ditemukan.' });
  if (!regionAllowed(req.user, target.region)) {
    return res.status(403).json({ ok: false, error: 'Router ini di luar wilayah akun Anda.' });
  }
  return res.json({ ok: true, data: {
    user: target.user || '',
    password: target.password || '',
    acsUser: target.acsUser || '',
    acsPassword: target.acsPassword || '',
  } });
});

// Ambil ulang skrip VPN (.rsc) untuk router yang sudah punya akun VPN, tanpa
// perlu konek ke router (dipakai tombol "Lihat skrip" di dialog edit router).
app.get('/api/routers/:id/vpn-script', async (req, res) => {
  const target = loadRouters().find((r) => r.id === req.params.id);
  if (!target) return res.status(404).json({ ok: false, error: 'Router tidak ditemukan.' });
  if (!regionAllowed(req.user, target.region)) return res.status(403).json({ ok: false, error: 'Router ini di luar wilayah akun Anda.' });
  const vpnApi = req.app.locals.pulseVpn;
  if (!vpnApi || typeof vpnApi.scriptForRouter !== 'function') return res.status(500).json({ ok: false, error: 'Modul VPN server belum siap.' });
  try {
    const built = await vpnApi.scriptForRouter(target, String(req.query.kind || target.vpnType || '').toLowerCase(), String(req.query.version || ''));
    if (!built) return res.status(404).json({ ok: false, error: 'Router ini belum punya akun VPN. Simpan mode VPN dulu.' });
    res.json({ ok: true, data: built });
  } catch (e) {
    res.status(500).json({ ok: false, error: (e && e.message) || 'Gagal membuat skrip VPN.' });
  }
});

app.delete('/api/routers/:id', (req, res) => {
  const routers = loadRouters();
  const target = routers.find((r) => r.id === req.params.id);
  if (!target) {
    return res.status(404).json({ ok: false, error: 'Router tidak ditemukan.' });
  }
  if (!regionAllowed(req.user, target.region)) {
    return res.status(403).json({ ok: false, error: 'Router ini di luar wilayah akun Anda.' });
  }
  audit(req, 'Hapus router', target.label || target.host);
  saveRouters(routers.filter((r) => r.id !== req.params.id));
  try { if (req.app.locals.pulseVpn) Promise.resolve(req.app.locals.pulseVpn.removeRouter(req.params.id)).catch(() => {}); } catch (e) {}
  if (req.session.activeRouterId === req.params.id) {
    req.session.activeRouterId = null;
  }
  res.json({ ok: true });
});

// Aktif / nonaktifkan router untuk modul billing. Router nonaktif tetap tersimpan
// dan tetap terlihat di halaman ini, tetapi dilewati saat billing membaca pelanggan,
// invoice, keuangan, katalog paket, dan sinkronisasi.
app.post('/api/routers/:id/toggle', (req, res) => {
  const routers = loadRouters();
  const idx = routers.findIndex((r) => r.id === req.params.id);
  if (idx === -1) return res.status(404).json({ ok: false, error: 'Router tidak ditemukan.' });
  const target = routers[idx];
  if (!regionAllowed(req.user, target.region)) {
    return res.status(403).json({ ok: false, error: 'Router ini di luar wilayah akun Anda.' });
  }
  const want = (req.body || {}).enabled;
  target.enabled = want === undefined ? target.enabled === false : !!want;
  target.updatedAt = new Date().toISOString();
  routers[idx] = target;
  saveRouters(routers);
  audit(req, target.enabled ? 'Aktifkan router' : 'Nonaktifkan router', target.label || target.host);
  // Router yang dinonaktifkan tidak boleh tetap menjadi router aktif sesi ini.
  if (!target.enabled && req.session.activeRouterId === target.id) {
    const old = connections.get(req.sessionID);
    if (old) { safeClose(old); connections.delete(req.sessionID); }
    req.session.activeRouterId = null;
    req.session.mikrotik = null;
  }
  res.json({ ok: true, data: publicRouter(target) });
});

// Edit router tersimpan. Password/ACS Password bersifat opsional saat edit -
// kalau dikirim kosong, password lama TETAP dipakai (supaya user tidak wajib ketik ulang tiap edit).
app.put('/api/routers/:id', async (req, res) => {
  const routers = loadRouters();
  const idx = routers.findIndex((r) => r.id === req.params.id);
  if (idx === -1) return res.status(404).json({ ok: false, error: 'Router tidak ditemukan.' });

  const { label, host, user, password, port, ssl, acsUrl, acsUser, acsPassword, region, enabled, ttlPppoe, portalIsolir, isolirProfile, description, connectionMode, nasVpn, vpnType, nasId } = req.body || {};
  const existing = routers[idx];
  const nasKindIn = String(nasVpn || vpnType || existing.vpnType || existing.nasVpn || '').toLowerCase();
  const mode = String(connectionMode || existing.connectionMode || (isPrivateHost(existing.host) ? 'vpn' : 'public')).toLowerCase() === 'vpn' ? 'vpn' : 'public';
  if (!label || !String(label).trim() || !user || !String(user).trim()) {
    return res.status(400).json({ ok: false, error: 'Nama perangkat dan username wajib diisi.' });
  }
  let hostClean = host ? String(host).trim() : '';
  if (mode === 'public') {
    if (!hostClean) return res.status(400).json({ ok: false, error: 'IP Address / host wajib diisi untuk mode IP Public.' });
    if (/^https?:\/\//i.test(hostClean) || /[\/\s]/.test(hostClean)) {
      return res.status(400).json({ ok: false, error: 'Host diisi IP atau domain saja, tanpa http://, port, atau spasi.' });
    }
  }

  if (!regionAllowed(req.user, existing.region)) {
    return res.status(403).json({ ok: false, error: 'Router ini di luar wilayah akun Anda.' });
  }
  if (isScoped(req.user)) { // tidak boleh memindahkan router ke wilayah lain di luar aksesnya
    if (!region || !String(region).trim()) return res.status(400).json({ ok: false, error: 'Pilih wilayah router.' });
    if (!regionAllowed(req.user, region)) return res.status(403).json({ ok: false, error: 'Wilayah di luar akses akun Anda.' });
  }
  // Field region tidak dikirim (mis. edit sebagian via API) -> pertahankan wilayah yang ada, jangan dikosongkan.
  const regionClean = region && String(region).trim() ? String(region).trim() : (existing.region || '');
  let vpnOut = null;
  let vpnTypeClean = existing.vpnType || '';
  let connectionModeClean = mode;
  let nasIdClean = existing.nasId || '';
  if (mode === 'vpn') {
    if (!regionClean) return res.status(400).json({ ok: false, error: 'Pilih wilayah router.' });
    const vpnApi = req.app.locals.pulseVpn;
    // nasId eksplisit dari form ('' = pakai alur lama tanpa NAS); undefined = pertahankan yang ada.
    if (nasId !== undefined) nasIdClean = nasId ? String(nasId).trim() : '';
    if (nasIdClean) {
      if (!vpnApi || typeof vpnApi.getNas !== 'function') {
        return res.status(500).json({ ok: false, error: 'Modul VPN server belum siap. Muat ulang server Pulse.' });
      }
      const nas = vpnApi.getNas(nasIdClean);
      if (!nas) return res.status(400).json({ ok: false, error: 'NAS yang dipilih tidak ditemukan. Muat ulang daftar NAS.' });
      if (!regionAllowed(req.user, nas.region)) return res.status(403).json({ ok: false, error: 'NAS berada di wilayah yang tidak bisa diakses akun Anda.' });
      if (!nas.address) return res.status(400).json({ ok: false, error: 'NAS ini belum memiliki alamat tunnel. Buat NAS baru atau migrasikan ulang.' });
      const usedBy = routers.find((r) => r.id !== existing.id && r.nasId === nas.id);
      if (usedBy) return res.status(409).json({ ok: false, error: `NAS "${nas.name || nas.id}" sudah dipakai router ${usedBy.label || usedBy.host}. Satu NAS hanya untuk satu router.` });
      const proto = String(nas.protocol || 'openvpn').toLowerCase();
      hostClean = String(nas.address);
      vpnTypeClean = proto;
      // Router memakai NAS yang sudah ada: tidak perlu menampilkan skrip VPN lagi.
    } else {
      if (!nasKindIn) return res.status(400).json({ ok: false, error: 'Pilih NAS untuk mode koneksi VPN.' });
      if (!vpnApi || typeof vpnApi.provisionRouterVpn !== 'function') {
        return res.status(500).json({ ok: false, error: 'Modul VPN server belum siap. Muat ulang server Pulse.' });
      }
      try {
        vpnOut = await vpnApi.provisionRouterVpn({
          id: existing.id, label: String(label).trim(), region: regionClean,
          isolirProfile: isolirProfile === undefined ? (existing.isolirProfile || '') : String(isolirProfile).trim().slice(0, 80),
        }, nasKindIn);
        hostClean = vpnOut.host;
        vpnTypeClean = vpnOut.vpnType || nasKindIn;
      } catch (e) {
        return res.status(500).json({ ok: false, error: (e && e.message) || 'Gagal menyiapkan akun VPN router.' });
      }
    }
  } else {
    nasIdClean = '';
  }
  const updated = {
    ...existing,
    label: String(label).trim(),
    region: regionClean,
    host: hostClean,
    user: String(user).trim(),
    port: parseInt(port, 10) || (ssl ? 8729 : 8728),
    ssl: !!ssl,
    enabled: enabled === undefined ? existing.enabled !== false : !!enabled,
    vpnRequired: mode === 'vpn' ? true : isPrivateHost(hostClean),
    connectionMode: connectionModeClean,
    vpnType: vpnTypeClean,
    nasVpn: mode === 'vpn' ? vpnTypeClean : '',
    nasId: mode === 'vpn' ? nasIdClean : '',
    description: description === undefined ? (existing.description || '') : String(description).trim().slice(0, 240),
    ttlPppoe: ttlPppoe === undefined ? (existing.ttlPppoe || '') : String(ttlPppoe).trim().slice(0, 40),
    portalIsolir: portalIsolir === undefined ? (existing.portalIsolir || '') : String(portalIsolir).trim().slice(0, 240),
    isolirProfile: isolirProfile === undefined ? (existing.isolirProfile || '') : String(isolirProfile).trim().slice(0, 80),
    acsUrl: acsUrl ? String(acsUrl).trim() : '',
    acsUser: acsUser ? String(acsUser).trim() : '',
    password: password ? password : existing.password,
    acsPassword: acsPassword ? acsPassword : existing.acsPassword,
    updatedAt: new Date().toISOString(),
  };

  routers[idx] = updated;
  saveRouters(routers);
  audit(req, 'Edit router', updated.label || updated.host);
  // Router yang sedang dipakai sesi ini berubah -> perbarui kredensial sesi supaya tidak memakai host/password lama
  if (req.session.activeRouterId === updated.id) {
    if (updated.enabled === false) {
      const old = connections.get(req.sessionID);
      if (old) { safeClose(old); connections.delete(req.sessionID); }
      req.session.activeRouterId = null;
      req.session.mikrotik = null;
    } else {
      req.session.mikrotik = { host: updated.host, user: updated.user, password: updated.password || '', port: updated.port, ssl: !!updated.ssl };
      const old = connections.get(req.sessionID);
      if (old) { safeClose(old); connections.delete(req.sessionID); }
    }
  }
  res.json({ ok: true, data: publicRouter(updated), vpn: vpnOut });
});

// Pasang / perbarui aturan TTL PPPoE. TTL hanya diterapkan pada paket yang
// menuju IP pelanggan PPPoE (address-list dari pool PPP), sehingga client biasa
// tetap normal tetapi perangkat yang di-tether (forward lagi) akan terputus.
// Aturan lama buatan Pulse diganti agar tidak menumpuk. TTL kosong = hapus aturan.
app.post('/api/routers/:id/ttl', async (req, res) => {
  const routers = loadRouters();
  const router = routers.find((r) => r.id === req.params.id);
  if (!router) return res.status(404).json({ ok: false, error: 'Router tidak ditemukan.' });
  if (!regionAllowed(req.user, router.region)) return res.status(403).json({ ok: false, error: 'Router ini di luar wilayah akun Anda.' });
  if (router.enabled === false) return res.status(400).json({ ok: false, error: 'Router sedang nonaktif.' });
  const raw = String((req.body || {}).ttl == null ? '' : (req.body || {}).ttl).trim();
  let ttl = 0;
  if (raw) {
    ttl = parseInt(raw, 10);
    if (!Number.isFinite(ttl) || ttl < 1 || ttl > 255) return res.status(400).json({ ok: false, error: 'TTL harus angka 1-255.' });
  }
  let conn = null;
  try {
    conn = await connectWithCreds({ host: router.host, user: router.user, password: router.password || '', port: router.port, ssl: !!router.ssl });
    const call = (cmd, params, ms) => rosWrite(conn, cmd, params, ms);
    // Kumpulkan pool yang dipakai profil PPP (fallback: semua pool).
    let cidrs = [];
    if (ttl) {
      const pools = await call('/ip/pool/print', ['=.proplist=name,ranges'], 12000).catch(() => []);
      const profiles = await call('/ppp/profile/print', ['=.proplist=name,remote-address'], 12000).catch(() => []);
      const poolByName = new Map(pools.map((p) => [String(p.name || ''), String(p.ranges || '')]));
      const wanted = new Set();
      for (const pf of profiles) {
        const rem = String(pf['remote-address'] || '').trim();
        if (!rem) continue;
        if (poolByName.has(rem)) wanted.add(rem);
        else if (/^\d+\.\d+\.\d+\.\d+$/.test(rem)) cidrs.push(rem + '/32');
      }
      if (!wanted.size && !cidrs.length) pools.forEach((p) => wanted.add(String(p.name || '')));
      for (const name of wanted) {
        const ranges = poolByName.get(name) || '';
        for (const part of ranges.split(',')) {
          const m = /^\s*(\d+\.\d+\.\d+\.\d+)\s*-\s*(\d+\.\d+\.\d+\.\d+)\s*$/.exec(part);
          if (m) cidrs.push(...rangeToCidrs(m[1], m[2]));
          else if (/^\s*\d+\.\d+\.\d+\.\d+\s*$/.test(part)) cidrs.push(part.trim() + '/32');
        }
      }
      cidrs = [...new Set(cidrs)];
      if (!cidrs.length) return res.status(400).json({ ok: false, error: 'Tidak ada pool/IP pelanggan PPP yang bisa dipakai untuk aturan TTL.' });
    }
    // Bersihkan aturan + address-list lama buatan Pulse.
    const oldRules = await call('/ip/firewall/mangle/print', ['=.proplist=.id,comment'], 12000).catch(() => []);
    const oldAddrs = await call('/ip/firewall/address-list/print', ['?list=PULSE-TTL-PPPOE-CLIENTS', '=.proplist=.id'], 12000).catch(() => []);
    for (const r of oldRules) if (String(r.comment || '').startsWith('PULSE-TTL-PPPOE')) await call('/ip/firewall/mangle/remove', ['=.id=' + r['.id']]).catch(() => {});
    for (const a of oldAddrs) await call('/ip/firewall/address-list/remove', ['=.id=' + a['.id']]).catch(() => {});
    if (ttl) {
      for (const c of cidrs) {
        await call('/ip/firewall/address-list/add', ['=list=PULSE-TTL-PPPOE-CLIENTS', '=address=' + c, '=comment=PULSE-TTL-PPPOE'], 12000);
      }
      await call('/ip/firewall/mangle/add', [
        '=chain=forward', '=action=change-ttl', '=new-ttl=set:' + ttl,
        '=dst-address-list=PULSE-TTL-PPPOE-CLIENTS', '=comment=PULSE-TTL-PPPOE', '=disabled=no',
      ], 12000);
    }
    const list = loadRouters();
    const i = list.findIndex((r) => r.id === router.id);
    if (i !== -1) { list[i].ttlPppoe = ttl ? String(ttl) : ''; list[i].updatedAt = new Date().toISOString(); saveRouters(list); }
    audit(req, ttl ? 'Terapkan TTL PPPoE' : 'Hapus TTL PPPoE', `${router.label || router.host}` + (ttl ? ` (TTL ${ttl}, ${cidrs.length} CIDR)` : ''));
    res.json({
      ok: true,
      message: ttl ? `TTL ${ttl} diterapkan ke ${router.label || router.host} (${cidrs.length} blok IP pelanggan).` : `Aturan TTL dihapus dari ${router.label || router.host}.`,
      data: publicRouter((i !== -1 && list[i]) || router),
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: (e && e.message) || String(e) });
  } finally { if (conn) safeClose(conn); }
});

// Konek ke router tersimpan - password dibaca dari server, TIDAK perlu dikirim ulang dari browser
app.post('/api/routers/:id/connect', async (req, res) => {
  const routers = loadRouters();
  const router = routers.find((r) => r.id === req.params.id);
  if (!router) return res.status(404).json({ ok: false, error: 'Router tidak ditemukan.' });
  if (!regionAllowed(req.user, router.region)) {
    return res.status(403).json({ ok: false, error: 'Router ini di luar wilayah akun Anda.' });
  }
  if (router.enabled === false) {
    return res.status(400).json({ ok: false, error: 'Router sedang nonaktif. Aktifkan dulu di halaman Mikrotik.' });
  }
  // Router ber-IP privat wajib lewat tunnel VPN Pulse. Peer harus dibuat dulu dari
  // panel VPN, lalu skrip RouterOS ditempel di router, baru bisa dihubungkan.
  if (router.vpnRequired && !pulsePeerFor(router)) {
    return res.status(400).json({ ok: false, error: 'Router memakai IP privat. Buat peer VPN Pulse di halaman MikroTik → VPN, tempel skrip di router, lalu hubungkan kembali.' });
  }

  const creds = {
    host: router.host,
    user: router.user,
    password: router.password || '',
    port: router.port,
    ssl: !!router.ssl,
  };

  try {
    const c = await connectWithCreds(creds);
    req.session.mikrotik = creds;
    req.session.activeRouterId = router.id;
    audit(req, 'Hubungkan router', router.label || router.host);
    const sid = req.sessionID;
    const old = connections.get(sid);
    if (old) { try { old.close(); } catch (e) {} }
    const drop = () => { if (connections.get(sid) === c) connections.delete(sid); };
    c.on('close', drop);
    c.on('error', drop);
    connections.set(sid, c);

    if (router.acsUrl) {
      req.session.acs = {
        url: router.acsUrl,
        user: router.acsUser || '',
        password: router.acsPassword || '',
        onlineThresholdSec: ACS_DEFAULTS.onlineThresholdSec,
      };
    } else {
      req.session.acs = null;
    }

    const [identity] = await c.write('/system/identity/print');
    res.json({ ok: true, host: creds.host, port: creds.port, ssl: creds.ssl, identity: identity ? identity.name : null });
  } catch (err) {
    res.status(401).json({ ok: false, error: err.message || 'Gagal terhubung ke router. Cek host/port/user/password.' });
  }
});

// ================= End Akun Web & Router Tersimpan =================

// ---- Status / identity ----
app.get('/api/status', requireAuth, async (req, res) => {
  try {
    const [[resource], [identity], routerboard, health] = await Promise.all([
      api(req, '/system/resource/print'),
      api(req, '/system/identity/print'),
      // Opsional: x86/CHR tidak punya routerboard, ROS lama/baru beda format health -> jangan sampai menggagalkan status
      api(req, '/system/routerboard/print').then((r) => r[0] || null).catch(() => null),
      api(req, '/system/health/print').catch(() => []),
    ]);
    // /system/health: RouterOS v7 = baris {name,value,type}; v6 = satu baris {temperature,voltage,...}
    const hv = {};
    (health || []).forEach((h) => {
      if (h && h.name !== undefined) hv[h.name] = h.value; else if (h) Object.assign(hv, h);
    });
    res.json({
      connected: true,
      host: req.session.mikrotik.host,
      port: req.session.mikrotik.port,
      ssl: req.session.mikrotik.ssl,
      identity: identity ? identity.name : null,
      resource,
      routerboard,
      health: Object.keys(hv).length ? hv : null,
      checkedAt: new Date().toISOString(),
    });
  } catch (err) {
    res.status(200).json({
      connected: false,
      host: req.session.mikrotik.host,
      port: req.session.mikrotik.port,
      ssl: req.session.mikrotik.ssl,
      error: err.message || String(err),
    });
  }
});

// ---- PPPoE active sessions ----
app.get('/api/ppp/active', requireAuth, async (req, res) => {
  try {
    // Semua sesi PPPoE aktif, baik akun lokal (/ppp/secret) maupun RADIUS. Sumbernya ditandai di field `source`.
    let active = await api(req, '/ppp/active/print');
    const router = loadRouters().find((r) => r.id === req.session.activeRouterId) || null;
    const secrets = await api(req, '/ppp/secret/print', ['=.proplist=name,comment']).catch(() => []);
    const secretMap = new Map(secrets.map((s) => [s.name, s]));
    active = active.map((a) => {
      const isRadius = a.radius === 'true' || a.radius === 'yes' || (a.radius === undefined && !secretMap.has(a.name));
      return { ...a, source: isRadius ? 'radius' : 'local' };
    });
    if (isScoped(req.user)) {
      // akun dibatasi wilayah: hanya sesi milik pelanggan di wilayahnya.
      // Sesi RADIUS tidak punya secret/comment -> wilayahnya mengikuti wilayah router (sama seperti daftar pelanggan).
      active = active.filter((a) => {
        const s = secretMap.get(a.name);
        return regionAllowed(req.user, parseCustomerComment(s ? s.comment : '', a.name, router && router.region).region);
      });
    }
    res.json({ ok: true, data: active });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message || String(err) });
  }
});

// ---- Test ping on-demand ke semua client PPPoE yang lagi aktif ----
// Dipakai untuk kolom "Ping Loss" di tabel PPPoE Aktif. Beda dari checkPppoeClientPing
// (background monitor buat notifikasi) - endpoint ini dipicu manual dari UI lewat
// tombol "Tes Ping", pakai koneksi sesi user sendiri, dan langsung balikin hasilnya.
app.get('/api/ppp/active/ping', requireAuth, async (req, res) => {
  try {
    const activeSessions = await api(req, '/ppp/active/print');
    const clients = activeSessions
      .filter((s) => s.address)
      .map((s) => ({ id: s['.id'], name: s.name, address: s.address }));

    if (!clients.length) {
      return res.json({ ok: true, data: [] });
    }

    const count = Math.min(Math.max(parseInt(req.query.count, 10) || 3, 1), 10);
    let conn = await getConnection(req);
    let refreshP = null;
    const refreshConn = () => {
      if (!refreshP) refreshP = reconnect(req, conn).then((c2) => { conn = c2; return c2; });
      return refreshP;
    };
    const results = await mapWithConcurrency(clients, 15, async (c) => {
      const run = () => conn.write('/ping', [`=address=${c.address}`, `=count=${count}`]);
      try {
        let rows;
        try { rows = await run(); }
        catch (e) {
          if (!isPermErr(e)) throw e;
          await refreshConn();
          rows = await run();
        }
        const last = rows[rows.length - 1] || {};
        const loss = parseFloat(last['packet-loss'] ?? '0') || 0;
        return { id: c.id, name: c.name, address: c.address, loss };
      } catch (e) {
        return { id: c.id, name: c.name, address: c.address, loss: null };
      }
    });

    res.json({ ok: true, data: results });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message || String(err) });
  }
});

// ---- Pelanggan (PPP secret) vs PPPoE aktif -> online / offline ----
// Format comment secret (bisa diubah lewat .env):  Nama | Wilayah | 0812xxxxxxx
// Nomor telepon juga dicari otomatis lewat regex kalau posisinya beda.
const COMMENT_SEP = process.env.CUSTOMER_COMMENT_SEPARATOR || '|';
const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };

// "oct/22/2026 14:03:11" (RouterOS 6/7) atau "2026-10-22 14:03:11" -> ms (tanpa zona waktu, dibandingkan dengan jam router)
function parseRosTime(str) {
  if (!str) return null;
  let m = /^([a-z]{3})\/(\d{1,2})\/(\d{4})\s+(\d{2}):(\d{2}):(\d{2})$/i.exec(str);
  if (m) return Date.UTC(+m[3], MONTHS[m[1].toLowerCase()], +m[2], +m[4], +m[5], +m[6]);
  m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})$/.exec(str);
  if (m) return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
  return null;
}

// Nama wilayah yang terdaftar (cache singkat). Dipakai untuk mendeteksi nama wilayah lama di comment router
// (mis. wilayah sudah diganti nama dari BEBER-JTPNCR jadi JATIPANCUR, tapi comment di router belum ikut).
let _regCache = { t: 0, set: null };
function knownRegionSet() {
  if (Date.now() - _regCache.t < 5000) return _regCache.set;
  let set = null;
  try {
    const arr = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'regions.json'), 'utf8'));
    if (Array.isArray(arr) && arr.length) set = new Set(arr.map((r) => normRegion(r.name)));
  } catch (e) { /* belum ada daftar wilayah */ }
  _regCache = { t: Date.now(), set };
  return set;
}
const looksLikePhone = (x) => /^\+?[\d\s().-]{8,}$/.test(String(x || '').trim());

function parseCustomerComment(comment, fallbackName, fallbackRegion) {
  const raw = String(comment || '');
  const parts = raw.split(COMMENT_SEP).map((x) => x.trim()).filter(Boolean);
  // nomor: bagian yang berupa nomor (+62 852-4424-5740 / 0852-4424-5740), atau cari di seluruh comment
  let phone = '';
  const pp = parts.find(looksLikePhone);
  if (pp) { const n = normPhone(pp); if (/^628\d{7,12}$/.test(n)) phone = n; }
  if (!phone) { const m = /(?:\+?62|0)8\d{7,12}/.exec(raw.replace(/[\s-]/g, '')); if (m) phone = normPhone(m[0]); }
  let name = parts[0] || fallbackName;
  let region = parts[1] || '';
  if (looksLikePhone(parts[0])) name = fallbackName;
  if (looksLikePhone(parts[1])) region = '';
  // wilayah di comment sudah tidak terdaftar (wilayah diganti nama) -> ikut wilayah router
  const known = knownRegionSet();
  if (region && known && !known.has(normRegion(region)) && fallbackRegion) region = '';
  return { name, region: region || fallbackRegion || 'Tanpa wilayah', phone };
}

// Ambil semua pelanggan (PPP secret) dari satu koneksi router, lengkap dengan status online
async function fetchCustomers(conn, router) {
  const [secrets, active, clockRows] = await Promise.all([
    // .proplist = ambil hanya field yang dipakai -> jauh lebih cepat untuk ribuan pelanggan
    rosWrite(conn, '/ppp/secret/print', ['=.proplist=name,profile,comment,disabled,last-logged-out,last-caller-id,last-disconnect-reason,remote-address'], 40000),
    rosWrite(conn, '/ppp/active/print', ['=.proplist=.id,name,caller-id,service,address,uptime'], 40000),
    rosWrite(conn, '/system/clock/print', ['=.proplist=date,time'], 8000).catch(() => []),
  ]);
  const activeNames = new Set(active.map((a) => a.name));
  const activeMap = new Map(active.map((a) => [a.name, a]));
  const clock = clockRows[0] || {};
  const nowMs = parseRosTime(`${clock.date || ''} ${clock.time || ''}`.trim());
  const secretNames = new Set(secrets.map((s) => s.name));
  // Sesi aktif yang TIDAK ada di /ppp/secret (mis. akun dikelola RADIUS / Billing Radius):
  // tetap dihitung sebagai pelanggan online supaya angkanya sama dengan PPPoE Aktif.
  const radiusOnline = active
    .filter((a) => a.name && !secretNames.has(a.name))
    .map((a) => {
      const info = parseCustomerComment('', a.name, router && router.region);
      return {
        username: a.name,
        name: a.name,
        region: info.region,
        phone: '',
        profile: a.service || 'radius',
        comment: '',
        callerId: a['caller-id'] || '',
        ip: a.address || '',
        uptime: a.uptime || '',
        lastLoggedOut: '',
        reason: '',
        online: true,
        activeId: a['.id'] || a.id || '',
        offlineSec: null,
        routerId: router ? router.id : '',
        router: router ? router.label : '',
      };
    });
  const fromSecrets = secrets
    .filter((s) => s.disabled !== 'true')
    .map((s) => {
      const info = parseCustomerComment(s.comment, s.name, router && router.region);
      const outMs = parseRosTime(s['last-logged-out']);
      return {
        username: s.name,
        name: info.name,
        region: info.region,
        phone: info.phone,
        profile: s.profile || '',
        comment: s.comment || '',
        callerId: s['last-caller-id'] || '',
        staticIp: s['remote-address'] || '',
        lastLoggedOut: s['last-logged-out'] || '',
        reason: s['last-disconnect-reason'] || '',
        online: activeNames.has(s.name),
        activeId: (activeMap.get(s.name) || {})['.id'] || (activeMap.get(s.name) || {}).id || '',
        ip: (activeMap.get(s.name) || {}).address || '',
        uptime: (activeMap.get(s.name) || {}).uptime || '',
        offlineSec: nowMs && outMs ? Math.max(0, Math.round((nowMs - outMs) / 1000)) : null,
        routerId: router ? router.id : '',
        router: router ? router.label : '',
      };
    });
  return fromSecrets.concat(radiusOnline);
}

// Cache singkat per router untuk tampilan gabungan, supaya banyak browser/tab tidak membebani router
const customerCache = new Map(); // routerId -> { t, data }
const CUSTOMER_CACHE_MS = 10000;

const customerInflight = new Map(); // key -> Promise (permintaan yang sedang berjalan dipakai bersama)
function dedupe(key, fn) {
  if (customerInflight.has(key)) return customerInflight.get(key);
  const p = Promise.resolve().then(fn).finally(() => customerInflight.delete(key));
  customerInflight.set(key, p);
  return p;
}

async function fetchCustomersTemp(router) {
  const hit = customerCache.get(router.id);
  if (hit && Date.now() - hit.t < CUSTOMER_CACHE_MS) return hit.data;
  return dedupe('router:' + router.id, async () => {
    const c = await connectWithCreds({ host: router.host, user: router.user, password: router.password || '', port: router.port, ssl: !!router.ssl });
    try {
      const data = await fetchCustomers(c, router);
      customerCache.set(router.id, { t: Date.now(), data });
      return data;
    } finally {
      safeClose(c);
    }
  });
}

// ---- Log koneksi pelanggan (online/offline) ----
// Disimpan di DATA_DIR/connection-log.json agar tabel Pelanggan & modal detail
// bisa menampilkan riwayat koneksi singkat per pelanggan (mirip log PPPoE).
const CONN_LOG_FILE = path.join(DATA_DIR, 'connection-log.json');
const CONN_LOG_MAX = 80;
let connLogCache = null;
let connLogSaveTimer = null;
function connLogLoad() {
  if (connLogCache) return connLogCache;
  let d = null;
  try { d = JSON.parse(fs.readFileSync(CONN_LOG_FILE, 'utf8')); } catch (e) { d = null; }
  if (!d || typeof d !== 'object') d = {};
  if (!d.entries || typeof d.entries !== 'object') d.entries = {};
  if (!d.states || typeof d.states !== 'object') d.states = {};
  connLogCache = d;
  return d;
}
function connLogSaveSoon() {
  if (connLogSaveTimer) return;
  connLogSaveTimer = setTimeout(() => {
    connLogSaveTimer = null;
    try {
      const d = connLogLoad();
      d.updatedAt = new Date().toISOString();
      fs.mkdirSync(DATA_DIR, { recursive: true });
      const tmp = CONN_LOG_FILE + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(d, null, 2));
      fs.renameSync(tmp, CONN_LOG_FILE);
    } catch (e) { /* abaikan */ }
  }, 1200);
  if (connLogSaveTimer.unref) connLogSaveTimer.unref();
}
function rosUptimeSec(str) {
  if (!str) return 0;
  let total = 0, m;
  const units = { w: 604800, d: 86400, h: 3600, m: 60, s: 1 };
  const re = /(\d+)(w|d|h|m|s)/g;
  while ((m = re.exec(String(str)))) total += Number(m[1]) * units[m[2]];
  return total;
}
function recordConnectionLog(customers) {
  if (!Array.isArray(customers) || !customers.length) return;
  const log = connLogLoad();
  const now = Date.now();
  let dirty = false;
  for (const c of customers) {
    const username = String((c && c.username) || '').trim();
    if (!username) continue;
    const routerId = String(c.routerId || '');
    const routerName = String(c.router || '');
    const key = `${routerId}|${username}`;
    const prev = log.states[key] || null;
    const list = Array.isArray(log.entries[username]) ? log.entries[username] : [];
    const pushEntry = (e) => {
      const old = list.find((x) => x && x.type === e.type && x.routerId === e.routerId && (x.ref ? x.ref === e.ref : Math.abs((x.t || 0) - (e.t || 0)) < 120000));
      if (old) return;
      list.unshift(e);
      if (list.length > CONN_LOG_MAX) list.length = CONN_LOG_MAX;
      log.entries[username] = list;
      dirty = true;
    };
    if (c.online) {
      const upSec = rosUptimeSec(c.uptime);
      const startT = Math.max(0, now - upSec * 1000);
      const ip = String(c.ip || '');
      const ref = `on:${routerId}:${Math.round(startT / 60000)}`;
      if (!prev || !prev.online || prev.ip !== ip) {
        pushEntry({ t: startT, ts: new Date(startT).toISOString(), type: 'online', ip, routerId, router: routerName, uptime: String(c.uptime || ''), reason: '', ref });
        log.states[key] = { online: true, ip, routerId, uptime: String(c.uptime || ''), ref, at: new Date(now).toISOString() };
        dirty = true;
      } else if (prev.uptime !== String(c.uptime || '')) {
        prev.uptime = String(c.uptime || '');
        dirty = true;
      }
    } else {
      const offT = c.offlineSec != null ? Math.max(0, now - Number(c.offlineSec) * 1000) : null;
      const reason = String(c.reason || '');
      if (prev && prev.online) {
        if (offT != null) {
          pushEntry({ t: offT, ts: new Date(offT).toISOString(), type: 'offline', ip: prev.ip || String(c.ip || ''), routerId, router: routerName, uptime: '', reason, ref: `off:${c.lastLoggedOut || offT}` });
        }
      } else if (!prev) {
        // Baseline: pelanggan yang sudah offline sebelum Pulse mencatat log.
        if (offT != null && c.lastLoggedOut) {
          pushEntry({ t: offT, ts: new Date(offT).toISOString(), type: 'offline', ip: String(c.ip || c.staticIp || ''), routerId, router: routerName, uptime: '', reason, ref: `off:${c.lastLoggedOut}` });
        }
      }
      const refOff = String(c.lastLoggedOut || '');
      if (!prev || prev.online || prev.ref !== refOff) {
        log.states[key] = { online: false, ip: '', routerId, ref: refOff, at: new Date(now).toISOString() };
        dirty = true;
      }
    }
  }
  if (dirty) connLogSaveSoon();
}
let connLogSampling = false;
async function sampleConnectionLog() {
  if (connLogSampling) return;
  if (global.__pulseLocked && global.__pulseLocked()) return;
  connLogSampling = true;
  try {
    const list = loadRouters().filter((r) => r.enabled !== false);
    if (!list.length) return;
    const results = await mapWithConcurrency(list, 2, async (r) => {
      try { return await fetchCustomersTemp(r); } catch (e) { return null; }
    });
    const all = [];
    for (const arr of results) if (Array.isArray(arr)) all.push(...arr);
    recordConnectionLog(all);
  } catch (e) { /* abaikan */ } finally { connLogSampling = false; }
}

// Log koneksi pelanggan (untuk modal Detail pelanggan)
app.get('/api/ppp/customers/:username/connection-log', requireAuth, (req, res) => {
  const username = String(req.params.username || '').trim();
  if (!username) return res.status(400).json({ ok: false, error: 'Username wajib diisi.' });
  const routerId = String(req.query.routerId || '').trim();
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 30, 1), 100);
  const log = connLogLoad();
  let list = Array.isArray(log.entries[username]) ? log.entries[username].slice() : [];
  if (routerId) list = list.filter((e) => e && e.routerId === routerId);
  if (isScoped(req.user)) {
    const allowed = new Set(visibleRouters(req, { includeDisabled: true }).map((r) => r.id));
    list = list.filter((e) => e && (!e.routerId || allowed.has(e.routerId)));
  }
  list.sort((a, b) => (b.t || 0) - (a.t || 0));
  res.json({ ok: true, data: list.slice(0, limit), updatedAt: log.updatedAt || '' });
});

// ?scope=all -> gabungan semua router yang boleh dilihat user; default -> router yang sedang terhubung
app.get('/api/ppp/customers', requireAuth, async (req, res) => {
  try {
    let customers = [];
    let routers = [];
    if (req.query.scope === 'all') {
      const list = visibleRouters(req);
      const results = await mapWithConcurrency(list, 3, async (r) => {
        try {
          const data = await fetchCustomersTemp(r);
          return { r, data, ok: true };
        } catch (e) {
          return { r, data: [], ok: false, error: e.message || String(e) };
        }
      });
      results.forEach(({ r, data, ok, error }) => {
        customers = customers.concat(data);
        routers.push({ id: r.id, label: r.label, region: r.region || '', ok, error: ok ? undefined : error, total: data.length, online: data.filter((c) => c.online).length });
      });
    } else if (req.query.router && req.query.router !== req.session.activeRouterId) {
      // ?router=<id> -> satu router tertentu yang boleh dilihat user (bukan yang sedang terhubung)
      const r = visibleRouters(req).find((x) => x.id === req.query.router);
      if (!r) return res.status(404).json({ ok: false, error: 'Router tidak ditemukan.' });
      try {
        customers = await fetchCustomersTemp(r);
        routers.push({ id: r.id, label: r.label, region: r.region || '', ok: true, total: customers.length, online: customers.filter((c) => c.online).length });
      } catch (e) {
        return res.status(500).json({ ok: false, error: `${r.label}: ${e.message || e}` });
      }
    } else {
      const active = loadRouters().find((r) => r.id === req.session.activeRouterId) || null;
      const creds = req.session.mikrotik || {};
      const key = `one:${creds.host}:${creds.port}`;
      const hit = customerCache.get(key);
      if (hit && Date.now() - hit.t < 6000) {
        customers = hit.data;
      } else {
        // beberapa tab/halaman meminta pelanggan bersamaan -> satu perhitungan saja ke router
        customers = await dedupe(key, async () => {
          const data = await fetchCustomers(await getConnection(req), active);
          customerCache.set(key, { t: Date.now(), data });
          return data;
        });
      }
    }
    if (isScoped(req.user)) customers = customers.filter((c) => regionAllowed(req.user, c.region));
    try {
      const am = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'customer-areas.json'), 'utf8'));
      customers = customers.map((c) => (am[c.username] ? { ...c, area: am[c.username] } : c));
    } catch (e) { /* belum ada data daerah */ }
    try {
      if (typeof hooks.catalogPackageName === 'function') {
        const pkgCache = new Map();
        customers = customers.map((c) => {
          if (!c.profile) return c;
          const k = String(c.region || '') + '|' + c.profile;
          if (!pkgCache.has(k)) pkgCache.set(k, hooks.catalogPackageName(c.region, c.profile) || '');
          const pn = pkgCache.get(k);
          return pn ? { ...c, packageName: pn } : c;
        });
      }
    } catch (e) { /* katalog paket belum tersedia */ }
    try { recordConnectionLog(customers); } catch (e) { /* abaikan */ }
    res.json({ ok: true, data: customers, routers });
  } catch (err) {
    if (err && err.code === 'NOT_AUTH') {
      return res.status(401).json({ ok: false, error: 'Belum terhubung ke router.' });
    }
    console.error('[customers]', err && (err.message || err.errno || err.code) ? (err.message || err.errno || err.code) : err);
    const raw = String((err && (err.message || err.errno || err.code)) || err || '');
    let friendly = raw;
    if (/timed? ?out|ETIMEDOUT/i.test(raw)) friendly = 'router tidak merespons (timeout), coba lagi sebentar';
    else if (/ECONNREFUSED/i.test(raw)) friendly = 'koneksi API ditolak router (cek service API & port)';
    else if (/ECONNRESET|EPIPE|closed|RosException/i.test(raw) || !raw) friendly = 'koneksi ke router terputus, coba lagi';
    else if (/cannot log in|invalid user/i.test(raw)) friendly = 'login router ditolak (cek user & password)';
    res.status(500).json({ ok: false, error: friendly });
  }
});

// ---- Tes ping satu pelanggan (dari router tempat pelanggan terdaftar) ----
// Dipakai tombol "Ping" di kartu pelanggan. Bisa untuk pelanggan online
// (pakai IP sesi aktif) maupun offline yang punya IP statik.
app.post('/api/ppp/customers/:username/ping', requireAuth, async (req, res) => {
  const username = String(req.params.username || '').trim();
  if (!username) return res.status(400).json({ ok: false, error: 'Username wajib diisi.' });
  const count = Math.min(Math.max(parseInt((req.body || {}).count, 10) || 4, 1), 10);
  const routers = visibleRouters(req);
  const routerId = String((req.body || {}).routerId || '').trim();
  const router = (routerId && routers.find((r) => r.id === routerId)) || routers.find((r) => r.id === req.session.activeRouterId);
  if (!router) return res.status(404).json({ ok: false, error: 'Router pelanggan tidak ditemukan atau di luar akses akun Anda.' });
  if (router.enabled === false) return res.status(400).json({ ok: false, error: 'Router sedang nonaktif.' });

  let conn = null;
  let temp = false;
  try {
    if (router.id === req.session.activeRouterId) {
      conn = await getConnection(req);
    } else {
      conn = await connectWithCreds({ host: router.host, user: router.user, password: router.password || '', port: router.port, ssl: !!router.ssl });
      temp = true;
    }
    const [active, secrets] = await Promise.all([
      rosWrite(conn, '/ppp/active/print', [`?name=${username}`, '=.proplist=name,address,uptime'], 15000).catch(() => []),
      rosWrite(conn, '/ppp/secret/print', [`?name=${username}`, '=.proplist=name,remote-address,disabled,profile'], 15000).catch(() => []),
    ]);
    const ses = (active || [])[0] || null;
    const sec = (secrets || [])[0] || null;
    if (!ses && !sec) return res.status(404).json({ ok: false, error: `Pelanggan "${username}" tidak ditemukan di router ${router.label || router.host}.` });
    const address = String((ses && ses.address) || (sec && sec['remote-address']) || '').trim();
    if (!net.isIP(address)) {
      return res.status(400).json({ ok: false, error: ses ? 'Sesi aktif tidak punya alamat IP.' : 'Pelanggan sedang offline dan tidak punya IP statik. Ping hanya bisa saat online.' });
    }
    const rows = await (async () => {
      try {
        return await rosWrite(conn, '/ping', [`=address=${address}`, `=count=${count}`], 25000);
      } catch (e) {
        if (!isPermErr(e)) throw e;
        // Sesi API lama bisa masih memakai izin sebelum user router diubah ke full.
        // Sambung ulang dengan kredensial terbaru lalu ulangi ping sekali.
        if (temp) {
          safeClose(conn);
          conn = await connectWithCreds({ host: router.host, user: router.user, password: router.password || '', port: router.port, ssl: !!router.ssl });
        } else {
          conn = await reconnect(req, conn);
        }
        return rosWrite(conn, '/ping', [`=address=${address}`, `=count=${count}`], 25000);
      }
    })();
    const last = (rows && rows[rows.length - 1]) || {};
    const replies = (rows || []).filter((r) => String(r.status || '').toLowerCase() === 'echo reply');
    const sent = Number(last.sent) || count;
    const received = last.received !== undefined ? Number(last.received) : replies.length;
    const loss = last['packet-loss'] !== undefined ? Number(last['packet-loss']) : (sent ? Math.round(((sent - received) / sent) * 1000) / 10 : 100);
    // RouterOS mengirim durasi seperti "1ms200us" / "12ms" / "1s50ms".
    const durMs = (v) => {
      if (v == null || v === '') return null;
      if (typeof v === 'number') return v;
      const s = String(v).trim();
      if (/^\d+(\.\d+)?$/.test(s)) return Number(s);
      const units = { w: 604800000, d: 86400000, h: 3600000, ms: 1, us: 0.001, s: 1000, m: 60000 };
      const re = /(\d+(?:\.\d+)?)(ms|us|w|d|h|s|m)/g;
      let total = 0, hit = false, m;
      while ((m = re.exec(s))) { hit = true; total += Number(m[1]) * units[m[2]]; }
      return hit ? Math.round(total * 1000) / 1000 : null;
    };
    const rtts = replies.map((r) => durMs(r.time)).filter((x) => x != null);
    const avgOf = (arr) => (arr.length ? Math.round((arr.reduce((a, b) => a + b, 0) / arr.length) * 1000) / 1000 : null);
    const minRtt = durMs(last['min-rtt']) ?? (rtts.length ? Math.min(...rtts) : null);
    const avgRtt = durMs(last['avg-rtt']) ?? avgOf(rtts);
    const maxRtt = durMs(last['max-rtt']) ?? (rtts.length ? Math.max(...rtts) : null);
    res.json({
      ok: true,
      data: {
        username,
        router: { id: router.id, label: router.label || router.host, region: router.region || '' },
        address,
        online: !!ses,
        uptime: (ses && ses.uptime) || '',
        profile: (sec && sec.profile) || '',
        sent, received, loss,
        min: minRtt, avg: avgRtt, max: maxRtt,
      },
    });
  } catch (err) {
    const raw = String((err && (err.message || err.code || err.errno)) || err || '');
    let friendly = raw || 'Gagal menjalankan ping.';
    if (/timeout|ETIMEDOUT/i.test(raw)) friendly = 'Router tidak merespons (timeout).';
    else if (/ECONNREFUSED/i.test(raw)) friendly = 'Koneksi API router ditolak.';
    else if (/cannot log in|invalid user/i.test(raw)) friendly = 'Login ke router ditolak.';
    else if (isPermErr(raw)) friendly = `Router menolak perintah ping untuk user API "${router.user}". Pastikan user API bergrup full / punya policy "test", lalu coba lagi. (${raw})`;
    res.status(500).json({ ok: false, error: friendly });
  } finally {
    if (temp && conn) safeClose(conn);
  }
});

// ---- Interfaces list ----
app.get('/api/interfaces', requireAuth, async (req, res) => {
  try {
    const data = await api(req, '/interface/print', ['=stats=']);
    res.json({ ok: true, data });
  } catch (err) {
    try {
      const data = await api(req, '/interface/print');
      res.json({ ok: true, data });
    } catch (err2) {
      res.status(500).json({ ok: false, error: err2.message || String(err2) });
    }
  }
});

// ---- Detail status satu interface (untuk tombol "Lihat status") ----
// Gabungan /interface/ethernet/print (last-link-up/down-time, link-downs, mac)
// dan /interface/ethernet/monitor (rate, sfp vendor, redaman, dsb) — persis
// seperti tab "Status" di window Interface WinBox.
app.get('/api/interfaces/:name/status', requireAuth, async (req, res) => {
  const name = req.params.name;
  try {
    const [ethRows, monRows] = await Promise.all([
      api(req, '/interface/ethernet/print', [`?name=${name}`]).catch(() => []),
      api(req, '/interface/ethernet/monitor', [`=numbers=${name}`, '=once=']).catch(() => []),
    ]);
    const eth = ethRows[0] || {};
    const mon = monRows[0] || {};

    // deteksi apakah interface ini punya modul SFP terpasang (field sfp-* muncul di monitor)
    const hasSfp = Object.keys(mon).some((k) => /^sfp-/.test(k));

    res.json({
      ok: true,
      data: {
        name,
        hasSfp,
        // umum
        status: mon.status,
        rate: mon.rate,
        fullDuplex: mon['full-duplex'],
        autoNegotiation: mon['auto-negotiation'],
        advertising: mon.advertising,
        linkPartnerAdvertising: mon['link-partner-advertising'],
        macAddress: eth['mac-address'],
        lastLinkUpTime: eth['last-link-up-time'],
        lastLinkDownTime: eth['last-link-down-time'],
        linkDowns: eth['link-downs'],
        // sfp / sfp+ (nama field standar RouterOS /interface/ethernet/monitor)
        sfpType: mon['sfp-type'],
        sfpConnectorType: mon['sfp-connector-type'],
        sfpVendorName: mon['sfp-vendor-name'],
        sfpVendorPartNumber: mon['sfp-vendor-part-number'],
        sfpVendorSerial: mon['sfp-vendor-serial'],
        sfpWavelength: mon['sfp-wavelength'],
        sfpTemperature: mon['sfp-temperature'],
        sfpSupplyVoltage: mon['sfp-supply-voltage'],
        sfpTxPower: mon['sfp-tx-power'],
        sfpRxPower: mon['sfp-rx-power'] ?? extractSfpRxPower(mon),
        sfpTxBiasCurrent: mon['sfp-tx-bias-current'],
      },
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message || String(err) });
  }
});

// ---- Live traffic for one interface (single sample) ----
app.get('/api/traffic/:iface', requireAuth, async (req, res) => {
  try {
    const iface = req.params.iface;
    const data = await api(req, '/interface/monitor-traffic', [
      `=interface=${iface}`,
      '=once=',
    ]);
    res.json({ ok: true, data: data[0] || {} });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message || String(err) });
  }
});

// ---- Putuskan sesi PPPoE pelanggan (dari kartu/modal Pelanggan) ----
app.post('/api/ppp/active/:id/disconnect', requireAuth, async (req, res) => {
  const id = String(req.params.id || '').trim();
  if (!id || /[\r\n]/.test(id)) return res.status(400).json({ ok: false, error: 'ID sesi tidak valid.' });
  const routerId = String((req.body || {}).routerId || req.query.routerId || '').trim();
  try {
    let router = null;
    if (routerId) {
      router = visibleRouters(req).find((r) => r.id === routerId);
      if (!router) return res.status(404).json({ ok: false, error: 'Router pelanggan tidak ditemukan atau di luar akses akun Anda.' });
      if (router.enabled === false) return res.status(400).json({ ok: false, error: 'Router sedang nonaktif.' });
    }
    const useSession = !router || router.id === req.session.activeRouterId;
    if (useSession) {
      await api(req, '/ppp/active/remove', [`=.id=${id}`]);
    } else {
      const conn = await connectWithCreds({ host: router.host, user: router.user, password: router.password || '', port: router.port, ssl: !!router.ssl });
      try {
        await rosWrite(conn, '/ppp/active/remove', [`=.id=${id}`]);
      } finally {
        safeClose(conn);
      }
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message || String(err) });
  }
});

// ================= Settings & Background Monitor (notifikasi) =================

const SETTINGS_PATH = path.join(__dirname, 'data', 'settings.json');

const DEFAULT_SETTINGS = {
  monitor: {
    intervalSec: 60,
    alertRepeatMinutes: 30,
    mikrotik: { host: '', user: '', password: '', port: 8728, ssl: false },
    acs: { url: '', user: '', password: '' },
    pingTargets: [], // [{ label, address, count, lossThresholdPercent, region }] -- untuk upstream/infra
    pppoePing: {
      enabled: false,
      count: 3,
      lossThresholdPercent: 50,
      aggregateThresholdPercent: 30,
      aggregateMinClients: 5,
    },
    sfpInterfaces: [], // [{ label, name, thresholdDbm, region }]
    ontRedamanThresholdDbm: null, // null = nonaktif
    maintenance: { enabled: false, until: null, note: '' }, // alarm dicatat, notifikasi ditahan
    // Laporan terjadwal: daily / weekly / monthly
    report: {
      enabled: false, frequency: 'daily', hour: 8, minute: 0,
      weekday: 1, monthday: 1, tzOffsetMinutes: 420, includeRegions: true,
    },
    // SLA insiden: waktu acknowledge & resolve (menit)
    incidentSla: { ackMinutes: 15, resolveMinutes: 120 },
    // Health check layanan inti + perangkat host
    healthChecks: {
      enabled: true,
      diskMaxPercent: 85,
      sslHost: process.env.PANEL_DOMAIN || 'bill.ntwr-mon.web.id',
      sslWarnDays: 14,
      backupDir: '/root/backups/pulse',
      backupMaxHours: 30,
      services: ['pulse-monitor', 'nginx'],
      http: [], // [{ label, url, region }]
      tcp: [],  // [{ label, host, port, region }]
    },
  },
  notifications: {
    wa: {
      enabled: false,
      apiUrl: '',
      apiKey: '',
      authHeader: 'Authorization',
      authPrefix: '',
      target: '',
      targetField: 'target',
      messageField: 'message',
      contentType: 'json', // 'json' | 'form'
    },
    telegram: {
      enabled: false,
      botToken: '',
      chatId: '',
    },
  },
};

function mergeSettings(incoming) {
  incoming = incoming || {};
  const m = incoming.monitor || {};
  const n = incoming.notifications || {};
  return {
    monitor: {
      ...DEFAULT_SETTINGS.monitor,
      ...m,
      mikrotik: { ...DEFAULT_SETTINGS.monitor.mikrotik, ...m.mikrotik },
      acs: { ...DEFAULT_SETTINGS.monitor.acs, ...m.acs },
      pppoePing: { ...DEFAULT_SETTINGS.monitor.pppoePing, ...m.pppoePing },
      maintenance: { ...DEFAULT_SETTINGS.monitor.maintenance, ...m.maintenance },
      report: { ...DEFAULT_SETTINGS.monitor.report, ...m.report },
      incidentSla: { ...DEFAULT_SETTINGS.monitor.incidentSla, ...m.incidentSla },
      healthChecks: {
        ...DEFAULT_SETTINGS.monitor.healthChecks,
        ...m.healthChecks,
        services: Array.isArray(m.healthChecks && m.healthChecks.services) ? m.healthChecks.services : DEFAULT_SETTINGS.monitor.healthChecks.services,
        http: Array.isArray(m.healthChecks && m.healthChecks.http) ? m.healthChecks.http : DEFAULT_SETTINGS.monitor.healthChecks.http,
        tcp: Array.isArray(m.healthChecks && m.healthChecks.tcp) ? m.healthChecks.tcp : DEFAULT_SETTINGS.monitor.healthChecks.tcp,
      },
      pingTargets: Array.isArray(m.pingTargets) ? m.pingTargets : DEFAULT_SETTINGS.monitor.pingTargets,
      sfpInterfaces: Array.isArray(m.sfpInterfaces) ? m.sfpInterfaces : DEFAULT_SETTINGS.monitor.sfpInterfaces,
    },
    notifications: {
      wa: { ...DEFAULT_SETTINGS.notifications.wa, ...n.wa },
      telegram: { ...DEFAULT_SETTINGS.notifications.telegram, ...n.telegram },
    },
  };
}

function loadSettings() {
  try {
    if (!fs.existsSync(SETTINGS_PATH)) {
      fs.mkdirSync(path.dirname(SETTINGS_PATH), { recursive: true });
      fs.writeFileSync(SETTINGS_PATH, JSON.stringify(DEFAULT_SETTINGS, null, 2));
      return JSON.parse(JSON.stringify(DEFAULT_SETTINGS));
    }
    const raw = fs.readFileSync(SETTINGS_PATH, 'utf-8');
    return mergeSettings(JSON.parse(raw));
  } catch (e) {
    console.error('Gagal membaca data/settings.json, pakai default:', e.message);
    return JSON.parse(JSON.stringify(DEFAULT_SETTINGS));
  }
}

function saveSettingsToDisk(settings) {
  fs.mkdirSync(path.dirname(SETTINGS_PATH), { recursive: true });
  fs.writeFileSync(SETTINGS_PATH, JSON.stringify(settings, null, 2));
}

let appSettings = loadSettings();

// ================= Riwayat metrik, status alarm persisten, maintenance =================

const METRICS_PATH = path.join(__dirname, 'data', 'metrics-history.json');
const ALERT_STATE_PATH = path.join(__dirname, 'data', 'alert-state.json');
const REPORT_STATE_PATH = path.join(__dirname, 'data', 'report-state.json');
const INCIDENTS_PATH = path.join(__dirname, 'data', 'incidents.json');
const UPTIME_PATH = path.join(__dirname, 'data', 'uptime-daily.json');
const HISTORY_RETENTION_MS = 7 * 24 * 60 * 60 * 1000; // simpan 7 hari
const HISTORY_MIN_GAP_MS = 5 * 60 * 1000;            // satu titik tiap 5 menit
const UPTIME_RETENTION_DAYS = 400;                    // rollup harian untuk SLA bulanan/tahunan

function readJsonFile(file, fallback) {
  try {
    if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    console.error('Baca', file, 'gagal:', e.message);
  }
  return fallback;
}

function writeJsonAtomic(file, data) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(data));
    fs.renameSync(tmp, file);
  } catch (e) {
    console.error('Tulis', file, 'gagal:', e.message);
  }
}

// Gabung objek tanpa menghapus field yang tidak dikirim (dipakai form pengaturan monitor).
function mergeDeep(base, patch) {
  if (Array.isArray(patch)) return patch;
  if (patch === null || typeof patch !== 'object') return patch === undefined ? base : patch;
  const out = { ...(base && typeof base === 'object' && !Array.isArray(base) ? base : {}) };
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    out[k] = v && typeof v === 'object' && !Array.isArray(v) ? mergeDeep(out[k], v) : v;
  }
  return out;
}

// Daftar wilayah yang dikenal (dari regions.json, router, dan akun).
function knownRegions() {
  const set = new Map();
  const add = (x) => { const s = String(x || '').trim(); if (s) set.set(s.toLowerCase(), s); };
  try {
    const rows = readJsonFile(path.join(__dirname, 'data', 'regions.json'), []);
    (Array.isArray(rows) ? rows : []).forEach((r) => add(r && r.name));
  } catch (e) { /* abaikan */ }
  try { (loadRouters() || []).forEach((r) => add(r.region)); } catch (e) { /* abaikan */ }
  try { (loadUsers() || []).forEach((u) => (u.regions || []).forEach(add)); } catch (e) { /* abaikan */ }
  return [...set.values()].sort((a, b) => a.localeCompare(b, 'id'));
}

// Data global (tanpa wilayah) tetap terlihat semua akun; data wilayah hanya untuk akun yang berhak.
function monitorRegionAllowed(user, region) {
  const r = String(region || '').trim();
  if (!r) return true;
  if (!isScoped(user)) return true;
  return regionAllowed(user, r);
}

function monitorCategory(key) {
  const k = String(key || '');
  if (k.startsWith('ping:')) return 'Ping upstream';
  if (k.startsWith('ont:')) return 'Redaman ONT';
  if (k.startsWith('sfp:')) return 'Redaman SFP';
  if (k.startsWith('pppoe') || k.startsWith('pppclient:')) return 'PPPoE';
  if (k.startsWith('health:')) return 'Kesehatan layanan';
  return 'Monitoring';
}

// ---- Insiden & SLA (persisten) ----
let incidents = readJsonFile(INCIDENTS_PATH, []);
if (!Array.isArray(incidents)) incidents = [];
let incidentsSaveTimer = null;
function saveIncidentsSoon() {
  if (incidentsSaveTimer) return;
  incidentsSaveTimer = setTimeout(() => {
    incidentsSaveTimer = null;
    incidents.sort((a, b) => String(b.openedAt).localeCompare(String(a.openedAt)));
    writeJsonAtomic(INCIDENTS_PATH, incidents.slice(0, 2000));
  }, 1500);
  if (incidentsSaveTimer.unref) incidentsSaveTimer.unref();
}

function slaOf(incident) {
  const sla = (appSettings.monitor && appSettings.monitor.incidentSla) || {};
  const ackMin = Math.max(1, Number(sla.ackMinutes) || 15);
  const resMin = Math.max(1, Number(sla.resolveMinutes) || 120);
  const opened = Date.parse(incident.openedAt) || Date.now();
  const ackDue = opened + ackMin * 60000;
  const resolveDue = opened + resMin * 60000;
  const ackAt = incident.ackAt ? Date.parse(incident.ackAt) : 0;
  const resolvedAt = incident.resolvedAt ? Date.parse(incident.resolvedAt) : 0;
  const now = Date.now();
  return {
    ackMinutes: ackMin,
    resolveMinutes: resMin,
    ackDueAt: new Date(ackDue).toISOString(),
    resolveDueAt: new Date(resolveDue).toISOString(),
    ackBreached: incident.status === 'open' ? now > ackDue : (!!ackAt && ackAt > ackDue),
    resolveBreached: resolvedAt ? resolvedAt > resolveDue : (incident.status !== 'resolved' && now > resolveDue),
    ageMinutes: Math.max(0, Math.round(((resolvedAt || now) - opened) / 60000)),
  };
}

function findOpenIncident(key) {
  return incidents.find((i) => i.key === key && i.status !== 'resolved');
}

function touchIncident(key, isBad, meta) {
  const now = new Date().toISOString();
  const m = meta || {};
  const cat = m.category || monitorCategory(key);
  if (isBad) {
    let inc = findOpenIncident(key);
    if (!inc) {
      inc = {
        id: 'INC-' + Date.now().toString(36).toUpperCase() + '-' + crypto.randomBytes(2).toString('hex').toUpperCase(),
        key, category: cat, title: m.title || cat, target: m.target || '', region: m.region || '',
        severity: m.severity || 'warning', status: 'open', openedAt: now, lastSeenAt: now,
        ackAt: null, ackBy: '', assignee: '', resolvedAt: null, resolvedBy: '', autoResolved: false,
        value: m.value === undefined ? null : m.value, unit: m.unit || '', notes: [],
      };
      incidents.unshift(inc);
    } else {
      inc.lastSeenAt = now;
      inc.category = cat;
      inc.title = m.title || inc.title;
      inc.target = m.target || inc.target;
      inc.region = m.region || inc.region;
      inc.severity = m.severity || inc.severity;
      if (m.value !== undefined) inc.value = m.value;
      if (m.unit !== undefined) inc.unit = m.unit;
    }
    saveIncidentsSoon();
    return inc;
  }
  const inc = findOpenIncident(key);
  if (inc) {
    inc.status = 'resolved';
    inc.resolvedAt = now;
    inc.resolvedBy = 'system';
    inc.autoResolved = true;
    inc.notes.push({ at: now, by: 'system', text: m.note || 'Pulih otomatis: nilai kembali normal.' });
    saveIncidentsSoon();
  }
  return inc || null;
}

function serializeIncident(inc, opts) {
  const isPublic = !!(opts && opts.public);
  const sla = slaOf(inc);
  if (isPublic) {
    return {
      id: inc.id, category: inc.category, title: inc.category,
      status: inc.status, severity: inc.severity,
      openedAt: inc.openedAt, resolvedAt: inc.resolvedAt || null,
      durationMinutes: sla.ageMinutes,
    };
  }
  return { ...inc, sla };
}

function incidentSummary(user, region) {
  const now = Date.now();
  const dayAgo = now - 24 * 3600 * 1000;
  const visible = incidents.filter((i) => monitorRegionAllowed(user, i.region)
    && (!region || String(i.region || '').toLowerCase() === String(region).toLowerCase()));
  const open = visible.filter((i) => i.status === 'open' || i.status === 'ack');
  return {
    total: visible.length,
    open: visible.filter((i) => i.status === 'open').length,
    ack: visible.filter((i) => i.status === 'ack').length,
    resolved24h: visible.filter((i) => i.status === 'resolved' && Date.parse(i.resolvedAt) >= dayAgo).length,
    breached: open.filter((i) => { const s = slaOf(i); return s.ackBreached || s.resolveBreached; }).length,
  };
}

// ---- Rollup uptime harian (untuk SLA 30/90/365 hari) ----
const uptimeDaily = readJsonFile(UPTIME_PATH, { series: {} });
if (!uptimeDaily.series) uptimeDaily.series = {};
let uptimeSaveTimer = null;
function saveUptimeSoon() {
  if (uptimeSaveTimer) return;
  uptimeSaveTimer = setTimeout(() => {
    uptimeSaveTimer = null;
    writeJsonAtomic(UPTIME_PATH, uptimeDaily);
  }, 5000);
  if (uptimeSaveTimer.unref) uptimeSaveTimer.unref();
}

function localDayKey(ts) {
  const off = Number((appSettings.monitor.report && appSettings.monitor.report.tzOffsetMinutes) ?? 420);
  return new Date(Number(ts) + off * 60000).toISOString().slice(0, 10);
}

function valueIsOk(type, key, value, threshold) {
  if (threshold === null || threshold === undefined || threshold === '') return true;
  const v = Number(value), t = Number(threshold);
  if (!Number.isFinite(v) || !Number.isFinite(t)) return true;
  if (String(key).startsWith('health:') || type === 'health') return v >= t;
  if (type === 'ont' || type === 'sfp') return v > t; // dBm: makin tinggi makin baik
  return v < t; // loss / persentase: makin tinggi makin buruk
}

function recordDailyUptime(type, key, value, meta) {
  const threshold = meta && meta.threshold;
  if (threshold === null || threshold === undefined || threshold === '') return;
  const num = Number(value);
  if (!Number.isFinite(num)) return;
  const day = localDayKey(Date.now());
  const bucket = uptimeDaily.series[type] || (uptimeDaily.series[type] = {});
  const item = bucket[key] || (bucket[key] = {
    label: (meta && meta.label) || key, region: (meta && meta.region) || '',
    unit: (meta && meta.unit) || '', threshold: Number(threshold), days: {},
  });
  if (meta) {
    if (meta.label !== undefined) item.label = meta.label;
    if (meta.region !== undefined) item.region = meta.region;
    if (meta.unit !== undefined) item.unit = meta.unit;
    if (meta.threshold !== undefined) item.threshold = Number(meta.threshold);
  }
  const d = item.days[day] || (item.days[day] = { ok: 0, total: 0, sum: 0, min: num, max: num, last: num });
  d.total += 1;
  d.sum += num;
  d.last = num;
  if (num < d.min) d.min = num;
  if (num > d.max) d.max = num;
  if (valueIsOk(type, key, num, threshold)) d.ok += 1;
  // Retensi rollup harian.
  const cutoff = localDayKey(Date.now() - UPTIME_RETENTION_DAYS * 86400000);
  for (const k of Object.keys(item.days)) if (k < cutoff) delete item.days[k];
  saveUptimeSoon();
}

function uptimeRows(days, user, region) {
  const span = Math.max(1, Math.min(UPTIME_RETENTION_DAYS, Number(days) || 30));
  const cutoff = localDayKey(Date.now() - (span - 1) * 86400000);
  const queryRegion = String(region || '').trim().toLowerCase();
  const rows = [];
  for (const [type, bucket] of Object.entries(uptimeDaily.series || {})) {
    for (const [key, item] of Object.entries(bucket || {})) {
      if (!monitorRegionAllowed(user, item.region)) continue;
      if (queryRegion && String(item.region || '').toLowerCase() !== queryRegion) continue;
      let total = 0, ok = 0, sum = 0, min = Infinity, max = -Infinity, last = null;
      for (const [day, d] of Object.entries(item.days || {})) {
        if (day < cutoff) continue;
        total += d.total || 0;
        ok += d.ok || 0;
        sum += d.sum || 0;
        if (d.min < min) min = d.min;
        if (d.max > max) max = d.max;
        last = d.last;
      }
      if (!total) continue;
      const cutoffMs = Date.parse(cutoff + 'T00:00:00Z');
      const related = incidents.filter((i) => i.key === key && Date.parse(i.openedAt) >= cutoffMs);
      const incidentMinutes = related.reduce((n, i) => {
        const end = i.resolvedAt ? Date.parse(i.resolvedAt) : Date.now();
        return n + Math.max(0, (end - Date.parse(i.openedAt)) / 60000);
      }, 0);
      rows.push({
        type, key, label: item.label || key, region: item.region || '', unit: item.unit || '',
        threshold: item.threshold === undefined ? null : item.threshold,
        days: span, samples: total, ok,
        uptime: total ? (ok / total) * 100 : null,
        avg: total ? sum / total : null,
        min: Number.isFinite(min) ? min : null,
        max: Number.isFinite(max) ? max : null,
        last, incidents: related.length,
        incidentMinutes: Math.round(incidentMinutes),
      });
    }
  }
  rows.sort((a, b) => String(a.type).localeCompare(String(b.type)) || String(a.region).localeCompare(String(b.region)) || String(a.label).localeCompare(String(b.label)));
  return { days: span, rows };
}

function uptimeSummary(rows) {
  const map = new Map();
  for (const r of rows) {
    const g = map.get(r.type) || { type: r.type, samples: 0, ok: 0, incidents: 0, targets: 0 };
    g.samples += r.samples;
    g.ok += r.ok;
    g.incidents += r.incidents;
    g.targets += 1;
    map.set(r.type, g);
  }
  return [...map.values()].map((g) => ({ ...g, uptime: g.samples ? (g.ok / g.samples) * 100 : null }))
    .sort((a, b) => String(a.type).localeCompare(String(b.type)));
}

function csvCell(v) {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

// ---- Health check: disk, memori, SSL, backup, service, HTTP/TCP kustom ----
let healthSnapshot = { at: 0, checks: [] };
function execServiceState(name) {
  return new Promise((resolve) => {
    execFile('systemctl', ['is-active', name], { timeout: 6000 }, (err, stdout) => {
      const state = String(stdout || '').trim() || (err ? 'unknown' : 'inactive');
      resolve({ name, state, active: state === 'active' });
    });
  });
}

function sslDaysLeft(host) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (!done) { done = true; try { socket.destroy(); } catch (e) {} resolve(v); } };
    const socket = tls.connect({ host, port: 443, servername: host, rejectUnauthorized: true }, () => {
      try {
        const cert = socket.getPeerCertificate();
        const end = cert && cert.valid_to ? Date.parse(cert.valid_to) : 0;
        finish(end ? Math.round((end - Date.now()) / 86400000) : null);
      } catch (e) { finish(null); }
    });
    socket.setTimeout(8000, () => finish(null));
    socket.on('error', () => finish(null));
  });
}

function tcpLatency(host, port) {
  return new Promise((resolve) => {
    const started = Date.now();
    const s = net.connect({ host, port: Number(port) }, () => { const ms = Date.now() - started; s.destroy(); resolve(ms); });
    s.setTimeout(5000, () => { s.destroy(); resolve(null); });
    s.on('error', () => resolve(null));
  });
}

async function runHealthChecks() {
  const cfg = appSettings.monitor.healthChecks || {};
  if (!cfg.enabled) { healthSnapshot = { at: Date.now(), checks: [], disabled: true }; return; }
  const checks = [];
  const add = (key, label, bad, value, unit, detail) => {
    checks.push({ key, label, status: bad ? 'alert' : 'ok', value, unit, detail: detail || '' });
    setLastValue('health:' + key, bad ? 0 : 1, { label, unit: '', threshold: 1, region: cfg.region || '' });
    recordMetric('health', key, bad ? 0 : 1, { label, unit: '', threshold: 1, region: cfg.region || '' });
    evaluateAlert(
      'health:' + key, bad,
      `OK. ${label} sudah normal${detail ? ' (' + detail + ')' : ''}.`,
      `PERINGATAN. ${label}: ${detail || (value + (unit || ''))}.`,
      { category: 'Kesehatan layanan', title: label, target: key, region: cfg.region || '', severity: 'critical', value, unit }
    ).catch((e) => console.error('Health alert:', e.message));
  };

  // Disk root
  try {
    const st = await fs.promises.statfs('/');
    const used = st.blocks ? ((st.blocks - st.bfree) / st.blocks) * 100 : 0;
    const max = Number(cfg.diskMaxPercent) || 85;
    add('disk', 'Disk server', used >= max, Math.round(used * 10) / 10, '%', `pemakaian ${used.toFixed(1)}% (ambang ${max}%)`);
  } catch (e) { /* statfs tidak tersedia */ }

  // Memori host
  try {
    const used = ((os.totalmem() - os.freemem()) / os.totalmem()) * 100;
    const max = Number(cfg.memMaxPercent) || 90;
    add('memory', 'Memori server', used >= max, Math.round(used * 10) / 10, '%', `pemakaian ${used.toFixed(1)}% (ambang ${max}%)`);
  } catch (e) { /* abaikan */ }

  // Backup terakhir
  if (cfg.backupDir) {
    try {
      const files = fs.readdirSync(cfg.backupDir).map((f) => path.join(cfg.backupDir, f)).filter((f) => {
        try { return fs.statSync(f).isFile(); } catch (e) { return false; }
      });
      let latest = 0;
      for (const f of files) { try { const m = fs.statSync(f).mtimeMs; if (m > latest) latest = m; } catch (e) {} }
      const hours = latest ? (Date.now() - latest) / 3600000 : Infinity;
      const max = Number(cfg.backupMaxHours) || 30;
      add('backup', 'Backup otomatis', !latest || hours > max, latest ? Math.round(hours * 10) / 10 : null, 'jam', latest ? `backup terakhir ${hours.toFixed(1)} jam lalu` : 'belum ada arsip backup');
    } catch (e) { add('backup', 'Backup otomatis', true, null, 'jam', 'folder backup tidak terbaca'); }
  }

  // SSL domain panel
  if (cfg.sslHost) {
    const left = await sslDaysLeft(cfg.sslHost);
    if (left !== null) {
      const warn = Number(cfg.sslWarnDays) || 14;
      add('ssl', 'Sertifikat SSL', left <= warn, left, 'hari', `sisa ${left} hari untuk ${cfg.sslHost}`);
    }
  }

  // Service systemd
  for (const name of (cfg.services || [])) {
    if (!name) continue;
    const s = await execServiceState(name);
    add('service:' + name, 'Service ' + name, !s.active, s.state, '', `status ${s.state}`);
  }

  // HTTP kustom
  for (const h of (cfg.http || [])) {
    if (!h.url) continue;
    try {
      const res = await fetch(h.url, { signal: AbortSignal.timeout(6000) });
      const bad = res.status >= 500;
      add('http:' + (h.label || h.url), h.label || h.url, bad, res.status, '', `HTTP ${res.status}`);
    } catch (e) {
      add('http:' + (h.label || h.url), h.label || h.url, true, null, '', e.message);
    }
  }

  // TCP kustom
  for (const t of (cfg.tcp || [])) {
    if (!t.host || !t.port) continue;
    const ms = await tcpLatency(t.host, t.port);
    add('tcp:' + (t.label || (t.host + ':' + t.port)), t.label || (t.host + ':' + t.port), ms === null, ms, 'ms', ms === null ? 'tidak bisa terhubung' : `respons ${ms} ms`);
  }

  healthSnapshot = { at: Date.now(), checks, disabled: false };
}

// Backfill rollup dari riwayat 7 hari yang sudah ada, supaya SLA langsung terisi setelah update.
function backfillUptime() {
  try {
    for (const [type, bucket] of Object.entries(metricsHistory.series || {})) {
      for (const [key, item] of Object.entries(bucket || {})) {
        if (item.threshold === null || item.threshold === undefined) continue;
        for (const p of item.points || []) {
          const ts = p[0], num = p[1];
          const day = localDayKey(ts);
          const b = uptimeDaily.series[type] || (uptimeDaily.series[type] = {});
          const it = b[key] || (b[key] = { label: item.label || key, region: item.region || '', unit: item.unit || '', threshold: item.threshold, days: {} });
          const d = it.days[day] || (it.days[day] = { ok: 0, total: 0, sum: 0, min: num, max: num, last: num });
          d.total += 1; d.sum += num; d.last = num;
          if (num < d.min) d.min = num;
          if (num > d.max) d.max = num;
          if (valueIsOk(type, key, num, item.threshold)) d.ok += 1;
        }
      }
    }
    saveUptimeSoon();
  } catch (e) { console.error('Backfill uptime gagal:', e.message); }
}

// ---- Riwayat metrik (dipakai grafik 7 hari) ----
const metricsHistory = readJsonFile(METRICS_PATH, { updatedAt: 0, series: {} });
if (!metricsHistory.series) metricsHistory.series = {};

let historySaveTimer = null;
function saveHistorySoon() {
  if (historySaveTimer) return;
  historySaveTimer = setTimeout(() => {
    historySaveTimer = null;
    metricsHistory.updatedAt = Date.now();
    writeJsonAtomic(METRICS_PATH, metricsHistory);
  }, 4000);
  if (historySaveTimer.unref) historySaveTimer.unref();
}

function recordMetric(type, key, value, meta) {
  const num = Number(value);
  if (value === null || value === undefined || Number.isNaN(num)) return;
  const ts = Date.now();
  const bucket = metricsHistory.series[type] || (metricsHistory.series[type] = {});
  const item = bucket[key] || (bucket[key] = { label: key, unit: '', threshold: null, points: [] });
  if (meta) {
    if (meta.label !== undefined) item.label = meta.label;
    if (meta.unit !== undefined) item.unit = meta.unit;
    if (meta.threshold !== undefined) item.threshold = meta.threshold;
    if (meta.serial !== undefined) item.serial = meta.serial;
    if (meta.region !== undefined) item.region = meta.region;
  }
  const last = item.points[item.points.length - 1];
  if (last && ts - last[0] < HISTORY_MIN_GAP_MS) return;
  item.points.push([ts, num]);
  const cutoff = ts - HISTORY_RETENTION_MS;
  while (item.points.length && item.points[0][0] < cutoff) item.points.shift();
  if (item.points.length > 5000) item.points.splice(0, item.points.length - 5000);
  recordDailyUptime(type, key, num, { label: item.label, unit: item.unit, threshold: item.threshold, region: item.region });
  saveHistorySoon();
}

// Nilai terakhir per alarm (untuk status publik & laporan, tidak perlu persisten)
const lastValues = new Map(); // key -> { value, threshold, label, unit, serial, region, at }
function setLastValue(key, value, meta) {
  lastValues.set(key, { value, at: Date.now(), ...(meta || {}) });
}

// ---- Status alarm persisten (biar tidak kirim alert dobel setelah restart) ----
let alertStates = new Map();
try {
  const raw = readJsonFile(ALERT_STATE_PATH, {});
  const cutoff = Date.now() - HISTORY_RETENTION_MS;
  for (const [k, v] of Object.entries(raw || {})) {
    if (v && typeof v === 'object' && (v.status === 'alert' || v.status === 'ok')) {
      if (!v.lastNotifiedAt || v.lastNotifiedAt >= cutoff) alertStates.set(k, v);
    }
  }
} catch (e) {
  console.error('Muat alert-state gagal:', e.message);
}

let alertSaveTimer = null;
function saveAlertStatesSoon() {
  if (alertSaveTimer) return;
  alertSaveTimer = setTimeout(() => {
    alertSaveTimer = null;
    const obj = {};
    for (const [k, v] of alertStates) obj[k] = v;
    writeJsonAtomic(ALERT_STATE_PATH, obj);
  }, 1500);
  if (alertSaveTimer.unref) alertSaveTimer.unref();
}

// ---- Maintenance window ----
function maintenanceState() {
  const m = (appSettings.monitor && appSettings.monitor.maintenance) || {};
  const untilMs = m.until ? Date.parse(m.until) : 0;
  const active = !!m.enabled && (!untilMs || Date.now() < untilMs);
  return { enabled: !!m.enabled, until: m.until || null, untilMs, note: m.note || '', active };
}
function isMaintenanceActive() {
  return maintenanceState().active;
}

// ---- Status ringkas (dipakai halaman status publik & laporan harian) ----
let monitorLastRun = { at: 0, durationMs: 0 };

function alertRegion(key, st) {
  return (st && st.region) || (lastValues.get(key) && lastValues.get(key).region) || '';
}

function countAlerts(prefix, user, regionFilter) {
  let ok = 0;
  let alert = 0;
  const q = String(regionFilter || '').trim().toLowerCase();
  for (const [k, v] of alertStates) {
    if (!k.startsWith(prefix)) continue;
    const rg = alertRegion(k, v);
    if (!monitorRegionAllowed(user, rg)) continue;
    if (q && String(rg || '').toLowerCase() !== q) continue;
    if (v.status === 'alert') alert += 1;
    else ok += 1;
  }
  return { ok, alert, total: ok + alert };
}

function publicTargetLabel(label, index) {
  const s = String(label || '').trim();
  if (!s) return `Target ${index + 1}`;
  const looksIp = /\b\d{1,3}(?:\.\d{1,3}){3}\b/.test(s)
    || (/^[0-9a-f:]+$/i.test(s) && s.includes(':'));
  return looksIp ? `Target ${index + 1}` : s;
}

function regionSummaries(user, regionFilter, isPublic) {
  const q = String(regionFilter || '').trim().toLowerCase();
  const map = new Map();
  for (const [k, v] of alertStates) {
    const rg = alertRegion(k, v) || '';
    if (!monitorRegionAllowed(user, rg)) continue;
    if (q && String(rg).toLowerCase() !== q) continue;
    const key = rg || '__global__';
    const g = map.get(key) || { region: rg, total: 0, alert: 0 };
    g.total += 1;
    if (v.status === 'alert') g.alert += 1;
    map.set(key, g);
  }
  const rows = [...map.values()].sort((a, b) => (a.region || '').localeCompare(b.region || '', 'id'));
  if (!rows.length) return [];
  return rows.map((g, i) => ({
    region: isPublic ? '' : (g.region || 'Global'),
    label: isPublic ? ('Wilayah ' + (i + 1)) : (g.region || 'Global'),
    total: g.total,
    alert: g.alert,
    ok: Math.max(0, g.total - g.alert),
    status: g.alert ? 'degraded' : 'ok',
  }));
}

function buildStatusSnapshot(opts) {
  opts = opts || {};
  const isPublic = !!opts.public;
  const user = opts.user || null;
  const regionFilter = opts.region || '';
  const maint = maintenanceState();
  const ping = countAlerts('ping:', user, regionFilter);
  const ont = countAlerts('ont:', user, regionFilter);
  const sfp = countAlerts('sfp:', user, regionFilter);
  const health = countAlerts('health:', user, regionFilter);
  const pppoe = alertStates.get('pppoe-aggregate') || { status: 'ok' };
  const pppoeValue = lastValues.get('pppoe-aggregate');

  const targets = [];
  const seenPing = new Set();
  const q = String(regionFilter || '').trim().toLowerCase();
  for (const t of (appSettings.monitor.pingTargets || [])) {
    const rg = t.region || '';
    if (!monitorRegionAllowed(user, rg)) continue;
    if (q && String(rg).toLowerCase() !== q) continue;
    const k = `ping:${t.address}`;
    const v = lastValues.get(k);
    const st = alertStates.get(k);
    seenPing.add(k);
    targets.push({
      label: (v && v.label) || t.label || t.address,
      region: rg,
      loss: v ? v.value : null,
      latency: (lastValues.get(`pinglat:${t.address}`) || {}).value ?? null,
      jitter: (lastValues.get(`pingjit:${t.address}`) || {}).value ?? null,
      threshold: t.lossThresholdPercent ?? (v ? v.threshold : null),
      status: st && st.status === 'alert' ? 'alert' : 'ok',
    });
  }
  for (const [k, v] of lastValues) {
    if (!k.startsWith('ping:') || seenPing.has(k)) continue;
    const rg = v.region || '';
    if (!monitorRegionAllowed(user, rg)) continue;
    if (q && String(rg).toLowerCase() !== q) continue;
    const st = alertStates.get(k);
    targets.push({
      label: v.label || k.slice(5),
      region: rg,
      loss: v.value,
      latency: (lastValues.get('pinglat:' + k.slice(5)) || {}).value ?? null,
      jitter: (lastValues.get('pingjit:' + k.slice(5)) || {}).value ?? null,
      threshold: v.threshold,
      status: st && st.status === 'alert' ? 'alert' : 'ok',
    });
  }
  targets.sort((a, b) => (b.status === 'alert') - (a.status === 'alert'));
  if (isPublic) targets.forEach((t, i) => { t.label = publicTargetLabel(t.label, i); delete t.region; });

  let overall = 'ok';
  if (maint.active) overall = 'maintenance';
  else if (ping.alert || ont.alert || sfp.alert || health.alert || pppoe.status === 'alert') overall = 'degraded';

  const healthChecks = (healthSnapshot.checks || []).filter((c) => monitorRegionAllowed(user, c.region));
  const recentIncidents = incidents
    .filter((i) => monitorRegionAllowed(user, i.region))
    .filter((i) => !q || String(i.region || '').toLowerCase() === q)
    .slice(0, isPublic ? 10 : 25)
    .map((i) => serializeIncident(i, { public: isPublic }));
  const uptime = uptimeRows(30, user, regionFilter);
  const allRows = uptime.rows;
  const summary = uptimeSummary(allRows);
  const incSummary = incidentSummary(user, regionFilter);

  return {
    ok: true,
    updatedAt: monitorLastRun.at ? new Date(monitorLastRun.at).toISOString() : null,
    overall,
    maintenance: isPublic ? { ...maint, note: '' } : maint,
    regions: regionSummaries(user, regionFilter, isPublic),
    incidents: recentIncidents,
    incidentSummary: isPublic ? { open: incSummary.open + incSummary.ack, resolved24h: incSummary.resolved24h } : incSummary,
    uptime30d: isPublic ? summary.map((s) => ({ type: s.type, uptime: s.uptime, targets: s.targets, incidents: s.incidents })) : summary,
    health: isPublic
      ? { total: healthChecks.length, ok: healthChecks.filter((c) => c.status === 'ok').length, alert: healthChecks.filter((c) => c.status === 'alert').length }
      : { at: healthSnapshot.at, checks: healthChecks, total: healthChecks.length, ok: healthChecks.filter((c) => c.status === 'ok').length, alert: healthChecks.filter((c) => c.status === 'alert').length },
    monitor: {
      intervalSec: appSettings.monitor.intervalSec || 60,
      lastRunAt: monitorLastRun.at ? new Date(monitorLastRun.at).toISOString() : null,
      durationMs: monitorLastRun.durationMs || 0,
      ping: { ...ping, targets: targets.slice(0, isPublic ? 20 : 200) },
      ont,
      sfp,
      health,
      pppoe: { status: pppoe.status || 'ok', value: pppoeValue ? pppoeValue.value : null },
    },
  };
}

function buildDailyReport(opts) {
  opts = opts || {};
  const snap = buildStatusSnapshot({ user: opts.user || null, region: opts.region || '' });
  const stamp = new Date().toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' });
  const lines = [];
  const noData = (snap.monitor.ping.total + snap.monitor.ont.total + snap.monitor.sfp.total + snap.monitor.health.total) === 0
    && snap.monitor.pppoe.value === null;
  const statusText = snap.maintenance.active
    ? 'MAINTENANCE'
    : (noData ? 'BELUM ADA PEMANTAUAN' : String(snap.overall).toUpperCase());
  lines.push(`📊 Laporan ${opts.label || 'Monitoring'} Pulse`);
  lines.push(stamp + ' WIB');
  lines.push(`Status: ${statusText}`);
  if (opts.region) lines.push(`Wilayah: ${opts.region}`);
  lines.push('');
  lines.push(`Ping upstream : ${snap.monitor.ping.ok} normal / ${snap.monitor.ping.alert} gangguan`);
  lines.push(`Redaman ONT   : ${snap.monitor.ont.ok} normal / ${snap.monitor.ont.alert} tinggi`);
  lines.push(`Redaman SFP   : ${snap.monitor.sfp.ok} normal / ${snap.monitor.sfp.alert} gangguan`);
  lines.push(`Health layanan: ${snap.health.ok} normal / ${snap.health.alert} gangguan`);
  lines.push(`PPPoE agregat : ${snap.monitor.pppoe.value === null ? 'belum ada data' : snap.monitor.pppoe.value + '% client bermasalah'}`);
  if (snap.maintenance.active) {
    lines.push(`Maintenance   : aktif sampai ${snap.maintenance.until || 'tanpa batas'}${snap.maintenance.note ? ' (' + snap.maintenance.note + ')' : ''}`);
  }
  lines.push('');
  lines.push(`Insiden: ${snap.incidentSummary.open} terbuka, ${snap.incidentSummary.ack} ditangani, ${snap.incidentSummary.resolved24h} selesai 24 jam, ${snap.incidentSummary.breached} lewat SLA.`);
  if (snap.uptime30d && snap.uptime30d.length) {
    lines.push('');
    lines.push('Uptime 30 hari:');
    for (const u of snap.uptime30d) {
      const cat = u.type === 'ping' ? 'Ping upstream' : u.type === 'ont' ? 'Redaman ONT' : u.type === 'sfp' ? 'Redaman SFP' : u.type === 'pppoe' ? 'PPPoE' : u.type;
      lines.push(`- ${cat} : ${u.uptime === null ? '-' : u.uptime.toFixed(2) + '%'} (${u.targets} target, ${u.incidents} insiden)`);
    }
  }
  const active = [...alertStates.entries()].filter(([k, v]) => {
    if (v.status !== 'alert') return false;
    return monitorRegionAllowed(opts.user || null, alertRegion(k, v));
  });
  lines.push('');
  if (active.length) {
    lines.push(`Alarm aktif (${active.length}):`);
    for (const [k] of active.slice(0, 12)) {
      const v = lastValues.get(k);
      lines.push(`- ${v && v.label ? v.label : k}${v && v.value !== undefined ? ` (${v.value}${v.unit || ''})` : ''}`);
    }
    if (active.length > 12) lines.push(`- ... dan ${active.length - 12} alarm lain`);
  } else {
    lines.push('Tidak ada alarm aktif.');
  }
  if (snap.regions && snap.regions.length > 1) {
    lines.push('');
    lines.push('Ringkasan wilayah:');
    for (const r of snap.regions) lines.push(`- ${r.label}: ${r.ok} normal / ${r.alert} gangguan`);
  }
  return lines.join('\n');
}

// ---- Laporan harian terjadwal (jam lokal, default WIB / UTC+7) ----
let reportState = readJsonFile(REPORT_STATE_PATH, { lastDate: '' });
function saveReportState() {
  writeJsonAtomic(REPORT_STATE_PATH, reportState);
}

let reportTimer = null;
function regionHasNotify(region) {
  if (typeof hooks.regionNotify !== 'function') return false;
  try {
    const n = hooks.regionNotify(region);
    const wa = n && n.wa;
    const tg = n && n.telegram;
    return !!((wa && wa.enabled && wa.apiUrl && wa.target) || (tg && tg.enabled && tg.botToken && tg.chatId));
  } catch (e) { return false; }
}
function checkDailyReport() {
  const r = (appSettings.monitor && appSettings.monitor.report) || {};
  if (!r.enabled) return;
  const offset = Number(r.tzOffsetMinutes === undefined ? 420 : r.tzOffsetMinutes);
  const local = new Date(Date.now() + offset * 60000);
  const dateKey = local.toISOString().slice(0, 10);
  const hour = local.getUTCHours();
  const minute = local.getUTCMinutes();
  if (hour !== (r.hour === undefined ? 8 : Number(r.hour))) return;
  if (minute !== (r.minute === undefined ? 0 : Number(r.minute))) return;
  const freq = r.frequency || 'daily';
  if (freq === 'weekly' && local.getUTCDay() !== Number(r.weekday === undefined ? 1 : r.weekday)) return;
  if (freq === 'monthly' && local.getUTCDate() !== Number(r.monthday === undefined ? 1 : r.monthday)) return;
  const stateKey = freq + ':' + dateKey;
  if (reportState.lastDate === stateKey) return;
  reportState.lastDate = stateKey;
  saveReportState();
  const label = freq === 'weekly' ? 'Mingguan' : freq === 'monthly' ? 'Bulanan' : 'Harian';
  broadcastAlert(buildDailyReport({ label }), '').catch((e) => console.error('Laporan terjadwal gagal:', e.message));
  // Laporan per wilayah hanya dikirim bila kanal wilayah itu memang aktif,
  // supaya tidak jatuh ke kanal global dan menghasilkan pesan ganda.
  if (r.includeRegions !== false) {
    for (const reg of knownRegions()) {
      if (!regionHasNotify(reg)) continue;
      broadcastAlert(buildDailyReport({ label, region: reg }), reg)
        .catch((e) => console.error(`Laporan wilayah ${reg} gagal:`, e.message));
    }
  }
}

// ---- Pengirim notifikasi (fungsi "raw" akan throw kalau gagal, dipakai juga oleh endpoint test) ----

async function telegramSendRaw(cfg, text) {
  if (!cfg || !cfg.botToken || !cfg.chatId) {
    throw new Error('Bot Token / Chat ID Telegram belum diisi.');
  }
  const url = `https://api.telegram.org/bot${cfg.botToken}/sendMessage`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: cfg.chatId, text }),
    signal: AbortSignal.timeout(10000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) {
    throw new Error(data.description || `Telegram API merespon status ${res.status}`);
  }
  return data;
}

async function waSendRaw(cfg, text) {
  if (!cfg || !cfg.apiUrl || !cfg.target) {
    throw new Error('API URL / target WhatsApp belum diisi.');
  }
  const headers = {};
  if (cfg.apiKey) {
    headers[cfg.authHeader || 'Authorization'] = (cfg.authPrefix || '') + cfg.apiKey;
  }
  const payload = {
    [cfg.targetField || 'target']: cfg.target,
    [cfg.messageField || 'message']: text,
  };
  let body;
  if (cfg.contentType === 'form') {
    body = new URLSearchParams(payload).toString();
    headers['Content-Type'] = 'application/x-www-form-urlencoded';
  } else {
    body = JSON.stringify(payload);
    headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(cfg.apiUrl, { method: 'POST', headers, body, signal: AbortSignal.timeout(10000) });
  const respText = await res.text();
  if (!res.ok) {
    throw new Error(respText || `WA Gateway merespon status ${res.status}`);
  }
  return respText;
}

async function broadcastAlert(text, region) {
  let wa = appSettings.notifications.wa;
  let tg = appSettings.notifications.telegram;
  // Notifikasi per wilayah: pakai WA/Telegram wilayah bila sudah diaktifkan,
  // kalau belum ada/Nonaktif tetap jatuh ke kanal global.
  if (region && typeof hooks.regionNotify === 'function') {
    try {
      const r = hooks.regionNotify(region);
      if (r && r.wa && r.wa.enabled && r.wa.apiUrl && r.wa.target) wa = r.wa;
      if (r && r.telegram && r.telegram.enabled && r.telegram.botToken && r.telegram.chatId) tg = r.telegram;
    } catch (e) { /* pakai global */ }
  }
  if (wa.enabled) {
    try { await waSendRaw(wa, text); } catch (e) { console.error('Gagal kirim notifikasi WhatsApp:', e.message); }
  }
  if (tg.enabled) {
    try { await telegramSendRaw(tg, text); } catch (e) { console.error('Gagal kirim notifikasi Telegram:', e.message); }
  }
}

// ---- Koneksi MikroTik & ACS khusus untuk background monitor (independen dari sesi login browser) ----

let monitorMikrotikConn = null;
async function getMonitorMikrotikConnection() {
  const creds = appSettings.monitor.mikrotik;
  if (!creds.host || !creds.user) return null;
  if (monitorMikrotikConn && monitorMikrotikConn.connected) return monitorMikrotikConn;

  const c = new RouterOSAPI({
    host: creds.host,
    user: creds.user,
    password: creds.password,
    port: creds.port || 8728,
    tls: creds.ssl ? {} : undefined,
    timeout: 10,
  });
  await c.connect();
  monitorMikrotikConn = c;
  c.on('close', () => { monitorMikrotikConn = null; });
  c.on('error', () => { monitorMikrotikConn = null; });
  return monitorMikrotikConn;
}

// ---- State alarm (persisten) supaya notifikasi tidak spam & tidak dobel setelah restart ----

async function evaluateAlert(key, isBad, okMessage, badMessage, meta) {
  meta = meta || {};
  const prev = alertStates.get(key) || { status: 'ok', lastNotifiedAt: 0 };
  const now = Date.now();
  const repeatMs = (appSettings.monitor.alertRepeatMinutes || 0) * 60000;
  const maint = isMaintenanceActive();
  const region = meta.region || prev.region || '';
  const base = {
    region,
    category: meta.category || prev.category || monitorCategory(key),
    title: meta.title || prev.title || '',
    target: meta.target || prev.target || '',
    severity: meta.severity || prev.severity || 'warning',
  };
  const inc = touchIncident(key, isBad, { ...base, value: meta.value, unit: meta.unit });

  if (isBad) {
    // Saat maintenance: catat status, tapi jangan kirim notifikasi.
    if (maint) {
      alertStates.set(key, { status: 'alert', lastNotifiedAt: prev.lastNotifiedAt || 0, suppressed: true, ...base });
      saveAlertStatesSoon();
      return;
    }
    const shouldNotify = prev.status !== 'alert' || prev.suppressed
      || (repeatMs > 0 && now - prev.lastNotifiedAt >= repeatMs);
    if (shouldNotify) {
      await broadcastAlert(badMessage, region);
      if (inc) inc.notifications = (inc.notifications || 0) + 1;
      alertStates.set(key, { status: 'alert', lastNotifiedAt: now, ...base });
    } else {
      alertStates.set(key, { status: 'alert', lastNotifiedAt: prev.lastNotifiedAt, ...base });
    }
    saveAlertStatesSoon();
  } else {
    // Jangan kirim "sudah normal" untuk alarm yang notifikasinya disenyapkan maintenance.
    if (!maint && prev.status === 'alert' && !prev.suppressed) {
      await broadcastAlert(okMessage, region);
    }
    alertStates.set(key, { status: 'ok', lastNotifiedAt: 0, ...base });
    saveAlertStatesSoon();
  }
}

// ---- Cek 1: Ping timeout / packet loss tinggi ----

async function checkPingTargets() {
  const targets = appSettings.monitor.pingTargets || [];
  if (!targets.length) return;
  let conn;
  try {
    conn = await getMonitorMikrotikConnection();
  } catch (e) {
    console.error('Monitor: gagal konek MikroTik untuk cek ping:', e.message);
    return;
  }
  if (!conn) return;

  for (const t of targets) {
    if (!t.address) continue;
    try {
      const count = t.count || 5;
      const rows = await conn.write('/ping', [`=address=${t.address}`, `=count=${count}`]);
      const last = rows[rows.length - 1] || {};
      const loss = parseFloat(last['packet-loss'] ?? '0') || 0;
      const threshold = t.lossThresholdPercent ?? 50;
      const label = t.label || t.address;
      const region = t.region || '';
      const avg = parseFloat(last['avg-rtt'] ?? last.time ?? '');
      const jitter = parseFloat(last.jitter ?? '');
      setLastValue(`ping:${t.address}`, loss, { label, threshold, unit: '%', region });
      recordMetric('ping', t.address, loss, { label, unit: '%', threshold, region });
      if (Number.isFinite(avg)) {
        setLastValue(`pinglat:${t.address}`, avg, { label, threshold: null, unit: 'ms', region });
        recordMetric('pinglat', t.address, avg, { label, unit: 'ms', threshold: null, region });
      }
      if (Number.isFinite(jitter)) {
        setLastValue(`pingjit:${t.address}`, jitter, { label, threshold: null, unit: 'ms', region });
        recordMetric('pingjit', t.address, jitter, { label, unit: 'ms', threshold: null, region });
      }
      await evaluateAlert(
        `ping:${t.address}`,
        loss >= threshold,
        `✅ ${label} (${t.address}) sudah normal lagi (packet loss ${loss}%).`,
        `🔴 ${label} (${t.address}) packet loss tinggi: ${loss}% dari ${count} ping (ambang: ${threshold}%).`,
        { category: 'Ping upstream', title: `Ping ${label}`, target: t.address, region, severity: loss >= 100 ? 'critical' : 'warning', value: loss, unit: '%' }
      );
    } catch (e) {
      console.error(`Monitor: cek ping ${t.address} gagal:`, e.message);
    }
  }
}

// ---- Utilitas: jalankan fungsi async atas banyak item dengan batas konkurensi ----
async function mapWithConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let idx = 0;
  async function worker() {
    while (idx < items.length) {
      const current = idx++;
      results[current] = await fn(items[current], current);
    }
  }
  const workerCount = Math.max(1, Math.min(limit, items.length));
  await Promise.all(Array.from({ length: workerCount }, worker));
  return results;
}

// ---- Cek 1b: Ping ke semua client PPPoE yang sedang aktif (dinamis, alamat ambil real-time) ----
// Kalau banyak client timeout BERSAMAAN dalam satu siklus cek, itu biasanya menandakan
// satu jalur/perangkat bersama yang bermasalah (bukan client satu-satu) - jadi dikirim SATU
// notifikasi agregat, dan notifikasi per-client individual disenyapkan sementara supaya
// tidak mengirim ratusan notifikasi sekaligus saat terjadi outage besar.
async function checkPppoeClientPing() {
  const cfg = appSettings.monitor.pppoePing;
  if (!cfg || !cfg.enabled) return;

  let conn;
  try {
    conn = await getMonitorMikrotikConnection();
  } catch (e) {
    console.error('Monitor: gagal konek MikroTik untuk cek ping client PPPoE:', e.message);
    return;
  }
  if (!conn) return;

  let activeSessions;
  try {
    activeSessions = await conn.write('/ppp/active/print');
  } catch (e) {
    console.error('Monitor: gagal ambil daftar PPPoE aktif untuk cek ping:', e.message);
    return;
  }

  const clients = activeSessions.filter((s) => s.address).map((s) => ({ name: s.name, address: s.address }));
  if (!clients.length) return;

  const count = cfg.count || 3;
  const results = await mapWithConcurrency(clients, 15, async (c) => {
    try {
      const rows = await conn.write('/ping', [`=address=${c.address}`, `=count=${count}`]);
      const last = rows[rows.length - 1] || {};
      const loss = parseFloat(last['packet-loss'] ?? '0') || 0;
      return { ...c, loss };
    } catch (e) {
      return { ...c, loss: null }; // gagal ping, jangan dianggap "bermasalah" untuk hindari false positive
    }
  });

  const valid = results.filter((r) => r.loss !== null);
  const perClientThreshold = cfg.lossThresholdPercent ?? 50;
  const problematic = valid.filter((r) => r.loss >= perClientThreshold);
  const totalActive = valid.length;
  const percentProblematic = totalActive ? (problematic.length / totalActive) * 100 : 0;
  const aggMin = cfg.aggregateMinClients ?? 5;
  const aggThreshold = cfg.aggregateThresholdPercent ?? 30;
  const isAggregate = totalActive >= aggMin && problematic.length >= aggMin && percentProblematic >= aggThreshold;

  if (totalActive > 0) {
    setLastValue('pppoe-aggregate', percentProblematic, { label: 'Client PPPoE bermasalah', threshold: aggThreshold, unit: '%' });
    recordMetric('pppoe', 'aggregate', percentProblematic, { label: 'Client PPPoE bermasalah', unit: '%', threshold: aggThreshold });
    recordMetric('pppoe', 'active', totalActive, { label: 'Client PPPoE aktif', unit: '', threshold: null });
  }

  await evaluateAlert(
    'pppoe-aggregate',
    isAggregate,
    `✅ Gangguan jalur bersama PPPoE sudah normal lagi.`,
    `🔴 Kemungkinan gangguan jalur/perangkat bersama: ${problematic.length} dari ${totalActive} client PPPoE (${percentProblematic.toFixed(0)}%) mengalami packet loss tinggi secara bersamaan.`,
    { category: 'PPPoE', title: 'PPPoE agregat', target: 'pppoe-aggregate', region: '', severity: 'critical', value: Math.round(percentProblematic * 10) / 10, unit: '%' }
  );

  const now = Date.now();
  for (const r of valid) {
    const key = `pppclient:${r.name}`;
    const region = (typeof hooks.pppoeRegion === 'function' && hooks.pppoeRegion(r.name)) || '';
    if (isAggregate) {
      // Senyapkan notifikasi individual selama dianggap gangguan bersama -
      // cukup catat statusnya tanpa kirim notifikasi terpisah per client.
      const prev = alertStates.get(key) || { status: 'ok', lastNotifiedAt: 0 };
      if (r.loss >= perClientThreshold) {
        alertStates.set(key, { status: 'alert', lastNotifiedAt: prev.status === 'alert' ? prev.lastNotifiedAt : now, region, category: 'PPPoE', title: `PPPoE ${r.name}`, target: r.address });
      } else if (prev.status === 'alert') {
        alertStates.set(key, { status: 'ok', lastNotifiedAt: 0, region, category: 'PPPoE', title: `PPPoE ${r.name}`, target: r.address });
      }
      continue;
    }
    await evaluateAlert(
      key,
      r.loss >= perClientThreshold,
      `✅ Client PPPoE ${r.name} (${r.address}) koneksinya sudah normal lagi.`,
      `🔴 Client PPPoE ${r.name} (${r.address}) packet loss tinggi: ${r.loss}% dari ${count} ping (kemungkinan jalur/ONT bermasalah).`,
      { category: 'PPPoE', title: `PPPoE ${r.name}`, target: r.address, region, severity: r.loss >= 100 ? 'critical' : 'warning', value: r.loss, unit: '%' }
    );
  }
}

// ---- Cek 2: Redaman SFP di MikroTik naik (RX power turun) ----

function extractSfpField(row, re) {
  for (const [k, v] of Object.entries(row)) {
    if (re.test(k)) {
      const num = parseFloat(String(v).replace(/[^\d.-]/g, ''));
      if (!isNaN(num)) return num;
    }
  }
  return null;
}

function extractSfpRxPower(row) {
  return extractSfpField(row, /sfp.*rx.*power/i);
}



async function checkSfpInterfaces() {
  const ifaces = appSettings.monitor.sfpInterfaces || [];
  if (!ifaces.length) return;
  let conn;
  try {
    conn = await getMonitorMikrotikConnection();
  } catch (e) {
    console.error('Monitor: gagal konek MikroTik untuk cek SFP:', e.message);
    return;
  }
  if (!conn) return;

  for (const it of ifaces) {
    if (!it.name) continue;
    try {
      const rows = await conn.write('/interface/ethernet/monitor', [`=numbers=${it.name}`, '=once=']);
      const row = rows[0] || {};
      const rx = extractSfpRxPower(row);
      if (rx === null) continue; // parameter tidak ketemu di device ini, lewati diam-diam
      const label = it.label || it.name;
      const threshold = it.thresholdDbm ?? -25;
      const region = it.region || '';
      setLastValue(`sfp:${it.name}`, rx, { label, threshold, unit: 'dBm', region });
      recordMetric('sfp', it.name, rx, { label, unit: 'dBm', threshold, region });
      await evaluateAlert(
        `sfp:${it.name}`,
        rx <= threshold,
        `✅ Redaman SFP ${label} (${it.name}) sudah normal lagi: ${rx} dBm.`,
        `🔴 Redaman SFP ${label} (${it.name}) tinggi: ${rx} dBm (ambang: ${threshold} dBm).`,
        { category: 'Redaman SFP', title: `SFP ${label}`, target: it.name, region, severity: 'warning', value: rx, unit: 'dBm' }
      );
    } catch (e) {
      console.error(`Monitor: cek SFP ${it.name} gagal:`, e.message);
    }
  }
}

// ---- Cek 3: Redaman ONT pelanggan naik (lewat GenieACS) ----

async function checkOntRedaman() {
  const threshold = appSettings.monitor.ontRedamanThresholdDbm;
  if (threshold === null || threshold === undefined || threshold === '') return;
  if (typeof hooks.acsAllDevices !== 'function') return;

  try {
    // Semua sumber ACS: pengaturan monitor + ACS tiap wilayah + ACS di router tersimpan
    const devices = await hooks.acsAllDevices(appSettings.monitor.acs);
    for (const d of devices) {
      if (d.rxPower === null || d.rxPower === undefined) continue;
      const rx = parseFloat(d.rxPower);
      if (isNaN(rx)) continue;
      const label = d.pppUsername || d.serial;
      const wil = d.region ? ` [${d.region}]` : '';
      setLastValue(`ont:${d.src}:${d.id}`, rx, {
        label, threshold, unit: 'dBm', serial: d.serial, region: d.region || '',
      });
      recordMetric('ont', `${d.src}:${d.id}`, rx, {
        label, unit: 'dBm', threshold, serial: d.serial, region: d.region || '',
      });
      await evaluateAlert(
        `ont:${d.src}:${d.id}`,
        rx <= threshold,
        `✅ Redaman ONT ${label} (${d.serial})${wil} sudah normal lagi: ${rx} dBm.`,
        `🔴 Redaman ONT ${label} (${d.serial})${wil} tinggi: ${rx} dBm (ambang: ${threshold} dBm).`,
        { category: 'Redaman ONT', title: `ONT ${label}`, target: d.serial || d.id, region: d.region || '', severity: 'warning', value: rx, unit: 'dBm' }
      );
    }
  } catch (e) {
    console.error('Monitor: cek redaman ONT gagal:', e.message);
  }
}

// ---- Scheduler ----

let monitorTimer = null;
let healthLastRun = 0;
async function runMonitorChecks() {
  if (global.__pulseLocked && global.__pulseLocked()) return; // lisensi terkunci: alarm berhenti
  const started = Date.now();
  const jobs = [
    checkPingTargets(),
    checkPppoeClientPing(),
    checkSfpInterfaces(),
    checkOntRedaman(),
    sampleConnectionLog(),
  ];
  // Health check layanan inti cukup tiap 5 menit (systemctl/SSL tidak perlu tiap menit).
  if (Date.now() - healthLastRun > 5 * 60000) {
    healthLastRun = Date.now();
    jobs.push(runHealthChecks());
  }
  await Promise.allSettled(jobs);
  monitorLastRun = { at: Date.now(), durationMs: Date.now() - started };
}
function scheduleMonitor() {
  if (monitorTimer) clearInterval(monitorTimer);
  const sec = appSettings.monitor.intervalSec || 60;
  monitorTimer = setInterval(runMonitorChecks, sec * 1000);
  if (reportTimer) clearInterval(reportTimer);
  reportTimer = setInterval(checkDailyReport, 60 * 1000);
  if (reportTimer.unref) reportTimer.unref();
  checkDailyReport(); // jangan lewatkan menit kirim saat baru restart / baru simpan pengaturan
}

// ---- REST endpoints untuk Settings & Test notifikasi ----

app.get('/api/settings', requireGlobalAdmin, (req, res) => {
  res.json({ ok: true, settings: appSettings });
});

app.post('/api/settings', requireGlobalAdmin, (req, res) => {
  try {
    appSettings = mergeSettings(mergeDeep(appSettings, req.body));
    saveSettingsToDisk(appSettings);
    scheduleMonitor();
    try { audit(req, 'Simpan pengaturan monitor', 'Koneksi, target, maintenance, laporan, SLA, health check'); } catch (e) { /* abaikan */ }
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message || String(err) });
  }
});

app.post('/api/notifications/test', requireGlobalAdmin, async (req, res) => {
  const { channel, config } = req.body || {};
  try {
    if (channel === 'wa') {
      await waSendRaw(config, '✅ Test notifikasi WhatsApp dari Pulse berhasil.');
    } else if (channel === 'telegram') {
      await telegramSendRaw(config, '✅ Test notifikasi Telegram dari Pulse berhasil.');
    } else {
      return res.status(400).json({ ok: false, error: 'channel harus "wa" atau "telegram".' });
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message || String(err) });
  }
});

// ---- Riwayat metrik (grafik 7 hari) ----
app.get('/api/history', (req, res) => {
  const type = String(req.query.type || 'ont');
  const bucket = (metricsHistory.series && metricsHistory.series[type]) || {};
  const q = String(req.query.region || '').trim().toLowerCase();
  const allowed = (item) => monitorRegionAllowed(req.user, (item && item.region) || '')
    && (!q || String((item && item.region) || '').toLowerCase() === q);
  if (!req.query.key) {
    const series = Object.entries(bucket).filter(([, item]) => allowed(item)).map(([key, item]) => ({
      key,
      label: item.label || key,
      unit: item.unit || '',
      threshold: item.threshold === undefined ? null : item.threshold,
      serial: item.serial || '',
      region: item.region || '',
      points: item.points.length,
    }));
    series.sort((a, b) => String(a.label).localeCompare(String(b.label)));
    return res.json({ ok: true, type, series });
  }
  const key = String(req.query.key);
  const item = bucket[key];
  if (!item || !allowed(item)) return res.json({ ok: true, type, key, label: key, unit: '', threshold: null, points: [] });
  const hours = Math.max(1, Math.min(168, parseFloat(req.query.hours) || 24));
  const cutoff = Date.now() - hours * 3600 * 1000;
  res.json({
    ok: true, type, key,
    label: item.label || key,
    unit: item.unit || '',
    threshold: item.threshold === undefined ? null : item.threshold,
    serial: item.serial || '',
    region: item.region || '',
    points: item.points.filter((p) => p[0] >= cutoff),
  });
});

// ---- Alarm aktif & status maintenance ----
app.get('/api/alerts', (req, res) => {
  const q = String(req.query.region || '').trim().toLowerCase();
  const alerts = [...alertStates.entries()]
    .filter(([key, v]) => v.status === 'alert'
      && monitorRegionAllowed(req.user, alertRegion(key, v))
      && (!q || String(alertRegion(key, v) || '').toLowerCase() === q))
    .map(([key, v]) => ({
      key,
      status: v.status,
      region: alertRegion(key, v),
      category: v.category || monitorCategory(key),
      title: v.title || '',
      target: v.target || '',
      severity: v.severity || 'warning',
      suppressed: !!v.suppressed,
      lastNotifiedAt: v.lastNotifiedAt || 0,
      ...(lastValues.get(key) || {}),
    }));
  res.json({ ok: true, maintenance: maintenanceState(), alerts, total: alerts.length });
});

// ---- Laporan (pratinjau & kirim manual) ----
app.get('/api/reports/daily/preview', (req, res) => {
  const region = String(req.query.region || '').trim();
  if (region && !monitorRegionAllowed(req.user, region)) return res.status(403).json({ ok: false, error: 'forbidden' });
  const freq = String(req.query.frequency || 'daily');
  const label = freq === 'weekly' ? 'Mingguan' : freq === 'monthly' ? 'Bulanan' : 'Harian';
  res.json({ ok: true, text: buildDailyReport({ user: req.user, region, label }) });
});
app.post('/api/reports/daily/send', requireGlobalAdmin, async (req, res) => {
  try {
    const region = String((req.body && req.body.region) || '').trim();
    await broadcastAlert(buildDailyReport({ region, label: 'Manual' }), region);
    try { audit(req, 'Kirim laporan monitor', region || 'semua wilayah'); } catch (e) { /* abaikan */ }
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message || String(e) });
  }
});

// ---- API panel Monitoring (dipakai halaman /monitor) ----
function monitorVisibleIncident(req, id) {
  return incidents.find((i) => i.id === id && monitorRegionAllowed(req.user, i.region));
}

function sanitizedMonitorSettings(user) {
  const m = appSettings.monitor || {};
  const filterByRegion = (rows) => (Array.isArray(rows) ? rows : []).filter((x) => monitorRegionAllowed(user, x && x.region));
  return {
    intervalSec: m.intervalSec,
    alertRepeatMinutes: m.alertRepeatMinutes,
    pingTargets: filterByRegion(m.pingTargets),
    sfpInterfaces: filterByRegion(m.sfpInterfaces),
    ontRedamanThresholdDbm: m.ontRedamanThresholdDbm,
    pppoePing: m.pppoePing || {},
    maintenance: m.maintenance || {},
    report: m.report || {},
    incidentSla: m.incidentSla || {},
    healthChecks: {
      enabled: !!(m.healthChecks && m.healthChecks.enabled),
      diskMaxPercent: m.healthChecks && m.healthChecks.diskMaxPercent,
      sslWarnDays: m.healthChecks && m.healthChecks.sslWarnDays,
      backupMaxHours: m.healthChecks && m.healthChecks.backupMaxHours,
      services: (m.healthChecks && m.healthChecks.services) || [],
      http: filterByRegion(m.healthChecks && m.healthChecks.http),
      tcp: filterByRegion(m.healthChecks && m.healthChecks.tcp),
    },
  };
}

app.get('/api/monitor/overview', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const region = String(req.query.region || '').trim();
  if (region && !monitorRegionAllowed(req.user, region) && isScoped(req.user)) {
    return res.status(403).json({ ok: false, error: 'forbidden' });
  }
  const snap = buildStatusSnapshot({ user: req.user, region });
  res.json({ ...snap, settings: sanitizedMonitorSettings(req.user) });
});

app.get('/api/monitor/regions', (req, res) => {
  const rows = knownRegions().filter((r) => monitorRegionAllowed(req.user, r));
  res.json({ ok: true, regions: rows, userRegions: (req.user && req.user.regions) || [] });
});

app.get('/api/monitor/settings', (req, res) => {
  res.json({ ok: true, settings: sanitizedMonitorSettings(req.user) });
});

app.post('/api/monitor/settings', requireGlobalAdmin, (req, res) => {
  try {
    const patch = (req.body && req.body.monitor) || req.body || {};
    appSettings.monitor = mergeDeep(appSettings.monitor, patch);
    saveSettingsToDisk(appSettings);
    scheduleMonitor();
    try { audit(req, 'Simpan pengaturan monitor', 'Panel monitoring'); } catch (e) { /* abaikan */ }
    res.json({ ok: true, settings: appSettings.monitor });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message || String(e) });
  }
});

app.get('/api/monitor/incidents', (req, res) => {
  const region = String(req.query.region || '').trim().toLowerCase();
  const status = String(req.query.status || 'active');
  const limit = Math.max(1, Math.min(500, parseInt(req.query.limit, 10) || 100));
  let rows = incidents.filter((i) => monitorRegionAllowed(req.user, i.region)
    && (!region || String(i.region || '').toLowerCase() === region));
  if (status === 'active') rows = rows.filter((i) => i.status !== 'resolved');
  else if (status === 'resolved') rows = rows.filter((i) => i.status === 'resolved');
  else if (status && status !== 'all') rows = rows.filter((i) => i.status === status);
  rows = rows.slice(0, limit).map((i) => serializeIncident(i));
  res.json({ ok: true, incidents: rows, summary: incidentSummary(req.user, region || '') });
});

app.get('/api/monitor/incidents/:id', (req, res) => {
  const inc = monitorVisibleIncident(req, req.params.id);
  if (!inc) return res.status(404).json({ ok: false, error: 'not_found' });
  res.json({ ok: true, incident: serializeIncident(inc) });
});

function incidentAction(req, res, action) {
  const inc = monitorVisibleIncident(req, req.params.id);
  if (!inc) return res.status(404).json({ ok: false, error: 'not_found' });
  const now = new Date().toISOString();
  const who = (req.user && req.user.username) || '-';
  const body = req.body || {};
  if (action === 'ack') {
    if (inc.status === 'open') { inc.status = 'ack'; inc.ackAt = now; inc.ackBy = who; }
    inc.notes.push({ at: now, by: who, text: body.note || 'Insiden di-acknowledge.' });
  } else if (action === 'resolve') {
    if (inc.status !== 'resolved') {
      inc.status = 'resolved'; inc.resolvedAt = now; inc.resolvedBy = who;
      inc.resolution = String(body.note || '').trim();
    }
    inc.notes.push({ at: now, by: who, text: body.note || 'Insiden diselesaikan manual.' });
  } else if (action === 'note') {
    const text = String(body.note || body.text || '').trim();
    if (!text) return res.status(400).json({ ok: false, error: 'note_required' });
    inc.notes.push({ at: now, by: who, text });
  } else if (action === 'assign') {
    inc.assignee = String(body.assignee || body.user || '').trim();
    inc.notes.push({ at: now, by: who, text: `Ditugaskan ke ${inc.assignee || '—'}.` });
  }
  saveIncidentsSoon();
  try { audit(req, 'Insiden ' + action, `${inc.id} ${inc.title || inc.key}${inc.region ? ' [' + inc.region + ']' : ''}`); } catch (e) { /* abaikan */ }
  res.json({ ok: true, incident: serializeIncident(inc) });
}

app.post('/api/monitor/incidents/:id/ack', (req, res) => incidentAction(req, res, 'ack'));
app.post('/api/monitor/incidents/:id/resolve', (req, res) => incidentAction(req, res, 'resolve'));
app.post('/api/monitor/incidents/:id/note', (req, res) => incidentAction(req, res, 'note'));
app.post('/api/monitor/incidents/:id/assign', (req, res) => incidentAction(req, res, 'assign'));

app.get('/api/monitor/uptime', (req, res) => {
  const region = String(req.query.region || '').trim();
  if (region && isScoped(req.user) && !monitorRegionAllowed(req.user, region)) {
    return res.status(403).json({ ok: false, error: 'forbidden' });
  }
  const days = parseInt(req.query.days, 10) || 30;
  const data = uptimeRows(days, req.user, region);
  res.json({ ok: true, days: data.days, rows: data.rows, summary: uptimeSummary(data.rows) });
});

app.get('/api/monitor/uptime.csv', (req, res) => {
  const region = String(req.query.region || '').trim();
  if (region && isScoped(req.user) && !monitorRegionAllowed(req.user, region)) {
    return res.status(403).json({ ok: false, error: 'forbidden' });
  }
  const days = parseInt(req.query.days, 10) || 30;
  const data = uptimeRows(days, req.user, region);
  const head = ['Tipe', 'Wilayah', 'Target', 'Hari', 'Sampel', 'Sampel OK', 'Uptime (%)', 'Rata-rata', 'Min', 'Max', 'Insiden', 'Menit gangguan', 'Satuan'];
  const lines = [head.map(csvCell).join(',')];
  for (const r of data.rows) {
    lines.push([
      r.type, r.region, r.label, r.days, r.samples, r.ok,
      r.uptime === null ? '' : r.uptime.toFixed(2),
      r.avg === null ? '' : r.avg.toFixed(2), r.min, r.max,
      r.incidents, r.incidentMinutes, r.unit,
    ].map(csvCell).join(','));
  }
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', `attachment; filename="uptime-${region ? region.replace(/[^a-z0-9]+/gi, '-').toLowerCase() + '-' : ''}${stamp}.csv"`);
  res.send('\ufeff' + lines.join('\r\n'));
});

app.get('/api/monitor/health', (req, res) => {
  const checks = (healthSnapshot.checks || []).filter((c) => monitorRegionAllowed(req.user, c.region));
  res.json({
    ok: true,
    at: healthSnapshot.at || null,
    disabled: !!healthSnapshot.disabled,
    checks,
    total: checks.length,
    okCount: checks.filter((c) => c.status === 'ok').length,
    alert: checks.filter((c) => c.status === 'alert').length,
  });
});

app.delete('/api/monitor/incidents/:id', requireGlobalAdmin, (req, res) => {
  const idx = incidents.findIndex((i) => i.id === req.params.id);
  if (idx < 0) return res.status(404).json({ ok: false, error: 'not_found' });
  const [inc] = incidents.splice(idx, 1);
  saveIncidentsSoon();
  try { audit(req, 'Hapus insiden', `${inc.id} ${inc.title || inc.key}`); } catch (e) { /* abaikan */ }
  res.json({ ok: true });
});


// ---- Status publik (tanpa login; hanya angka agregat, tanpa data pelanggan) ----
app.get('/api/public/status', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(buildStatusSnapshot({ public: true }));
});
// Halaman /monitor dan /status publik dihapus. Endpoint /api/public/status
// tetap tersedia untuk integrasi internal yang membutuhkan agregat non-sensitif.

// ================= End Settings & Background Monitor =================

// Modul tambahan: wilayah, WA/Telegram per wilayah, template, broadcast, paket, anomali, log
const hooks = {}; // penghubung antar modul (mis. extra.js -> invoice.js)

// Modul Pengaturan Aplikasi (nama/logo, perusahaan, pajak, kebijakan sistem, import/export pelanggan, auto invoice & isolir).
// Dimuat PERTAMA supaya hooks.policy / hooks.taxOf / hooks.company sudah tersedia untuk modul lain.
require('./appsettings')({
  hooks, app, api, loadRouters, visibleRouters, fetchCustomersTemp, connectWithCreds, safeClose, rosWrite,
  regionAllowed, normPhone, mapWithConcurrency, dataDir: DATA_DIR, audit: (...a) => audit(...a),
});
({ audit } = require('./extra')({
  hooks, app, api, requireAuth, loadUsers, saveUsers, loadRouters, saveRouters, visibleRouters,
  fetchCustomersTemp, waSendRaw, telegramSendRaw, regionAllowed, hashPassword, checkContact,
  normPhone, effectiveUser, publicUser, mapWithConcurrency, parseCustomerComment, dataDir: DATA_DIR,
  connectWithCreds, safeClose, rosWrite,
}));

// ONT / GenieACS per wilayah: daftar ONT, redaman, ubah nama & sandi WiFi, perangkat tersambung. Dimuat setelah extra.js (membaca regions.json).
hooks.monitorAcs = () => appSettings.monitor.acs;
hooks.ontBadThreshold = () => appSettings.monitor.ontRedamanThresholdDbm;
require('./acs')({ hooks, app, dataDir: DATA_DIR, regionAllowed, loadRouters, connectWithCreds, safeClose, rosWrite, mapWithConcurrency, audit: (...a) => audit(...a) });

// Monitoring OLT (read-only): Web Hioso, SNMP generik, SSH opsional. Kredensial disimpan di data/olts.json.
require('./olt')({ hooks, app, dataDir: DATA_DIR, regionAllowed, audit: (...a) => audit(...a) });
require('./portforward')({ app, requireAuth, dataDir: DATA_DIR, audit: (...a) => audit(...a) });
require('./ops')({ hooks, app, loadRouters, visibleRouters, regionAllowed, connectWithCreds, safeClose, rosWrite, mapWithConcurrency, dataDir: DATA_DIR, audit: (...a) => audit(...a) });

// VPN WireGuard + generator skrip isolir MikroTik. Server VPN hanya diubah
// setelah admin menekan tombol di menu Mikrotik > VPN & Isolir.
require('./vpn')({ app, dataDir: DATA_DIR, loadRouters, visibleRouters, regionAllowed, connectWithCreds, safeClose, rosWrite, audit: (...a) => audit(...a) });

// Paket Halaman Publik: daftar paket manual (nama, Mbps, harga) untuk halaman /paket,
// terpisah dari katalog billing dan tidak terikat profil PPPoE router.
require('./publicpackages')({ hooks, app, loadRouters, visibleRouters, regionAllowed, dataDir: DATA_DIR, audit: (...a) => audit(...a) });

// Katalog Paket Internet per wilayah (kartu paket, sinkron PPP profile, aturan jatuh tempo). Dimuat setelah extra.js (memakai hooks.setRegionPrice/priceOf).
require('./catalog')({ hooks, app, loadRouters, visibleRouters, regionAllowed, connectWithCreds, safeClose, rosWrite, mapWithConcurrency, dataDir: DATA_DIR, audit: (...a) => audit(...a) });

// Client Area: portal pelanggan WiFi (status internet, tagihan, riwayat). Port sendiri (CLIENT_PORT), hanya membaca data.
require('../portal-pelanggan/client')({ hooks, loadRouters, connectWithCreds, safeClose, rosWrite, parseCustomerComment, dataDir: DATA_DIR });

// Modul Invoice: tagihan dengan kode invoice otomatis (INV-0001, ...)
require('./invoice')({ hooks, app, requireAuth, regionAllowed, dataDir: DATA_DIR, audit: (...a) => audit(...a), visibleRouters, fetchCustomersTemp, waSendRaw, normPhone, mapWithConcurrency });

// Modul Keuangan: pembayaran, pengeluaran, Reseller & Biller
require('./finance')({
  app, requireAuth, regionAllowed, dataDir: DATA_DIR, audit: (...a) => audit(...a), hooks,
  // untuk laporan tunggakan (aging) dan kirim kuitansi WhatsApp
  visibleRouters, fetchCustomersTemp, mapWithConcurrency, waSendRaw, normPhone,
  // Gateway WA kuitansi: pakai konfigurasi per wilayah bila modul extra.js menyediakan hooks.waConfig(region), selain itu WA global
  waConfigFor: (region) => {
    try { const c = typeof hooks.waConfig === 'function' ? hooks.waConfig(region) : null; if (c && c.apiUrl) return c; } catch (e) { /* pakai global */ }
    return appSettings.notifications.wa;
  },
});

// Pengingat tagihan otomatis via WhatsApp (bertahap sebelum/sesudah jatuh tempo). Dimuat setelah finance.js (memakai hooks.financeAging).
require('./reminder')({
  app, requireAuth, regionAllowed, dataDir: DATA_DIR, audit: (...a) => audit(...a), hooks,
  loadRouters, fetchCustomersTemp, mapWithConcurrency, waSendRaw, normPhone,
  waConfigFor: (region) => {
    try { const c = typeof hooks.waConfig === 'function' ? hooks.waConfig(region) : null; if (c && c.apiUrl) return c; } catch (e) { /* pakai global */ }
    return appSettings.notifications.wa;
  },
});

// Billing lanjutan: auto un-isolir + kuitansi WA setelah lunas, payment gateway online,
// bukti transfer portal, dan rekonsiliasi mutasi bank. Dimuat setelah finance.js & catalog.js.
require('./billing')({
  hooks, app, requireAuth, regionAllowed, dataDir: DATA_DIR, audit: (...a) => audit(...a),
  loadRouters, connectWithCreds, safeClose, rosWrite,
});

// Versi endpoint, supaya frontend bisa mendeteksi server lama (yang belum punya /api/ppp/customers)
app.get('/api/version', (req, res) => {
  res.json({ ok: true, features: ['customers', 'multi-router', 'roles', 'regions', 'broadcast', 'profiles', 'pools', 'customer-edit', 'app-settings', 'region-settings', 'catalog', 'finance-v2', 'reminders', 'olt', 'billing', 'payment-gateway', 'reconciliation'] });
});

// Semua /api/* yang tidak dikenal -> 404 berbentuk JSON dengan pesan jelas (bukan halaman HTML)
app.use('/api', (req, res) => {
  res.status(404).json({
    ok: false,
    error: `Endpoint ${req.method} ${req.originalUrl.split('?')[0]} tidak ada di server. Pastikan server.js terbaru sudah dipakai lalu restart (npm start).`,
  });
});

app.listen(PORT, () => {
  console.log(`MikroTik Monitor server berjalan di http://localhost:${PORT}`);
  console.log(`Login dilakukan lewat halaman web (tidak perlu kredensial di .env).`);
  backfillUptime();
  scheduleMonitor();
  runMonitorChecks();
});
