'use strict';
// Pulse host agent — mengelola port forwarding (nftables) di VPS.
// by pulse app
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const HOST = '172.17.0.1';
const PORT = 4310;
const ROOT = '/opt/pulse-app/host-agent';
const FILE = path.join(ROOT, 'portforwards.json');
const TOKEN_FILE = path.join(ROOT, 'token.txt');
const BACKUP_DIR = '/opt/pulse-backups';
const TABLE = 'pulse_fwd';

// --- VPN (OpenVPN & SoftEther) ---
// Container tenant tidak punya akses ke berkas/kunci host maupun systemd, jadi
// operasi VPN yang menyentuh host dikerjakan agent ini.
const PULSE_DATA = '/opt/pulse-app/mikrotik-monitor/data';
const OVPN_STORE = path.join(PULSE_DATA, 'openvpn-users.json');
const OVPN_USERS_TXT = '/etc/openvpn/pulse/users.txt';
const SE_STORE = path.join(PULSE_DATA, 'softether-users.json');
const SE_CFG = path.join(PULSE_DATA, 'softether.json');
const VPNCMD = '/opt/softether-cli/vpncmd';
const SE_HUB = 'PULSE';
const OVPN_BINS = ['/usr/sbin/openvpn', '/usr/bin/openvpn', '/sbin/openvpn'];

const RESERVED = new Set([
  22, 80, 443, 1194, 3001, 4000, 4070, 4310, 5432, 8080, 8081, 8082, 51820,
]);
for (let p = 4201; p <= 4221; p += 2) RESERVED.add(p);
for (let p = 8201; p <= 8221; p += 2) RESERVED.add(p);

const isIp = (s) => /^(\d{1,3}\.){3}\d{1,3}$/.test(String(s || '')) && String(s).split('.').every((x) => Number(x) >= 0 && Number(x) <= 255);
const isPrivate = (s) => /^10\./.test(s) || /^192\.168\./.test(s)
  || /^172\.(1[6-9]|2\d|3[01])\./.test(s) || /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(s);
const isCidr = (s) => {
  if (!s) return true;
  const m = String(s).match(/^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/);
  return !!m && isIp(m[1]) && Number(m[2]) >= 8 && Number(m[2]) <= 32;
};
const portOf = (v) => {
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : null;
};

function readToken() {
  try { return fs.readFileSync(TOKEN_FILE, 'utf8').trim(); } catch (e) { return ''; }
}
function readRules() {
  try {
    const d = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    return Array.isArray(d) ? d : [];
  } catch (e) { return []; }
}
function writeRules(list) {
  fs.mkdirSync(ROOT, { recursive: true });
  fs.writeFileSync(FILE, JSON.stringify(list, null, 2) + '\n', { mode: 0o600 });
}

function protos(r) {
  return r.proto === 'udp' ? ['udp'] : r.proto === 'tcp' ? ['tcp'] : ['tcp', 'udp'];
}

function nftBody(list) {
  const act = list.filter((r) => r.enabled !== false);
  const dests = [...new Set(act.map((r) => r.destIp))];
  const out = [`table ip ${TABLE} {`];
  out.push('\tchain prerouting {');
  out.push('\t\ttype nat hook prerouting priority dstnat; policy accept;');
  act.forEach((r) => {
    protos(r).forEach((p) => {
      const src = r.srcCidr ? `ip saddr ${r.srcCidr} ` : '';
      out.push(`\t\t${p} ${src}dport ${r.listenPort} dnat to ${r.destIp}:${r.destPort}`);
    });
  });
  out.push('\t}');
  out.push('\tchain postrouting {');
  out.push('\t\ttype nat hook postrouting priority srcnat; policy accept;');
  dests.forEach((ip) => out.push(`\t\tip daddr ${ip} masquerade`));
  out.push('\t}');
  out.push('\tchain forward {');
  out.push('\t\ttype filter hook forward priority -10; policy accept;');
  dests.forEach((ip) => out.push(`\t\tip daddr ${ip} ct status dnat accept`));
  out.push('\t}');
  out.push('}');
  return out.join('\n') + '\n';
}

function nft(args, opts) {
  return execFileSync('nft', args, Object.assign({ encoding: 'utf8', timeout: 20000 }, opts || {}));
}

function tableExists() {
  try { nft(['list', 'table', 'ip', TABLE]); return true; } catch (e) { return false; }
}

function dumpTable() {
  if (!tableExists()) return '';
  try { return nft(['list', 'table', 'ip', TABLE]); } catch (e) { return ''; }
}

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function apply(list) {
  const prev = dumpTable();
  const txt = nftBody(list);
  const tmp = path.join(ROOT, '.apply.nft');
  fs.mkdirSync(ROOT, { recursive: true });
  fs.writeFileSync(tmp, txt, { mode: 0o600 });
  try {
    if (prev) nft(['delete', 'table', 'ip', TABLE]);
    nft(['-f', tmp]);
  } catch (err) {
    // Kembalikan aturan lama supaya port yang sudah jalan tidak ikut mati.
    try {
      if (prev) {
        const back = path.join(ROOT, '.rollback.nft');
        fs.writeFileSync(back, prev, { mode: 0o600 });
        try { nft(['delete', 'table', 'ip', TABLE]); } catch (e2) { /* belum ada */ }
        nft(['-f', back]);
        fs.unlinkSync(back);
      } else {
        try { nft(['delete', 'table', 'ip', TABLE]); } catch (e2) { /* belum ada */ }
      }
    } catch (e3) { /* biarkan error asli tampil */ }
    const msg = (err && (err.stderr || err.message)) || String(err);
    throw new Error(String(msg).trim().split('\n')[0].slice(0, 300));
  } finally {
    try { fs.unlinkSync(tmp); } catch (e) { /* sudah hilang */ }
  }
  try {
    if (prev) {
      fs.mkdirSync(BACKUP_DIR, { recursive: true });
      fs.writeFileSync(path.join(BACKUP_DIR, `${stamp()}-nft-${TABLE}.nft`), prev, { mode: 0o600 });
    }
  } catch (e) { /* backup opsional */ }
  try { fs.writeFileSync(path.join(ROOT, 'applied-at.txt'), new Date().toISOString()); } catch (e) { /* opsional */ }
}

function listeners() {
  const ports = new Set();
  try {
    const out = execFileSync('ss', ['-H', '-ltnu'], { encoding: 'utf8', timeout: 8000 });
    out.split('\n').forEach((line) => {
      const m = /:(\d+)\s/.exec(line);
      if (m) ports.add(Number(m[1]));
    });
  } catch (e) { /* ss tidak tersedia */ }
  return ports;
}

function validate(input, list, ignoreId) {
  const b = input || {};
  const label = String(b.label || '').trim();
  if (!label) return { error: 'Nama aturan wajib diisi.' };
  if (label.length > 60) return { error: 'Nama terlalu panjang (maks 60).' };
  const proto = ['tcp', 'udp', 'both'].includes(String(b.proto)) ? String(b.proto) : 'tcp';
  const listenPort = portOf(b.listenPort);
  if (!listenPort) return { error: 'Port publik harus 1–65535.' };
  const destPort = portOf(b.destPort);
  if (!destPort) return { error: 'Port tujuan harus 1–65535.' };
  const destIp = String(b.destIp || '').trim();
  if (!isIp(destIp)) return { error: 'IP tujuan tidak valid.' };
  if (!isPrivate(destIp)) return { error: 'IP tujuan harus IP privat/tunnel (10.x, 172.16–31.x, 192.168.x, 100.64–127.x).' };
  const srcCidr = String(b.srcCidr || '').trim();
  if (!isCidr(srcCidr)) return { error: 'Batasan sumber harus CIDR, contoh 103.10.20.0/24.' };
  if (RESERVED.has(listenPort)) return { error: `Port publik ${listenPort} dipakai layanan Pulse/VPS dan tidak boleh dialihkan.` };
  if (listeners().has(listenPort)) return { error: `Port publik ${listenPort} sedang dipakai proses lain di VPS.` };
  const dup = list.find((r) => r.id !== ignoreId && r.enabled !== false && Number(r.listenPort) === listenPort
    && protos(r).some((p) => protos({ proto }).includes(p)));
  if (dup) return { error: `Port ${listenPort} sudah dipakai aturan "${dup.label}".` };
  return {
    value: {
      label, proto, listenPort, destIp, destPort, srcCidr,
      enabled: b.enabled === undefined ? true : !!b.enabled,
      note: String(b.note || '').trim().slice(0, 200),
    },
  };
}

// ---------------------------------------------------------------- VPN helpers
function readJson(file, def) {
  try { const v = JSON.parse(fs.readFileSync(file, 'utf8')); return v == null ? def : v; } catch (e) { return def; }
}
function writeJson(file, val) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(val, null, 2) + '\n', { mode: 0o600 });
}
function svcActive(name) {
  try {
    const out = execFileSync('systemctl', ['is-active', name], { encoding: 'utf8', timeout: 8000 });
    return String(out || '').trim() === 'active';
  } catch (e) { return false; }
}
function ovpnInstalled() { return OVPN_BINS.some((b) => fs.existsSync(b)); }

function syncOvpnUsersTxt() {
  const store = readJson(OVPN_STORE, { users: {} });
  const users = (store && store.users && typeof store.users === 'object') ? store.users : {};
  const body = Object.keys(users)
    .filter((id) => users[id] && users[id].username && users[id].password)
    .map((id) => `${users[id].username} ${users[id].password}`)
    .join('\n');
  fs.mkdirSync(path.dirname(OVPN_USERS_TXT), { recursive: true, mode: 0o700 });
  fs.writeFileSync(OVPN_USERS_TXT, body ? body + '\n' : '', { mode: 0o600 });
  try { fs.chmodSync(OVPN_USERS_TXT, 0o600); } catch (e) { /* abaikan */ }
}

function ovpnSet(body) {
  const action = String(body.action || '');
  const routerId = String(body.routerId || '').trim();
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(routerId)) throw new Error('ID router tidak valid.');
  const store = readJson(OVPN_STORE, { users: {} });
  const users = (store && store.users && typeof store.users === 'object') ? store.users : {};
  if (action === 'delete') {
    delete users[routerId];
    writeJson(OVPN_STORE, { updatedAt: new Date().toISOString(), users });
    syncOvpnUsersTxt();
    return { removed: true, count: Object.keys(users).length };
  }
  if (action !== 'upsert') throw new Error('Aksi OpenVPN tidak dikenal.');
  const username = String(body.username || '').trim();
  const password = String(body.password || '').trim();
  if (!/^[A-Za-z0-9_.-]{1,48}$/.test(username)) throw new Error('Username OpenVPN tidak valid.');
  if (!/^[A-Za-z0-9_.-]{1,64}$/.test(password)) throw new Error('Password OpenVPN tidak valid.');
  const prev = users[routerId] || {};
  users[routerId] = { username, password, createdAt: prev.createdAt || new Date().toISOString() };
  writeJson(OVPN_STORE, { updatedAt: new Date().toISOString(), users });
  syncOvpnUsersTxt();
  return { username, count: Object.keys(users).length };
}

function vpncmd(args) {
  const cfg = readJson(SE_CFG, {});
  const pw = String((cfg && cfg.serverPassword) || '');
  if (!pw) throw new Error('SoftEther belum disiapkan di server (serverPassword tidak ada).');
  try {
    const out = execFileSync(VPNCMD, ['/server', 'localhost', `/PASSWORD:${pw}`, ...args], {
      encoding: 'utf8', timeout: 25000, input: 'y\n', cwd: '/opt/softether-cli',
    });
    return String(out || '');
  } catch (e) {
    const msg = String((e && (e.stderr || e.stdout || e.message)) || '').trim();
    throw new Error(msg ? msg.slice(-300) : 'vpncmd gagal dijalankan.');
  }
}

function softEtherStatus() {
  const installed = fs.existsSync(VPNCMD);
  const active = svcActive('softether-vpnserver');
  let sstpReady = false;
  let l2tpReady = false;
  if (installed) {
    try { sstpReady = /TCP 443/.test(vpncmd(['/CMD', 'ListenerList'])); } catch (e) { /* belum siap */ }
    try { l2tpReady = /L2TP over IPsec Server Function Enabled\s+\|Yes/.test(vpncmd(['/CMD', 'IPsecGet'])); } catch (e) { /* belum siap */ }
  }
  return { installed, active, sstpReady, l2tpReady };
}

function softEtherUser(body) {
  const action = String(body.action || '');
  const username = String(body.username || '').trim();
  if (!/^[A-Za-z0-9_.-]{1,48}$/.test(username)) throw new Error('Username SoftEther tidak valid.');
  const store = readJson(SE_STORE, { users: {} });
  const users = (store && store.users && typeof store.users === 'object') ? store.users : {};
  const findId = () => Object.keys(users).find((id) => users[id] && users[id].username === username);
  if (action === 'delete') {
    try { vpncmd([`/ADMINHUB:${SE_HUB}`, '/CMD', 'UserDelete', username]); } catch (e) { /* mungkin sudah tidak ada */ }
    const id = findId();
    if (id) {
      delete users[id];
      writeJson(SE_STORE, { updatedAt: new Date().toISOString(), users });
    }
    return { removed: true };
  }
  if (action !== 'upsert') throw new Error('Aksi SoftEther tidak dikenal.');
  const password = String(body.password || '');
  if (!/^[A-Za-z0-9_.-]{4,64}$/.test(password)) throw new Error('Password SoftEther tidak valid.');
  const realname = (String(body.realname || username).replace(/["\r\n]/g, ' ').trim().slice(0, 40)) || username;
  try {
    vpncmd([`/ADMINHUB:${SE_HUB}`, '/CMD', 'UserCreate', username, '/GROUP:none', `/REALNAME:${realname}`, '/NOTE:pulse']);
  } catch (e) { /* akun mungkin sudah ada */ }
  vpncmd([`/ADMINHUB:${SE_HUB}`, '/CMD', 'UserPasswordSet', username, `/PASSWORD:${password}`]);
  const routerId = String(body.routerId || '').trim();
  if (/^[A-Za-z0-9_-]{8,64}$/.test(routerId)) {
    const prev = users[routerId] || {};
    users[routerId] = { username, password, createdAt: prev.createdAt || new Date().toISOString() };
    writeJson(SE_STORE, { updatedAt: new Date().toISOString(), users });
  } else {
    const id = findId();
    if (id) {
      users[id] = { username, password, createdAt: users[id].createdAt || new Date().toISOString() };
      writeJson(SE_STORE, { updatedAt: new Date().toISOString(), users });
    }
  }
  return { username };
}

function json(res, code, data) {
  const body = JSON.stringify(data);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 64 * 1024) { reject(new Error('Body terlalu besar.')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch (e) { reject(new Error('JSON tidak valid.')); }
    });
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  const token = readToken();
  const given = String(req.headers['x-pulse-token'] || '');
  if (!token || given.length !== token.length || !crypto.timingSafeEqual(Buffer.from(given), Buffer.from(token))) {
    return json(res, 401, { ok: false, error: 'Token host agent tidak valid.' });
  }
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname.replace(/\/+$/, '') || '/';
  try {
    if (req.method === 'GET' && p === '/rules') {
      const list = readRules();
      let appliedAt = '';
      try { appliedAt = fs.readFileSync(path.join(ROOT, 'applied-at.txt'), 'utf8').trim(); } catch (e) { /* belum pernah */ }
      return json(res, 200, { ok: true, data: list, nft: { active: tableExists(), appliedAt, table: TABLE } });
    }
    if (req.method === 'POST' && p === '/rules') {
      const body = await readBody(req);
      const list = readRules();
      const v = validate(body, list);
      if (v.error) return json(res, 400, { ok: false, error: v.error });
      const now = new Date().toISOString();
      const rule = Object.assign({ id: 'pf_' + crypto.randomBytes(6).toString('hex'), createdAt: now }, v.value, { updatedAt: now });
      const next = list.concat(rule);
      apply(next);
      writeRules(next);
      return json(res, 200, { ok: true, data: rule });
    }
    const m = p.match(/^\/rules\/([A-Za-z0-9_]+)$/);
    if (m && req.method === 'PUT') {
      const body = await readBody(req);
      const list = readRules();
      const idx = list.findIndex((r) => r.id === m[1]);
      if (idx === -1) return json(res, 404, { ok: false, error: 'Aturan tidak ditemukan.' });
      const v = validate(Object.assign({}, list[idx], body), list, m[1]);
      if (v.error) return json(res, 400, { ok: false, error: v.error });
      const next = list.slice();
      next[idx] = Object.assign({}, list[idx], v.value, { updatedAt: new Date().toISOString() });
      apply(next);
      writeRules(next);
      return json(res, 200, { ok: true, data: next[idx] });
    }
    if (m && req.method === 'DELETE') {
      const list = readRules();
      const next = list.filter((r) => r.id !== m[1]);
      if (next.length === list.length) return json(res, 404, { ok: false, error: 'Aturan tidak ditemukan.' });
      apply(next);
      writeRules(next);
      return json(res, 200, { ok: true, data: next });
    }
    if (req.method === 'POST' && p === '/apply') {
      const list = readRules();
      apply(list);
      return json(res, 200, { ok: true, data: list });
    }
    if (req.method === 'GET' && p === '/vpn/status') {
      return json(res, 200, {
        ok: true,
        data: {
          openvpn: { installed: ovpnInstalled(), active: svcActive('openvpn@pulse') },
          softether: softEtherStatus(),
        },
      });
    }
    if (req.method === 'POST' && p === '/vpn/openvpn/user') {
      const body = await readBody(req);
      const data = ovpnSet(body);
      return json(res, 200, { ok: true, data });
    }
    if (req.method === 'POST' && p === '/vpn/softether/user') {
      const body = await readBody(req);
      const data = softEtherUser(body);
      return json(res, 200, { ok: true, data });
    }
    return json(res, 404, { ok: false, error: 'Endpoint tidak dikenal.' });
  } catch (err) {
    return json(res, 500, { ok: false, error: (err && err.message) || String(err) });
  }
});

if (!fs.existsSync(TOKEN_FILE)) {
  fs.mkdirSync(ROOT, { recursive: true });
  fs.writeFileSync(TOKEN_FILE, crypto.randomBytes(32).toString('hex') + '\n', { mode: 0o600 });
}
if (!fs.existsSync(FILE)) writeRules([]);
// Setelah reboot aturan nft hilang; terapkan ulang dari berkas begitu agent hidup.
try {
  apply(readRules());
  console.log('aturan port forwarding diterapkan ulang saat mulai');
} catch (e) {
  console.error('gagal menerapkan aturan saat mulai:', (e && e.message) || e);
}
server.listen(PORT, HOST, () => {
  console.log(`pulse-host-agent mendengarkan di ${HOST}:${PORT}`);
});
