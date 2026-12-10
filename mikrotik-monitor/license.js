// license.js — lisensi SaaS untuk Pulse.
// Lisensi = JSON bertanda tangan Ed25519 dari control plane (cloud/). Diverifikasi offline dengan public key.
//
// .env:
//   LICENSE_REQUIRED=true        aktifkan penegakan (bawaan false → instalasi sendiri tidak terpengaruh)
//   LICENSE_PUBKEY_FILE=license-pub.pem   (atau LICENSE_PUBKEY berisi PEM)
//   LICENSE_URL=https://cloud.contoh.id/license   LICENSE_TOKEN=<token tenant>   (tarik otomatis tiap jam)
//   LICENSE_GRACE_DAYS=7
//
// Status: active → grace (lewat masa aktif, masih penuh) → locked (hanya baca; tulis ditolak 402).
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

module.exports = function license({ app, loadRouters, loadUsers, dataDir }) {
  const required = String(process.env.LICENSE_REQUIRED || '').toLowerCase() === 'true';
  const graceDays = parseInt(process.env.LICENSE_GRACE_DAYS, 10) || 7;
  const file = path.join(dataDir, 'license.json');

  function pubKey() {
    try {
      if (process.env.LICENSE_PUBKEY) return crypto.createPublicKey(process.env.LICENSE_PUBKEY.replace(/\\n/g, '\n'));
      const f = path.resolve(process.env.LICENSE_PUBKEY_FILE || path.join(__dirname, 'license-pub.pem'));
      return crypto.createPublicKey(fs.readFileSync(f));
    } catch (e) { return null; }
  }

  // lic = { payload: base64(JSON), sig: base64 }
  function verify(lic) {
    const key = pubKey();
    if (!key || !lic || typeof lic.payload !== 'string' || typeof lic.sig !== 'string') return null;
    try {
      if (!crypto.verify(null, Buffer.from(lic.payload, 'base64'), key, Buffer.from(lic.sig, 'base64'))) return null;
      return JSON.parse(Buffer.from(lic.payload, 'base64').toString('utf8'));
    } catch (e) { return null; }
  }

  function readLic() {
    try { return verify(JSON.parse(fs.readFileSync(file, 'utf8'))); } catch (e) { return null; }
  }

  function status() {
    if (!required) return { mode: 'off', state: 'active', locked: false };
    const p = readLic();
    if (!p) return { mode: 'on', state: 'locked', locked: true, reason: 'Lisensi tidak ditemukan atau tidak valid.' };
    const now = Date.now();
    const until = new Date(p.validUntil).getTime();
    const daysLeft = Math.ceil((until - now) / 86400000);
    let state = 'active';
    if (p.status === 'suspended') state = 'locked';
    else if (now > until + graceDays * 86400000) state = 'locked';
    else if (now > until) state = 'grace';
    return {
      mode: 'on', state, locked: state === 'locked', tenant: p.tenant, name: p.name, plan: p.plan,
      maxRouters: p.maxRouters, maxClients: p.maxClients, maxUsers: p.maxUsers, validUntil: p.validUntil, daysLeft, graceDays,
      reason: state === 'locked' ? (p.status === 'suspended' ? 'Akun ditangguhkan.' : 'Masa langganan habis. Silakan perpanjang.') : '',
    };
  }

  // ---- tarik lisensi dari control plane ----
  async function pull() {
    const url = process.env.LICENSE_URL, token = process.env.LICENSE_TOKEN;
    if (!required || !url || !token) return;
    try {
      const r = await fetch(url, { headers: { Authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(15000) });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const lic = await r.json();
      if (!verify(lic)) throw new Error('tanda tangan tidak valid');
      const tmp = file + '.tmp';
      fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify(lic), { mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch (e) { console.error('[license] gagal menarik lisensi:', e.message); } // lisensi lama tetap dipakai
  }
  // ---- lapor pemakaian ke control plane (untuk member area & panel admin), tiap 15 menit ----
  async function reportUsage() {
    const url = process.env.LICENSE_URL, token = process.env.LICENSE_TOKEN;
    if (!required || !url || !token) return;
    try {
      let clients = global.__pulseClientsN == null ? null : global.__pulseClientsN;
      if (typeof global.__pulseCountClients === 'function') { try { clients = await global.__pulseCountClients(false); } catch (e) { /* pakai hitungan terakhir */ } }
      const body = JSON.stringify({ routers: loadRouters().length, users: loadUsers().length, clients });
      const r = await fetch(url.replace(/\/+$/, '') + '/usage', { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body, signal: AbortSignal.timeout(15000) });
      if (!r.ok) throw new Error('HTTP ' + r.status);
    } catch (e) { console.error('[license] gagal melapor pemakaian:', e.message); }
  }
  if (required) {
    pull(); setInterval(pull, 60 * 60 * 1000).unref();
    setTimeout(reportUsage, 20000).unref(); setInterval(reportUsage, 15 * 60 * 1000).unref();
  }

  // ---- penegakan: terkunci → tolak semua penulisan, kecuali login/logout ----
  // setup (akun owner pertama) tetap boleh: hanya berfungsi saat belum ada akun, dan instance baru belum tentu sudah sempat menarik lisensi.
  const ALLOW = new Set(['/api/auth/login', '/api/auth/logout', '/api/auth/session', '/api/auth/setup']);
  app.use('/api', (req, res, next) => {
    const st = status();
    if (!st.locked || ['GET', 'HEAD', 'OPTIONS'].includes(req.method) || ALLOW.has(req.originalUrl.split('?')[0])) return next();
    res.status(402).json({ ok: false, error: 'license_locked', message: st.reason + ' Mode baca-saja aktif.' });
  });

  // ---- batas paket ----
  function limit(method, p, label, max, count) {
    app.use(p, (req, res, next) => {
      if (req.method !== method || req.path !== '/') return next();
      const st = status();
      if (st.mode === 'on' && st[max] != null && count() >= st[max]) {
        return res.status(402).json({ ok: false, error: 'plan_limit', message: `Batas paket ${st.plan} tercapai (${st[max]} ${label}). Upgrade paket untuk menambah.` });
      }
      next();
    });
  }
  limit('POST', '/api/routers', 'router', 'maxRouters', () => loadRouters().length);
  limit('POST', '/api/auth/users', 'akun', 'maxUsers', () => loadUsers().length);

  global.__pulseLocked = () => status().locked;
  global.__pulseLicense = status; // dipakai extra.js untuk batas client (maxClients)

  app.get('/api/license', (req, res) => {
    const st = status();
    st.usage = { routers: loadRouters().length, users: loadUsers().length, clients: global.__pulseClientsN == null ? null : global.__pulseClientsN };
    res.json({ ok: true, ...st });
  });

  return { status };
};
