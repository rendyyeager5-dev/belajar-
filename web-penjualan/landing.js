// Web jualan Pulse Billing, 1 file: halaman + penghubung ke control plane billing.
// Jalankan: CLOUD_URL=http://127.0.0.1:5000 CLOUD_ADMIN_TOKEN=xxxx node landing.js
// Token admin HANYA di server ini, tidak pernah ke browser. Tampilan ada di blok komentar paling bawah file ini.
try { require('dotenv').config(); } catch (e) {}
const express = require('express');
const fs = require('fs');
const crypto = require('crypto');
const CLOUD = (process.env.CLOUD_URL || 'http://127.0.0.1:5000').replace(/\/$/, '');
const TOKEN = process.env.CLOUD_ADMIN_TOKEN || '';
const PORT = process.env.LANDING_PORT || 3000;
// Pembayaran: 'manual' (transfer + konfirmasi, tanpa gateway) atau 'midtrans' (Snap). Bawaan: manual.
const PAY = String(process.env.PAY_PROVIDER || 'manual').toLowerCase();
const HOOK_SECRET = process.env.PAYMENT_WEBHOOK_SECRET || ''; // sama dengan di control plane
const MT_KEY = process.env.MIDTRANS_SERVER_KEY || '';
const MT_BASE = (process.env.MIDTRANS_BASE_URL || (String(process.env.MIDTRANS_ENV).toLowerCase() === 'production' ? 'https://app.midtrans.com' : 'https://app.sandbox.midtrans.com')).replace(/\/$/, '');
const PUBLIC_URL = (process.env.PUBLIC_URL || '').replace(/\/$/, ''); // mis. https://pulse.domainanda.com
const BANK_INFO = String(process.env.BANK_INFO || '').replace(/\\n/g, '\n').slice(0, 400); // teks rekening untuk mode manual
const src = fs.readFileSync(__filename, 'utf8');
const OPEN = '/*__HTM' + 'L__', CLOSE = '__HTM' + 'L__*/';
const HTML = src.slice(src.lastIndexOf(OPEN) + OPEN.length, src.lastIndexOf(CLOSE));
const app = express();
if (process.env.TRUST_PROXY === 'true') app.set('trust proxy', 1); // wajib true di belakang nginx, supaya batas per IP benar
app.use(express.json({ limit: '32kb' })); // notifikasi Midtrans bisa beberapa KB
app.get('/', (req, res) => res.type('html').send(HTML.replace('google:__GOOGLE__', 'google:' + (google.enabled ? 'true' : 'false'))));

const call = (p, opt = {}) => fetch(CLOUD + p, { ...opt, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + TOKEN } });

app.get('/api/plans', async (req, res) => {
  try {
    const r = await call('/admin/plans'); const d = await r.json();
    const list = (Array.isArray(d) ? d : (d.plans || [])).filter(p => p.active !== false);
    const pick = (p, ...k) => { for (const x of k) if (x in p) return p[x]; return undefined; }; // null = tanpa batas, undefined = tidak diketahui
    res.json({ plans: list.map(p => ({ id: p.id, name: p.name, price: p.price ?? p.priceMonthly, maxRouters: pick(p, 'maxRouters', 'routers'), maxClients: pick(p, 'maxClients', 'maxAccounts', 'accounts'), maxUsers: pick(p, 'maxUsers'), periodDays: p.periodDays })), taxPercent: Number(d.taxPercent) || 0 });
  } catch (e) { res.status(502).json({ ok: false, error: 'Server billing tidak terjangkau' }); }
});

// ---------- login Google (opsional) ----------
let google = { enabled: false };
try { google = require('../shared/google-oauth')({ clientId: process.env.GOOGLE_CLIENT_ID, clientSecret: process.env.GOOGLE_CLIENT_SECRET, redirectUri: PUBLIC_URL ? PUBLIC_URL + '/auth/google/callback' : '', cookiePath: '/auth/google' }); }
catch (e) { if (process.env.GOOGLE_CLIENT_ID) console.warn('Login Google TIDAK aktif: folder ../shared tidak ditemukan.'); }
if (!google.enabled && (process.env.GOOGLE_CLIENT_ID || process.env.GOOGLE_CLIENT_SECRET)) console.warn('Login Google TIDAK aktif: butuh GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, dan PUBLIC_URL.');
const SSO = process.env.SSO_SECRET || TOKEN; // SSO_SECRET sama dengan cloud.env; bila kosong dipakai token admin
const claims = new Map(); // hasil login Google, diambil browser sekali lewat /api/google/claim
const newClaim = (o, ttl) => { const id = crypto.randomBytes(24).toString('hex'); claims.set(id, { ...o, exp: Date.now() + ttl }); return id; };
setInterval(() => { const n = Date.now(); for (const [k, v] of claims) if (v.exp < n) claims.delete(k); }, 60e3).unref();

app.get('/auth/google', (req, res) => {
  if (!google.enabled) return res.redirect('/');
  const g = google.begin(req, req.secure || PUBLIC_URL.startsWith('https://'));
  res.setHeader('Set-Cookie', g.cookie); res.setHeader('Cache-Control', 'no-store'); res.redirect(g.location);
});
app.get('/auth/google/callback', async (req, res) => {
  if (!google.enabled) return res.redirect('/');
  res.setHeader('Set-Cookie', google.clearCookie); res.setHeader('Cache-Control', 'no-store');
  if (limited('gcb:' + req.ip, 30, 600e3)) return res.redirect('/?ge=gagal');
  let who;
  try { who = await google.finish(req, new URL(req.originalUrl, 'http://x').searchParams); }
  catch (e) { if (e.code === 'gagal') console.warn('login Google gagal:', e.message); return res.redirect('/?ge=' + (e.code === 'denied' || e.code === 'state' ? e.code : 'gagal')); }
  try {
    const r = await fetch(CLOUD + '/sso/google', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + SSO }, body: JSON.stringify({ email: who.email, hours: 12 }), signal: AbortSignal.timeout(15000) });
    const d = await r.json().catch(() => ({}));
    if (r.status === 200 && d.session) return res.redirect('/?g=' + newClaim({ session: d.session }, 60e3));                 // akun sudah ada: masuk
    if (r.status === 404) return res.redirect('/?g=' + newClaim({ email: who.email, name: who.name }, 15 * 60e3));            // belum ada: lanjut daftar (isi WA + OTP)
    if (r.status === 409) return res.redirect('/?ge=unverified');
    console.warn('SSO ditolak control plane (' + r.status + ')'); res.redirect('/?ge=gagal');
  } catch (e) { res.redirect('/?ge=gagal'); }
});
app.post('/api/google/claim', (req, res) => {
  if (limited('gclaim:' + req.ip, 30, 600e3)) return res.status(429).json({ ok: false, error: 'Terlalu banyak percobaan, coba lagi nanti' });
  const id = String((req.body || {}).g || ''), c = /^[a-f0-9]{48}$/.test(id) ? claims.get(id) : null;
  if (!c || c.exp < Date.now()) { claims.delete(id); return res.status(410).json({ ok: false, error: 'Sesi Google kedaluwarsa, ulangi dari awal.' }); }
  if (c.session) { claims.delete(id); return res.json({ ok: true, session: c.session }); }
  res.json({ ok: true, signup: { email: c.email, name: c.name } });
});

// ---------- pendaftaran: wajib verifikasi kode OTP WhatsApp ----------
const passErr = (r, d, fb) => (r.status === 401 ? 'Server billing menolak token admin' : (d && d.error) || fb);
app.post('/api/signup/start', async (req, res) => {
  const b = req.body || {};
  if (limited('su:' + req.ip, 8, 3600e3)) return res.status(429).json({ ok: false, error: 'Terlalu banyak percobaan, coba lagi nanti' });
  if (b.website) return res.json({ ok: true, signupId: 'sgn_x', phone: '' }); // honeypot
  const name = String(b.name || '').trim().slice(0, 80), phone = String(b.phone || '').replace(/[^\d+]/g, '').slice(0, 20), planId = String(b.planId || '');
  let email, password, emailVerified = false, gc = null;
  if (b.g) {
    gc = claims.get(String(b.g));
    if (!gc || gc.exp < Date.now() || gc.session) return res.status(410).json({ ok: false, error: 'Sesi Google kedaluwarsa, ulangi dari awal.' });
    email = gc.email; emailVerified = true;                       // email dari Google, bukan dari isian pengguna
  } else {
    email = String(b.email || '').trim().slice(0, 120); password = String(b.password || '');
    if (!/^\S+@\S+\.\S+$/.test(email)) return res.status(400).json({ ok: false, error: 'Nama dan email wajib valid' });
    if (password.length < 8 || password.length > 200) return res.status(400).json({ ok: false, error: 'Kata sandi minimal 8 karakter' });
  }
  if (!name) return res.status(400).json({ ok: false, error: 'Nama dan email wajib valid' });
  try {
    const r = await call('/admin/signup/start', { method: 'POST', body: JSON.stringify({ name, email, phone, planId, password, emailVerified, trialDays: Math.min(+b.trialDays || 14, 30) }) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) return res.status(r.status === 401 ? 502 : r.status).json({ ok: false, error: passErr(r, d, 'Gagal memulai pendaftaran') });
    if (gc) claims.delete(String(b.g));
    res.json({ ok: true, signupId: d.signupId, phone: d.phone });
  } catch (e) { res.status(502).json({ ok: false, error: 'Server billing tidak terjangkau' }); }
});
app.post('/api/signup/resend', async (req, res) => {
  if (limited('sur:' + req.ip, 6, 3600e3)) return res.status(429).json({ ok: false, error: 'Terlalu banyak percobaan, coba lagi nanti' });
  try {
    const r = await call('/admin/signup/resend', { method: 'POST', body: JSON.stringify({ signupId: String((req.body || {}).signupId || '') }) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) return res.status(r.status === 401 ? 502 : r.status).json({ ok: false, error: passErr(r, d, 'Gagal mengirim ulang kode') });
    res.json({ ok: true, phone: d.phone });
  } catch (e) { res.status(502).json({ ok: false, error: 'Server billing tidak terjangkau' }); }
});
app.post('/api/signup/verify', async (req, res) => {
  if (limited('suv:' + req.ip, 30, 600e3)) return res.status(429).json({ ok: false, error: 'Terlalu banyak percobaan, coba lagi nanti' });
  const b = req.body || {};
  try {
    const r = await call('/admin/signup/verify', { method: 'POST', body: JSON.stringify({ signupId: String(b.signupId || ''), code: String(b.code || '') }) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) return res.status(r.status === 401 ? 502 : r.status).json({ ok: false, error: passErr(r, d, 'Verifikasi gagal') });
    res.json({ ok: true, token: d.token || null, session: d.session || null });
  } catch (e) { res.status(502).json({ ok: false, error: 'Server billing tidak terjangkau' }); }
});

// ---------- langganan & pembayaran ----------
// kredensial portal: sesi login (pmt_...) dari email + kata sandi. Token lisensi (pls_...) tetap diterima untuk kompatibilitas.
const TOKEN_RE = /^(pls_[0-9a-f]{48}|pmt_[A-Za-z0-9_-]{10,200}\.[0-9a-f]{64})$/;
const lim = new Map();
const limited = (key, max, ms) => { const n = Date.now(); const a = (lim.get(key) || []).filter(t => n - t < ms); if (a.length >= max) { lim.set(key, a); return true; } a.push(n); lim.set(key, a); return false; };
setInterval(() => { const n = Date.now(); for (const [k, a] of lim) if (!a.some(t => n - t < 3600e3)) lim.delete(k); }, 600e3).unref();
// panggilan atas nama tenant (token tenant, bukan token admin)
const asTenant = (p, tok, opt = {}) => fetch(CLOUD + p, { ...opt, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + tok } });
const readTok = (req, res) => {
  const tok = String((req.body || {}).token || '').trim();
  if (!TOKEN_RE.test(tok)) { res.status(401).json({ ok: false, error: 'Sesi tidak valid, silakan masuk lagi' }); return null; }
  return tok;
};

// login pelanggan: email + kata sandi akun -> sesi portal (12 jam)
app.post('/api/login', async (req, res) => {
  if (limited('login:' + req.ip, 20, 600e3)) return res.status(429).json({ ok: false, error: 'Terlalu banyak percobaan, coba lagi nanti' });
  const b = req.body || {}, email = String(b.email || '').trim().slice(0, 200), password = String(b.password || '').slice(0, 200);
  if (!/^\S+@\S+\.\S+$/.test(email) || !password) return res.status(401).json({ ok: false, error: 'Email atau kata sandi salah' });
  try {
    const r = await fetch(CLOUD + '/portal/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password, hours: 12 }) });
    const d = await r.json().catch(() => ({}));
    if (r.status === 401) return res.status(401).json({ ok: false, error: 'Email atau kata sandi salah' });
    if (r.status === 429) return res.status(429).json({ ok: false, error: 'Terlalu banyak percobaan, coba lagi nanti' });
    if (!r.ok || !d.session) return res.status(502).json({ ok: false, error: 'Server billing bermasalah' });
    res.json({ ok: true, session: d.session });
  } catch (e) { res.status(502).json({ ok: false, error: 'Server billing tidak terjangkau' }); }
});

// status langganan (portal)
app.post('/api/portal', async (req, res) => {
  if (limited('portal:' + req.ip, 30, 600e3)) return res.status(429).json({ ok: false, error: 'Terlalu banyak percobaan, coba lagi nanti' });
  const tok = readTok(req, res); if (!tok) return;
  try {
    const r = await asTenant('/portal/me', tok); const d = await r.json();
    if (r.status === 401) return res.status(401).json({ ok: false, error: 'Sesi berakhir, silakan masuk lagi' });
    if (!r.ok) return res.status(502).json({ ok: false, error: 'Server billing bermasalah' });
    res.json({ ...d, pay: PAY });
  } catch (e) { res.status(502).json({ ok: false, error: 'Server billing tidak terjangkau' }); }
});

// buat invoice lalu arahkan ke pembayaran
app.post('/api/pay', async (req, res) => {
  if (limited('pay:' + req.ip, 10, 600e3)) return res.status(429).json({ ok: false, error: 'Terlalu banyak percobaan, coba lagi nanti' });
  const tok = readTok(req, res); if (!tok) return;
  const b = req.body || {};
  try {
    const r = await asTenant('/portal/invoice', tok, { method: 'POST', body: JSON.stringify({ planId: b.planId ? String(b.planId) : undefined, months: +b.months === 12 ? 12 : 1 }) });
    const d = await r.json();
    if (r.status === 401) return res.status(401).json({ ok: false, error: 'Sesi berakhir, silakan masuk lagi' });
    if (!r.ok) return res.status(r.status === 400 ? 400 : 502).json({ ok: false, error: d.error === 'plan_invalid' ? 'Paket tidak tersedia' : 'Gagal membuat invoice' });
    const inv = d.invoice;
    if (PAY === 'midtrans') {
      if (!MT_KEY) return res.status(503).json({ ok: false, error: 'Pembayaran online belum dikonfigurasi' });
      const body = {
        transaction_details: { order_id: inv.id + '-' + Date.now().toString(36), gross_amount: inv.amount },
        item_details: [{ id: d.plan.id, price: inv.amount, quantity: 1, name: ('Pulse ' + d.plan.name + ' ' + (inv.periodDays > 100 ? '1 tahun' : inv.periodDays + ' hari')).slice(0, 50) }],
        customer_details: { first_name: String(d.tenant.name || 'Pelanggan').slice(0, 40), email: d.tenant.email || undefined },
      };
      if (PUBLIC_URL) body.callbacks = { finish: PUBLIC_URL + '/' };
      const m = await fetch(MT_BASE + '/snap/v1/transactions', { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: 'Basic ' + Buffer.from(MT_KEY + ':').toString('base64') }, body: JSON.stringify(body), signal: AbortSignal.timeout(15000) });
      const md = await m.json().catch(() => ({}));
      if (!m.ok || !md.redirect_url) { console.error('[midtrans] gagal membuat transaksi:', m.status, JSON.stringify(md).slice(0, 300)); return res.status(502).json({ ok: false, error: 'Gagal membuka halaman pembayaran' }); }
      return res.json({ ok: true, provider: 'midtrans', redirectUrl: md.redirect_url, invoice: inv });
    }
    res.json({ ok: true, provider: 'manual', invoice: inv, bank: BANK_INFO });
  } catch (e) { console.error('[pay]', e && e.message); res.status(502).json({ ok: false, error: 'Server billing tidak terjangkau' }); }
});

// notifikasi dari Midtrans -> diverifikasi -> diteruskan ke control plane (/webhook/payment)
const safeHexEq = (a, b) => { try { const x = Buffer.from(String(a), 'hex'), y = Buffer.from(String(b), 'hex'); return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y); } catch (e) { return false; } };
app.post('/api/midtrans/notify', async (req, res) => {
  const n = req.body || {};
  if (PAY !== 'midtrans' || !MT_KEY || !HOOK_SECRET) return res.status(503).json({ ok: false });
  const expect = crypto.createHash('sha512').update(String(n.order_id) + String(n.status_code) + String(n.gross_amount) + MT_KEY).digest('hex');
  if (!safeHexEq(n.signature_key, expect)) return res.status(401).json({ ok: false, error: 'bad_signature' });
  const paid = n.transaction_status === 'settlement' || (n.transaction_status === 'capture' && n.fraud_status === 'accept');
  if (!paid) return res.json({ ok: true, ignored: true });
  const invId = String(n.order_id).split('-')[0];
  try {
    const ir = await call('/admin/invoices/' + encodeURIComponent(invId)); const id = await ir.json();
    if (!ir.ok || !id.invoice) return res.status(404).json({ ok: false, error: 'invoice_not_found' });
    if (Math.round(parseFloat(n.gross_amount)) !== id.invoice.amount) { console.error('[midtrans] nominal tidak cocok untuk', invId, n.gross_amount, id.invoice.amount); return res.status(400).json({ ok: false, error: 'amount_mismatch' }); }
    const raw = JSON.stringify({ invoiceId: invId, status: 'paid', ref: 'midtrans:' + String(n.transaction_id || n.order_id).slice(0, 80) });
    const wr = await fetch(CLOUD + '/webhook/payment', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-signature': crypto.createHmac('sha256', HOOK_SECRET).update(raw).digest('hex') }, body: raw });
    if (!wr.ok) { console.error('[midtrans] control plane menolak:', wr.status); return res.status(502).json({ ok: false }); } // Midtrans akan mengulang
    res.json({ ok: true });
  } catch (e) { console.error('[midtrans] notify:', e && e.message); res.status(502).json({ ok: false }); }
});

if (!TOKEN) console.warn('CLOUD_ADMIN_TOKEN belum diisi, pendaftaran akan gagal.');
if (PAY === 'midtrans' && (!MT_KEY || !HOOK_SECRET)) console.warn('PAY_PROVIDER=midtrans butuh MIDTRANS_SERVER_KEY dan PAYMENT_WEBHOOK_SECRET.');
app.listen(PORT, () => console.log('Web jualan Pulse di http://localhost:' + PORT));

/*__HTML__<!DOCTYPE html>
<html lang="id">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="theme-color" content="#4f46e5"><link rel="icon" type="image/png" sizes="32x32" href="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAWfmNhQlgAABZ+anVtYgAAAB5qdW1kYzJwYQARABCAAACqADibcQNjMnBhAAAAFlhqdW1iAAAAR2p1bWRjMm1hABEAEIAAAKoAOJtxA3VybjpjMnBhOjVjMWM1YTRmLWRhOGYtNGVhOC05MzU3LTA3OTE0NzcwNDI4NgAAAAOTanVtYgAAAClqdW1kYzJhcwARABCAAACqADibcQNjMnBhLmFzc2VydGlvbnMAAAAAuGp1bWIAAABEanVtZGNib3IAEQAQgAAAqgA4m3ETYzJwYS5pbmdyZWRpZW50LnYzAAAAABhjMnNoqDZrq+G8Vgz191HJxaPU9gAAAGxjYm9yo2lkYzpmb3JtYXRpaW1hZ2UvcG5namluc3RhbmNlSUR4LHhtcDppaWQ6OTgzYjE5NGUtOTk0Mi00N2MyLWExOWYtNTk1ZWE0NTE2ZjQ4bHJlbGF0aW9uc2hpcGhwYXJlbnRPZgAAAeJqdW1iAAAAQWp1bWRjYm9yABEAEIAAAKoAOJtxE2MycGEuYWN0aW9ucy52MgAAAAAYYzJzaK8KNgdopJCKYljJn0HGXCIAAAGZY2JvcqJnYWN0aW9uc4KiZmFjdGlvbmtjMnBhLm9wZW5lZGpwYXJhbWV0ZXJzoWtpbmdyZWRpZW50c4GiY3VybHgtc2VsZiNqdW1iZj1jMnBhLmFzc2VydGlvbnMvYzJwYS5pbmdyZWRpZW50LnYzZGhhc2hYICl8RP/benO461VrOFQ/QRH0lTzGmLR+QhOqmS3CV2fbpGZhY3Rpb254HWNvbS5hbnRocm9waWMuY2xhdWRlLnByb3ZpZGVkanBhcmFtZXRlcnOheB9jb20uYW50aHJvcGljLm9yaWdpbi1jb25maWRlbmNlZ3Vua25vd25rZGVzY3JpcHRpb254ZkNsYXVkZSBwcm92aWRlZCB0aGlzIGZpbGUgYXQgdGhlIHJlcXVlc3Qgb2YgYSB1c2VyIGFuZCBtYXkgaGF2ZSBjcmVhdGVkIG9yIG1vZGlmaWVkIHRoZSBmaWxlIGNvbnRlbnRzLm1zb2Z0d2FyZUFnZW50oWRuYW1lZkNsYXVkZXJhbGxBY3Rpb25zSW5jbHVkZWT1AAAAyGp1bWIAAABAanVtZGNib3IAEQAQgAAAqgA4m3ETYzJwYS5oYXNoLmRhdGEAAAAAGGMyc2hqbF36FneMFRfiuoSY8d0YAAAAgGNib3KlY2FsZ2ZzaGEyNTZjcGFkTQAAAAAAAAAAAAAAAABkaGFzaFggCJBj8+1L81EQlh2O7PVoNqaartf6QABh8Or8ov/VfllkbmFtZW5qdW1iZiBtYW5pZmVzdGpleGNsdXNpb25zgaJlc3RhcnQYIWZsZW5ndGgZFooAAAI+anVtYgAAACdqdW1kYzJjbAARABCAAACqADibcQNjMnBhLmNsYWltLnYyAAAAAg9jYm9ypWNhbGdmc2hhMjU2aXNpZ25hdHVyZXhNc2VsZiNqdW1iZj0vYzJwYS91cm46YzJwYTo1YzFjNWE0Zi1kYThmLTRlYTgtOTM1Ny0wNzkxNDc3MDQyODYvYzJwYS5zaWduYXR1cmVqaW5zdGFuY2VJRHgseG1wOmlpZDo2NDM4NDIyZS1mMjcyLTRmNjQtYjNjNC0wNzExMDk0ODFiZDByY3JlYXRlZF9hc3NlcnRpb25zg6JjdXJseC1zZWxmI2p1bWJmPWMycGEuYXNzZXJ0aW9ucy9jMnBhLmluZ3JlZGllbnQudjNkaGFzaFggKXxE/9t6c7jrVWs4VD9BEfSVPMaYtH5CE6qZLcJXZ9uiY3VybHgqc2VsZiNqdW1iZj1jMnBhLmFzc2VydGlvbnMvYzJwYS5hY3Rpb25zLnYyZGhhc2hYILpqwGXabExxUFLfWm0KenpsenwRUaXfhIwdQ3AVcpu+omN1cmx4KXNlbGYjanVtYmY9YzJwYS5hc3NlcnRpb25zL2MycGEuaGFzaC5kYXRhZGhhc2hYIPyh5jGmF0szrI5gxh7ufjnLOe6fsHp8TF2o3xmA+S2vdGNsYWltX2dlbmVyYXRvcl9pbmZvo2RuYW1lb0FudGhyb3BpYyBGaWxlc2d2ZXJzaW9uZTEuMC4wa3NwZWNWZXJzaW9uZTIuNC4wAAAQOGp1bWIAAAAoanVtZGMyY3MAEQAQgAAAqgA4m3EDYzJwYS5zaWduYXR1cmUAAAAQCGNib3LShFkCEqIBJhghWQIKMIICBjCCAY2gAwIBAgIUQOWgCu7COdC+uIP6BkIFPWdVEwAwCgYIKoZIzj0EAwMwSTEXMBUGA1UEChMOQW50aHJvcGljLCBQQkMxLjAsBgNVBAMTJUFudGhyb3BpYyBDb250ZW50IENyZWRlbnRpYWxzIFJvb3QgQ0EwHhcNMjYwODA3MTg0MzU2WhcNMjgwODA2MTk0MzU2WjBEMRcwFQYDVQQKEw5BbnRocm9waWMsIFBCQzEpMCcGA1UEAxMgQW50aHJvcGljIENsYXVkZSBDb250ZW50IFNpZ25pbmcwWTATBgcqhkjOPQIBBggqhkjOPQMBBwNCAASYegpry1AYBRTVNL1CpTlbROnY3dey+UrsF9C3phYrATN3ZHf93Mo8RQN0KOUuOn19P4oWNFWe5n2/She9N7eTo1gwVjAOBgNVHQ8BAf8EBAMCB4AwFQYDVR0lBA4wDAYKKwYBBAGD6F4CATAMBgNVHRMBAf8EAjAAMB8GA1UdIwQYMBaAFM5R4gSBTmRbI/jjxM+aPpzB11zCMAoGCCqGSM49BAMDA2cAMGQCMDFzHRSeAXrSy1WOzkbhPZ6Km2wGTmZ/2gK18k8BQGXyqz88Rdrz6CTX9flAnYNVxgIwcF9c3fVhqmJKpi+UhasNUMko69cyX6STPfta3Q8EjyzDjzoyrol46FP6VFHhvUcJoWNwYWRZDZ4AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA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"><link rel="apple-touch-icon" href="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAMAAAADACAYAAABS3GwHAAAWfmNhQlgAABZ+anVtYgAAAB5qdW1kYzJwYQARABCAAACqADibcQNjMnBhAAAAFlhqdW1iAAAAR2p1bWRjMm1hABEAEIAAAKoAOJtxA3VybjpjMnBhOmE4N2NjYzhjLWJhZDMtNGM2NS1iMTI4LWRiOGYwMjI1N2Y3ZQAAAAOTanVtYgAAAClqdW1kYzJhcwARABCAAACqADibcQNjMnBhLmFzc2VydGlvbnMAAAAAuGp1bWIAAABEanVtZGNib3IAEQAQgAAAqgA4m3ETYzJwYS5pbmdyZWRpZW50LnYzAAAAABhjMnNoN4BxklXhQ9c4AB+0rNYPCQAAAGxjYm9yo2lkYzpmb3JtYXRpaW1hZ2UvcG5namluc3RhbmNlSUR4LHhtcDppaWQ6YTcxNDA5MzMtZTUyNC00MzIwLWFhOWQtMjg1NzFjOGI3YTgybHJlbGF0aW9uc2hpcGhwYXJlbnRPZgAAAeJqdW1iAAAAQWp1bWRjYm9yABEAEIAAAKoAOJtxE2MycGEuYWN0aW9ucy52MgAAAAAYYzJzaCojjo+ADayw4R/H1Dqu3BUAAAGZY2JvcqJnYWN0aW9uc4KiZmFjdGlvbmtjMnBhLm9wZW5lZGpwYXJhbWV0ZXJzoWtpbmdyZWRpZW50c4GiY3VybHgtc2VsZiNqdW1iZj1jMnBhLmFzc2VydGlvbnMvYzJwYS5pbmdyZWRpZW50LnYzZGhhc2hYIDpFaxetOALz3ezPIihPWHmiegEjldGvhd+aeOrQhj4DpGZhY3Rpb254HWNvbS5hbnRocm9waWMuY2xhdWRlLnByb3ZpZGVkanBhcmFtZXRlcnOheB9jb20uYW50aHJvcGljLm9yaWdpbi1jb25maWRlbmNlZ3Vua25vd25rZGVzY3JpcHRpb254ZkNsYXVkZSBwcm92aWRlZCB0aGlzIGZpbGUgYXQgdGhlIHJlcXVlc3Qgb2YgYSB1c2VyIGFuZCBtYXkgaGF2ZSBjcmVhdGVkIG9yIG1vZGlmaWVkIHRoZSBmaWxlIGNvbnRlbnRzLm1zb2Z0d2FyZUFnZW50oWRuYW1lZkNsYXVkZXJhbGxBY3Rpb25zSW5jbHVkZWT1AAAAyGp1bWIAAABAanVtZGNib3IAEQAQgAAAqgA4m3ETYzJwYS5oYXNoLmRhdGEAAAAAGGMyc2hOHHJvoeZxCfI/XjrjmwcsAAAAgGNib3KlY2FsZ2ZzaGEyNTZjcGFkTQAAAAAAAAAAAAAAAABkaGFzaFggbW821kvezMQTsJxJnqLfiacR2ihjLI8242yYmiaPEf1kbmFtZW5qdW1iZiBtYW5pZmVzdGpleGNsdXNpb25zgaJlc3RhcnQYIWZsZW5ndGgZFooAAAI+anVtYgAAACdqdW1kYzJjbAARABCAAACqADibcQNjMnBhLmNsYWltLnYyAAAAAg9jYm9ypWNhbGdmc2hhMjU2aXNpZ25hdHVyZXhNc2VsZiNqdW1iZj0vYzJwYS91cm46YzJwYTphODdjY2M4Yy1iYWQzLTRjNjUtYjEyOC1kYjhmMDIyNTdmN2UvYzJwYS5zaWduYXR1cmVqaW5zdGFuY2VJRHgseG1wOmlpZDpmOTllZjZjOS01ZTFlLTQ4YTUtYjM5Yy05NDBjN2I4YTJhNWFyY3JlYXRlZF9hc3NlcnRpb25zg6JjdXJseC1zZWxmI2p1bWJmPWMycGEuYXNzZXJ0aW9ucy9jMnBhLmluZ3JlZGllbnQudjNkaGFzaFggOkVrF604AvPd7M8iKE9YeaJ6ASOV0a+F35p46tCGPgOiY3VybHgqc2VsZiNqdW1iZj1jMnBhLmFzc2VydGlvbnMvYzJwYS5hY3Rpb25zLnYyZGhhc2hYIAcMLRQOshLxQHSzbHl1XatXL6OxaM50bWr3LUNdPf/5omN1cmx4KXNlbGYjanVtYmY9YzJwYS5hc3NlcnRpb25zL2MycGEuaGFzaC5kYXRhZGhhc2hYICtC4aP+I2WqRaI3fkgXnkWCscCll95t/BkDtzFxdE4LdGNsYWltX2dlbmVyYXRvcl9pbmZvo2RuYW1lb0FudGhyb3BpYyBGaWxlc2d2ZXJzaW9uZTEuMC4wa3NwZWNWZXJzaW9uZTIuNC4wAAAQOGp1bWIAAAAoanVtZGMyY3MAEQAQgAAAqgA4m3EDYzJwYS5zaWduYXR1cmUAAAAQCGNib3LShFkCEqIBJhghWQIKMIICBjCCAY2gAwIBAgIUQOWgCu7COdC+uIP6BkIFPWdVEwAwCgYIKoZIzj0EAwMwSTEXMBUGA1UEChMOQW50aHJvcGljLCBQQkMxLjAsBgNVBAMTJUFudGhyb3BpYyBDb250ZW50IENyZWRlbnRpYWxzIFJvb3QgQ0EwHhcNMjYwODA3MTg0MzU2WhcNMjgwODA2MTk0MzU2WjBEMRcwFQYDVQQKEw5BbnRocm9waWMsIFBCQzEpMCcGA1UEAxMgQW50aHJvcGljIENsYXVkZSBDb250ZW50IFNpZ25pbmcwWTATBgcqhkjOPQIBBggqhkjOPQMBBwNCAASYegpry1AYBRTVNL1CpTlbROnY3dey+UrsF9C3phYrATN3ZHf93Mo8RQN0KOUuOn19P4oWNFWe5n2/She9N7eTo1gwVjAOBgNVHQ8BAf8EBAMCB4AwFQYDVR0lBA4wDAYKKwYBBAGD6F4CATAMBgNVHRMBAf8EAjAAMB8GA1UdIwQYMBaAFM5R4gSBTmRbI/jjxM+aPpzB11zCMAoGCCqGSM49BAMDA2cAMGQCMDFzHRSeAXrSy1WOzkbhPZ6Km2wGTmZ/2gK18k8BQGXyqz88Rdrz6CTX9flAnYNVxgIwcF9c3fVhqmJKpi+UhasNUMko69cyX6STPfta3Q8EjyzDjzoyrol46FP6VFHhvUcJoWNwYWRZDZ4AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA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">
<title>Pulse Billing — Aplikasi Billing RT/RW Net &amp; Monitoring MikroTik</title>
<meta name="description" content="Aplikasi billing dan monitoring MikroTik untuk pengusaha ISP &amp; RT/RW Net: invoice otomatis, pengingat WhatsApp, auto isolir, kuitansi. Mulai Rp 79.999 per bulan, gratis trial 14 hari.">
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:wght@500;600&family=Inter:wght@400;500;600;700;800&display=swap" media="print" onload="this.media='all'"><noscript><link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:wght@500;600&family=Inter:wght@400;500;600;700;800&display=swap"></noscript>
<script>document.documentElement.className="js"</script>
<style>
:root{--ink:#1f2937;--ink2:#64748b;--paper:#f3f5fb;--card:#fff;--line:#e2e7f2;--on:#4f46e5;--on-d:#4338ca;--warn:#ffc928;--bad:#E5484D;--r:16px}
*{box-sizing:border-box;margin:0}html{scroll-behavior:smooth}
body{font-family:'Inter',system-ui,sans-serif;color:#0f172a;background:var(--paper);line-height:1.6;font-feature-settings:'cv11','ss01';overflow-x:hidden}
h1,h2,h3,.disp{font-family:'Inter',system-ui,sans-serif;line-height:1.08;letter-spacing:-.02em}
a{color:inherit}.wrap{max-width:1120px;margin:0 auto;padding:0 22px}
section{padding:96px 0}

nav{position:sticky;top:0;z-index:20;background:linear-gradient(90deg,#1d4ed8,#4f46e5);color:#fff;transition:box-shadow .3s}nav .logo{color:#fff}.logo img{width:30px;height:30px;border-radius:8px}
nav.s{box-shadow:0 6px 20px -8px rgba(15,23,42,.5)}nav .wrap{display:flex;align-items:center;justify-content:space-between;height:64px}
.logo{font:800 22px 'Inter';display:flex;align-items:center;gap:8px;text-decoration:none}
.logo i{width:10px;height:10px;border-radius:50%;background:var(--on);box-shadow:0 0 0 0 var(--on);animation:ping 1.8s infinite}
@keyframes ping{70%{box-shadow:0 0 0 12px rgba(255,201,40,0)}100%{box-shadow:0 0 0 0 rgba(255,201,40,0)}}
nav ul{display:flex;gap:26px;list-style:none;font-weight:500;font-size:15px}nav ul a{text-decoration:none;color:rgba(255,255,255,.8)}nav ul a:hover{color:#fff}
.btn{display:inline-block;border:0;cursor:pointer;font:600 15px 'Inter';padding:12px 22px;border-radius:8px;background:#343a40;color:#fff;text-decoration:none;transition:transform .2s,box-shadow .2s}
.btn:hover{transform:translateY(-2px);box-shadow:0 10px 24px rgba(15,23,42,.25)}.btn.on{background:linear-gradient(135deg,#4f46e5,#4338ca);color:#fff}nav .btn.on,.hero .btn.on{background:#fff;color:#4338ca}.hero .btn.ghost{color:#fff;box-shadow:inset 0 0 0 1.5px rgba(255,255,255,.7)}.btn.ghost{background:transparent;color:var(--ink);box-shadow:inset 0 0 0 1.5px var(--ink)}

.hero{padding:72px 0 100px;position:relative;overflow:hidden;color:#fff;background:linear-gradient(155deg,#3b82f6 0%,#3b55d9 45%,#3730a3 100%)}.hero h1{color:#fff}.hero .wrap{display:grid;grid-template-columns:1.05fr .95fr;gap:48px;align-items:center}
.ecg{position:absolute;left:0;right:0;top:50%;width:100%;height:160px;transform:translateY(-50%);opacity:.5;pointer-events:none}
.ecg path{fill:none;stroke:rgba(255,255,255,.4);stroke-width:2;stroke-dasharray:1400;stroke-dashoffset:1400;animation:draw 5s linear infinite}
@keyframes draw{to{stroke-dashoffset:-1400}}
h1{font-size:clamp(38px,5.4vw,68px);font-weight:800}
h1 span{display:inline-block;animation:rise .8s cubic-bezier(.2,.8,.2,1) both}
@keyframes rise{from{opacity:0;transform:translateY(40px) rotate(2deg)}}
.hero p.lead{font-size:18px;color:rgba(255,255,255,.88);margin:22px 0 30px;max-width:46ch;animation:rise .8s .5s both}
.hero .cta{display:flex;gap:12px;flex-wrap:wrap;animation:rise .8s .65s both}
.ledger{position:relative;background:#fff;color:#0f172a;border-radius:16px;padding:22px;box-shadow:0 0 0 12px #eef1fb,0 30px 60px -20px rgba(15,23,42,.55);border:0;animation:rise .9s .3s both}
.ledger header{display:flex;justify-content:space-between;align-items:end;margin-bottom:14px}
.ledger small{color:var(--ink2);font-size:12px}.ledger .tot{font:800 30px 'Inter';font-variant-numeric:tabular-nums}
.row{display:grid;grid-template-columns:34px 1fr auto;gap:12px;align-items:center;padding:11px 8px;border-top:1px solid var(--line);transition:background .5s}
.row.flash{background:rgba(79,70,229,.1)}
.av{width:34px;height:34px;border-radius:50%;background:var(--paper);display:grid;place-items:center;font-weight:700;font-size:13px}
.row b{display:block;font-size:14px}.row em{font-style:normal;font-size:12px;color:var(--ink2)}
.tag{font-size:12px;font-weight:600;padding:5px 12px;border-radius:6px;transition:.4s;min-width:84px;text-align:center}
.tag.w{background:#fff4cc;color:#a16207}.tag.l{background:#ffe1e2;color:#a3262b}.tag.p{background:#e0e7ff;color:#4338ca}
.toast{position:absolute;right:-14px;bottom:-22px;background:#343a40;color:#fff;padding:11px 16px;border-radius:10px;font-size:13px;box-shadow:0 14px 30px rgba(15,23,42,.35);transition:.5s;opacity:0;transform:translateY(14px)}
.toast.show{opacity:1;transform:none}

.mq{background:#312e81;color:#e0e7ff;padding:16px 0;overflow:hidden;white-space:nowrap}
.mq div{display:inline-block;animation:mq 32s linear infinite}.mq span{margin:0 26px;font-weight:600}.mq span:before{content:"";display:inline-block;width:7px;height:7px;border-radius:50%;background:#ffc928;margin-right:12px;vertical-align:middle}
@keyframes mq{to{transform:translateX(-50%)}}

.js .rv{opacity:0;transform:translateY(34px);transition:opacity .8s,transform .8s cubic-bezier(.2,.8,.2,1)}.js .rv.in{opacity:1;transform:none}
h2{font-size:clamp(30px,4vw,48px);font-weight:800;max-width:20ch}.sub{color:var(--ink2);max-width:52ch;margin-top:14px}

.flow{display:grid;grid-template-columns:repeat(4,1fr);gap:20px;margin-top:56px;position:relative}
.flow:before{content:"";position:absolute;top:27px;left:6%;right:6%;height:3px;background:var(--line)}
.flow:after{content:"";position:absolute;top:27px;left:6%;height:3px;width:0;background:var(--on);transition:width 2.4s .3s ease}
.flow.in:after{width:88%}
.step .n{width:56px;height:56px;border-radius:50%;background:var(--card);border:3px solid var(--line);display:grid;place-items:center;font:800 20px 'Inter';position:relative;z-index:1;transition:.5s}
.flow.in .step .n{border-color:var(--on);background:var(--on);color:#fff}
.flow.in .step:nth-child(1) .n{transition-delay:.3s}.flow.in .step:nth-child(2) .n{transition-delay:.9s}.flow.in .step:nth-child(3) .n{transition-delay:1.6s}.flow.in .step:nth-child(4) .n{transition-delay:2.3s}
.step h3{font-size:20px;margin:16px 0 6px}.step p{color:var(--ink2);font-size:14.5px}

.grid{display:grid;grid-template-columns:repeat(3,1fr);gap:18px;margin-top:48px}
.f{background:var(--card);border:1px solid var(--line);border-radius:var(--r);padding:26px;transition:transform .25s ease,box-shadow .25s;transform-style:preserve-3d;will-change:transform}
.f:hover{box-shadow:0 24px 40px -18px rgba(15,23,42,.25)}.f .ic{width:48px;height:48px;border-radius:12px;background:#eef2ff;color:var(--on);display:grid;place-items:center;font-size:24px;transition:transform .4s}.f:hover .ic{transform:rotate(-8deg) scale(1.08)}.f.big .ic{background:rgba(255,255,255,.18);color:#fff}
.f h3{font-size:19px;margin:12px 0 6px}.f p{font-size:14.5px;color:var(--ink2)}
.f.big{grid-column:span 2;background:linear-gradient(135deg,#1d4ed8,#4f46e5);color:#fff;border:0}.f.big p{color:#dbe4ff}

.stats{background:linear-gradient(90deg,#1d4ed8,#4f46e5);color:#fff}.stats .wrap{display:grid;grid-template-columns:repeat(4,1fr);gap:24px;text-align:center}
.stats b{font:800 clamp(34px,5vw,54px) 'Inter';display:block;color:#ffc928}.stats span{color:rgba(255,255,255,.85);font-size:14px}

.tg{display:inline-flex;background:var(--card);border:1px solid var(--line);border-radius:999px;padding:4px;margin-top:26px}
.tg button{border:0;background:none;padding:9px 20px;border-radius:999px;font:600 14px 'Inter';cursor:pointer;color:var(--ink2);transition:.3s}.tg button.a{background:var(--ink);color:#fff}
.plans{display:grid;grid-template-columns:repeat(4,1fr);gap:16px;margin-top:36px;align-items:stretch}
.plan{background:var(--card);border:1px solid var(--line);border-radius:22px;padding:24px 22px;display:flex;flex-direction:column;transition:transform .3s}.plan:hover{transform:translateY(-8px)}
.plan.hot{border:2px solid var(--on);position:relative}.plan.hot:before{content:"Paling dipilih";position:absolute;top:-13px;left:24px;background:var(--on);color:#fff;font-size:12px;font-weight:700;padding:3px 12px;border-radius:999px}
.plan .pr{font:800 30px 'Inter';margin:10px 0;font-variant-numeric:tabular-nums}.plan .pr small{font:500 14px 'Inter';color:var(--ink2)}
.plan .d{color:var(--ink2);font-size:14px;min-height:44px}.plan ul{list-style:none;margin:8px 0 24px;flex:1}.plan li{padding:6px 0;font-size:14.5px;color:var(--ink2)}.plan li:before{content:"";display:inline-block;width:14px;height:14px;margin-right:10px;vertical-align:-2px;background:no-repeat center/contain url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%234338ca' stroke-width='3' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M20 6 9 17l-5-5'/%3E%3C/svg%3E")}

.signup{background:linear-gradient(135deg,#e4e9fb,#eef1fb)}.signup .wrap{display:grid;grid-template-columns:1fr 1fr;gap:56px;align-items:center}
form{background:var(--card);padding:30px;border-radius:24px;box-shadow:0 30px 60px -28px rgba(15,23,42,.35);display:grid;gap:14px}
label{font-size:13px;font-weight:600}input,select{width:100%;margin-top:5px;padding:13px 14px;border:1px solid #dfe3ec;border-radius:8px;font:inherit;background:#fff;transition:.2s}
input:focus,select:focus{outline:0;border-color:var(--on);box-shadow:0 0 0 4px rgba(79,70,229,.15)}
.how{list-style:none;padding:0;margin-top:26px;display:grid;gap:16px;counter-reset:h}.how li{display:grid;grid-template-columns:34px 1fr;gap:2px 14px;counter-increment:h}.how li:before{content:counter(h);grid-row:span 2;width:34px;height:34px;border-radius:50%;background:var(--on);color:#fff;display:grid;place-items:center;font-weight:700}.how span{color:var(--ink2);font-size:14px}.wal{text-align:center;font-size:14px;color:var(--on-d);font-weight:600;text-decoration:none}.hp{position:absolute;left:-9999px}
.or{display:flex;align-items:center;gap:10px;color:var(--ink2);font-size:12.5px;margin:2px 0}.or:before,.or:after{content:"";flex:1;height:1px;background:#dfe3ec}
.gbtn{display:flex;align-items:center;justify-content:center;gap:10px;padding:12px;border:1px solid #dfe3ec;border-radius:8px;background:#fff;color:var(--ink);font:600 15px 'Inter',system-ui,sans-serif;text-decoration:none;transition:.2s}.gbtn:hover{border-color:var(--on)}.gbtn svg{width:18px;height:18px}
#f.otp>label,#f.otp>#sb,#f.otp>.wal,#f.otp>#gs,#f.otp>#gnote{display:none}#otpbox{display:none;gap:12px}#f.otp>#otpbox{display:grid}
#otc{font-size:26px;letter-spacing:.5em;text-align:center;font-weight:700}.gnote{background:#f0fdf4;color:#166534;border-radius:8px;padding:10px 12px;font-size:13.5px}.err{color:var(--bad);font-size:13px;min-height:18px}
.modal{position:fixed;inset:0;background:rgba(15,23,42,.55);display:none;place-items:center;z-index:50;padding:20px}.modal.show{display:grid}
.mb{background:#fff;border-radius:26px;padding:34px;max-width:440px;width:100%;text-align:center;animation:pop .5s cubic-bezier(.2,1.4,.4,1)}
@keyframes pop{from{transform:scale(.7);opacity:0}}
.ck{width:76px;height:76px;margin:0 auto 14px}.ck circle{fill:none;stroke:var(--on);stroke-width:4;stroke-dasharray:226;stroke-dashoffset:226;animation:draw2 .7s .1s forwards}.ck path{fill:none;stroke:var(--on);stroke-width:5;stroke-linecap:round;stroke-linejoin:round;stroke-dasharray:50;stroke-dashoffset:50;animation:draw2 .5s .7s forwards}
@keyframes draw2{to{stroke-dashoffset:0}}
.tok{background:var(--paper);border-radius:12px;padding:12px;font:600 13px 'IBM Plex Mono',ui-monospace,monospace;word-break:break-all;margin:14px 0}

details{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:18px 22px;margin-top:12px}summary{font-weight:600;cursor:pointer}details p{color:var(--ink2);margin-top:10px;font-size:15px}
footer{padding:40px 0;color:var(--ink2);font-size:14px;border-top:1px solid var(--line)}
.wa{position:fixed;right:20px;bottom:20px;z-index:30;width:56px;height:56px;border-radius:50%;background:#25D366;display:grid;place-items:center;font-size:26px;color:#fff;text-decoration:none;box-shadow:0 10px 26px rgba(0,0,0,.25);animation:bob 2.6s ease-in-out infinite}
@keyframes bob{50%{transform:translateY(-8px)}}
@media(max-width:860px){.hero .wrap,.signup .wrap{grid-template-columns:1fr}.flow,.plans,.grid,.stats .wrap{grid-template-columns:1fr 1fr}.f.big{grid-column:span 2}nav ul{display:none}.toast{right:8px}}
@media(max-width:560px){.flow,.plans,.grid{grid-template-columns:1fr}.f.big{grid-column:auto}.flow:before,.flow:after{display:none}section{padding:68px 0}}
@media(prefers-reduced-motion:reduce){*,*:before,*:after{animation:none!important;transition:none!important}.js .rv{opacity:1;transform:none}.ecg path{stroke-dashoffset:0}}
.acct{background:#fff}.acct .wrap{max-width:760px}.acct h2{margin-bottom:8px}.acct form{margin-top:22px;box-shadow:none;border:1px solid var(--line)}
.ar{margin-top:22px;background:var(--card);border:1px solid var(--line);border-radius:20px;padding:26px;display:none;box-shadow:0 30px 60px -34px rgba(15,23,42,.35)}.ar.show{display:block}
.ar h3{font-size:22px;line-height:1.3}.kv{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px;margin:16px 0}.kv div{background:var(--paper);border-radius:12px;padding:12px 14px}.kv small{display:block;color:var(--ink2);font-size:12px;font-weight:600}.kv b{font-size:16px}
.bd{display:inline-block;padding:3px 10px;border-radius:999px;font-size:12px;font-weight:700;margin-left:10px;vertical-align:middle}.bd.ok{background:#dcfce7;color:#166534}.bd.warn{background:#fef3c7;color:#92400e}.bd.bad{background:#fee2e2;color:#991b1b}
.pr2{display:grid;grid-template-columns:1fr 1fr;gap:12px;margin:14px 0}.note{background:#eef2ff;border-radius:12px;padding:14px;font-size:14px;color:#1e293b;margin:14px 0;white-space:pre-line}
@media(max-width:560px){.pr2{grid-template-columns:1fr}}

.plan ul{padding:0}.plan .btn{text-align:center;width:100%}
.plan .eq{font-size:13px;color:var(--ink2);margin:-4px 0 6px}.plan .sv{align-self:flex-start;display:inline-block;background:#dcfce7;color:#166534;font-size:12px;font-weight:700;padding:3px 10px;border-radius:999px;margin-bottom:8px}
.plan details{background:none;border:0;padding:0;margin:0 0 20px}.plan summary{font-size:13.5px;color:var(--on-d);font-weight:600}.plan details ul{margin:6px 0 0}.plan details li{font-size:13.5px;padding:4px 0}
.cmpw{margin-top:34px;overflow-x:auto;-webkit-overflow-scrolling:touch;border:1px solid var(--line);border-radius:18px;background:var(--card)}
.cmp{width:100%;border-collapse:collapse;min-width:560px;font-size:14.5px}.cmp th,.cmp td{padding:13px 16px;text-align:center;border-bottom:1px solid var(--line)}
.cmp th:first-child,.cmp td:first-child{text-align:left;font-weight:600;position:sticky;left:0;background:var(--card);min-width:150px}
.cmp thead th{font-size:15px;background:#f8f9fe}.cmp thead th:first-child{background:#f8f9fe}.cmp tr:last-child td{border-bottom:0}.cmp .y{color:var(--on-d);font-weight:700}.cmp td small{display:block;color:var(--ink2);font-weight:500;font-size:12px}
.burger{display:none;background:rgba(255,255,255,.14);border:0;color:#fff;width:42px;height:42px;border-radius:10px;font-size:22px;cursor:pointer;line-height:1}
.custom{margin-top:26px;background:var(--card);border:1px dashed var(--on);border-radius:18px;padding:22px 26px;display:flex;gap:18px;align-items:center;justify-content:space-between;flex-wrap:wrap}.custom b{font-size:18px}.custom p{color:var(--ink2);font-size:14.5px;margin-top:2px}
.hero .wrap>*,.signup .wrap>*{min-width:0}
@media(max-width:860px){.burger{display:block}nav .wrap{gap:10px}nav .wrap>.btn{margin-left:auto}nav.open ul{display:flex;flex-direction:column;gap:0;position:absolute;top:64px;left:0;right:0;background:#3730a3;padding:8px 22px 14px;box-shadow:0 18px 30px -12px rgba(15,23,42,.5)}nav.open ul a{display:block;padding:13px 0;color:#fff;border-bottom:1px solid rgba(255,255,255,.12)}nav.open ul li:last-child a{border-bottom:0}}
@media(max-width:560px){
 h1{font-size:clamp(32px,10vw,44px)}h2{font-size:clamp(26px,7.4vw,34px)}.wrap{padding:0 18px}.hero{padding:48px 0 70px}
 input,select,textarea{font-size:16px}form{padding:22px 18px;border-radius:20px}.signup .wrap{gap:34px}
 .tg{display:flex;width:100%}.tg button{flex:1;padding:9px 8px;font-size:13px}
 .plan{padding:24px 20px}.plan .pr{font-size:32px}.plan:hover{transform:none}
 .ledger{padding:16px;box-shadow:0 0 0 8px #eef1fb,0 24px 50px -20px rgba(15,23,42,.55)}.ledger .tot{font-size:24px}.tag{min-width:0;padding:5px 9px;font-size:11px}.row{grid-template-columns:30px 1fr auto;gap:9px}.av{width:30px;height:30px}
 .toast{right:0;left:0;bottom:-58px;text-align:center}.hero{padding-bottom:96px}
 .mb{padding:26px 20px;border-radius:22px;max-height:92vh;overflow:auto}.mb .btn{display:block;width:100%;margin:8px 0 0}.tok{font-size:12px}
 .ar{padding:20px 16px}.acct form{padding:18px 16px}.custom{padding:18px}.custom .btn{width:100%;text-align:center}
 footer{padding-bottom:92px}.wa{right:14px;bottom:14px;width:52px;height:52px}.cmp{font-size:13.5px}.cmp th,.cmp td{padding:11px 12px}
}
@media(max-width:360px){.wrap{padding:0 14px}.logo{font-size:19px}nav .wrap>.btn{padding:10px 14px;font-size:14px}.hero .cta .btn{width:100%;text-align:center}}
.i{width:1em;height:1em;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round;vertical-align:-.15em;flex:none}.i.fill{fill:currentColor}
.live{display:inline-block;width:7px;height:7px;border-radius:50%;background:#22c55e;margin-right:6px;vertical-align:1px}
.cmp .y .i{stroke-width:2.6}.cmp th .i{width:.85em;height:.85em;color:#d97706;vertical-align:-.1em}
.toast .i{stroke-width:2.6;color:#86efac}
.why{display:grid;grid-template-columns:repeat(4,1fr);gap:18px;margin-top:40px}
.plan .pr small{display:block;margin-top:2px}
@media(min-width:861px) and (max-width:1100px){.plans{grid-template-columns:1fr 1fr}}
@media(max-width:860px){.why{grid-template-columns:1fr 1fr}}
@media(max-width:560px){.why{grid-template-columns:1fr}}
</style>
</head>
<body>
<svg width="0" height="0" style="position:absolute" aria-hidden="true" focusable="false"><defs><symbol id="i-activity" viewBox="0 0 24 24"><path d="M22 12h-4l-3 9L9 3l-3 9H2"/></symbol><symbol id="i-receipt" viewBox="0 0 24 24"><path d="M4 2v20l3-2 2.5 2 2.5-2 2.5 2 2.5-2 3 2V2l-3 2-2.5-2-2.5 2-2.5-2L7 4z"/><path d="M8 8h8M8 12h8M8 16h5"/></symbol><symbol id="i-chat" viewBox="0 0 24 24"><path d="M21 11.5a8.4 8.4 0 0 1-12.2 7.5L3 20.5l1.6-5.4A8.5 8.5 0 1 1 21 11.5z"/></symbol><symbol id="i-box" viewBox="0 0 24 24"><path d="M21 8l-9-5-9 5v8l9 5 9-5z"/><path d="M3.3 7.5 12 12.5l8.7-5M12 22V12.5"/></symbol><symbol id="i-wrench" viewBox="0 0 24 24"><path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94z"/></symbol><symbol id="i-users" viewBox="0 0 24 24"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75"/></symbol><symbol id="i-lock" viewBox="0 0 24 24"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></symbol><symbol id="i-check" viewBox="0 0 24 24"><path d="M20 6 9 17l-5-5"/></symbol><symbol id="i-star" viewBox="0 0 24 24"><path d="m12 2 3.1 6.3 6.9 1-5 4.9 1.2 6.8L12 17.8 5.8 21l1.2-6.8-5-4.9 6.9-1z"/></symbol><symbol id="i-menu" viewBox="0 0 24 24"><path d="M4 6h16M4 12h16M4 18h16"/></symbol><symbol id="i-x" viewBox="0 0 24 24"><path d="M18 6 6 18M6 6l12 12"/></symbol></defs></svg>
<nav><div class="wrap"><a class="logo" href="#"><img src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAMAAAADACAYAAABS3GwHAAAWfmNhQlgAABZ+anVtYgAAAB5qdW1kYzJwYQARABCAAACqADibcQNjMnBhAAAAFlhqdW1iAAAAR2p1bWRjMm1hABEAEIAAAKoAOJtxA3VybjpjMnBhOmE4N2NjYzhjLWJhZDMtNGM2NS1iMTI4LWRiOGYwMjI1N2Y3ZQAAAAOTanVtYgAAAClqdW1kYzJhcwARABCAAACqADibcQNjMnBhLmFzc2VydGlvbnMAAAAAuGp1bWIAAABEanVtZGNib3IAEQAQgAAAqgA4m3ETYzJwYS5pbmdyZWRpZW50LnYzAAAAABhjMnNoN4BxklXhQ9c4AB+0rNYPCQAAAGxjYm9yo2lkYzpmb3JtYXRpaW1hZ2UvcG5namluc3RhbmNlSUR4LHhtcDppaWQ6YTcxNDA5MzMtZTUyNC00MzIwLWFhOWQtMjg1NzFjOGI3YTgybHJlbGF0aW9uc2hpcGhwYXJlbnRPZgAAAeJqdW1iAAAAQWp1bWRjYm9yABEAEIAAAKoAOJtxE2MycGEuYWN0aW9ucy52MgAAAAAYYzJzaCojjo+ADayw4R/H1Dqu3BUAAAGZY2JvcqJnYWN0aW9uc4KiZmFjdGlvbmtjMnBhLm9wZW5lZGpwYXJhbWV0ZXJzoWtpbmdyZWRpZW50c4GiY3VybHgtc2VsZiNqdW1iZj1jMnBhLmFzc2VydGlvbnMvYzJwYS5pbmdyZWRpZW50LnYzZGhhc2hYIDpFaxetOALz3ezPIihPWHmiegEjldGvhd+aeOrQhj4DpGZhY3Rpb254HWNvbS5hbnRocm9waWMuY2xhdWRlLnByb3ZpZGVkanBhcmFtZXRlcnOheB9jb20uYW50aHJvcGljLm9yaWdpbi1jb25maWRlbmNlZ3Vua25vd25rZGVzY3JpcHRpb254ZkNsYXVkZSBwcm92aWRlZCB0aGlzIGZpbGUgYXQgdGhlIHJlcXVlc3Qgb2YgYSB1c2VyIGFuZCBtYXkgaGF2ZSBjcmVhdGVkIG9yIG1vZGlmaWVkIHRoZSBmaWxlIGNvbnRlbnRzLm1zb2Z0d2FyZUFnZW50oWRuYW1lZkNsYXVkZXJhbGxBY3Rpb25zSW5jbHVkZWT1AAAAyGp1bWIAAABAanVtZGNib3IAEQAQgAAAqgA4m3ETYzJwYS5oYXNoLmRhdGEAAAAAGGMyc2hOHHJvoeZxCfI/XjrjmwcsAAAAgGNib3KlY2FsZ2ZzaGEyNTZjcGFkTQAAAAAAAAAAAAAAAABkaGFzaFggbW821kvezMQTsJxJnqLfiacR2ihjLI8242yYmiaPEf1kbmFtZW5qdW1iZiBtYW5pZmVzdGpleGNsdXNpb25zgaJlc3RhcnQYIWZsZW5ndGgZFooAAAI+anVtYgAAACdqdW1kYzJjbAARABCAAACqADibcQNjMnBhLmNsYWltLnYyAAAAAg9jYm9ypWNhbGdmc2hhMjU2aXNpZ25hdHVyZXhNc2VsZiNqdW1iZj0vYzJwYS91cm46YzJwYTphODdjY2M4Yy1iYWQzLTRjNjUtYjEyOC1kYjhmMDIyNTdmN2UvYzJwYS5zaWduYXR1cmVqaW5zdGFuY2VJRHgseG1wOmlpZDpmOTllZjZjOS01ZTFlLTQ4YTUtYjM5Yy05NDBjN2I4YTJhNWFyY3JlYXRlZF9hc3NlcnRpb25zg6JjdXJseC1zZWxmI2p1bWJmPWMycGEuYXNzZXJ0aW9ucy9jMnBhLmluZ3JlZGllbnQudjNkaGFzaFggOkVrF604AvPd7M8iKE9YeaJ6ASOV0a+F35p46tCGPgOiY3VybHgqc2VsZiNqdW1iZj1jMnBhLmFzc2VydGlvbnMvYzJwYS5hY3Rpb25zLnYyZGhhc2hYIAcMLRQOshLxQHSzbHl1XatXL6OxaM50bWr3LUNdPf/5omN1cmx4KXNlbGYjanVtYmY9YzJwYS5hc3NlcnRpb25zL2MycGEuaGFzaC5kYXRhZGhhc2hYICtC4aP+I2WqRaI3fkgXnkWCscCll95t/BkDtzFxdE4LdGNsYWltX2dlbmVyYXRvcl9pbmZvo2RuYW1lb0FudGhyb3BpYyBGaWxlc2d2ZXJzaW9uZTEuMC4wa3NwZWNWZXJzaW9uZTIuNC4wAAAQOGp1bWIAAAAoanVtZGMyY3MAEQAQgAAAqgA4m3EDYzJwYS5zaWduYXR1cmUAAAAQCGNib3LShFkCEqIBJhghWQIKMIICBjCCAY2gAwIBAgIUQOWgCu7COdC+uIP6BkIFPWdVEwAwCgYIKoZIzj0EAwMwSTEXMBUGA1UEChMOQW50aHJvcGljLCBQQkMxLjAsBgNVBAMTJUFudGhyb3BpYyBDb250ZW50IENyZWRlbnRpYWxzIFJvb3QgQ0EwHhcNMjYwODA3MTg0MzU2WhcNMjgwODA2MTk0MzU2WjBEMRcwFQYDVQQKEw5BbnRocm9waWMsIFBCQzEpMCcGA1UEAxMgQW50aHJvcGljIENsYXVkZSBDb250ZW50IFNpZ25pbmcwWTATBgcqhkjOPQIBBggqhkjOPQMBBwNCAASYegpry1AYBRTVNL1CpTlbROnY3dey+UrsF9C3phYrATN3ZHf93Mo8RQN0KOUuOn19P4oWNFWe5n2/She9N7eTo1gwVjAOBgNVHQ8BAf8EBAMCB4AwFQYDVR0lBA4wDAYKKwYBBAGD6F4CATAMBgNVHRMBAf8EAjAAMB8GA1UdIwQYMBaAFM5R4gSBTmRbI/jjxM+aPpzB11zCMAoGCCqGSM49BAMDA2cAMGQCMDFzHRSeAXrSy1WOzkbhPZ6Km2wGTmZ/2gK18k8BQGXyqz88Rdrz6CTX9flAnYNVxgIwcF9c3fVhqmJKpi+UhasNUMko69cyX6STPfta3Q8EjyzDjzoyrol46FP6VFHhvUcJoWNwYWRZDZ4AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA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" alt="">Pulse</a>
<ul id="nl"><li><a href="#alur">Cara kerja</a></li><li><a href="#fitur">Fitur</a></li><li><a href="#harga">Harga</a></li><li><a href="#akun">Langganan</a></li><li><a href="#faq">FAQ</a></li></ul>
<a class="btn on" href="#daftar">Coba gratis</a><button class="burger" id="bg" aria-label="Buka menu" aria-expanded="false"><svg class="i" aria-hidden="true"><use href="#i-menu"/></svg></button></div></nav>

<header class="hero">
<svg class="ecg" viewBox="0 0 1200 160" preserveAspectRatio="none" aria-hidden="true"><path d="M0 80H300l20-8 18 8h40l14-60 22 120 18-60h60l16-10 16 10h120l14-60 22 120 18-60h300"/></svg>
<div class="wrap"><div style="position:relative">
<h1><span>Billing RT/RW Net</span> <span style="animation-delay:.15s">yang jalan sendiri,</span> <span style="animation-delay:.3s">kamu tinggal santai.</span></h1>
<p class="lead">Kelola tagihan pelanggan internet dengan mudah dan otomatis. Invoice terbit sendiri, WhatsApp mengingatkan, yang telat diisolir, yang sudah bayar langsung aktif lagi. Cocok untuk pengusaha ISP dan RT/RW Net berbasis MikroTik.</p>
<div class="cta"><a class="btn on" href="#daftar">Coba gratis 14 hari</a><a class="btn ghost" href="#harga">Lihat harga</a></div><p class="sub" style="font-size:14.5px;margin-top:16px">Mulai dari <b id="from">Rp 79.999</b> per bulan. Semua fitur ada di semua paket.</p></div>
<div style="position:relative"><div class="ledger" aria-label="Contoh tagihan langsung">
<header><div><small>Pembayaran hari ini</small><div class="tot" id="tot">Rp 0</div></div><small><i class="live"></i>langsung</small></header>
<div id="rows"></div><div class="toast" id="toast"></div></div></div></div>
</header>

<div class="mq" aria-hidden="true"><div id="mq"></div></div>

<section id="kenapa"><div class="wrap">
<h2 class="rv">Kenapa pilih Pulse?</h2>
<p class="sub">Dibuat untuk kebutuhan sehari-hari pengusaha ISP dan RT/RW Net, dari yang baru mulai sampai yang sudah punya banyak router.</p>
<div class="why">
<div class="f rv"><span class="ic"><svg class="i" aria-hidden="true"><use href="#i-box"/></svg></span><h3>Harga ramah, fitur lengkap</h3><p>Semua fitur ada di semua paket. Yang beda cuma jumlah router dan client, jadi kamu bayar sesuai ukuran usahamu.</p></div>
<div class="f rv"><span class="ic"><svg class="i" aria-hidden="true"><use href="#i-activity"/></svg></span><h3>Multi router, satu dashboard</h3><p>Tambahkan banyak router MikroTik dan pantau pelanggan online dan offline secara real-time.</p></div>
<div class="f rv"><span class="ic"><svg class="i" aria-hidden="true"><use href="#i-chat"/></svg></span><h3>Dibantu sampai jalan</h3><p>Admin siap bantu pasang lewat WhatsApp. Coba dulu gratis 14 hari, tanpa kartu kredit.</p></div>
<div class="f rv"><span class="ic"><svg class="i" aria-hidden="true"><use href="#i-lock"/></svg></span><h3>Datamu tidak bercampur</h3><p>Setiap pelanggan Pulse punya instance sendiri, jadi datamu terpisah dari pengguna lain.</p></div>
</div></div></section>

<section id="alur"><div class="wrap">
<h2 class="rv">Dari tagihan sampai aktif lagi, kamu tidak perlu ngapa-ngapain.</h2>
<div class="flow rv" id="flow">
<div class="step"><div class="n">1</div><h3>Invoice terbit</h3><p>Otomatis beberapa hari sebelum jatuh tempo, sesuai paket dan harga wilayah.</p></div>
<div class="step"><div class="n">2</div><h3>WhatsApp mengingatkan</h3><p>Bertahap H-3, hari H, H+3, H+7. Ada jam kirim dan anti pesan ganda.</p></div>
<div class="step"><div class="n">3</div><h3>Telat, diisolir</h3><p>Pelanggan pindah ke profil expired dan melihat halaman isolir milikmu.</p></div>
<div class="step"><div class="n">4</div><h3>Bayar, aktif lagi</h3><p>Jatuh tempo maju, kuitansi dikirim lewat WhatsApp.</p></div>
</div></div></section>

<section id="fitur" style="padding-top:20px"><div class="wrap">
<h2 class="rv">Fitur billing lengkap untuk ISP dan RT/RW Net.</h2>
<div class="grid">
<div class="f big rv"><span class="ic"><svg class="i" aria-hidden="true"><use href="#i-activity"/></svg></span><h3>Monitor PPPoE langsung dari MikroTik</h3><p>Pantau pelanggan online dan offline, traffic per interface, dan status router secara real-time lewat RouterOS API. Multi router, multi wilayah.</p></div>
<div class="f rv"><span class="ic"><svg class="i" aria-hidden="true"><use href="#i-receipt"/></svg></span><h3>Cicilan, refund, pengeluaran</h3><p>Terima bayar sebagian, pantau tunggakan, catat pengeluaran, dan cetak rekap bulanan jadi PDF.</p></div>
<div class="f rv"><span class="ic"><svg class="i" aria-hidden="true"><use href="#i-chat"/></svg></span><h3>Tagihan dan kuitansi WhatsApp</h3><p>Kirim tagihan dan info gangguan ke pelanggan sekali klik. Kuitansi terkirim otomatis, lengkap dengan terbilang dan sisa tagihan.</p></div>
<div class="f rv"><span class="ic"><svg class="i" aria-hidden="true"><use href="#i-box"/></svg></span><h3>Katalog paket per wilayah</h3><p>Buat paket sekali, PPP profile ikut dibuat di semua router wilayahnya.</p></div>
<div class="f rv"><span class="ic"><svg class="i" aria-hidden="true"><use href="#i-wrench"/></svg></span><h3>Remote modem pelanggan</h3><p>Link remote sementara yang hilang sendiri saat tidak dipakai.</p></div>
<div class="f rv"><span class="ic"><svg class="i" aria-hidden="true"><use href="#i-wrench"/></svg></span><h3>Terhubung ke GenieACS</h3><p>Ubah SSID dan reboot ONT pelanggan langsung dari dashboard.</p></div>
<div class="f rv"><span class="ic"><svg class="i" aria-hidden="true"><use href="#i-users"/></svg></span><h3>Admin wilayah dan agen</h3><p>Hak akses dibatasi per wilayah, komisi agen dihitung otomatis.</p></div>
<div class="f rv"><span class="ic"><svg class="i" aria-hidden="true"><use href="#i-lock"/></svg></span><h3>Datamu tetap milikmu</h3><p>Satu instance terpisah untuk tiap pelanggan Pulse.</p></div>
</div></div></section>

<div class="stats"><div class="wrap">
<div><b data-n="4">0</b><span>tahap pengingat otomatis</span></div>
<div><b data-n="14">0</b><span>hari trial gratis</span></div>
<div><b data-n="0">0</b><span>input manual saat telat bayar</span></div>
<div><b data-n="24" data-s="/7">0</b><span>jalan tanpa disuruh</span></div>
</div></div>

<section id="harga"><div class="wrap">
<h2 class="rv">Harga jelas, batas jelas.</h2>
<p class="sub">Semua fitur ada di semua paket, bedanya hanya jumlah router dan client. Semua paket bisa dicoba gratis 14 hari.</p>
<div class="tg" id="tg"><button class="a" data-m="1">Bulanan</button><button data-m="12">Tahunan (hemat 2 bulan)</button></div>
<div class="plans" id="plans"><p class="sub">Memuat daftar harga…</p></div>
<div class="cmpw" id="cmpw"><table class="cmp" id="cmp"></table></div>
<div class="custom"><div><b id="cb">Butuh lebih dari 25 router atau 1.500 client?</b><p>Hubungi admin, kami siapkan paket yang pas untuk usahamu.</p></div><a class="btn on" href="#" id="wc">Hubungi admin</a></div>
<p class="sub" style="margin-top:18px;font-size:13.5px">Harga dalam Rupiah per periode. Paket tahunan dibayar 10 bulan. Masa aktif bertambah dari sisa masa aktif, dan kamu bisa pindah paket kapan saja lewat bagian Langganan.</p>
</div></section>

<section class="signup" id="daftar"><div class="wrap">
<div><h2 class="rv">Mulai hari ini, aktif dalam hitungan menit.</h2><p class="sub">Daftar dengan Google, atau isi manual dengan email dan kata sandi. Nomor WhatsApp diverifikasi dengan kode OTP.</p>
<ol class="how"><li><b>Isi formulir</b><span>Satu menit. Tanpa kartu kredit.</span></li><li><b>Verifikasi WhatsApp</b><span>Masukkan kode OTP yang kami kirim.</span></li><li><b>Pasang dan mulai trial</b><span>Admin bantu lewat WhatsApp. Trial 14 hari, invoice langganan terbit otomatis setelahnya.</span></li></ol></div>
<form id="f" novalidate>
<div id="gs" hidden style="display:grid;gap:12px"><a class="gbtn" href="/auth/google"><svg viewBox="0 0 48 48" aria-hidden="true"><path fill="#EA4335" d="M24 9.5c3.5 0 6.6 1.2 9.1 3.6l6.8-6.8C35.8 2.4 30.3 0 24 0 14.6 0 6.5 5.4 2.6 13.2l7.9 6.1C12.4 13.6 17.7 9.5 24 9.5z"/><path fill="#4285F4" d="M46.5 24.5c0-1.6-.1-3.1-.4-4.5H24v9h12.7c-.6 3-2.3 5.5-4.8 7.2l7.6 5.9c4.4-4.1 7-10.1 7-17.6z"/><path fill="#FBBC05" d="M10.5 28.7A14.5 14.5 0 0 1 9.5 24c0-1.6.3-3.2.8-4.7l-7.9-6.1A24 24 0 0 0 0 24c0 3.9.9 7.5 2.6 10.8l7.9-6.1z"/><path fill="#34A853" d="M24 48c6.5 0 11.9-2.1 15.9-5.8l-7.6-5.9c-2.1 1.4-4.9 2.3-8.3 2.3-6.3 0-11.6-4.1-13.5-9.8l-7.9 6.1C6.5 42.6 14.6 48 24 48z"/></svg>Daftar dengan Google</a><div class="or">atau isi manual</div></div>
<div class="gnote" id="gnote" hidden></div>
<label>Nama usaha<input name="name" required placeholder="mis. Rando Net"></label>
<label>Email<input name="email" type="email" required placeholder="kamu@usaha.com"></label>
<label>WhatsApp (untuk kode verifikasi)<input name="phone" inputmode="tel" placeholder="0812xxxxxxx" required></label>
<label id="lpw">Kata sandi<input name="password" type="password" minlength="8" autocomplete="new-password" required placeholder="Minimal 8 karakter"></label>
<label>Paket<select name="planId" id="sel"></select></label>
<input class="hp" name="website" tabindex="-1" autocomplete="off" aria-hidden="true">
<div class="err" id="err" role="alert"></div>
<button class="btn on" id="sb">Daftar dan kirim kode WhatsApp</button>
<div id="otpbox"><p style="font-size:14px;color:var(--ink2)">Kami kirim 6 digit kode ke WhatsApp <b id="otpph"></b>. Masukkan kodenya di bawah.</p>
<input id="otc" inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="••••••">
<button class="btn on" type="button" id="ov">Verifikasi dan buat akun</button>
<button class="btn ghost" type="button" id="ors" style="color:var(--on-d)">Kirim ulang kode</button>
<a class="wal" href="#" id="otb">Ganti data pendaftaran</a></div>
<a class="wal" id="wal" href="#" target="_blank" rel="noopener">Atau daftar lewat WhatsApp</a>
</form></div></section>

<section class="acct" id="akun"><div class="wrap">
<h2 class="rv">Sudah punya akun? Cek langganan dan perpanjang.</h2>
<p class="sub">Masuk dengan email dan kata sandi akunmu untuk melihat masa aktif, mengganti paket, dan membayar. Kata sandi diteruskan ke server billing dan tidak disimpan di server web ini.</p>
<form id="af" novalidate>
<label>Email<input name="email" id="aem" type="email" autocomplete="username" autocapitalize="off" spellcheck="false" placeholder="kamu@usaha.com"></label>
<label>Kata sandi<input name="password" id="apw" type="password" autocomplete="current-password"></label>
<div class="err" id="aerr" role="alert"></div>
<button class="btn on" id="ab">Masuk</button> <button class="btn ghost" type="button" id="aout" hidden>Keluar</button>
<a class="gbtn" id="agb" href="/auth/google" hidden><svg viewBox="0 0 48 48" aria-hidden="true"><path fill="#EA4335" d="M24 9.5c3.5 0 6.6 1.2 9.1 3.6l6.8-6.8C35.8 2.4 30.3 0 24 0 14.6 0 6.5 5.4 2.6 13.2l7.9 6.1C12.4 13.6 17.7 9.5 24 9.5z"/><path fill="#4285F4" d="M46.5 24.5c0-1.6-.1-3.1-.4-4.5H24v9h12.7c-.6 3-2.3 5.5-4.8 7.2l7.6 5.9c4.4-4.1 7-10.1 7-17.6z"/><path fill="#FBBC05" d="M10.5 28.7A14.5 14.5 0 0 1 9.5 24c0-1.6.3-3.2.8-4.7l-7.9-6.1A24 24 0 0 0 0 24c0 3.9.9 7.5 2.6 10.8l7.9-6.1z"/><path fill="#34A853" d="M24 48c6.5 0 11.9-2.1 15.9-5.8l-7.6-5.9c-2.1 1.4-4.9 2.3-8.3 2.3-6.3 0-11.6-4.1-13.5-9.8l-7.9 6.1C6.5 42.6 14.6 48 24 48z"/></svg>Masuk dengan Google</a>
</form>
<div class="ar" id="ar" aria-live="polite"></div>
</div></section>

<section id="faq"><div class="wrap" style="max-width:760px">
<h2 class="rv">Pertanyaan yang sering masuk</h2>
<details><summary>Apakah harus pakai MikroTik?</summary><p>Ya, Pulse bekerja lewat RouterOS API dan PPPoE MikroTik.</p></details>
<details><summary>Kalau server billing tidak terjangkau, pelanggan ikut mati?</summary><p>Tidak. Lisensi lama tetap dipakai bila server lisensi tidak terjangkau, dan ada masa tenggang sebelum fitur penulisan terkunci.</p></details>
<details><summary>Apa yang terjadi saat masa aktif habis?</summary><p>Ada masa tenggang 7 hari. Setelahnya data tetap bisa dibaca, tetapi perubahan dan fitur otomatis berhenti sampai pembayaran masuk.</p></details>
<details><summary>Apa bedanya tiap paket?</summary><p>Semua paket memakai fitur Pulse yang sama. Perbedaannya hanya batas jumlah router dan pelanggan (client), serta tingkat dukungan. Kalau usahamu tumbuh, pindah paket kapan saja tanpa kehilangan data.</p></details>
<details><summary>Apakah ada biaya tersembunyi?</summary><p>Tidak. Harga yang tampil adalah total per periode. Trial 14 hari tanpa kartu kredit, dan paket tahunan dibayar untuk 10 bulan saja.</p></details>
<details><summary>Bagaimana kalau router atau client-ku lebih dari paket tertinggi?</summary><p>Hubungi admin lewat WhatsApp. Kami siapkan paket khusus sesuai jumlah router dan client-mu.</p></details>
<details><summary>Bisa dibuka lewat HP?</summary><p>Bisa. Dashboard Pulse nyaman dibuka di HP dan bisa ditambahkan ke layar utama seperti aplikasi.</p></details>
<details><summary>Bagaimana pembayaran langganan?</summary><p>Invoice dibuat otomatis menjelang jatuh tempo. Kamu juga bisa membayar kapan saja di bagian Langganan: masuk dengan email dan kata sandi, pilih paket dan periode, lalu bayar. Setelah pembayaran terkonfirmasi, masa aktif langsung bertambah.</p></details>
</div></section>

<footer><div class="wrap">© <span id="y"></span> Pulse Billing. Dibuat untuk operator internet Indonesia.</div></footer>
<a class="wa" id="wa" href="#" aria-label="WhatsApp"><svg class="i" aria-hidden="true"><use href="#i-chat"/></svg></a>

<div class="modal" id="m"><div class="mb">
<svg class="ck" viewBox="0 0 80 80"><circle cx="40" cy="40" r="36"/><path d="M24 41l11 11 21-23"/></svg>
<h3 style="font-size:26px">Pendaftaran berhasil</h3><p style="color:var(--ink2);margin-top:6px">Akunmu sudah dibuat. Masuk kapan saja dengan <b>email dan kata sandi</b> yang baru kamu isi.</p>
<details style="margin:12px 0"><summary style="cursor:pointer;color:var(--ink2);font-size:14px">Token lisensi untuk pemasangan (bukan untuk masuk)</summary><div class="tok" id="tk"></div><button class="btn" id="cp">Salin token</button></details>
<p style="color:var(--ink2);font-size:14px;margin-bottom:14px">Selanjutnya, kami bantu memasang Pulse lewat WhatsApp.</p><a class="btn on" id="wa2" target="_blank" rel="noopener" href="#">Minta bantuan pasang</a> <a class="btn on" id="go" href="#akun">Lihat langganan dan bayar</a> <button class="btn ghost" id="cl">Tutup</button></div></div>

<script>
// ===== KONFIGURASI: sesuaikan di sini =====
const CFG={api:'/api',google:__GOOGLE__,wa:'6285147486142',trialDays:14,
 feat:['Monitor PPPoE real-time, multi router','Invoice otomatis dan pengingat WhatsApp bertahap','Isolir otomatis dan halaman isolir sendiri','Broadcast tagihan dan info lewat WhatsApp','Kuitansi WhatsApp dan rekap bulanan PDF','Cicilan, refund, dan umur piutang','Catat pengeluaran dan laporan keuangan','Katalog paket per wilayah','Remote modem pelanggan','Ubah SSID dan reboot ONT lewat GenieACS','Admin wilayah dan komisi agen','Satu instance terpisah untuk datamu'],
 plans:[{id:'hemat-a',name:'Hemat A',price:100000,routers:2,accounts:150,desc:'Untuk RT/RW Net kecil yang baru mulai.',support:'Panduan pasang lewat WhatsApp'},
        {id:'reguler-1',name:'Reguler 1',price:250000,routers:5,accounts:400,desc:'Untuk RT/RW Net yang mulai berkembang.',support:'Bantuan pasang dan migrasi data'},
        {id:'super',name:'Super',price:449000,routers:10,accounts:2000,desc:'Untuk ISP dengan banyak wilayah dan agen.',support:'Prioritas dukungan'}]};
const SV=n=>'<svg class="i" aria-hidden="true"><use href="#i-'+n+'"/></svg>',ICK=SV('check'),ICS=SV('star').replace('class="i"','class="i fill"'),ICM=SV('menu'),ICX=SV('x');
const $=s=>document.querySelector(s),rp=n=>'Rp '+Math.round(n).toLocaleString('id-ID');
$('#y').textContent=new Date().getFullYear();$('#wa').href='https://wa.me/'+CFG.wa+'?text='+encodeURIComponent('Halo, saya mau tanya Pulse Billing');
addEventListener('scroll',()=>$('nav').classList.toggle('s',scrollY>10),{passive:true});
// marquee
const feats=['PPPoE real-time','Invoice otomatis','Pengingat WhatsApp','Isolir otomatis','Kuitansi PDF','Multi wilayah','Komisi agen','Remote modem','Katalog paket'];
$('#mq').innerHTML=[...feats,...feats].map(f=>'<span>'+f+'</span>').join('');
// reveal + counters
const HASIO='IntersectionObserver' in window;
const io=HASIO?new IntersectionObserver(es=>es.forEach(e=>{if(e.isIntersecting){e.target.classList.add('in');io.unobserve(e.target)}}),{threshold:.2}):null;
const rvAll=()=>document.querySelectorAll('.rv').forEach(el=>io?io.observe(el):el.classList.add('in'));rvAll();
const co=!HASIO?null:new IntersectionObserver(es=>es.forEach(e=>{if(!e.isIntersecting)return;co.unobserve(e.target);const t=+e.target.dataset.n,s=e.target.dataset.s||'';let k=0;const id=setInterval(()=>{k++;e.target.textContent=Math.round(t*k/30)+s;if(k>=30)clearInterval(id)},35)}),{threshold:.6});
document.querySelectorAll('[data-n]').forEach(el=>co?co.observe(el):(el.textContent=el.dataset.n+(el.dataset.s||'')));
// ledger demo
const people=[['Budi Santoso','Paket 30M',150000],['Siti Aminah','Paket 20M',120000],['Warung Mang Eko','Paket 50M',250000],['Dewi Lestari','Paket 10M',100000],['Rudi Hartono','Paket 30M',150000]];
let total=0;const st=people.map((p,i)=>i%2?'l':'w');
function draw(){$('#rows').innerHTML=people.map((p,i)=>`<div class="row" id="r${i}"><div class="av">${p[0][0]}</div><div><b>${p[0]}</b><em>${p[1]} · ${rp(p[2])}</em></div><span class="tag ${st[i]}">${{w:'Menunggu',l:'Diisolir',p:'Lunas, aktif'}[st[i]]}</span></div>`).join('')}
draw();let cur=0;
function tick(){const i=cur%people.length;if(st[i]!=='p'){st[i]='p';total+=people[i][2];const r=$('#r'+i);r.querySelector('.tag').className='tag p';r.querySelector('.tag').textContent='Lunas, aktif';r.classList.add('flash');setTimeout(()=>r.classList.remove('flash'),900);
 const t=$('#toast');t.innerHTML=ICK+' '+people[i][0]+' aktif kembali, kuitansi terkirim';t.classList.add('show');setTimeout(()=>t.classList.remove('show'),2200);
 const from=+($('#tot').dataset.v||0);$('#tot').dataset.v=total;let k=0;const id=setInterval(()=>{k++;$('#tot').textContent=rp(from+(total-from)*k/15);if(k>=15)clearInterval(id)},30)}
 cur++;if(st.every(x=>x==='p')){setTimeout(()=>{total=0;$('#tot').dataset.v=0;$('#tot').textContent='Rp 0';people.forEach((_,j)=>st[j]=j%2?'l':'w');draw()},1800)}}
setTimeout(()=>setInterval(tick,2400),1800);
// tilt
document.querySelectorAll('.f').forEach(c=>{c.addEventListener('mousemove',e=>{const b=c.getBoundingClientRect(),x=(e.clientX-b.left)/b.width-.5,y=(e.clientY-b.top)/b.height-.5;c.style.transform=`perspective(700px) rotateY(${x*8}deg) rotateX(${-y*8}deg) translateY(-4px)`});c.addEventListener('mouseleave',()=>c.style.transform='')});
// plans (dari API billing, fallback ke CFG.plans)
const esc=s=>String(s==null?'':s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const lm=v=>v==null?'Tanpa batas':(+v).toLocaleString('id-ID');
let plans=CFG.plans,mon=1,taxPct=0;
function showPlans(){
 const keep=$('#sel').value;
 try{const ps=plans.map(p=>+p.price).filter(x=>x>0);if(ps.length)$('#from').textContent=rp(Math.min(...ps));
  const rr=plans.map(p=>p.routers),aa=plans.map(p=>p.accounts);if(![...rr,...aa].some(v=>v==null||!isFinite(+v))){const n=x=>(+x).toLocaleString('id-ID');$('#cb').textContent='Butuh lebih dari '+n(Math.max(...rr))+' router atau '+n(Math.max(...aa))+' client?'}}catch(e){}
 $('#plans').innerHTML=plans.map(p=>{const yr=mon===12,price=yr?p.price*10:p.price,feat=CFG.feat.map(f=>'<li>'+f+'</li>').join('');
  return `<div class="plan rv in ${p.hot?'hot':''}"><h3>${esc(p.name)}</h3>${yr?'<span class="sv">Hemat '+rp(p.price*2)+'</span>':''}<div class="pr">${rp(price)}<small> /${yr?'tahun':'bulan'}</small></div>${yr?'<p class="eq">setara '+rp(p.price*10/12)+' per bulan</p>':''}<p class="d">${esc(p.desc||'')}</p><ul><li>${lm(p.routers)} router</li><li>${lm(p.accounts)} pelanggan (client)</li><li>Akun admin dashboard tanpa batas</li><li>Trial ${CFG.trialDays} hari</li>${p.support?'<li>'+esc(p.support)+'</li>':''}</ul><details><summary>Lihat semua fitur</summary><ul>${feat}</ul></details><a class="btn ${p.hot?'on':''}" href="#daftar" data-p="${esc(p.id)}">Pilih ${esc(p.name)}</a></div>`}).join('');
 const tnote=$('#taxnote');
 if(taxPct>0){ if(tnote) tnote.textContent='Harga belum termasuk PPN '+taxPct+'%.'; else $('#plans').insertAdjacentHTML('beforeend','<p class="sub" id="taxnote" style="grid-column:1/-1">Harga belum termasuk PPN '+taxPct+'%.</p>'); }
 else if(tnote) tnote.remove();
 $('#sel').innerHTML=plans.map(p=>`<option value="${esc(p.id)}">${esc(p.name)}, ${lm(p.routers)} router</option>`).join('');
 if(keep&&plans.some(p=>p.id===keep))$('#sel').value=keep;
 const yr=mon===12,R=(h,fn)=>`<tr><td>${h}</td>${plans.map(p=>'<td>'+fn(p)+'</td>').join('')}</tr>`;
 $('#cmp').innerHTML=`<thead><tr><th></th>${plans.map(p=>'<th>'+esc(p.name)+(p.hot?' '+ICS:'')+'</th>').join('')}</tr></thead><tbody>`
  +R(yr?'Harga per tahun':'Harga per bulan',p=>'<b>'+rp(yr?p.price*10:p.price)+'</b>'+(yr?'<small>hemat '+rp(p.price*2)+'</small>':''))
  +R('Router',p=>lm(p.routers))+R('Pelanggan (client)',p=>lm(p.accounts))+R('Akun admin dashboard',()=>'Tanpa batas')
  +R('Multi wilayah dan agen',()=>'<span class="y">'+ICK+'</span>')+R('Invoice dan pengingat WhatsApp',()=>'<span class="y">'+ICK+'</span>')+R('Isolir otomatis',()=>'<span class="y">'+ICK+'</span>')
  +R('Kuitansi dan rekap PDF',()=>'<span class="y">'+ICK+'</span>')+R('Remote modem pelanggan',()=>'<span class="y">'+ICK+'</span>')+R('Trial gratis',()=>CFG.trialDays+' hari')
  +R('Dukungan',p=>esc(p.support||'-'))+'</tbody>'}
document.querySelectorAll('#tg button').forEach(b=>b.onclick=()=>{mon=+b.dataset.m;document.querySelectorAll('#tg button').forEach(x=>x.classList.toggle('a',x===b));showPlans()});
$('#plans').addEventListener('click',e=>{const a=e.target.closest&&e.target.closest('[data-p]');if(a){$('#sel').value=a.dataset.p;updWal()}});
showPlans();
fetch(CFG.api+'/plans').then(r=>r.ok?r.json():Promise.reject()).then(d=>{const base=id=>CFG.plans.find(c=>c.id===id)||{};
 const l=(d.plans||d||[]).map(p=>{const c=base(p.id),has=k=>Object.prototype.hasOwnProperty.call(p,k)&&p[k]!==undefined;
  return {id:p.id,name:p.name,price:+(p.price??p.priceMonthly??c.price??0),routers:has('maxRouters')?p.maxRouters:(c.routers??null),accounts:has('maxClients')?p.maxClients:(c.accounts??null),hot:p.hot||c.hot,desc:c.desc||'',support:c.support||''}}).filter(p=>p.id&&p.name&&p.price>0);
 if(typeof d.taxPercent==='number')taxPct=d.taxPercent;
 if(l.length){plans=l;showPlans()}else if(taxPct>0)showPlans()}}).catch(()=>{});
// menu mobile
const nav=$('nav'),bg=$('#bg');bg.onclick=()=>{const o=nav.classList.toggle('open');bg.setAttribute('aria-expanded',o);bg.innerHTML=o?ICX:ICM};
document.querySelectorAll('#nl a').forEach(a=>a.addEventListener('click',()=>{nav.classList.remove('open');bg.setAttribute('aria-expanded','false');bg.innerHTML=ICM}));
// whatsapp
const waLink=t=>'https://wa.me/'+CFG.wa+'?text='+encodeURIComponent(t);
function updWal(){const f=$('#f');$('#wal').href=waLink('Halo, saya mau daftar Pulse paket '+((f.planId.selectedOptions[0]||{text:''}).text.split(',')[0]||'')+(f.name.value?' untuk usaha '+f.name.value:'')+'.')}
$('#f').addEventListener('input',updWal);$('#f').addEventListener('change',updWal);updWal();
$('#wc').href=waLink('Halo admin, saya butuh paket Pulse di atas 25 router / 1.500 client.');
// signup (wajib OTP WhatsApp)
const SU={id:null,g:null};let cdT=null;
const planName=f=>((f.planId.selectedOptions[0]||{text:''}).text.split(',')[0]||'');
function suReset(){SU.id=null;SU.g=null;const f=$('#f');f.classList.remove('otp');f.reset();f.email.readOnly=false;$('#lpw').hidden=false;$('#gnote').hidden=true;$('#gs').hidden=!CFG.google;$('#otc').value='';clearInterval(cdT);$('#sb').textContent='Daftar dan kirim kode WhatsApp'}
function enterGoogleSignup(g,gid){const f=$('#f');SU.g=gid;f.email.value=g.email;f.email.readOnly=true;if(g.name&&!f.name.value)f.name.value=g.name;$('#lpw').hidden=true;$('#gs').hidden=true;
 $('#gnote').hidden=false;$('#gnote').textContent='Email terverifikasi Google: '+g.email+'. Tinggal isi nama usaha, WhatsApp, dan paket.'}
function cooldown(n){const b=$('#ors');clearInterval(cdT);b.disabled=true;const t=()=>{b.textContent=n>0?'Kirim ulang kode ('+n+')':'Kirim ulang kode';if(n--<=0){clearInterval(cdT);b.disabled=false}};t();cdT=setInterval(t,1000)}
async function verifyOtp(){const f=$('#f'),err=$('#err');err.textContent='';const code=$('#otc').value.replace(/\D/g,'');
 if(code.length!==6){err.textContent='Masukkan 6 digit kode dari WhatsApp.';return}
 $('#ov').disabled=true;
 try{const d=await post('/signup/verify',{signupId:SU.id,code});
  if(d.session){keep(d.session);}
  $('#aem').value=f.email.value.trim();
  $('#tk').textContent=d.token||'(token dikirim ke WhatsApp/emailmu)';$('#wa2').href=waLink('Halo, saya baru daftar trial Pulse ('+f.name.value.trim()+', paket '+planName(f)+'). Mohon bantu pasangnya.');$('#m').classList.add('show');suReset();
  if(d.session)checkAcct(d.session,true)}
 catch(x){err.textContent=x.message;if(/kedaluwarsa|Terlalu banyak kode|Isi formulir/.test(x.message)){SU.id=null;f.classList.remove('otp');clearInterval(cdT)}}
 finally{$('#ov').disabled=false}}
$('#f').addEventListener('submit',async e=>{e.preventDefault();const f=e.target,err=$('#err');err.textContent='';
 if(SU.id)return verifyOtp();
 const gm=!!SU.g;
 if(!f.name.value.trim()||(!gm&&!/^\S+@\S+\.\S+$/.test(f.email.value))){err.textContent='Isi nama usaha dan email yang valid.';return}
 if(!gm&&f.password.value.length<8){err.textContent='Kata sandi minimal 8 karakter.';return}
 if(!/^(\+?62|0)8\d{7,12}$/.test(f.phone.value.replace(/[\s-]/g,''))){err.textContent='Isi nomor WhatsApp yang valid, mis. 0812xxxxxxx.';return}
 $('#sb').disabled=true;$('#sb').textContent='Mengirim kode…';
 try{const d=await post('/signup/start',{name:f.name.value.trim(),email:gm?undefined:f.email.value.trim(),phone:f.phone.value.trim(),password:gm?undefined:f.password.value,planId:f.planId.value,website:f.website.value,trialDays:CFG.trialDays,g:SU.g||undefined});
  SU.id=d.signupId;SU.g=null;$('#otpph').textContent=d.phone||'';f.classList.add('otp');$('#otc').value='';$('#otc').focus();cooldown(60)}
 catch(x){err.textContent=x.message;if(/Sesi Google/.test(x.message))suReset()}
 $('#sb').disabled=false;$('#sb').textContent='Daftar dan kirim kode WhatsApp'});
$('#ov').onclick=verifyOtp;$('#otc').addEventListener('keydown',e=>{if(e.key==='Enter'){e.preventDefault();verifyOtp()}});
$('#ors').onclick=async()=>{const err=$('#err');err.textContent='';try{await post('/signup/resend',{signupId:SU.id});cooldown(60);toastMsg('Kode dikirim ulang')}catch(x){err.textContent=x.message}};
function toastMsg(t){$('#err').style.color='var(--ok,#166534)';$('#err').textContent=t;setTimeout(()=>{$('#err').style.color='';if($('#err').textContent===t)$('#err').textContent=''},2500)}
$('#otb').onclick=ev=>{ev.preventDefault();SU.id=null;$('#f').classList.remove('otp');clearInterval(cdT);$('#err').textContent=''};
$('#cl').onclick=()=>$('#m').classList.remove('show');$('#cp').onclick=()=>{navigator.clipboard&&navigator.clipboard.writeText($('#tk').textContent);$('#cp').textContent='Tersalin'};

// ===== langganan dan pembayaran =====
const TK=/^(pls_[0-9a-f]{48}|pmt_[A-Za-z0-9_-]{10,200}\.[0-9a-f]{64})$/;
let tkn='';try{tkn=sessionStorage.getItem('pl_tk')||''}catch(e){}
const keep=t=>{tkn=t;try{sessionStorage.setItem('pl_tk',t)}catch(e){}};
const fd=s=>new Date(s).toLocaleDateString('id-ID',{day:'numeric',month:'long',year:'numeric'});
const ST={active:['Aktif','ok'],grace:['Masa tenggang','warn'],locked:['Terkunci','bad'],suspended:['Ditangguhkan','bad']};
async function post(path,body){const r=await fetch(CFG.api+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});let d={};try{d=await r.json()}catch(e){}if(!r.ok||d.ok===false)throw new Error(d.error||'Terjadi kesalahan');return d}
function showAcct(d){const t=d.tenant,l=d.limits||{},st=ST[t.state]||['-','warn'],box=$('#ar');
 const left=t.daysLeft>=0?t.daysLeft+' hari lagi':Math.abs(t.daysLeft)+' hari lewat';
 const opts=plans.map(p=>`<option value="${esc(p.id)}"${p.id===t.planId?' selected':''}>${esc(p.name)}, ${rp(p.price)}/bulan</option>`).join('');
 const warn=t.state==='locked'||t.state==='suspended'?'<div class="note">Fitur ubah data, isolir otomatis, dan pengingat sedang berhenti. Data tetap bisa dibaca. Bayar untuk mengaktifkan kembali.</div>':'';
 box.innerHTML=`<h3>${esc(t.name)}<span class="bd ${st[1]}">${st[0]}</span></h3>
 <div class="kv"><div><small>Paket</small><b>${esc(t.plan)}${t.trial?' (trial)':''}</b></div><div><small>Berlaku sampai</small><b>${fd(t.validUntil)}</b></div><div><small>Sisa</small><b>${left}</b></div></div>
 <div class="kv"><div><small>Router</small><b>${lm(l.maxRouters)}</b></div><div><small>Pelanggan (client)</small><b>${lm(l.maxClients)}</b></div></div>${warn}
 ${d.openInvoice?`<p style="color:var(--ink2);font-size:14px">Tagihan terbuka: <b>${rp(d.openInvoice.amount)}</b> (${esc(d.openInvoice.id)})</p>`:''}
 <div class="pr2"><label>Paket<select id="ap">${opts}</select></label><label>Periode<select id="am"><option value="1">Bulanan</option><option value="12">Tahunan (bayar 10 bulan)</option></select></label></div>
 <button class="btn on" id="apay">Bayar atau perpanjang</button>
 <div class="err" id="aperr" role="alert"></div><div id="apout"></div>`;
 box.classList.add('show')}
function endSession(){keep('');tkn='';$('#ar').classList.remove('show');$('#ar').innerHTML='';$('#aout').hidden=true;$('#apw').value=''}
async function checkAcct(tok,quiet){const e=$('#aerr');e.textContent='';
 if(!TK.test(tok)){if(!quiet)e.textContent='Masuk dulu dengan email dan kata sandi.';return null}
 $('#ab').disabled=true;
 try{const d=await post('/portal',{token:tok});showAcct(d);$('#aout').hidden=false;return d}
 catch(x){if(/Sesi/.test(x.message))endSession();if(!quiet)e.textContent=x.message;return null}
 finally{$('#ab').disabled=false}}
$('#af').addEventListener('submit',async ev=>{ev.preventDefault();const e=$('#aerr');e.textContent='';
 const em=$('#aem').value.trim(),pw=$('#apw').value;
 if(!/^\S+@\S+\.\S+$/.test(em)||!pw){e.textContent='Isi email dan kata sandi.';return}
 $('#ab').disabled=true;
 try{const lg=await post('/login',{email:em,password:pw});keep(lg.session);$('#apw').value='';await checkAcct(lg.session)}
 catch(x){e.textContent=x.message}
 finally{$('#ab').disabled=false}});
$('#aout').onclick=endSession;
$('#ar').addEventListener('click',async ev=>{if(ev.target.id!=='apay')return;
 const b=ev.target,e=$('#aperr'),o=$('#apout');e.textContent='';o.innerHTML='';b.disabled=true;b.textContent='Memproses…';
 try{const d=await post('/pay',{token:tkn,planId:$('#ap').value,months:+$('#am').value});
  if(d.provider==='midtrans'){location.href=d.redirectUrl;return}
  const inv=d.invoice,bank=d.bank?esc(d.bank):'Nomor rekening akan kami kirim lewat WhatsApp.';
  o.innerHTML=`<div class="note"><b>Tagihan ${esc(inv.id)}</b>\nTotal: <b>${rp(inv.amount)}</b>\n${bank}\nSetelah transfer, kirim bukti lewat WhatsApp. Masa aktif bertambah setelah kami verifikasi.</div><a class="btn on" target="_blank" rel="noopener" href="${waLink('Halo, saya sudah bayar tagihan Pulse '+inv.id+' sebesar '+rp(inv.amount)+'.')}">Konfirmasi lewat WhatsApp</a>`}
 catch(x){e.textContent=x.message;if(/Sesi/.test(x.message))endSession()}
 finally{b.disabled=false;b.textContent='Bayar atau perpanjang'}});
$('#go').onclick=ev=>{ev.preventDefault();$('#m').classList.remove('show');if(tkn)checkAcct(tkn);$('#akun').scrollIntoView({behavior:'smooth'})};
if(tkn)checkAcct(tkn,true);
// kembali dari halaman pembayaran (Midtrans menambahkan order_id di URL)
(function(){const q=new URLSearchParams(location.search);if(!q.get('order_id')&&!q.get('transaction_status'))return;
 history.replaceState(null,'',location.pathname+location.hash);
 const box=$('#ar');box.innerHTML='<h3>Memeriksa pembayaranmu…</h3><p style="color:var(--ink2);margin-top:6px">Status langganan diperbarui otomatis begitu pembayaran terkonfirmasi, biasanya dalam beberapa detik.</p>';box.classList.add('show');
 $('#akun').scrollIntoView();
 if(!TK.test(tkn))return;let n=0;const tick=async()=>{const d=await checkAcct(tkn,true);n++;if((d&&!d.openInvoice)||n>=8)return;setTimeout(tick,5000)};tick()})();
// ===== login / daftar via Google =====
if(CFG.google){$('#gs').hidden=false;$('#agb').hidden=false}
(async function(){const q=new URLSearchParams(location.search),g=q.get('g'),ge=q.get('ge');if(!g&&!ge)return;history.replaceState(null,'',location.pathname);
 if(ge){const M={unverified:'Email ini mendaftar dengan kata sandi. Masuk dengan email dan kata sandi.',gagal:'Login Google gagal, coba lagi.',state:'Sesi login Google kedaluwarsa, coba lagi.',denied:'Login Google dibatalkan.'};$('#aerr').textContent=M[ge]||M.gagal;$('#akun').scrollIntoView();return}
 try{const d=await post('/google/claim',{g});
  if(d.session){keep(d.session);await checkAcct(d.session);$('#akun').scrollIntoView()}
  else if(d.signup){enterGoogleSignup(d.signup,g);$('#daftar').scrollIntoView()}}
 catch(x){$('#err').textContent=x.message;$('#daftar').scrollIntoView()}})();
</script>
</body>
</html>
__HTML__*/
