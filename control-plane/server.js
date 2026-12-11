'use strict';
// Pulse Cloud — control plane SaaS untuk Pulse.
// Tanpa dependensi npm: hanya modul bawaan Node 22.5+ (http, crypto, node:sqlite).
//
// Env:
//   CLOUD_ADMIN_TOKEN        (wajib, ≥16 karakter acak) token admin untuk /admin/*
//   PAYMENT_WEBHOOK_SECRET   (wajib) kunci HMAC-SHA256 untuk /webhook/payment
//   CLOUD_PORT=5000          CLOUD_BIND=127.0.0.1 (ganti 0.0.0.0 hanya bila tanpa reverse proxy)
//   CLOUD_DATA_DIR=./data    lokasi cloud.db + kunci lisensi
//   TRUST_PROXY=true         percaya X-Forwarded-For (bila di belakang nginx/caddy)
//   RENEW_WINDOW_DAYS=7      invoice perpanjangan dibuat saat sisa masa aktif ≤ nilai ini
//   AUTO_INVOICE=true        buat invoice otomatis tiap 12 jam (selain endpoint manual)

const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const PORT = parseInt(process.env.CLOUD_PORT, 10) || 5000;
const BIND = process.env.CLOUD_BIND || '127.0.0.1';
const DATA = path.resolve(process.env.CLOUD_DATA_DIR || path.join(__dirname, 'data'));
const ADMIN_TOKEN = process.env.CLOUD_ADMIN_TOKEN || '';
const HOOK_SECRET = process.env.PAYMENT_WEBHOOK_SECRET || '';
const TRUST_PROXY = String(process.env.TRUST_PROXY || '').toLowerCase() === 'true';
const RENEW_WINDOW_DAYS = parseInt(process.env.RENEW_WINDOW_DAYS, 10) || 7;
const AUTO_INVOICE = String(process.env.AUTO_INVOICE || 'true').toLowerCase() !== 'false';
const DAY = 86400000;
const AUTO_PROVISION = String(process.env.AUTO_PROVISION || '').toLowerCase() === 'true'; // antre pembuatan instance; dikerjakan cloud/provisioner.js di VPS
const PORT_BASE = parseInt(process.env.PORT_BASE, 10) || 4100;
const BASE_DOMAIN = String(process.env.BASE_DOMAIN || '').replace(/^\.+|\.+$/g, ''); // mis. pulse.domain.id -> https://<slug>.pulse.domain.id
const SITE_URL = String(process.env.SITE_URL || '').replace(/\/$/, ''); // alamat web jualan, untuk tautan bayar di pesan
const TENANT_URL_MODE = String(process.env.TENANT_URL_MODE || 'subdomain').toLowerCase(); // 'subdomain' atau 'path' (bila DNS wildcard belum ada)
const TENANT_HUB_URL = String(process.env.TENANT_HUB_URL || (BASE_DOMAIN ? 'https://bill.' + BASE_DOMAIN : '')).replace(/\/+$/, '');
const BRAND = String(process.env.BRAND_NAME || 'Pulse Billing').slice(0, 60);
const SEND_TOKEN = String(process.env.NOTIFY_SEND_TOKEN || 'true').toLowerCase() !== 'false'; // kirim token lewat WA/email
const TAX_PERCENT = Math.min(Math.max(parseFloat(process.env.TAX_PERCENT) || 0, 0), 100); // PPN, mis. 11
const DUNNING_DAYS = String(process.env.DUNNING_DAYS || '7,3,1').split(',').map((x) => parseInt(x, 10)).filter((n) => Number.isInteger(n) && n > 0).sort((a, b) => b - a);
const AUTO_SUSPEND = String(process.env.AUTO_SUSPEND || 'true').toLowerCase() !== 'false';
const SUSPEND_GRACE_DAYS = parseInt(process.env.SUSPEND_GRACE_DAYS, 10) || 3;

if (ADMIN_TOKEN.length < 16) { console.error('CLOUD_ADMIN_TOKEN wajib diisi (≥16 karakter acak).'); process.exit(1); }
if (HOOK_SECRET.length < 8) { console.error('PAYMENT_WEBHOOK_SECRET wajib diisi.'); process.exit(1); }

// ---------- kunci lisensi (Ed25519) ----------
fs.mkdirSync(DATA, { recursive: true, mode: 0o700 });
const privFile = path.join(DATA, 'license-priv.pem');
const pubFile = path.join(DATA, 'license-pub.pem');
if (!fs.existsSync(privFile)) {
  const { privateKey } = crypto.generateKeyPairSync('ed25519');
  fs.writeFileSync(privFile, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  console.log('[cloud] kunci lisensi baru dibuat. BACKUP', privFile, '(RAHASIA, jangan masuk image/git).');
}
const privKey = crypto.createPrivateKey(fs.readFileSync(privFile));
if (!fs.existsSync(pubFile)) fs.writeFileSync(pubFile, crypto.createPublicKey(privKey).export({ type: 'spki', format: 'pem' }));

// ---------- database ----------
const db = new DatabaseSync(path.join(DATA, 'cloud.db'));
db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS plans (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, price INTEGER NOT NULL DEFAULT 0,
  max_routers INTEGER, max_users INTEGER, period_days INTEGER NOT NULL DEFAULT 30, active INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS tenants (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT, plan_id TEXT NOT NULL REFERENCES plans(id),
  token_hash TEXT NOT NULL UNIQUE, status TEXT NOT NULL DEFAULT 'active',
  valid_until INTEGER NOT NULL, created_at INTEGER NOT NULL, last_seen INTEGER
);
CREATE TABLE IF NOT EXISTS invoices (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES tenants(id), plan_id TEXT NOT NULL,
  amount INTEGER NOT NULL, period_days INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'open',
  ref TEXT, created_at INTEGER NOT NULL, paid_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_inv_tenant_status ON invoices(tenant_id, status);
`);
if (!db.prepare("SELECT 1 FROM pragma_table_info('plans') WHERE name='max_clients'").get()) db.exec('ALTER TABLE plans ADD COLUMN max_clients INTEGER');
if (!db.prepare("SELECT 1 FROM pragma_table_info('tenants') WHERE name='phone'").get()) db.exec('ALTER TABLE tenants ADD COLUMN phone TEXT');
if (!db.prepare("SELECT 1 FROM pragma_table_info('tenants') WHERE name='note'").get()) db.exec('ALTER TABLE tenants ADD COLUMN note TEXT');
for (const [c, d] of [['slug', 'TEXT'], ['port', 'INTEGER'], ['isolir_port', 'INTEGER'], ['prov_status', "TEXT NOT NULL DEFAULT 'none'"], ['prov_kind', 'TEXT'], ['prov_token', 'TEXT'], ['prov_url', 'TEXT'], ['prov_error', 'TEXT'], ['prov_at', 'INTEGER']]) {
  if (!db.prepare("SELECT 1 FROM pragma_table_info('tenants') WHERE name=?").get(c)) db.exec('ALTER TABLE tenants ADD COLUMN ' + c + ' ' + d);
}
for (const c of ['usage_routers', 'usage_clients', 'usage_users', 'usage_at']) {
  if (!db.prepare("SELECT 1 FROM pragma_table_info('tenants') WHERE name=?").get(c)) db.exec('ALTER TABLE tenants ADD COLUMN ' + c + ' INTEGER');
}
if (!db.prepare("SELECT 1 FROM pragma_table_info('tenants') WHERE name='email_verified'").get()) db.exec('ALTER TABLE tenants ADD COLUMN email_verified INTEGER NOT NULL DEFAULT 1'); // akun lama & buatan admin dianggap tepercaya
db.exec(`CREATE TABLE IF NOT EXISTS signups (
  id TEXT PRIMARY KEY, data TEXT NOT NULL, phone TEXT NOT NULL, code_hash TEXT NOT NULL, expires INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0, sends INTEGER NOT NULL DEFAULT 1, last_sent INTEGER NOT NULL, created_at INTEGER NOT NULL
);`);
if (!db.prepare("SELECT 1 FROM pragma_table_info('tenants') WHERE name='pw_hash'").get()) db.exec('ALTER TABLE tenants ADD COLUMN pw_hash TEXT');
// billing: nomor invoice berurutan, rincian pajak, jadwal pengingat
for (const [c, d] of [['number', 'TEXT'], ['subtotal', 'INTEGER'], ['tax', 'INTEGER NOT NULL DEFAULT 0'], ['tax_rate', 'INTEGER NOT NULL DEFAULT 0'], ['months', 'INTEGER']]) {
  if (!db.prepare("SELECT 1 FROM pragma_table_info('invoices') WHERE name=?").get(c)) db.exec('ALTER TABLE invoices ADD COLUMN ' + c + ' ' + d);
}
db.exec("UPDATE invoices SET subtotal=amount WHERE subtotal IS NULL");
db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_inv_number ON invoices(number) WHERE number IS NOT NULL");
for (const [c, d] of [['remind_stage', 'TEXT'], ['remind_at', 'INTEGER'], ['suspended_at', 'INTEGER']]) {
  if (!db.prepare("SELECT 1 FROM pragma_table_info('tenants') WHERE name=?").get(c)) db.exec('ALTER TABLE tenants ADD COLUMN ' + c + ' ' + d);
}
const notifier = require('./notify')({ db });

const OTP_TTL = 10 * 60e3;
const SSO_SECRET = process.env.SSO_SECRET || ''; // rahasia sempit untuk member-area/landing: hanya boleh minta sesi login Google

// Migrasi best-effort dari db.json lama (bila ada & tabel masih kosong)
(function migrateLegacy() {
  const f = path.join(DATA, 'db.json');
  if (!fs.existsSync(f) || db.prepare('SELECT COUNT(*) c FROM tenants').get().c > 0) return;
  try {
    const old = JSON.parse(fs.readFileSync(f, 'utf8'));
    const ts = (v) => { const n = typeof v === 'number' ? v : Date.parse(v); return Number.isFinite(n) ? n : Date.now(); };
    for (const p of old.plans || []) {
      db.prepare('INSERT OR IGNORE INTO plans(id,name,price,max_routers,max_users,period_days) VALUES(?,?,?,?,?,?)')
        .run(String(p.id), String(p.name || p.id), p.price | 0, p.maxRouters ?? p.max_routers ?? null, p.maxUsers ?? p.max_users ?? null, p.periodDays || p.period_days || 30);
    }
    for (const t of old.tenants || []) {
      db.prepare('INSERT OR IGNORE INTO tenants(id,name,email,plan_id,token_hash,status,valid_until,created_at) VALUES(?,?,?,?,?,?,?,?)')
        .run(String(t.id), String(t.name || t.id), t.email || null, String(t.planId || t.plan_id), t.tokenHash || t.token_hash || sha(String(t.token || crypto.randomUUID())),
          t.status === 'suspended' ? 'suspended' : 'active', ts(t.validUntil ?? t.valid_until), ts(t.createdAt ?? t.created_at));
    }
    for (const i of old.invoices || []) {
      db.prepare('INSERT OR IGNORE INTO invoices(id,tenant_id,plan_id,amount,period_days,status,ref,created_at,paid_at) VALUES(?,?,?,?,?,?,?,?,?)')
        .run(String(i.id), String(i.tenantId || i.tenant_id), String(i.planId || i.plan_id), i.amount | 0, i.periodDays || 30, i.status === 'paid' ? 'paid' : 'open', i.ref || null, ts(i.createdAt ?? i.created_at), i.paidAt ? ts(i.paidAt) : null);
    }
    fs.renameSync(f, f + '.migrated');
    console.log('[cloud] db.json dimigrasi ke SQLite.');
  } catch (e) { console.error('[cloud] migrasi db.json gagal (dilewati):', e.message); }
})();

if (db.prepare('SELECT COUNT(*) c FROM plans').get().c === 0) {
  // Paket awal = paket di web jualan (pulse-landing). Batas akun login dashboard (maxUsers) dibiarkan tanpa batas.
  // Ubah kapan saja lewat PUT /admin/plans.
  const ins = db.prepare('INSERT INTO plans(id,name,price,max_routers,max_clients,max_users,period_days) VALUES(?,?,?,?,?,?,30)');
  ins.run('hemat-a', 'Hemat', 79999, 2, 150, null);
  ins.run('reguler-1', 'Reguler', 159999, 5, 350, null);
  ins.run('pro', 'Pro', 329000, 10, 750, null);
  ins.run('super', 'Super', 599999, 25, 1500, null);
}

// ---------- util ----------
function sha(s) { return crypto.createHash('sha256').update(s).digest('hex'); }
function safeEq(a, b) { return crypto.timingSafeEqual(crypto.createHash('sha256').update(String(a)).digest(), crypto.createHash('sha256').update(String(b)).digest()); }
function newToken() { return 'pls_' + crypto.randomBytes(24).toString('hex'); }

// ---------- akun pelanggan: email + kata sandi (scrypt) ----------
const PW_MIN = 8;
const pwCheck = (pw) => (typeof pw === 'string' && pw.length >= PW_MIN && pw.length <= 200 ? null : 'Kata sandi minimal ' + PW_MIN + ' karakter.');
function hashPw(pw) { const salt = crypto.randomBytes(16); const h = crypto.scryptSync(pw, salt, 32); return 'scrypt$' + salt.toString('hex') + '$' + h.toString('hex'); }
function verifyPw(pw, stored) {
  const m = /^scrypt\$([0-9a-f]{32})\$([0-9a-f]{64})$/.exec(stored || '');
  const salt = Buffer.from(m ? m[1] : '00'.repeat(16), 'hex');
  const h = crypto.scryptSync(String(pw), salt, 32); // selalu dihitung, supaya waktu respons sama untuk email tak dikenal
  return !!m && crypto.timingSafeEqual(h, Buffer.from(m[2], 'hex'));
}
// rahasia penanda sesi portal: file di folder data (dibuat otomatis, 0600)
const PORTAL_SECRET = (() => {
  const f = path.join(DATA, 'portal-secret');
  try { const s = fs.readFileSync(f, 'utf8').trim(); if (/^[0-9a-f]{64}$/.test(s)) return s; } catch (e) { /* belum ada */ }
  const s = crypto.randomBytes(32).toString('hex'); fs.writeFileSync(f, s + '\n', { mode: 0o600 }); return s;
})();
const SESSION_RE = /^pmt_([A-Za-z0-9_-]{10,200})\.([0-9a-f]{64})$/;
// sesi tanpa status: berisi id tenant + kedaluwarsa, ditandatangani HMAC. Ikut gugur bila kata sandi diganti.
const sessSig = (body, t) => crypto.createHmac('sha256', PORTAL_SECRET).update(body + '|' + String(t.pw_hash || '').slice(-24)).digest('hex');
function makeSession(t, hours) {
  const exp = Date.now() + Math.min(Math.max(Number(hours) || 12, 1), 72) * 3600e3;
  const body = Buffer.from(JSON.stringify({ i: t.id, e: exp })).toString('base64url');
  return { session: 'pmt_' + body + '.' + sessSig(body, t), expiresAt: new Date(exp).toISOString() };
}
function tenantFromSession(tok) {
  const m = SESSION_RE.exec(tok || ''); if (!m) return null;
  let d; try { d = JSON.parse(Buffer.from(m[1], 'base64url').toString('utf8')); } catch (e) { return null; }
  if (!d || typeof d.i !== 'string' || !(d.e > Date.now())) return null;
  const t = db.prepare('SELECT * FROM tenants WHERE id=?').get(d.i);
  if (!t || !t.pw_hash) return null;
  const a = Buffer.from(sessSig(m[1], t), 'hex'), b = Buffer.from(m[2], 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b) ? t : null;
}
function send(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(body);
}
function sendCsv(res, filename, header, rows) {
  const esc = (v) => {
    const s = v === null || v === undefined ? '' : String(v);
    return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  const body = '\ufeff' + [header, ...rows].map((r) => r.map(esc).join(',')).join('\r\n') + '\r\n';
  res.writeHead(200, {
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': 'attachment; filename="' + filename + '"',
    'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff'
  });
  res.end(body);
}
function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []; let n = 0;
    req.on('data', (c) => { n += c.length; if (n > limit) { reject(Object.assign(new Error('body terlalu besar'), { status: 413 })); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
async function readJson(req) {
  const raw = await readBody(req);
  if (!raw.length) return {};
  try { return JSON.parse(raw.toString('utf8')); } catch (e) { throw Object.assign(new Error('JSON tidak valid'), { status: 400 }); }
}
function clientIp(req) {
  if (TRUST_PROXY) { const x = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim(); if (x) return x; }
  return req.socket.remoteAddress || '?';
}
const buckets = new Map();
function limited(key, max, windowMs) {
  const now = Date.now(); let b = buckets.get(key);
  if (!b || now > b.reset) { b = { n: 0, reset: now + windowMs }; buckets.set(key, b); }
  return ++b.n > max;
}
setInterval(() => { const now = Date.now(); for (const [k, b] of buckets) if (now > b.reset) buckets.delete(k); }, 60000).unref();
function bearer(req) { const m = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization || ''); return m ? m[1] : ''; }

const getPlan = (id) => db.prepare('SELECT * FROM plans WHERE id=?').get(id);
const tenantView = (t) => ({ hasPassword: !!t.pw_hash, id: t.id, name: t.name, email: t.email, phone: t.phone || null, note: t.note || null, planId: t.plan_id, status: t.status, validUntil: new Date(t.valid_until).toISOString(), createdAt: new Date(t.created_at).toISOString(), lastSeen: t.last_seen ? new Date(t.last_seen).toISOString() : null,
  provision: { status: t.prov_status || 'none', slug: t.slug || null, port: t.port || null, url: effectiveTenantUrl(t), error: t.prov_error || null },
  usage: usageView(t) });
const usageView = (t) => ({ routers: t.usage_routers ?? null, clients: t.usage_clients ?? null, users: t.usage_users ?? null, at: t.usage_at ? new Date(t.usage_at).toISOString() : null });
const invoiceView = (i) => ({ id: i.id, number: i.number || null, tenantId: i.tenant_id, planId: i.plan_id, subtotal: i.subtotal ?? i.amount, tax: i.tax || 0, taxRate: i.tax_rate || 0, amount: i.amount, months: i.months || null, periodDays: i.period_days, status: i.status, ref: i.ref, createdAt: new Date(i.created_at).toISOString(), paidAt: i.paid_at ? new Date(i.paid_at).toISOString() : null });
const planView = (p) => ({ id: p.id, name: p.name, price: p.price, maxRouters: p.max_routers, maxClients: p.max_clients, maxUsers: p.max_users, periodDays: p.period_days, active: !!p.active });

const fmtD = (ms) => new Date(ms).toLocaleDateString('id-ID', { day: 'numeric', month: 'long', year: 'numeric' });
const rpf = (n) => 'Rp ' + Math.round(n).toLocaleString('id-ID');
const tenantUrl = (slug) => {
  if (!slug) return null;
  if (TENANT_URL_MODE === 'path' && TENANT_HUB_URL) return TENANT_HUB_URL + '/pilih-set?k=' + encodeURIComponent(slug);
  return BASE_DOMAIN ? 'https://' + slug + '-app.' + BASE_DOMAIN : null;
};
// prov_url dipakai apa adanya pada mode subdomain; pada mode path selalu dihitung ulang
const effectiveTenantUrl = (t) => (TENANT_URL_MODE === 'path' ? tenantUrl(t.slug) : (t.prov_url || tenantUrl(t.slug)));
function slugFor(name) {
  const base = (String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 22).replace(/-+$/, '')) || 'tenant';
  let s = base.length < 2 ? base + 'x' : base;
  while (db.prepare('SELECT 1 FROM tenants WHERE slug=?').get(s)) s = base + '-' + crypto.randomBytes(2).toString('hex');
  return s;
}
function queueProvision(id, token, kind) { db.prepare("UPDATE tenants SET prov_status='pending', prov_kind=?, prov_token=?, prov_error=NULL, prov_at=NULL WHERE id=?").run(kind, token, id); }
function tell(tenantId, subject, text) { try { const t = db.prepare('SELECT * FROM tenants WHERE id=?').get(tenantId); if (t) notifier.send(t, subject, text); } catch (e) { console.error('[cloud] notifikasi:', e.message); } }
const MEMBER_URL = String(process.env.MEMBER_URL || '').replace(/\/$/, ''); // alamat member area (member-web), opsional
const payLine = () => (SITE_URL ? '\nBayar atau perpanjang: ' + SITE_URL + '/#akun (tempel token lisensi Anda).' : '')
  + (MEMBER_URL ? '\nMember area (sisa langganan, riwayat bayar, pemakaian): ' + MEMBER_URL + ' (masuk dengan token lisensi Anda).' : '');

function signLicense(t, plan) {
  const payload = {
    v: 1, tenant: t.id, name: t.name, planId: plan.id, plan: plan.name,
    maxRouters: plan.max_routers, maxClients: plan.max_clients, maxUsers: plan.max_users,
    validUntil: new Date(t.valid_until).toISOString(), status: t.status, issuedAt: new Date().toISOString(),
  };
  const b = Buffer.from(JSON.stringify(payload));
  return { payload: b.toString('base64'), sig: crypto.sign(null, b, privKey).toString('base64') };
}

// ---------- logika bisnis ----------
function nextInvoiceNumber(now) {
  const ym = new Date(now).toISOString().slice(0, 7).replace('-', '');
  const last = db.prepare("SELECT number FROM invoices WHERE number LIKE ? ORDER BY number DESC LIMIT 1").get('INV/' + ym + '/%');
  const seq = last ? parseInt(String(last.number).split('/')[2], 10) + 1 : 1;
  return 'INV/' + ym + '/' + String(seq).padStart(4, '0');
}
// total = subtotal + PPN. 'amount' tetap diisi total agar kompatibel dengan kode lama.
function createInvoice(t, plan, opts) {
  const now = Date.now();
  const months = opts.months || 1;
  const days = opts.days || plan.period_days;
  const subtotal = opts.subtotal;
  const tax = Math.round(subtotal * TAX_PERCENT / 100);
  const id = 'inv_' + crypto.randomBytes(8).toString('hex');
  db.prepare('INSERT INTO invoices(id,tenant_id,plan_id,amount,period_days,created_at,number,subtotal,tax,tax_rate,months) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
    .run(id, t.id, plan.id, subtotal + tax, days, now, nextInvoiceNumber(now), subtotal, tax, TAX_PERCENT, months);
  return db.prepare('SELECT * FROM invoices WHERE id=?').get(id);
}
const rpT = (n) => (TAX_PERCENT > 0 ? ' (termasuk PPN ' + TAX_PERCENT + '%)' : '');

function generateInvoices() {
  const now = Date.now(); const created = [];
  const rows = db.prepare(`SELECT t.* FROM tenants t WHERE t.status='active' AND t.valid_until <= ?
    AND NOT EXISTS (SELECT 1 FROM invoices i WHERE i.tenant_id=t.id AND i.status='open')`).all(now + RENEW_WINDOW_DAYS * DAY);
  for (const t of rows) {
    const plan = getPlan(t.plan_id);
    if (!plan || !plan.active || plan.price <= 0) continue;
    const inv = createInvoice(t, plan, { months: 1, days: plan.period_days, subtotal: plan.price });
    created.push(inv.id);
    tell(t.id, 'Tagihan ' + BRAND, 'Halo ' + t.name + ', tagihan ' + BRAND + ' ' + (inv.number || inv.id) + ': ' + rpf(inv.amount) + rpT(inv.amount) + ' untuk paket ' + plan.name + ' (jatuh tempo ' + fmtD(t.valid_until) + ').' + payLine());
  }
  return created;
}

// Pengingat bertingkat (H-7/H-3/H-1) + penangguhan otomatis setelah grace.
function dunningTick() {
  const now = Date.now(); const actions = { reminded: 0, suspended: 0 };
  // 1) pengingat: satu kali per tahap, hanya bila ada invoice terbuka
  for (const t of db.prepare("SELECT * FROM tenants WHERE status='active' AND valid_until>?").all(now)) {
    const days = Math.ceil((t.valid_until - now) / DAY);
    if (!DUNNING_DAYS.includes(days)) continue;
    const stage = 'd' + days;
    if (t.remind_stage === stage) continue;
    const inv = db.prepare("SELECT * FROM invoices WHERE tenant_id=? AND status='open' ORDER BY created_at DESC LIMIT 1").get(t.id);
    if (!inv) continue;
    db.prepare('UPDATE tenants SET remind_stage=?, remind_at=? WHERE id=?').run(stage, now, t.id);
    const plan = getPlan(t.plan_id);
    tell(t.id, 'Pengingat tagihan ' + BRAND, 'Halo ' + t.name + ', masa aktif paket ' + (plan ? plan.name : '') + ' tersisa ' + days + ' hari (sampai ' + fmtD(t.valid_until) + ').\n'
      + 'Tagihan ' + (inv.number || inv.id) + ': ' + rpf(inv.amount) + rpT(inv.amount) + '.\n'
      + 'Mohon segera melakukan pembayaran agar layanan tidak terhenti.' + payLine());
    actions.reminded++;
  }
  // 2) penangguhan otomatis setelah masa tenggang
  if (AUTO_SUSPEND) {
    for (const t of db.prepare("SELECT * FROM tenants WHERE status='active' AND valid_until < ?").all(now - SUSPEND_GRACE_DAYS * DAY)) {
      db.prepare("UPDATE tenants SET status='suspended', suspended_at=? WHERE id=?").run(now, t.id);
      tell(t.id, 'Layanan ' + BRAND + ' ditangguhkan', 'Halo ' + t.name + ', masa aktif paket Anda sudah lewat ' + SUSPEND_GRACE_DAYS + ' hari dan layanan ditangguhkan sementara. '
        + 'Data Anda tetap aman. Setelah pembayaran diterima, layanan aktif kembali otomatis.' + payLine());
      actions.suspended++;
    }
  }
  return actions;
}

function markPaid(invoiceId, ref) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const inv = db.prepare('SELECT * FROM invoices WHERE id=?').get(invoiceId);
    if (!inv) { db.exec('ROLLBACK'); return { code: 404, body: { ok: false, error: 'invoice_not_found' } }; }
    if (inv.status === 'paid') { db.exec('COMMIT'); return { code: 200, body: { ok: true, already: true } }; } // idempoten
    // invoice 'void' yang ternyata dibayar (mis. pelanggan memilih paket lain setelah membuka halaman bayar) tetap dikreditkan: uang sudah masuk.
    if (inv.status !== 'open' && inv.status !== 'void') { db.exec('ROLLBACK'); return { code: 409, body: { ok: false, error: 'invoice_' + inv.status } }; }
    const now = Date.now();
    const t = db.prepare('SELECT * FROM tenants WHERE id=?').get(inv.tenant_id);
    const base = Math.max(t.valid_until, now);
    db.prepare("UPDATE invoices SET status='paid', ref=?, paid_at=? WHERE id=?").run(ref ? String(ref).slice(0, 200) : null, now, inv.id);
    db.prepare('UPDATE tenants SET valid_until=?, status=\'active\' WHERE id=?').run(base + inv.period_days * DAY, t.id);
    db.prepare("UPDATE tenants SET remind_stage=NULL, remind_at=NULL, suspended_at=NULL WHERE id=?").run(t.id);
    if (inv.plan_id !== t.plan_id && getPlan(inv.plan_id)) db.prepare('UPDATE tenants SET plan_id=? WHERE id=?').run(inv.plan_id, t.id); // bayar paket lain = ganti paket
    db.exec('COMMIT');
    tell(t.id, 'Pembayaran diterima', 'Halo ' + t.name + ', pembayaran ' + rpf(inv.amount) + ' (' + (inv.number || inv.id) + ') sudah kami terima. Masa aktif ' + BRAND + ' Anda sekarang sampai ' + fmtD(base + inv.period_days * DAY) + '. Terima kasih.');
    return { code: 200, body: { ok: true, validUntil: new Date(base + inv.period_days * DAY).toISOString() } };
  } catch (e) { try { db.exec('ROLLBACK'); } catch (_) { /* noop */ } throw e; }
}


// ---------- akses database baca-saja ----------
const DB_SECRET = /token_hash|pw_hash|prov_token/i;
const dbMask = (r) => { const o = {}; for (const [k, v] of Object.entries(r)) o[k] = DB_SECRET.test(k) ? '••••' : (typeof v === 'bigint' ? Number(v) : v); return o; };
let _ro = null;
const dbRO = () => _ro || (_ro = new DatabaseSync(path.join(DATA, 'cloud.db'), { readOnly: true })); // koneksi terpisah: SQL apa pun di sini tidak bisa menulis


// ---------- pendaftaran dengan OTP WhatsApp ----------
const otpHash = (id, code) => crypto.createHmac('sha256', PORTAL_SECRET).update('otp|' + id + '|' + code).digest('hex');
const MAX_PER_PHONE = parseInt(process.env.SIGNUP_MAX_PER_PHONE, 10) || 2; // batas akun per nomor WA (cegah trial berulang)
const maskPhone = (n) => n.slice(0, 4) + '•'.repeat(Math.max(n.length - 7, 2)) + n.slice(-3);
function sendOtp(sid, phone, code) {
  return notifier.sendNow(phone, 'Kode verifikasi ' + BRAND + ': ' + code + '\nBerlaku 10 menit. Jangan berikan kode ini kepada siapa pun, termasuk yang mengaku dari ' + BRAND + '.');
}
function createSignupTenant(d) {
  const plan = getPlan(d.planId);
  if (!plan || !plan.active) return { code: 400, body: { ok: false, error: 'plan_invalid' } };
  if (d.email && db.prepare('SELECT 1 FROM tenants WHERE lower(email)=? AND (pw_hash IS NOT NULL OR email_verified=1)').get(d.email.toLowerCase())) return { code: 409, body: { ok: false, error: 'Email ini sudah terdaftar. Silakan masuk.' } };
  const id = 'ten_' + crypto.randomBytes(6).toString('hex'), token = newToken(), now = Date.now();
  const trial = d.trialDays;
  // akun Google tidak punya sandi ketikan; sesi portal butuh penanda sandi, jadi isi sandi acak yang tidak pernah dibagikan
  const pwh = d.pwh || hashPw(crypto.randomBytes(24).toString('hex'));
  db.prepare('INSERT INTO tenants(id,name,email,phone,plan_id,token_hash,valid_until,created_at,pw_hash,email_verified) VALUES(?,?,?,?,?,?,?,?,?,?)')
    .run(id, d.name, d.email, d.phone, plan.id, sha(token), now + trial * DAY, now, pwh, d.emailVerified ? 1 : 0);
  if (AUTO_PROVISION) {
    const mx = db.prepare('SELECT MAX(port) p FROM tenants').get().p || 0;
    const port = Math.max(PORT_BASE, mx + 2);
    db.prepare('UPDATE tenants SET slug=?, port=?, isolir_port=? WHERE id=?').run(slugFor(d.name), port, port + 1, id);
    queueProvision(id, token, 'create');
  }
  tell(id, 'Pendaftaran ' + BRAND + ' berhasil', 'Halo ' + d.name + ', pendaftaran ' + BRAND + ' berhasil. Paket ' + plan.name + ', trial sampai ' + fmtD(now + trial * DAY) + '.'
    + (SEND_TOKEN ? '\n\nToken lisensi Anda (RAHASIA, dipakai untuk pemasangan, BUKAN untuk masuk akun):\n' + token : '')
    + (d.pwh ? '\n\nMasuk ke Member Area dengan email ' + d.email + ' dan kata sandi yang Anda buat saat mendaftar.' : '\n\nMasuk ke Member Area dengan tombol "Masuk dengan Google" memakai email ' + d.email + '.')
    + (AUTO_PROVISION ? '\n\nDashboard Anda sedang disiapkan, kami kabari lagi begitu siap.' : '\n\nKami akan menghubungi Anda untuk pemasangan dashboard.') + payLine());
  const t = db.prepare('SELECT * FROM tenants WHERE id=?').get(id);
  return { code: 201, body: { ok: true, tenant: tenantView(t), token, ...makeSession(t, 12) }, tenant: t };
}

// ---------- router ----------
async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname.replace(/\/+$/, '') || '/';
  const m = req.method;
  const ip = clientIp(req);

  if (p === '/healthz' && m === 'GET') return send(res, 200, { ok: true });
  // Port ini hanya API + akses database. Tidak ada halaman login; panel admin ada di admin-panel (port 4050).
  if ((p === '/' || p === '/panel') && m === 'GET') return send(res, 200, { ok: true, service: 'pulse-control-plane', note: 'API & database. Panel admin: admin-panel (port 4050).' });

  // --- tenant menarik lisensi ---
  if (p === '/license' && m === 'GET') {
    if (limited('lic:' + ip, 120, 60000)) return send(res, 429, { ok: false, error: 'rate_limited' });
    const tok = bearer(req);
    const t = tok ? db.prepare('SELECT * FROM tenants WHERE token_hash=?').get(sha(tok)) : null;
    if (!t) { if (limited('licfail:' + ip, 20, 60000)) return send(res, 429, { ok: false, error: 'rate_limited' }); return send(res, 401, { ok: false, error: 'unauthorized' }); }
    db.prepare('UPDATE tenants SET last_seen=? WHERE id=?').run(Date.now(), t.id);
    const plan = getPlan(t.plan_id);
    if (!plan) return send(res, 500, { ok: false, error: 'plan_missing' });
    return send(res, 200, signLicense(t, plan));
  }

  // --- instance melaporkan pemakaian (router / client / akun) untuk member area & panel admin ---
  if (p === '/license/usage' && m === 'POST') {
    if (limited('use:' + ip, 120, 60000)) return send(res, 429, { ok: false, error: 'rate_limited' });
    const tok = bearer(req);
    const t = tok ? db.prepare('SELECT * FROM tenants WHERE token_hash=?').get(sha(tok)) : null;
    if (!t) { if (limited('usefail:' + ip, 20, 60000)) return send(res, 429, { ok: false, error: 'rate_limited' }); return send(res, 401, { ok: false, error: 'unauthorized' }); }
    if (limited('usetn:' + t.id, 30, 60000)) return send(res, 429, { ok: false, error: 'rate_limited' });
    const b = await readJson(req);
    const n = (v) => (Number.isInteger(v) && v >= 0 && v <= 1e6 ? v : null);
    const cur = (k, v) => (v === null ? t[k] : v); // nilai yang belum terbaca (null) tidak menimpa hitungan terakhir
    db.prepare('UPDATE tenants SET usage_routers=?, usage_clients=?, usage_users=?, usage_at=?, last_seen=? WHERE id=?')
      .run(cur('usage_routers', n(b.routers)), cur('usage_clients', n(b.clients)), cur('usage_users', n(b.users)), Date.now(), Date.now(), t.id);
    return send(res, 200, { ok: true });
  }

  // --- webhook pembayaran ---
  if (p === '/webhook/payment' && m === 'POST') {
    if (limited('hook:' + ip, 120, 60000)) return send(res, 429, { ok: false, error: 'rate_limited' });
    const raw = await readBody(req);
    const sig = String(req.headers['x-signature'] || '').replace(/^sha256=/i, '').trim().toLowerCase();
    const expect = crypto.createHmac('sha256', HOOK_SECRET).update(raw).digest('hex');
    if (!/^[0-9a-f]{64}$/.test(sig) || !crypto.timingSafeEqual(Buffer.from(sig, 'hex'), Buffer.from(expect, 'hex'))) {
      if (limited('hookfail:' + ip, 20, 60000)) return send(res, 429, { ok: false, error: 'rate_limited' });
      return send(res, 401, { ok: false, error: 'bad_signature' });
    }
    let body; try { body = JSON.parse(raw.toString('utf8')); } catch (e) { return send(res, 400, { ok: false, error: 'bad_json' }); }
    if (!body || typeof body.invoiceId !== 'string') return send(res, 400, { ok: false, error: 'invoiceId_required' });
    if (body.status !== 'paid') return send(res, 200, { ok: true, ignored: true });
    const r = markPaid(body.invoiceId, body.ref);
    return send(res, r.code, r.body);
  }


  // --- login Google (SSO): pemanggil sudah memverifikasi email lewat Google. Rahasia khusus SSO_SECRET (atau token admin). ---
  if (p === '/sso/google' && m === 'POST') {
    const tok = bearer(req);
    if (!tok || !((SSO_SECRET && safeEq(tok, SSO_SECRET)) || safeEq(tok, ADMIN_TOKEN))) {
      if (limited('ssofail:' + ip, 10, 60000)) return send(res, 429, { ok: false, error: 'rate_limited' });
      return send(res, 401, { ok: false, error: 'unauthorized' });
    }
    if (limited('sso:' + ip, 120, 60000)) return send(res, 429, { ok: false, error: 'rate_limited' });
    const b = await readJson(req);
    const email = String(b.email || '').trim().toLowerCase().slice(0, 200);
    if (!/^\S+@\S+\.\S+$/.test(email)) return send(res, 400, { ok: false, error: 'email_invalid' });
    const t = db.prepare('SELECT * FROM tenants WHERE lower(email)=? ORDER BY (pw_hash IS NOT NULL) DESC, created_at LIMIT 1').get(email);
    if (!t) return send(res, 404, { ok: false, error: 'not_registered' });
    if (!t.email_verified) return send(res, 409, { ok: false, error: 'email_unverified' }); // daftar pakai sandi tanpa verifikasi email: cegah pengambilalihan lewat Google
    if (!t.pw_hash) { // akun yang dibuat lewat Google belum punya sandi; sesi butuh penanda: isi sandi acak yang tak pernah dibagikan
      db.prepare('UPDATE tenants SET pw_hash=? WHERE id=? AND pw_hash IS NULL').run(hashPw(crypto.randomBytes(24).toString('hex')), t.id);
    }
    return send(res, 200, { ok: true, ...makeSession(db.prepare('SELECT * FROM tenants WHERE id=?').get(t.id), b.hours) });
  }

  // --- login pelanggan: email + kata sandi akun yang dibuat saat daftar -> sesi portal (bukan token lisensi) ---
  if (p === '/portal/login' && m === 'POST') {
    const b = await readJson(req);
    const email = String(b.email || '').trim().toLowerCase().slice(0, 200), pw = String(b.password || '').slice(0, 200);
    if (limited('plogin:' + ip, 200, 600000) || (email && limited('ploginE:' + email, 10, 600000))) return send(res, 429, { ok: false, error: 'rate_limited' });
    const t = email ? db.prepare('SELECT * FROM tenants WHERE lower(email)=? AND pw_hash IS NOT NULL').get(email) : null;
    const ok = verifyPw(pw, t && t.pw_hash); // dihitung juga saat email tidak ada
    if (!t || !ok) return send(res, 401, { ok: false, error: 'unauthorized' });
    return send(res, 200, { ok: true, ...makeSession(t, b.hours) });
  }

  // --- portal tenant (swalayan): status langganan & buat invoice. Dikunci dengan sesi login / token tenant, bukan token admin ---
  if (p === '/portal/me' || p === '/portal/invoice' || p === '/portal/invoices' || p === '/portal/plans' || p === '/portal/password') {
    const tok = bearer(req);
    const viaSession = tok.startsWith('pmt_');
    const t = viaSession ? tenantFromSession(tok) : (/^pls_[0-9a-f]{48}$/.test(tok) ? db.prepare('SELECT * FROM tenants WHERE token_hash=?').get(sha(tok)) : null);
    if (!t) { if (limited('portalfail:' + ip, 20, 60000)) return send(res, 429, { ok: false, error: 'rate_limited' }); return send(res, 401, { ok: false, error: 'unauthorized' }); }
    if (limited('portal:' + t.id, 60, 60000)) return send(res, 429, { ok: false, error: 'rate_limited' });
    const plan = getPlan(t.plan_id);

    if (p === '/portal/me' && m === 'GET') {
      const now = Date.now(); const grace = parseInt(process.env.LICENSE_GRACE_DAYS, 10) || 7;
      let state = 'active';
      if (t.status === 'suspended') state = 'suspended'; else if (now > t.valid_until + grace * DAY) state = 'locked'; else if (now > t.valid_until) state = 'grace';
      const open = db.prepare("SELECT * FROM invoices WHERE tenant_id=? AND status='open' ORDER BY created_at DESC LIMIT 1").get(t.id);
      const paid = db.prepare("SELECT * FROM invoices WHERE tenant_id=? AND status='paid' ORDER BY paid_at DESC LIMIT 1").get(t.id);
      return send(res, 200, {
        ok: true,
        tenant: { name: t.name, email: t.email, state, planId: t.plan_id, plan: plan ? plan.name : t.plan_id, validUntil: new Date(t.valid_until).toISOString(), daysLeft: Math.ceil((t.valid_until - now) / DAY), trial: !paid },
        limits: plan ? { maxRouters: plan.max_routers, maxClients: plan.max_clients, maxUsers: plan.max_users } : null,
        usage: usageView(t),
        instance: { status: t.prov_status || 'none', url: effectiveTenantUrl(t), lastSeen: t.last_seen ? new Date(t.last_seen).toISOString() : null },
        contact: { phone: t.phone || null },
        openInvoice: open ? invoiceView(open) : null,
        lastPaid: paid ? { paidAt: new Date(paid.paid_at).toISOString(), amount: paid.amount } : null,
      });
    }

    if (p === '/portal/invoices' && m === 'GET') { // riwayat tagihan & pembayaran milik tenant ini saja (invoice batal tidak ditampilkan)
      const rows = db.prepare("SELECT * FROM invoices WHERE tenant_id=? AND status IN ('paid','open') ORDER BY COALESCE(paid_at, created_at) DESC LIMIT 200").all(t.id);
      return send(res, 200, { ok: true, invoices: rows.map((i) => ({ ...invoiceView(i), planName: (getPlan(i.plan_id) || {}).name || i.plan_id })) });
    }
    if (p === '/portal/plans' && m === 'GET') return send(res, 200, { ok: true, plans: db.prepare('SELECT * FROM plans WHERE active=1 ORDER BY price').all().map(planView) });

    if (p === '/portal/password' && m === 'POST') { // ganti sandi (perlu sandi lama), atau atur sandi pertama kali lewat token lisensi (akun lama)
      const b = await readJson(req);
      const bad = pwCheck(b.newPassword); if (bad) return send(res, 400, { ok: false, error: bad });
      if (limited('ppw:' + t.id, 5, 600000)) return send(res, 429, { ok: false, error: 'rate_limited' });
      if (viaSession && !verifyPw(String(b.currentPassword || ''), t.pw_hash)) return send(res, 403, { ok: false, error: 'Kata sandi saat ini salah.' });
      if (!viaSession && !t.email) return send(res, 400, { ok: false, error: 'Akun ini belum punya email. Hubungi admin.' });
      if (db.prepare('SELECT 1 FROM tenants WHERE lower(email)=? AND pw_hash IS NOT NULL AND id<>?').get(String(t.email || '').toLowerCase(), t.id)) return send(res, 409, { ok: false, error: 'Email ini sudah dipakai akun lain. Hubungi admin.' });
      db.prepare('UPDATE tenants SET pw_hash=? WHERE id=?').run(hashPw(b.newPassword), t.id);
      return send(res, 200, { ok: true, note: 'Kata sandi disimpan. Sesi lama otomatis berakhir, silakan masuk lagi.' });
    }

    if (p === '/portal/invoice' && m === 'POST') {
      const b = await readJson(req);
      const want = getPlan(String(b.planId || t.plan_id));
      if (!want || !want.active) return send(res, 400, { ok: false, error: 'plan_invalid' });
      if (want.price <= 0) return send(res, 400, { ok: false, error: 'plan_free' });
      const months = Number(b.months) === 12 ? 12 : 1;
      const amount = months === 12 ? want.price * 10 : want.price; // tahunan = bayar 10 bulan, sama seperti di web jualan
      const days = months === 12 ? 365 : want.period_days;
      if (limited('pinv:' + t.id, 10, 3600000)) return send(res, 429, { ok: false, error: 'rate_limited' });
      db.exec('BEGIN IMMEDIATE');
      let inv;
      try {
        const open = db.prepare("SELECT * FROM invoices WHERE tenant_id=? AND status='open'").all(t.id);
        inv = open.find((i) => i.plan_id === want.id && (i.subtotal ?? i.amount) === amount && i.period_days === days);
        for (const i of open) if (!inv || i.id !== inv.id) db.prepare("UPDATE invoices SET status='void' WHERE id=?").run(i.id);
        if (!inv) inv = createInvoice(t, want, { months, days, subtotal: amount });
        db.exec('COMMIT');
      } catch (e) { try { db.exec('ROLLBACK'); } catch (_) { /* noop */ } throw e; }
      return send(res, 200, { ok: true, invoice: invoiceView(inv), plan: { id: want.id, name: want.name }, tenant: { name: t.name, email: t.email } });
    }
  }

  // --- admin ---
  if (p.startsWith('/admin/')) {
    if (limited('adm:' + ip, 300, 60000)) return send(res, 429, { ok: false, error: 'rate_limited' });
    const tok = bearer(req);
    if (!tok || !safeEq(tok, ADMIN_TOKEN)) {
      if (limited('admfail:' + ip, 10, 60000)) return send(res, 429, { ok: false, error: 'rate_limited' });
      return send(res, 401, { ok: false, error: 'unauthorized' });
    }
    let mm;

    // --- akses database (cloud.db), BACA-SAJA ---
    if (p === '/admin/db/tables' && m === 'GET') {
      const names = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((r) => r.name);
      return send(res, 200, { ok: true, file: 'cloud.db', readOnly: true, tables: names.map((n) => ({ name: n, rows: db.prepare('SELECT COUNT(*) c FROM "' + n + '"').get().c, columns: db.prepare('SELECT name,type FROM pragma_table_info(?)').all(n).map((c) => ({ name: c.name, type: c.type, hidden: DB_SECRET.test(c.name) })) })) });
    }
    if ((mm = /^\/admin\/db\/tables\/([A-Za-z0-9_]+)$/.exec(p)) && m === 'GET') {
      const ok = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=? AND name NOT LIKE 'sqlite_%'").get(mm[1]);
      if (!ok) return send(res, 404, { ok: false, error: 'table_not_found' });
      const limit = Math.min(Math.max(parseInt(url.searchParams.get('limit'), 10) || 50, 1), 500);
      const offset = Math.max(parseInt(url.searchParams.get('offset'), 10) || 0, 0);
      const total = db.prepare('SELECT COUNT(*) c FROM "' + mm[1] + '"').get().c;
      const rows = db.prepare('SELECT * FROM "' + mm[1] + '" LIMIT ? OFFSET ?').all(limit, offset).map(dbMask);
      return send(res, 200, { ok: true, table: mm[1], total, limit, offset, rows });
    }
    if (p === '/admin/db/query' && m === 'POST') {
      const b = await readJson(req);
      const sql = String(b.sql || '').trim().replace(/;+\s*$/, '');
      if (!sql || sql.length > 4000) return send(res, 400, { ok: false, error: 'Query kosong atau terlalu panjang.' });
      if (!/^(select|with)\b/i.test(sql) || sql.includes(';')) return send(res, 400, { ok: false, error: 'Hanya satu perintah SELECT yang diizinkan.' });
      if (DB_SECRET.test(sql)) return send(res, 400, { ok: false, error: 'Kolom rahasia (token_hash, pw_hash, prov_token) tidak boleh di-query.' });
      try {
        const rows = dbRO().prepare(sql).all();
        return send(res, 200, { ok: true, count: rows.length, truncated: rows.length > 500, rows: rows.slice(0, 500).map(dbMask) });
      } catch (e) { return send(res, 400, { ok: false, error: 'SQL: ' + String(e.message || e).slice(0, 200) }); }
    }

    // --- pendaftaran dengan OTP WhatsApp (dipanggil web jualan) ---
    if (p === '/admin/signup/start' && m === 'POST') {
      const b = await readJson(req);
      const name = String(b.name || '').trim().slice(0, 100);
      const email = String(b.email || '').trim().toLowerCase().slice(0, 200);
      const phone = notifier.normPhone(b.phone);
      const plan = getPlan(String(b.planId || ''));
      const emailVerified = b.emailVerified === true; // true hanya bila web jualan baru memverifikasi email lewat Google
      let pwh = null;
      if (!name) return send(res, 400, { ok: false, error: 'Nama usaha wajib diisi.' });
      if (!/^\S+@\S+\.\S+$/.test(email)) return send(res, 400, { ok: false, error: 'Email tidak valid.' });
      if (!phone) return send(res, 400, { ok: false, error: 'Nomor WhatsApp tidak valid (contoh 0812xxxxxxx).' });
      if (!plan || !plan.active) return send(res, 400, { ok: false, error: 'Paket tidak valid.' });
      if (!emailVerified) { const bad = pwCheck(String(b.password || '')); if (bad) return send(res, 400, { ok: false, error: bad }); pwh = hashPw(String(b.password)); }
      if (!notifier.enabled.wa) return send(res, 503, { ok: false, error: 'Verifikasi WhatsApp belum diaktifkan di server (WA_API_URL). Hubungi admin.' });
      if (db.prepare('SELECT 1 FROM tenants WHERE lower(email)=? AND (pw_hash IS NOT NULL OR email_verified=1)').get(email)) return send(res, 409, { ok: false, error: 'Email ini sudah terdaftar. Silakan masuk.' });
      if (db.prepare('SELECT phone FROM tenants WHERE phone IS NOT NULL').all().filter((r) => notifier.normPhone(r.phone) === phone).length >= MAX_PER_PHONE) return send(res, 409, { ok: false, error: 'Nomor WhatsApp ini sudah dipakai untuk akun lain.' });
      if (limited('otpphone:' + phone, 5, 3600000)) return send(res, 429, { ok: false, error: 'Terlalu banyak permintaan kode untuk nomor ini. Coba lagi dalam 1 jam.' });
      db.prepare('DELETE FROM signups WHERE expires < ?').run(Date.now() - 3600e3);
      const sid = 'sgn_' + crypto.randomBytes(12).toString('hex'), code = String(crypto.randomInt(0, 1000000)).padStart(6, '0'), now = Date.now();
      db.prepare('INSERT INTO signups(id,data,phone,code_hash,expires,last_sent,created_at) VALUES(?,?,?,?,?,?,?)')
        .run(sid, JSON.stringify({ name, email, phone, planId: plan.id, pwh, emailVerified, trialDays: Math.min(Math.max(parseInt(b.trialDays, 10) || 14, 0), 30) }), phone, otpHash(sid, code), now + OTP_TTL, now, now);
      try { await sendOtp(sid, phone, code); }
      catch (e) { db.prepare('DELETE FROM signups WHERE id=?').run(sid); console.error('[cloud] OTP gagal terkirim:', e.message); return send(res, 502, { ok: false, error: 'Kode OTP gagal dikirim ke WhatsApp. Periksa nomor, lalu coba lagi.' }); }
      return send(res, 200, { ok: true, signupId: sid, phone: maskPhone(phone), expiresInSec: OTP_TTL / 1000 });
    }
    if (p === '/admin/signup/resend' && m === 'POST') {
      const b = await readJson(req);
      const s0 = db.prepare('SELECT * FROM signups WHERE id=?').get(String(b.signupId || ''));
      if (!s0 || s0.expires < Date.now()) return send(res, 410, { ok: false, error: 'Pendaftaran kedaluwarsa. Isi formulir lagi.' });
      if (Date.now() - s0.last_sent < 60e3) return send(res, 429, { ok: false, error: 'Tunggu 1 menit sebelum meminta kode lagi.' });
      if (s0.sends >= 3) return send(res, 429, { ok: false, error: 'Batas kirim ulang tercapai. Isi formulir lagi.' });
      const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0'), now = Date.now();
      try { await sendOtp(s0.id, s0.phone, code); } catch (e) { return send(res, 502, { ok: false, error: 'Kode OTP gagal dikirim ke WhatsApp.' }); }
      db.prepare('UPDATE signups SET code_hash=?, expires=?, attempts=0, sends=sends+1, last_sent=? WHERE id=?').run(otpHash(s0.id, code), now + OTP_TTL, now, s0.id);
      return send(res, 200, { ok: true, phone: maskPhone(s0.phone), expiresInSec: OTP_TTL / 1000 });
    }
    if (p === '/admin/signup/verify' && m === 'POST') {
      const b = await readJson(req);
      const sid = String(b.signupId || ''), code = String(b.code || '').replace(/\D/g, '');
      const s0 = db.prepare('SELECT * FROM signups WHERE id=?').get(sid);
      if (!s0 || s0.expires < Date.now()) return send(res, 410, { ok: false, error: 'Kode kedaluwarsa. Isi formulir lagi.' });
      if (s0.attempts >= 5) { db.prepare('DELETE FROM signups WHERE id=?').run(sid); return send(res, 429, { ok: false, error: 'Terlalu banyak kode salah. Isi formulir lagi.' }); }
      if (code.length !== 6 || !crypto.timingSafeEqual(Buffer.from(otpHash(sid, code), 'hex'), Buffer.from(s0.code_hash, 'hex'))) {
        db.prepare('UPDATE signups SET attempts=attempts+1 WHERE id=?').run(sid);
        return send(res, 400, { ok: false, error: 'Kode salah. Sisa percobaan: ' + Math.max(4 - s0.attempts, 0) + '.' });
      }
      db.prepare('DELETE FROM signups WHERE id=?').run(sid); // sekali pakai
      const r = createSignupTenant(JSON.parse(s0.data));
      return send(res, r.code, r.body);
    }

    if (p === '/admin/tenants' && m === 'GET') return send(res, 200, { ok: true, tenants: db.prepare('SELECT * FROM tenants ORDER BY created_at DESC').all().map(tenantView) });

    if (p === '/admin/tenants' && m === 'POST') {
      const b = await readJson(req);
      const name = String(b.name || '').trim();
      if (!name || name.length > 100) return send(res, 400, { ok: false, error: 'name_invalid' });
      const email = b.email ? String(b.email).trim().slice(0, 200) : null;
      const phone = b.phone ? String(b.phone).replace(/[^\d+]/g, '').slice(0, 20) || null : null;
      const plan = getPlan(String(b.planId || ''));
      if (!plan || !plan.active) return send(res, 400, { ok: false, error: 'plan_invalid' });
      let pwh = null;
      if (b.password !== undefined && b.password !== null && b.password !== '') {
        if (!email || !/^\S+@\S+\.\S+$/.test(email)) return send(res, 400, { ok: false, error: 'Email wajib valid bila memakai kata sandi.' });
        const bad = pwCheck(String(b.password)); if (bad) return send(res, 400, { ok: false, error: bad });
        if (db.prepare('SELECT 1 FROM tenants WHERE lower(email)=? AND pw_hash IS NOT NULL').get(email.toLowerCase())) return send(res, 409, { ok: false, error: 'Email ini sudah terdaftar. Silakan masuk, atau hubungi admin.' });
        pwh = hashPw(String(b.password));
      }
      const trial = b.trialDays === undefined ? 14 : Number(b.trialDays);
      if (!Number.isInteger(trial) || trial < 0 || trial > 365) return send(res, 400, { ok: false, error: 'trialDays_invalid' });
      const id = 'ten_' + crypto.randomBytes(6).toString('hex'); const token = newToken(); const now = Date.now();
      db.prepare('INSERT INTO tenants(id,name,email,phone,plan_id,token_hash,valid_until,created_at,pw_hash) VALUES(?,?,?,?,?,?,?,?,?)').run(id, name, email, phone, plan.id, sha(token), now + trial * DAY, now, pwh);
      if (AUTO_PROVISION) {
        const mx = db.prepare('SELECT MAX(port) p FROM tenants').get().p || 0;
        const port = Math.max(PORT_BASE, mx + 2);
        db.prepare('UPDATE tenants SET slug=?, port=?, isolir_port=? WHERE id=?').run(slugFor(name), port, port + 1, id);
        queueProvision(id, token, 'create');
      }
      tell(id, 'Pendaftaran ' + BRAND + ' berhasil', 'Halo ' + name + ', pendaftaran ' + BRAND + ' berhasil. Paket ' + plan.name + ', trial sampai ' + fmtD(now + trial * DAY) + '.'
        + (SEND_TOKEN ? '\n\nToken lisensi Anda (RAHASIA, dipakai untuk pemasangan, BUKAN untuk masuk akun):\n' + token : '')
        + (pwh ? '\n\nMasuk ke Member Area dengan email ' + email + ' dan kata sandi yang Anda buat saat mendaftar.' : '')
        + (AUTO_PROVISION ? '\n\nDashboard Anda sedang disiapkan, kami kabari lagi begitu siap.' : '\n\nKami akan menghubungi Anda untuk pemasangan dashboard.') + payLine());
      return send(res, 201, { ok: true, tenant: tenantView(db.prepare('SELECT * FROM tenants WHERE id=?').get(id)), token, note: 'Token hanya tampil sekali.' });
    }

    if ((mm = /^\/admin\/tenants\/([\w-]+)\/(rotate-token|suspend|resume|plan|reprovision|password)$/.exec(p)) && m === 'POST') {
      const t = db.prepare('SELECT * FROM tenants WHERE id=?').get(mm[1]);
      if (!t) return send(res, 404, { ok: false, error: 'tenant_not_found' });
      if (mm[2] === 'rotate-token') {
        const token = newToken(); db.prepare('UPDATE tenants SET token_hash=? WHERE id=?').run(sha(token), t.id);
        if (AUTO_PROVISION && t.slug) { // instance yang sudah jalan perlu token baru di .env-nya; yang belum jadi cukup ganti token pada antrean
          if (t.prov_status === 'done') queueProvision(t.id, token, 'retoken');
          else if (t.prov_status === 'pending' || t.prov_status === 'failed') db.prepare('UPDATE tenants SET prov_token=? WHERE id=?').run(token, t.id);
        }
        if (SEND_TOKEN) tell(t.id, 'Token baru ' + BRAND, 'Halo ' + t.name + ', token lisensi baru Anda (RAHASIA):\n' + token + '\nToken lama sudah tidak berlaku.');
        return send(res, 200, { ok: true, token, note: 'Token lama tidak berlaku lagi. Tampil sekali.' });
      }
      if (mm[2] === 'password') { // admin mengatur / mereset kata sandi pelanggan
        const b = await readJson(req);
        const bad = pwCheck(String(b.password || '')); if (bad) return send(res, 400, { ok: false, error: bad });
        if (!t.email || !/^\S+@\S+\.\S+$/.test(t.email)) return send(res, 400, { ok: false, error: 'Pelanggan ini belum punya email valid.' });
        if (db.prepare('SELECT 1 FROM tenants WHERE lower(email)=? AND pw_hash IS NOT NULL AND id<>?').get(t.email.toLowerCase(), t.id)) return send(res, 409, { ok: false, error: 'Email ini sudah dipakai akun lain.' });
        db.prepare('UPDATE tenants SET pw_hash=? WHERE id=?').run(hashPw(String(b.password)), t.id);
      }
      if (mm[2] === 'reprovision') {
        if (!AUTO_PROVISION || !t.slug) return send(res, 400, { ok: false, error: 'provisioning_off' });
        if (t.prov_status !== 'failed' || !t.prov_token) return send(res, 409, { ok: false, error: 'hanya untuk provisioning yang gagal' });
        queueProvision(t.id, t.prov_token, t.prov_kind || 'create');
      }
      if (mm[2] === 'suspend') db.prepare("UPDATE tenants SET status='suspended' WHERE id=?").run(t.id);
      if (mm[2] === 'resume') db.prepare("UPDATE tenants SET status='active' WHERE id=?").run(t.id);
      if (mm[2] === 'plan') {
        const b = await readJson(req); const plan = getPlan(String(b.planId || ''));
        if (!plan || !plan.active) return send(res, 400, { ok: false, error: 'plan_invalid' });
        db.prepare('UPDATE tenants SET plan_id=? WHERE id=?').run(plan.id, t.id);
      }
      return send(res, 200, { ok: true, tenant: tenantView(db.prepare('SELECT * FROM tenants WHERE id=?').get(t.id)) });
    }

    // --- provisioning otomatis (dipakai cloud/provisioner.js di VPS) ---
    if (p === '/admin/provision/next' && m === 'GET') {
      db.prepare("UPDATE tenants SET prov_status='pending' WHERE prov_status='running' AND prov_at<?").run(Date.now() - 10 * 60000); // pekerjaan macet diulang
      const t = db.prepare("SELECT * FROM tenants WHERE prov_status='pending' AND prov_token IS NOT NULL AND slug IS NOT NULL ORDER BY created_at LIMIT 1").get();
      if (!t || !db.prepare("UPDATE tenants SET prov_status='running', prov_at=? WHERE id=? AND prov_status='pending'").run(Date.now(), t.id).changes) return send(res, 200, { ok: true, job: null });
      return send(res, 200, { ok: true, job: { tenantId: t.id, kind: t.prov_kind || 'create', slug: t.slug, port: t.port, isolirPort: t.isolir_port, token: t.prov_token } });
    }
    if ((mm = /^\/admin\/provision\/([\w-]+)\/result$/.exec(p)) && m === 'POST') {
      const t = db.prepare('SELECT * FROM tenants WHERE id=?').get(mm[1]);
      if (!t) return send(res, 404, { ok: false, error: 'tenant_not_found' });
      const b = await readJson(req);
      if (b.ok) {
        const url = (TENANT_URL_MODE === 'path' ? tenantUrl(t.slug) : (b.url && /^https?:\/\/\S+$/.test(String(b.url)) ? String(b.url) : tenantUrl(t.slug))) || null;
        db.prepare("UPDATE tenants SET prov_status='done', prov_token=NULL, prov_error=NULL, prov_url=? WHERE id=?").run(url, t.id);
        if ((t.prov_kind || 'create') === 'create') tell(t.id, 'Dashboard ' + BRAND + ' siap', 'Halo ' + t.name + ', dashboard Pulse Anda sudah siap' + (url ? ': ' + url : '.') + '\nBuka, lalu buat akun owner pertama (halaman setup). Kami siap membantu menambahkan router.');
      } else db.prepare("UPDATE tenants SET prov_status='failed', prov_error=? WHERE id=?").run(String(b.error || 'gagal').slice(0, 300), t.id);
      return send(res, 200, { ok: true });
    }
    if (p === '/admin/notifications' && m === 'GET') return send(res, 200, { ok: true, enabled: notifier.enabled, autoProvision: AUTO_PROVISION, notifications: notifier.recent(100) });

    // --- tambahan panel admin ---
    if (p === '/admin/stats' && m === 'GET') {
      const now = Date.now(); const q = (sql, ...a) => db.prepare(sql).get(...a);
      const mrr = q("SELECT COALESCE(SUM(p.price),0) v FROM tenants t JOIN plans p ON p.id=t.plan_id WHERE t.status='active' AND t.valid_until>? AND EXISTS (SELECT 1 FROM invoices i WHERE i.tenant_id=t.id AND i.status='paid')", now).v;
      const monthStart = new Date(new Date().getFullYear(), new Date().getMonth(), 1).getTime();
      const open = db.prepare("SELECT amount, created_at FROM invoices WHERE status='open'").all();
      const aging = { d0_7: 0, d8_30: 0, d30p: 0 };
      for (const i of open) { const age = (now - i.created_at) / DAY; if (age <= 7) aging.d0_7 += i.amount; else if (age <= 30) aging.d8_30 += i.amount; else aging.d30p += i.amount; }
      return send(res, 200, { ok: true, stats: {
        tenants: q('SELECT COUNT(*) c FROM tenants').c,
        active: q("SELECT COUNT(*) c FROM tenants WHERE status='active' AND valid_until>?", now).c,
        trial: q("SELECT COUNT(*) c FROM tenants t WHERE t.status='active' AND t.valid_until>? AND NOT EXISTS (SELECT 1 FROM invoices i WHERE i.tenant_id=t.id AND i.status='paid')", now).c,
        expiring7: q("SELECT COUNT(*) c FROM tenants WHERE status='active' AND valid_until BETWEEN ? AND ?", now, now + 7 * DAY).c,
        expired: q("SELECT COUNT(*) c FROM tenants WHERE valid_until<=?", now).c,
        suspended: q("SELECT COUNT(*) c FROM tenants WHERE status='suspended'").c,
        churn30: q("SELECT COUNT(*) c FROM tenants WHERE status='suspended' AND suspended_at>=?", now - 30 * DAY).c,
        openInvoices: q("SELECT COUNT(*) c FROM invoices WHERE status='open'").c,
        openAmount: open.reduce((s, i) => s + i.amount, 0),
        aging,
        mrr,
        arpu: q("SELECT COUNT(*) c FROM tenants WHERE status='active' AND valid_until>?", now).c ? Math.round(mrr / q("SELECT COUNT(*) c FROM tenants WHERE status='active' AND valid_until>?", now).c) : 0,
        paidThisMonth: q("SELECT COALESCE(SUM(amount),0) v FROM invoices WHERE status='paid' AND paid_at>=?", monthStart).v,
        taxThisMonth: q("SELECT COALESCE(SUM(tax),0) v FROM invoices WHERE status='paid' AND paid_at>=?", monthStart).v,
        taxPercent: TAX_PERCENT,
      } });
    }
    if (p === '/admin/export/invoices.csv' && m === 'GET') {
      const rows = db.prepare(`SELECT i.number, i.id, t.name tenant, i.plan_id, i.subtotal, i.tax, i.tax_rate, i.amount, i.status, i.created_at, i.paid_at, i.ref
        FROM invoices i LEFT JOIN tenants t ON t.id=i.tenant_id ORDER BY i.created_at DESC LIMIT 5000`).all();
      return sendCsv(res, 'pulse-invoices.csv',
        ['nomor', 'id', 'tenant', 'paket', 'subtotal', 'ppn', 'tarif_ppn', 'total', 'status', 'dibuat', 'dibayar', 'ref'],
        rows.map((r) => [r.number, r.id, r.tenant, r.plan_id, r.subtotal, r.tax, r.tax_rate, r.amount, r.status, new Date(r.created_at).toISOString(), r.paid_at ? new Date(r.paid_at).toISOString() : '', r.ref]));
    }
    if (p === '/admin/export/tenants.csv' && m === 'GET') {
      const rows = db.prepare(`SELECT t.id, t.name, t.email, t.phone, t.plan_id, t.status, t.valid_until, t.created_at, t.usage_routers, t.usage_clients
        FROM tenants t ORDER BY t.created_at DESC`).all();
      return sendCsv(res, 'pulse-tenants.csv',
        ['id', 'nama', 'email', 'telepon', 'paket', 'status', 'aktif_sampai', 'terdaftar', 'router', 'client'],
        rows.map((r) => [r.id, r.name, r.email, r.phone, r.plan_id, r.status, new Date(r.valid_until).toISOString(), new Date(r.created_at).toISOString(), r.usage_routers, r.usage_clients]));
    }
    if ((mm = /^\/admin\/tenants\/([\w-]+)\/(extend|note)$/.exec(p)) && m === 'POST') {
      const t = db.prepare('SELECT * FROM tenants WHERE id=?').get(mm[1]);
      if (!t) return send(res, 404, { ok: false, error: 'tenant_not_found' });
      const b = await readJson(req);
      if (mm[2] === 'extend') {
        const d = Number(b.days);
        if (!Number.isInteger(d) || d < -365 || d > 366 || d === 0) return send(res, 400, { ok: false, error: 'days_invalid' });
        db.prepare('UPDATE tenants SET valid_until=? WHERE id=?').run(Math.max(t.valid_until, d > 0 ? Date.now() : 0) + d * DAY, t.id);
      } else db.prepare('UPDATE tenants SET note=? WHERE id=?').run(String(b.note || '').slice(0, 500) || null, t.id);
      return send(res, 200, { ok: true, tenant: tenantView(db.prepare('SELECT * FROM tenants WHERE id=?').get(t.id)) });
    }

    if (p === '/admin/plans' && m === 'GET') return send(res, 200, { ok: true, taxPercent: TAX_PERCENT, plans: db.prepare('SELECT * FROM plans ORDER BY price').all().map(planView) });
    if (p === '/admin/plans' && m === 'PUT') {
      const b = await readJson(req); const list = Array.isArray(b) ? b : b.plans;
      if (!Array.isArray(list) || !list.length || list.length > 50) return send(res, 400, { ok: false, error: 'plans_invalid' });
      const lim = (v) => (v === null || v === undefined ? null : (Number.isInteger(v) && v >= 0 ? v : NaN));
      for (const x of list) {
        const ok = x && /^[a-z0-9][a-z0-9_-]{0,30}$/.test(String(x.id)) && String(x.name || '').trim() && Number.isInteger(x.price) && x.price >= 0
          && !Number.isNaN(lim(x.maxRouters)) && !Number.isNaN(lim(x.maxUsers)) && !Number.isNaN(lim(x.maxClients)) && (x.periodDays === undefined || (Number.isInteger(x.periodDays) && x.periodDays >= 1 && x.periodDays <= 366));
        if (!ok) return send(res, 400, { ok: false, error: 'plan_invalid', plan: x && x.id });
      }
      const up = db.prepare(`INSERT INTO plans(id,name,price,max_routers,max_users,max_clients,period_days,active) VALUES(?,?,?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET name=excluded.name, price=excluded.price, max_routers=excluded.max_routers, max_users=excluded.max_users, max_clients=excluded.max_clients, period_days=excluded.period_days, active=excluded.active`);
      db.exec('BEGIN');
      try { for (const x of list) up.run(x.id, String(x.name).trim().slice(0, 60), x.price, lim(x.maxRouters), lim(x.maxUsers), lim(x.maxClients), x.periodDays || 30, x.active === false ? 0 : 1); db.exec('COMMIT'); } catch (e) { db.exec('ROLLBACK'); throw e; }
      return send(res, 200, { ok: true, plans: db.prepare('SELECT * FROM plans ORDER BY price').all().map(planView) });
    }

    if ((mm = /^\/admin\/invoices\/(inv_[0-9a-f]+)$/.exec(p)) && m === 'GET') {
      const i = db.prepare('SELECT * FROM invoices WHERE id=?').get(mm[1]);
      return i ? send(res, 200, { ok: true, invoice: invoiceView(i) }) : send(res, 404, { ok: false, error: 'invoice_not_found' });
    }
    if (p === '/admin/invoices/generate' && m === 'POST') return send(res, 200, { ok: true, created: generateInvoices() });
    if (p === '/admin/invoices' && m === 'GET') {
      const st = url.searchParams.get('status');
      const rows = st ? db.prepare('SELECT * FROM invoices WHERE status=? ORDER BY created_at DESC LIMIT 500').all(st) : db.prepare('SELECT * FROM invoices ORDER BY created_at DESC LIMIT 500').all();
      return send(res, 200, { ok: true, invoices: rows.map(invoiceView) });
    }
    if ((mm = /^\/admin\/invoices\/([\w-]+)\/pay$/.exec(p)) && m === 'POST') {
      const b = await readJson(req); const r = markPaid(mm[1], b.ref || 'manual'); return send(res, r.code, r.body);
    }
  }

  return send(res, 404, { ok: false, error: 'not_found' });
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((e) => {
    if (e && e.status) return send(res, e.status, { ok: false, error: e.message });
    console.error('[cloud] error:', e && e.stack || e);
    if (!res.headersSent) send(res, 500, { ok: false, error: 'internal_error' });
  });
});
server.headersTimeout = 15000; server.requestTimeout = 30000;
server.listen(PORT, BIND, () => console.log(`[cloud] Pulse control plane di ${BIND}:${PORT} · data: ${DATA}`));

if (AUTO_INVOICE) {
  const tick = () => { try { const c = generateInvoices(); if (c.length) console.log('[cloud] invoice dibuat:', c.length); } catch (e) { console.error('[cloud] auto-invoice:', e.message); } };
  setTimeout(tick, 10000).unref(); setInterval(tick, 12 * 3600 * 1000).unref();
}
// Penagihan: pengingat + penangguhan otomatis, 6 jam sekali
{
  const run = () => { try { const a = dunningTick(); if (a.reminded || a.suspended) console.log('[cloud] dunning:', JSON.stringify(a)); } catch (e) { console.error('[cloud] dunning:', e.message); } };
  setTimeout(run, 30000).unref(); setInterval(run, 6 * 3600 * 1000).unref();
}
