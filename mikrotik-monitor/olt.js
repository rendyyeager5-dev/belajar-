// Modul Monitoring OLT (read-only).
// Tiga mode sumber data:
//   1. Web Hioso  -> ambil halaman system.asp / oltOverview.asp / oltPortStatus.asp / onuAllPonOnuList.asp
//   2. SNMP v2c   -> GET/WALK generik (sysDescr, sysUpTime, sysName, ifTable)
//   3. SSH        -> jalankan satu perintah baca-saja (butuh paket opsional "ssh2")
// Semua kredensial disimpan di data/olts.json dan TIDAK pernah dikirim balik ke browser.
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const dgram = require('dgram');
const crypto = require('crypto');

const RX_WARN = -20;   // dBm: mulai waspada
const RX_BAD = -25;    // dBm: redaman buruk
const MAX_ONUS = 2000; // batas data ONU yang disimpan per OLT

// ====================== Util umum ======================
const str = (v) => String(v == null ? '' : v).trim();
const norm = (v) => str(v).toLowerCase();
const num = (v) => { const n = parseFloat(String(v == null ? '' : v).replace(',', '.')); return isFinite(n) ? n : null; };
const fail = (res, e, code = 500) => res.status(code).json({ ok: false, error: (e && e.message) || String(e) });
const clampInt = (v, def, min, max) => { const n = parseInt(v, 10); return isFinite(n) ? Math.max(min, Math.min(max, n)) : def; };

function chunk(arr, n) {
  const out = [];
  if (!Array.isArray(arr)) return out;
  for (let i = 0; i + n <= arr.length; i += n) out.push(arr.slice(i, i + n));
  return out;
}

// Ambil isi "new Array(...)" dari halaman web OLT tanpa eval (aman dari konten perangkat).
function splitJsArray(src) {
  const out = [];
  let i = 0;
  const s = String(src || '');
  while (i < s.length) {
    while (i < s.length && /[\s,]/.test(s[i])) i++;
    if (i >= s.length) break;
    if (s[i] === '"' || s[i] === "'") {
      const q = s[i++];
      let v = '';
      while (i < s.length && s[i] !== q) {
        if (s[i] === '\\' && i + 1 < s.length) {
          const c = s[++i];
          v += c === 'n' ? '\n' : c === 'r' ? '\r' : c === 't' ? '\t' : c;
          i++;
        } else v += s[i++];
      }
      i++;
      out.push(v);
    } else {
      let v = '';
      while (i < s.length && s[i] !== ',') v += s[i++];
      v = v.trim();
      if (v !== '') {
        const n = Number(v);
        out.push(isFinite(n) && /^-?\d+(\.\d+)?$/.test(v) ? n : v);
      }
    }
  }
  return out;
}

function extractArray(html, name) {
  const re = new RegExp('var\\s+' + name + '\\s*=\\s*new\\s+Array\\s*\\(([\\s\\S]*?)\\)\\s*;', 'i');
  const m = re.exec(String(html || ''));
  return m ? splitJsArray(m[1]) : null;
}

function baseUrl(raw) {
  let s = str(raw);
  if (!s) return '';
  if (!/^https?:\/\//i.test(s)) s = 'http://' + s;
  s = s.replace(/\/+$/, '');
  return s;
}

function httpText(url, headers, timeoutMs) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(url); } catch (e) { return reject(new Error('URL web OLT tidak valid.')); }
    if (!/^https?:$/.test(u.protocol)) return reject(new Error('Hanya URL http/https yang didukung.'));
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request({
      protocol: u.protocol,
      hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search,
      method: 'GET',
      headers,
      timeout: timeoutMs || 9000,
      rejectUnauthorized: false,
    }, (res) => {
      if (res.statusCode >= 400) {
        res.resume();
        return reject(new Error('HTTP ' + res.statusCode + ' dari ' + u.pathname));
      }
      const chunks = [];
      let size = 0;
      res.on('data', (c) => {
        size += c.length;
        if (size > 4 * 1024 * 1024) { res.destroy(); reject(new Error('Halaman OLT terlalu besar.')); return; }
        chunks.push(c);
      });
      res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    });
    req.on('timeout', () => req.destroy(new Error('Timeout koneksi ke OLT.')));
    req.on('error', reject);
    req.end();
  });
}

// ====================== BER / SNMP v2c minimal ======================
function berLen(n) {
  if (n < 128) return Buffer.from([n]);
  const a = [];
  while (n > 0) { a.unshift(n & 0xff); n = Math.floor(n / 256); }
  return Buffer.from([0x80 | a.length, ...a]);
}
function tlv(tag, body) { return Buffer.concat([Buffer.from([tag]), berLen(body.length), body]); }
function encInt(v) {
  v = Math.trunc(Number(v) || 0);
  if (v === 0) return tlv(0x02, Buffer.from([0]));
  const neg = v < 0;
  let n = Math.abs(v);
  const a = [];
  while (n > 0) { a.unshift(n & 0xff); n = Math.floor(n / 256); }
  if (!neg && (a[0] & 0x80)) a.unshift(0);
  if (neg) {
    // dua komplemen untuk angka negatif kecil (jarang dipakai)
    let carry = 1;
    for (let i = a.length - 1; i >= 0; i--) { a[i] = (~a[i] & 0xff) + carry; carry = a[i] > 0xff ? 1 : 0; a[i] &= 0xff; }
    if (!(a[0] & 0x80)) a.unshift(0xff);
  }
  return tlv(0x02, Buffer.from(a));
}
function encOid(oid) {
  const p = String(oid).replace(/^\./, '').split('.').map((x) => parseInt(x, 10) || 0);
  const body = [p[0] * 40 + p[1]];
  for (let i = 2; i < p.length; i++) {
    let n = p[i];
    const b = [n & 0x7f];
    n = Math.floor(n / 128);
    while (n > 0) { b.unshift((n & 0x7f) | 0x80); n = Math.floor(n / 128); }
    body.push(...b);
  }
  return tlv(0x06, Buffer.from(body));
}
function readLen(buf, off) {
  let l = buf[off++];
  if (l < 0x80) return { len: l, off };
  const n = l & 0x7f;
  if (!n || n > 4) throw new Error('Panjang BER tidak valid.');
  let v = 0;
  for (let i = 0; i < n; i++) v = v * 256 + buf[off++];
  return { len: v, off };
}
function readTlv(buf, off) {
  if (off >= buf.length) throw new Error('Data SNMP terpotong.');
  const tag = buf[off++];
  const L = readLen(buf, off);
  const start = L.off;
  const end = start + L.len;
  if (end > buf.length) throw new Error('Data SNMP terpotong.');
  return { tag, start, end, val: buf.subarray(start, end) };
}
function intVal(buf) {
  if (!buf.length) return 0;
  let v = 0;
  for (const b of buf) v = v * 256 + b;
  if (buf[0] & 0x80) v -= Math.pow(2, 8 * buf.length);
  return v;
}
function uintVal(buf) {
  let v = 0;
  for (const b of buf) v = v * 256 + b;
  return v;
}
function decodeOid(buf) {
  if (!buf.length) return '';
  const first = buf[0];
  const parts = [Math.floor(first / 40), first % 40];
  let v = 0;
  for (let i = 1; i < buf.length; i++) {
    v = v * 128 + (buf[i] & 0x7f);
    if (!(buf[i] & 0x80)) { parts.push(v); v = 0; }
  }
  return parts.join('.');
}
function decodeValue(tag, val) {
  switch (tag) {
    case 0x02: return intVal(val);
    case 0x04: {
      const s = val.toString('utf8');
      return /^[\x09\x0a\x0d\x20-\x7e]*$/.test(s) ? s : val.toString('hex');
    }
    case 0x06: return decodeOid(val);
    case 0x40: return [...val].join('.');
    case 0x41:
    case 0x42:
    case 0x43:
    case 0x46: return uintVal(val);
    case 0x05:
    case 0x80:
    case 0x81:
    case 0x82: return null;
    default: return val.toString('hex');
  }
}
function parseSnmpMessage(buf) {
  const msg = readTlv(buf, 0);
  let off = msg.start;
  off = readTlv(buf, off).end; // version
  off = readTlv(buf, off).end; // community
  const pdu = readTlv(buf, off);
  let p = pdu.start;
  const req = readTlv(buf, p); p = req.end;
  const err = readTlv(buf, p); p = err.end;
  const idx = readTlv(buf, p); p = idx.end;
  const vbl = readTlv(buf, p);
  const varbinds = [];
  let q = vbl.start;
  while (q < vbl.end) {
    const vb = readTlv(buf, q); q = vb.end;
    let r = vb.start;
    const oidT = readTlv(buf, r); r = oidT.end;
    const valT = readTlv(buf, r);
    varbinds.push({ oid: decodeOid(oidT.val), type: valT.tag, value: decodeValue(valT.tag, valT.val) });
  }
  return { tag: pdu.tag, requestId: intVal(req.val), errorStatus: intVal(err.val), errorIndex: intVal(idx.val), varbinds };
}

function snmpRequest(host, port, community, pduTag, oids, timeoutMs) {
  return new Promise((resolve, reject) => {
    const reqId = Math.floor(Math.random() * 0x7fffffff) || 1;
    const vbs = oids.map((o) => tlv(0x30, Buffer.concat([encOid(o), tlv(0x05, Buffer.alloc(0))])));
    const vbl = tlv(0x30, Buffer.concat(vbs));
    const pdu = tlv(pduTag, Buffer.concat([encInt(reqId), encInt(0), encInt(0), vbl]));
    const msg = tlv(0x30, Buffer.concat([encInt(1), tlv(0x04, Buffer.from(community || 'public')), pdu]));
    const sock = dgram.createSocket('udp4');
    let done = false;
    let tm = null;
    const finish = (err, val) => {
      if (done) return;
      done = true;
      if (tm) clearTimeout(tm);
      try { sock.close(); } catch (e) { /* abaikan */ }
      if (err) reject(err); else resolve(val);
    };
    tm = setTimeout(() => finish(new Error('Timeout SNMP ke ' + host + ':' + port)), timeoutMs || 4000);
    sock.on('error', (e) => finish(new Error('SNMP: ' + (e.message || e))));
    sock.on('message', (buf) => {
      try {
        const r = parseSnmpMessage(buf);
        if (r.requestId !== reqId) return; // balasan lama
        if (r.errorStatus) return finish(new Error('SNMP error ' + r.errorStatus));
        finish(null, r.varbinds);
      } catch (e) { finish(e); }
    });
    sock.send(msg, Number(port) || 161, host, (e) => { if (e) finish(new Error('SNMP: ' + (e.message || e))); });
  });
}

async function snmpGet(host, port, community, oids, timeoutMs) {
  const vbs = await snmpRequest(host, port, community, 0xA0, oids, timeoutMs);
  const map = {};
  vbs.forEach((v) => { map[String(v.oid).replace(/^\./, '')] = v.value; });
  return map;
}
async function snmpWalk(host, port, community, base, max, timeoutMs) {
  const out = [];
  let cur = String(base).replace(/^\./, '');
  const prefix = cur + '.';
  for (let i = 0; i < (max || 64); i++) {
    const vbs = await snmpRequest(host, port, community, 0xA1, [cur], timeoutMs);
    const v = vbs && vbs[0];
    if (!v || v.oid === null) break;
    if (!(v.oid === cur || v.oid.startsWith(prefix))) break;
    if (v.value === null) break;
    out.push(v);
    cur = v.oid;
    if (!v.oid.startsWith(prefix)) break;
  }
  return out;
}

function fmtTicks(t) {
  let sec = Math.floor((Number(t) || 0) / 100);
  const d = Math.floor(sec / 86400); sec %= 86400;
  const h = Math.floor(sec / 3600); sec %= 3600;
  const m = Math.floor(sec / 60);
  return (d ? d + 'h ' : '') + h + 'j ' + m + 'm';
}

// ====================== Poll: Web Hioso ======================
async function pollHioso(olt) {
  const w = olt.web || {};
  const base = baseUrl(w.url);
  if (!base) throw new Error('URL web OLT belum diisi.');
  const headers = { 'User-Agent': 'Pulse-OLT/1.0', Accept: 'text/html,application/xhtml+xml' };
  if (w.user || w.password) headers.Authorization = 'Basic ' + Buffer.from(String(w.user || '') + ':' + String(w.password || '')).toString('base64');
  const timeout = clampInt(olt.timeoutMs, 9000, 3000, 30000);
  const pages = ['system.asp', 'oltOverview.asp', 'oltPortStatus.asp', 'onuAllPonOnuList.asp'];
  const results = await Promise.allSettled(pages.map((p) => httpText(base + '/' + p, headers, timeout)));
  if (results[0].status !== 'fulfilled') throw (results[0].reason || new Error('Gagal membuka system.asp OLT.'));
  const html = (i) => (results[i] && results[i].status === 'fulfilled' ? results[i].value : '');

  const sys = extractArray(html(0), 'sysInfo') || [];
  const olts = chunk(extractArray(html(1), 'olttable') || [], 6).map((a) => ({
    id: str(a[0]), name: str(a[1]), mac: str(a[2]), version: str(a[3]),
    ponNum: num(a[4]), status: str(a[5]), up: /^up$/i.test(str(a[5])),
  }));
  const ports = chunk(extractArray(html(2), 'oltPortStatus') || [], 8).map((a) => ({
    id: str(a[0]), type: str(a[1]), admin: str(a[2]), link: str(a[3]),
    autoNeg: str(a[4]), speed: str(a[5]), duplex: str(a[6]), flow: str(a[7]),
    up: /linkup/i.test(str(a[3])),
  }));
  const onus = chunk(extractArray(html(3), 'onutable') || [], 18).map((a) => {
    const id = str(a[0]);
    const parts = id.split(':');
    const rx = num(a[11]);
    const tx = num(a[10]);
    const temperature = num(a[7]);
    return {
      id, pon: parts[0] || '', onu: parts[1] || '',
      name: str(a[1]), mac: str(a[2]), status: str(a[3]),
      online: /^up$/i.test(str(a[3])),
      version: str(a[4]), chipId: str(a[5]), ports: str(a[6]),
      temperature: temperature,
      txPower: tx, rxPower: rx,
      runningSec: num(a[12]), offlineCount: num(a[13]),
      dyingGasp: num(a[14]) === 1, rtt: num(a[15]),
      registerTime: str(a[16]), deregisterTime: str(a[17]),
      rxLevel: rx == null ? '' : (rx <= RX_BAD ? 'bad' : rx <= RX_WARN ? 'warn' : 'good'),
    };
  }).slice(0, MAX_ONUS);

  const system = {
    vendor: 'Hioso',
    name: str(sys[0]) || str(olt.name),
    type: str(sys[1]),
    location: str(sys[2]),
    model: str(sys[3]) || str(olt.model),
    firmware: [str(sys[4]), str(sys[5])].filter(Boolean).join(' '),
    mac: str(sys[6]),
    serial: str(sys[7]),
    ip: str(sys[8]),
    uptime: str(sys[9]),
    cpu: num(sys[10]),
    mem: num(sys[11]),
  };
  const summary = {
    onuTotal: onus.length,
    onuOnline: onus.filter((o) => o.online).length,
    onuOffline: onus.filter((o) => !o.online).length,
    rxBad: onus.filter((o) => o.rxLevel === 'bad').length,
    rxWarn: onus.filter((o) => o.rxLevel === 'warn').length,
    ponTotal: new Set(onus.map((o) => o.pon).filter(Boolean)).size,
    portTotal: ports.length,
    portUp: ports.filter((p) => p.up).length,
  };
  return { system, ports, onus, summary, extra: { olts } };
}

// ====================== Poll: SNMP generik ======================
async function pollSnmp(olt) {
  const s = olt.snmp || {};
  const host = str(s.host);
  if (!host) throw new Error('Host SNMP belum diisi.');
  const port = clampInt(s.port, 161, 1, 65535);
  const community = str(s.community) || 'public';
  if (str(s.version) === '3') throw new Error('SNMP v3 belum didukung; gunakan v2c (community read-only).');
  const timeout = clampInt(olt.timeoutMs, 4500, 1500, 15000);
  const sys = await snmpGet(host, port, community, [
    '1.3.6.1.2.1.1.1.0', // sysDescr
    '1.3.6.1.2.1.1.2.0', // sysObjectID
    '1.3.6.1.2.1.1.3.0', // sysUpTime
    '1.3.6.1.2.1.1.5.0', // sysName
    '1.3.6.1.2.1.2.1.0', // ifNumber
  ], timeout);

  let ports = [];
  try {
    const [descr, oper, admin] = await Promise.all([
      snmpWalk(host, port, community, '1.3.6.1.2.1.2.2.1.2', 64, timeout),
      snmpWalk(host, port, community, '1.3.6.1.2.1.2.2.1.8', 64, timeout),
      snmpWalk(host, port, community, '1.3.6.1.2.1.2.2.1.7', 64, timeout).catch(() => []),
    ]);
    const operMap = {}; oper.forEach((v) => { operMap[v.oid] = v.value; });
    const adminMap = {}; admin.forEach((v) => { adminMap[v.oid] = v.value; });
    ports = descr.map((v) => {
      const st = operMap[v.oid];
      const ad = adminMap[v.oid];
      return {
        id: String(v.oid).split('.').pop(),
        name: str(v.value),
        type: '',
        admin: ad === 1 ? 'Enable' : ad === 2 ? 'Disable' : '',
        link: st === 1 ? 'LinkUp' : st === 2 ? 'LinkDown' : st == null ? '' : 'Status ' + st,
        up: st === 1,
        speed: '', duplex: '', flow: '',
      };
    });
  } catch (e) { /* ifTable tidak wajib */ }

  const system = {
    vendor: str(olt.brand) || 'SNMP',
    name: str(sys['1.3.6.1.2.1.1.5.0']) || str(olt.name),
    type: '',
    location: '',
    model: str(olt.model),
    firmware: '',
    mac: '',
    serial: '',
    ip: host,
    uptime: sys['1.3.6.1.2.1.1.3.0'] != null ? fmtTicks(sys['1.3.6.1.2.1.1.3.0']) : '',
    cpu: null,
    mem: null,
    descr: str(sys['1.3.6.1.2.1.1.1.0']),
    objectId: str(sys['1.3.6.1.2.1.1.2.0']),
    ifNumber: num(sys['1.3.6.1.2.1.2.1.0']),
  };
  const summary = {
    onuTotal: null,
    onuOnline: null,
    onuOffline: null,
    rxBad: 0,
    rxWarn: 0,
    ponTotal: null,
    portTotal: ports.length || num(sys['1.3.6.1.2.1.2.1.0']) || 0,
    portUp: ports.filter((p) => p.up).length,
  };
  return { system, ports, onus: [], summary, extra: {} };
}

// ====================== Poll: SSH (opsional) ======================
async function pollSsh(olt) {
  const s = olt.ssh || {};
  const host = str(s.host);
  if (!host) throw new Error('Host SSH belum diisi.');
  let ssh2;
  try { ssh2 = require('ssh2'); } catch (e) { throw new Error('Mode SSH belum siap: paket "ssh2" belum terpasang di server.'); }
  const port = clampInt(s.port, 22, 1, 65535);
  const command = str(s.command) || 'show onu all';
  const timeout = clampInt(olt.timeoutMs, 15000, 5000, 60000);
  const output = await new Promise((resolve, reject) => {
    const conn = new ssh2.Client();
    let done = false;
    let buf = '';
    const finish = (err, val) => {
      if (done) return;
      done = true;
      clearTimeout(tm);
      try { conn.end(); } catch (e) { /* abaikan */ }
      if (err) reject(err); else resolve(val);
    };
    const tm = setTimeout(() => finish(new Error('Timeout SSH ke ' + host + ':' + port)), timeout);
    conn.on('ready', () => {
      conn.exec(command, (err, stream) => {
        if (err) return finish(err);
        stream.on('data', (d) => { buf += d.toString('utf8'); if (buf.length > 200000) buf = buf.slice(0, 200000); });
        stream.stderr.on('data', (d) => { buf += d.toString('utf8'); });
        stream.on('close', () => finish(null, buf));
      });
    });
    conn.on('error', (e) => finish(new Error('SSH: ' + (e.message || e))));
    conn.on('keyboard-interactive', (name, instr, lang, prompts, done) => {
      try { done((prompts || []).map(() => String(s.password || ''))); } catch (e) { /* abaikan */ }
    });
    conn.connect({
      host, port, username: str(s.user) || 'admin', password: String(s.password || ''),
      readyTimeout: timeout, tryKeyboard: true,
    });
  });
  const system = { vendor: str(olt.brand) || 'SSH', name: str(olt.name), model: str(olt.model), ip: host, uptime: '', cpu: null, mem: null };
  const text = String(output || '').trim();
  const summary = { onuTotal: null, onuOnline: null, onuOffline: null, rxBad: 0, rxWarn: 0, ponTotal: null, portTotal: 0, portUp: 0 };
  return { system, ports: [], onus: [], summary, extra: { sshOutput: text.slice(0, 20000) } };
}

// ====================== Poll orkestrasi ======================
function hasWeb(o) { return !!(o.web && o.web.url); }
function hasSnmp(o) { return !!(o.snmp && o.snmp.host); }
function hasSsh(o) { return !!(o.ssh && o.ssh.host); }

async function runPoll(olt) {
  const started = Date.now();
  const mode = ['auto', 'web', 'snmp', 'ssh'].includes(str(olt.mode)) ? str(olt.mode) : 'auto';
  const attempts = [];
  if (mode === 'web' || mode === 'auto') {
    if (hasWeb(olt) && olt.web.enabled !== false) attempts.push(['web', pollHioso]);
    else if (mode === 'web') attempts.push(['web', pollHioso]);
  }
  if (mode === 'snmp' || mode === 'auto') {
    if (hasSnmp(olt) && olt.snmp.enabled !== false) attempts.push(['snmp', pollSnmp]);
    else if (mode === 'snmp') attempts.push(['snmp', pollSnmp]);
  }
  if (mode === 'ssh' || mode === 'auto') {
    if (hasSsh(olt) && olt.ssh.enabled !== false) attempts.push(['ssh', pollSsh]);
    else if (mode === 'ssh') attempts.push(['ssh', pollSsh]);
  }
  if (!attempts.length) {
    return { ok: false, ts: new Date().toISOString(), modeUsed: '', ms: Date.now() - started, error: 'Belum ada sumber monitoring yang aktif (web/SNMP/SSH).', system: null, ports: [], onus: [], summary: null, extra: {} };
  }

  const errors = [];
  for (const [name, fn] of attempts) {
    try {
      const r = await fn(olt);
      return {
        ok: true, ts: new Date().toISOString(), modeUsed: name, ms: Date.now() - started,
        error: '', system: r.system, ports: r.ports || [], onus: r.onus || [], summary: r.summary,
        extra: r.extra || {},
      };
    } catch (e) {
      errors.push(name.toUpperCase() + ': ' + ((e && e.message) || e));
    }
  }
  return {
    ok: false, ts: new Date().toISOString(), modeUsed: attempts.map((a) => a[0]).join('+'), ms: Date.now() - started,
    error: errors.join(' | '), system: null, ports: [], onus: [], summary: null, extra: {},
  };
}

function statusSummary(st) {
  if (!st) return null;
  return {
    ok: !!st.ok, ts: st.ts, modeUsed: st.modeUsed || '', ms: st.ms || 0,
    error: st.error || '', system: st.system || null, summary: st.summary || null,
    extra: st.extra && st.extra.olts ? { olts: st.extra.olts } : undefined,
  };
}

// ====================== Modul server ======================
function setup(ctx) {
  const { app, dataDir, regionAllowed } = ctx;
  const audit = (...a) => { try { return ctx.audit(...a); } catch (e) { return undefined; } };
  const isScoped = (u) => !!u && (u.role !== 'admin' || (u.regions || []).length > 0);

  const loadJson = (f, d) => { try { return JSON.parse(fs.readFileSync(path.join(dataDir, f), 'utf8')); } catch (e) { return d; } };
  const saveJson = (f, v) => { fs.mkdirSync(dataDir, { recursive: true }); fs.writeFileSync(path.join(dataDir, f), JSON.stringify(v, null, 2)); };
  const loadOlts = () => { const a = loadJson('olts.json', []); return Array.isArray(a) ? a : []; };
  const saveOlts = (a) => saveJson('olts.json', a);
  const loadRegions = () => { const a = loadJson('regions.json', []); return Array.isArray(a) ? a.map((r) => str(r && r.name)).filter(Boolean) : []; };

  const cache = new Map();
  try {
    const saved = loadJson('olt-status.json', {});
    Object.keys(saved || {}).forEach((k) => cache.set(k, saved[k]));
  } catch (e) { /* abaikan */ }
  let saveStatusTimer = null;
  function persistStatus() {
    if (saveStatusTimer) return;
    saveStatusTimer = setTimeout(() => {
      saveStatusTimer = null;
      const obj = {};
      cache.forEach((v, k) => { obj[k] = v; });
      try { saveJson('olt-status.json', obj); } catch (e) { /* abaikan */ }
    }, 1500);
    if (saveStatusTimer.unref) saveStatusTimer.unref();
  }

  const canSee = (user, olt) => !isScoped(user) || (olt.region && regionAllowed(user, olt.region));
  const pickSecret = (next, prev) => {
    const s = String(next == null ? '' : next);
    if (s === '' || /^[*\u2022]+$/.test(s)) return String(prev == null ? '' : prev);
    return s;
  };

  function publicOlt(o) {
    return {
      id: o.id, name: o.name || '', region: o.region || '', brand: o.brand || '', model: o.model || '',
      mode: o.mode || 'auto', enabled: o.enabled !== false, timeoutMs: o.timeoutMs || 9000,
      createdAt: o.createdAt || '', updatedAt: o.updatedAt || '',
      web: { enabled: !!(o.web && o.web.enabled), url: (o.web && o.web.url) || '', user: (o.web && o.web.user) || '', hasPassword: !!(o.web && o.web.password) },
      snmp: { enabled: !!(o.snmp && o.snmp.enabled), host: (o.snmp && o.snmp.host) || '', port: (o.snmp && o.snmp.port) || 161, version: (o.snmp && o.snmp.version) || '2c', hasCommunity: !!(o.snmp && o.snmp.community) },
      ssh: { enabled: !!(o.ssh && o.ssh.enabled), host: (o.ssh && o.ssh.host) || '', port: (o.ssh && o.ssh.port) || 22, user: (o.ssh && o.ssh.user) || '', hasPassword: !!(o.ssh && o.ssh.password), command: (o.ssh && o.ssh.command) || 'show onu all' },
    };
  }

  function cleanConfig(body, prev) {
    const b = body || {};
    const p = prev || {};
    const web = b.web || {};
    const snmp = b.snmp || {};
    const ssh = b.ssh || {};
    const mode = ['auto', 'web', 'snmp', 'ssh'].includes(str(b.mode)) ? str(b.mode) : (p.mode || 'auto');
    const pwName = str(b.name);
    if (!pwName) throw new Error('Nama OLT wajib diisi.');
    const cfg = {
      id: p.id || str(b.id) || crypto.randomUUID(),
      name: pwName.slice(0, 120),
      region: str(b.region != null ? b.region : p.region).slice(0, 120),
      brand: str(b.brand != null ? b.brand : p.brand).slice(0, 60),
      model: str(b.model != null ? b.model : p.model).slice(0, 80),
      mode,
      enabled: b.enabled !== false,
      timeoutMs: clampInt(b.timeoutMs != null ? b.timeoutMs : p.timeoutMs, 9000, 3000, 60000),
      web: {
        enabled: web.enabled != null ? !!web.enabled : !!(p.web && p.web.enabled),
        url: baseUrl(web.url != null ? web.url : (p.web && p.web.url)),
        user: str(web.user != null ? web.user : (p.web && p.web.user)).slice(0, 120),
        password: pickSecret(web.password, p.web && p.web.password),
      },
      snmp: {
        enabled: snmp.enabled != null ? !!snmp.enabled : !!(p.snmp && p.snmp.enabled),
        host: str(snmp.host != null ? snmp.host : (p.snmp && p.snmp.host)).slice(0, 190),
        port: clampInt(snmp.port != null ? snmp.port : (p.snmp && p.snmp.port), 161, 1, 65535),
        community: pickSecret(snmp.community, p.snmp && p.snmp.community).slice(0, 80),
        version: str(snmp.version != null ? snmp.version : (p.snmp && p.snmp.version)) === '3' ? '3' : '2c',
      },
      ssh: {
        enabled: ssh.enabled != null ? !!ssh.enabled : !!(p.ssh && p.ssh.enabled),
        host: str(ssh.host != null ? ssh.host : (p.ssh && p.ssh.host)).slice(0, 190),
        port: clampInt(ssh.port != null ? ssh.port : (p.ssh && p.ssh.port), 22, 1, 65535),
        user: str(ssh.user != null ? ssh.user : (p.ssh && p.ssh.user)).slice(0, 120),
        password: pickSecret(ssh.password, p.ssh && p.ssh.password),
        command: str(ssh.command != null ? ssh.command : (p.ssh && p.ssh.command)).slice(0, 300) || 'show onu all',
      },
      createdAt: p.createdAt || new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    if (cfg.region && !loadRegions().some((r) => norm(r) === norm(cfg.region))) throw new Error('Wilayah "' + cfg.region + '" tidak dikenal.');
    const webOk = cfg.web.enabled && cfg.web.url;
    const snmpOk = cfg.snmp.enabled && cfg.snmp.host;
    const sshOk = cfg.ssh.enabled && cfg.ssh.host;
    if (!webOk && !snmpOk && !sshOk) throw new Error('Aktifkan minimal satu sumber (Web/SNMP/SSH) dan isi host/URL-nya.');
    if (cfg.mode === 'web' && !webOk) throw new Error('Mode Web dipilih, tetapi URL web belum diisi/diaktifkan.');
    if (cfg.mode === 'snmp' && !snmpOk) throw new Error('Mode SNMP dipilih, tetapi host SNMP belum diisi/diaktifkan.');
    if (cfg.mode === 'ssh' && !sshOk) throw new Error('Mode SSH dipilih, tetapi host SSH belum diisi/diaktifkan.');
    return cfg;
  }

  function getStored(id) { return loadOlts().find((o) => o.id === id) || null; }

  function resolveTestConfig(body) {
    const b = body || {};
    const prev = b.id ? getStored(str(b.id)) : null;
    return cleanConfig(b, prev);
  }

  // ---- CRUD ----
  app.get('/api/olt', (req, res) => {
    try {
      const all = loadOlts().filter((o) => canSee(req.user, o));
      const data = all.map((o) => ({ ...publicOlt(o), status: statusSummary(cache.get(o.id) || null) }));
      res.json({ ok: true, data, regions: loadRegions().filter((r) => !isScoped(req.user) || regionAllowed(req.user, r)) });
    } catch (e) { fail(res, e); }
  });

  app.get('/api/olt/:id', (req, res) => {
    try {
      const o = getStored(req.params.id);
      if (!o) return fail(res, 'OLT tidak ditemukan.', 404);
      if (!canSee(req.user, o)) return fail(res, 'OLT di luar akses akun Anda.', 403);
      res.json({ ok: true, data: { ...publicOlt(o), status: cache.get(o.id) || null } });
    } catch (e) { fail(res, e); }
  });

  app.post('/api/olt', (req, res) => {
    try {
      if (isScoped(req.user)) return fail(res, 'Hanya admin semua wilayah yang boleh menambah/mengubah OLT.', 403);
      const body = req.body || {};
      const prev = body.id ? getStored(str(body.id)) : null;
      if (body.id && !prev) return fail(res, 'OLT tidak ditemukan.', 404);
      const cfg = cleanConfig(body, prev);
      const all = loadOlts();
      const i = all.findIndex((o) => o.id === cfg.id);
      if (i >= 0) all[i] = cfg; else all.push(cfg);
      saveOlts(all);
      audit(req, i >= 0 ? 'Ubah OLT' : 'Tambah OLT', cfg.name + (cfg.region ? ' [' + cfg.region + ']' : '') + ' mode ' + cfg.mode);
      res.json({ ok: true, data: publicOlt(cfg) });
    } catch (e) { fail(res, e, 400); }
  });

  app.delete('/api/olt/:id', (req, res) => {
    try {
      if (isScoped(req.user)) return fail(res, 'Hanya admin semua wilayah yang boleh menghapus OLT.', 403);
      const o = getStored(req.params.id);
      if (!o) return fail(res, 'OLT tidak ditemukan.', 404);
      saveOlts(loadOlts().filter((x) => x.id !== o.id));
      cache.delete(o.id);
      persistStatus();
      audit(req, 'Hapus OLT', o.name + (o.region ? ' [' + o.region + ']' : ''));
      res.json({ ok: true });
    } catch (e) { fail(res, e); }
  });

  app.post('/api/olt/test', async (req, res) => {
    try {
      if (isScoped(req.user)) return fail(res, 'Hanya admin semua wilayah yang boleh mengetes OLT.', 403);
      const cfg = resolveTestConfig(req.body || {});
      const st = await runPoll(cfg);
      res.json({ ok: true, reachable: !!st.ok, status: statusSummary(st), error: st.error || '' });
    } catch (e) { fail(res, e, 400); }
  });

  app.post('/api/olt/:id/poll', async (req, res) => {
    try {
      const o = getStored(req.params.id);
      if (!o) return fail(res, 'OLT tidak ditemukan.', 404);
      if (!canSee(req.user, o)) return fail(res, 'OLT di luar akses akun Anda.', 403);
      const st = await runPoll(o);
      cache.set(o.id, st);
      persistStatus();
      res.json({ ok: true, data: { ...publicOlt(o), status: st } });
    } catch (e) { fail(res, e); }
  });

  // ---- Poller periodik (read-only) ----
  let running = false;
  async function pollAll() {
    if (running) return;
    running = true;
    try {
      const list = loadOlts().filter((o) => o.enabled !== false);
      let i = 0;
      const worker = async () => {
        while (i < list.length) {
          const o = list[i++];
          const st = await runPoll(o).catch((e) => ({ ok: false, ts: new Date().toISOString(), error: (e && e.message) || String(e), system: null, ports: [], onus: [], summary: null, extra: {} }));
          cache.set(o.id, st);
        }
      };
      await Promise.all([worker(), worker(), worker()]); // maksimal 3 OLT bersamaan
      if (list.length) persistStatus();
    } finally { running = false; }
  }
  const pollSec = clampInt(process.env.OLT_POLL_SEC, 120, 30, 3600);
  const boot = setTimeout(() => { pollAll().catch(() => {}); }, 25000);
  if (boot.unref) boot.unref();
  const timer = setInterval(() => { pollAll().catch(() => {}); }, pollSec * 1000);
  if (timer.unref) timer.unref();

  // Info untuk modul lain / alarm (opsional)
  ctx.hooks.oltStatuses = () => { const out = []; cache.forEach((v, k) => out.push({ id: k, ...statusSummary(v) })); return out; };

  return { pollAll, runPoll, cache };
}

module.exports = setup;
module.exports.runPoll = runPoll;
module.exports.pollHioso = pollHioso;
module.exports.pollSnmp = pollSnmp;
module.exports._test = { splitJsArray, extractArray, snmpRequest, parseSnmpMessage, baseUrl };
