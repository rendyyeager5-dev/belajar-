'use strict';
// Pulse Admin Web — panel admin terpisah dengan login username + password.
// Tanpa dependensi npm (Node 18+). Panel memakai cloud/panel.html yang sama;
// token admin control plane disimpan di server ini, tidak pernah dikirim ke browser.
//
// Env:
//   ADMIN_USER=admin            username login
//   ADMIN_PASS=                 password login (wajib, min 8 karakter)
//   CLOUD_ADMIN_TOKEN=          sama dengan di cloud.env (wajib)
//   ADMIN_PORT=4050             ADMIN_BIND=127.0.0.1   (bawaan; akses publik lewat nginx + HTTPS, lihat ../deploy/nginx-pulse.conf.example)
//   CLOUD_URL=http://127.0.0.1:5000
//   ADMIN_SESSION_HOURS=12
//   ADMIN_TRUST_PROXY=true      isi true bila di belakang nginx (supaya IP & https terbaca benar)
//   ADMIN_DATA_DIR=             lokasi sessions.json (bawaan: folder ini). Sesi tetap berlaku setelah restart.
//   SHOW_NOTIFICATIONS=false    true = tampilkan tab Notifikasi (butuh WA/SMTP di cloud.env)
//   PANEL_FILE=                 opsional, default panel.html di folder ini
//   Login Google (opsional; aktif bila keempat ini terisi):
//   GOOGLE_CLIENT_ID=  GOOGLE_CLIENT_SECRET=  GOOGLE_ALLOWED_EMAILS=a@gmail.com,b@gmail.com
//   ADMIN_PUBLIC_URL=https://admin.domainmu.id   (redirect URI di Google: <ADMIN_PUBLIC_URL>/auth/google/callback)

const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// .env opsional di sebelah file ini (systemd EnvironmentFile tetap diutamakan)
try {
  for (const line of fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split(/\r?\n/)) {
    const m = /^\s*([A-Za-z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
} catch (e) { /* tidak ada .env, tidak apa-apa */ }

const PORT = parseInt(process.env.ADMIN_PORT, 10) || 4050;
const BIND = process.env.ADMIN_BIND || '127.0.0.1';
const CLOUD = new URL(process.env.CLOUD_URL || `http://127.0.0.1:${parseInt(process.env.CLOUD_PORT, 10) || 5000}`);
const TOKEN = process.env.CLOUD_ADMIN_TOKEN || '';
const USER = process.env.ADMIN_USER || 'admin';
const PASS = process.env.ADMIN_PASS || '';
const MONITOR_URL = String(process.env.MONITOR_URL || '').replace(/\/+$/, '');
const MEMBER_URL = String(process.env.MEMBER_URL || '').replace(/\/+$/, '');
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
    CREATE: true, // hanya Panel Admin yang boleh membuat kunci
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

const TTL = (parseFloat(process.env.ADMIN_SESSION_HOURS) || 12) * 3600e3;
const TRUST = String(process.env.ADMIN_TRUST_PROXY || '').toLowerCase() === 'true';
const SHOW_NTF = String(process.env.SHOW_NOTIFICATIONS || '').toLowerCase() === 'true';
const PANEL_FILE = process.env.PANEL_FILE || path.join(__dirname, 'panel.html');

const G_ID = process.env.GOOGLE_CLIENT_ID || '', G_SECRET = process.env.GOOGLE_CLIENT_SECRET || '';
const G_EMAILS = String(process.env.GOOGLE_ALLOWED_EMAILS || '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
const PUBLIC_URL = String(process.env.ADMIN_PUBLIC_URL || '').replace(/\/+$/, '');
const GOOGLE = !!(G_ID && G_SECRET && G_EMAILS.length && PUBLIC_URL);
const G_AUTH = process.env.GOOGLE_AUTH_URL || 'https://accounts.google.com/o/oauth2/v2/auth';
const G_TOKEN = process.env.GOOGLE_TOKEN_URL || 'https://oauth2.googleapis.com/token';
if (!GOOGLE && (G_ID || G_SECRET || G_EMAILS.length)) console.warn('[admin-web] Login Google TIDAK aktif: butuh GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_ALLOWED_EMAILS, dan ADMIN_PUBLIC_URL.');

if (TOKEN.length < 16) { console.error('CLOUD_ADMIN_TOKEN wajib diisi (sama dengan cloud.env).'); process.exit(1); }
if (PASS.length < 8) { console.error('ADMIN_PASS wajib diisi (minimal 8 karakter).'); process.exit(1); }

// ---------- panel.html: ubah login token menjadi login sesi ----------
function buildPanel() {
  let h = fs.readFileSync(PANEL_FILE, 'utf8');
  const swap = (from, to) => { if (!h.includes(from)) throw new Error('panel.html berbeda dari yang diharapkan, bagian ini tidak ditemukan: ' + from.slice(0, 50)); h = h.replace(from, () => to); };
  swap("let TK='';try{TK=sessionStorage.getItem('adm')||''}catch(e){}", "let TK='session';");
  swap("function logout(){TK='';try{sessionStorage.removeItem('adm')}catch(e){}$('#app').hidden=true;$('#lg').hidden=false}",
       "function logout(){fetch('/logout',{method:'POST'}).catch(()=>{}).then(()=>{location.href='/login'})}");
  swap('Masukkan token admin (CLOUD_ADMIN_TOKEN). Token hanya disimpan di tab ini.', 'Memuat data… <a href="/">muat ulang</a>');
  if (!SHOW_NTF) swap('<button data-t="ntf">Notifikasi</button>', '');
  swap('</head>', '<style>#tk,#lb{display:none}</style></head>');
  if (ownerSso.enabled && (MONITOR_URL || MEMBER_URL)) {
    const a = (href, t) => `<a href="${href}" style="color:#fff;text-decoration:none;font:600 13px system-ui,sans-serif;padding:8px 14px;background:#4f46e5;border-radius:999px">${t}</a>`;
    swap('</body>', `<div style="position:fixed;right:16px;bottom:16px;display:flex;gap:8px;z-index:50">${MONITOR_URL ? a('/go/monitor', 'Buka Pulse Monitor') : ''}${MEMBER_URL ? a('/go/member', 'Buka Member') : ''}</div></body>`);
  }
  return h;
}
let PANEL;
try { PANEL = buildPanel(); } catch (e) { console.error('[admin-web]', e.message); process.exit(1); }

const LOGIN = `<!DOCTYPE html>
<html lang="id"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow">
<title>Masuk — Pulse Cloud</title>
<style>
:root{--ink:#0f172a;--mut:#64748b;--line:#d5dbe8;--on:#4f46e5}
*{box-sizing:border-box;margin:0}
body{min-height:100vh;display:grid;place-items:center;padding:20px;font:15px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:var(--ink);background:linear-gradient(135deg,#1d4ed8,#4f46e5 60%,#6d28d9)}
main{width:100%;max-width:380px;background:#fff;border-radius:18px;padding:28px 26px;box-shadow:0 18px 50px rgba(15,23,42,.35)}
h1{font-size:22px;margin-bottom:4px}p{color:var(--mut);font-size:13.5px;margin-bottom:18px}
label{display:block;font-size:12.5px;font-weight:600;color:var(--mut);margin:12px 0 4px}
input[type=text],input[type=password]{width:100%;font:inherit;padding:11px 12px;border:1px solid var(--line);border-radius:10px}
input:focus-visible,button:focus-visible{outline:3px solid #c7d2fe;outline-offset:1px;border-color:var(--on)}
.show{display:flex;align-items:center;gap:6px;font-weight:400;margin-top:10px}
button{width:100%;margin-top:18px;font:600 15px inherit;padding:12px;border:0;border-radius:10px;background:var(--on);color:#fff;cursor:pointer}
button:disabled{opacity:.6;cursor:wait}
.err{color:#dc2626;font-size:13px;min-height:20px;margin-top:10px}
.or{display:flex;align-items:center;gap:10px;color:var(--mut);font-size:12.5px;margin:16px 0 4px}.or:before,.or:after{content:"";flex:1;height:1px;background:var(--line)}
.gbtn{display:flex;align-items:center;justify-content:center;gap:10px;margin-top:12px;padding:11px;border:1px solid var(--line);border-radius:10px;background:#fff;color:var(--ink);font:600 15px inherit;text-decoration:none}
.gbtn:hover{border-color:var(--on)}.gbtn svg{width:18px;height:18px}
</style></head><body>
<main>
<h1>Pulse Cloud</h1><p>Masuk ke panel admin.</p>
<form id="f" autocomplete="on">
<label for="u">Username</label><input id="u" type="text" autocomplete="username" autocapitalize="off" spellcheck="false" required autofocus>
<label for="p">Password</label><input id="p" type="password" autocomplete="current-password" required>
<label class="show"><input id="s" type="checkbox"> Tampilkan password</label>
<div class="err" id="e" role="alert"></div>
<button id="b" type="submit">Masuk</button>
</form>
<!--GOOGLE-->
</main>
<script>
const $=s=>document.querySelector(s);
$('#s').onchange=()=>{$('#p').type=$('#s').checked?'text':'password'};
const E={denied:'Login Google dibatalkan.',state:'Sesi login Google kedaluwarsa, coba lagi.',gagal:'Login Google gagal, coba lagi.',notallowed:'Akun Google ini tidak diizinkan.',limit:'Terlalu banyak percobaan. Coba lagi beberapa menit lagi.'};
{const c=new URLSearchParams(location.search).get('e');if(c&&E[c])$('#e').textContent=E[c]}
$('#f').onsubmit=async ev=>{
  ev.preventDefault();$('#e').textContent='';$('#b').disabled=true;
  try{
    const r=await fetch('/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username:$('#u').value,password:$('#p').value})});
    const d=await r.json().catch(()=>({}));
    if(r.ok&&d.ok){location.href='/';return}
    $('#e').textContent=d.error||('Gagal ('+r.status+')');
  }catch(e){$('#e').textContent='Server tidak terjangkau.'}
  $('#b').disabled=false;
};
</script></body></html>`;

const GBTN = GOOGLE ? '<div class="or">atau</div><a class="gbtn" href="/auth/google"><svg viewBox="0 0 48 48" aria-hidden="true"><path fill="#EA4335" d="M24 9.5c3.5 0 6.6 1.2 9.1 3.6l6.8-6.8C35.8 2.4 30.3 0 24 0 14.6 0 6.5 5.4 2.6 13.2l7.9 6.1C12.4 13.6 17.7 9.5 24 9.5z"/><path fill="#4285F4" d="M46.5 24.5c0-1.6-.1-3.1-.4-4.5H24v9h12.7c-.6 3-2.3 5.5-4.8 7.2l7.6 5.9c4.4-4.1 7-10.1 7-17.6z"/><path fill="#FBBC05" d="M10.5 28.7A14.5 14.5 0 0 1 9.5 24c0-1.6.3-3.2.8-4.7l-7.9-6.1A24 24 0 0 0 0 24c0 3.9.9 7.5 2.6 10.8l7.9-6.1z"/><path fill="#34A853" d="M24 48c6.5 0 11.9-2.1 15.9-5.8l-7.6-5.9c-2.1 1.4-4.9 2.3-8.3 2.3-6.3 0-11.6-4.1-13.5-9.8l-7.9 6.1C6.5 42.6 14.6 48 24 48z"/></svg>Masuk dengan Google</a>' : '';
const LOGIN_HTML = LOGIN.replace('<!--GOOGLE-->', () => GBTN);

// ---------- util ----------
const SEC = { 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store' };
const CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'self'";
const json = (res, code, obj, extra) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', ...SEC, ...(extra || {}) }); res.end(JSON.stringify(obj)); };
const html = (res, body) => { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ...SEC, 'Content-Security-Policy': CSP }); res.end(body); };
const redirect = (res, to) => { res.writeHead(302, { Location: to, ...SEC }); res.end(); };
const clientIp = req => (TRUST && String(req.headers['x-forwarded-for'] || '').split(',')[0].trim()) || req.socket.remoteAddress || '?';
const isHttps = req => TRUST && String(req.headers['x-forwarded-proto'] || '').toLowerCase() === 'https';
const go = (res, to, extra) => { res.writeHead(302, { Location: to, ...SEC, ...(extra || {}) }); res.end(); };
const digest = s => crypto.createHash('sha256').update(String(s)).digest();
const same = (a, b) => crypto.timingSafeEqual(digest(a), digest(b));

function readBody(req, limit = 1e6) {
  return new Promise((resolve, reject) => {
    const chunks = []; let n = 0;
    req.on('data', c => { n += c.length; if (n > limit) { reject(new Error('too_large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

// ---------- sesi & pembatas percobaan login ----------
// Sesi disimpan ke sessions.json (0600) supaya restart service tidak memaksa login ulang.
// Yang tersimpan hanya hash SHA-256 dari id sesi, jadi isi file itu tidak bisa dipakai untuk masuk.
const SFILE = path.join(process.env.ADMIN_DATA_DIR || __dirname, 'sessions.json');
const hid = id => crypto.createHash('sha256').update(id).digest('hex');
const sessions = new Map(); // hash(id) -> kedaluwarsa (ms)
try { const o = JSON.parse(fs.readFileSync(SFILE, 'utf8')); for (const [k, v] of Object.entries(o)) if (/^[a-f0-9]{64}$/.test(k) && v > Date.now()) sessions.set(k, v); } catch (e) { /* belum ada */ }
let saveT = null;
function saveSessions() {
  if (saveT) return;
  saveT = setTimeout(() => {
    saveT = null;
    try { const tmp = SFILE + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(sessions)), { mode: 0o600 }); fs.renameSync(tmp, SFILE); }
    catch (e) { console.warn('[admin-web] sesi tidak bisa disimpan (tetap jalan, hanya di memori):', e.message); }
  }, 3000);
  saveT.unref();
}
const fails = new Map();    // ip -> { n, until }
const sidOf = req => { const m = /(?:^|;\s*)pas=([a-f0-9]{64})(?:;|$)/.exec(req.headers.cookie || ''); return m && m[1]; };
function newSessionCookie(req) {
  const id = crypto.randomBytes(32).toString('hex');
  sessions.set(hid(id), Date.now() + TTL); saveSessions();
  return `pas=${id}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${Math.floor(TTL / 1000)}${isHttps(req) ? '; Secure' : ''}`;
}
function authed(req) {
  const id = sidOf(req); if (!id) return false;
  const k = hid(id), exp = sessions.get(k);
  if (!exp || exp < Date.now()) { if (exp) { sessions.delete(k); saveSessions(); } return false; }
  sessions.set(k, Date.now() + TTL); // perpanjang selama dipakai (tersimpan ke disk berkala)
  saveSessions();
  return true;
}
setInterval(() => {
  const now = Date.now(); let ch = false;
  for (const [k, v] of sessions) if (v < now) { sessions.delete(k); ch = true; }
  for (const [k, v] of fails) if (v.until < now) fails.delete(k);
  if (ch) saveSessions();
}, 600e3).unref();

// ---------- proxy ke control plane ----------
function proxy(req, res, pathname, search) {
  readBody(req).then(body => {
    const headers = { Authorization: 'Bearer ' + TOKEN, 'Content-Type': req.headers['content-type'] || 'application/json', 'Content-Length': body.length };
    const r = http.request({ hostname: CLOUD.hostname, port: CLOUD.port || 80, path: pathname + search, method: req.method, headers, timeout: 20000 }, pr => {
      if (pr.statusCode === 401) { pr.resume(); return json(res, 502, { ok: false, error: 'CLOUD_ADMIN_TOKEN di server ini tidak cocok dengan control plane.' }); }
      res.writeHead(pr.statusCode, { 'Content-Type': pr.headers['content-type'] || 'application/json', ...(pr.headers['content-disposition'] ? { 'Content-Disposition': pr.headers['content-disposition'] } : {}), ...SEC });
      pr.pipe(res);
    });
    r.on('timeout', () => r.destroy(new Error('timeout')));
    r.on('error', () => { if (!res.headersSent) json(res, 502, { ok: false, error: 'Control plane tidak terjangkau (' + CLOUD.host + ').' }); });
    r.end(body);
  }).catch(() => json(res, 413, { ok: false, error: 'Permintaan terlalu besar.' }));
}

// ---------- router ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname.replace(/\/+$/, '') || '/';
  const m = req.method;
  try {
    if (p === '/healthz' && m === 'GET') return json(res, 200, { ok: true });

    if (p === '/login' && m === 'GET') return authed(req) ? redirect(res, '/') : html(res, LOGIN_HTML);

    // Satu klik dari Panel Admin ke Pulse Monitor / Member (token 60 detik, sekali pakai)
    if ((p === '/go/monitor' || p === '/go/member') && m === 'GET') {
      if (!authed(req)) return redirect(res, '/login');
      const base = p === '/go/monitor' ? MONITOR_URL : MEMBER_URL;
      if (!ownerSso.enabled || !base) return redirect(res, '/');
      return redirect(res, base + '/sso/owner?t=' + ownerSso.sign(p === '/go/monitor' ? 'monitor' : 'member'));
    }

    if (p === '/login' && m === 'POST') {
      const ip = clientIp(req), f = fails.get(ip);
      if (f && f.n >= 5 && f.until > Date.now()) return json(res, 429, { ok: false, error: 'Terlalu banyak percobaan. Coba lagi beberapa menit lagi.' });
      let b = {}; try { b = JSON.parse((await readBody(req, 10e3)).toString() || '{}'); } catch (e) { /* kosong */ }
      const okU = same(b.username || '', USER), okP = same(b.password || '', PASS); // keduanya selalu dihitung
      if (!(okU && okP)) {
        const cur = f && f.until > Date.now() ? f : { n: 0 };
        fails.set(ip, { n: cur.n + 1, until: Date.now() + 15 * 60e3 });
        return json(res, 401, { ok: false, error: 'Username atau password salah.' });
      }
      fails.delete(ip);
      return json(res, 200, { ok: true }, { 'Set-Cookie': newSessionCookie(req) });
    }

    if (p === '/auth/google' && m === 'GET') {
      if (!GOOGLE) return go(res, '/login');
      const state = crypto.randomBytes(16).toString('hex'), ver = crypto.randomBytes(32).toString('base64url');
      const q = new URLSearchParams({ client_id: G_ID, redirect_uri: PUBLIC_URL + '/auth/google/callback', response_type: 'code', scope: 'openid email', state,
        code_challenge: crypto.createHash('sha256').update(ver).digest('base64url'), code_challenge_method: 'S256', prompt: 'select_account' });
      // SameSite=Lax: cookie ini harus ikut saat Google mengarahkan balik ke callback
      return go(res, G_AUTH + '?' + q, { 'Set-Cookie': `pag=${state}.${ver}; HttpOnly; SameSite=Lax; Path=/auth/google; Max-Age=600${isHttps(req) ? '; Secure' : ''}` });
    }

    if (p === '/auth/google/callback' && m === 'GET') {
      if (!GOOGLE) return go(res, '/login');
      const ip = 'g:' + clientIp(req), f = fails.get(ip);
      const clr = 'pag=; HttpOnly; SameSite=Lax; Path=/auth/google; Max-Age=0';
      if (f && f.n >= 5 && f.until > Date.now()) return go(res, '/login?e=limit', { 'Set-Cookie': clr });
      const bad = (code) => { const cur = f && f.until > Date.now() ? f : { n: 0 }; fails.set(ip, { n: cur.n + 1, until: Date.now() + 15 * 60e3 }); return go(res, '/login?e=' + code, { 'Set-Cookie': clr }); };
      if (url.searchParams.get('error')) return go(res, '/login?e=denied', { 'Set-Cookie': clr });
      const ck = /(?:^|;\s*)pag=([a-f0-9]{32})\.([A-Za-z0-9_-]{43})(?:;|$)/.exec(req.headers.cookie || '');
      const st = url.searchParams.get('state') || '', code = url.searchParams.get('code') || '';
      if (!ck || !code || !st || !same(st, ck[1])) return bad('state');
      let c;
      try {
        const r = await fetch(G_TOKEN, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, signal: AbortSignal.timeout(10000),
          body: new URLSearchParams({ code, client_id: G_ID, client_secret: G_SECRET, redirect_uri: PUBLIC_URL + '/auth/google/callback', grant_type: 'authorization_code', code_verifier: ck[2] }) });
        const d = await r.json();
        if (!r.ok || !d.id_token) throw new Error('token ' + r.status);
        c = JSON.parse(Buffer.from(String(d.id_token).split('.')[1], 'base64url').toString()); // diterima langsung dari Google lewat HTTPS
      } catch (e) { console.warn('[admin-web] login Google gagal:', e.message); return bad('gagal'); }
      const email = String(c.email || '').toLowerCase();
      if (c.aud !== G_ID || !['https://accounts.google.com', 'accounts.google.com'].includes(c.iss) || !(c.exp * 1000 > Date.now()) || c.email_verified !== true) return bad('gagal');
      if (!G_EMAILS.includes(email)) { console.warn('[admin-web] login Google ditolak (tidak ada di daftar):', email); return bad('notallowed'); }
      fails.delete(ip);
      console.log('[admin-web] login Google:', email);
      // halaman perantara (bukan 302) supaya cookie SameSite=Strict ikut terkirim ke "/"
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ...SEC, 'Content-Security-Policy': CSP, 'Set-Cookie': [newSessionCookie(req), clr] });
      return res.end('<!DOCTYPE html><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=/"><a href="/">Lanjut</a>');
    }

    if (p === '/logout' && m === 'POST') {
      const id = sidOf(req); if (id) { sessions.delete(hid(id)); saveSessions(); }
      return json(res, 200, { ok: true }, { 'Set-Cookie': 'pas=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0' });
    }

    if ((p === '/' || p === '/panel') && m === 'GET') return authed(req) ? html(res, PANEL) : redirect(res, '/login');

    if (p.startsWith('/admin/')) {
      if (!authed(req)) return json(res, 401, { ok: false, error: 'Belum login.' });
      if (p.startsWith('/admin/provision')) return json(res, 403, { ok: false, error: 'Tidak tersedia dari panel.' }); // khusus provisioner
      if (!['GET', 'POST', 'PUT'].includes(m)) return json(res, 405, { ok: false, error: 'Metode tidak didukung.' });
      const origin = req.headers.origin;
      if (m !== 'GET' && origin) { let oh = ''; try { oh = new URL(origin).host; } catch (e) { /* abaikan */ } if (oh !== req.headers.host) return json(res, 403, { ok: false, error: 'Origin tidak cocok.' }); }
      return proxy(req, res, p, url.search);
    }

    return json(res, 404, { ok: false, error: 'Tidak ditemukan.' });
  } catch (e) {
    console.error('[admin-web]', e.message);
    if (!res.headersSent) json(res, 500, { ok: false, error: 'Kesalahan server.' });
  }
});

if (BIND !== '127.0.0.1' && BIND !== '::1' && !TRUST) console.warn('[admin-web] PERINGATAN: panel terbuka di ' + BIND + ' tanpa HTTPS, password login terkirim polos. Pakai ADMIN_BIND=127.0.0.1 + nginx HTTPS.');
server.listen(PORT, BIND, () => console.log(`[admin-web] panel admin di http://${BIND}:${PORT} · user: ${USER} · control plane: ${CLOUD.origin}`));
