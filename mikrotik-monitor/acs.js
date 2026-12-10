// Modul ONT / GenieACS per WILAYAH (Pulse 4.16).
//
// Sumber ACS dikumpulkan otomatis dari:
//   1. Pengaturan Wilayah  -> regions.json  (region.acs = { url, user, password, onlineThresholdSec })
//   2. Router tersimpan    -> router.acsUrl (+ router.region)
//   3. Default .env        -> GENIEACS_NBI_URL (global, tanpa wilayah)
//   4. Sesi login          -> req.session.acs (sama seperti versi lama)
// URL yang sama digabung jadi satu sumber. Perangkat milik wilayah:
//   - sumber dipakai satu wilayah saja  -> semua perangkatnya milik wilayah itu
//   - sumber bersama / global           -> dari tag GenieACS "wilayah:NAMA" atau penetapan manual di Pulse
// Admin wilayah / operator hanya melihat & mengubah perangkat di wilayahnya.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// ====================== Parser parameter TR-069 (murni, tanpa efek samping) ======================

function flatten(obj, prefix, out) {
  if (!obj || typeof obj !== 'object') return;
  for (const key of Object.keys(obj)) {
    if (key.startsWith('_')) continue;
    const val = obj[key];
    const p = prefix ? prefix + '.' + key : key;
    if (val && typeof val === 'object') {
      if ('_value' in val) out[p] = val._value;
      flatten(val, p, out);
    }
  }
}
const flatOf = (doc) => { const f = {}; flatten(doc, '', f); return f; };
const nonEmpty = (v) => v !== undefined && v !== null && v !== '';

function boolify(v) {
  if (v === undefined || v === null) return null;
  if (typeof v === 'boolean') return v;
  const s = String(v).trim().toLowerCase();
  if (['true', '1', 'enabled', 'enable', 'up'].includes(s)) return true;
  if (['false', '0', 'disabled', 'disable', 'down'].includes(s)) return false;
  return null;
}

function findEntry(flat, re) {
  for (const [p, v] of Object.entries(flat)) if (re.test(p) && nonEmpty(v)) return { path: p, val: v };
  return null;
}
function findFirstEntry(flat, regexes) {
  for (const re of regexes) { const e = findEntry(flat, re); if (e) return e; }
  return null;
}

// Angka redaman bisa datang dalam dBm, 0.1 dBm, 0.01 dBm atau 0.001 dBm tergantung vendor.
// Nilai optik nyata selalu di rentang +/-50 dBm, jadi skala dipilih supaya hasilnya masuk rentang itu.
function toDbm(raw, limit) {
  if (!nonEmpty(raw)) return null;
  let v = parseFloat(String(raw).replace(',', '.'));
  if (!isFinite(v)) return null;
  const max = limit || 50; // RX: +/-50 dBm; TX ONU nyata tidak lebih dari ~+10 dBm
  for (const d of [1, 10, 100, 1000]) {
    if (Math.abs(v / d) <= max) { v = v / d; break; }
    if (d === 1000) return null;
  }
  return Math.round(v * 100) / 100;
}
// Suhu modul optik: sebagian vendor memberi 1/256 °C (mis. 11415 = 44.6 °C)
function toTemp(raw) {
  const v = num(raw); if (v === null) return null;
  if (v >= -40 && v <= 125) return Math.round(v * 10) / 10;
  if (Math.abs(v) / 256 <= 125) return Math.round((v / 256) * 10) / 10;
  if (Math.abs(v) / 1000 <= 125) return Math.round((v / 1000) * 10) / 10;
  return null;
}
// Tegangan: V, mV atau uV -> V
function toVolt(raw) {
  let v = num(raw); if (v === null) return null;
  for (let i = 0; i < 2 && Math.abs(v) > 20; i++) v /= 1000;
  return Math.abs(v) > 20 ? null : Math.round(v * 100) / 100;
}
// Arus bias: mA atau uA -> mA
function toBias(raw) {
  let v = num(raw); if (v === null) return null;
  if (Math.abs(v) > 500) v /= 1000;
  return Math.round(v * 10) / 10;
}
const num = (raw) => { const v = parseFloat(String(raw).replace(',', '.')); return isFinite(v) ? v : null; };

// ---- Optik: RX / TX / suhu / tegangan / bias ----
const OPT = {
  rx: [
    /VirtualParameters\.(redaman|attenuation|rx ?power|rx_power|rxpower)$/i,
    /(PON|Optical|Gpon|Epon)[^.]*\.(RXPower|RxPower|RxOpticalPower|RxOpticalLevel|OpticalRxPower|ReceivePower|ReceiveOpticalPower|OpticalSignalLevel)$/i,
    /(RXPower|RxOpticalPower|RxOpticalLevel|OpticalRxPower|ReceiveOpticalPower|OpticalSignalLevel)$/i,
  ],
  tx: [
    /VirtualParameters\.(tx ?power|tx_power|txpower)$/i,
    /(PON|Optical|Gpon|Epon)[^.]*\.(TXPower|TxPower|TxOpticalPower|TxOpticalLevel|OpticalTxPower|TransmitPower|TransmitOpticalLevel)$/i,
    /(TXPower|TxOpticalPower|TxOpticalLevel|OpticalTxPower|TransmitOpticalLevel)$/i,
  ],
  temp: [
    /VirtualParameters\.(temperature|suhu|temp)$/i,
    /(PON|Optical|Gpon|Epon)[^.]*\.(TransceiverTemperature|Temperature|ModuleTemperature)$/i,
    /(TransceiverTemperature)$/i,
  ],
  volt: [
    /VirtualParameters\.(voltage|tegangan)$/i,
    /(PON|Optical|Gpon|Epon)[^.]*\.(SupplyVoltage|Voltage|ModuleVoltage)$/i,
  ],
  bias: [
    /VirtualParameters\.(bias|biascurrent)$/i,
    /(PON|Optical|Gpon|Epon)[^.]*\.(BiasCurrent|TxBiasCurrent|Bias)$/i,
  ],
};
function findOptical(flat, kind) {
  const e = findFirstEntry(flat, OPT[kind]);
  if (!e) return null;
  return { path: e.path, raw: e.val };
}
function opticalCandidates(flat) {
  const re = /(rx|tx|optical|temperature|voltage|bias|redaman|attenuation)[^.]*$/i;
  const out = [];
  for (const [p, v] of Object.entries(flat)) {
    if (!/(PON|Optical|Gpon|Epon|VirtualParameters)/i.test(p)) continue;
    if (re.test(p) && nonEmpty(v) && typeof v !== 'object') out.push({ path: p, value: v });
    if (out.length >= 40) break;
  }
  return out;
}

// Kualitas sinyal. Ambang "buruk" mengikuti pengaturan monitor (default -27 dBm); "batas" = 2 dB di atasnya.
function rxLevel(rx, badAt) {
  if (rx === null || rx === undefined) return 'unknown';
  const bad = typeof badAt === 'number' && isFinite(badAt) ? badAt : -27;
  if (rx >= 0) return 'suspect'; // redaman positif tidak wajar: kemungkinan parameter yang terbaca salah
  if (rx > -8) return 'high';   // terlalu kuat (overload)
  if (rx <= bad) return 'bad';
  if (rx <= bad + 2) return 'warn';
  return 'ok';
}

// ---- WiFi ----
function bandOf(text) {
  const s = String(text || '');
  if (/6\s*g/i.test(s)) return '6g';
  if (/5(\.\d+)?\s*g|^5$/i.test(s)) return '5g';
  if (/2\.4|2g|^2$/i.test(s)) return '2g';
  return null;
}
function bandFromParams(flat, base, idx) {
  for (const k of Object.keys(flat)) {
    if (!k.startsWith(base + '.') || k.includes('.AssociatedDevice.')) continue;
    if (/(Operating)?FrequencyBand$|\.Band$/i.test(k)) { const b = bandOf(flat[k]); if (b) return b; }
  }
  const std = String(flat[base + '.Standard'] || '').toLowerCase();
  if (std) {
    if (/(^|[^a-z])(a|ac)([^a-z]|$)/.test(std) && !/(^|[^a-z])(b|g)([^a-z]|$)/.test(std)) return '5g';
    if (/(^|[^a-z])(b|g)([^a-z]|$)/.test(std)) return '2g';
  }
  const ch = parseInt(flat[base + '.Channel'], 10);
  if (ch > 14) return '5g';
  if (ch >= 1) return '2g';
  return idx <= 4 ? '2g' : '5g';
}

const VP_SSID = { '2g': /VirtualParameters\.(ssid ?2g|ssid_2g|ssid24|ssid_?2_?4g?|wifi ?ssid ?2g)$/i, '5g': /VirtualParameters\.(ssid ?5g|ssid_5g|ssid5|wifi ?ssid ?5g)$/i };
const VP_PASS = { '2g': /VirtualParameters\.(?:wifi_?)?(?:pass|password|sandi|key)_?(?:2g|24)$/i, '5g': /VirtualParameters\.(?:wifi_?)?(?:pass|password|sandi|key)_?(?:5g|5)$/i };

function discoverWlans(flat) {
  const wlans = [];
  const keys = Object.keys(flat);

  // TR-098: InternetGatewayDevice.LANDevice.N.WLANConfiguration.M
  for (const k of keys) {
    const m = /^(InternetGatewayDevice\.LANDevice\.(\d+)\.WLANConfiguration\.(\d+))\.SSID$/.exec(k);
    if (!m) continue;
    const base = m[1], idx = parseInt(m[3], 10);
    let passPath = null;
    for (const c of [`${base}.KeyPassphrase`, `${base}.PreSharedKey.1.KeyPassphrase`, `${base}.PreSharedKey.1.PreSharedKey`, `${base}.WPAKeyPassphrase`]) {
      if (c in flat) { passPath = c; break; }
    }
    if (!passPath) {
      passPath = keys.find((x) => x.startsWith(base + '.') && !x.includes('.AssociatedDevice.') && /\.(KeyPassphrase|WPAPreSharedKey|X_[^.]*PreSharedKey|X_[^.]*KeyPassphrase)$/i.test(x)) || null;
    }
    const enablePath = [`${base}.Enable`].find((c) => c in flat) || null;
    wlans.push({
      model: '098', idx, base, band: bandFromParams(flat, base, idx), ssidPath: k, ssid: flat[k],
      enablePath, enabled: enablePath ? boolify(flat[enablePath]) : null,
      passPath, password: passPath ? flat[passPath] : null,
      channel: nonEmpty(flat[base + '.Channel']) ? flat[base + '.Channel'] : null,
      assocBase: `${base}.AssociatedDevice`, ref: base,
    });
  }

  // TR-181: Device.WiFi.SSID.N (+ AccessPoint.M lewat SSIDReference, Radio lewat LowerLayers)
  for (const k of keys) {
    const m = /^(Device\.WiFi\.SSID\.(\d+))\.SSID$/.exec(k);
    if (!m) continue;
    const base = m[1], idx = parseInt(m[2], 10);
    let ap = null;
    for (const kk of keys) {
      const am = /^(Device\.WiFi\.AccessPoint\.\d+)\.SSIDReference$/.exec(kk);
      if (am && String(flat[kk]).replace(/\.$/, '') === base) { ap = am[1]; break; }
    }
    let band = null;
    const lower = String(flat[base + '.LowerLayers'] || '').replace(/\.$/, '');
    if (lower) band = bandOf(flat[lower + '.OperatingFrequencyBand']);
    if (!band) band = idx <= 4 ? '2g' : '5g';
    const passPath = ap ? [`${ap}.Security.KeyPassphrase`, `${ap}.Security.PreSharedKey`].find((c) => c in flat) || null : null;
    const enablePath = `${base}.Enable` in flat ? `${base}.Enable` : null;
    wlans.push({
      model: '181', idx, base, band, ssidPath: k, ssid: flat[k],
      enablePath, enabled: enablePath ? boolify(flat[enablePath]) : null,
      passPath, password: passPath ? flat[passPath] : null,
      channel: lower && nonEmpty(flat[lower + '.Channel']) ? flat[lower + '.Channel'] : null,
      assocBase: ap ? `${ap}.AssociatedDevice` : null, ref: ap || base, apBase: ap,
    });
  }

  // Virtual Parameter (kalau admin membuatnya) mengalahkan struktur bawaan, sama seperti versi lama
  for (const band of ['2g', '5g']) {
    const vs = findEntry(flat, VP_SSID[band]);
    if (!vs) continue;
    const vp = findEntry(flat, VP_PASS[band]);
    const hit = wlans.find((w) => w.band === band && w.ssid === vs.val);
    if (hit) {
      hit.virtualSsid = vs.path;
      if (vp) { hit.passPath = vp.path; hit.password = vp.val; }
    } else {
      wlans.push({ model: 'vp', idx: 0, base: '', band, ssidPath: vs.path, ssid: vs.val, enablePath: null, enabled: null, passPath: vp ? vp.path : null, password: vp ? vp.val : null, channel: null, assocBase: null, ref: vs.path });
    }
  }

  // Cadangan terakhir: pola lama (parameter SSID apa saja) supaya perangkat aneh tetap terbaca
  if (!wlans.length) {
    const e2 = findEntry(flat, /(?:^|\.)SSID$/i);
    if (e2) wlans.push({ model: 'raw', idx: 1, base: '', band: '2g', ssidPath: e2.path, ssid: e2.val, enablePath: null, enabled: null, passPath: null, password: null, channel: null, assocBase: null, ref: e2.path });
  }

  // Satu SSID utama per band (index terkecil yang berisi nama & tidak jelas-jelas mati)
  for (const band of ['2g', '5g', '6g']) {
    const list = wlans.filter((w) => w.band === band).sort((a, b) => a.idx - b.idx);
    const pick = list.find((w) => nonEmpty(w.ssid) && w.enabled !== false) || list.find((w) => nonEmpty(w.ssid)) || list[0];
    if (pick) pick.primary = true;
  }
  return wlans;
}

// ---- Perangkat yang tersambung (host LAN + client WiFi) ----
function guessKind(name, mac, band) {
  const n = String(name || '').toLowerCase();
  if (/iphone|ipad|android|galaxy|samsung|redmi|xiaomi|poco|oppo|vivo|realme|infinix|tecno|huawei|honor|pixel|oneplus|itel|^sm-|^a\d{2}|phone|hp\b/.test(n)) return 'hp';
  if (/laptop|notebook|macbook|desktop|^pc|windows|win-|thinkpad|vivobook|ideapad|asus|lenovo|dell|hp-|acer|msi/.test(n)) return 'pc';
  if (/tv|bravia|roku|firestick|chromecast|stb|android-?tv|mi-?box|indihome/.test(n)) return 'tv';
  if (/cam|cctv|ipc|hikvision|dahua|ezviz/.test(n)) return 'cam';
  if (/printer|epson|canon|brother/.test(n)) return 'printer';
  const mm = /^([0-9a-f]{2})/i.exec(String(mac || ''));
  if (mm && band && band !== 'lan' && band !== '?' && ['2', '6', 'a', 'e'].includes(mm[1][1].toLowerCase())) return 'hp'; // MAC acak/privat = HP modern
  if (band === 'lan') return 'pc';
  return 'other';
}
const normMac = (m) => String(m || '').trim().toLowerCase().replace(/-/g, ':');

function discoverClients(flat, wlans) {
  const map = new Map();
  const get = (mac) => { const k = normMac(mac); if (!k || !/^[0-9a-f:]{11,17}$/.test(k)) return null; if (!map.has(k)) map.set(k, { mac: k, name: '', ip: '', band: '', signal: null, active: null, iface: '' }); return map.get(k); };

  // Tabel Host (hostname + IP)
  const hosts = {};
  for (const [p, v] of Object.entries(flat)) {
    const m = /^(.*\.Hosts\.Host\.\d+)\.([^.]+)$/.exec(p);
    if (!m) continue;
    (hosts[m[1]] = hosts[m[1]] || {})[m[2]] = v;
  }
  for (const h of Object.values(hosts)) {
    const c = get(h.MACAddress || h.PhysAddress);
    if (!c) continue;
    c.name = nonEmpty(h.HostName) ? String(h.HostName) : c.name;
    c.ip = nonEmpty(h.IPAddress) ? String(h.IPAddress) : c.ip;
    c.active = boolify(h.Active);
    const it = String(h.InterfaceType || h.Layer1Interface || '').toLowerCase();
    if (/802\.11|wi-?fi|wlan/.test(it)) c.iface = 'wifi';
    else if (/ethernet|lan|usb/.test(it)) c.iface = 'lan';
    // Layer1Interface menunjuk WLANConfiguration/SSID tertentu -> ketahui band-nya
    const l1 = String(h.Layer1Interface || '').replace(/\.$/, '');
    if (l1) { const w = wlans.find((x) => x.base === l1 || x.ref === l1); if (w) { c.iface = 'wifi'; c.band = w.band || ''; } }
  }

  // Client yang sedang terhubung ke WiFi (ada sinyal & band yang pasti)
  const assoc = {};
  for (const [p, v] of Object.entries(flat)) {
    const m = /^(.*\.AssociatedDevice\.\d+)\.([^.]+)$/.exec(p);
    if (!m) continue;
    (assoc[m[1]] = assoc[m[1]] || { _p: m[1] })[m[2]] = v;
  }
  for (const a of Object.values(assoc)) {
    const c = get(a.AssociatedDeviceMACAddress || a.MACAddress);
    if (!c) continue;
    const w = wlans.find((x) => x.assocBase && a._p.startsWith(x.assocBase + '.'));
    if (w && w.band) c.band = w.band;
    c.iface = 'wifi';
    c.active = a.Active !== undefined ? boolify(a.Active) !== false : true;
    if (!c.ip && nonEmpty(a.AssociatedDeviceIPAddress)) c.ip = String(a.AssociatedDeviceIPAddress);
    const sigKey = Object.keys(a).find((k) => /SignalStrength|RSSI|SignalLevel/i.test(k));
    if (sigKey && nonEmpty(a[sigKey])) { const s = num(a[sigKey]); if (s !== null && s < 0 && s > -120) c.signal = s; }
  }

  const list = [...map.values()].map((c) => {
    const band = c.band || (c.iface === 'lan' ? 'lan' : (c.iface === 'wifi' ? 'wifi' : '?'));
    const priv = /^[0-9a-f][26ae]/i.test(c.mac);
    return { ...c, band, privateMac: priv, kind: guessKind(c.name, c.mac, band), active: c.active !== false };
  });
  list.sort((a, b) => (b.active - a.active) || String(a.band).localeCompare(String(b.band)) || String(a.name || a.mac).localeCompare(String(b.name || b.mac)));
  return list;
}

// ---- Analisis satu dokumen device GenieACS ----
function noOpticEarly(flat, opts) {
  const t = String((findEntry(flat, /WANCommonInterfaceConfig\.WANAccessType$/i) || {}).val || '').toLowerCase();
  return /ethernet|lan/.test(t) || !!(opts && opts.forceLan);
}

function analyze(doc, opts) {
  opts = opts || {};
  const flat = flatOf(doc);
  const id = doc._id || '';
  const dId = doc._deviceId || {};
  const wlans = discoverWlans(flat);
  const prim = (b) => wlans.find((w) => w.band === b && w.primary) || null;
  const w2 = prim('2g'), w5 = prim('5g');
  const clients = discoverClients(flat, wlans);

  const rxF = findOptical(flat, 'rx'), txF = findOptical(flat, 'tx');
  const rx = !noOpticEarly(flat, opts) && rxF ? toDbm(rxF.raw) : null;
  const tx = !noOpticEarly(flat, opts) && txF ? toDbm(txF.raw, 10) : null;
  const tF = findOptical(flat, 'temp'), vF = findOptical(flat, 'volt'), bF = findOptical(flat, 'bias');

  const pon = (() => {
    const vp = findEntry(flat, /VirtualParameters\.(pon ?type|pon ?mode|pon ?standard)$/i);
    if (vp) return String(vp.val).toUpperCase();
    const ks = Object.keys(flat);
    if (ks.some((k) => /gpon/i.test(k))) return 'GPON';
    if (ks.some((k) => /epon/i.test(k))) return 'EPON';
    return null;
  })();

  // Uplink: ONT yang uplink-nya kabel LAN (bukan serat) tidak punya daya optik -> RX/TX diabaikan
  const accessType = String((findEntry(flat, /WANCommonInterfaceConfig\.WANAccessType$/i) || {}).val || '').toLowerCase();
  const uplink = /ethernet|lan/.test(accessType) ? 'lan' : (/pon/.test(accessType) ? 'pon' : null);
  const noOptic = uplink === 'lan' || !!opts.forceLan;

  const merek = (findEntry(flat, /VirtualParameters\.(merek|brand)$/i) || {}).val || dId._Manufacturer || '';
  // Username PPPoE hanya dari koneksi PPP WAN (bukan "Username" sembarang seperti akun manajemen/ACS)
  const ppp = findEntry(flat, /VirtualParameters\.(pppoe|pppoe_?user(name)?|ppp_?user(name)?)$/i)
    || findEntry(flat, /WANPPPConnection\.\d+\.Username$/i)
    || findEntry(flat, /^Device\.PPP\.Interface\.\d+\.Username$/i);
  const wanIp = (() => {
    for (const [p, v] of Object.entries(flat)) {
      if (/(WANPPPConnection|WANIPConnection)\.\d+\.ExternalIPAddress$|Device\.IP\.Interface\.\d+\.IPv4Address\.\d+\.IPAddress$/i.test(p) && nonEmpty(v) && v !== '0.0.0.0') return String(v);
    }
    return null;
  })();
  const uptime = (findEntry(flat, /DeviceInfo\.UpTime$/i) || findEntry(flat, /(?:^|\.)UpTime$/i) || {}).val;
  const tags = Array.isArray(doc._tags) ? doc._tags : [];
  const tagRegion = (tags.map((t) => /^(?:wilayah|region)[:=_-](.+)$/i.exec(String(t))).find(Boolean) || [])[1] || '';

  const root = Object.keys(flat).some((k) => k.startsWith('Device.')) && !Object.keys(flat).some((k) => k.startsWith('InternetGatewayDevice.')) ? 'Device' : 'InternetGatewayDevice';

  const act = clients.filter((c) => c.active);
  const base = {
    id,
    serial: dId._SerialNumber || id,
    manufacturer: merek,
    model: dId._ProductClass || '',
    oui: dId._OUI || '',
    softwareVersion: (findEntry(flat, /SoftwareVersion$/i) || {}).val || null,
    hardwareVersion: (findEntry(flat, /HardwareVersion$/i) || {}).val || null,
    lastInform: doc._lastInform || null,
    lastBoot: doc._lastBootstrap || doc._lastBoot || null,
    ponType: uplink === 'lan' ? 'LAN' : pon,
    uplink,
    rxPower: rx, txPower: tx,
    rxLevel: uplink === 'lan' ? 'na' : rxLevel(rx, opts.badAt),
    temperature: !noOptic && tF ? toTemp(tF.raw) : null,
    voltage: !noOptic && vF ? toVolt(vF.raw) : null,
    biasCurrent: !noOptic && bF ? toBias(bF.raw) : null,
    pppUsername: ppp ? ppp.val : null,
    wanIp,
    uptime: nonEmpty(uptime) ? uptime : null,
    ssid2g: w2 ? w2.ssid : null, ssid2gEnabled: w2 ? w2.enabled : null,
    ssid5g: w5 ? w5.ssid : null, ssid5gEnabled: w5 ? w5.enabled : null,
    clients: act.length,
    clients2g: act.filter((c) => c.band === '2g').length,
    clients5g: act.filter((c) => c.band === '5g').length,
    clientsLan: act.filter((c) => c.band === 'lan').length,
    tags, tagRegion, root,
  };
  base.canWifiPass2g = !!(w2 && w2.passPath);
  base.canWifiPass5g = !!(w5 && w5.passPath);

  if (!opts.detail) return base;

  return {
    ...base,
    wlans: wlans.map((w) => ({
      band: w.band, idx: w.idx, primary: !!w.primary, ssid: w.ssid, enabled: w.enabled, channel: w.channel,
      hasPassword: !!w.passPath, password: w.passPath ? (w.password === undefined || w.password === null ? '' : String(w.password)) : null,
      ssidPath: w.ssidPath, passPath: w.passPath, enablePath: w.enablePath,
    })),
    clientList: clients,
    optical: {
      rx: rxF && !noOptic ? { path: rxF.path, raw: rxF.raw, dbm: rx } : null,
      tx: txF ? { path: txF.path, raw: txF.raw, dbm: tx } : null,
      temp: tF ? { path: tF.path, raw: tF.raw } : null,
      volt: vF ? { path: vF.path, raw: vF.raw } : null,
      bias: bF ? { path: bF.path, raw: bF.raw } : null,
      candidates: opticalCandidates(flat),
    },
    refreshTargets: refreshTargetsOf(flat, wlans, root, { rxF, txF, tF, vF, bF }),
  };
}

function refreshTargetsOf(flat, wlans, root, opt) {
  const objects = new Set();
  const params = new Set();
  const hostKey = Object.keys(flat).find((k) => /\.Hosts\.Host\.\d+\./.test(k));
  if (hostKey) objects.add(hostKey.replace(/\.Host\.\d+\..*$/, ''));
  else objects.add(root === 'Device' ? 'Device.Hosts' : 'InternetGatewayDevice.LANDevice.1.Hosts');
  wlans.filter((w) => w.primary && w.assocBase).forEach((w) => objects.add(w.assocBase));
  [opt.rxF, opt.txF, opt.tF, opt.vF, opt.bF].forEach((o) => { if (o && !/^VirtualParameters\./.test(o.path)) params.add(o.path); });
  return { objects: [...objects], params: [...params] };
}

// ====================== Modul server ======================

function setup(ctx) {
  const { app, dataDir, regionAllowed, loadRouters, hooks, connectWithCreds, safeClose, rosWrite, mapWithConcurrency } = ctx;
  const audit = (...a) => { try { return ctx.audit(...a); } catch (e) { return undefined; } };

  const rd = (f, d) => { try { return JSON.parse(fs.readFileSync(path.join(dataDir, f), 'utf8')); } catch (e) { return d; } };
  const wr = (f, v) => { fs.mkdirSync(dataDir, { recursive: true }); fs.writeFileSync(path.join(dataDir, f), JSON.stringify(v, null, 2)); };
  const norm = (x) => String(x || '').trim().toLowerCase();
  const fail = (res, e, code = 500) => res.status(code).json({ ok: false, error: (e && e.message) || String(e) });
  const isScoped = (u) => !!u && (u.role !== 'admin' || (u.regions || []).length > 0);
  const DEFAULT_THRESHOLD = parseInt(process.env.GENIEACS_ONLINE_THRESHOLD_SEC, 10) || 600;

  // ---- Penetapan wilayah manual: { "<srcKey>|<deviceId>": "NamaWilayah" } ----
  const loadAssign = () => rd('acs-assign.json', {});
  hooks.renameAcsRegion = (oldName, newName) => {
    const m = loadAssign(); let ch = false;
    Object.keys(m).forEach((k) => { if (norm(m[k]) === norm(oldName)) { m[k] = newName; ch = true; } });
    if (ch) wr('acs-assign.json', m);
  };

  // ---- Indeks PPPoE: username -> wilayah router ----
  // ONT yang username PPPoE-nya ada di PPP secret (atau sesi aktif/RADIUS) router A otomatis masuk wilayah router A.
  const PPP_TTL = 10 * 60 * 1000;
  const pppIdx = { t: 0, building: null, per: new Map(), byUser: new Map() };
  function rebuildPppMap(routers) {
    const ids = new Set(routers.map((r) => r.id));
    const by = new Map();
    for (const [id, e] of pppIdx.per) {
      if (!ids.has(id)) continue;
      for (const u of e.users) {
        const cur = by.get(u);
        if (!cur) by.set(u, { region: e.region, router: e.router });
        else if (norm(cur.region) !== norm(e.region)) cur.ambiguous = true; // username sama di wilayah berbeda: jangan menebak
      }
    }
    pppIdx.byUser = by;
  }
  async function buildPppIndex() {
    if (typeof connectWithCreds !== 'function' || typeof rosWrite !== 'function') return;
    const routers = (loadRouters() || []).filter((r) => r.host && r.region);
    await mapWithConcurrency(routers, 3, async (r) => {
      let conn;
      try {
        conn = await connectWithCreds({ host: r.host, user: r.user, password: r.password || '', port: r.port, ssl: !!r.ssl });
        const users = new Set();
        const sec = await rosWrite(conn, '/ppp/secret/print', ['=.proplist=name'], 15000).catch(() => []);
        sec.forEach((x) => x.name && users.add(String(x.name).toLowerCase()));
        const act = await rosWrite(conn, '/ppp/active/print', ['=.proplist=name'], 15000).catch(() => []); // akun RADIUS
        act.forEach((x) => x.name && users.add(String(x.name).toLowerCase()));
        pppIdx.per.set(r.id, { region: r.region, router: r.name || r.host, users });
      } catch (e) { /* router tak terjangkau: pakai data terakhir */ }
      finally { if (conn) safeClose(conn); }
    });
    rebuildPppMap(routers);
    pppIdx.t = Date.now();
  }
  async function ensurePppIndex(wait) {
    if (!pppIdx.t || Date.now() - pppIdx.t > PPP_TTL || wait === 'force') {
      if (!pppIdx.building) pppIdx.building = buildPppIndex().catch(() => {}).finally(() => { pppIdx.building = null; });
      if (wait) await Promise.race([pppIdx.building, new Promise((ok) => setTimeout(ok, 9000))]);
    }
  }

  // ---- Sesi PPPoE aktif (realtime): ONT yang username-nya aktif di router dianggap online walau ACS belum menerima inform ----
  const ACT_TTL = 40 * 1000;
  const actIdx = { t: 0, building: null, per: new Map(), byUser: new Map() };
  async function buildActive() {
    if (typeof connectWithCreds !== 'function' || typeof rosWrite !== 'function') return;
    const routers = (loadRouters() || []).filter((r) => r.host);
    await mapWithConcurrency(routers, 3, async (r) => {
      let conn;
      try {
        conn = await connectWithCreds({ host: r.host, user: r.user, password: r.password || '', port: r.port, ssl: !!r.ssl });
        const act = await rosWrite(conn, '/ppp/active/print', ['=.proplist=name'], 10000);
        actIdx.per.set(r.id, { router: r.name || r.host, users: new Set(act.map((x) => String(x.name || '').toLowerCase()).filter(Boolean)) });
      } catch (e) { actIdx.per.delete(r.id); } // router tak terjangkau: jangan pakai data basi untuk status "online"
      finally { if (conn) safeClose(conn); }
    });
    const ids = new Set(routers.map((r) => r.id)); const by = new Map();
    for (const [id, e] of actIdx.per) { if (!ids.has(id)) continue; e.users.forEach((u) => { if (!by.has(u)) by.set(u, e.router); }); }
    actIdx.byUser = by; actIdx.t = Date.now();
  }
  async function ensureActive(wait) {
    if (!actIdx.t || Date.now() - actIdx.t > ACT_TTL || wait === 'force') {
      if (!actIdx.building) actIdx.building = buildActive().catch(() => {}).finally(() => { actIdx.building = null; });
      if (wait) await Promise.race([actIdx.building, new Promise((ok) => setTimeout(ok, 9000))]);
    }
  }

  // ---- Sumber ACS ----
  const normUrl = (u) => {
    let s = String(u || '').trim().replace(/\/+$/, '');
    if (s && !/^https?:\/\//i.test(s)) s = 'http://' + s;
    return s;
  };
  const srcKey = (url) => crypto.createHash('sha1').update(normUrl(url).toLowerCase()).digest('hex').slice(0, 8);
  const hostOf = (u) => { try { return new URL(u).host; } catch (e) { return u; } };

  function collectSources(req) {
    const regs = rd('regions.json', []) || [];
    const canon = (name) => { const r = regs.find((x) => norm(x.name) === norm(name)); return r ? r.name : (name ? String(name).trim() : ''); };
    const map = new Map();
    const add = (cfg, region, origin) => {
      const url = normUrl(cfg && cfg.url);
      if (!url) return;
      const key = srcKey(url);
      let e = map.get(key);
      if (!e) { e = { key, url, user: '', password: '', thresholdSec: 0, regions: new Set(), origins: new Set() }; map.set(key, e); }
      if (!e.user && cfg.user) { e.user = String(cfg.user); e.password = cfg.password || ''; }
      else if (e.user === cfg.user && !e.password && cfg.password) e.password = cfg.password;
      if (cfg.onlineThresholdSec) e.thresholdSec = parseInt(cfg.onlineThresholdSec, 10) || e.thresholdSec;
      if (region) e.regions.add(canon(region));
      e.origins.add(origin);
    };
    regs.forEach((r) => { if (r.acs && r.acs.url) add(r.acs, r.name, 'wilayah'); });
    (loadRouters() || []).forEach((r) => { if (r.acsUrl) add({ url: r.acsUrl, user: r.acsUser, password: r.acsPassword }, r.region, 'router'); });
    if (process.env.GENIEACS_NBI_URL) add({ url: process.env.GENIEACS_NBI_URL, user: process.env.GENIEACS_NBI_USER, password: process.env.GENIEACS_NBI_PASSWORD }, '', 'env');
    if (req && req.session && req.session.acs && req.session.acs.url) add(req.session.acs, '', 'sesi');
    if (hooks.monitorAcs) { try { const m = hooks.monitorAcs(); if (m && m.url) add(m, '', 'monitor'); } catch (e) { /* abaikan */ } }

    let list = [...map.values()].map((e) => ({ ...e, regions: [...e.regions], origins: [...e.origins], thresholdSec: e.thresholdSec || DEFAULT_THRESHOLD }));
    const u = req && req.user;
    if (u && isScoped(u)) list = list.filter((s) => !s.regions.length || s.regions.some((r) => regionAllowed(u, r)));
    return list;
  }

  const authHeaders = (s, json) => {
    const h = {};
    if (json) h['Content-Type'] = 'application/json';
    if (s.user) h.Authorization = 'Basic ' + Buffer.from(`${s.user}:${s.password || ''}`).toString('base64');
    return h;
  };

  // fetch() gagal selalu bermuara di pesan "fetch failed"; ambil penyebab aslinya supaya jelas
  function netError(e, s) {
    const host = hostOf(s.url);
    if (e && e.name === 'TimeoutError') return new Error(`ACS ${host} tidak merespons (timeout).`);
    const code = e && e.cause && e.cause.code;
    if (code === 'ECONNREFUSED') return new Error(`ACS ${host} menolak koneksi. Pastikan GenieACS jalan dan port NBI (7557) benar.`);
    if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return new Error(`Alamat ACS ${host} tidak ditemukan (DNS).`);
    if (code === 'EHOSTUNREACH' || code === 'ENETUNREACH' || code === 'ETIMEDOUT' || code === 'UND_ERR_CONNECT_TIMEOUT') return new Error(`ACS ${host} tidak terjangkau dari server Pulse.`);
    return e instanceof Error ? e : new Error(String(e));
  }
  async function nbi(s, p, timeoutMs) {
    let res;
    try { res = await fetch(s.url + p, { headers: authHeaders(s), signal: AbortSignal.timeout(timeoutMs || 15000) }); } catch (e) { throw netError(e, s); }
    if (res.status === 401 || res.status === 403) throw new Error(`ACS ${hostOf(s.url)} menolak user/sandi NBI (status ${res.status}).`);
    if (!res.ok) throw new Error(`ACS ${hostOf(s.url)} merespon status ${res.status}`);
    return res.json();
  }

  // Daftar ONT: hanya cabang parameter yang dipakai Pulse yang diminta dari GenieACS (projection), lalu langsung
  // diringkas. Yang disimpan di memori cuma ringkasan kecil per ONT, bukan data mentah. Permintaan yang bersamaan
  // berbagi satu pengambilan (inflight), jadi Dashboard + tab ACS + monitor tidak menarik data dua kali.
  const LIST_PROJ = ['_id', '_lastInform', '_tags', '_deviceId', 'VirtualParameters', 'InternetGatewayDevice.DeviceInfo',
    'InternetGatewayDevice.WANDevice', 'InternetGatewayDevice.LANDevice.1.WLANConfiguration', 'InternetGatewayDevice.LANDevice.1.Hosts',
    'Device.DeviceInfo', 'Device.Optical', 'Device.WiFi', 'Device.Hosts', 'Device.PPP', 'Device.IP'].join(',');
  const cache = new Map();    // key -> { t, items, err }
  const inflight = new Map(); // key -> Promise
  const TTL = 30000;
  function loadItems(s, force) {
    const c = cache.get(s.key);
    if (!force && c && Date.now() - c.t < TTL) return Promise.resolve(c);
    if (inflight.has(s.key)) return inflight.get(s.key);
    const p = (async () => {
      try {
        const docs = await nbi(s, '/devices?projection=' + encodeURIComponent(LIST_PROJ), 45000);
        const items = (Array.isArray(docs) ? docs : []).map((d) => analyze(d, {}));
        const e = { t: Date.now(), items, err: null };
        cache.set(s.key, e);
        return e;
      } catch (err) {
        const e = { t: Date.now(), items: (c && c.items) || [], err: err.message || String(err) };
        cache.set(s.key, e);
        return e;
      }
    })().finally(() => inflight.delete(s.key));
    inflight.set(s.key, p);
    return p;
  }

  const badAt = () => { try { const v = hooks.ontBadThreshold ? hooks.ontBadThreshold() : null; return typeof v === 'number' ? v : (v !== null && v !== undefined && v !== '' ? parseFloat(v) : -27); } catch (e) { return -27; } };

  // Urutan: penetapan manual > tag GenieACS > sumber ACS milik satu wilayah > username PPPoE cocok dengan PPP secret router
  function regionOf(s, a, assign, regs) {
    const man = assign[`${s.key}|${a.id}`];
    const find = (n) => { const r = regs.find((x) => norm(x.name) === norm(n)); return r ? r.name : ''; };
    if (man && find(man)) return { region: find(man), by: 'manual' };
    if (a.tagRegion && find(a.tagRegion)) return { region: find(a.tagRegion), by: 'tag' };
    if (s.regions.length === 1) return { region: s.regions[0], by: 'sumber' };
    if (a.pppUsername) {
      const m = pppIdx.byUser.get(String(a.pppUsername).toLowerCase());
      if (m && !m.ambiguous && find(m.region)) return { region: find(m.region), by: 'pppoe', router: m.router };
    }
    return { region: '', by: '' };
  }

  function summarize(s, item, assign, regs) {
    const a = { ...item };
    if (a.uplink !== 'lan') a.rxLevel = rxLevel(a.rxPower, badAt()); // ambang bisa diubah di pengaturan
    const t = (s.thresholdSec || DEFAULT_THRESHOLD) * 1000;
    const acsOnline = !!(a.lastInform && Date.now() - new Date(a.lastInform).getTime() < t);
    const pppRouter = a.pppUsername ? (actIdx.byUser.get(String(a.pppUsername).toLowerCase()) || '') : '';
    const online = acsOnline || !!pppRouter;
    const onlineBy = acsOnline ? 'acs' : (pppRouter ? 'pppoe' : '');
    const rg = regionOf(s, a, assign, regs);
    return { ...a, src: s.key, region: rg.region, regionBy: rg.by, regionRouter: rg.router || '', online, acsOnline, onlineBy, pppRouter };
  }

  const visibleTo = (req, d) => !isScoped(req.user) || (d.region && regionAllowed(req.user, d.region));

  async function gather(req, force) {
    await Promise.all([ensurePppIndex(force ? 'force' : (pppIdx.t ? false : 'first')), ensureActive(force ? 'force' : (actIdx.t ? false : 'first'))]);
    const sources = collectSources(req);
    const regs = rd('regions.json', []) || [];
    const assign = loadAssign();
    const results = await Promise.all(sources.map((s) => loadItems(s, force)));
    const data = [];
    const info = sources.map((s, i) => {
      const r = results[i];
      const devs = r.items.map((d) => summarize(s, d, assign, regs)).filter((d) => visibleTo(req, d));
      data.push(...devs);
      return { key: s.key, host: hostOf(s.url), regions: s.regions, origins: s.origins, count: devs.length, ok: !r.err, error: r.err || '' };
    }).filter((i) => !isScoped(req.user) || i.regions.length);
    const regionNames = regs.map((r) => r.name).filter((n) => !isScoped(req.user) || regionAllowed(req.user, n));
    return { sources, info, data, regionNames, regs, assign };
  }

  const statsOf = (arr) => ({
    total: arr.length,
    online: arr.filter((d) => d.online).length,
    offline: arr.filter((d) => !d.online).length,
    bad: arr.filter((d) => d.rxLevel === 'bad').length,
    warn: arr.filter((d) => d.rxLevel === 'warn').length,
    clients: arr.reduce((n, d) => n + (d.clients || 0), 0),
  });

  // ---- Daftar device ----
  app.get('/api/acs/devices', async (req, res) => {
    try {
      const g = await gather(req, req.query.refresh === '1');
      if (!g.sources.length) return res.json({ ok: true, enabled: false, data: [], sources: [], regions: g.regionNames });
      const byRegion = g.regionNames.map((n) => ({ region: n, ...statsOf(g.data.filter((d) => norm(d.region) === norm(n))) }));
      const un = g.data.filter((d) => !d.region);
      if (un.length) byRegion.push({ region: '', ...statsOf(un) });
      res.json({ ok: true, enabled: true, data: g.data, sources: g.info, regions: g.regionNames, byRegion, total: statsOf(g.data), onlineThresholdSec: DEFAULT_THRESHOLD, canAssign: true });
    } catch (e) { fail(res, e); }
  });

  // Ringkasan murah untuk kartu Dashboard
  app.get('/api/acs/summary', async (req, res) => {
    try {
      const g = await gather(req, false);
      if (!g.sources.length) return res.json({ ok: true, enabled: false });
      res.json({ ok: true, enabled: true, ...statsOf(g.data) });
    } catch (e) { fail(res, e); }
  });

  async function resolveDevice(req, res) {
    await Promise.all([ensurePppIndex(pppIdx.t ? false : 'first'), ensureActive(actIdx.t ? false : 'first')]);
    const sources = collectSources(req);
    const key = String(req.query.src || (req.body && req.body.src) || '');
    const s = sources.find((x) => x.key === key) || (sources.length === 1 ? sources[0] : null);
    if (!s) { fail(res, 'Sumber ACS tidak ditemukan. Muat ulang halaman.', 404); return null; }
    const id = req.params.id;
    let list;
    try { list = await nbi(s, `/devices/?query=${encodeURIComponent(JSON.stringify({ _id: id }))}`); } catch (e) { fail(res, e); return null; }
    if (!list || !list.length) { fail(res, 'Device tidak ditemukan di ACS.', 404); return null; }
    const regs = rd('regions.json', []) || [];
    const sum = summarize(s, analyze(list[0], {}), loadAssign(), regs);
    if (!visibleTo(req, sum)) { fail(res, 'Perangkat ini di luar wilayah akun Anda.', 403); return null; }
    return { s, doc: list[0], sum, regs };
  }

  // ---- Detail device (redaman lengkap, WiFi, perangkat tersambung) ----
  app.get('/api/acs/devices/:id', async (req, res) => {
    try {
      const r = await resolveDevice(req, res); if (!r) return;
      const detail = analyze(r.doc, { detail: true, badAt: badAt() });
      const t = (r.s.thresholdSec || DEFAULT_THRESHOLD) * 1000;
      res.json({ ok: true, data: { ...detail, badAt: badAt(), src: r.s.key, region: r.sum.region, regionBy: r.sum.regionBy, regionRouter: r.sum.regionRouter, onlineBy: r.sum.onlineBy, pppRouter: r.sum.pppRouter, acsOnline: r.sum.acsOnline, online: r.sum.online, acsHost: hostOf(r.s.url) } });
    } catch (e) { fail(res, e); }
  });

  // ---- Kirim tugas ke GenieACS ----
  async function postTask(s, id, body, o) {
    o = o || {};
    const q = [];
    if (o.timeoutMs) q.push('timeout=' + o.timeoutMs);
    if (o.connectionRequest !== false) q.push('connection_request');
    const url = `${s.url}/devices/${encodeURIComponent(id)}/tasks${q.length ? '?' + q.join('&') : ''}`;
    let r;
    try { r = await fetch(url, { method: 'POST', headers: authHeaders(s, true), body: JSON.stringify(body), signal: AbortSignal.timeout((o.timeoutMs || 3000) + 10000) }); } catch (e) { throw netError(e, s); }
    const text = await r.text();
    let parsed = null; try { parsed = JSON.parse(text); } catch (e) { /* bukan JSON */ }
    if (!r.ok) throw new Error((parsed && parsed.message) || text || `ACS merespon status ${r.status}`);
    if (parsed && parsed.fault) throw new Error((parsed.fault.detail && parsed.fault.detail.faultString) || parsed.fault.message || 'Perangkat menolak perintah (fault dari CPE)');
    return { status: r.status, queued: r.status === 202, result: parsed };
  }

  const validSsid = (v) => {
    const s = String(v);
    if (!s.trim()) return 'Nama WiFi tidak boleh kosong.';
    if (Buffer.byteLength(s, 'utf8') > 32) return 'Nama WiFi maksimal 32 karakter.';
    if (/[\u0000-\u001f\u007f]/.test(s)) return 'Nama WiFi mengandung karakter yang tidak valid.';
    return '';
  };
  const validPass = (v) => {
    const s = String(v);
    if (s.length < 8 || s.length > 63) return 'Sandi WiFi harus 8–63 karakter.';
    if (/[^\x20-\x7e]/.test(s)) return 'Sandi WiFi hanya boleh huruf, angka, dan simbol biasa (tanpa emoji/huruf khusus).';
    return '';
  };

  // ---- Ubah nama WiFi, sandi, dan status aktif ----
  app.post('/api/acs/devices/:id/wifi', async (req, res) => {
    try {
      const b = req.body || {};
      const band = b.band;
      if (!['2g', '5g'].includes(band)) return fail(res, 'Band harus "2g" atau "5g".', 400);
      const hasSsid = b.ssid !== undefined && b.ssid !== null;
      const hasPass = b.password !== undefined && b.password !== null && b.password !== '';
      const hasEnable = typeof b.enabled === 'boolean';
      if (!hasSsid && !hasPass && !hasEnable) return fail(res, 'Tidak ada perubahan yang dikirim.', 400);
      if (hasSsid) { const e = validSsid(b.ssid); if (e) return fail(res, e, 400); }
      if (hasPass) { const e = validPass(b.password); if (e) return fail(res, e, 400); }

      const r = await resolveDevice(req, res); if (!r) return;
      const det = analyze(r.doc, { detail: true });
      const w = det.wlans.find((x) => x.band === band && x.primary);
      const bandLabel = band === '2g' ? '2.4GHz' : '5GHz';
      if (!w) return fail(res, `WiFi ${bandLabel} tidak ditemukan di perangkat ini. Buat Virtual Parameter "ssid${band}" di GenieACS yang menunjuk ke parameter SSID aslinya.`, 404);

      const pv = [];
      if (hasSsid) pv.push([w.ssidPath, String(b.ssid), 'xsd:string']);
      if (hasPass) {
        if (!w.passPath) return fail(res, `Parameter sandi WiFi ${bandLabel} tidak ditemukan di perangkat ini. Buat Virtual Parameter "wifiPass${band}" di GenieACS, atau segarkan data perangkat lalu coba lagi.`, 404);
        pv.push([w.passPath, String(b.password), 'xsd:string']);
      }
      if (hasEnable) {
        if (!w.enablePath) return fail(res, `Parameter aktif/nonaktif WiFi ${bandLabel} tidak ditemukan di perangkat ini.`, 404);
        pv.push([w.enablePath, !!b.enabled, 'xsd:boolean']);
      }
      const out = await postTask(r.s, req.params.id, { name: 'setParameterValues', parameterValues: pv }, { timeoutMs: 15000 });
      cache.delete(r.s.key);
      const what = [hasSsid ? 'nama' : '', hasPass ? 'sandi' : '', hasEnable ? (b.enabled ? 'aktifkan' : 'nonaktifkan') : ''].filter(Boolean).join('+');
      audit(req, 'Ubah WiFi ONT', `${r.sum.serial} ${bandLabel} (${what})${r.sum.region ? ' [' + r.sum.region + ']' : ''}`); // sandi tidak pernah dicatat
      res.json({ ok: true, queued: out.queued });
    } catch (e) { fail(res, e); }
  });

  // ---- Segarkan data dari ONT (perangkat tersambung + redaman terbaru) ----
  app.post('/api/acs/devices/:id/refresh', async (req, res) => {
    try {
      const r = await resolveDevice(req, res); if (!r) return;
      const det = analyze(r.doc, { detail: true });
      const t = det.refreshTargets;
      const tasks = [];
      t.objects.forEach((o) => tasks.push({ name: 'refreshObject', objectName: o }));
      if (t.params.length) tasks.push({ name: 'getParameterValues', parameterNames: t.params });
      if (!tasks.length) return fail(res, 'Tidak ada data yang bisa disegarkan untuk perangkat ini.', 400);
      // Semua tugas diantrekan dulu; tugas terakhir memicu sesi ke ONT yang menjalankan semuanya berurutan
      let queued = false, failed = 0, lastErr = '';
      for (let i = 0; i < tasks.length; i++) {
        const last = i === tasks.length - 1;
        try {
          const o = await postTask(r.s, req.params.id, tasks[i], last ? { timeoutMs: 20000 } : { connectionRequest: false });
          if (last && o.queued) queued = true;
        } catch (e) { failed++; lastErr = e.message; }
      }
      cache.delete(r.s.key);
      if (failed === tasks.length) return fail(res, lastErr || 'Gagal menyegarkan data.', 502);
      res.json({ ok: true, queued, partial: failed > 0 });
    } catch (e) { fail(res, e); }
  });

  app.post('/api/acs/devices/:id/reboot', async (req, res) => {
    try {
      const r = await resolveDevice(req, res); if (!r) return;
      const out = await postTask(r.s, req.params.id, { name: 'reboot' }, { timeoutMs: 8000 });
      audit(req, 'Reboot ONT', `${r.sum.serial}${r.sum.region ? ' [' + r.sum.region + ']' : ''}`);
      res.json({ ok: true, queued: out.queued });
    } catch (e) { fail(res, e); }
  });

  // ---- Tetapkan wilayah perangkat (untuk ACS bersama) ----
  app.post('/api/acs/devices/:id/region', async (req, res) => {
    try {
      const region = String((req.body && req.body.region) || '').trim();
      const regs = rd('regions.json', []) || [];
      let canonical = '';
      if (region) {
        const hit = regs.find((x) => norm(x.name) === norm(region));
        if (!hit) return fail(res, 'Wilayah tidak ditemukan.', 400);
        if (!regionAllowed(req.user, hit.name)) return fail(res, 'Wilayah di luar akses akun Anda.', 403);
        canonical = hit.name;
      } else if (isScoped(req.user)) return fail(res, 'Pilih wilayah.', 400);
      const r = await resolveDevice(req, res); if (!r) return;
      const m = loadAssign();
      const k = `${r.s.key}|${req.params.id}`;
      if (canonical) m[k] = canonical; else delete m[k];
      wr('acs-assign.json', m);
      audit(req, 'Tetapkan wilayah ONT', `${r.sum.serial} → ${canonical || '(tanpa wilayah)'}`);
      res.json({ ok: true, region: canonical });
    } catch (e) { fail(res, e); }
  });

  // ---- Tes koneksi ACS (dipakai form Atur Wilayah) ----
  app.post('/api/acs/test', async (req, res) => {
    try {
      const b = req.body || {};
      let { url, user, password } = b;
      if (b.regionId) {
        const r = (rd('regions.json', []) || []).find((x) => x.id === b.regionId);
        if (!r) return fail(res, 'Wilayah tidak ditemukan.', 404);
        if (isScoped(req.user) && !regionAllowed(req.user, r.name)) return fail(res, 'Wilayah ini di luar akses akun Anda.', 403);
        if (!password && r.acs && (r.acs.user || '') === (user || '')) password = r.acs.password;
      } else if (isScoped(req.user)) return fail(res, 'Pilih wilayah dulu.', 400);
      url = normUrl(url);
      if (!url) return fail(res, 'Isi URL NBI GenieACS dulu.', 400);
      const s = { url, user: user || '', password: password || '' };
      const t0 = Date.now();
      const list = await nbi(s, '/devices?projection=_id', 12000);
      res.json({ ok: true, count: Array.isArray(list) ? list.length : 0, ms: Date.now() - t0 });
    } catch (e) { fail(res, e); }
  });

  // ---- Untuk alarm redaman di server.js (semua sumber, tanpa filter akun) ----
  let pppoeRegionCache = new Map();
  hooks.acsAllDevices = async (extraCfg) => {
    const fakeReq = { session: { acs: extraCfg && extraCfg.url ? extraCfg : null }, user: null };
    const g = await gather(fakeReq, false);
    try {
      const map = new Map();
      for (const d of g.data || []) {
        if (!d.region) continue;
        if (d.pppUsername) map.set(String(d.pppUsername).toLowerCase(), d.region);
        if (d.serial) map.set(String(d.serial).toLowerCase(), d.region);
      }
      pppoeRegionCache = map;
    } catch (e) { /* abaikan */ }
    return g.data;
  };
  // Wilayah untuk client PPPoE berdasarkan username yang terhubung ke ONT/ACS.
  hooks.pppoeRegion = (name) => pppoeRegionCache.get(String(name || '').toLowerCase()) || '';

  return { analyze, toDbm, rxLevel };
}

module.exports = setup;
module.exports.analyze = analyze;
module.exports.toDbm = toDbm;
module.exports.rxLevel = rxLevel;
module.exports.flatOf = flatOf;
