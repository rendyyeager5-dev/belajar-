'use strict';
// Pulse Member Area — portal untuk pelanggan (tenant) billing Anda.
// Pelanggan masuk dengan email + kata sandi akun yang dibuat saat daftar, lalu melihat sisa masa aktif, histori pembayaran,
// pemakaian router/client terhadap batas paket, dan bisa memperpanjang atau ganti paket.
// Tanpa dependensi npm (Node 18+). TIDAK memakai CLOUD_ADMIN_TOKEN: hanya endpoint /portal/* milik tenant itu sendiri.
//
// Env:
//   MEMBER_PORT=4060            MEMBER_BIND=127.0.0.1 (taruh nginx + HTTPS di depannya)
//   CLOUD_URL=http://127.0.0.1:5000
//   MEMBER_TRUST_PROXY=true     bila di belakang nginx (supaya IP & https terbaca benar)
//   MEMBER_SESSION_HOURS=72
//   BRAND_NAME=Pulse Billing
//   WA_CS=6285147486142         nomor WhatsApp admin (format 62...), untuk tombol bantuan & konfirmasi bayar
//   LANDING_URL=                opsional, mis. http://127.0.0.1:3000 → pembayaran lewat web jualan (mendukung Midtrans)
//   BANK_INFO=                  dipakai bila LANDING_URL kosong (mode transfer manual); \n = baris baru

const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

try { // .env opsional di sebelah file ini (EnvironmentFile systemd tetap diutamakan)
  for (const line of fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split(/\r?\n/)) {
    const m = /^\s*([A-Za-z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
} catch (e) { /* tidak ada .env */ }

const PORT = parseInt(process.env.MEMBER_PORT, 10) || 4060;
const BIND = process.env.MEMBER_BIND || '127.0.0.1';
const CLOUD = new URL(process.env.CLOUD_URL || `http://127.0.0.1:${parseInt(process.env.CLOUD_PORT, 10) || 5000}`);
const TTL = (parseFloat(process.env.MEMBER_SESSION_HOURS) || 72) * 3600e3;
const TRUST = String(process.env.MEMBER_TRUST_PROXY || '').toLowerCase() === 'true';
const BRAND = String(process.env.BRAND_NAME || 'Pulse Billing').slice(0, 60);
const WA = String(process.env.WA_CS || '').replace(/\D/g, '');
const LANDING = String(process.env.LANDING_URL || '').replace(/\/+$/, '');
const LANDING_PUBLIC = String(process.env.LANDING_PUBLIC_URL || '').replace(/\/+$/, ''); // alamat web jualan untuk browser (LANDING_URL bisa alamat internal 127.0.0.1)
const BANK = String(process.env.BANK_INFO || '').replace(/\\n/g, '\n').slice(0, 500);
// Login Google (opsional). Butuh SSO_SECRET yang sama dengan cloud.env (rahasia sempit; BUKAN token admin).
const G_ID = process.env.GOOGLE_CLIENT_ID || '', G_SECRET = process.env.GOOGLE_CLIENT_SECRET || '';
const PUBLIC_URL = String(process.env.MEMBER_PUBLIC_URL || '').replace(/\/+$/, '');
const SSO_SECRET = process.env.SSO_SECRET || (() => { // bila kosong, baca dari cloud.env di folder control-plane (satu server)
  try { const m = /^\s*SSO_SECRET\s*=\s*(\S+)/m.exec(require('fs').readFileSync(require('path').join(__dirname, '..', 'control-plane', 'cloud.env'), 'utf8')); return m ? m[1] : ''; } catch (e) { return ''; }
})();
const OWNER_EMAIL = String(process.env.OWNER_EMAIL || '').trim().toLowerCase();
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

let google = { enabled: false };
try {
  google = require('../shared/google-oauth')({ clientId: G_ID, clientSecret: G_SECRET, redirectUri: PUBLIC_URL ? PUBLIC_URL + '/auth/google/callback' : '', cookiePath: '/auth/google' });
  if (google.enabled && SSO_SECRET.length < 16) { console.warn('[member-web] Login Google TIDAK aktif: SSO_SECRET (≥16 karakter, sama dengan cloud.env) belum diisi.'); google = { enabled: false }; }
} catch (e) { if (G_ID) console.warn('[member-web] Login Google TIDAK aktif: folder ../shared tidak ditemukan.'); }
if (!google.enabled && (G_ID || G_SECRET)) console.warn('[member-web] Login Google TIDAK aktif: butuh GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, MEMBER_PUBLIC_URL, SSO_SECRET.');
const LICENSE_TOKEN_RE = /^pls_[0-9a-f]{48}$/;                 // hanya dipakai untuk mengatur sandi akun lama
const EMAIL_RE = /^\S+@\S+\.\S+$/;

const escHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fill = (h) => h.replace(/__BRAND__/g, escHtml(BRAND)).replace(/__WA__/g, escHtml(WA));
let APP, LOGIN;
const GBTN = '<div class="or">atau</div><a class="gbtn" href="/auth/google"><svg viewBox="0 0 48 48" aria-hidden="true"><path fill="#EA4335" d="M24 9.5c3.5 0 6.6 1.2 9.1 3.6l6.8-6.8C35.8 2.4 30.3 0 24 0 14.6 0 6.5 5.4 2.6 13.2l7.9 6.1C12.4 13.6 17.7 9.5 24 9.5z"/><path fill="#4285F4" d="M46.5 24.5c0-1.6-.1-3.1-.4-4.5H24v9h12.7c-.6 3-2.3 5.5-4.8 7.2l7.6 5.9c4.4-4.1 7-10.1 7-17.6z"/><path fill="#FBBC05" d="M10.5 28.7A14.5 14.5 0 0 1 9.5 24c0-1.6.3-3.2.8-4.7l-7.9-6.1A24 24 0 0 0 0 24c0 3.9.9 7.5 2.6 10.8l7.9-6.1z"/><path fill="#34A853" d="M24 48c6.5 0 11.9-2.1 15.9-5.8l-7.6-5.9c-2.1 1.4-4.9 2.3-8.3 2.3-6.3 0-11.6-4.1-13.5-9.8l-7.9 6.1C6.5 42.6 14.6 48 24 48z"/></svg>Masuk dengan Google</a>';
try {
  APP = fill(fs.readFileSync(path.join(__dirname, 'app.html'), 'utf8'));
  LOGIN = fill(fs.readFileSync(path.join(__dirname, 'login.html'), 'utf8')).replace('<!--GOOGLE-->', () => (google.enabled ? GBTN : '')).replace('<!--REG-->', () => (LANDING ? '<p style="margin:16px 0 0;font-size:13px">Belum punya akun? <a style="color:var(--on);font-weight:600;text-decoration:none" href="' + escHtml(LANDING_PUBLIC || LANDING) + '/#daftar">Daftar di sini</a>.</p>' : ''));
} catch (e) { console.error('[member-web] file halaman tidak ditemukan:', e.message); process.exit(1); }

// ---------- util ----------
const SEC = { 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store' };
const CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'self'";
const json = (res, code, obj, extra) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', ...SEC, ...(extra || {}) }); res.end(JSON.stringify(obj)); };
const html = (res, body) => { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ...SEC, 'Content-Security-Policy': CSP }); res.end(body); };
const redirect = (res, to) => { res.writeHead(302, { Location: to, ...SEC }); res.end(); };
const clientIp = (req) => (TRUST && String(req.headers['x-forwarded-for'] || '').split(',')[0].trim()) || req.socket.remoteAddress || '?';
const isHttps = (req) => TRUST && String(req.headers['x-forwarded-proto'] || '').toLowerCase() === 'https';

function readBody(req, limit = 20e3) {
  return new Promise((resolve, reject) => {
    const chunks = []; let n = 0;
    req.on('data', (c) => { n += c.length; if (n > limit) { reject(new Error('too_large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
const readJson = async (req) => { try { return JSON.parse((await readBody(req)).toString() || '{}'); } catch (e) { return {}; } };

// ---------- sesi & pembatas ----------
const sessions = new Map(); // id -> { token, exp }
const fails = new Map();    // ip -> { n, until }
const hits = new Map();     // ip -> { n, reset } batas umum per IP
const sidOf = (req) => { const m = /(?:^|;\s*)pms=([a-f0-9]{64})(?:;|$)/.exec(req.headers.cookie || ''); return m && m[1]; };
function session(req) {
  const id = sidOf(req); if (!id) return null;
  const s = sessions.get(id);
  if (!s || s.exp < Date.now()) { sessions.delete(id); return null; }
  s.exp = Date.now() + TTL;
  return { id, ...s };
}
function tooMany(ip, max, ms) {
  const now = Date.now(); let b = hits.get(ip);
  if (!b || now > b.reset) { b = { n: 0, reset: now + ms }; hits.set(ip, b); }
  return ++b.n > max;
}
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of sessions) if (v.exp < now) sessions.delete(k);
  for (const [k, v] of fails) if (v.until < now) fails.delete(k);
  for (const [k, v] of hits) if (v.reset < now) hits.delete(k);
}, 600e3).unref();

// ---------- panggilan ke control plane (selalu dengan token tenant sendiri) ----------
function cloud(method, p, token, body, timeout = 15000) {
  return new Promise((resolve) => {
    const data = body ? Buffer.from(JSON.stringify(body)) : null;
    const headers = token ? { Authorization: 'Bearer ' + token } : {};
    if (data) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = data.length; }
    const r = http.request({ hostname: CLOUD.hostname, port: CLOUD.port || 80, path: p, method, headers, timeout }, (pr) => {
      const chunks = []; pr.on('data', (c) => chunks.push(c));
      pr.on('end', () => { let j = {}; try { j = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch (e) { /* bukan JSON */ } resolve({ status: pr.statusCode, json: j }); });
    });
    r.on('timeout', () => r.destroy(new Error('timeout')));
    r.on('error', () => resolve({ status: 0, json: {} }));
    if (data) r.write(data);
    r.end();
  });
}

// pembayaran lewat web jualan (Midtrans/manual) bila LANDING_URL diisi
async function viaLanding(token, planId, months, ip) {
  try {
    const r = await fetch(LANDING + '/api/pay', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip },
      body: JSON.stringify({ token, planId, months }), signal: AbortSignal.timeout(20000),
    });
    return { status: r.status, json: await r.json().catch(() => ({})) };
  } catch (e) { return { status: 0, json: {} }; }
}

function startSession(req, cloudSession) {
  const id = crypto.randomBytes(32).toString('hex');
  sessions.set(id, { token: cloudSession, exp: Date.now() + TTL }); // "token" di sini = sesi login dari cloud, bukan token lisensi
  return `pms=${id}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${Math.floor(TTL / 1000)}${isHttps(req) ? '; Secure' : ''}`;
}
const expired = (res) => json(res, 401, { ok: false, error: 'Sesi berakhir. Silakan masuk lagi.' }, { 'Set-Cookie': 'pms=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0' });

// ---------- router ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname.replace(/\/+$/, '') || '/';
  const m = req.method;
  const ip = clientIp(req);
  try {
    if (p === '/healthz' && m === 'GET') return json(res, 200, { ok: true });

    if (p === '/login' && m === 'GET') return session(req) ? redirect(res, '/') : html(res, LOGIN);

    if (p === '/login' && m === 'POST') {
      const f = fails.get(ip);
      if (f && f.n >= 5 && f.until > Date.now()) return json(res, 429, { ok: false, error: 'Terlalu banyak percobaan. Coba lagi beberapa menit lagi.' });
      const b = await readJson(req);
      const email = String(b.email || '').trim().slice(0, 200), password = String(b.password || '').slice(0, 200);
      const bad = () => {
        const cur = f && f.until > Date.now() ? f : { n: 0 };
        fails.set(ip, { n: cur.n + 1, until: Date.now() + 15 * 60e3 });
        return json(res, 401, { ok: false, error: 'Email atau kata sandi salah.' });
      };
      if (!EMAIL_RE.test(email) || !password) return bad();
      const r = await cloud('POST', '/portal/login', null, { email, password, hours: Math.min(TTL / 3600e3, 72) });
      if (r.status === 401) return bad();
      if (r.status === 429) return json(res, 429, { ok: false, error: 'Terlalu banyak percobaan. Coba lagi beberapa menit lagi.' });
      if (r.status !== 200 || !r.json.ok || !r.json.session) return json(res, 502, { ok: false, error: 'Server billing tidak terjangkau. Coba lagi sebentar.' });
      fails.delete(ip);
      return json(res, 200, { ok: true }, { 'Set-Cookie': startSession(req, r.json.session) });
    }

    // akun lama (dibuat sebelum ada kata sandi): atur sandi pertama kali dengan token lisensi, sekali saja
    if (p === '/setpw' && m === 'POST') {
      const f = fails.get(ip);
      if (f && f.n >= 5 && f.until > Date.now()) return json(res, 429, { ok: false, error: 'Terlalu banyak percobaan. Coba lagi beberapa menit lagi.' });
      const b = await readJson(req);
      const token = String(b.token || '').trim(), newPassword = String(b.newPassword || '');
      if (!LICENSE_TOKEN_RE.test(token)) { const cur = f && f.until > Date.now() ? f : { n: 0 }; fails.set(ip, { n: cur.n + 1, until: Date.now() + 15 * 60e3 }); return json(res, 401, { ok: false, error: 'Token lisensi tidak dikenali.' }); }
      const r = await cloud('POST', '/portal/password', token, { newPassword });
      if (r.status === 401) { const cur = f && f.until > Date.now() ? f : { n: 0 }; fails.set(ip, { n: cur.n + 1, until: Date.now() + 15 * 60e3 }); return json(res, 401, { ok: false, error: 'Token lisensi tidak dikenali.' }); }
      if (r.status === 400 || r.status === 409) return json(res, 400, { ok: false, error: r.json.error || 'Gagal menyimpan kata sandi.' });
      if (r.status !== 200 || !r.json.ok) return json(res, 502, { ok: false, error: 'Server billing tidak terjangkau.' });
      return json(res, 200, { ok: true });
    }

    if (p === '/auth/google' && m === 'GET') {
      if (!google.enabled) return redirect(res, '/login');
      const g = google.begin(req, isHttps(req) || PUBLIC_URL.startsWith('https://'));
      res.writeHead(302, { Location: g.location, 'Set-Cookie': g.cookie, ...SEC }); return res.end();
    }
    if (p === '/auth/google/callback' && m === 'GET') {
      if (!google.enabled) return redirect(res, '/login');
      const gk = 'g:' + ip, f = fails.get(gk);
      const to = (e) => { res.writeHead(302, { Location: '/login?e=' + e, 'Set-Cookie': google.clearCookie, ...SEC }); res.end(); };
      const bad = (e) => { const cur = f && f.until > Date.now() ? f : { n: 0 }; fails.set(gk, { n: cur.n + 1, until: Date.now() + 15 * 60e3 }); return to(e); };
      if (f && f.n >= 8 && f.until > Date.now()) return to('limit');
      let who;
      try { who = await google.finish(req, url.searchParams); }
      catch (e) { if (e.code === 'denied') return to('denied'); if (e.code === 'gagal') console.warn('[member-web] login Google gagal:', e.message); return bad(e.code === 'state' ? 'state' : 'gagal'); }
      const r = await cloud('POST', '/sso/google', SSO_SECRET, { email: who.email, hours: Math.min(TTL / 3600e3, 72) });
      if (r.status === 404) return to('notreg');
      if (r.status === 409) return to('unverified');
      if (r.status !== 200 || !r.json.ok || !r.json.session) { console.warn('[member-web] SSO ditolak control plane (' + r.status + '). SSO_SECRET sama dengan cloud.env?'); return to('gagal'); }
      fails.delete(gk);
      console.log('[member-web] login Google:', who.email);
      // halaman perantara (bukan 302) supaya cookie SameSite=Strict ikut terkirim ke "/"
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ...SEC, 'Content-Security-Policy': CSP, 'Set-Cookie': [startSession(req, r.json.session), google.clearCookie] });
      return res.end('<!DOCTYPE html><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=/"><a href="/">Lanjut</a>');
    }

    // Masuk satu klik dari Panel Admin: token terverifikasi -> minta sesi member untuk email pemilik lewat control plane
    if (p === '/sso/owner' && m === 'GET') {
      const gk = 'o:' + ip, f = fails.get(gk);
      const to = (e) => { res.writeHead(302, { Location: '/login?e=' + e, ...SEC }); res.end(); };
      if (f && f.n >= 8 && f.until > Date.now()) return to('limit');
      if (!ownerSso.enabled || !OWNER_EMAIL || SSO_SECRET.length < 16 || !ownerSso.verify(String(url.searchParams.get('t') || ''), 'member')) {
        const cur = f && f.until > Date.now() ? f : { n: 0 }; fails.set(gk, { n: cur.n + 1, until: Date.now() + 10 * 60e3 });
        return to('gagal');
      }
      const r = await cloud('POST', '/sso/google', SSO_SECRET, { email: OWNER_EMAIL, hours: Math.min(TTL / 3600e3, 72) });
      if (r.status === 404) return to('notreg');
      if (r.status === 409) return to('unverified');
      if (r.status !== 200 || !r.json.ok || !r.json.session) return to('gagal');
      console.log('[member-web] login SSO pemilik:', OWNER_EMAIL);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ...SEC, 'Content-Security-Policy': CSP, 'Set-Cookie': startSession(req, r.json.session) });
      return res.end('<!DOCTYPE html><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=/"><a href="/">Lanjut</a>');
    }

    if (p === '/logout' && m === 'POST') {
      const id = sidOf(req); if (id) sessions.delete(id);
      return json(res, 200, { ok: true }, { 'Set-Cookie': 'pms=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0' });
    }

    if (p === '/' && m === 'GET') return session(req) ? html(res, APP) : redirect(res, '/login');

    if (p.startsWith('/api/')) {
      const s = session(req);
      if (!s) return expired(res);
      if (tooMany('api:' + ip, 120, 60e3)) return json(res, 429, { ok: false, error: 'Terlalu banyak permintaan.' });
      if (m !== 'GET') { // lindungi dari CSRF: asal harus sama dengan host
        const origin = req.headers.origin;
        if (origin) { let oh = ''; try { oh = new URL(origin).host; } catch (e) { /* abaikan */ } if (oh !== req.headers.host) return json(res, 403, { ok: false, error: 'Origin tidak cocok.' }); }
      }

      if (p === '/api/overview' && m === 'GET') {
        const [me, inv, pl] = await Promise.all([cloud('GET', '/portal/me', s.token), cloud('GET', '/portal/invoices', s.token), cloud('GET', '/portal/plans', s.token)]);
        if (me.status === 401) { sessions.delete(s.id); return expired(res); }
        if (me.status !== 200 || !me.json.ok) return json(res, 502, { ok: false, error: 'Server billing tidak terjangkau.' });
        return json(res, 200, {
          ok: true, me: me.json, invoices: inv.json.invoices || [], plans: pl.json.plans || [],
          cfg: { brand: BRAND, wa: WA, online: !!LANDING },
        });
      }

      if (p === '/api/password' && m === 'POST') {
        if (tooMany('pw:' + s.id, 5, 3600e3)) return json(res, 429, { ok: false, error: 'Terlalu banyak percobaan, coba lagi nanti.' });
        const b = await readJson(req);
        const r = await cloud('POST', '/portal/password', s.token, { currentPassword: String(b.currentPassword || '').slice(0, 200), newPassword: String(b.newPassword || '').slice(0, 200) });
        if (r.status === 401) { sessions.delete(s.id); return expired(res); }
        if (r.status === 403 || r.status === 400 || r.status === 409) return json(res, 400, { ok: false, error: r.json.error || 'Gagal menyimpan kata sandi.' });
        if (r.status !== 200 || !r.json.ok) return json(res, 502, { ok: false, error: 'Server billing tidak terjangkau.' });
        sessions.delete(s.id); // semua sesi lama gugur di cloud; masuk lagi dengan sandi baru
        return json(res, 200, { ok: true }, { 'Set-Cookie': 'pms=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0' });
      }

      if (p === '/api/pay' && m === 'POST') {
        if (tooMany('pay:' + s.id, 10, 3600e3)) return json(res, 429, { ok: false, error: 'Terlalu banyak percobaan, coba lagi nanti.' });
        const b = await readJson(req);
        const planId = b.planId ? String(b.planId).slice(0, 40) : undefined;
        const months = Number(b.months) === 12 ? 12 : 1;
        let r;
        if (LANDING) {
          r = await viaLanding(s.token, planId, months, ip);
          if (r.status === 401) { sessions.delete(s.id); return expired(res); }
          if (r.status === 0) return json(res, 502, { ok: false, error: 'Layanan pembayaran tidak terjangkau.' });
          if (!r.json.ok) return json(res, r.status === 400 ? 400 : 502, { ok: false, error: r.json.error || 'Gagal membuat tagihan.' });
          return json(res, 200, { ok: true, provider: r.json.provider, redirectUrl: r.json.redirectUrl || null, bank: r.json.bank || null, invoice: r.json.invoice });
        }
        r = await cloud('POST', '/portal/invoice', s.token, { planId, months });
        if (r.status === 401) { sessions.delete(s.id); return expired(res); }
        if (r.status !== 200 || !r.json.ok) return json(res, r.status === 400 ? 400 : 502, { ok: false, error: r.json.error === 'plan_invalid' ? 'Paket tidak tersedia.' : 'Gagal membuat tagihan.' });
        return json(res, 200, { ok: true, provider: 'manual', redirectUrl: null, bank: BANK, invoice: r.json.invoice });
      }
      return json(res, 404, { ok: false, error: 'Tidak ditemukan.' });
    }
    return json(res, 404, { ok: false, error: 'Tidak ditemukan.' });
  } catch (e) {
    console.error('[member-web]', e.message);
    if (!res.headersSent) json(res, 500, { ok: false, error: 'Kesalahan server.' });
  }
});
server.headersTimeout = 15000; server.requestTimeout = 40000;
server.listen(PORT, BIND, () => console.log(`[member-web] member area di http://${BIND}:${PORT} · control plane: ${CLOUD.origin} · pembayaran: ${LANDING ? 'web jualan ' + LANDING : 'transfer manual'}`));
