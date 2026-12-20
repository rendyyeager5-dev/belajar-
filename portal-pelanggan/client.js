'use strict';
// Pulse Client Area: portal pelanggan WiFi (PPPoE) multi-tenant.
// Berjalan di dalam proses Pulse (dimuat dari server.js) di PORT SENDIRI.
// Login memakai kredensial PPPoE di router. Data billing (invoice, bukti transfer, tiket,
// pembayaran online) dibaca/ditulis ke dataDir tenant yang cocok dengan router pelanggan:
// di host utama /opt/pulse/<slug>/data, di container tenant /app/data (mount tenant).
//
// Env:  CLIENT_ENABLED=true  CLIENT_PORT=4070  CLIENT_BIND=0.0.0.0
//       CLIENT_SESSION_HOURS=24  CLIENT_BRAND=...  CLIENT_WA=62xxxx
//       CLIENT_BANK_INFO=BCA 123 a.n. Nama\nKirim bukti lewat WhatsApp
//       CLIENT_TENANT_ROOT=/opt/pulse  CLIENT_APP_DOMAIN=ntwr-mon.web.id
//       CLIENT_PUBLIC_URL=https://clientarea.ntwr-mon.web.id  CLIENT_APP_ORIGIN=https://tenant-app...
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

function loadSiblingModule(name) {
  const candidates = [
    path.join(__dirname, '..', 'mikrotik-monitor', name),
    path.join(__dirname, '..', 'app', name),
    path.join(__dirname, name),
    path.join(process.cwd(), name),
  ];
  for (const p of candidates) {
    try { if (fs.existsSync(p)) return require(p); } catch (e) { /* coba kandidat berikutnya */ }
  }
  throw new Error(`Modul ${name} tidak ditemukan dari ${__dirname}`);
}
const core = loadSiblingModule('billing-core.js');
const gw = loadSiblingModule('payment-gateway.js');

module.exports = function setupClientArea(ctx) {
  const { hooks, loadRouters, connectWithCreds, safeClose, rosWrite, parseCustomerComment, dataDir } = ctx;
  if (String(process.env.CLIENT_ENABLED || 'true').toLowerCase() === 'false') return;

  const PORT = parseInt(process.env.CLIENT_PORT, 10) || 4070;
  const BIND = process.env.CLIENT_BIND || '0.0.0.0';
  const TTL = (parseFloat(process.env.CLIENT_SESSION_HOURS) || 24) * 3600e3;
  const TRUST = String(process.env.CLIENT_TRUST_PROXY || '').toLowerCase() === 'true';
  const REQ_HTTPS = process.env.CLIENT_REQUIRE_HTTPS === undefined || process.env.CLIENT_REQUIRE_HTTPS === ''
    ? TRUST : String(process.env.CLIENT_REQUIRE_HTTPS).toLowerCase() === 'true';
  const BANK = String(process.env.CLIENT_BANK_INFO || '').replace(/\\n/g, '\n').slice(0, 500);
  const WA_ENV = String(process.env.CLIENT_WA || '').replace(/\D/g, '');
  const TENANT_ROOT = process.env.CLIENT_TENANT_ROOT || '/opt/pulse';
  const APP_DOMAIN = process.env.CLIENT_APP_DOMAIN || 'ntwr-mon.web.id';
  const PUBLIC_URL = String(process.env.CLIENT_PUBLIC_URL || '').replace(/\/+$/, '');
  const APP_ORIGIN_ENV = String(process.env.CLIENT_APP_ORIGIN || '').replace(/\/+$/, '');

  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const norm = (x) => String(x == null ? '' : x).trim().toLowerCase();
  const companyMain = (region) => { try { return (hooks.company && hooks.company(region)) || {}; } catch (e) { return {}; } };
  const brand = () => String(process.env.CLIENT_BRAND || companyMain('').name || 'Layanan Internet').slice(0, 60);

  const page = (f) => fs.readFileSync(path.join(__dirname, 'client-web', f), 'utf8');
  let APP, LOGIN;
  try { APP = page('app.html'); LOGIN = page('login.html'); } catch (e) { console.warn('[client] file halaman tidak ditemukan, client area tidak aktif:', e.message); return; }
  const fill = (h) => h.replace(/__BRAND__/g, esc(brand()));

  const SEC = { 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store' };
  const CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data: blob:; base-uri 'none'; form-action 'self'";
  const json = (res, code, obj, extra) => {
    if (res.headersSent) return;
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', ...SEC, ...(extra || {}) });
    res.end(JSON.stringify(obj));
  };
  const html = (res, body) => { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ...SEC, 'Content-Security-Policy': CSP }); res.end(body); };
  const redirect = (res, to) => { res.writeHead(302, { Location: to, ...SEC }); res.end(); };
  const clientIp = (req) => (TRUST && String(req.headers['x-forwarded-for'] || '').split(',')[0].trim()) || req.socket.remoteAddress || '?';
  const isHttps = (req) => (TRUST && String(req.headers['x-forwarded-proto'] || '').toLowerCase() === 'https') || !!req.socket.encrypted;
  const sha = (s) => crypto.createHash('sha256').update(String(s)).digest();
  const httpErr = (msg, status, extra) => Object.assign(new Error(msg), { status: status || 400, extra: extra || null });
  const nowIso = () => new Date().toISOString();
  const todayIso = () => new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 10);
  const uid = () => crypto.randomUUID();

  function readRaw(req, limit) {
    return new Promise((resolve, reject) => {
      const chunks = []; let n = 0; let done = false;
      const fail = (e) => { if (done) return; done = true; reject(e); };
      req.on('data', (c) => {
        if (done) return;
        n += c.length;
        if (n > limit) { fail(httpErr(`Data terlalu besar (maksimal ${Math.round(limit / 1024)} KB).`, 413)); return; }
        chunks.push(c);
      });
      req.on('end', () => { if (done) return; done = true; resolve(Buffer.concat(chunks)); });
      req.on('error', () => fail(httpErr('Koneksi terputus saat mengirim data.', 400)));
      req.on('aborted', () => fail(httpErr('Koneksi dibatalkan.', 400)));
    });
  }
  async function readJsonBody(req, limit) {
    const buf = await readRaw(req, limit || 64 * 1024);
    if (!buf.length) return {};
    try {
      const o = JSON.parse(buf.toString('utf8') || '{}');
      return o && typeof o === 'object' ? o : {};
    } catch (e) { throw httpErr('Format data tidak valid.', 400); }
  }

  // ---------- sesi & pembatas ----------
  const sessions = new Map(); const failsIp = new Map(); const failsUser = new Map(); const hits = new Map();
  const sidOf = (req) => { const m = /(?:^|;\s*)pcs=([a-f0-9]{64})(?:;|$)/.exec(req.headers.cookie || ''); return m && m[1]; };
  const session = (req) => {
    const id = sidOf(req); const s = id && sessions.get(id);
    if (!s || s.exp < Date.now()) { if (id) sessions.delete(id); return null; }
    s.exp = Date.now() + TTL; return { id, ...s };
  };
  const blocked = (m, k, max) => { const f = m.get(k); return !!(f && f.n >= max && f.until > Date.now()); };
  const addFail = (m, k) => { const f = m.get(k); const n = f && f.until > Date.now() ? f.n + 1 : 1; m.set(k, { n, until: Date.now() + 15 * 60e3 }); };
  const tooMany = (k, max, ms) => { const now = Date.now(); let b = hits.get(k); if (!b || now > b.reset) { b = { n: 0, reset: now + ms }; hits.set(k, b); } return ++b.n > max; };
  setInterval(() => {
    const now = Date.now();
    for (const [k, v] of sessions) if (v.exp < now) sessions.delete(k);
    for (const m of [failsIp, failsUser]) for (const [k, v] of m) if (v.until < now) m.delete(k);
    for (const [k, v] of hits) if (v.reset < now) hits.delete(k);
    for (const [k, v] of rcache) if (v.exp < now) rcache.delete(k);
  }, 120e3).unref();

  // ---------- baca pelanggan dari router ----------
  const CACHE_MS = Math.max(0, Math.min(parseFloat(process.env.CLIENT_CACHE_SECONDS) || (process.env.CLIENT_CACHE_SECONDS === '0' ? 0 : 20), 300)) * 1000;
  const rcache = new Map(); // "routerKey|username" -> { exp, out }
  async function readFromRouter(r, username) {
    const key = (r.id || r.host) + '|' + String(username).toLowerCase();
    const hit = CACHE_MS && rcache.get(key);
    if (hit && hit.exp > Date.now()) return hit.out;
    const out = await readFromRouterLive(r, username);
    if (CACHE_MS && !out.error) {
      if (rcache.size >= 3000) rcache.delete(rcache.keys().next().value);
      rcache.set(key, { exp: Date.now() + CACHE_MS, out });
    }
    return out;
  }
  async function readFromRouterLive(r, username) {
    let conn;
    try {
      conn = await connectWithCreds({ host: r.host, user: r.user, password: r.password || '', port: r.port, ssl: !!r.ssl });
      const rows = await rosWrite(conn, '/ppp/secret/print', ['?name=' + username, '=.proplist=.id,name,password,profile,comment,disabled,service'], 10000);
      if (!rows.length) return { found: false };
      const act = await rosWrite(conn, '/ppp/active/print', ['?name=' + username, '=.proplist=.id,name,address,uptime,caller-id,bytes-in,bytes-out'], 10000).catch(() => []);
      return { found: true, secret: rows[0], active: act[0] || null };
    } catch (e) { return { found: false, error: true }; } finally { if (conn) safeClose(conn); }
  }
  async function lookup(username, routerId) {
    const all = loadRouters() || [];
    const order = routerId ? [...all.filter((x) => x.id === routerId), ...all.filter((x) => x.id !== routerId)] : all;
    let err = false;
    for (const r of order) {
      const out = await readFromRouter(r, username);
      if (out.found) return { ...out, router: r };
      if (out.error) err = true;
    }
    return { found: false, error: err };
  }

  // ---------- resolver dataDir tenant ----------
  let tenantCache = { exp: 0, list: [] };
  function tenantList(force) {
    if (!force && tenantCache.exp > Date.now()) return tenantCache.list;
    const list = [];
    try {
      for (const ent of fs.readdirSync(TENANT_ROOT, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue;
        const dir = path.join(TENANT_ROOT, ent.name, 'data');
        const rp = path.join(dir, 'routers.json');
        if (!fs.existsSync(rp)) continue;
        let routers = [];
        try {
          const raw = JSON.parse(fs.readFileSync(rp, 'utf8'));
          routers = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.routers) ? raw.routers : []);
        } catch (e) { routers = []; }
        list.push({ slug: ent.name, dir, routers });
      }
    } catch (e) { /* bukan host multi-tenant / folder tidak ada */ }
    tenantCache = { exp: Date.now() + 15000, list };
    return list;
  }
  function tenantOf(router) {
    const own = String(dataDir || '');
    let ownSlug = '';
    const normOwn = own.replace(/\\/g, '/');
    if (normOwn.startsWith(TENANT_ROOT.replace(/\\/g, '/') + '/')) ownSlug = path.basename(path.dirname(own));
    if (router) {
      const list = tenantList();
      let hit = list.find((t) => t.routers.some((r) => r.id === router.id));
      if (!hit) hit = list.find((t) => t.routers.some((r) => r.host === router.host && String(r.port) === String(router.port)));
      if (!hit) hit = list.find((t) => t.routers.some((r) => norm(r.region) === norm(router.region) && r.host === router.host));
      if (hit) return { dir: hit.dir, slug: hit.slug, appOrigin: APP_ORIGIN_ENV || `https://${hit.slug}-app.${APP_DOMAIN}` };
    }
    const slug = ownSlug || (APP_ORIGIN_ENV ? '' : '');
    return { dir: own || dataDir, slug, appOrigin: APP_ORIGIN_ENV || '' };
  }

  // ---------- util data tenant ----------
  const rdTenant = (dir, file, def) => core.readJson(dir, file, def);
  const wrTenant = (dir, file, val) => core.writeJson(dir, file, val);
  const readInvoices = (dir) => {
    const d = rdTenant(dir, 'invoices.json', null);
    return d && Array.isArray(d.items) ? d : { settings: {}, items: [] };
  };
  const readDue = (dir) => { const d = rdTenant(dir, 'due.json', {}); return d && typeof d === 'object' ? d : {}; };
  const readList = (dir, file) => { const d = rdTenant(dir, file, []); return Array.isArray(d) ? d : []; };
  const appendEvent = (dir, entry) => { try { core.appendLog(dir, 'billing-events.json', { at: nowIso(), ...entry }, 300); } catch (e) { /* abaikan */ } };

  function logoFor(dir, as, region) {
    try {
      const r = as.regions && as.regions[String(region || '').trim().toLowerCase()];
      const file = (r && r.logoFile) || (as.app && as.app.logoFile) || '';
      if (!file) return '';
      const p = path.join(dir, 'branding', path.basename(String(file)));
      if (!fs.existsSync(p)) return '';
      const ext = String(file).split('.').pop().toLowerCase();
      const mime = ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : ext === 'webp' ? 'image/webp' : 'image/png';
      return 'data:' + mime + ';base64,' + fs.readFileSync(p).toString('base64');
    } catch (e) { return ''; }
  }
  function companyFor(dir, region) {
    const as = rdTenant(dir, 'app-settings.json', {}) || {};
    const co = { ...(as.company || {}) };
    const r = as.regions && as.regions[String(region || '').trim().toLowerCase()];
    if (r && r.company) Object.keys(r.company).forEach((k) => { if (r.company[k]) co[k] = r.company[k]; });
    const main = companyMain(region);
    ['name', 'address', 'phone', 'email', 'website'].forEach((k) => { if (!co[k] && main && main[k]) co[k] = main[k]; });
    if (!co.name) co.name = (as.app && as.app.name) || brand();
    return { name: co.name || '', address: co.address || '', phone: co.phone || '', email: co.email || '', website: co.website || '', logo: logoFor(dir, as, region) };
  }
  function speedText(p) {
    if (!p) return '';
    const fmt = (x) => {
      if (!x) return '';
      if (typeof x === 'object') return x.v ? `${x.v} ${String(x.u || 'M').toUpperCase() === 'M' ? 'Mbps' : (x.u || '')}` : '';
      return String(x);
    };
    const d = fmt(p.down), u = fmt(p.up);
    if (d && u && d !== u) return `${d} / ${u}`;
    return d || u || '';
  }
  function planFor(dir, profile, region) {
    const cat = readList(dir, 'packages-catalog.json');
    const prof = (x) => x && (x.profileName || x.profile);
    const p = cat.find((x) => x && norm(prof(x)) === norm(profile) && norm(x.region) === norm(region)) || cat.find((x) => x && norm(prof(x)) === norm(profile));
    let price = p ? Math.round(Number(p.price) || 0) : 0;
    if (!price) {
      const pr = rdTenant(dir, 'prices-region.json', {}) || {};
      const k = Object.keys(pr).find((x) => norm(x) === norm(region));
      price = Math.round(Number((k && pr[k] && pr[k][profile]) || pr[profile] || 0) || 0);
    }
    return {
      name: p ? (p.name || profile) : (profile || ''),
      profile: profile || '',
      price,
      speed: speedText(p),
      description: p ? (p.description || '') : '',
      period: p ? (p.period || '') : '',
    };
  }
  function policyFor(dir, region) {
    const as = rdTenant(dir, 'app-settings.json', {}) || {};
    const r = as.regions && as.regions[String(region || '').trim().toLowerCase()];
    let out = { ...(as.policy || {}), ...((r && r.policy) || {}) };
    try { const hp = hooks.policy ? hooks.policy(region) : null; if (hp) out = { ...hp, ...out }; } catch (e) { /* abaikan */ }
    return out;
  }
  function dueRuleFor(dir, profile, region) {
    const cat = readList(dir, 'packages-catalog.json');
    const p = cat.find((x) => x && norm(x.region) === norm(region) && norm(x.profileName) === norm(profile));
    return p ? { period: p.period, shift: !!p.shiftDue } : null;
  }
  function waOf(company) {
    return (String((company && company.phone) || '').replace(/\D/g, '').replace(/^0/, '62')) || WA_ENV;
  }
  function tidyOrig(raw) {
    if (typeof raw === 'string') return raw.trim();
    if (raw && typeof raw === 'object') return String(raw.profile || raw.originalProfile || raw.pkg || '').trim();
    return '';
  }
  function safeProof(p) {
    return {
      id: p.id, invoiceId: p.invoiceId || '', invoiceCode: p.invoiceCode || '', amount: Number(p.amount) || 0,
      date: p.date || '', status: p.status || '', note: p.note || '', sender: p.sender || '', fileName: p.fileName || '',
      mime: p.mime || '', size: Number(p.size) || 0, uploadedAt: p.uploadedAt || '', approvedAt: p.approvedAt || '',
      rejectedAt: p.rejectedAt || '', reason: p.reason || '',
    };
  }

  // ---------- susun data untuk pelanggan ----------
  const daysBetween = (a, b) => Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 86400000);
  function buildMe(username, hit, tdirInfo) {
    const dir = tdirInfo.dir;
    const s = hit.secret; const router = hit.router;
    const cust = parseCustomerComment(s.comment, username, router.region || '');
    const region = (cust.region === 'Tanpa wilayah' ? '' : cust.region) || router.region || '';
    const co = companyFor(dir, region);
    const isolir = core.isIsolirProfile(s.profile, router); const disabled = s.disabled === 'true';
    const due = readDue(dir)[username] || '';
    const invFile = readInvoices(dir);
    const items = invFile.items.filter((x) => x && x.username === username).sort((a, b) => (b.seq || 0) - (a.seq || 0));
    const today = todayIso();
    const inv = items.slice(0, 80).map((x) => ({
      id: x.id, code: x.code, type: x.type, period: x.period, description: x.description || '', total: Number(x.total) || 0,
      status: x.status, dueDate: x.dueDate || '', paidAt: x.paidAt || '', method: x.method || '',
      late: (x.status === 'pending' || x.status === 'debt') && !!x.dueDate && x.dueDate < today,
    }));
    const orig = tidyOrig(rdTenant(dir, 'expired.json', {})[username]);
    const pkgProfile = isolir && orig ? orig : (s.profile || '');
    const plan = planFor(dir, pkgProfile, region);
    const active = hit.active || null;
    const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
    const bytesIn = num(active && (active['bytes-in'] !== undefined ? active['bytes-in'] : active.bytesIn));
    const bytesOut = num(active && (active['bytes-out'] !== undefined ? active['bytes-out'] : active.bytesOut));

    const fin = rdTenant(dir, 'finance.json', {}) || {};
    const payments = (Array.isArray(fin.payments) ? fin.payments : []).filter((p) => p && p.username === username)
      .sort((a, b) => String(b.createdAt || b.date || '').localeCompare(String(a.createdAt || a.date || ''))).slice(0, 40)
      .map((p) => ({ id: p.id, date: p.date || '', period: p.period || '', amount: Number(p.amount) || 0, method: p.method || '', note: p.note || '', invoiceCode: p.invoiceCode || '', newDue: p.newDue || '' }));

    const orders = readList(dir, 'payment-orders.json').filter((o) => o && o.username === username)
      .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || ''))).slice(0, 20)
      .map((o) => ({ orderId: o.orderId, invoiceId: o.invoiceId, invoiceCode: o.invoiceCode, provider: o.provider, providerLabel: o.providerLabel || gw.LABELS[o.provider] || o.provider, amount: Number(o.amount) || 0, status: o.status, payUrl: o.status === 'paid' ? '' : (o.payUrl || ''), vaNumber: o.vaNumber || '', qrString: o.qrString || '', createdAt: o.createdAt || '', paidAt: o.paidAt || '', expiresAt: o.expiresAt || '' }));

    const proofs = readList(dir, 'payment-proofs.json').filter((p) => p && p.username === username)
      .sort((a, b) => String(b.uploadedAt || '').localeCompare(String(a.uploadedAt || ''))).slice(0, 30).map(safeProof);

    const tickets = readList(dir, 'tickets.json').filter((t) => t && (t.username === username || (!t.username && t.customerName && t.customerName === cust.name && norm(t.region) === norm(region))))
      .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''))).slice(0, 30)
      .map((t) => ({ id: t.id, code: t.code, title: t.title, description: t.description || '', category: t.category || '', priority: t.priority || 'normal', status: t.status || 'baru', assignee: t.assignee || '', createdAt: t.createdAt || '', updatedAt: t.updatedAt || '', closedAt: t.closedAt || '', comments: Array.isArray(t.comments) ? t.comments.map((c) => ({ at: c.at || '', by: c.by || '', text: c.text || '', status: c.status || '' })) : [] }));

    const available = gw.availableProviders(dir);
    const gateways = available.map((k) => ({ key: k, label: gw.LABELS[k] || k }));
    const manual = gw.manualTransfer(dir);
    const bank = manual || BANK;

    return {
      ok: true,
      customer: {
        username, name: cust.name || '', region,
        phone: cust.phone ? String(cust.phone).replace(/^(\d{3})\d+(\d{3})$/, '$1•••••$2') : '',
      },
      service: {
        status: disabled ? 'stopped' : isolir ? 'isolir' : 'active',
        package: pkgProfile, packageName: plan.name || pkgProfile, price: plan.price, speed: plan.speed, description: plan.description,
        online: !!active, ip: active ? (active.address || active['caller-id'] || '') : '', uptime: active ? (active.uptime || '') : '',
        bytesIn, bytesOut, due, daysLeft: due ? daysBetween(today, due) : null,
      },
      invoices: inv, open: inv.filter((x) => x.status === 'pending' || x.status === 'debt'),
      payments, orders, proofs, tickets,
      gateways, bank,
      company: { name: co.name || brand(), address: co.address || '', phone: co.phone || '', email: co.email || '', website: co.website || '', logo: co.logo || '', wa: waOf(co) },
      today,
    };
  }

  let seqCallback = 0;
  function code(prefix, n) { const hex = crypto.randomBytes(Math.max(1, Math.floor((n || 8) / 2))).toString('hex').toUpperCase(); return `${prefix}-${hex}`; }

  // ---------- helper permintaan ----------
  function requestOrigin(req) {
    if (PUBLIC_URL) return PUBLIC_URL;
    const proto = String(req.headers['x-forwarded-proto'] || (req.socket.encrypted ? 'https' : 'http')).split(',')[0].trim() || 'https';
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
    return `${proto}://${host}`;
  }
  async function resolveSession(req) {
    const s = session(req);
    if (!s) throw httpErr('Sesi berakhir. Silakan masuk lagi.', 401);
    const hit = await lookup(s.username, s.routerId);
    if (!hit.found) throw httpErr(hit.error ? 'Router tidak terjangkau. Coba lagi sebentar.' : 'Akun tidak ditemukan.', hit.error ? 502 : 401);
    const tdirInfo = tenantOf(hit.router);
    const cust = parseCustomerComment(hit.secret.comment, hit.secret.name, hit.router.region || '');
    const region = (cust.region === 'Tanpa wilayah' ? '' : cust.region) || hit.router.region || '';
    return { s, hit, tdirInfo, dir: tdirInfo.dir, cust, region, username: hit.secret.name };
  }

  // ---------- callback payment gateway (fallback bila callback diarahkan ke portal) ----------
  async function handlePortalCallback(provider, headers, body, res) {
    const key = String(provider || '').toLowerCase();
    const ack = (codeN, obj) => {
      if (res.headersSent) return;
      if (key === 'duitku') { res.writeHead(codeN === 200 ? 200 : codeN, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end(codeN === 200 ? 'OK' : String((obj && obj.error) || 'ERROR')); return; }
      json(res, codeN, obj || { ok: codeN === 200 });
    };
    const dirs = [];
    tenantList(true).forEach((t) => { if (!dirs.includes(t.dir)) dirs.push(t.dir); });
    if (dataDir && !dirs.includes(dataDir)) dirs.push(dataDir);
    let found = null;
    for (const dir of dirs) {
      const cfg = gw.providerConfig(dir, key);
      if (!cfg) continue;
      const v = gw.verifyCallback(key, headers, body, cfg);
      if (v.valid) { found = { dir, v }; break; }
    }
    if (!found) {
      if (dataDir) appendEvent(dataDir, { type: 'callback-invalid-portal', provider: key, error: 'Signature / konfigurasi gateway tidak cocok.' });
      return ack(401, { ok: false, error: 'Callback tidak valid.' });
    }
    const { dir, v } = found;
    if (!v.paid) {
      appendEvent(dir, { type: 'callback-pending', provider: key, orderId: v.orderId, status: v.status });
      return ack(200, { ok: true, received: true });
    }
    const orders = readList(dir, 'payment-orders.json');
    const order = orders.find((o) => o.orderId === v.orderId);
    if (!order) { appendEvent(dir, { type: 'callback-unknown', provider: key, orderId: v.orderId, amount: v.amount }); return ack(404, { ok: false, error: 'Order tidak ditemukan.' }); }
    if (order.status === 'paid') return ack(200, { ok: true, already: true });
    if (v.amount && Math.round(v.amount) !== Math.round(Number(order.amount) || 0)) {
      appendEvent(dir, { type: 'callback-amount-mismatch', provider: key, orderId: v.orderId, expect: order.amount, got: v.amount });
      return ack(400, { ok: false, error: 'Nominal callback tidak cocok.' });
    }
    const invFile = readInvoices(dir);
    const inv = invFile.items.find((x) => x.id === order.invoiceId || x.code === order.invoiceCode);
    if (!inv) return ack(404, { ok: false, error: 'Invoice tidak ditemukan.' });
    const label = order.providerLabel || gw.LABELS[key] || key;
    const pay = core.markInvoicePaid(dir, inv.id, {
      method: 'Online ' + label, date: todayIso(), note: `Pembayaran online ${label} ${order.orderId}`, by: 'gateway',
      amount: order.amount, dueRule: dueRuleFor(dir, inv.profile, inv.region), provider: key, providerRef: v.providerRef || order.providerRef || '',
    });
    if (!pay.ok) { appendEvent(dir, { type: 'callback-settle-failed', provider: key, orderId: v.orderId, error: pay.error }); return ack(500, { ok: false, error: pay.error }); }
    order.status = 'paid'; order.paidAt = nowIso(); order.providerRef = v.providerRef || order.providerRef || ''; order.paymentId = pay.payment ? pay.payment.id : '';
    wrTenant(dir, 'payment-orders.json', orders);
    let settled = { unisolir: null, receipt: { sent: false, skipped: true, error: 'Kuitansi WA otomatis diproses oleh aplikasi tenant.' } };
    if (!pay.already && pay.payment) {
      try {
        const pol = policyFor(dir, inv.region);
        if (pol.autoUnisolir !== false) {
          const open = readInvoices(dir).items.filter((x) => x.username === inv.username && ['pending', 'debt', 'expired'].includes(x.status));
          if (open.length) settled.unisolir = { skipped: true, reason: `Masih ada ${open.length} tagihan belum lunas.` };
          else {
            const routers = readList(dir, 'routers.json');
            settled.unisolir = await core.autoUnisolir({ dataDir: dir, routers, username: inv.username, region: inv.region, connectWithCreds, rosWrite, safeClose, fallbackProfile: inv.profile || '' });
          }
        }
      } catch (e) { settled.unisolir = { ok: false, changed: false, error: (e && e.message) || String(e) }; }
    }
    appendEvent(dir, { type: 'callback-paid-portal', provider: key, orderId: order.orderId, invoiceCode: inv.code, amount: order.amount, settled });
    return ack(200, { ok: true });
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
        const b = await readJsonBody(req, 64 * 1024);
        const u = String(b.username || '').trim().slice(0, 64); const pw = String(b.password || '').slice(0, 128);
        const bad = () => { addFail(failsIp, ip); if (u) addFail(failsUser, u.toLowerCase()); return json(res, 401, { ok: false, error: 'Username atau kata sandi salah.' }); };
        if (!u || !pw || /[^\w.@\-]/.test(u)) return bad();
        if (blocked(failsUser, u.toLowerCase(), 10)) return json(res, 429, { ok: false, error: 'Akun ini terkunci sementara karena terlalu banyak percobaan.' });
        const hit = await lookup(u);
        if (hit.error && !hit.found) return json(res, 502, { ok: false, error: 'Layanan sedang sibuk. Coba lagi sebentar.' });
        const stored = hit.found ? String(hit.secret.password || '') : '';
        const okPw = hit.found && stored !== '' && crypto.timingSafeEqual(sha(pw), sha(stored));
        if (!okPw) return bad();
        failsIp.delete(ip); failsUser.delete(u.toLowerCase());
        const id = crypto.randomBytes(32).toString('hex');
        sessions.set(id, { username: hit.secret.name, routerId: hit.router.id, exp: Date.now() + TTL });
        appendEvent(tenantOf(hit.router).dir, { type: 'portal-login', username: hit.secret.name, region: hit.router.region || '' });
        return json(res, 200, { ok: true }, { 'Set-Cookie': `pcs=${id}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${Math.floor(TTL / 1000)}${isHttps(req) ? '; Secure' : ''}` });
      }
      if (p === '/logout' && m === 'POST') { const id = sidOf(req); if (id) sessions.delete(id); return json(res, 200, { ok: true }, { 'Set-Cookie': 'pcs=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0' }); }
      if (p === '/' && m === 'GET') return session(req) ? html(res, fill(APP)) : redirect(res, '/login');

      if (p === '/api/payments/callback' || p.startsWith('/api/payments/callback/')) {
        if (m !== 'POST') return json(res, 405, { ok: false, error: 'Metode tidak didukung.' });
        const provider = String(p.split('/')[4] || '').trim();
        const buf = await readRaw(req, 256 * 1024).catch(() => Buffer.alloc(0));
        let body = {};
        if (/application\/x-www-form-urlencoded/i.test(String(req.headers['content-type'] || ''))) {
          body = Object.fromEntries(new URLSearchParams(buf.toString('utf8')));
        } else { try { body = JSON.parse(buf.toString('utf8') || '{}'); } catch (e) { body = {}; } }
        return await handlePortalCallback(provider, req.headers, body, res);
      }

      if (p === '/api/me' && m === 'GET') {
        if (tooMany('me:' + ip, 120, 60e3)) return json(res, 429, { ok: false, error: 'Terlalu banyak permintaan. Tunggu sebentar.' });
        const r = await resolveSession(req);
        return json(res, 200, buildMe(r.username, r.hit, r.tdirInfo));
      }

      if (p === '/api/pay-online' && m === 'POST') {
        const r = await resolveSession(req);
        if (tooMany('pay:' + ip, 30, 60e3)) return json(res, 429, { ok: false, error: 'Terlalu banyak permintaan pembayaran. Tunggu sebentar.' });
        const b = await readJsonBody(req, 64 * 1024);
        const inv = readInvoices(r.dir).items.find((x) => x && x.username === r.username && (x.id === b.invoiceId || x.code === b.invoiceId));
        if (!inv) throw httpErr('Tagihan tidak ditemukan.', 404);
        if (inv.status === 'paid') throw httpErr('Tagihan ini sudah lunas.', 409);
        if (!(Number(inv.total) > 0)) throw httpErr('Total tagihan tidak valid.');
        const avail = gw.availableProviders(r.dir);
        if (!avail.length) throw httpErr('Pembayaran online belum tersedia. Silakan transfer manual atau hubungi admin.', 400);
        let pick = null;
        const want = norm(b.provider);
        if (want) {
          const cfg = gw.providerConfig(r.dir, want);
          if (cfg) pick = { key: want, label: gw.LABELS[want] || want, cfg };
          else throw httpErr('Metode pembayaran yang dipilih belum aktif.', 400);
        }
        if (!pick) pick = gw.pickProvider(r.dir, '');
        if (!pick) throw httpErr('Belum ada payment gateway aktif. Hubungi admin.', 400);
        const portalOrigin = requestOrigin(req);
        const callbackUrl = (r.tdirInfo.appOrigin || portalOrigin) + '/api/payments/callback/' + pick.key;
        let out;
        try {
          out = await gw.createCharge({
            dir: r.dir, provider: pick.key, invoice: inv,
            customer: { name: r.cust.name || inv.name || r.username, phone: r.cust.phone || inv.phone || '', email: inv.email || '' },
            callbackUrl, returnUrl: portalOrigin + '/', channel: b.channel,
          });
        } catch (e) { throw httpErr((e && e.message) || 'Gagal membuat pembayaran online.', 502); }
        const order = {
          id: uid(), orderId: out.orderId, invoiceId: inv.id, invoiceCode: inv.code, username: r.username,
          name: r.cust.name || inv.name || '', phone: r.cust.phone || inv.phone || '', region: inv.region || r.region || '',
          provider: pick.key, providerLabel: pick.label, amount: out.amount, status: 'pending',
          payUrl: out.payUrl || '', vaNumber: out.vaNumber || '', qrString: out.qrString || '', providerRef: out.providerRef || '',
          expiresAt: out.expiresAt || '', createdAt: nowIso(), paidAt: '', source: 'portal',
        };
        const orders = readList(r.dir, 'payment-orders.json');
        orders.push(order); while (orders.length > 1000) orders.shift();
        wrTenant(r.dir, 'payment-orders.json', orders);
        appendEvent(r.dir, { type: 'portal-order-created', username: r.username, orderId: order.orderId, invoiceCode: inv.code, provider: pick.key, amount: order.amount });
        return json(res, 200, { ok: true, data: order });
      }

      if (p.startsWith('/api/payment-orders/') && m === 'GET') {
        const r = await resolveSession(req);
        const orderId = decodeURIComponent(p.slice('/api/payment-orders/'.length));
        const order = readList(r.dir, 'payment-orders.json').find((o) => o && o.orderId === orderId && o.username === r.username);
        if (!order) throw httpErr('Transaksi tidak ditemukan.', 404);
        return json(res, 200, { ok: true, data: order });
      }

      if (p === '/api/payment-proofs' && m === 'GET') {
        const r = await resolveSession(req);
        const list = readList(r.dir, 'payment-proofs.json').filter((x) => x && x.username === r.username)
          .sort((a, b) => String(b.uploadedAt || '').localeCompare(String(a.uploadedAt || ''))).map(safeProof);
        return json(res, 200, { ok: true, data: list });
      }

      if (p === '/api/payment-proofs' && m === 'POST') {
        const r = await resolveSession(req);
        if (tooMany('proof:' + ip, 12, 60e3)) return json(res, 429, { ok: false, error: 'Terlalu banyak unggahan. Tunggu sebentar.' });
        const b = await readJsonBody(req, 3200 * 1024);
        const inv = readInvoices(r.dir).items.find((x) => x && x.username === r.username && (x.id === b.invoiceId || x.code === b.invoiceId));
        if (!inv) throw httpErr('Tagihan tidak ditemukan.', 404);
        if (inv.status === 'paid') throw httpErr('Tagihan ini sudah lunas.', 409);
        const total = Math.round(Number(inv.total) || 0);
        const amount = b.amount === undefined || b.amount === '' ? total : core.money(b.amount);
        if (!(amount > 0) || amount !== total) throw httpErr(`Nominal transfer harus sama dengan total tagihan (${core.rp(total)}).`, 400);
        let b64 = String(b.dataBase64 || '').replace(/^data:[^;,]+(?:;[^;,]+)*;base64,/i, '').replace(/\s+/g, '');
        if (!b64) throw httpErr('Pilih file bukti transfer terlebih dahulu.', 400);
        if (b64.length > 3 * 1024 * 1024) throw httpErr('Ukuran file bukti maksimal 2 MB.', 413);
        const buf = Buffer.from(b64, 'base64');
        if (!buf.length) throw httpErr('File bukti kosong atau tidak valid.', 400);
        if (buf.length > 2 * 1024 * 1024) throw httpErr('Ukuran file bukti maksimal 2 MB.', 413);
        let kind = null;
        if (buf.length >= 4 && buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) kind = { ext: 'jpg', mime: 'image/jpeg' };
        else if (buf.length >= 8 && buf.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]))) kind = { ext: 'png', mime: 'image/png' };
        else if (buf.length >= 12 && buf.slice(0, 4).toString('ascii') === 'RIFF' && buf.slice(8, 12).toString('ascii') === 'WEBP') kind = { ext: 'webp', mime: 'image/webp' };
        else if (buf.length >= 5 && buf.slice(0, 5).toString('ascii') === '%PDF-') kind = { ext: 'pdf', mime: 'application/pdf' };
        if (!kind) throw httpErr('Format bukti harus JPG, PNG, WebP, atau PDF.', 400);
        const proofs = readList(r.dir, 'payment-proofs.json');
        if (proofs.some((x) => x && x.username === r.username && x.invoiceId === inv.id && x.status === 'menunggu')) throw httpErr('Bukti transfer untuk tagihan ini masih menunggu verifikasi admin.', 409);
        const date = core.DATE_RE.test(String(b.date || '')) ? b.date : todayIso();
        const id = uid();
        const stored = `${id}.${kind.ext}`;
        const pdir = path.join(r.dir, 'payment-proofs');
        fs.mkdirSync(pdir, { recursive: true });
        fs.writeFileSync(path.join(pdir, stored), buf, { flag: 'wx' });
        const fileName = path.basename(String(b.fileName || `bukti.${kind.ext}`)).replace(/[^\w.\-() ]+/g, '_').slice(0, 120) || `bukti.${kind.ext}`;
        const proof = {
          id, invoiceId: inv.id, invoiceCode: inv.code, username: r.username, name: r.cust.name || inv.name || '', phone: r.cust.phone || inv.phone || '',
          region: inv.region || r.region || '', amount, date, note: String(b.note || '').trim().slice(0, 200), sender: String(b.sender || '').trim().slice(0, 80),
          fileName, file: stored, mime: kind.mime, size: buf.length, status: 'menunggu', uploadedAt: nowIso(), source: 'portal',
        };
        proofs.push(proof); wrTenant(r.dir, 'payment-proofs.json', proofs);
        appendEvent(r.dir, { type: 'portal-proof-upload', username: r.username, invoiceCode: inv.code, amount, proofId: id });
        return json(res, 200, { ok: true, data: safeProof(proof) });
      }

      if (p.startsWith('/api/payment-proofs/') && p.endsWith('/file') && m === 'GET') {
        const r = await resolveSession(req);
        const id = decodeURIComponent(p.slice('/api/payment-proofs/'.length, -'/file'.length));
        const proof = readList(r.dir, 'payment-proofs.json').find((x) => x && x.id === id && x.username === r.username);
        if (!proof) throw httpErr('Bukti pembayaran tidak ditemukan.', 404);
        const f = path.join(r.dir, 'payment-proofs', path.basename(String(proof.file || '')));
        if (!fs.existsSync(f)) throw httpErr('File bukti tidak ditemukan di server.', 404);
        const allowed = { 'image/jpeg': 1, 'image/png': 1, 'image/webp': 1, 'application/pdf': 1 };
        res.writeHead(200, {
          ...SEC, 'Content-Type': allowed[proof.mime] ? proof.mime : 'application/octet-stream',
          'Content-Disposition': `inline; filename="${path.basename(String(proof.file || 'bukti'))}"`,
        });
        return fs.createReadStream(f).pipe(res);
      }

      if (p.startsWith('/api/payment-proofs/') && m === 'DELETE') {
        const r = await resolveSession(req);
        const id = decodeURIComponent(p.slice('/api/payment-proofs/'.length));
        const proofs = readList(r.dir, 'payment-proofs.json');
        const i = proofs.findIndex((x) => x && x.id === id && x.username === r.username);
        if (i < 0) throw httpErr('Bukti pembayaran tidak ditemukan.', 404);
        if (proofs[i].status !== 'menunggu') throw httpErr('Bukti yang sudah diverifikasi tidak bisa dihapus.', 409);
        const file = proofs[i].file ? path.join(r.dir, 'payment-proofs', path.basename(String(proofs[i].file))) : '';
        proofs.splice(i, 1); wrTenant(r.dir, 'payment-proofs.json', proofs);
        if (file) { try { fs.unlinkSync(file); } catch (e) { /* abaikan */ } }
        return json(res, 200, { ok: true });
      }

      if (p === '/api/tickets' && m === 'GET') {
        const r = await resolveSession(req);
        return json(res, 200, { ok: true, data: buildMe(r.username, r.hit, r.tdirInfo).tickets });
      }

      if (p === '/api/tickets' && m === 'POST') {
        const r = await resolveSession(req);
        if (tooMany('ticket:' + ip, 10, 60e3)) return json(res, 429, { ok: false, error: 'Terlalu banyak tiket dibuat. Tunggu sebentar.' });
        const b = await readJsonBody(req, 64 * 1024);
        const title = String(b.title || '').trim().slice(0, 160);
        if (!title) throw httpErr('Judul gangguan wajib diisi.', 400);
        const allowedCat = ['Internet', 'Gangguan', 'Tagihan', 'Pemasangan', 'Lainnya'];
        const allowedPri = ['rendah', 'normal', 'tinggi', 'darurat'];
        const region = (r.region && r.region !== 'Tanpa wilayah' ? r.region : '') || r.hit.router.region || '';
        if (!region) throw httpErr('Wilayah pelanggan belum diatur. Hubungi admin.', 400);
        const list = readList(r.dir, 'tickets.json');
        const row = {
          id: uid(), code: code('GGN', 8), title,
          description: String(b.description || '').trim().slice(0, 1000),
          customerName: r.cust.name || r.username, username: r.username, phone: r.cust.phone || '',
          region, category: allowedCat.includes(String(b.category || '')) ? String(b.category) : 'Internet',
          priority: allowedPri.includes(String(b.priority || '')) ? String(b.priority) : 'normal',
          status: 'baru', assignee: '',
          comments: [{ at: nowIso(), by: r.username, text: 'Tiket dibuat dari Client Area.', status: 'baru', portal: true }],
          createdAt: nowIso(), updatedAt: nowIso(), createdBy: r.username, source: 'portal',
        };
        list.push(row); wrTenant(r.dir, 'tickets.json', list);
        appendEvent(r.dir, { type: 'portal-ticket-created', username: r.username, code: row.code, title });
        return json(res, 200, { ok: true, data: row });
      }

      if (/^\/api\/tickets\/[^/]+\/comment$/.test(p) && m === 'POST') {
        const r = await resolveSession(req);
        if (tooMany('ticketc:' + ip, 30, 60e3)) return json(res, 429, { ok: false, error: 'Terlalu banyak permintaan. Tunggu sebentar.' });
        const id = decodeURIComponent(p.split('/')[3]);
        const b = await readJsonBody(req, 64 * 1024);
        const text = String(b.text || '').trim().slice(0, 800);
        if (!text) throw httpErr('Pesan wajib diisi.', 400);
        const list = readList(r.dir, 'tickets.json');
        const row = list.find((t) => t && t.id === id && t.username === r.username);
        if (!row) throw httpErr('Tiket tidak ditemukan.', 404);
        if (row.status === 'selesai' || row.status === 'batal') throw httpErr('Tiket sudah ditutup. Buat tiket baru bila masih ada kendala.', 409);
        row.comments = Array.isArray(row.comments) ? row.comments : [];
        row.comments.push({ at: nowIso(), by: r.username, text, status: row.status, portal: true });
        row.updatedAt = nowIso();
        wrTenant(r.dir, 'tickets.json', list);
        return json(res, 200, { ok: true, data: { id: row.id, comments: row.comments, status: row.status, updatedAt: row.updatedAt } });
      }

      if (p === '/api/change-password' && m === 'POST') {
        const r = await resolveSession(req);
        if (tooMany('pw:' + ip, 10, 60e3)) return json(res, 429, { ok: false, error: 'Terlalu banyak percobaan. Tunggu sebentar.' });
        const b = await readJsonBody(req, 16 * 1024);
        const cur = String(b.currentPassword || ''); const next = String(b.newPassword || '');
        const stored = String(r.hit.secret.password || '');
        if (!stored || !crypto.timingSafeEqual(sha(cur), sha(stored))) throw httpErr('Kata sandi saat ini salah.', 400);
        if (!/^[^\s]{6,64}$/.test(next)) throw httpErr('Kata sandi baru harus 6–64 karakter tanpa spasi.', 400);
        if (next === cur) throw httpErr('Kata sandi baru harus berbeda dari kata sandi saat ini.', 400);
        let conn;
        try {
          conn = await connectWithCreds({ host: r.hit.router.host, user: r.hit.router.user, password: r.hit.router.password || '', port: r.hit.router.port, ssl: !!r.hit.router.ssl });
          let sid = r.hit.secret['.id'];
          if (!sid) {
            const rows = await rosWrite(conn, '/ppp/secret/print', ['?name=' + r.username, '=.proplist=.id,name'], 10000);
            sid = rows[0] && rows[0]['.id'];
          }
          if (!sid) throw new Error('Akun PPPoE tidak ditemukan di router.');
          await rosWrite(conn, '/ppp/secret/set', ['=.id=' + sid, '=password=' + next], 10000);
        } catch (e) {
          throw httpErr((e && e.message) || 'Gagal mengubah kata sandi di router.', 502);
        } finally { if (conn) safeClose(conn); }
        rcache.delete((r.hit.router.id || r.hit.router.host) + '|' + String(r.username).toLowerCase());
        appendEvent(r.dir, { type: 'portal-change-password', username: r.username, region: r.region });
        return json(res, 200, { ok: true });
      }

      return json(res, 404, { ok: false, error: 'Tidak ditemukan.' });
    } catch (e) {
      if (!res.headersSent) {
        const codeN = (e && e.status) || 500;
        if (codeN >= 500) console.error('[client]', (e && e.message) || e);
        json(res, codeN, { ok: false, error: (e && e.status ? (e.message || String(e)) : 'Kesalahan server.'), ...((e && e.extra) || {}) });
      }
    }
  });
  server.headersTimeout = 20000; server.requestTimeout = 60000;
  server.on('error', (e) => console.warn('[client] client area tidak aktif:', e.message));
  server.listen(PORT, BIND, () => console.log(`[client] client area di http://${BIND}:${PORT}`));
};
