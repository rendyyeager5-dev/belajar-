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
  const NAS_FILE = 'nas.json';
  const OVPN_DIR = '/etc/openvpn/pulse';
  const OVPN_USERS_TXT = path.join(OVPN_DIR, 'users.txt');
  const OVPN_CCD_DIR = path.join(OVPN_DIR, 'ccd');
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
        signal: AbortSignal.timeout(6000),
      });
      let d;
      try { d = await r.json(); } catch (e) { d = { ok: false, error: 'Balasan host agent tidak valid.' }; }
      return (d && typeof d === 'object') ? d : { ok: false, error: 'Balasan host agent tidak valid.' };
    } catch (e) {
      return { ok: false, error: 'Host agent tidak bisa dihubungi (layanan VPN host tidak tersedia).' };
    }
  }
  let agentStatusCache = { at: 0, data: null };
  async function agentVpnStatus(force) {
    if (!force && agentStatusCache.data && Date.now() - agentStatusCache.at < 2000) return agentStatusCache.data;
    const d = await hostAgent('GET', '/vpn/status');
    const data = (d && d.ok && d.data) ? d.data : null;
    if (data) agentStatusCache = { at: Date.now(), data };
    return data;
  }
  function localOvpnSessions() {
    try {
      const raw = fs.readFileSync('/etc/openvpn/pulse/status.log', 'utf8');
      const out = [];
      for (const line of raw.split(/\r?\n/)) {
        if (/^ROUTING TABLE/i.test(line)) break;
        const m = /^([^,]+),([^,]+),(\d+),(\d+),(.+)$/.exec(line.trim());
        if (!m) continue;
        const commonName = m[1].trim();
        if (!commonName || /^common name$/i.test(commonName) || commonName === 'UNDEF') continue;
        out.push({ commonName, realAddress: m[2].trim(), bytesReceived: Number(m[3]) || 0, bytesSent: Number(m[4]) || 0, connectedSince: m[5].trim() });
      }
      return out;
    } catch (e) { return []; }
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

  // --------------------------------------------------- Penyimpanan NAS
  // NAS sekarang entitas mandiri (bukan turunan router): dibuat dulu di halaman
  // NAS, akun VPN-nya diprovisi saat NAS dibuat, lalu router MikroTik memilih NAS.
  function nasRecords() {
    const d = rd(NAS_FILE, { items: [] });
    if (Array.isArray(d)) return d;
    return Array.isArray(d && d.items) ? d.items : [];
  }
  function saveNasRecords(items) { wr(NAS_FILE, { updatedAt: nowIso(), items }); }
  const nasKey = (n) => String((n && (n.accountKey || n.id)) || '');
  function getNas(id) {
    const key = String(id || '');
    if (!key) return null;
    return nasRecords().find((n) => n && n.id === key) || null;
  }
  function accountKeyForRouter(router) {
    if (router && router.nasId) {
      const n = getNas(router.nasId);
      if (n) return nasKey(n);
    }
    return router && router.id;
  }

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
      totalPeers: wg.userCount != null ? (Number(wg.userCount) || 0) : readPeers().filter((p) => p.wireguardSupported !== false).length,
      nextIp: wg.nextIp || '',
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
    const localUsers = ovpnUsers();
    let installed = ovpnInstalled();
    let active = ovpnActive();
    let userCount = Object.keys(localUsers).length;
    let nextIp = nextFreeIp(new Set(Object.values(localUsers).map((u) => u && u.address).filter(Boolean)), '10.91.0.');
    if (!installed) {
      const d = await agentVpnStatus().catch(() => null);
      const ov = (d && d.openvpn) || {};
      installed = !!ov.installed;
      active = !!ov.active;
      // Registry OpenVPN bersifat global (host): pakai jumlah akun & IP berikutnya
      // dari host agent agar dialog Tambah Perangkat tidak menampilkan IP yang bentrok.
      if (ov.userCount != null) userCount = Number(ov.userCount) || 0;
      if (ov.nextIp) nextIp = String(ov.nextIp);
    }
    return {
      installed,
      active,
      endpoint: c.endpoint,
      port: OVPN_PORT,
      protocol: 'tcp',
      network: OVPN_NET,
      serverIp: OVPN_SERVER_IP,
      userCount,
      isolirPort: c.isolirPort,
      configPath: '/etc/openvpn/pulse.conf',
      nextIp,
    };
  }
  function nextFreeIp(used, prefix) {
    for (let n = 2; n <= 254; n++) {
      const ip = `${prefix}${n}`;
      if (!used.has(ip)) return ip;
    }
    return '';
  }
  // Tulis ulang users.txt + folder CCD (fallback host panel bila host agent mati).
  // Di container tenant folder ini tidak ada, jadi kegagalan diabaikan.
  function ovpnSyncUsersFile(users) {
    try {
      fs.mkdirSync(OVPN_DIR, { recursive: true });
      const body = Object.keys(users).map((id) => `${users[id].username} ${users[id].password}`).join('\n');
      fs.writeFileSync(OVPN_USERS_TXT, body ? body + '\n' : '', { mode: 0o600 });
    } catch (e) { /* server OpenVPN hanya di host utama */ }
    try {
      fs.mkdirSync(OVPN_CCD_DIR, { recursive: true, mode: 0o700 });
      const wanted = new Set();
      for (const id of Object.keys(users)) {
        const u = users[id] || {};
        if (!/^[A-Za-z0-9_.-]{1,48}$/.test(String(u.username || ''))) continue;
        const m = /^10\.91\.0\.(\d{1,3})$/.exec(String(u.address || ''));
        const n = m ? Number(m[1]) : 0;
        if (n < 2 || n > 254) continue;
        wanted.add(u.username);
        const file = path.join(OVPN_CCD_DIR, u.username);
        const body = `ifconfig-push ${u.address} 255.255.255.0\n`;
        try { if (fs.readFileSync(file, 'utf8') === body) continue; } catch (e) { /* belum ada */ }
        fs.writeFileSync(file, body, { mode: 0o600 });
      }
      for (const f of fs.readdirSync(OVPN_CCD_DIR)) {
        if (!wanted.has(f) && /^[A-Za-z0-9_.-]{1,48}$/.test(f)) { try { fs.unlinkSync(path.join(OVPN_CCD_DIR, f)); } catch (e) { /* abaikan */ } }
      }
    } catch (e) { /* server OpenVPN hanya di host utama */ }
  }
  function ovpnOnHost() { try { return fs.existsSync(OVPN_DIR); } catch (e) { return false; } }
  async function ovpnEnsureUser(router) {
    const users = ovpnUsers();
    let u = users[router.id];
    if (!u) {
      const base = `pulse-${seSlug(router.label || router.host)}`.slice(0, 40);
      const taken = new Set(Object.keys(users).filter((id) => id !== router.id).map((id) => users[id] && users[id].username));
      let username = base || 'pulse-router';
      if (taken.has(username)) {
        const suffix = String(router.id || '').replace(/[^a-zA-Z0-9]/g, '').slice(0, 6) || crypto.randomBytes(3).toString('hex');
        username = `${base.slice(0, 32)}-${suffix}`.slice(0, 48);
      }
      u = {
        username,
        password: crypto.randomBytes(12).toString('base64url').replace(/[^A-Za-z0-9]/g, '').slice(0, 20) || crypto.randomBytes(10).toString('hex'),
        createdAt: nowIso(),
      };
    }
    // Host agent mengalokasikan IP tunnel tetap (10.91.0.2-254), menulis store,
    // users.txt, dan CCD ifconfig-push. Juga dipakai panel utama di host.
    const d = await hostAgent('POST', '/vpn/openvpn/user', {
      action: 'upsert', routerId: router.id, username: u.username, password: u.password,
    });
    if (d && d.ok) {
      const fresh = ovpnUsers();
      const cur = fresh[router.id] || u;
      if (d.data && d.data.address) cur.address = String(d.data.address);
      if (!cur.createdAt) cur.createdAt = nowIso();
      fresh[router.id] = cur;
      saveOvpnUsers(fresh);
      return cur;
    }
    if (!ovpnOnHost()) throw new Error((d && d.error) || 'Gagal menyimpan akun OpenVPN di server.');
    // Fallback: panel utama di host, host agent sedang tidak bisa dihubungi.
    if (router.id) {
      const clash = Object.keys(users).find((id) => id !== router.id && users[id] && users[id].username === u.username);
      if (clash) throw new Error(`Username OpenVPN "${u.username}" sudah dipakai router lain.`);
    }
    if (!/^10\.91\.0\.(\d{1,3})$/.test(String(u.address || ''))) {
      const used = new Set(Object.keys(users).filter((id) => id !== router.id).map((id) => users[id] && users[id].address).filter(Boolean));
      for (let n = 2; n <= 254; n++) { const ip = `10.91.0.${n}`; if (!used.has(ip)) { u.address = ip; break; } }
      if (!u.address) throw new Error('Alamat IP OpenVPN penuh (10.91.0.2-10.91.0.254).');
    }
    users[router.id] = u;
    saveOvpnUsers(users);
    ovpnSyncUsersFile(users);
    return u;
  }
  async function ovpnDeleteUser(routerId) {
    const users = ovpnUsers();
    const u = users[routerId];
    if (!u) return false;
    const d = await hostAgent('POST', '/vpn/openvpn/user', { action: 'delete', routerId });
    if (d && d.ok) {
      const fresh = ovpnUsers();
      delete fresh[routerId];
      saveOvpnUsers(fresh);
      return true;
    }
    if (!ovpnOnHost()) throw new Error((d && d.error) || 'Gagal menghapus akun OpenVPN di server.');
    delete users[routerId];
    saveOvpnUsers(users);
    ovpnSyncUsersFile(users);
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
      // Semua perintah satu baris + path lengkap agar aman ditempel di terminal RouterOS.
      add(`:local wgIf [/interface wireguard find name="pulse-wg"]; :if ([:len $wgIf] = 0) do={/interface wireguard add name="pulse-wg" listen-port=${c.port} private-key="${ros(peer.privateKey)}" comment="Pulse VPN"} else={/interface wireguard set $wgIf listen-port=${c.port} private-key="${ros(peer.privateKey)}" comment="Pulse VPN"}`);
      add(`:local wgAddr [/ip address find address="${peer.address}/24" interface="pulse-wg"]; :if ([:len $wgAddr] = 0) do={/ip address add address="${peer.address}/24" interface="pulse-wg" comment="Pulse VPN"}`);
      add(`:local wgPeer [/interface wireguard peers find comment="pulse-server"]; :if ([:len $wgPeer] = 0) do={/interface wireguard peers add interface="pulse-wg" public-key="${ros(info.serverPublicKey)}" endpoint-address=${c.endpoint} endpoint-port=${c.port} allowed-address=${WG_NET} persistent-keepalive=25s comment="pulse-server"} else={/interface wireguard peers set $wgPeer interface="pulse-wg" public-key="${ros(info.serverPublicKey)}" endpoint-address=${c.endpoint} endpoint-port=${c.port} allowed-address=${WG_NET} persistent-keepalive=25s}`);
      add(`:if ([:len [/ip firewall filter find comment="pulse-wg-allow"]] = 0) do={/ip firewall filter add chain=input protocol=udp dst-port=${c.port} action=accept comment="pulse-wg-allow"}`);
      add('');
    } else {
      add(`# 1) RouterOS ${info.version || '6.x'} belum mendukung WireGuard.`);
      add(`#    Halaman isolir diakses langsung lewat IP publik ${c.endpoint}:${targetPort}.`);
      add(`#    Pertimbangkan upgrade ke RouterOS 7 agar bisa memakai VPN.`);
      add('');
    }

    add(`# 2) Profil isolir "${isoName}"`);
    {
      const attrs = [`name="${ros(isoName)}"`, `rate-limit="${ros(rate)}"`, `address-list="${ros(listName)}"`, 'comment="Pulse isolir"'];
      if (local) attrs.push(`local-address=${ros(local)}`);
      if (remote) attrs.push(`remote-address="${ros(remote)}"`);
      add(`:local isoProf [/ppp profile find name="${ros(isoName)}"]; :if ([:len $isoProf] = 0) do={/ppp profile add ${attrs.join(' ')}} else={/ppp profile set $isoProf address-list="${ros(listName)}"}`);
    }
    add('');

    add('# 3) Redirect HTTP pelanggan isolir ke halaman Pulse');
    add(`/ip firewall nat remove [/ip firewall nat find comment="pulse-isolir-http"]`);
    add(`/ip firewall nat add chain=dstnat src-address-list="${ros(listName)}" protocol=tcp dst-port=80 action=dst-nat to-addresses=${target} to-ports=${targetPort} comment="pulse-isolir-http"`);
    add('');

    add('# 4) Hanya halaman isolir + DNS yang diizinkan, sisanya diblokir');
    add(`/ip firewall filter remove [/ip firewall filter find comment="pulse-isolir-allow"]`);
    add(`/ip firewall filter remove [/ip firewall filter find comment="pulse-isolir-dns"]`);
    add(`/ip firewall filter remove [/ip firewall filter find comment="pulse-isolir-block"]`);
    // Aturan allow dipasang lebih dulu, blokir terakhir, tanpa place-before.
    add(`/ip firewall filter add chain=forward src-address-list="${ros(listName)}" protocol=udp dst-port=53 action=accept comment="pulse-isolir-dns"`);
    add(`/ip firewall filter add chain=forward src-address-list="${ros(listName)}" protocol=tcp dst-address=${target} dst-port=${targetPort} action=accept comment="pulse-isolir-allow"`);
    add(`/ip firewall filter add chain=forward src-address-list="${ros(listName)}" action=drop comment="pulse-isolir-block"`);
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
    if (l2tp) {
      add(`:local vpnIf [/interface l2tp-client find name="pulse-l2tp"]; :if ([:len $vpnIf] = 0) do={/interface l2tp-client add name="pulse-l2tp" connect-to=${c.endpoint} user="${ros(user.username)}" password="${ros(user.password)}" use-ipsec=yes ipsec-secret="${ros(cfg.l2tpPsk || '')}" disabled=no comment="Pulse L2TP"} else={/interface l2tp-client set $vpnIf connect-to=${c.endpoint} user="${ros(user.username)}" password="${ros(user.password)}" use-ipsec=yes ipsec-secret="${ros(cfg.l2tpPsk || '')}" disabled=no comment="Pulse L2TP"}`);
    } else {
      add(`:local vpnIf [/interface sstp-client find name="pulse-sstp"]; :if ([:len $vpnIf] = 0) do={/interface sstp-client add name="pulse-sstp" connect-to=${c.endpoint} user="${ros(user.username)}" password="${ros(user.password)}" disabled=no comment="Pulse SSTP"} else={/interface sstp-client set $vpnIf connect-to=${c.endpoint} user="${ros(user.username)}" password="${ros(user.password)}" disabled=no comment="Pulse SSTP"}`);
    }
    add('# Tunggu tunnel mendapat IP dari DHCP 10.90.0.0/24.');
    add(':delay 5s');
    add('');
    add(`# 2) Profil isolir "${isoName}"`);
    {
      const attrs = [`name="${ros(isoName)}"`, `rate-limit="${ros(rate)}"`, `address-list="${ros(listName)}"`, 'comment="Pulse isolir"'];
      if (local) attrs.push(`local-address=${ros(local)}`);
      if (remote) attrs.push(`remote-address="${ros(remote)}"`);
      add(`:local isoProf [/ppp profile find name="${ros(isoName)}"]; :if ([:len $isoProf] = 0) do={/ppp profile add ${attrs.join(' ')}} else={/ppp profile set $isoProf address-list="${ros(listName)}"}`);
    }
    add('');
    add('# 3) Redirect HTTP pelanggan isolir ke halaman Pulse');
    add(`/ip firewall nat remove [/ip firewall nat find comment="pulse-isolir-http"]`);
    add(`/ip firewall nat add chain=dstnat src-address-list="${ros(listName)}" protocol=tcp dst-port=80 action=dst-nat to-addresses=${target} to-ports=${targetPort} comment="pulse-isolir-http"`);
    add('');
    add('# 4) Hanya halaman isolir + DNS yang diizinkan, sisanya diblokir');
    add(`/ip firewall filter remove [/ip firewall filter find comment="pulse-isolir-allow"]`);
    add(`/ip firewall filter remove [/ip firewall filter find comment="pulse-isolir-dns"]`);
    add(`/ip firewall filter remove [/ip firewall filter find comment="pulse-isolir-block"]`);
    add(`/ip firewall filter add chain=forward src-address-list="${ros(listName)}" protocol=udp dst-port=53 action=accept comment="pulse-isolir-dns"`);
    add(`/ip firewall filter add chain=forward src-address-list="${ros(listName)}" protocol=tcp dst-address=${target} dst-port=${targetPort} action=accept comment="pulse-isolir-allow"`);
    add(`/ip firewall filter add chain=forward src-address-list="${ros(listName)}" action=drop comment="pulse-isolir-block"`);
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
    // Satu baris per perintah + path lengkap (kompatibel RouterOS 6 & 7).
    // verify-server-certificate tidak dipakai agar kompatibel dengan ROS 6 lama.
    add(`:local vpnIf [/interface ovpn-client find name="pulse-ovpn"]; :if ([:len $vpnIf] = 0) do={/interface ovpn-client add name="pulse-ovpn" connect-to=${c.endpoint} port=${OVPN_PORT} mode=ip user="${ros(user.username)}" password="${ros(user.password)}" auth=sha1 cipher=aes256-cbc add-default-route=no disabled=no comment="Pulse OpenVPN"} else={/interface ovpn-client set $vpnIf connect-to=${c.endpoint} port=${OVPN_PORT} mode=ip user="${ros(user.username)}" password="${ros(user.password)}" auth=sha1 cipher=aes256-cbc add-default-route=no disabled=no comment="Pulse OpenVPN"}`);
    add('# Tunggu tunnel aktif (server tunnel ada di 10.91.0.1).');
    add(':delay 6s');
    add('');
    add(`# 2) Profil isolir "${isoName}"`);
    {
      const attrs = [`name="${ros(isoName)}"`, `rate-limit="${ros(rate)}"`, `address-list="${ros(listName)}"`, 'comment="Pulse isolir"'];
      if (local) attrs.push(`local-address=${ros(local)}`);
      if (remote) attrs.push(`remote-address="${ros(remote)}"`);
      add(`:local isoProf [/ppp profile find name="${ros(isoName)}"]; :if ([:len $isoProf] = 0) do={/ppp profile add ${attrs.join(' ')}} else={/ppp profile set $isoProf address-list="${ros(listName)}"}`);
    }
    add('');
    add('# 3) Redirect HTTP pelanggan isolir ke halaman Pulse');
    add(`/ip firewall nat remove [/ip firewall nat find comment="pulse-isolir-http"]`);
    add(`/ip firewall nat add chain=dstnat src-address-list="${ros(listName)}" protocol=tcp dst-port=80 action=dst-nat to-addresses=${target} to-ports=${targetPort} comment="pulse-isolir-http"`);
    add('');
    add('# 4) Hanya halaman isolir + DNS yang diizinkan, sisanya diblokir');
    add(`/ip firewall filter remove [/ip firewall filter find comment="pulse-isolir-allow"]`);
    add(`/ip firewall filter remove [/ip firewall filter find comment="pulse-isolir-dns"]`);
    add(`/ip firewall filter remove [/ip firewall filter find comment="pulse-isolir-block"]`);
    add(`/ip firewall filter add chain=forward src-address-list="${ros(listName)}" protocol=udp dst-port=53 action=accept comment="pulse-isolir-dns"`);
    add(`/ip firewall filter add chain=forward src-address-list="${ros(listName)}" protocol=tcp dst-address=${target} dst-port=${targetPort} action=accept comment="pulse-isolir-allow"`);
    add(`/ip firewall filter add chain=forward src-address-list="${ros(listName)}" action=drop comment="pulse-isolir-block"`);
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

  // --------------------------------------------------- Daftar NAS VPN
  // NAS = entitas mandiri yang menyimpan akun VPN (default OpenVPN) + wilayah.
  // Router MikroTik baru memilih salah satu NAS saat dibuat.
  async function nasList(req) {
    const c = config();
    // Satu panggilan status ke host-agent (di-cache singkat) agar tambah/muat NAS cepat.
    const ag = await agentVpnStatus();
    let ovSt, wgSt, seSt, dump;
    if (ag) {
      ovSt = ag.openvpn || {};
      wgSt = ag.wireguard || null;
      seSt = ag.softether || null;
      dump = normalizeAgentDump(ag.wireguard && ag.wireguard.dump);
    } else {
      [ovSt, wgSt, seSt, dump] = await Promise.all([
        ovpnStatus().catch(() => ({})),
        serverStatus().catch(() => null),
        seStatus().catch(() => null),
        wgDumpAny().catch(() => null),
      ]);
    }
    const ovOnline = new Set(((ag && ag.openvpn && ag.openvpn.sessions) || localOvpnSessions()).map((s) => String(s.commonName || '').toLowerCase()).filter(Boolean));
    const seOnline = new Set(((ag && ag.softether && ag.softether.sessions) || []).map((s) => String(s.username || '').toLowerCase()).filter(Boolean));
    const peers = readPeers();
    const routers = typeof loadRouters === 'function' ? loadRouters() : [];
    const items = nasRecords().filter((n) => n && (!req || !req.user || regionAllowed(req.user, n.region)));
    return items.map((n) => {
      const key = nasKey(n);
      const proto = String(n.protocol || 'openvpn').toLowerCase();
      const peer = proto === 'wireguard' ? peers.find((p) => p.routerId === key) : null;
      const linked = routers.filter((r) => r.nasId === n.id || (n.legacyRouterId && r.id === n.legacyRouterId));
      const active = proto === 'wireguard' ? !!(wgSt && wgSt.active)
        : (proto === 'softether' ? !!(seSt && seSt.active) : !!ovSt.active);
      const uname = String(n.username || '').toLowerCase();
      // Online = tunnel VPN benar-benar terhubung (sesi OpenVPN/SoftEther aktif atau handshake WireGuard).
      const online = proto === 'wireguard'
        ? !!(peer && dump && peerStatus(peer, dump).online)
        : (proto === 'softether' ? !!(uname && seOnline.has(uname)) : !!(uname && ovOnline.has(uname)));
      return {
        ...n,
        id: n.id,
        name: n.name || n.id,
        description: n.description || '',
        connectionMode: 'vpn',
        region: n.region || '',
        protocol: proto,
        kind: n.kind || proto,
        type: n.type || (proto === 'wireguard' ? 'WireGuard' : (proto === 'softether' ? 'SoftEther' : 'OpenVPN')),
        serverIp: n.serverIp || c.endpoint,
        endpoint: c.endpoint,
        port: n.port || (proto === 'wireguard' ? c.port : (proto === 'openvpn' ? OVPN_PORT : 443)),
        tunnelIp: n.tunnelIp || (proto === 'wireguard' ? WG_SERVER_IP : (proto === 'softether' ? SE_SERVER_IP : OVPN_SERVER_IP)),
        network: n.network || (proto === 'wireguard' ? WG_NET : (proto === 'softether' ? SE_NET : OVPN_NET)),
        address: (peer && peer.address) || n.address || '',
        username: n.username || '',
        secret: (peer && peer.privateKey) || n.secret || '',
        publicKey: (peer && peer.publicKey) || n.publicKey || '',
        active,
        online,
        serviceActive: active,
        linkedRouters: linked.map((r) => ({ id: r.id, label: r.label, host: r.host || '', region: r.region || '', enabled: r.enabled !== false })),
        routerId: linked.length ? linked[0].id : null,
        createdAt: n.createdAt || '',
        updatedAt: n.updatedAt || '',
      };
    });
  }

  // Provisi / pastikan akun VPN milik NAS (OpenVPN default; WireGuard/SoftEther utk migrasi).
  async function provisionNasAccount(nas, protocol) {
    const proto = String(protocol || nas.protocol || 'openvpn').toLowerCase();
    const key = nas.accountKey || nas.id;
    nas.protocol = proto === 'wireguard' ? 'wireguard' : (proto === 'softether' ? 'softether' : 'openvpn');
    nas.accountKey = key;
    const c = config();
    if (nas.protocol === 'openvpn') {
      const st = await ovpnStatus();
      if (!st.installed) throw new Error('OpenVPN belum terpasang di server ini.');
      if (!st.active) throw new Error('Layanan OpenVPN belum aktif. Hubungi admin server.');
      const user = await ovpnEnsureUser({ id: key, label: nas.name || 'NAS', host: '' });
      Object.assign(nas, {
        kind: 'openvpn', type: 'OpenVPN', protocol: 'openvpn',
        serverIp: c.endpoint, port: OVPN_PORT, tunnelIp: OVPN_SERVER_IP, network: OVPN_NET,
        username: user.username || '', secret: user.password || '', address: user.address || '',
      });
      return nas;
    }
    if (nas.protocol === 'wireguard') {
      const st = await ensureServer();
      if (!st.active) throw new Error('VPN server WireGuard belum aktif. Siapkan VPN server terlebih dahulu.');
      let peers = readPeers();
      let peer = peers.find((p) => p.routerId === key);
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
          routerId: key, routerLabel: nas.name || 'NAS', region: nas.region || '',
          address: allocateAddress(peers), privateKey, publicKey, createdAt: nowIso(),
        };
        peers.push(peer);
        savePeers(peers);
      }
      await applyPeers();
      peer = readPeers().find((p) => p.routerId === key) || peer;
      const slug = String(nas.name || 'nas').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
      Object.assign(nas, {
        kind: 'wireguard', type: 'WireGuard', protocol: 'wireguard',
        serverIp: c.endpoint, port: c.port, tunnelIp: WG_SERVER_IP, network: WG_NET,
        username: 'peer-' + (slug || 'nas'), address: peer.address || '',
        secret: peer.privateKey || '', publicKey: peer.publicKey || '',
      });
      return nas;
    }
    if (nas.protocol === 'softether') {
      const st = await seStatus();
      if (!st.installed) throw new Error('SoftEther belum terpasang di server ini.');
      if (!st.active) throw new Error('Layanan SoftEther belum aktif. Hubungi admin server.');
      const user = await seEnsureUser({ id: key, label: nas.name || 'NAS', host: '' });
      Object.assign(nas, {
        kind: 'softether', type: 'SoftEther', protocol: 'softether',
        serverIp: c.endpoint, port: 443, tunnelIp: SE_SERVER_IP, network: SE_NET,
        username: user.username || '', secret: user.password || '', address: '',
      });
      return nas;
    }
    throw new Error('Protokol NAS tidak dikenal.');
  }

  // Bangun skrip .rsc untuk NAS (pakai router terkait bila ada, atau data NAS saja).
  async function scriptForNas(nas, version) {
    const proto = String(nas.protocol || 'openvpn').toLowerCase();
    const key = nasKey(nas);
    const routers = typeof loadRouters === 'function' ? loadRouters() : [];
    const linked = routers.find((r) => r.nasId === nas.id)
      || (nas.legacyRouterId ? routers.find((r) => r.id === nas.legacyRouterId) : null);
    const base = linked || { label: nas.name || 'NAS', region: nas.region || '', host: nas.address || '', isolirProfile: '' };
    const rctx = { ...base, id: key, label: base.label || nas.name || 'NAS' };
    const vq = String(version || '') === '6' ? 6 : (String(version || '') === '7' ? 7 : 0);
    const infoFor = () => ({ version: vq ? vq + '.x' : '', major: vq, board: '', profiles: [] });
    if (proto === 'openvpn') {
      const ov = ovpnUsers()[key];
      if (!ov) return null;
      return Object.assign(buildOvpnScript(rctx, infoFor(), ov), { vpnType: 'openvpn', address: ov.address || '' });
    }
    if (proto === 'wireguard') {
      const peer = readPeers().find((p) => p.routerId === key);
      if (!peer) return null;
      const serverKey = await getServerPublicKey();
      if (!serverKey) throw new Error('Public key VPN server tidak ditemukan.');
      return Object.assign(buildScript(rctx, Object.assign(infoFor(), { serverPublicKey: serverKey }), peer), { vpnType: 'wireguard', address: peer.address || '' });
    }
    if (proto === 'softether') {
      const se = seUsers()[key];
      if (!se) return null;
      return Object.assign(buildSeScript(rctx, infoFor(), se, 'sstp'), { vpnType: 'softether', address: '' });
    }
    return null;
  }

  // Provision akun VPN + skrip awal untuk router baru (tanpa perlu konek ke router).
  async function provisionRouterVpn(router, kind) {
    const k = String(kind || 'openvpn').toLowerCase();
    if (k === 'openvpn' || k === 'ovpn') {
      const st = await ovpnStatus();
      if (!st.installed) throw new Error('OpenVPN belum terpasang di server ini.');
      if (!st.active) throw new Error('Layanan OpenVPN belum aktif. Hubungi admin server.');
      const user = await ovpnEnsureUser(router);
      const built = buildOvpnScript(router, { version: '', profiles: [] }, user);
      return { vpnType: 'openvpn', nasId: 'openvpn', kind: 'openvpn', kindName: 'OpenVPN', host: user.address, address: user.address, username: user.username, serverIp: OVPN_SERVER_IP, network: OVPN_NET, filename: built.filename, script: built.script };
    }
    if (k === 'wireguard' || k === 'wg') {
      const st = await ensureServer();
      if (!st.active) throw new Error('VPN server WireGuard belum aktif. Tekan "Siapkan / Perbarui VPN Server" terlebih dahulu.');
      const serverKey = await getServerPublicKey();
      if (!serverKey) throw new Error('Public key VPN server tidak ditemukan. Jalankan ulang "Siapkan VPN Server".');
      let peers = readPeers();
      let peer = peers.find((p) => p.routerId === router.id);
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
          address: allocateAddress(peers), privateKey, publicKey, createdAt: nowIso(),
        };
        peers.push(peer);
        savePeers(peers);
      }
      await applyPeers();
      peer = readPeers().find((p) => p.routerId === router.id) || peer;
      const built = buildScript(router, { version: '7.x', major: 7, board: '', profiles: [], serverPublicKey: serverKey }, peer);
      peers = readPeers().map((p) => p.routerId === router.id ? Object.assign(p, {
        routerLabel: router.label, region: router.region || '', version: built.version,
        wireguardSupported: built.wireguardSupported, isolirProfile: built.isolirProfile, generatedAt: nowIso(),
      }) : p);
      savePeers(peers);
      await applyPeers();
      return { vpnType: 'wireguard', nasId: 'wireguard', kind: 'wireguard', kindName: 'WireGuard', host: peer.address, address: peer.address, publicKey: peer.publicKey, serverIp: WG_SERVER_IP, network: WG_NET, filename: built.filename, script: built.script };
    }
    throw new Error('NAS VPN yang dipilih belum mendukung pembuatan otomatis. Pilih OpenVPN atau WireGuard.');
  }

  // Skrip untuk router yang sudah punya akun VPN (tanpa konek ke router).
  async function scriptForRouter(router, kind, version) {
    const k = String(kind || '').toLowerCase();
    const accKey = accountKeyForRouter(router);
    const ov = ovpnUsers()[accKey];
    const peer = readPeers().find((p) => p.routerId === accKey);
    const vq = String(version || '') === '6' ? 6 : (String(version || '') === '7' ? 7 : 0);
    const baseInfo = (major) => ({ version: major + '.x', major, board: '', profiles: [] });
    if (k === 'wireguard') {
      if (!peer) return null;
      const serverKey = await getServerPublicKey();
      if (!serverKey) throw new Error('Public key VPN server tidak ditemukan.');
      return Object.assign(buildScript(router, Object.assign(baseInfo(vq || 7), { serverPublicKey: serverKey }), peer), { vpnType: 'wireguard', address: peer.address || '' });
    }
    if (k === 'openvpn') {
      if (!ov) return null;
      const info = vq ? baseInfo(vq) : { version: '', major: 0, board: '', profiles: [] };
      const built = buildOvpnScript(router, info, ov);
      return Object.assign(built, { vpnType: 'openvpn', address: ov.address || '' });
    }
    if (ov) {
      const info = vq ? baseInfo(vq) : { version: '', major: 0, board: '', profiles: [] };
      const built = buildOvpnScript(router, info, ov);
      return Object.assign(built, { vpnType: 'openvpn', address: ov.address || '' });
    }
    if (peer) {
      const serverKey = await getServerPublicKey();
      if (!serverKey) throw new Error('Public key VPN server tidak ditemukan.');
      return Object.assign(buildScript(router, Object.assign(baseInfo(vq || 7), { serverPublicKey: serverKey }), peer), { vpnType: 'wireguard', address: peer.address || '' });
    }
    return null;
  }

  // ---------------------------------------------------------------- routes

  // ----- NAS mandiri: CRUD -----
  app.get('/api/nas', async (req, res) => {
    try { res.json({ ok: true, data: await nasList(req) }); }
    catch (e) { fail(res, e, 500); }
  });

  app.post('/api/nas', async (req, res) => {
    try {
      if (req.user && req.user.role === 'operator') return fail(res, 'Operator tidak bisa menambah NAS.', 403);
      const b = req.body || {};
      const name = String(b.name || '').trim().slice(0, 120);
      const description = String(b.description == null ? '' : b.description).trim().slice(0, 240);
      const region = String(b.region || '').trim().slice(0, 120);
      const protoIn = String(b.protocol || 'openvpn').toLowerCase();
      const protocol = protoIn === 'wireguard' || protoIn === 'wg' ? 'wireguard' : (protoIn === 'softether' ? 'softether' : 'openvpn');
      if (!name) return fail(res, 'Nama NAS wajib diisi.');
      if (!region) return fail(res, 'Wilayah NAS wajib dipilih.');
      if (!regionAllowed(req.user, region)) return fail(res, 'Wilayah di luar akses akun Anda.', 403);
      const items = nasRecords();
      if (items.some((n) => String(n.name || '').trim().toLowerCase() === name.toLowerCase() && String(n.region || '').trim().toLowerCase() === region.toLowerCase())) {
        return fail(res, 'Nama NAS sudah dipakai di wilayah ini.');
      }
      const id = 'nas_' + crypto.randomBytes(6).toString('hex');
      const nas = {
        id, name, description, connectionMode: 'vpn', region,
        protocol, accountKey: id, createdAt: nowIso(), updatedAt: nowIso(),
      };
      await provisionNasAccount(nas, protocol);
      nas.updatedAt = nowIso();
      const fresh = nasRecords();
      fresh.push(nas);
      saveNasRecords(fresh);
      audit(req, 'Tambah NAS', `${name} (${nas.type || protocol} · ${region})`);
      const list = await nasList(req);
      res.json({ ok: true, data: list.find((x) => x.id === id) || nas });
    } catch (e) {
      const msg = (e && e.message) || String(e);
      fail(res, msg, /wajib|tidak valid|sudah dipakai/i.test(msg) ? 400 : 500);
    }
  });

  app.post('/api/nas/migrate', async (req, res) => {
    try {
      if (req.user && req.user.role === 'operator') return fail(res, 'Operator tidak bisa memigrasikan NAS.', 403);
      const c = config();
      const routers = visibleRouters(req, { includeDisabled: true });
      const items = nasRecords();
      const seen = new Set(items.map((n) => `${nasKey(n)}|${String(n.protocol || 'openvpn').toLowerCase()}`));
      const ov = ovpnUsers();
      const se = seUsers();
      const peers = readPeers();
      let added = 0;
      for (const r of routers) {
        const baseName = String(r.label || r.host || 'Router').trim();
        const add = (proto, type, extra) => {
          const key = `${r.id}|${proto}`;
          if (seen.has(key)) return;
          seen.add(key);
          const id = 'nas_' + crypto.randomBytes(6).toString('hex');
          items.push({
            id,
            name: `${baseName} (${type})`,
            description: 'Migrasi akun VPN router lama',
            connectionMode: 'vpn',
            region: r.region || '',
            protocol: proto, kind: proto, type,
            accountKey: r.id, legacyRouterId: r.id,
            serverIp: c.endpoint,
            createdAt: nowIso(), updatedAt: nowIso(),
            ...extra,
          });
          added++;
        };
        if (ov[r.id]) {
          add('openvpn', 'OpenVPN', {
            port: OVPN_PORT, tunnelIp: OVPN_SERVER_IP, network: OVPN_NET,
            username: ov[r.id].username || '', secret: ov[r.id].password || '', address: ov[r.id].address || '',
          });
        }
        const peer = peers.find((p) => p.routerId === r.id);
        if (peer) {
          const slug = String(r.label || r.host || 'router').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
          add('wireguard', 'WireGuard', {
            port: c.port, tunnelIp: WG_SERVER_IP, network: WG_NET,
            username: 'peer-' + slug, secret: peer.privateKey || '', publicKey: peer.publicKey || '',
            address: peer.address || '',
          });
        }
        if (se[r.id]) {
          add('softether', 'SoftEther', {
            port: 443, tunnelIp: SE_SERVER_IP, network: SE_NET,
            username: se[r.id].username || '', secret: se[r.id].password || '', address: '',
          });
        }
      }
      if (added) saveNasRecords(items);
      audit(req, 'Migrasi NAS', `${added} NAS dari router lama`);
      res.json({ ok: true, added, data: await nasList(req) });
    } catch (e) { fail(res, e, 500); }
  });

  app.put('/api/nas/:id', async (req, res) => {
    try {
      if (req.user && req.user.role === 'operator') return fail(res, 'Operator tidak bisa mengubah NAS.', 403);
      const items = nasRecords();
      const idx = items.findIndex((n) => n.id === req.params.id);
      if (idx === -1) return fail(res, 'NAS tidak ditemukan.', 404);
      const cur = items[idx];
      if (!regionAllowed(req.user, cur.region)) return fail(res, 'NAS ini di luar wilayah akun Anda.', 404);
      const b = req.body || {};
      const name = b.name === undefined ? String(cur.name || '') : String(b.name || '').trim().slice(0, 120);
      const description = b.description === undefined ? String(cur.description || '') : String(b.description || '').trim().slice(0, 240);
      const region = b.region === undefined ? String(cur.region || '') : String(b.region || '').trim().slice(0, 120);
      if (!name) return fail(res, 'Nama NAS wajib diisi.');
      if (!region) return fail(res, 'Wilayah NAS wajib dipilih.');
      if (!regionAllowed(req.user, region)) return fail(res, 'Wilayah di luar akses akun Anda.', 403);
      if (items.some((n, i) => i !== idx && String(n.name || '').trim().toLowerCase() === name.toLowerCase() && String(n.region || '').trim().toLowerCase() === region.toLowerCase())) {
        return fail(res, 'Nama NAS sudah dipakai di wilayah ini.');
      }
      items[idx] = { ...cur, name, description, region, updatedAt: nowIso() };
      saveNasRecords(items);
      audit(req, 'Edit NAS', `${name} (${region})`);
      const list = await nasList(req);
      res.json({ ok: true, data: list.find((x) => x.id === cur.id) || items[idx] });
    } catch (e) { fail(res, e, 500); }
  });

  app.delete('/api/nas/:id', async (req, res) => {
    try {
      if (req.user && req.user.role === 'operator') return fail(res, 'Operator tidak bisa menghapus NAS.', 403);
      const items = nasRecords();
      const nas = items.find((n) => n.id === req.params.id);
      if (!nas) return fail(res, 'NAS tidak ditemukan.', 404);
      if (!regionAllowed(req.user, nas.region)) return fail(res, 'NAS ini di luar wilayah akun Anda.', 404);
      const routers = typeof loadRouters === 'function' ? loadRouters() : [];
      const linked = routers.filter((r) => r.nasId === nas.id || (nas.legacyRouterId && r.id === nas.legacyRouterId));
      if (linked.length) {
        return fail(res, `NAS "${nas.name}" masih terhubung ke router ${linked.map((r) => r.label || r.host).join(', ')}. Hapus atau ubah router tersebut terlebih dahulu.`, 400);
      }
      const key = nasKey(nas);
      const proto = String(nas.protocol || 'openvpn').toLowerCase();
      const next = items.filter((n) => n.id !== nas.id);
      const stillUsed = next.some((n) => nasKey(n) === key);
      if (!stillUsed) {
        if (proto === 'wireguard') {
          const peers = readPeers();
          const filtered = peers.filter((p) => p.routerId !== key);
          if (filtered.length !== peers.length) {
            savePeers(filtered);
            await applyPeers().catch(() => {});
          }
        } else if (proto === 'softether') {
          try { await seDeleteUser(key); } catch (e) { /* akun lama tidak ada di host */ }
        } else {
          try { await ovpnDeleteUser(key); } catch (e) { /* akun lama tidak ada di host */ }
        }
      }
      saveNasRecords(next);
      audit(req, 'Hapus NAS', `${nas.name || nas.id} (${nas.region || ''})`);
      res.json({ ok: true });
    } catch (e) { fail(res, e, 500); }
  });

  app.get('/api/nas/:id/script', async (req, res) => {
    try {
      const nas = getNas(req.params.id);
      if (!nas) return fail(res, 'NAS tidak ditemukan.', 404);
      if (!regionAllowed(req.user, nas.region)) return fail(res, 'NAS ini di luar wilayah akun Anda.', 404);
      const built = await scriptForNas(nas, req.query.version);
      if (!built) return fail(res, 'Akun VPN NAS belum tersedia. Hapus dan buat ulang NAS bila perlu.', 404);
      res.json({ ok: true, data: built });
    } catch (e) { fail(res, e, 500); }
  });

  app.get('/api/vpn/nas', async (req, res) => {
    try { res.json({ ok: true, data: await nasList(req) }); }
    catch (e) { fail(res, e, 500); }
  });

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
        const accKey = accountKeyForRouter(r);
        const p = peers.find((x) => x.routerId === accKey);
        const st = p ? peerStatus(p, dump) : null;
        const se = seMap[accKey];
        const ov = ovpnMap[accKey];
        return {
          id: r.id, label: r.label, region: r.region || '', host: r.host, enabled: r.enabled !== false,
          isolirProfile: r.isolirProfile || '',
          vpn: st, configured: !!p,
          softether: se ? { configured: true, username: se.username, createdAt: se.createdAt || '' } : { configured: false },
          openvpn: ov ? { configured: true, username: ov.username, address: ov.address || '', createdAt: ov.createdAt || '' } : { configured: false },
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
      const accKey = accountKeyForRouter(router);
      const st = await ensureServer();
      if (!st.active) throw new Error('VPN server belum aktif. Tekan "Siapkan VPN Server" terlebih dahulu.');
      const reset = !!(req.body && req.body.reset);
      let peers = readPeers();
      let peer = peers.find((p) => p.routerId === accKey);
      if (peer && reset) {
        peers = peers.filter((p) => p.routerId !== accKey);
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
          routerId: accKey, routerLabel: router.label, region: router.region || '',
          address: allocateAddress(peers), privateKey, publicKey,
          createdAt: nowIso(),
        };
        peers.push(peer);
        savePeers(peers);
      }
      // Sinkronkan peer ke host agent dulu: alamat dialokasikan global oleh
      // registry (bisa berbeda dari perkiraan lokal bila tenant lain sudah memakai).
      await applyPeers();
      peer = readPeers().find((p) => p.routerId === accKey) || peer;
      const info = await routerInfo(router);
      const serverKey = await getServerPublicKey();
      if (!serverKey) throw new Error('Public key VPN server tidak ditemukan. Jalankan ulang "Siapkan VPN Server".');
      const built = buildScript(router, Object.assign({}, info, { serverPublicKey: serverKey }), peer);
      // Simpan info terakhir agar daftar router tidak perlu konek ulang ke router.
      peers = readPeers().map((p) => p.routerId === accKey ? Object.assign(p, {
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
      const peer = readPeers().find((p) => p.routerId === accountKeyForRouter(router));
      if (!peer) return fail(res, 'Belum ada konfigurasi VPN untuk router ini. Tekan "Buat / Perbarui VPN" dulu.', 404);
      const vq = req.query.version === '6' ? 6 : (req.query.version === '7' ? 7 : 0);
      const info0 = await routerInfo(router);
      const info = vq ? Object.assign({}, info0, { version: vq + '.x', major: vq }) : info0;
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
      const peer = readPeers().find((p) => p.routerId === accountKeyForRouter(router));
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
      const user = await seEnsureUser({ id: accountKeyForRouter(router), label: router.label || router.host, host: router.host });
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
      const user = seUsers()[accountKeyForRouter(router)];
      if (!user) return fail(res, 'Belum ada akun SoftEther untuk router ini. Tekan SSTP atau L2TP dulu.', 404);
      const kind = String(req.query.kind || 'sstp').toLowerCase() === 'l2tp' ? 'l2tp' : 'sstp';
      const vq = req.query.version === '6' ? 6 : (req.query.version === '7' ? 7 : 0);
      const info0 = await routerInfo(router);
      const info = vq ? Object.assign({}, info0, { version: vq + '.x', major: vq }) : info0;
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
      if (router.nasId) return fail(res, 'Akun VPN router ini dikelola sebagai NAS. Kelola melalui halaman NAS.', 400);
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
        users: Object.keys(users).map((id) => ({ routerId: id, username: users[id].username, address: users[id].address || '', createdAt: users[id].createdAt || '' })),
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
      const user = await ovpnEnsureUser({ id: accountKeyForRouter(router), label: router.label || router.host, host: router.host });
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
      const user = ovpnUsers()[accountKeyForRouter(router)];
      if (!user) return fail(res, 'Belum ada akun OpenVPN untuk router ini. Tekan tombol OpenVPN dulu.', 404);
      const vq = req.query.version === '6' ? 6 : (req.query.version === '7' ? 7 : 0);
      const info0 = await routerInfo(router);
      const info = vq ? Object.assign({}, info0, { version: vq + '.x', major: vq }) : info0;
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
      if (router.nasId) return fail(res, 'Akun VPN router ini dikelola sebagai NAS. Kelola melalui halaman NAS.', 400);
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
  // Jika akun VPN router lama sudah dimigrasikan menjadi NAS, akun TIDAK dihapus:
  // cukup lepaskan kaitannya agar NAS tetap bisa dipakai router baru.
  async function removeRouter(routerId) {
    try {
      let changed = false;
      const items = nasRecords();
      let detached = false;
      const nextItems = items.map((n) => {
        if (n && n.legacyRouterId === routerId) {
          detached = true;
          const copy = { ...n, updatedAt: nowIso() };
          delete copy.legacyRouterId;
          return copy;
        }
        return n;
      });
      if (detached) {
        saveNasRecords(nextItems);
        changed = true;
      }
      const shared = nextItems.some((n) => nasKey(n) === routerId);
      if (shared) return changed;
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
  app.locals.pulseVpn = {
    removeRouter, serverStatus, ensureServer, nasList, provisionRouterVpn, scriptForRouter,
    getNas, scriptForNas, provisionNasAccount,
  };
};
