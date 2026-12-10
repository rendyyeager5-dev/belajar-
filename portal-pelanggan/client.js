'use strict';
// Pulse Client Area: portal untuk pelanggan WiFi (PPPoE) milik tenant ini.
// Beda dengan Member Area (pelanggan billing Pulse): ini untuk pelanggan internet milik ISP.
// Berjalan di dalam proses Pulse (dimuat dari server.js) di PORT SENDIRI, supaya panel admin tidak ikut terbuka ke publik.
// Tanpa dependensi npm. Hanya MEMBACA data (router, invoices.json, due.json); tidak ada aksi tulis.
//
// Env:  CLIENT_ENABLED=true  CLIENT_PORT=4070  CLIENT_BIND=0.0.0.0 (di dalam container; port host dipetakan ke 127.0.0.1)  CLIENT_TRUST_PROXY=false
//       CLIENT_CACHE_SECONDS=20  CLIENT_REQUIRE_HTTPS (bawaan: sama dengan CLIENT_TRUST_PROXY)
//       CLIENT_SESSION_HOURS=24  CLIENT_BRAND=(nama perusahaan dari Pengaturan)  CLIENT_WA=62xxxx (cadangan bila nomor perusahaan kosong)
//       CLIENT_BANK_INFO=BCA 123 a.n. Nama\nKirim bukti lewat WhatsApp   (\n = baris baru)
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

module.exports = function setupClientArea(ctx) {
  const { hooks, loadRouters, connectWithCreds, safeClose, rosWrite, parseCustomerComment, dataDir } = ctx;
  if (String(process.env.CLIENT_ENABLED || 'true').toLowerCase() === 'false') return;

  const PORT = parseInt(process.env.CLIENT_PORT, 10) || 4070;
  const BIND = process.env.CLIENT_BIND || '0.0.0.0';
  const TTL = (parseFloat(process.env.CLIENT_SESSION_HOURS) || 24) * 3600e3;
  const TRUST = String(process.env.CLIENT_TRUST_PROXY || '').toLowerCase() === 'true';
  // Kata sandi PPPoE dikirim saat login, jadi login lewat HTTP biasa ditolak. Bawaan: ikut CLIENT_TRUST_PROXY
  // (di belakang nginx HTTPS = wajib https). Set CLIENT_REQUIRE_HTTPS=false hanya untuk uji lokal.
  const REQ_HTTPS = process.env.CLIENT_REQUIRE_HTTPS === undefined || process.env.CLIENT_REQUIRE_HTTPS === '' ? TRUST : String(process.env.CLIENT_REQUIRE_HTTPS).toLowerCase() === 'true';
  const ISOLIR = String(process.env.ISOLIR_PROFILE || 'EXPIRE_PULSE').trim();
  const BANK = String(process.env.CLIENT_BANK_INFO || '').replace(/\\n/g, '\n').slice(0, 500);
  const WA_ENV = String(process.env.CLIENT_WA || '').replace(/\D/g, '');
  const rd = (f, d) => { try { return JSON.parse(fs.readFileSync(path.join(dataDir, f), 'utf8')); } catch (e) { return d; } };
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const company = (region) => { try { return (hooks.company && hooks.company(region)) || {}; } catch (e) { return {}; } };
  const brand = () => String(process.env.CLIENT_BRAND || company('').name || 'Layanan Internet').slice(0, 60);
  const waOf = (region) => (String(company(region).phone || '').replace(/\D/g, '').replace(/^0/, '62')) || WA_ENV;

  const page = (f) => fs.readFileSync(path.join(__dirname, 'client-web', f), 'utf8');
  let APP, LOGIN;
  try { APP = page('app.html'); LOGIN = page('login.html'); } catch (e) { console.warn('[client] file halaman tidak ditemukan, client area tidak aktif:', e.message); return; }
  const fill = (h) => h.replace(/__BRAND__/g, esc(brand()));

  const SEC = { 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store' };
  const CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'self'";
  const json = (res, code, obj, extra) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', ...SEC, ...(extra || {}) }); res.end(JSON.stringify(obj)); };
  const html = (res, body) => { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ...SEC, 'Content-Security-Policy': CSP }); res.end(body); };
  const redirect = (res, to) => { res.writeHead(302, { Location: to, ...SEC }); res.end(); };
  const clientIp = (req) => (TRUST && String(req.headers['x-forwarded-for'] || '').split(',')[0].trim()) || req.socket.remoteAddress || '?';
  const isHttps = (req) => TRUST && String(req.headers['x-forwarded-proto'] || '').toLowerCase() === 'https';
  const readJson = (req) => new Promise((resolve) => {
    const ch = []; let n = 0;
    req.on('data', (c) => { n += c.length; if (n > 10e3) { req.destroy(); resolve({}); } else ch.push(c); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(ch).toString() || '{}')); } catch (e) { resolve({}); } });
    req.on('error', () => resolve({}));
  });
  const sha = (s) => crypto.createHash('sha256').update(String(s)).digest();

  // ---------- sesi & pembatas ----------
  const sessions = new Map(); const failsIp = new Map(); const failsUser = new Map(); const hits = new Map();
  const sidOf = (req) => { const m = /(?:^|;\s*)pcs=([a-f0-9]{64})(?:;|$)/.exec(req.headers.cookie || ''); return m && m[1]; };
  const session = (req) => { const id = sidOf(req); const s = id && sessions.get(id); if (!s || s.exp < Date.now()) { if (id) sessions.delete(id); return null; } s.exp = Date.now() + TTL; return { id, ...s }; };
  const blocked = (m, k, max) => { const f = m.get(k); return !!(f && f.n >= max && f.until > Date.now()); };
  const addFail = (m, k) => { const f = m.get(k); const n = f && f.until > Date.now() ? f.n + 1 : 1; m.set(k, { n, until: Date.now() + 15 * 60e3 }); };
  const tooMany = (k, max, ms) => { const now = Date.now(); let b = hits.get(k); if (!b || now > b.reset) { b = { n: 0, reset: now + ms }; hits.set(k, b); } return ++b.n > max; };
  setInterval(() => { const now = Date.now(); for (const [k, v] of sessions) if (v.exp < now) sessions.delete(k); for (const m of [failsIp, failsUser]) for (const [k, v] of m) if (v.until < now) m.delete(k); for (const [k, v] of hits) if (v.reset < now) hits.delete(k); if (typeof rcache !== 'undefined') for (const [k, v] of rcache) if (v.exp < now) rcache.delete(k); }, 120e3).unref();

  // ---------- baca pelanggan dari router ----------
  // cache singkat per (router, username): halaman yang dibuka berulang / banyak pelanggan sekaligus tidak membanjiri router.
  // Hanya di memori, berisi hasil baca saja (tidak ada aksi tulis). CLIENT_CACHE_SECONDS=0 untuk mematikan.
  const CACHE_MS = Math.max(0, Math.min(parseFloat(process.env.CLIENT_CACHE_SECONDS) || (process.env.CLIENT_CACHE_SECONDS === '0' ? 0 : 20), 300)) * 1000;
  const rcache = new Map(); // "routerKey|username" -> { exp, out }
  async function readFromRouter(r, username) {
    const key = (r.id || r.host) + '|' + String(username).toLowerCase();
    const hit = CACHE_MS && rcache.get(key);
    if (hit && hit.exp > Date.now()) return hit.out;
    const out = await readFromRouterLive(r, username);
    if (CACHE_MS && !out.error) { // galat koneksi tidak di-cache
      if (rcache.size >= 3000) rcache.delete(rcache.keys().next().value);
      rcache.set(key, { exp: Date.now() + CACHE_MS, out });
    }
    return out;
  }
  async function readFromRouterLive(r, username) {
    let conn;
    try {
      conn = await connectWithCreds({ host: r.host, user: r.user, password: r.password || '', port: r.port, ssl: !!r.ssl });
      const rows = await rosWrite(conn, '/ppp/secret/print', ['?name=' + username, '=.proplist=name,password,profile,comment,disabled,service'], 10000);
      if (!rows.length) return { found: false };
      const act = await rosWrite(conn, '/ppp/active/print', ['?name=' + username, '=.proplist=name,address,uptime,caller-id'], 10000).catch(() => []);
      return { found: true, secret: rows[0], active: act[0] || null };
    } catch (e) { return { found: false, error: true }; } finally { if (conn) safeClose(conn); }
  }
  // cari ke router yang tercatat dulu (bila sudah login), selain itu ke semua router
  async function lookup(username, routerId) {
    const all = loadRouters();
    const order = routerId ? [...all.filter((x) => x.id === routerId), ...all.filter((x) => x.id !== routerId)] : all;
    let err = false;
    for (const r of order) {
      const out = await readFromRouter(r, username);
      if (out.found) return { ...out, router: r };
      if (out.error) err = true;
    }
    return { found: false, error: err };
  }

  // ---------- susun data untuk pelanggan ----------
  const todayIso = () => new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 10);
  const daysBetween = (a, b) => Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 86400000);
  function buildMe(username, hit) {
    const s = hit.secret; const cust = parseCustomerComment(s.comment, username, hit.router.region || '');
    const region = cust.region === 'Tanpa wilayah' ? '' : cust.region;
    const co = company(region);
    const isolir = s.profile === ISOLIR; const disabled = s.disabled === 'true';
    const due = (rd('due.json', {})[username]) || '';
    const items = ((rd('invoices.json', {}) || {}).items || []).filter((x) => x.username === username).sort((a, b) => (b.seq || 0) - (a.seq || 0));
    const today = todayIso();
    const inv = items.slice(0, 60).map((x) => ({
      id: x.id, code: x.code, type: x.type, period: x.period, description: x.description || '', total: x.total || 0,
      status: x.status, dueDate: x.dueDate || '', paidAt: x.paidAt || '', method: x.method || '',
      late: (x.status === 'pending' || x.status === 'debt') && !!x.dueDate && x.dueDate < today,
    }));
    const orig = rd('expired.json', {})[username];
    const pkg = isolir && orig && orig.profile ? orig.profile : s.profile; // profil asli sebelum diisolir bila tercatat
    let price = 0; try { price = Number(hooks.priceOf ? hooks.priceOf(pkg, region) : 0) || 0; } catch (e) { /* tanpa harga */ }
    return {
      ok: true,
      customer: { username, name: cust.name, region, phone: cust.phone ? cust.phone.replace(/^(\d{3})\d+(\d{3})$/, '$1•••••$2') : '' },
      service: {
        status: disabled ? 'stopped' : isolir ? 'isolir' : 'active', package: pkg, price,
        online: !!hit.active, ip: hit.active ? hit.active.address || '' : '', uptime: hit.active ? hit.active.uptime || '' : '',
        due, daysLeft: due ? daysBetween(today, due) : null,
      },
      invoices: inv, open: inv.filter((x) => x.status === 'pending' || x.status === 'debt'),
      company: { name: co.name || brand(), address: co.address || '', phone: co.phone || '', email: co.email || '', wa: waOf(region) },
      bank: BANK, today,
    };
  }

  // ---------- server ----------
  const server = http.createServer(async (req, res) => {
    const p = (new URL(req.url, 'http://x').pathname.replace(/\/+$/, '')) || '/';
    const m = req.method; const ip = clientIp(req);
    try {
      if (p === '/healthz' && m === 'GET') return json(res, 200, { ok: true });
      if (p === '/login' && m === 'GET') return session(req) ? redirect(res, '/') : html(res, fill(LOGIN));
      if (p === '/login' && m === 'POST') {
        if (REQ_HTTPS && !isHttps(req)) return json(res, 400, { ok: false, error: 'Gunakan alamat https:// untuk masuk.' });
        if (blocked(failsIp, ip, 8)) return json(res, 429, { ok: false, error: 'Terlalu banyak percobaan. Coba lagi beberapa menit lagi.' });
        const b = await readJson(req);
        const u = String(b.username || '').trim().slice(0, 64); const pw = String(b.password || '').slice(0, 128);
        const bad = () => { addFail(failsIp, ip); if (u) addFail(failsUser, u.toLowerCase()); return json(res, 401, { ok: false, error: 'Username atau kata sandi salah.' }); };
        if (!u || !pw || /[^\w.@\-]/.test(u)) return bad();
        if (blocked(failsUser, u.toLowerCase(), 10)) return json(res, 429, { ok: false, error: 'Akun ini terkunci sementara karena terlalu banyak percobaan.' });
        const hit = await lookup(u);
        if (hit.error && !hit.found) return json(res, 502, { ok: false, error: 'Layanan sedang sibuk. Coba lagi sebentar.' });
        const stored = hit.found ? String(hit.secret.password || '') : '';
        const okPw = crypto.timingSafeEqual(sha(pw), sha(stored)) && hit.found && stored !== '';
        if (!okPw) return bad();
        failsIp.delete(ip); failsUser.delete(u.toLowerCase());
        const id = crypto.randomBytes(32).toString('hex');
        sessions.set(id, { username: hit.secret.name, routerId: hit.router.id, exp: Date.now() + TTL });
        return json(res, 200, { ok: true }, { 'Set-Cookie': `pcs=${id}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${Math.floor(TTL / 1000)}${isHttps(req) ? '; Secure' : ''}` });
      }
      if (p === '/logout' && m === 'POST') { const id = sidOf(req); if (id) sessions.delete(id); return json(res, 200, { ok: true }, { 'Set-Cookie': 'pcs=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0' }); }
      if (p === '/' && m === 'GET') return session(req) ? html(res, fill(APP)) : redirect(res, '/login');
      if (p === '/api/me' && m === 'GET') {
        const s = session(req);
        if (!s) return json(res, 401, { ok: false, error: 'Sesi berakhir. Silakan masuk lagi.' });
        if (tooMany('api:' + ip, 60, 60e3)) return json(res, 429, { ok: false, error: 'Terlalu banyak permintaan.' });
        const hit = await lookup(s.username, s.routerId);
        if (!hit.found) return hit.error ? json(res, 502, { ok: false, error: 'Router tidak terjangkau. Coba lagi sebentar.' }) : json(res, 401, { ok: false, error: 'Akun tidak ditemukan.' });
        return json(res, 200, buildMe(s.username, hit));
      }
      return json(res, 404, { ok: false, error: 'Tidak ditemukan.' });
    } catch (e) { console.error('[client]', e.message); if (!res.headersSent) json(res, 500, { ok: false, error: 'Kesalahan server.' }); }
  });
  server.headersTimeout = 15000; server.requestTimeout = 40000;
  server.on('error', (e) => console.warn('[client] client area tidak aktif:', e.message));
  server.listen(PORT, BIND, () => console.log(`[client] client area di http://${BIND}:${PORT}`));
};
