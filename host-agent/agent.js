'use strict';
// Pulse host agent — mengelola port forwarding (nftables) di VPS.
// by pulse app
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync, spawnSync } = require('child_process');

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
const OVPN_CCD_DIR = '/etc/openvpn/pulse/ccd';
const OVPN_NET = '10.91.0.0/24';
const OVPN_SUBNET_MASK = '255.255.255.0';
const SE_STORE = path.join(PULSE_DATA, 'softether-users.json');
const SE_CFG = path.join(PULSE_DATA, 'softether.json');
const VPNCMD = '/opt/softether-cli/vpncmd';
const SE_HUB = 'PULSE';
const OVPN_BINS = ['/usr/sbin/openvpn', '/usr/bin/openvpn', '/sbin/openvpn'];
let vpnStatusCache = { at: 0, data: null };

// --- WireGuard (server wg0) ---
const WG_DIR = '/etc/wireguard';
const WG_IF = 'wg0';
const WG_CONF = path.join(WG_DIR, `${WG_IF}.conf`);
const WG_PEERS = path.join(WG_DIR, `${WG_IF}.peers.conf`);
const WG_NET = '10.88.0.0/24';
const WG_SERVER_IP = '10.88.0.1';
const WG_ADDR = `${WG_SERVER_IP}/24`;
const WG_BINS = ['/usr/bin/wg', '/usr/sbin/wg', '/bin/wg', '/sbin/wg'];
// Registry peer global (semua tenant berbagi wg0) agar alamat tidak bentrok dan
// sinkronisasi satu tenant tidak menghapus peer tenant lain.
const WG_STORE = path.join(ROOT, 'wireguard-peers.json');
const WG_LEGACY_PEERS = path.join(PULSE_DATA, 'wireguard-peers.json');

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
// Daftar sesi OpenVPN nyata dari status.log (diperbarui OpenVPN tiap 30 dtk).
function ovpnSessions() {
  const out = [];
  try {
    const raw = fs.readFileSync('/etc/openvpn/pulse/status.log', 'utf8');
    const lines = raw.split(/\r?\n/);
    for (const line of lines) {
      if (/^ROUTING TABLE/i.test(line)) break;
      const m = /^([^,]+),([^,]+),(\d+),(\d+),(.+)$/.exec(line.trim());
      if (!m) continue;
      const commonName = m[1].trim();
      if (!commonName || /^common name$/i.test(commonName) || commonName === 'UNDEF') continue;
      out.push({ commonName, realAddress: m[2].trim(), bytesReceived: Number(m[3]) || 0, bytesSent: Number(m[4]) || 0, connectedSince: m[5].trim() });
    }
  } catch (e) { /* status belum ada */ }
  return out;
}

const OVPN_USER_RE = /^[A-Za-z0-9_.-]{1,48}$/;
const ovpnIpNumber = (ip) => {
  const m = /^10\.91\.0\.(\d{1,3})$/.exec(String(ip || ''));
  if (!m) return 0;
  const n = Number(m[1]);
  return n >= 2 && n <= 254 ? n : 0;
};
const ovpnIpOf = (n) => `10.91.0.${n}`;
function ovpnReadCcdIp(file) {
  try {
    const m = /^\s*ifconfig-push\s+(\d{1,3}(?:\.\d{1,3}){3})\s+/m.exec(fs.readFileSync(file, 'utf8'));
    return (m && ovpnIpNumber(m[1])) ? m[1] : '';
  } catch (e) { return ''; }
}
function ovpnWriteCcdUser(username, address) {
  fs.mkdirSync(OVPN_CCD_DIR, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(OVPN_CCD_DIR, 0o700); } catch (e) { /* abaikan */ }
  const file = path.join(OVPN_CCD_DIR, username);
  const body = `ifconfig-push ${address} ${OVPN_SUBNET_MASK}\n`;
  try {
    if (fs.readFileSync(file, 'utf8') === body) return;
  } catch (e) { /* belum ada */ }
  fs.writeFileSync(file, body, { mode: 0o600 });
  try { fs.chmodSync(file, 0o600); } catch (e) { /* abaikan */ }
}
// Sinkronkan folder CCD OpenVPN: satu berkas per akun berisi IP tunnel tetap
// (ifconfig-push), dan bersihkan berkas akun yang sudah dihapus.
function syncOvpnCcd(users) {
  const wanted = new Set();
  fs.mkdirSync(OVPN_CCD_DIR, { recursive: true, mode: 0o700 });
  for (const id of Object.keys(users)) {
    const u = users[id];
    if (!u || !OVPN_USER_RE.test(String(u.username || '')) || !ovpnIpNumber(u.address)) continue;
    wanted.add(u.username);
    ovpnWriteCcdUser(u.username, u.address);
  }
  let files = [];
  try { files = fs.readdirSync(OVPN_CCD_DIR); } catch (e) { files = []; }
  for (const f of files) {
    if (wanted.has(f) || !OVPN_USER_RE.test(f)) continue;
    try { fs.unlinkSync(path.join(OVPN_CCD_DIR, f)); } catch (e) { /* abaikan */ }
  }
}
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
  syncOvpnCcd(users);
}

function ovpnAllocAddress(users, excludeRouterId, excludeUsername) {
  const used = new Set();
  for (const id of Object.keys(users)) {
    if (id === excludeRouterId) continue;
    const u = users[id];
    if (u && ovpnIpNumber(u.address)) used.add(u.address);
  }
  // CCD yang belum tercatat di store (mis. sisa konfigurasi lama) tetap dihormati.
  let files = [];
  try { files = fs.readdirSync(OVPN_CCD_DIR); } catch (e) { files = []; }
  const listed = new Set(files);
  for (const f of files) {
    if (!OVPN_USER_RE.test(f) || f === excludeUsername) continue;
    const ownExcluded = excludeRouterId && users[excludeRouterId] && users[excludeRouterId].username === f;
    if (ownExcluded) continue;
    if (Object.keys(users).some((id) => id !== excludeRouterId && users[id] && users[id].username === f && ovpnIpNumber(users[id].address))) continue;
    const ip = ovpnReadCcdIp(path.join(OVPN_CCD_DIR, f));
    if (ip) used.add(ip);
  }
  // Jangan bentrok dengan IP yang sedang terhubung di status.log (jika ada).
  try {
    const st = fs.readFileSync('/etc/openvpn/pulse/status.log', 'utf8');
    const re = /^(\d{1,3}(?:\.\d{1,3}){3}),(.+?),/gm;
    let m;
    while ((m = re.exec(st))) {
      const name = String(m[2] || '').trim();
      if (name && name !== excludeUsername && !used.has(m[1]) && ovpnIpNumber(m[1])) {
        const ownedByExcluded = excludeRouterId && users[excludeRouterId] && users[excludeRouterId].username === name;
        if (!ownedByExcluded) used.add(m[1]);
      }
    }
  } catch (e) { /* status belum ada */ }
  for (let n = 2; n <= 254; n++) {
    const ip = ovpnIpOf(n);
    if (!used.has(ip)) return ip;
  }
  throw new Error('Alamat IP OpenVPN penuh (10.91.0.2-10.91.0.254).');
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
  const clash = Object.keys(users).find((id) => id !== routerId && users[id] && users[id].username === username);
  if (clash) throw new Error(`Username OpenVPN "${username}" sudah dipakai router lain.`);
  // Pertahankan IP tunnel milik router ini bila username tidak berubah.
  let address = (prev.username === username) ? (ovpnIpNumber(prev.address) ? prev.address : '') : '';
  if (!address) address = ovpnAllocAddress(users, routerId, username);
  users[routerId] = { username, password, address, createdAt: prev.createdAt || new Date().toISOString() };
  writeJson(OVPN_STORE, { updatedAt: new Date().toISOString(), users });
  syncOvpnUsersTxt();
  return { username, address, password, count: Object.keys(users).length };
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
  const sessions = [];
  if (installed && active) {
    try { sstpReady = /TCP 443/.test(vpncmd(['/CMD', 'ListenerList'])); } catch (e) { /* belum siap */ }
    try { l2tpReady = /L2TP over IPsec Server Function Enabled\s+\|Yes/.test(vpncmd(['/CMD', 'IPsecGet'])); } catch (e) { /* belum siap */ }
    try {
      const out = vpncmd([`/ADMINHUB:${SE_HUB}`, '/CMD', 'SessionList']);
      const seen = new Set();
      for (const line of out.split(/\r?\n/)) {
        const m = /^User Name\s*\|(.+)$/.exec(line.trim());
        if (!m) continue;
        const uname = m[1].trim();
        if (!uname || uname === 'SecureNAT' || uname === 'Local Bridge' || seen.has(uname)) continue;
        seen.add(uname);
        sessions.push({ username: uname });
      }
    } catch (e) { /* belum siap */ }
  }
  return { installed, active, sstpReady, l2tpReady, sessions };
}

function sleepMs(ms) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch (e) { /* abaikan */ }
}
function vpncmdRetry(args) {
  try { return vpncmd(args); } catch (e) { sleepMs(400); return vpncmd(args); }
}
function seHubHasUser(username) {
  try {
    const out = vpncmd([`/ADMINHUB:${SE_HUB}`, '/CMD', 'UserList']);
    const want = String(username || '').trim().toLowerCase();
    return out.split(/\r?\n/).some((line) => {
      const m = /^User Name\s*\|(.+)$/.exec(line.trim());
      return !!m && m[1].trim().toLowerCase() === want;
    });
  } catch (e) { return false; }
}
function softEtherUser(body) {
  const action = String(body.action || '');
  const username = String(body.username || '').trim();
  if (!/^[A-Za-z0-9_.-]{1,48}$/.test(username)) throw new Error('Username SoftEther tidak valid.');
  const store = readJson(SE_STORE, { users: {} });
  const users = (store && store.users && typeof store.users === 'object') ? store.users : {};
  const findId = () => Object.keys(users).find((id) => users[id] && users[id].username === username);
  if (action === 'delete') {
    let lastErr = null;
    try { vpncmd([`/ADMINHUB:${SE_HUB}`, '/CMD', 'UserDelete', username]); } catch (e) {
      lastErr = e;
      sleepMs(400);
      try { vpncmd([`/ADMINHUB:${SE_HUB}`, '/CMD', 'UserDelete', username]); lastErr = null; } catch (e2) { lastErr = e2; }
    }
    // Jangan hapus catatan lokal bila akun masih ada di hub (bisa login kembali).
    if (lastErr && seHubHasUser(username)) {
      throw new Error(`Gagal menghapus akun SoftEther ${username} dari hub: ${String((lastErr && lastErr.message) || lastErr).slice(-200)}`);
    }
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
  vpncmdRetry([`/ADMINHUB:${SE_HUB}`, '/CMD', 'UserPasswordSet', username, `/PASSWORD:${password}`]);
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

// ---------------------------------------------------------------- WireGuard
function wgBin() {
  if (WG_BINS.some((b) => fs.existsSync(b))) return true;
  try { return spawnSync('wg', ['--version'], { encoding: 'utf8', timeout: 5000 }).status === 0; } catch (e) { return false; }
}
function wgRun(args, opts) {
  const r = spawnSync('wg', args, Object.assign({ encoding: 'utf8', timeout: 15000 }, opts || {}));
  if (r.error) throw new Error(`wg: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`wg: ${(r.stderr || r.stdout || 'gagal').trim().slice(0, 300)}`);
  return String(r.stdout || '').trim();
}
function wgTry(args, opts) { try { return wgRun(args, opts); } catch (e) { return ''; } }
function sysTry(args, timeout) {
  const r = spawnSync('systemctl', args, { encoding: 'utf8', timeout: timeout || 12000 });
  return !r.error && r.status === 0;
}
function wgSvcActive() {
  const r = spawnSync('systemctl', ['is-active', `wg-quick@${WG_IF}`], { encoding: 'utf8', timeout: 8000 });
  return String(r.stdout || '').trim() === 'active';
}
function readWgConf() { try { return fs.readFileSync(WG_CONF, 'utf8'); } catch (e) { return ''; } }
function wgPrivateKey() { const m = /^\s*PrivateKey\s*=\s*(\S+)/m.exec(readWgConf()); return m ? m[1] : ''; }
function wgServerPublicKey() {
  const priv = wgPrivateKey();
  if (!priv) return '';
  return wgTry(['pubkey'], { input: priv + '\n' });
}
function wgWriteConfig(priv, port) {
  fs.mkdirSync(WG_DIR, { recursive: true, mode: 0o700 });
  const conf = `# Dibuat otomatis oleh Pulse (${new Date().toISOString()})
# Jangan edit saat tunnel aktif; gunakan menu VPN & Isolir di Pulse.
[Interface]
Address = ${WG_ADDR}
ListenPort = ${port}
PrivateKey = ${priv}
PostUp = wg set %i listen-port ${port}; wg addconf %i ${WG_PEERS} 2>/dev/null || true; iptables -A FORWARD -i %i -j ACCEPT; iptables -A FORWARD -o %i -j ACCEPT; iptables -t nat -A POSTROUTING -s ${WG_NET} -o eth0 -j MASQUERADE
PostDown = iptables -D FORWARD -i %i -j ACCEPT; iptables -D FORWARD -o %i -j ACCEPT; iptables -t nat -D POSTROUTING -s ${WG_NET} -o eth0 -j MASQUERADE
`;
  fs.writeFileSync(WG_CONF, conf, { mode: 0o600 });
  if (!fs.existsSync(WG_PEERS)) fs.writeFileSync(WG_PEERS, '# belum ada peer\n', { mode: 0o600 });
}
function wgFirewall(port, isolirPort) {
  const ufw = (args) => { try { execFileSync('ufw', args, { encoding: 'utf8', timeout: 10000 }); } catch (e) { /* ufw opsional */ } };
  ufw(['allow', `${port}/udp`, 'comment', 'Pulse WireGuard']);
  ufw(['allow', `${isolirPort}/tcp`, 'comment', 'Pulse isolir page']);
  ufw(['allow', 'in', 'on', WG_IF, 'to', 'any', 'port', String(isolirPort), 'proto', 'tcp', 'comment', 'Pulse isolir via VPN']);
  ufw(['allow', 'in', 'on', WG_IF]);
  ufw(['route', 'allow', 'in', 'on', WG_IF, 'out', 'on', WG_IF]);
}
function wgDumpRaw() {
  const out = wgTry(['show', WG_IF, 'dump']);
  const lines = out.split(/\r?\n/).filter(Boolean);
  if (!lines.length) return { active: false, publicKey: '', listenPort: 0, peers: new Map() };
  const iface = lines[0].split('\t');
  const peers = new Map();
  lines.slice(1).forEach((line) => {
    const p = line.split('\t');
    if (p.length < 8) return;
    peers.set(p[0], {
      endpoint: p[2] || '', allowed: p[3] || '',
      handshake: Number(p[4]) || 0, rx: Number(p[5]) || 0, tx: Number(p[6]) || 0, keepalive: p[7] || '',
    });
  });
  return { active: true, publicKey: iface[1] || '', listenPort: Number(iface[2]) || 0, peers };
}
function wgStatus() {
  const dump = wgDumpRaw();
  const m = /^\s*ListenPort\s*=\s*(\d+)/m.exec(readWgConf());
  return {
    installed: wgBin(),
    active: wgSvcActive(),
    interface: WG_IF,
    address: WG_ADDR,
    network: WG_NET,
    publicKey: wgServerPublicKey() || dump.publicKey || '',
    listenPort: dump.listenPort || (m ? Number(m[1]) : 0),
    dump: {
      active: dump.active, publicKey: dump.publicKey, listenPort: dump.listenPort,
      peers: [...dump.peers.entries()].map(([publicKey, v]) => Object.assign({ publicKey }, v)),
    },
  };
}
function wgReadRegistry() {
  const d = readJson(WG_STORE, null);
  if (d && d.scopes && typeof d.scopes === 'object') return d;
  // Migrasi awal dari data panel pusat (scope "central").
  const legacy = readJson(WG_LEGACY_PEERS, { peers: [] });
  const list = Array.isArray(legacy && legacy.peers) ? legacy.peers : [];
  const central = [];
  list.forEach((p) => {
    if (!p || p.wireguardSupported === false) return;
    const publicKey = String(p.publicKey || '').trim();
    const routerId = String(p.routerId || '').trim();
    const address = String(p.address || '').trim();
    const m = /^10\.88\.0\.(\d{1,3})$/.exec(address);
    if (!/^[A-Za-z0-9+/]{43}=$/.test(publicKey) || !/^[A-Za-z0-9_-]{8,64}$/.test(routerId) || !m || Number(m[1]) < 2 || Number(m[1]) > 254) return;
    central.push({
      routerId, publicKey, address,
      routerLabel: String(p.routerLabel || '').replace(/[\r\n#]/g, ' ').trim().slice(0, 60),
      createdAt: p.createdAt || new Date().toISOString(),
    });
  });
  const scopes = {};
  if (central.length) scopes.central = central;
  return { updatedAt: new Date().toISOString(), scopes };
}
function wgSyncScope(body) {
  const scope = String((body && body.scope) || 'central').trim();
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(scope)) throw new Error('Scope peer WireGuard tidak valid.');
  const req = Array.isArray(body && body.peers) ? body.peers : [];
  if (req.length > 300) throw new Error('Terlalu banyak peer WireGuard.');
  const reg = wgReadRegistry();
  if (!reg.scopes || typeof reg.scopes !== 'object') reg.scopes = {};
  const prev = Array.isArray(reg.scopes[scope]) ? reg.scopes[scope] : [];
  const byRouter = new Map(prev.map((p) => [p.routerId, p]));
  const used = new Set();
  Object.keys(reg.scopes).forEach((sc) => {
    if (sc === scope) return;
    (reg.scopes[sc] || []).forEach((p) => { if (p && p.address) used.add(p.address); });
  });
  const next = [];
  const seen = new Set();
  for (const r of req) {
    if (!r || r.wireguardSupported === false) continue;
    const routerId = String(r.routerId || '').trim();
    const publicKey = String(r.publicKey || '').trim();
    const routerLabel = String(r.routerLabel || '').replace(/[\r\n#]/g, ' ').trim().slice(0, 60);
    if (!/^[A-Za-z0-9_-]{8,64}$/.test(routerId)) throw new Error('ID router peer WireGuard tidak valid.');
    if (!/^[A-Za-z0-9+/]{43}=$/.test(publicKey)) throw new Error('Public key peer WireGuard tidak valid.');
    if (seen.has(routerId)) continue;
    seen.add(routerId);
    const old = byRouter.get(routerId);
    let address = old && old.address && !used.has(old.address) ? old.address : '';
    if (!address) {
      for (let i = 2; i <= 254; i++) {
        const a = `10.88.0.${i}`;
        if (!used.has(a) && !next.some((p) => p.address === a)) { address = a; break; }
      }
    }
    if (!address) throw new Error('Alamat VPN sudah penuh (maksimal 253 router).');
    used.add(address);
    next.push({
      routerId, publicKey, address, routerLabel,
      createdAt: (old && old.createdAt) || new Date().toISOString(),
    });
  }
  reg.scopes[scope] = next;
  reg.updatedAt = new Date().toISOString();
  writeJson(WG_STORE, reg);
  const merged = [];
  Object.keys(reg.scopes).forEach((sc) => (reg.scopes[sc] || []).forEach((p) => merged.push(p)));
  wgWritePeers(merged);
  return { scope, peers: next, total: merged.length };
}
function wgWritePeers(peers) {
  const body = peers.map((p) => `# ${p.routerLabel || ''}\n[Peer]\nPublicKey = ${p.publicKey}\nAllowedIPs = ${p.address}/32\n`).join('\n');
  fs.mkdirSync(WG_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(WG_PEERS, body || '# belum ada peer\n', { mode: 0o600 });
  if (!wgSvcActive()) return;
  const dump = wgDumpRaw();
  const wanted = new Set(peers.map((p) => p.publicKey));
  for (const pub of dump.peers.keys()) {
    if (!wanted.has(pub)) wgTry(['set', WG_IF, 'peer', pub, 'remove']);
  }
  if (peers.length) wgTry(['addconf', WG_IF, WG_PEERS]);
}
function wgEnsure(body) {
  const port = portOf(body && body.port) || 51820;
  const isolirPort = portOf(body && body.isolirPort) || 8081;
  if (!wgBin()) throw new Error('WireGuard (wg) belum terpasang di server.');
  let priv = wgPrivateKey();
  if (!priv) priv = wgRun(['genkey']);
  if (!/^[A-Za-z0-9+/]{43}=$/.test(priv)) throw new Error('Kunci privat WireGuard tidak valid.');
  wgWriteConfig(priv, port);
  sysTry(['daemon-reload']);
  sysTry(['enable', `wg-quick@${WG_IF}`]);
  if (!wgSvcActive()) sysTry(['start', `wg-quick@${WG_IF}`]);
  // Kalau interface kehilangan PrivateKey (mis. sisa syncconf lama), mulai ulang unit.
  const sc = wgTry(['showconf', WG_IF]);
  if (wgSvcActive() && !/^\s*PrivateKey\s*=\s*\S+/m.test(sc)) sysTry(['restart', `wg-quick@${WG_IF}`]);
  wgTry(['set', WG_IF, 'listen-port', String(port)]);
  wgFirewall(port, isolirPort);
  return wgStatus();
}
function wgKeygen() {
  if (!wgBin()) throw new Error('WireGuard (wg) belum terpasang di server.');
  const privateKey = wgRun(['genkey']);
  const publicKey = wgRun(['pubkey'], { input: privateKey + '\n' });
  return { privateKey, publicKey };
}
function wgPing(body) {
  const address = String((body && body.address) || '').trim();
  const m = /^10\.88\.0\.(\d{1,3})$/.exec(address);
  if (!m || Number(m[1]) < 2 || Number(m[1]) > 254) throw new Error('Alamat peer WireGuard tidak valid.');
  const r = spawnSync('ping', ['-c', '4', '-W', '2', address], { encoding: 'utf8', timeout: 15000 });
  if (r.error) return null;
  const out = String(r.stdout || '');
  const loss = /(\d+)% packet loss/.exec(out);
  const rtt = /rtt min\/avg\/max\/mdev = ([\d.]+)\/([\d.]+)\/([\d.]+)/.exec(out);
  return { ok: r.status === 0, loss: loss ? Number(loss[1]) : null, min: rtt ? Number(rtt[1]) : null, avg: rtt ? Number(rtt[2]) : null, max: rtt ? Number(rtt[3]) : null };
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
      // Cache singkat agar banyak permintaan beruntun dari panel tetap cepat.
      const nowMs = Date.now();
      if (vpnStatusCache.data && nowMs - vpnStatusCache.at < 1500) return json(res, 200, { ok: true, data: vpnStatusCache.data });
      const ovMeta = { userCount: 0, nextIp: '' };
      try {
        const store = readJson(OVPN_STORE, { users: {} });
        const users = (store && store.users && typeof store.users === 'object') ? store.users : {};
        ovMeta.userCount = Object.keys(users).length;
        try { ovMeta.nextIp = ovpnAllocAddress(users, '', ''); } catch (e) { ovMeta.nextIp = ''; }
      } catch (e) { /* abaikan */ }
      const wgMeta = { userCount: 0, nextIp: '' };
      try {
        const reg = wgReadRegistry();
        const scopes = (reg && reg.scopes && typeof reg.scopes === 'object') ? reg.scopes : {};
        const used = new Set();
        let count = 0;
        for (const list of Object.values(scopes)) {
          if (!Array.isArray(list)) continue;
          for (const peer of list) {
            if (!peer) continue;
            count++;
            if (peer.address) used.add(String(peer.address));
          }
        }
        wgMeta.userCount = count;
        for (let n = 2; n <= 254; n++) {
          const ip = `10.88.0.${n}`;
          if (!used.has(ip)) { wgMeta.nextIp = ip; break; }
        }
      } catch (e) { /* abaikan */ }
      const data = {
        openvpn: { installed: ovpnInstalled(), active: svcActive('openvpn@pulse'), ccd: fs.existsSync(OVPN_CCD_DIR), network: OVPN_NET, userCount: ovMeta.userCount, nextIp: ovMeta.nextIp, sessions: ovpnSessions() },
        softether: softEtherStatus(),
        wireguard: Object.assign(wgStatus(), wgMeta),
      };
      vpnStatusCache = { at: nowMs, data };
      return json(res, 200, { ok: true, data });
    }
    if (req.method === 'POST' && p === '/vpn/wireguard/ensure') {
      const body = await readBody(req);
      return json(res, 200, { ok: true, data: wgEnsure(body) });
    }
    if (req.method === 'POST' && p === '/vpn/wireguard/peers') {
      const body = await readBody(req);
      return json(res, 200, { ok: true, data: wgSyncScope(body) });
    }
    if (req.method === 'POST' && p === '/vpn/wireguard/keygen') {
      return json(res, 200, { ok: true, data: wgKeygen() });
    }
    if (req.method === 'POST' && p === '/vpn/wireguard/ping') {
      const body = await readBody(req);
      return json(res, 200, { ok: true, data: wgPing(body) });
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
