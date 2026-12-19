'use strict';
// billing-core.js - util bersama billing (dipakai modul server & portal pelanggan).
// Tidak menyimpan state di memori; semua data dibaca/ditulis dari dataDir tenant.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const PERIOD_RE = /^\d{4}-\d{2}$/;
const MONTHS = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];

const todayIso = () => new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 10);
const nowIso = () => new Date().toISOString();
const rp = (n) => 'Rp ' + Number(n || 0).toLocaleString('id-ID');
const money = (v) => {
  const n = Math.round(Number(String(v == null ? '' : v).replace(/[^\d.-]/g, '')));
  return Number.isFinite(n) ? n : NaN;
};
const plusDays = (iso, n) => {
  const m = DATE_RE.exec(String(iso || ''));
  if (!m) return '';
  const [y, mo, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(y, mo - 1, d + n)).toISOString().slice(0, 10);
};
const addMonth = (iso) => {
  const m = DATE_RE.exec(String(iso || ''));
  if (!m) return '';
  const [y, mo, d] = iso.split('-').map(Number);
  const t = new Date(Date.UTC(y, mo - 1, 1));
  const last = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate();
  t.setUTCDate(Math.min(d, last));
  return t.toISOString().slice(0, 10);
};
const perLabel = (p) => {
  const m = /^(\d{4})-(\d{2})$/.exec(String(p || ''));
  return m ? `${MONTHS[+m[2] - 1]} ${m[1]}` : String(p || '');
};

function readJson(dir, file, def) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
  } catch (e) {
    return def;
  }
}
function writeJson(dir, file, val) {
  fs.mkdirSync(dir, { recursive: true });
  const p = path.join(dir, file);
  const tmp = p + '.tmp-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(16).slice(2, 6);
  fs.writeFileSync(tmp, JSON.stringify(val, null, 2));
  try {
    fs.renameSync(tmp, p);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (_) { /* abaikan */ }
    fs.writeFileSync(p, JSON.stringify(val, null, 2));
  }
}

// Profil isolir/expired mengikuti profil router aktif (mis. prof-expire / EXPIRE_PULSE / EXPIRE)
// atau pola nama profil expire/isolir.
function isIsolirProfile(profile, router) {
  const s = String(profile || '').trim();
  if (!s) return false;
  const cfg = String((router && router.isolirProfile) || '').trim();
  if (cfg && s.toLowerCase() === cfg.toLowerCase()) return true;
  if (/(expire|isolir)/i.test(s)) return true;
  const env = String(process.env.ISOLIR_PROFILE || '').trim();
  return !!env && s.toLowerCase() === env.toLowerCase();
}

// Tandai invoice lunas + catat pembayaran ke finance.json (dipakai gateway, rekonsiliasi bank,
// persetujuan bukti transfer portal). Aman dipanggil berulang: invoice yang sudah lunas tidak diproses ulang.
function markInvoicePaid(dir, invoiceId, opts) {
  opts = opts || {};
  const iv = readJson(dir, 'invoices.json', null);
  if (!iv || !Array.isArray(iv.items)) return { ok: false, error: 'Data invoice belum ada di tenant ini.' };
  const inv = iv.items.find((x) => x.id === invoiceId || x.code === invoiceId);
  if (!inv) return { ok: false, error: 'Invoice tidak ditemukan.' };
  if (inv.status === 'paid') return { ok: true, already: true, invoice: inv, payment: null };

  const amount = opts.amount === undefined || opts.amount === '' ? Math.round(Number(inv.total) || 0) : money(opts.amount);
  if (!(amount > 0)) return { ok: false, error: 'Nominal pembayaran tidak valid.' };
  if (Math.round(Number(inv.total) || 0) !== amount) {
    return { ok: false, error: `Nominal pembayaran (${rp(amount)}) tidak sama dengan total invoice (${rp(inv.total)}).` };
  }

  const date = DATE_RE.test(String(opts.date || '')) ? opts.date : todayIso();
  const method = String(opts.method || 'Transfer Bank').trim().slice(0, 30) || 'Transfer Bank';
  const by = String(opts.by || 'sistem').trim().slice(0, 60) || 'sistem';
  const noteBase = String(opts.note || '').trim().slice(0, 170);

  const finFile = 'finance.json';
  const finRaw = readJson(dir, finFile, null) || {};
  const fin = {
    payments: Array.isArray(finRaw.payments) ? finRaw.payments : [],
    expenses: Array.isArray(finRaw.expenses) ? finRaw.expenses : [],
    agents: Array.isArray(finRaw.agents) ? finRaw.agents : [],
    assign: finRaw.assign && typeof finRaw.assign === 'object' ? finRaw.assign : {},
    settlements: Array.isArray(finRaw.settlements) ? finRaw.settlements : [],
  };
  const agent = fin.agents.find((a) => a.id === fin.assign[inv.username]);
  const commission = agent ? Math.min(Number(inv.total) || 0, Math.round(agent.commissionType === 'flat' ? (Number(agent.commissionValue) || 0) : ((Number(inv.total) || 0) * (Number(agent.commissionValue) || 0)) / 100)) : 0;
  const p = {
    id: crypto.randomUUID(),
    username: inv.username,
    name: inv.name || '',
    region: inv.region || '',
    profile: inv.profile || '',
    amount,
    date,
    period: inv.period || date.slice(0, 7),
    method,
    note: `Invoice ${inv.code}` + (noteBase ? ' - ' + noteBase : ''),
    agentId: agent ? agent.id : '',
    commission,
    invoiceId: inv.id,
    invoiceCode: inv.code,
    by,
    createdAt: nowIso(),
  };
  if (opts.provider) p.provider = String(opts.provider).slice(0, 40);
  if (opts.providerRef) p.providerRef = String(opts.providerRef).slice(0, 120);

  // Perpanjang jatuh tempo: aturan sama dengan invoice.js pay route.
  if (opts.extend !== false && inv.type === 'Perpanjangan' && !inv.noExtend) {
    const dueMap = readJson(dir, 'due.json', {});
    const cur = DATE_RE.test(String(dueMap[inv.username] || '')) ? dueMap[inv.username] : '';
    const rule = opts.dueRule || null;
    const base = rule && rule.period === 'active'
      ? date
      : (rule && rule.shift === false && cur ? cur : (cur && cur >= todayIso() ? cur : todayIso()));
    dueMap[inv.username] = addMonth(base);
    writeJson(dir, 'due.json', dueMap);
    p.newDue = dueMap[inv.username];
    inv.newDue = dueMap[inv.username];
  }

  fin.payments.push(p);
  writeJson(dir, finFile, fin);

  inv.status = 'paid';
  inv.paidAt = date;
  inv.paidAtIso = nowIso();
  inv.method = method;
  inv.paymentId = p.id;
  inv.paidBy = by;
  if (opts.provider) inv.provider = String(opts.provider).slice(0, 40);
  if (opts.providerRef) inv.providerRef = String(opts.providerRef).slice(0, 120);
  if (noteBase) inv.note = String(noteBase).slice(0, 200);
  writeJson(dir, 'invoices.json', iv);

  return { ok: true, invoice: inv, payment: p };
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

// Kembalikan profil PPPoE pelanggan dari profil isolir ke profil paket asal (expired.json).
// opts: { dataDir, extraDirs?, routers, username, region, connectWithCreds, rosWrite, safeClose, fallbackProfile }
async function autoUnisolir(opts) {
  opts = opts || {};
  const dir = opts.dataDir;
  const username = String(opts.username || '').trim();
  if (!dir || !username) return { ok: false, changed: false, error: 'Data auto un-isolir tidak lengkap.' };
  const norm = (x) => String(x || '').trim().toLowerCase();
  const dirs = [dir].concat(Array.isArray(opts.extraDirs) ? opts.extraDirs : []).filter(Boolean);
  const normOrig = (v) => {
    if (typeof v === 'string') return v.trim();
    if (v && typeof v === 'object') return String(v.profile || v.originalProfile || v.pkg || '').trim();
    return '';
  };
  const origOf = () => {
    const m = readJson(dir, 'expired.json', {});
    if (m && Object.prototype.hasOwnProperty.call(m, username)) return normOrig(m[username]);
    for (const d of dirs.slice(1)) {
      const o = readJson(d, 'expired.json', {});
      if (o && Object.prototype.hasOwnProperty.call(o, username)) return normOrig(o[username]);
    }
    return '';
  };
  const removeOrig = () => {
    for (const d of dirs) {
      const m = readJson(d, 'expired.json', {});
      if (m && Object.prototype.hasOwnProperty.call(m, username)) {
        delete m[username];
        try { writeJson(d, 'expired.json', m); } catch (e) { /* abaikan */ }
      }
    }
  };

  const routers = (Array.isArray(opts.routers) ? opts.routers : []).filter((r) => r && r.enabled !== false && r.host);
  const region = norm(opts.region);
  const ordered = region
    ? [...routers.filter((r) => norm(r.region) === region), ...routers.filter((r) => norm(r.region) !== region)]
    : routers;
  if (!ordered.length) return { ok: false, changed: false, error: 'Tidak ada router aktif untuk auto un-isolir.' };

  let lastErr = '';
  for (const router of ordered) {
    let conn = null;
    try {
      const creds = { host: router.host, user: router.user, password: router.password || '', port: router.port, ssl: !!router.ssl };
      conn = await Promise.race([
        opts.connectWithCreds(creds),
        sleep(9000).then(() => { throw new Error('koneksi router timeout'); }),
      ]);
      const rows = await opts.rosWrite(conn, '/ppp/secret/print', ['?name=' + username, '=.proplist=.id,name,profile,disabled'], 10000);
      if (!rows || !rows.length) {
        if (conn) opts.safeClose(conn);
        conn = null;
        continue;
      }
      const row = rows[0];
      if (!isIsolirProfile(row.profile, router)) {
        if (conn) opts.safeClose(conn);
        return { ok: true, changed: false, reason: 'tidak sedang terisolir', profile: row.profile || '', router: router.label || router.host };
      }
      if (row.disabled === 'true') {
        if (conn) opts.safeClose(conn);
        return { ok: false, changed: false, error: 'Pelanggan berstatus dihentikan (disabled); aktifkan manual di menu Pelanggan.' };
      }
      let orig = origOf();
      if (!orig || isIsolirProfile(orig, router)) orig = String(opts.fallbackProfile || '').trim();
      if (!orig || isIsolirProfile(orig, router)) {
        if (conn) opts.safeClose(conn);
        return { ok: false, changed: false, error: 'Profil paket asal tidak diketahui; ubah profil pelanggan lewat menu Edit.' };
      }
      await opts.rosWrite(conn, '/ppp/secret/set', ['=.id=' + row['.id'], '=profile=' + orig], 10000);
      try {
        const act = await opts.rosWrite(conn, '/ppp/active/print', ['=.proplist=.id,name'], 8000);
        for (const x of (act || []).filter((a) => a.name === username)) {
          await opts.rosWrite(conn, '/ppp/active/remove', ['=.id=' + x['.id']], 8000).catch(() => {});
        }
      } catch (e) { /* pemutusan sesi opsional */ }
      opts.safeClose(conn);
      conn = null;
      removeOrig();
      return { ok: true, changed: true, profile: orig, router: router.label || router.host };
    } catch (e) {
      lastErr = (e && e.message) || String(e);
      if (conn) { try { opts.safeClose(conn); } catch (_) { /* abaikan */ } }
    }
  }
  return { ok: false, changed: false, error: lastErr || 'Pelanggan tidak ditemukan di router yang terjangkau.' };
}

// ---------- Parser mutasi bank (CSV/TSV) ----------
function parseAmount(raw) {
  let s = String(raw == null ? '' : raw).trim();
  if (!s) return NaN;
  let neg = false;
  if (/^\(.*\)$/.test(s)) { neg = true; s = s.slice(1, -1); }
  if (/-/.test(s) && !/^\D*$/.test(s)) {
    if (/^-/.test(s) || /-$/.test(s)) neg = true;
  }
  s = s.replace(/Rp/ig, '').replace(/\s/g, '').replace(/[^\d.,-]/g, '');
  if (!s) return NaN;
  if (s.includes('.') && s.includes(',')) {
    if (s.lastIndexOf(',') > s.lastIndexOf('.')) s = s.replace(/\./g, '').replace(',', '.');
    else s = s.replace(/,/g, '');
  } else if (s.includes(',')) {
    const parts = s.split(',');
    if (parts.length > 2 || (parts.length === 2 && parts[1].length === 3 && parts[0].length <= 3)) s = parts.join('');
    else s = s.replace(',', '.');
  } else if (s.includes('.')) {
    const parts = s.split('.');
    if (parts.length > 2 || (parts.length === 2 && parts[1].length === 3)) s = parts.join('');
  }
  const n = Number(s.replace(/[^\d.-]/g, ''));
  if (!Number.isFinite(n)) return NaN;
  return Math.round(neg ? -Math.abs(n) : n);
}

function parseCsvLine(line, delim) {
  const out = [];
  let cur = '';
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q) {
      if (ch === '"') {
        if (line[i + 1] === '"') { cur += '"'; i++; } else q = false;
      } else cur += ch;
    } else if (ch === '"') q = true;
    else if (ch === delim) { out.push(cur.trim()); cur = ''; }
    else cur += ch;
  }
  out.push(cur.trim());
  return out;
}

function normDateBank(s) {
  const raw = String(s || '').trim().replace(/["']/g, '');
  if (!raw) return '';
  let m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/.exec(raw);
  if (m) return `${m[1]}-${String(m[2]).padStart(2, '0')}-${String(m[3]).padStart(2, '0')}`;
  m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})/.exec(raw);
  if (m) {
    let y = +m[3]; if (y < 100) y += 2000;
    return `${y}-${String(m[2]).padStart(2, '0')}-${String(m[1]).padStart(2, '0')}`;
  }
  return '';
}

function rowHash(provider, r) {
  return crypto.createHash('sha1').update([provider || '', r.date || '', r.amount || 0, r.description || '', r.ref || ''].join('|')).digest('hex');
}

function parseBankCsv(text, provider) {
  const raw = String(text || '').replace(/^\ufeff/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = raw.split('\n').map((x) => x.trim()).filter(Boolean);
  if (!lines.length) return { rows: [], error: 'File mutasi kosong.' };
  const sample = lines.slice(0, Math.min(12, lines.length)).join(' ');
  const counts = { ',': (sample.match(/,/g) || []).length, ';': (sample.match(/;/g) || []).length, '\t': (sample.match(/\t/g) || []).length };
  const delim = Object.keys(counts).sort((a, b) => counts[b] - counts[a])[0] || ',';
  let parsed = lines.map((l) => parseCsvLine(l, delim));
  let headerIdx = -1;
  let col = { date: -1, desc: -1, amount: -1, credit: -1, debit: -1, ref: -1 };
  for (let i = 0; i < Math.min(20, parsed.length); i++) {
    const cells = parsed[i].map((x) => x.toLowerCase());
    const find = (re) => cells.findIndex((x) => re.test(x));
    const d = find(/tanggal|tgl|date|posting|transaksi/);
    const desc = find(/keterangan|uraian|deskripsi|description|remark|berita|nama/);
    const amt = find(/jumlah|amount|nominal|mutasi|nilai/);
    const cr = find(/kredit|credit|masuk/);
    const db = find(/debit|debet|tarik|keluar/);
    if ((d >= 0 && desc >= 0) || (cr >= 0 && desc >= 0) || (amt >= 0 && desc >= 0)) {
      headerIdx = i;
      col = { date: d, desc, amount: amt, credit: cr, debit: db, ref: find(/referensi|ref|no\.?\s*ref|trace|nomor|no\.?\s*trans/) };
      break;
    }
  }
  if (headerIdx < 0) {
    // Tanpa header: deteksi baris yang punya tanggal + angka
    col = { date: 0, desc: 1, amount: 2, credit: -1, debit: -1, ref: -1 };
    headerIdx = -1;
  }
  const rows = [];
  let skipped = 0;
  for (let i = headerIdx + 1; i < parsed.length; i++) {
    const c = parsed[i];
    if (!c || !c.length) continue;
    if (c.length === 1 && /^-+$/.test(c[0])) continue;
    const dateRaw = col.date >= 0 ? c[col.date] : '';
    const date = normDateBank(dateRaw);
    if (!date) { skipped++; continue; }
    const desc = col.desc >= 0 ? String(c[col.desc] || '').trim() : '';
    const ref = col.ref >= 0 ? String(c[col.ref] || '').trim() : '';
    let amt = NaN;
    let isDebit = false;
    if (col.credit >= 0 && String(c[col.credit] || '').trim() !== '') amt = parseAmount(c[col.credit]);
    if (!(amt > 0) && col.debit >= 0 && String(c[col.debit] || '').trim() !== '') { const dv = parseAmount(c[col.debit]); if (dv > 0) { isDebit = true; amt = -dv; } }
    if (!Number.isFinite(amt) || amt === 0) {
      const rawAmt = col.amount >= 0 ? c[col.amount] : c[c.length - 1];
      const v = parseAmount(rawAmt);
      if (Number.isFinite(v)) { amt = v; if (v < 0) isDebit = true; }
    }
    if (!Number.isFinite(amt) || amt <= 0 || isDebit) { skipped++; continue; }
    const row = { date, amount: Math.round(amt), description: desc.slice(0, 240), ref: ref.slice(0, 100) };
    row.id = rowHash(provider, row);
    rows.push(row);
  }
  return { rows, skipped, delimiter: delim === '\t' ? 'tab' : delim, header: headerIdx >= 0 };
}

function appendLog(dir, file, entry, max) {
  try {
    let list = readJson(dir, file, []);
    if (!Array.isArray(list)) list = [];
    list.push(entry);
    if (list.length > (max || 300)) list = list.slice(-(max || 300));
    writeJson(dir, file, list);
  } catch (e) { /* abaikan */ }
}

module.exports = {
  DATE_RE, PERIOD_RE,
  todayIso, nowIso, rp, money, plusDays, addMonth, perLabel,
  readJson, writeJson, isIsolirProfile, markInvoicePaid, autoUnisolir,
  parseBankCsv, parseAmount, rowHash, appendLog,
};
