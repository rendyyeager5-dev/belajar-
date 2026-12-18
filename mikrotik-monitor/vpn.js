'use strict';
// Modul VPN (WireGuard) + generator skrip Isolir MikroTik untuk Pulse.
//
// Tujuan:
//  - Menyediakan VPN server WireGuard di VPS agar router MikroTik (RouterOS 7)
//    bisa menghubungi halaman isolir Pulse tanpa membuka port publik.
//  - RouterOS 6 tidak punya WireGuard; skrip untuk router v6 otomatis memakai
//    URL publik (port ISOLIR_PAGE_PORT) sebagai fallback.
//  - Skrip .rsc yang dihasilkan membuat / memperbarui:
//      * interface + peer WireGuard (v7)
//      * PPP profile isolir (memakai profil yang sudah ada bila cocok)
//      * NAT redirect HTTP pelanggan isolir ke halaman Pulse
//      * firewall filter: hanya halaman isolir + DNS yang boleh, sisanya diblok
//
// Catatan: modul ini TIDAK menerapkan skrip ke router. Skrip hanya dibuat untuk
// ditempel admin di WinBox/terminal. Perubahan pada server (WireGuard/UFW)
// dilakukan hanya saat admin menekan tombol di UI.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

module.exports = function setup(ctx) {
  const {
    app, dataDir, loadRouters, visibleRouters, regionAllowed,
    connectWithCreds, safeClose, rosWrite, audit,
  } = ctx;

  const CFG_FILE = 'vpn-config.json';
  const PEER_FILE = 'wireguard-peers.json';
  const SE_FILE = 'softether.json';
  const SE_USERS_FILE = 'softether-users.json';
  const OVPN_FILE = 'openvpn.json';
  const OVPN_USERS_FILE = 'openvpn-users.json';
  const OVPN_DIR = '/etc/openvpn/pulse';
  const OVPN_USERS_TXT = path.join(OVPN_DIR, 'users.txt');
  const OVPN_PORT = 1194;
  const OVPN_NET = '10.91.0.0/24';
  const OVPN_SERVER_IP = '10.91.0.1';
  const VPNCMD = '/opt/softether-cli/vpncmd';
  const SE_HUB = 'PULSE';
  const SE_NET = '10.90.0.0/24';
  const SE_SERVER_IP = '10.90.0.2';
  const WG_DIR = '/etc/wireguard';
  const WG_IF = 'wg0';
  const WG_CONF = path.join(WG_DIR, `${WG_IF}.conf`);
  const WG_PEERS = path.join(WG_DIR, `${WG_IF}.peers.conf`);
  const WG_NET = '10.88.0.0/24';
  const WG_SERVER_IP = '10.88.0.1';
  const WG_ADDR = `${WG_SERVER_IP}/24`;
  const FALLBACK_IP = '191.222.33.37';

  const nowIso = () => new Date().toISOString();
  const rd = (f, d) => { try { const v = JSON.parse(fs.readFileSync(path.join(dataDir, f), 'utf8')); return v == null ? d : v; } catch (e) { return d; } };
  const wr = (f, v) => { fs.mkdirSync(dataDir, { recursive: true }); fs.writeFileSync(path.join(dataDir, f), JSON.stringify(v, null, 2)); };
  const fail = (res, e, code = 400) => res.status(code).json({ ok: false, error: (e && e.message) || String(e) });
  const isGlobalAdmin = (req) => !!req.user && req.user.role === 'admin' && !(req.user.regions || []).length;
  const canManageRouter = (req, r) => !!r && regionAllowed(req.user, r.region);

  // Di container tenant tidak ada akses ke berkas/ layanan host (systemctl, vpncmd,
  // /etc/openvpn). Operasi itu dititipkan ke pulse-host-agent di host.
  const AGENT = String(process.env.PULSE_HOST_AGENT || 'http://172.17.0.1:4310').replace(/\/+$/, '');
  function hostToken() {
    const env = String(process.env.PULSE_HOST_TOKEN || '').trim();
    if (env) return env;
    for (const p of [path.join(dataDir, 'host-agent.token'), '/opt/pulse-app/host-agent/token.txt']) {
      try { const t = fs.readFileSync(p, 'utf8').trim(); if (t) return t; } catch (e) { /* lanjut */ }
    }
    return '';
  }
  async function hostAgent(method, p, body) {
    const t = hostToken();
    if (!t) return { ok: false, error: 'Token host agent belum disiapkan di server.' };
    try {
      const r = await fetch(AGENT + p, {
        method,
        headers: { 'Content-Type': 'application/json', 'x-pulse-token': t },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      let d;
      try { d = await r.json(); } catch (e) { d = { ok: false, error: 'Balasan host agent tidak valid.' }; }
      return (d && typeof d === 'object') ? d : { ok: false, error: 'Balasan host agent tidak valid.' };
    } catch (e) {
      return { ok: false, error: 'Host agent tidak bisa dihubungi (layanan VPN host tidak tersedia).' };
    }
  }
  async function agentVpnStatus() {
    const d = await hostAgent('GET', '/vpn/status');
    return (d && d.ok && d.data) ? d.data : null;
  }
  // Di host panel (bukan container tenant) binary/layanan WireGuard bisa diakses langsung.
  let wgHostCache = null;
  function wgOnHost() {
    if (wgHostCache === null) {
      try { wgHostCache = fs.existsSync(WG_DIR) || !!tryRun('wg', ['--version']); } catch (e) { wgHostCache = false; }
    }
    return wgHostCache;
  }

  function config() {
    const d = rd(CFG_FILE, {});
    return {
      endpoint: String(d.endpoint || process.env.PULSE_PUBLIC_IP || FALLBACK_IP).trim(),
      port: Math.max(1, Math.min(65535, parseInt(d.port, 10) || parseInt(process.env.PULSE_VPN_PORT, 10) || 51820)),
      isolirPort: Math.max(1, Math.min(65535, parseInt(d.isolirPort, 10) || parseInt(process.env.ISOLIR_PAGE_PORT, 10) || 8081)),
    };
  }
  function saveConfig(next) { wr(CFG_FILE, next); }

  function run(bin, args, opts) {
    const r = spawnSync(bin, args, Object.assign({ encoding: 'utf8', timeout: 15000 }, opts || {}));
    if (r.error) throw new Error(`${bin}: ${r.error.message}`);
    if (r.status !== 0) throw new Error(`${bin}: ${(r.stderr || r.stdout || 'gagal').trim()}`);
    return String(r.stdout || '').trim();
  }
  function tryRun(bin, args) { try { return run(bin, args); } catch (e) { return ''; } }

  function readConf() {
    try { return fs.readFileSync(WG_CONF, 'utf8'); } catch (e) { return ''; }
  }
  function parsePrivateKey(conf) {
    const m = /^\s*PrivateKey\s*=\s*(\S+)/m.exec(conf || '');
    return m ? m[1] : '';
  }
  function serverPublicKey() {
    const priv = parsePrivateKey(readConf());
    if (!priv) return '';
    try { return run('wg', ['pubkey'], { input: priv + '\n' }); } catch (e) { return ''; }
  }

  function serviceActive() {
    const r = spawnSync('systemctl', ['is-active', `wg-quick@${WG_IF}`], { encoding: 'utf8', timeout: 8000 });
    return String(r.stdout || '').trim() === 'active';
  }

  function ensureFirewall() {
    const c = config();
    // Idempotent: ufw allow akan memperbarui aturan yang sudah ada.
    tryRun('ufw', ['allow', `${c.port}/udp`, 'comment', 'Pulse WireGuard']);
    // Halaman isolir perlu bisa diakses pelanggan melalui router (HTTP redirect).
    tryRun('ufw', ['allow', `${c.isolirPort}/tcp`, 'comment', 'Pulse isolir page']);
    // Akses langsung dari tunnel VPN (lebih aman bila port publik ditutup nanti).
    tryRun('ufw', ['allow', 'in', 'on', WG_IF, 'to', 'any', 'port', String(c.isolirPort), 'proto', 'tcp', 'comment', 'Pulse isolir via VPN']);
    // Izinkan forwarding di dalam tunnel (untuk ping/akses ke jaringan router bila diperlukan).
    tryRun('ufw', ['allow', 'in', 'on', WG_IF]);
    tryRun('ufw', ['route', 'allow', 'in', 'on', WG_IF, 'out', 'on', WG_IF]);
  }

  function writeServerConfig(priv) {
    fs.mkdirSync(WG_DIR, { recursive: true, mode: 0o700 });
    const c = config();
    const conf = `# Dibuat otomatis oleh Pulse (${new Date().toISOString()})
# Jangan edit saat tunnel aktif; gunakan menu VPN & Isolir di Pulse.
[Interface]
Address = ${WG_ADDR}
ListenPort = ${c.port}
PrivateKey = ${priv}
PostUp = wg set %i listen-port ${c.port}; wg addconf %i ${WG_PEERS} 2>/dev/null || true; iptables -A FORWARD -i %i -j ACCEPT; iptables -A FORWARD -o %i -j ACCEPT; iptables -t nat -A POSTROUTING -s ${WG_NET} -o eth0 -j MASQUERADE
PostDown = iptables -D FORWARD -i %i -j ACCEPT; iptables -D FORWARD -o %i -j ACCEPT; iptables -t nat -D POSTROUTING -s ${WG_NET} -o eth0 -j MASQUERADE
`;
    fs.writeFileSync(WG_CONF, conf, { mode: 0o600 });
    // File peer harus ada agar PostUp tidak gagal saat belum ada router terdaftar.
    if (!fs.existsSync(WG_PEERS)) fs.writeFileSync(WG_PEERS, '# belum ada peer\n', { mode: 0o600 });
  }

  async function ensureServer() {
    const c = config();
    if (!wgOnHost()) {
      // Container tenant: seluruh operasi host (kunci, wg0, firewall) lewat host agent.
      const d = await hostAgent('POST', '/vpn/wireguard/ensure', { port: c.port, isolirPort: c.isolirPort });
      if (!d || !d.ok) throw new Error((d && d.error) || 'Gagal menyiapkan WireGuard di server.');
      await applyPeers();
      return serverStatus();
    }
    let priv = parsePrivateKey(readConf());
    if (!priv) priv = run('wg', ['genkey']);
    // Tulis ulang agar ListenPort/PostUp selalu sesuai konfigurasi Pulse.
    writeServerConfig(priv);
    tryRun('systemctl', ['daemon-reload']);
    tryRun('systemctl', ['enable', `wg-quick@${WG_IF}`]);
    if (!serviceActive()) tryRun('systemctl', ['start', `wg-quick@${WG_IF}`]);
    // Kalau interface kehilangan PrivateKey (mis. sisa syncconf lama), mulai ulang
    // unit agar konfigurasi utuh dan port kembali sesuai.
    const sc = tryRun('wg', ['showconf', WG_IF]);
    if (serviceActive() && !/^\s*PrivateKey\s*=\s*\S+/m.test(sc)) {
      tryRun('systemctl', ['restart', `wg-quick@${WG_IF}`]);
    }
    // Pastikan port benar-benar sesuai konfigurasi (beberapa instalasi wg-quick
    // sempat memilih port acak saat interface baru dibuat).
    tryRun('wg', ['set', WG_IF, 'listen-port', String(config().port)]);
    ensureFirewall();
    await applyPeers();
    return serverStatus();
  }

  function readPeers() {
    const d = rd(PEER_FILE, { peers: [] });
    return Array.isArray(d && d.peers) ? d.peers : [];
  }
  function savePeers(peers) { wr(PEER_FILE, { updatedAt: nowIso(), peers }); }

  let wgScopeCache = '';
  function wgScope() {
    if (wgScopeCache) return wgScopeCache;
    if (wgOnHost()) { wgScopeCache = 'central'; return wgScopeCache; }
    const seed = String(process.env.LICENSE_TOKEN || process.env.SESSION_SECRET || process.env.HOSTNAME || 'tenant').trim();
    wgScopeCache = 't_' + crypto.createHash('sha256').update(seed).digest('hex').slice(0, 20);
    return wgScopeCache;
  }

  async function applyPeers() {
    const peers = readPeers();
    // RouterOS 6 tidak punya WireGuard, jadi peer-nya hanya catatan skrip
    // (tidak didaftarkan ke interface).
    const wgPeers = peers.filter((p) => p.wireguardSupported !== false);
    // Semua peer didaftarkan lewat host agent (registry per-scope) supaya wg0
    // yang dipakai bersama antar tenant tidak saling menghapus peer.
    const d = await hostAgent('POST', '/vpn/wireguard/peers', {
      scope: wgScope(),
      peers: wgPeers.map((p) => ({ routerId: p.routerId, publicKey: p.publicKey, routerLabel: p.routerLabel || '', wireguardSupported: true })),
    });
    if (!d || !d.ok) throw new Error((d && d.error) || 'Gagal menerapkan peer WireGuard di server.');
    const assigned = (d.data && Array.isArray(d.data.peers)) ? d.data.peers : [];
    const byId = new Map(assigned.map((p) => [p.routerId, p]));
    let changed = false;
    const updated = readPeers().map((p) => {
      if (p.wireguardSupported === false) return p;
      const a = byId.get(p.routerId);
      if (!a || !a.address) return p;
      if (a.address !== p.address) { changed = true; return Object.assign({}, p, { address: a.address }); }
      return p;
    });
    if (changed) savePeers(updated);
  }

  function wgDump() {
    const out = tryRun('wg', ['show', WG_IF, 'dump']);
    const lines = out.split(/\r?\n/).filter(Boolean);
    if (!lines.length) return { active: false, peers: new Map(), publicKey: '' };
    const iface = lines[0].split('\t');
    const peers = new Map();
    lines.slice(1).forEach((line) => {
      const p = line.split('\t');
      if (p.length < 8) return;
      peers.set(p[0], {
        endpoint: p[2] || '',
        allowed: p[3] || '',
        handshake: Number(p[4]) || 0,
        rx: Number(p[5]) || 0,
        tx: Number(p[6]) || 0,
        keepalive: p[7] || '',
      });
    });
    return { active: true, publicKey: iface[1] || '', listenPort: Number(iface[2]) || 0, peers };
  }

  function localServerStatus() {
    const c = config();
    const dump = wgDump();
    const pub = serverPublicKey();
    return {
      installed: !!tryRun('wg', ['--version']),
      active: serviceActive(),
      interface: WG_IF,
      address: WG_ADDR,
      network: WG_NET,
      endpoint: c.endpoint,
      port: c.port,
      isolirPort: c.isolirPort,
      isolirUrl: `http://${c.endpoint}:${c.isolirPort}/`,
      serverPublicKey: pub || dump.publicKey || '',
      peerCount: readPeers().filter((p) => p.wireguardSupported !== false).length,
      configPath: WG_CONF,
      publicAccess: true,
    };
  }

  function normalizeAgentDump(dump) {
    const peers = new Map();
    if (dump && Array.isArray(dump.peers)) {
      dump.peers.forEach((w) => {
        if (!w || !w.publicKey) return;
        peers.set(w.publicKey, {
          endpoint: w.endpoint || '', allowed: w.allowed || '',
          handshake: Number(w.handshake) || 0, rx: Number(w.rx) || 0, tx: Number(w.tx) || 0, keepalive: w.keepalive || '',
        });
      });
    }
    return {
      active: !!(dump && dump.active),
      publicKey: (dump && dump.publicKey) || '',
      listenPort: Number(dump && dump.listenPort) || 0,
      peers,
    };
  }

  async function wgDumpAny() {
    if (wgOnHost()) return wgDump();
    const d = await agentVpnStatus();
    const wg = (d && d.wireguard) || {};
    const out = normalizeAgentDump(wg.dump);
    if (wg.publicKey) out.publicKey = wg.publicKey;
    return out;
  }

  async function getServerPublicKey() {
    if (wgOnHost()) return serverPublicKey();
    const d = await agentVpnStatus();
    return String((d && d.wireguard && d.wireguard.publicKey) || '');
  }

  async function serverStatus() {
    if (wgOnHost()) return localServerStatus();
    const c = config();
    const d = await agentVpnStatus();
    const wg = (d && d.wireguard) || {};
    const dump = normalizeAgentDump(wg.dump);
    return {
      installed: !!wg.installed,
      active: !!wg.active,
      interface: WG_IF,
      address: WG_ADDR,
      network: WG_NET,
      endpoint: c.endpoint,
      port: c.port,
      isolirPort: c.isolirPort,
      isolirUrl: `http://${c.endpoint}:${c.isolirPort}/`,
      serverPublicKey: wg.publicKey || dump.publicKey || '',
      peerCount: readPeers().filter((p) => p.wireguardSupported !== false).length,
      configPath: WG_CONF,
      publicAccess: true,
    };
  }

  function peerStatus(p, dump) {
    const w = dump.peers.get(p.publicKey);
    const hs = w ? w.handshake : 0;
    return {
      address: p.address,
      publicKey: p.publicKey,
      configuredAt: p.createdAt || '',
      lastHandshake: hs ? new Date(hs * 1000).toISOString() : '',
      handshakeAgeSec: hs ? Math.max(0, Math.round(Date.now() / 1000 - hs)) : null,
      online: !!hs && (Date.now() / 1000 - hs) < 180,
      endpoint: w ? w.endpoint : '',
      rx: w ? w.rx : 0,
      tx: w ? w.tx : 0,
    };
  }

  function allocateAddress(peers) {
    const used = new Set(peers.map((p) => String(p.address || '')));
    for (let i = 2; i <= 254; i++) {
      const a = `10.88.0.${i}`;
      if (!used.has(a)) return a;
    }
    throw new Error('Alamat VPN sudah penuh (maksimal 253 router).');
  }

  // ---------------------------------------------------- SoftEther (SSTP / L2TP)
  // SoftEther menjadi gerbang untuk RouterOS 6 yang tidak punya WireGuard.
  // Klien mendapat IP dari DHCP hub PULSE (10.90.0.0/24); server Pulse ada di
  // 10.90.0.2 lewat tap SoftEther sehingga halaman isolir bisa diakses lewat tunnel.
  function seCfg() { return rd(SE_FILE, {}); }
  function seUsers() {
    const d = rd(SE_USERS_FILE, { users: {} });
    return (d && d.users && typeof d.users === 'object') ? d.users : {};
  }
  function saveSeUsers(users) { wr(SE_USERS_FILE, { updatedAt: nowIso(), users }); }
  function seCmd(args, opts) {
    const pw = String(seCfg().serverPassword || '');
    if (!pw) throw new Error('SoftEther belum disiapkan di server ini.');
    const full = ['/server', 'localhost', `/PASSWORD:${pw}`, ...args];
    const r = spawnSync(VPNCMD, full, Object.assign({ encoding: 'utf8', timeout: 25000, input: 'y\n' }, opts || {}));
    if (r.error) throw new Error(`vpncmd: ${r.error.message}`);
    if (r.status !== 0) throw new Error(`vpncmd: ${(r.stderr || r.stdout || 'gagal').trim().slice(-300)}`);
    return String(r.stdout || '');
  }
  function seHub(args) { return seCmd([`/ADMINHUB:${SE_HUB}`, ...args]); }
  function seSlug(v) { return String(v || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 24) || 'router'; }
  function seActive() {
    const r = spawnSync('systemctl', ['is-active', 'softether-vpnserver'], { encoding: 'utf8', timeout: 8000 });
    return String(r.stdout || '').trim() === 'active';
  }
  async function seStatus() {
    const users = seUsers();
    const base = {
      hub: SE_HUB,
      endpoint: config().endpoint,
      sstpPort: 443,
      network: SE_NET,
      serverIp: SE_SERVER_IP,
      userCount: Object.keys(users).length,
    };
    if (fs.existsSync(VPNCMD)) {
      let listeners = '';
      try { listeners = seCmd(['/CMD', 'ListenerList']); } catch (e) { listeners = ''; }
      let ipsec = '';
      try { ipsec = seCmd(['/CMD', 'IPsecGet']); } catch (e) { ipsec = ''; }
      return {
        installed: true,
        active: seActive(),
        ...base,
        sstpReady: /TCP 443/.test(listeners),
        l2tpReady: /L2TP over IPsec Server Function Enabled\s+\|Yes/.test(ipsec),
      };
    }
    const d = await agentVpnStatus();
    const se = (d && d.softether) || {};
    return {
      installed: !!se.installed,
      active: !!se.active,
      ...base,
      sstpReady: !!se.sstpReady,
      l2tpReady: !!se.l2tpReady,
    };
  }
  async function seEnsureUser(router) {
    const users = seUsers();
    let u = users[router.id];
    if (!u) {
      u = {
        username: `pulse-${seSlug(router.label || router.host)}`,
        password: crypto.randomBytes(12).toString('base64url').replace(/[^A-Za-z0-9]/g, '').slice(0, 20) || crypto.randomBytes(10).toString('hex'),
        createdAt: nowIso(),
      };
      users[router.id] = u;
      saveSeUsers(users);
    }
    const note = String(router.label || router.host || '').replace(/["\r\n]/g, ' ').slice(0, 40);
    if (fs.existsSync(VPNCMD)) {
      try { seHub(['/CMD', 'UserCreate', u.username, '/GROUP:none', `/REALNAME:${note || 'Pulse'}`, '/NOTE:pulse']); } catch (e) { /* sudah ada */ }
      seHub(['/CMD', 'UserPasswordSet', u.username, `/PASSWORD:${u.password}`]);
    } else {
      const d = await hostAgent('POST', '/vpn/softether/user', {
        action: 'upsert', routerId: router.id, username: u.username, password: u.password, realname: note || 'Pulse',
      });
      if (!d || !d.ok) throw new Error((d && d.error) || 'Gagal membuat akun SoftEther di server.');
    }
    return u;
  }
  async function seDeleteUser(routerId) {
    const users = seUsers();
    const u = users[routerId];
    if (!u) return false;
    if (fs.existsSync(VPNCMD)) {
      try { seHub(['/CMD', 'UserDelete', u.username]); } catch (e) { /* abaikan */ }
    } else {
      const d = await hostAgent('POST', '/vpn/softether/user', { action: 'delete', username: u.username });
      if (!d || !d.ok) throw new Error((d && d.error) || 'Gagal menghapus akun SoftEther di server.');
    }
    delete users[routerId];
    saveSeUsers(users);
    return true;
  }

  // ---------------------------------------------------- OpenVPN (TCP 1194)
  // OpenVPN menjadi jalur utama baru: satu akun per router, autentikasi
  // user/password (tanpa impor sertifikat di RouterOS), dan halaman isolir
  // diakses lewat IP server tunnel 10.91.0.1.
  function ovpnUsers() {
    const d = rd(OVPN_USERS_FILE, { users: {} });
    return (d && d.users && typeof d.users === 'object') ? d.users : {};
  }
  function saveOvpnUsers(users) { wr(OVPN_USERS_FILE, { updatedAt: nowIso(), users }); }
  function ovpnActive() {
    const r = spawnSync('systemctl', ['is-active', 'openvpn@pulse'], { encoding: 'utf8', timeout: 8000 });
    return String(r.stdout || '').trim() === 'active';
  }
  function ovpnInstalled() {
    return ['/usr/sbin/openvpn', '/usr/bin/openvpn', '/sbin/openvpn'].some((p) => { try { return fs.existsSync(p); } catch (e) { return false; } });
  }
  async function ovpnStatus() {
    const c = config();
    let installed = ovpnInstalled();
    let active = ovpnActive();
    if (!installed) {
      const d = await agentVpnStatus();
      const ov = (d && d.openvpn) || {};
      installed = !!ov.installed;
      active = !!ov.active;
    }
    return {
      installed,
      active,
      endpoint: c.endpoint,
      port: OVPN_PORT,
      protocol: 'tcp',
      network: OVPN_NET,
      serverIp: OVPN_SERVER_IP,
      userCount: Object.keys(ovpnUsers()).length,
      isolirPort: c.isolirPort,
      configPath: '/etc/openvpn/pulse.conf',
    };
  }
  // Tulis ulang file autentikasi OpenVPN (dipakai auth.sh setiap koneksi).
  // Di container tenant folder ini tidak ada, jadi kegagalan diabaikan.
  function ovpnSyncUsersFile(users) {
    try {
      fs.mkdirSync(OVPN_DIR, { recursive: true });
      const body = Object.keys(users).map((id) => `${users[id].username} ${users[id].password}`).join('\n');
      fs.writeFileSync(OVPN_USERS_TXT, body ? body + '\n' : '', { mode: 0o600 });
    } catch (e) { /* server OpenVPN hanya di host utama */ }
  }
  function ovpnOnHost() { try { return fs.existsSync(OVPN_DIR); } catch (e) { return false; } }
  async function ovpnEnsureUser(router) {
    const users = ovpnUsers();
    let u = users[router.id];
    let created = false;
    if (!u) {
      u = {
        username: `pulse-${seSlug(router.label || router.host)}`,
        password: crypto.randomBytes(12).toString('base64url').replace(/[^A-Za-z0-9]/g, '').slice(0, 20) || crypto.randomBytes(10).toString('hex'),
        createdAt: nowIso(),
      };
      users[router.id] = u;
      created = true;
    }
    if (ovpnOnHost()) {
      if (created) saveOvpnUsers(users);
      ovpnSyncUsersFile(users);
    } else {
      const d = await hostAgent('POST', '/vpn/openvpn/user', {
        action: 'upsert', routerId: router.id, username: u.username, password: u.password,
      });
      if (!d || !d.ok) throw new Error((d && d.error) || 'Gagal menyimpan akun OpenVPN di server.');
      if (created) saveOvpnUsers(users);
    }
    return u;
  }
  async function ovpnDeleteUser(routerId) {
    const users = ovpnUsers();
    const u = users[routerId];
    if (!u) return false;
    if (ovpnOnHost()) {
      delete users[routerId];
      saveOvpnUsers(users);
      ovpnSyncUsersFile(users);
    } else {
      const d = await hostAgent('POST', '/vpn/openvpn/user', { action: 'delete', routerId });
      if (!d || !d.ok) throw new Error((d && d.error) || 'Gagal menghapus akun OpenVPN di server.');
      delete users[routerId];
      saveOvpnUsers(users);
    }
    return true;
  }

  function ros(v) { return String(v == null ? '' : v).replace(/\\/g, '\\\\').replace(/"/g, '\\"'); }
  function rosVer(v) { return String(v || '').replace(/[^0-9.]/g, ''); }
  function majorOf(v) { const n = parseInt(rosVer(v).split('.')[0], 10); return Number.isFinite(n) ? n : 0; }

  // Pilih profil isolir yang sudah ada di router. Ini penting agar pool/local-address
  // yang sudah dipakai tidak berubah dan auto isolir Pulse langsung memakai profil itu.
  function pickIsolirProfile(profiles, router) {
    const names = (profiles || []).map((p) => String(p.name || ''));
    const wanted = String(router && router.isolirProfile || '').trim();
    if (wanted && names.some((n) => n.toLowerCase() === wanted.toLowerCase())) {
      return profiles.find((p) => String(p.name).toLowerCase() === wanted.toLowerCase());
    }
    const preferred = ['expire_pulse', 'prof-expire', 'isolir', 'expire-user', 'expire', 'expired_billingradius'];
    for (const name of preferred) {
      const hit = profiles.find((p) => String(p.name).toLowerCase() === name);
      if (hit) return hit;
    }
    const hit = profiles.find((p) => /(expire|isolir)/i.test(String(p.name || '')) && !/(free|vpn|remote|dummy|test)/i.test(String(p.name || '')));
    return hit || null;
  }

  function sourceProfile(profiles, isoProfile) {
    if (isoProfile && isoProfile['remote-address']) return isoProfile;
    // Cari profil paket yang punya pool (remote-address) untuk mewarisi local-address/pool.
    return (profiles || []).find((p) => p && p.name !== 'default' && p['remote-address'] && !/(free|vpn|remote|dummy|test)/i.test(String(p.name || ''))) || null;
  }

  function buildScript(router, info, peer) {
    const c = config();
    const profiles = info.profiles || [];
    const wanted = String(router.isolirProfile || '').trim();
    // Profil yang dipilih eksplisit di form router selalu dipakai (dibuat bila
    // belum ada). Tanpa pilihan eksplisit, pakai profil yang sudah ada di router.
    const forced = wanted ? (profiles.find((p) => String(p.name || '').toLowerCase() === wanted.toLowerCase()) || null) : null;
    const iso = wanted ? forced : pickIsolirProfile(profiles, router);
    const isoName = iso ? String(iso.name) : (wanted || String(process.env.ISOLIR_PROFILE || 'EXPIRE_PULSE'));
    const exists = !!iso;
    const src = sourceProfile(profiles, iso);
    const listName = String((iso && iso['address-list']) || 'ISOLIR').trim() || 'ISOLIR';
    const local = String((iso && iso['local-address']) || (src && src['local-address']) || '').trim();
    const remote = String((iso && iso['remote-address']) || (src && src['remote-address']) || '').trim();
    const rate = String((iso && iso['rate-limit']) || '16k/16k').trim() || '16k/16k';
    const v7 = info.major >= 7;
    const target = v7 ? WG_SERVER_IP : c.endpoint;
    const targetPort = c.isolirPort;
    const lines = [];
    const add = (s) => lines.push(s);

    add(`# ============================================================`);
    add(`# Pulse — VPN + Isolir`);
    add(`# by pulse app`);
    add(`# Router : ${router.label || router.host} (${router.region || 'tanpa wilayah'})`);
    add(`# Versi  : ${info.version || 'tidak diketahui'}`);
    add(`# Dibuat : ${new Date().toLocaleString('id-ID')}`);
    add(`# Cara   : buka WinBox > New Terminal, tempel seluruh isi file ini.`);
    add(`#          Skrip aman dijalankan ulang (tidak menggandakan aturan).`);
    add(`# ============================================================`);
    add('');

    if (v7) {
      add(`# 1) WireGuard ke server Pulse (${c.endpoint}:${c.port})`);
      add('/interface/wireguard');
      add(`:if ([:len [find name="pulse-wg"]] = 0) do={`);
      add(`  add name="pulse-wg" listen-port=${c.port} private-key="${ros(peer.privateKey)}" comment="Pulse VPN"`);
      add(`} else={`);
      add(`  set [find name="pulse-wg"] listen-port=${c.port} private-key="${ros(peer.privateKey)}" comment="Pulse VPN"`);
      add(`}`);
      add('');
      add('/ip/address');
      add(`:if ([:len [find address="${peer.address}/24" interface="pulse-wg"]] = 0) do={`);
      add(`  add address="${peer.address}/24" interface="pulse-wg" comment="Pulse VPN"`);
      add(`}`);
      add('');
      add('/interface/wireguard/peers');
      add(`:if ([:len [find comment="pulse-server"]] = 0) do={`);
      add(`  add interface="pulse-wg" public-key="${ros(info.serverPublicKey)}" endpoint-address=${c.endpoint} endpoint-port=${c.port} allowed-address=${WG_NET} persistent-keepalive=25s comment="pulse-server"`);
      add(`} else={`);
      add(`  set [find comment="pulse-server"] interface="pulse-wg" public-key="${ros(info.serverPublicKey)}" endpoint-address=${c.endpoint} endpoint-port=${c.port} allowed-address=${WG_NET} persistent-keepalive=25s`);
      add(`}`);
      add('');
      add('/ip/firewall/filter');
      add(`:if ([:len [find comment="pulse-wg-allow"]] = 0) do={`);
      add(`  add chain=input protocol=udp dst-port=${c.port} action=accept comment="pulse-wg-allow"`);
      add(`}`);
      add('');
    } else {
      add(`# 1) RouterOS ${info.version || '6.x'} belum mendukung WireGuard.`);
      add(`#    Halaman isolir diakses langsung lewat IP publik ${c.endpoint}:${targetPort}.`);
      add(`#    Pertimbangkan upgrade ke RouterOS 7 agar bisa memakai VPN.`);
      add('');
    }

    add(`# 2) Profil isolir "${isoName}"`);
    add('/ppp/profile');
    if (exists) {
      add(`# Profil sudah ada — pastikan address-list isolir terpasang.`);
      add(`set [find name="${ros(isoName)}"] address-list="${ros(listName)}"`);
    } else {
      const attrs = [`name="${ros(isoName)}"`, `rate-limit="${ros(rate)}"`, `address-list="${ros(listName)}"`, 'comment="Pulse isolir"'];
      if (local) attrs.push(`local-address=${ros(local)}`);
      if (remote) attrs.push(`remote-address="${ros(remote)}"`);
      add(`add ${attrs.join(' ')}`);
    }
    add('');

    add('# 3) Redirect HTTP pelanggan isolir ke halaman Pulse');
    add('/ip/firewall/nat');
    add(`remove [find comment="pulse-isolir-http"]`);
    add(`add chain=dstnat src-address-list="${ros(listName)}" protocol=tcp dst-port=80 action=dst-nat to-addresses=${target} to-ports=${targetPort} comment="pulse-isolir-http"`);
    add('');

    add('# 4) Hanya halaman isolir + DNS yang diizinkan, sisanya diblokir');
    add('/ip/firewall/filter');
    add(`remove [find comment="pulse-isolir-allow"]`);
    add(`remove [find comment="pulse-isolir-dns"]`);
    add(`remove [find comment="pulse-isolir-block"]`);
    // Urutan penting: blokir dulu di paling atas, lalu sisipkan pengecualian
    // SEBELUM aturan blokir. Jangan dibalik, kalau tidak drop akan menelan semua.
    add(`add chain=forward src-address-list="${ros(listName)}" action=drop comment="pulse-isolir-block" place-before=0`);
    add(`add chain=forward src-address-list="${ros(listName)}" protocol=udp dst-port=53 action=accept comment="pulse-isolir-dns" place-before=[find comment="pulse-isolir-block"]`);
    add(`add chain=forward src-address-list="${ros(listName)}" protocol=tcp dst-address=${target} dst-port=${targetPort} action=accept comment="pulse-isolir-allow" place-before=[find comment="pulse-isolir-block"]`);
    add('');
    add(`# Selesai. Setelah skrip ini dijalankan, pelanggan yang pindah ke profil`);
    add(`# "${isoName}" hanya bisa membuka halaman isolir sampai layanan diaktifkan.`);
    add('');

    return {
      script: lines.join('\n'),
      filename: `pulse-${String(router.slug || router.label || router.id).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'router'}.rsc`,
      isolirProfile: isoName,
      isolirProfileExists: exists,
      addressList: listName,
      wireguardSupported: v7,
      version: info.version || '',
      target,
      targetPort,
    };
  }

  // Skrip SSTP/L2TP untuk RouterOS 6 (atau v7 yang memilih tunnel SoftEther).
  function buildSeScript(router, info, user, kind) {
    const c = config();
    const cfg = seCfg();
    const target = SE_SERVER_IP;
    const targetPort = c.isolirPort;
    const profiles = info.profiles || [];
    const wanted = String(router.isolirProfile || '').trim();
    const forced = wanted ? (profiles.find((p) => String(p.name || '').toLowerCase() === wanted.toLowerCase()) || null) : null;
    const iso = wanted ? forced : pickIsolirProfile(profiles, router);
    const isoName = iso ? String(iso.name) : (wanted || String(process.env.ISOLIR_PROFILE || 'EXPIRE_PULSE'));
    const exists = !!iso;
    const src = sourceProfile(profiles, iso);
    const listName = String((iso && iso['address-list']) || 'ISOLIR').trim() || 'ISOLIR';
    const local = String((iso && iso['local-address']) || (src && src['local-address']) || '').trim();
    const remote = String((iso && iso['remote-address']) || (src && src['remote-address']) || '').trim();
    const rate = String((iso && iso['rate-limit']) || '16k/16k').trim() || '16k/16k';
    const l2tp = kind === 'l2tp';
    const kindName = l2tp ? 'L2TP/IPsec' : 'SSTP';
    const ifName = l2tp ? 'pulse-l2tp' : 'pulse-sstp';
    const lines = [];
    const add = (s) => lines.push(s);

    add('# ============================================================');
    add(`# Pulse — Tunnel ${kindName} + Isolir`);
    add('# by pulse app');
    add(`# Router : ${router.label || router.host} (${router.region || 'tanpa wilayah'})`);
    add(`# Versi  : ${info.version || 'tidak diketahui'}`);
    add(`# Dibuat : ${new Date().toLocaleString('id-ID')}`);
    add('# Cara   : buka WinBox > New Terminal, tempel seluruh isi file ini.');
    add('#          Skrip aman dijalankan ulang (tidak menggandakan aturan).');
    add('# ============================================================');
    add('');
    add(`# 1) Tunnel ${kindName} ke server Pulse (${c.endpoint})`);
    add(l2tp ? '/interface l2tp-client' : '/interface sstp-client');
    if (l2tp) {
      add(':if ([:len [find name="pulse-l2tp"]] = 0) do={');
      add(`  add name="pulse-l2tp" connect-to=${c.endpoint} user="${ros(user.username)}" password="${ros(user.password)}" use-ipsec=yes ipsec-secret="${ros(cfg.l2tpPsk || '')}" disabled=no comment="Pulse L2TP"`);
      add('} else={');
      add(`  set [find name="pulse-l2tp"] connect-to=${c.endpoint} user="${ros(user.username)}" password="${ros(user.password)}" use-ipsec=yes ipsec-secret="${ros(cfg.l2tpPsk || '')}" disabled=no comment="Pulse L2TP"`);
      add('}');
    } else {
      add(':if ([:len [find name="pulse-sstp"]] = 0) do={');
      add(`  add name="pulse-sstp" connect-to=${c.endpoint}:443 user="${ros(user.username)}" password="${ros(user.password)}" verify-server-certificate=no disabled=no comment="Pulse SSTP"`);
      add('} else={');
      add(`  set [find name="pulse-sstp"] connect-to=${c.endpoint}:443 user="${ros(user.username)}" password="${ros(user.password)}" verify-server-certificate=no disabled=no comment="Pulse SSTP"`);
      add('}');
    }
    add('# Tunggu tunnel mendapat IP dari DHCP 10.90.0.0/24.');
    add(':delay 5s');
    add('');
    add(`# 2) Profil isolir "${isoName}"`);
    add('/ppp/profile');
    if (exists) {
      add('# Profil sudah ada — pastikan address-list isolir terpasang.');
      add(`set [find name="${ros(isoName)}"] address-list="${ros(listName)}"`);
    } else {
      const attrs = [`name="${ros(isoName)}"`, `rate-limit="${ros(rate)}"`, `address-list="${ros(listName)}"`, 'comment="Pulse isolir"'];
      if (local) attrs.push(`local-address=${ros(local)}`);
      if (remote) attrs.push(`remote-address="${ros(remote)}"`);
      add(`add ${attrs.join(' ')}`);
    }
    add('');
    add('# 3) Redirect HTTP pelanggan isolir ke halaman Pulse');
    add('/ip/firewall/nat');
    add('remove [find comment="pulse-isolir-http"]');
    add(`add chain=dstnat src-address-list="${ros(listName)}" protocol=tcp dst-port=80 action=dst-nat to-addresses=${target} to-ports=${targetPort} comment="pulse-isolir-http"`);
    add('');
    add('# 4) Hanya halaman isolir + DNS yang diizinkan, sisanya diblokir');
    add('/ip/firewall/filter');
    add('remove [find comment="pulse-isolir-allow"]');
    add('remove [find comment="pulse-isolir-dns"]');
    add('remove [find comment="pulse-isolir-block"]');
    // Urutan penting: blokir dulu di paling atas, lalu sisipkan pengecualian
    // SEBELUM aturan blokir. Jangan dibalik, kalau tidak drop akan menelan semua.
    add(`add chain=forward src-address-list="${ros(listName)}" action=drop comment="pulse-isolir-block" place-before=0`);
    add(`add chain=forward src-address-list="${ros(listName)}" protocol=udp dst-port=53 action=accept comment="pulse-isolir-dns" place-before=[find comment="pulse-isolir-block"]`);
    add(`add chain=forward src-address-list="${ros(listName)}" protocol=tcp dst-address=${target} dst-port=${targetPort} action=accept comment="pulse-isolir-allow" place-before=[find comment="pulse-isolir-block"]`);
    add('');
    add(`# Selesai. Pelanggan yang pindah ke profil "${isoName}" hanya bisa membuka`);
    add('# halaman isolir sampai layanan diaktifkan kembali.');
    add('');

    return {
      script: lines.join('\n'),
      filename: `pulse-${seSlug(router.slug || router.label || router.id)}-${l2tp ? 'l2tp' : 'sstp'}.rsc`,
      isolirProfile: isoName,
      isolirProfileExists: exists,
      addressList: listName,
      kind: l2tp ? 'l2tp' : 'sstp',
      kindName,
      interfaceName: ifName,
      target,
      targetPort,
      version: info.version || '',
    };
  }

  // Skrip OpenVPN untuk RouterOS 6/7: klien ovpn-client + isolir.
  function buildOvpnScript(router, info, user) {
    const c = config();
    const target = OVPN_SERVER_IP;
    const targetPort = c.isolirPort;
    const profiles = info.profiles || [];
    const wanted = String(router.isolirProfile || '').trim();
    const forced = wanted ? (profiles.find((p) => String(p.name || '').toLowerCase() === wanted.toLowerCase()) || null) : null;
    const iso = wanted ? forced : pickIsolirProfile(profiles, router);
    const isoName = iso ? String(iso.name) : (wanted || String(process.env.ISOLIR_PROFILE || 'EXPIRE_PULSE'));
    const exists = !!iso;
    const src = sourceProfile(profiles, iso);
    const listName = String((iso && iso['address-list']) || 'ISOLIR').trim() || 'ISOLIR';
    const local = String((iso && iso['local-address']) || (src && src['local-address']) || '').trim();
    const remote = String((iso && iso['remote-address']) || (src && src['remote-address']) || '').trim();
    const rate = String((iso && iso['rate-limit']) || '16k/16k').trim() || '16k/16k';
    const lines = [];
    const add = (s) => lines.push(s);

    add('# ============================================================');
    add('# Pulse — Tunnel OpenVPN + Isolir');
    add('# by pulse app');
    add(`# Router : ${router.label || router.host} (${router.region || 'tanpa wilayah'})`);
    add(`# Versi  : ${info.version || 'tidak diketahui'}`);
    add(`# Dibuat : ${new Date().toLocaleString('id-ID')}`);
    add('# Cara   : buka WinBox > New Terminal, tempel seluruh isi file ini.');
    add('#          Skrip aman dijalankan ulang (tidak menggandakan aturan).');
    add('# ============================================================');
    add('');
    add(`# 1) Klien OpenVPN ke server Pulse (${c.endpoint}:${OVPN_PORT} TCP)`);
    add('/interface ovpn-client');
    add(':if ([:len [find name="pulse-ovpn"]] = 0) do={');
    add(`  add name="pulse-ovpn" connect-to=${c.endpoint} port=${OVPN_PORT} mode=ip user="${ros(user.username)}" password="${ros(user.password)}" auth=sha1 cipher=aes256-cbc verify-server-certificate=no add-default-route=no disabled=no comment="Pulse OpenVPN"`);
    add('} else={');
    add(`  set [find name="pulse-ovpn"] connect-to=${c.endpoint} port=${OVPN_PORT} mode=ip user="${ros(user.username)}" password="${ros(user.password)}" auth=sha1 cipher=aes256-cbc verify-server-certificate=no add-default-route=no disabled=no comment="Pulse OpenVPN"`);
    add('}');
    add('# Tunggu tunnel aktif (server tunnel ada di 10.91.0.1).');
    add(':delay 6s');
    add('');
    add(`# 2) Profil isolir "${isoName}"`);
    add('/ppp/profile');
    if (exists) {
      add('# Profil sudah ada — pastikan address-list isolir terpasang.');
      add(`set [find name="${ros(isoName)}"] address-list="${ros(listName)}"`);
    } else {
      const attrs = [`name="${ros(isoName)}"`, `rate-limit="${ros(rate)}"`, `address-list="${ros(listName)}"`, 'comment="Pulse isolir"'];
      if (local) attrs.push(`local-address=${ros(local)}`);
      if (remote) attrs.push(`remote-address="${ros(remote)}"`);
      add(`add ${attrs.join(' ')}`);
    }
    add('');
    add('# 3) Redirect HTTP pelanggan isolir ke halaman Pulse');
    add('/ip/firewall/nat');
    add('remove [find comment="pulse-isolir-http"]');
    add(`add chain=dstnat src-address-list="${ros(listName)}" protocol=tcp dst-port=80 action=dst-nat to-addresses=${target} to-ports=${targetPort} comment="pulse-isolir-http"`);
    add('');
    add('# 4) Hanya halaman isolir + DNS yang diizinkan, sisanya diblokir');
    add('/ip/firewall/filter');
    add('remove [find comment="pulse-isolir-allow"]');
    add('remove [find comment="pulse-isolir-dns"]');
    add('remove [find comment="pulse-isolir-block"]');
    add(`add chain=forward src-address-list="${ros(listName)}" action=drop comment="pulse-isolir-block" place-before=0`);
    add(`add chain=forward src-address-list="${ros(listName)}" protocol=udp dst-port=53 action=accept comment="pulse-isolir-dns" place-before=[find comment="pulse-isolir-block"]`);
    add(`add chain=forward src-address-list="${ros(listName)}" protocol=tcp dst-address=${target} dst-port=${targetPort} action=accept comment="pulse-isolir-allow" place-before=[find comment="pulse-isolir-block"]`);
    add('');
    add(`# Selesai. Pelanggan yang pindah ke profil "${isoName}" hanya bisa membuka`);
    add('# halaman isolir sampai layanan diaktifkan kembali.');
    add('');

    return {
      script: lines.join('\n'),
      filename: `pulse-${seSlug(router.slug || router.label || router.id)}-openvpn.rsc`,
      isolirProfile: isoName,
      isolirProfileExists: exists,
      addressList: listName,
      kind: 'openvpn',
      kindName: 'OpenVPN',
      interfaceName: 'pulse-ovpn',
      target,
      targetPort,
      version: info.version || '',
    };
  }


  async function routerInfo(router) {
    const conn = await connectWithCreds({ host: router.host, user: router.user, password: router.password || '', port: router.port, ssl: !!router.ssl });
    try {
      const [res, prof] = await Promise.all([
        rosWrite(conn, '/system/resource/print', ['=.proplist=version,board-name'], 15000).catch(() => []),
        rosWrite(conn, '/ppp/profile/print', [], 20000).catch(() => []),
      ]);
      return {
        version: res[0] ? String(res[0].version || '') : '',
        major: majorOf(res[0] && res[0].version),
        board: res[0] ? String(res[0]['board-name'] || '') : '',
        profiles: Array.isArray(prof) ? prof : [],
      };
    } finally { safeClose(conn); }
  }

  // ---------------------------------------------------------------- routes

  app.get('/api/vpn/status', async (req, res) => {
    try { res.json({ ok: true, data: await serverStatus(), config: config() }); }
    catch (e) { fail(res, e, 500); }
  });

  app.post('/api/vpn/server', async (req, res) => {
    if (!isGlobalAdmin(req)) return fail(res, 'Hanya admin semua wilayah yang bisa menyiapkan VPN server.', 403);
    try {
      const st = await ensureServer();
      audit(req, 'Siapkan VPN server', `WireGuard ${WG_IF} ${st.endpoint}:${st.port}`);
      res.json({ ok: true, data: st, config: config() });
    } catch (e) { fail(res, e, 500); }
  });

  app.put('/api/vpn/config', async (req, res) => {
    if (!isGlobalAdmin(req)) return fail(res, 'Hanya admin semua wilayah yang bisa mengubah konfigurasi VPN.', 403);
    try {
      const b = req.body || {};
      const cur = config();
      const endpoint = String(b.endpoint == null ? cur.endpoint : b.endpoint).trim();
      const port = parseInt(b.port == null ? cur.port : b.port, 10);
      const isolirPort = parseInt(b.isolirPort == null ? cur.isolirPort : b.isolirPort, 10);
      if (!/^[a-zA-Z0-9._-]+$/.test(endpoint)) return fail(res, 'Endpoint harus berupa IP atau nama domain tanpa http://.');
      if (!Number.isFinite(port) || port < 1 || port > 65535) return fail(res, 'Port VPN tidak valid.');
      if (!Number.isFinite(isolirPort) || isolirPort < 1 || isolirPort > 65535) return fail(res, 'Port halaman isolir tidak valid.');
      saveConfig({ endpoint, port, isolirPort });
      // Port WireGuard berubah -> tulis ulang konfigurasi server & terapkan.
      if (wgOnHost()) {
        const conf = readConf();
        if (conf) {
          const priv = parsePrivateKey(conf);
          if (priv) writeServerConfig(priv);
          await ensureServer();
        }
      } else {
        const d = await agentVpnStatus();
        if (d && d.wireguard && d.wireguard.publicKey) await ensureServer();
      }
      audit(req, 'Ubah konfigurasi VPN', `${endpoint}:${port}, isolir ${isolirPort}`);
      res.json({ ok: true, data: await serverStatus(), config: config() });
    } catch (e) { fail(res, e, 500); }
  });

  app.get('/api/vpn/routers', async (req, res) => {
    try {
      const conf = config();
      const dump = await wgDumpAny();
      const peers = readPeers();
      const seMap = seUsers();
      const ovpnMap = ovpnUsers();
      const routers = visibleRouters(req, { includeDisabled: true });
      const data = routers.map((r) => {
        const p = peers.find((x) => x.routerId === r.id);
        const st = p ? peerStatus(p, dump) : null;
        const se = seMap[r.id];
        const ov = ovpnMap[r.id];
        return {
          id: r.id, label: r.label, region: r.region || '', host: r.host, enabled: r.enabled !== false,
          isolirProfile: r.isolirProfile || '',
          vpn: st, configured: !!p,
          softether: se ? { configured: true, username: se.username, createdAt: se.createdAt || '' } : { configured: false },
          openvpn: ov ? { configured: true, username: ov.username, createdAt: ov.createdAt || '' } : { configured: false },
          version: p && p.version || '', wireguardSupported: p ? p.wireguardSupported !== false : null,
          isolirInfo: p ? { profile: p.isolirProfile || '', version: p.version || '', generatedAt: p.generatedAt || '' } : null,
          endpoint: `${conf.endpoint}:${conf.port}`,
        };
      });
      res.json({ ok: true, data, server: await serverStatus(), openvpnServer: await ovpnStatus(), config: conf });
    } catch (e) { fail(res, e, 500); }
  });

  app.post('/api/vpn/routers/:id', async (req, res) => {
    try {
      const router = visibleRouters(req, { includeDisabled: true }).find((r) => r.id === req.params.id);
      if (!canManageRouter(req, router)) return fail(res, 'Router tidak ditemukan atau di luar akses akun Anda.', 404);
      const st = await ensureServer();
      if (!st.active) throw new Error('VPN server belum aktif. Tekan "Siapkan VPN Server" terlebih dahulu.');
      const reset = !!(req.body && req.body.reset);
      let peers = readPeers();
      let peer = peers.find((p) => p.routerId === router.id);
      if (peer && reset) {
        peers = peers.filter((p) => p.routerId !== router.id);
        savePeers(peers);
        peer = null;
      }
      if (!peer) {
        let privateKey, publicKey;
        if (wgOnHost()) {
          privateKey = run('wg', ['genkey']);
          publicKey = run('wg', ['pubkey'], { input: privateKey + '\n' });
        } else {
          const kg = await hostAgent('POST', '/vpn/wireguard/keygen', {});
          if (!kg || !kg.ok || !kg.data || !kg.data.privateKey) throw new Error((kg && kg.error) || 'Gagal membuat kunci WireGuard di server.');
          privateKey = String(kg.data.privateKey).trim();
          publicKey = String(kg.data.publicKey || '').trim();
        }
        peer = {
          routerId: router.id, routerLabel: router.label, region: router.region || '',
          address: allocateAddress(peers), privateKey, publicKey,
          createdAt: nowIso(),
        };
        peers.push(peer);
        savePeers(peers);
      }
      // Sinkronkan peer ke host agent dulu: alamat dialokasikan global oleh
      // registry (bisa berbeda dari perkiraan lokal bila tenant lain sudah memakai).
      await applyPeers();
      peer = readPeers().find((p) => p.routerId === router.id) || peer;
      const info = await routerInfo(router);
      const serverKey = await getServerPublicKey();
      if (!serverKey) throw new Error('Public key VPN server tidak ditemukan. Jalankan ulang "Siapkan VPN Server".');
      const built = buildScript(router, Object.assign({}, info, { serverPublicKey: serverKey }), peer);
      // Simpan info terakhir agar daftar router tidak perlu konek ulang ke router.
      peers = readPeers().map((p) => p.routerId === router.id ? Object.assign(p, {
        routerLabel: router.label, region: router.region || '',
        version: built.version, wireguardSupported: built.wireguardSupported,
        isolirProfile: built.isolirProfile, generatedAt: nowIso(),
      }) : p);
      savePeers(peers);
      await applyPeers();
      audit(req, 'Buat skrip VPN/Isolir', `${router.label} (${built.wireguardSupported ? 'WireGuard' : 'URL publik'})`);
      res.json({ ok: true, data: { router: { id: router.id, label: router.label, region: router.region || '' }, server: st, ...built, peer: { address: peer.address, publicKey: peer.publicKey, createdAt: peer.createdAt } } });
    } catch (e) { fail(res, e, 500); }
  });

  app.get('/api/vpn/routers/:id/script', async (req, res) => {
    try {
      const router = visibleRouters(req, { includeDisabled: true }).find((r) => r.id === req.params.id);
      if (!canManageRouter(req, router)) return fail(res, 'Router tidak ditemukan atau di luar akses akun Anda.', 404);
      const peer = readPeers().find((p) => p.routerId === router.id);
      if (!peer) return fail(res, 'Belum ada konfigurasi VPN untuk router ini. Tekan "Buat / Perbarui VPN" dulu.', 404);
      const info = await routerInfo(router);
      const built = buildScript(router, Object.assign({}, info, { serverPublicKey: await getServerPublicKey() }), peer);
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${built.filename}"`);
      res.send(built.script);
    } catch (e) { fail(res, e, 500); }
  });

  app.post('/api/vpn/routers/:id/check', async (req, res) => {
    try {
      const router = visibleRouters(req, { includeDisabled: true }).find((r) => r.id === req.params.id);
      if (!canManageRouter(req, router)) return fail(res, 'Router tidak ditemukan atau di luar akses akun Anda.', 404);
      const peer = readPeers().find((p) => p.routerId === router.id);
      if (!peer) return fail(res, 'Belum ada konfigurasi VPN untuk router ini.', 404);
      if (peer.wireguardSupported === false) {
        const c = config();
        return res.json({ ok: true, data: { ...peerStatus(peer, await wgDumpAny()), ping: null, mode: 'public-url', url: `http://${c.endpoint}:${c.isolirPort}/` } });
      }
      const dump = await wgDumpAny();
      const st = peerStatus(peer, dump);
      let ping = null;
      if (wgOnHost()) {
        const pr = spawnSync('ping', ['-c', '4', '-W', '2', peer.address], { encoding: 'utf8', timeout: 15000 });
        if (!pr.error) {
          const out = String(pr.stdout || '');
          const loss = /(\d+)% packet loss/.exec(out);
          const rtt = /rtt min\/avg\/max\/mdev = ([\d.]+)\/([\d.]+)\/([\d.]+)/.exec(out);
          ping = { ok: pr.status === 0, loss: loss ? Number(loss[1]) : null, min: rtt ? Number(rtt[1]) : null, avg: rtt ? Number(rtt[2]) : null, max: rtt ? Number(rtt[3]) : null };
        }
      } else {
        const pr = await hostAgent('POST', '/vpn/wireguard/ping', { address: peer.address });
        if (pr && pr.ok) ping = pr.data || null;
      }
      res.json({ ok: true, data: { ...st, ping } });
    } catch (e) { fail(res, e, 500); }
  });

  // ------------------------------------------------- SoftEther routes

  app.get('/api/vpn/softether', async (req, res) => {
    try {
      const users = seUsers();
      res.json({
        ok: true,
        data: await seStatus(),
        users: Object.keys(users).map((id) => ({ routerId: id, username: users[id].username, createdAt: users[id].createdAt || '' })),
      });
    } catch (e) { fail(res, e, 500); }
  });

  app.post('/api/vpn/softether/:id', async (req, res) => {
    try {
      const router = visibleRouters(req, { includeDisabled: true }).find((r) => r.id === req.params.id);
      if (!canManageRouter(req, router)) return fail(res, 'Router tidak ditemukan atau di luar akses akun Anda.', 404);
      const kind = String((req.body && req.body.kind) || 'sstp').toLowerCase() === 'l2tp' ? 'l2tp' : 'sstp';
      const st = await seStatus();
      if (!st.installed) throw new Error('SoftEther belum terpasang di server ini.');
      if (!st.active) throw new Error('Layanan SoftEther belum aktif. Hubungi admin server.');
      const user = await seEnsureUser(router);
      const info = await routerInfo(router);
      const built = buildSeScript(router, info, user, kind);
      audit(req, `Buat skrip ${built.kindName}`, `${router.label} (${user.username})`);
      res.json({
        ok: true,
        data: {
          router: { id: router.id, label: router.label, region: router.region || '' },
          server: st,
          ...built,
          user: { username: user.username },
        },
      });
    } catch (e) { fail(res, e, 500); }
  });

  app.get('/api/vpn/softether/:id/script', async (req, res) => {
    try {
      const router = visibleRouters(req, { includeDisabled: true }).find((r) => r.id === req.params.id);
      if (!canManageRouter(req, router)) return fail(res, 'Router tidak ditemukan atau di luar akses akun Anda.', 404);
      const user = seUsers()[router.id];
      if (!user) return fail(res, 'Belum ada akun SoftEther untuk router ini. Tekan SSTP atau L2TP dulu.', 404);
      const kind = String(req.query.kind || 'sstp').toLowerCase() === 'l2tp' ? 'l2tp' : 'sstp';
      const info = await routerInfo(router);
      const built = buildSeScript(router, info, user, kind);
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${built.filename}"`);
      res.send(built.script);
    } catch (e) { fail(res, e, 500); }
  });

  app.delete('/api/vpn/softether/:id', async (req, res) => {
    try {
      const router = visibleRouters(req, { includeDisabled: true }).find((r) => r.id === req.params.id);
      if (!canManageRouter(req, router)) return fail(res, 'Router tidak ditemukan atau di luar akses akun Anda.', 404);
      const removed = await seDeleteUser(router.id);
      audit(req, 'Hapus akun SoftEther', router.label);
      res.json({ ok: true, removed, data: await seStatus() });
    } catch (e) { fail(res, e, 500); }
  });

  // ------------------------------------------------- OpenVPN routes

  app.get('/api/vpn/openvpn', async (req, res) => {
    try {
      const users = ovpnUsers();
      res.json({
        ok: true,
        data: await ovpnStatus(),
        users: Object.keys(users).map((id) => ({ routerId: id, username: users[id].username, createdAt: users[id].createdAt || '' })),
      });
    } catch (e) { fail(res, e, 500); }
  });

  app.post('/api/vpn/openvpn/:id', async (req, res) => {
    try {
      const router = visibleRouters(req, { includeDisabled: true }).find((r) => r.id === req.params.id);
      if (!canManageRouter(req, router)) return fail(res, 'Router tidak ditemukan atau di luar akses akun Anda.', 404);
      const st = await ovpnStatus();
      if (!st.installed) throw new Error('OpenVPN belum terpasang di server ini.');
      if (!st.active) throw new Error('Layanan OpenVPN belum aktif. Hubungi admin server.');
      const user = await ovpnEnsureUser(router);
      const info = await routerInfo(router);
      const built = buildOvpnScript(router, info, user);
      audit(req, 'Buat skrip OpenVPN', `${router.label} (${user.username})`);
      res.json({
        ok: true,
        data: {
          router: { id: router.id, label: router.label, region: router.region || '' },
          server: st,
          ...built,
          user: { username: user.username },
        },
      });
    } catch (e) { fail(res, e, 500); }
  });

  app.get('/api/vpn/openvpn/:id/script', async (req, res) => {
    try {
      const router = visibleRouters(req, { includeDisabled: true }).find((r) => r.id === req.params.id);
      if (!canManageRouter(req, router)) return fail(res, 'Router tidak ditemukan atau di luar akses akun Anda.', 404);
      const user = ovpnUsers()[router.id];
      if (!user) return fail(res, 'Belum ada akun OpenVPN untuk router ini. Tekan tombol OpenVPN dulu.', 404);
      const info = await routerInfo(router);
      const built = buildOvpnScript(router, info, user);
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${built.filename}"`);
      res.send(built.script);
    } catch (e) { fail(res, e, 500); }
  });

  app.delete('/api/vpn/openvpn/:id', async (req, res) => {
    try {
      const router = visibleRouters(req, { includeDisabled: true }).find((r) => r.id === req.params.id);
      if (!canManageRouter(req, router)) return fail(res, 'Router tidak ditemukan atau di luar akses akun Anda.', 404);
      const removed = await ovpnDeleteUser(router.id);
      audit(req, 'Hapus akun OpenVPN', router.label);
      res.json({ ok: true, removed, data: await ovpnStatus() });
    } catch (e) { fail(res, e, 500); }
  });

  app.delete('/api/vpn/routers/:id', async (req, res) => {
    try {
      const router = visibleRouters(req, { includeDisabled: true }).find((r) => r.id === req.params.id);
      if (!canManageRouter(req, router)) return fail(res, 'Router tidak ditemukan atau di luar akses akun Anda.', 404);
      const before = readPeers();
      const peers = before.filter((p) => p.routerId !== router.id);
      savePeers(peers);
      await applyPeers();
      audit(req, 'Hapus VPN router', router.label);
      res.json({ ok: true, removed: before.length - peers.length, data: await serverStatus() });
    } catch (e) { fail(res, e, 500); }
  });

  // Dipakai server.js saat router dihapus agar peer tidak tertinggal.
  async function removeRouter(routerId) {
    try {
      let changed = false;
      const peers = readPeers();
      const next = peers.filter((p) => p.routerId !== routerId);
      if (next.length !== peers.length) {
        savePeers(next);
        await applyPeers();
        changed = true;
      }
      try { if (await seDeleteUser(routerId)) changed = true; } catch (e) { /* abaikan */ }
      try { if (await ovpnDeleteUser(routerId)) changed = true; } catch (e) { /* abaikan */ }
      return changed;
    } catch (e) { return false; }
  }
  app.locals.pulseVpn = { removeRouter, serverStatus, ensureServer };
};
