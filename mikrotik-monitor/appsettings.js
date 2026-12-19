// Modul Pengaturan Aplikasi Pulse: informasi aplikasi (nama, deskripsi, logo), informasi perusahaan, pajak,
// kebijakan sistem (auto invoice, auto isolir, prorata, dst.), serta import/export pelanggan.
// Data: data/app-settings.json  +  data/branding/logo.(png|jpg|webp)
// Hanya admin semua wilayah yang boleh mengubah pengaturan. Admin wilayah hanya boleh export/import pelanggan di wilayahnya.
const fs = require('fs');
const path = require('path');
const express = require('express');

module.exports = function setup(ctx) {
  const {
    hooks, app, api, loadRouters, visibleRouters, fetchCustomersTemp, connectWithCreds, safeClose, rosWrite,
    regionAllowed, normPhone, mapWithConcurrency, dataDir, audit,
  } = ctx;

  const FILE = 'app-settings.json';
  const BRAND_DIR = path.join(dataDir, 'branding');
  const rd = (f, d) => { try { return JSON.parse(fs.readFileSync(path.join(dataDir, f), 'utf8')); } catch (e) { return d; } };
  const wr = (f, v) => { fs.mkdirSync(dataDir, { recursive: true }); fs.writeFileSync(path.join(dataDir, f), JSON.stringify(v, null, 2)); };
  const fail = (res, e, code = 400) => res.status(code).json({ ok: false, error: (e && e.message) || String(e) });
  const norm = (x) => String(x || '').trim().toLowerCase();
  const isScoped = (u) => !u || u.role !== 'admin' || (u.regions || []).length > 0;
  const todayIso = () => new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 10); // WIB
  const plusDays = (iso, n) => { const [y, m, d] = iso.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10); };
  const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
  const W = (c, cmd, p) => rosWrite(c, cmd, p, 30000);
  const ISOLIR = () => String(process.env.ISOLIR_PROFILE || 'EXPIRE_PULSE').trim();
  // Profil isolir yang sudah ada di router dipakai lebih dulu supaya pool/local-address
  // dan aturan yang sudah berjalan tidak berubah. Urutan ini sama dengan vpn.js.
  function pickIsolirProfile(profiles) {
    const list = Array.isArray(profiles) ? profiles : [];
    const names = list.map((p) => String(p.name || '').toLowerCase());
    const preferred = ['expire_pulse', 'prof-expire', 'isolir', 'expire-user', 'expire', 'expired_billingradius'];
    for (const name of preferred) {
      if (names.includes(name)) return list.find((p) => String(p.name || '').toLowerCase() === name).name;
    }
    const hit = list.find((p) => /(expire|isolir)/i.test(String(p.name || '')) && !/(free|vpn|remote|dummy|test)/i.test(String(p.name || '')));
    return hit ? hit.name : '';
  }

  // ---------- Default & migrasi ----------
  const DEFAULTS = {
    app: { name: 'Pulse', description: '', logoVer: 0, logoFile: '' },
    company: { name: '', address: '', phone: '', email: '', website: '', invoicePrefix: 'INV' },
    tax: { ppn: 0, bhp: 0, uso: 0, included: true },
    policy: {
      autoInvoice: false, autoInvoiceDays: 3, autoInvoiceWa: false,
      autoIsolir: false, isolirDays: 0,
      autoUnisolir: true, autoReceiptWa: true,
      prorata: true, changePackage: true, uniqueCode: false, requirePG: false, allowDebt: true,
      requirePrepaid: false, customerUpdate: true, ticketAllTech: true, requireInventory: false,
    },
    // Override per wilayah: { [nama wilayah huruf kecil]: { name, company?, tax?, policy? } }.
    // Bagian yang tidak ada = ikut pengaturan global di atas.
    regions: {},
  };
  const clone = (o) => JSON.parse(JSON.stringify(o));
  function merge(base, inc) {
    const out = clone(DEFAULTS);
    for (const sec of Object.keys(out)) Object.assign(out[sec], (base && base[sec]) || {}, (inc && inc[sec]) || {});
    return out;
  }
  function seedFromInvoices() { // pertama kali: ambil kode invoice & kode unik yang sudah dipakai, supaya perilaku lama tidak berubah
    const s = clone(DEFAULTS);
    const inv = rd('invoices.json', null);
    const st = inv && inv.settings;
    if (st) {
      if (st.prefix) s.company.invoicePrefix = String(st.prefix);
      if (st.uniqueCode) s.policy.uniqueCode = true;
      const c = st.company;
      if (c && c.name && c.name !== 'Digital Jaringan Bersama') { // data bawaan lama (DJB) tidak ikut dibawa
        s.company.name = c.name; s.company.address = c.address || ''; s.company.phone = c.phone || ''; s.company.email = c.email || '';
      }
    }
    return s;
  }
  let S = (() => {
    const cur = rd(FILE, null);
    if (cur) return merge(null, cur);
    const seeded = seedFromInvoices();
    try { wr(FILE, seeded); } catch (e) { /* abaikan */ }
    return seeded;
  })();
  const persist = () => wr(FILE, S);

  // ---------- Validasi ----------
  const str = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
  const int = (v, lo, hi, label) => {
    const n = Math.round(Number(String(v).replace(',', '.')));
    if (!Number.isFinite(n) || n < lo || n > hi) throw new Error(`${label} harus berupa angka ${lo}–${hi}.`);
    return n;
  };
  const pct = (v, label) => {
    const n = Number(String(v == null || v === '' ? 0 : v).replace(',', '.'));
    if (!Number.isFinite(n) || n < 0 || n > 100) throw new Error(`${label} harus 0–100.`);
    return Math.round(n * 100) / 100;
  };
  const BOOLS = ['autoInvoice', 'autoInvoiceWa', 'autoIsolir', 'autoUnisolir', 'autoReceiptWa', 'prorata', 'changePackage', 'uniqueCode', 'requirePG', 'allowDebt', 'requirePrepaid', 'customerUpdate', 'ticketAllTech', 'requireInventory'];

  function fillCompany(o, c, withPrefix) {
    if (c.name !== undefined) o.name = str(c.name, 80);
    if (c.address !== undefined) o.address = str(c.address, 200);
    if (c.phone !== undefined) { o.phone = str(c.phone, 40); if (o.phone && !/^[0-9+()\-\s.]{5,40}$/.test(o.phone)) throw new Error('Nomor telepon perusahaan tidak valid.'); }
    if (c.email !== undefined) { o.email = str(c.email, 80); if (o.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(o.email)) throw new Error('Email perusahaan tidak valid.'); }
    if (c.website !== undefined) { o.website = str(c.website, 120); if (o.website && !/^https?:\/\/[^\s/$.?#][^\s]*$/i.test(o.website)) throw new Error('Website harus diawali http:// atau https://'); }
    if (withPrefix && c.invoicePrefix !== undefined) {
      const p = str(c.invoicePrefix, 10).toUpperCase();
      if (!/^[A-Z0-9]{1,10}$/.test(p)) throw new Error('Prefix invoice hanya huruf/angka (maks. 10 karakter), contoh INV.');
      o.invoicePrefix = p;
    }
  }
  function fillTax(o, t) {
    if (t.ppn !== undefined) o.ppn = pct(t.ppn, 'PPN');
    if (t.bhp !== undefined) o.bhp = pct(t.bhp, 'BHP');
    if (t.uso !== undefined) o.uso = pct(t.uso, 'USO');
    if (t.included !== undefined) o.included = !!t.included;
    if (o.ppn + o.bhp + o.uso > 100) throw new Error('Total PPN + BHP + USO tidak boleh lebih dari 100%.');
  }
  function fillPolicy(o, p) {
    BOOLS.forEach((k) => { if (p[k] !== undefined) o[k] = !!p[k]; });
    if (p.isolirDays !== undefined) o.isolirDays = int(p.isolirDays, 0, 15, 'Hari setelah jatuh tempo (isolir)');
    if (p.autoInvoiceDays !== undefined) o.autoInvoiceDays = int(p.autoInvoiceDays, 0, 15, 'Hari sebelum jatuh tempo (auto invoice)');
  }

  function applyPatch(b) {
    const n = merge(S, null);
    if (b.app && typeof b.app === 'object') {
      if (b.app.name !== undefined) { n.app.name = str(b.app.name, 60); if (!n.app.name) throw new Error('Nama aplikasi tidak boleh kosong.'); }
      if (b.app.description !== undefined) n.app.description = str(b.app.description, 200);
    }
    if (b.company && typeof b.company === 'object') fillCompany(n.company, b.company, true);
    if (b.tax && typeof b.tax === 'object') fillTax(n.tax, b.tax);
    if (b.policy && typeof b.policy === 'object') fillPolicy(n.policy, b.policy);
    return n;
  }

  // ---------- Pajak (dipakai invoice.js) ----------
  // base = nilai tagihan setelah diskon. included=true: harga sudah termasuk pajak (total tetap, pajak dirinci dari harga).
  // included=false: pajak ditambahkan di atas harga.
  function taxOfWith(t, base) {
    const sum = (t.ppn || 0) + (t.bhp || 0) + (t.uso || 0);
    if (!(sum > 0) || !(base > 0)) return null;
    let dpp;
    if (t.included) dpp = Math.round(base / (1 + sum / 100)); else dpp = base;
    const ppn = Math.round((dpp * t.ppn) / 100), bhp = Math.round((dpp * t.bhp) / 100), uso = Math.round((dpp * t.uso) / 100);
    const total = t.included ? base : base + ppn + bhp + uso;
    const dppFixed = t.included ? total - ppn - bhp - uso : dpp; // selisih pembulatan masuk ke DPP supaya total tepat
    return { included: !!t.included, rates: { ppn: t.ppn, bhp: t.bhp, uso: t.uso }, dpp: dppFixed, ppn, bhp, uso, taxTotal: ppn + bhp + uso, total };
  }

  // ---------- Penghubung ke modul lain ----------
  const effective = (co0, region) => {
    // Logo: milik wilayah bila ada, selain itu logo aplikasi, selain itu ikon bawaan
    const rl = region ? S.regions[norm(region)] : null;
    const co = co0 || S.company;
    const logo = rl && rl.logoFile ? `/branding/region-logo/${rl.logoId}?v=${rl.logoVer}` : (S.app.logoFile ? `/branding/logo?v=${S.app.logoVer}` : '/icons/icon-192.png');
    return {
      name: co.name || S.app.name, address: co.address, phone: co.phone, email: co.email, website: co.website, logo,
    };
  };
  // ---------- Pengaturan per wilayah (override di atas pengaturan global) ----------
  // Perusahaan: field yang kosong ikut global. Pajak & kebijakan: bila ada, berlaku utuh untuk wilayah itu.
  // Prefix invoice & nomor urut tetap global (satu penghitung kode unik untuk semua).
  const RK = (n) => norm(n);
  const RS = (region) => (region ? S.regions[RK(region)] || null : null);
  const COMPANY_KEYS = ['name', 'address', 'phone', 'email', 'website'];
  function eff(region) {
    const r = RS(region) || {};
    const company = { ...S.company };
    if (r.company) COMPANY_KEYS.forEach((k) => { if (r.company[k]) company[k] = r.company[k]; });
    return { company, tax: r.tax ? { ...S.tax, ...r.tax } : S.tax, policy: r.policy ? { ...S.policy, ...r.policy } : S.policy };
  }
  const anyPolicy = (key) => !!S.policy[key] || Object.values(S.regions).some((r) => r.policy && r.policy[key]);
  hooks.appSettings = (region) => { if (!region) return S; const e = eff(region); return { ...S, company: e.company, tax: e.tax, policy: e.policy }; };
  hooks.policy = (region) => eff(region).policy;
  hooks.taxOf = (base, region) => taxOfWith(eff(region).tax, base);
  hooks.company = (region) => effective(eff(region).company, region);
  hooks.debtAllowed = (region) => { const p = eff(region).policy; return !!p.allowDebt && !p.requirePrepaid; };
  hooks.companiesByRegion = () => {
    const out = {};
    Object.entries(S.regions).forEach(([k, r]) => { if (r.company || r.logoFile) out[k] = effective(eff(r.name).company, r.name); });
    return out;
  };
  hooks.renameRegionSettings = (from, to) => {
    const r = RS(from); if (!r) return;
    delete S.regions[RK(from)]; S.regions[RK(to)] = { ...r, name: to }; persist();
  };
  hooks.dropRegionSettings = (name) => {
    const r = RS(name); if (!r) return;
    if (r.logoFile) { try { fs.unlinkSync(path.join(BRAND_DIR, r.logoFile)); } catch (e) { /* abaikan */ } }
    delete S.regions[RK(name)]; persist();
  };

  // ---------- Endpoint publik: branding (dipakai halaman login) ----------
  const brandingInfo = () => ({ name: S.app.name, description: S.app.description, logo: S.app.logoFile ? `/branding/logo?v=${S.app.logoVer}` : '' });
  app.get('/api/app-branding', (req, res) => res.json({ ok: true, ...brandingInfo() }));
  const MIME = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp' };
  app.get('/branding/logo', (req, res) => {
    const f = S.app.logoFile;
    if (!f || !MIME[f.split('.').pop()]) return res.status(404).end();
    const p = path.join(BRAND_DIR, f);
    if (!fs.existsSync(p)) return res.status(404).end();
    res.setHeader('Content-Type', MIME[f.split('.').pop()]);
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    fs.createReadStream(p).pipe(res);
  });

  // ---------- Pengaturan: baca & simpan ----------
  const adminOnly = (req, res) => {
    if (isScoped(req.user)) { fail(res, 'Pengaturan aplikasi hanya untuk admin semua wilayah.', 403); return false; }
    return true;
  };
  // Boleh dibaca semua akun yang login (operator juga): hanya bendera kebijakan yang dipakai tampilan
  app.get('/api/app-settings/public', (req, res) => {
    // Akun yang hanya terikat satu wilayah memakai pengaturan efektif wilayah itu (override bila ada)
    const regs = (req.user && req.user.regions) || [];
    const region = isScoped(req.user) && regs.length === 1 ? regs[0] : '';
    const e = eff(region);
    res.json({ ok: true, app: brandingInfo(), policy: e.policy, tax: e.tax, debtAllowed: hooks.debtAllowed(region), isolirProfile: ISOLIR() });
  });
  app.get('/api/app-settings', (req, res) => {
    if (!adminOnly(req, res)) return;
    res.json({ ok: true, settings: S, logo: brandingInfo().logo, jobs: jobStatus, isolirProfile: ISOLIR() });
  });
  app.put('/api/app-settings', (req, res) => {
    if (!adminOnly(req, res)) return;
    try {
      const wasIsolir = S.policy.autoIsolir;
      const next = applyPatch(req.body || {});
      // Mencegah dua aturan bertabrakan: prabayar wajib berarti hutang tidak diizinkan
      S = next; persist();
      const sections = Object.keys(req.body || {}).filter((k) => ['app', 'company', 'tax', 'policy'].includes(k)).join(', ');
      audit(req, 'Edit pengaturan aplikasi', sections || '-');
      if (!wasIsolir && S.policy.autoIsolir) audit(req, 'Auto isolir diaktifkan', `setelah ${S.policy.isolirDays} hari dari jatuh tempo`);
      res.json({ ok: true, settings: S, logo: brandingInfo().logo, debtAllowed: hooks.debtAllowed() });
    } catch (e) { fail(res, e); }
  });

  // ---------- Logo (unggah biner langsung, maks. 2 MB, PNG/JPG/WebP) ----------
  function sniff(buf) {
    if (buf.length > 8 && buf.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
    if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
    if (buf.length > 12 && buf.slice(0, 4).toString() === 'RIFF' && buf.slice(8, 12).toString() === 'WEBP') return 'webp';
    return '';
  }
  app.post('/api/app-settings/logo', express.raw({ type: () => true, limit: '2mb' }), (req, res) => {
    if (!adminOnly(req, res)) return;
    const buf = req.body;
    if (!Buffer.isBuffer(buf) || !buf.length) return fail(res, 'File logo kosong.');
    const ext = sniff(buf);
    if (!ext) return fail(res, 'Logo harus berupa gambar PNG, JPG, atau WebP (maks. 2 MB).');
    try {
      fs.mkdirSync(BRAND_DIR, { recursive: true });
      if (S.app.logoFile) { try { fs.unlinkSync(path.join(BRAND_DIR, S.app.logoFile)); } catch (e) { /* abaikan */ } }
      const name = 'logo.' + ext;
      fs.writeFileSync(path.join(BRAND_DIR, name), buf);
      S.app.logoFile = name; S.app.logoVer = Date.now(); persist();
      audit(req, 'Ganti logo aplikasi', `${ext}, ${Math.round(buf.length / 1024)} KB`);
      res.json({ ok: true, logo: brandingInfo().logo });
    } catch (e) { fail(res, e, 500); }
  });
  app.delete('/api/app-settings/logo', (req, res) => {
    if (!adminOnly(req, res)) return;
    if (S.app.logoFile) { try { fs.unlinkSync(path.join(BRAND_DIR, S.app.logoFile)); } catch (e) { /* abaikan */ } }
    S.app.logoFile = ''; S.app.logoVer = Date.now(); persist();
    audit(req, 'Hapus logo aplikasi', '');
    res.json({ ok: true, logo: '' });
  });

  // ---------- CSV ----------
  function parseCsv(text) {
    text = String(text || '').replace(/^\uFEFF/, '');
    const first = text.split(/\r?\n/, 1)[0] || '';
    const delim = (first.match(/;/g) || []).length > (first.match(/,/g) || []).length ? ';' : ',';
    const rows = []; let row = []; let cur = ''; let q = false;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (q) {
        if (ch === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += ch;
      } else if (ch === '"') q = true;
      else if (ch === delim) { row.push(cur); cur = ''; }
      else if (ch === '\n' || ch === '\r') { if (ch === '\r' && text[i + 1] === '\n') i++; row.push(cur); cur = ''; if (row.some((c) => c.trim() !== '')) rows.push(row); row = []; }
      else cur += ch;
    }
    row.push(cur); if (row.some((c) => c.trim() !== '')) rows.push(row);
    return rows;
  }
  const csvCell = (v) => {
    let s = String(v == null ? '' : v);
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; // cegah formula injection di Excel
    return /[",;\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  const HEAD_ALIAS = {
    username: ['username', 'user', 'id_pppoe', 'pppoe', 'nama_pengguna'],
    password: ['password', 'pass', 'kata_sandi', 'sandi'],
    profile: ['profile', 'paket', 'package', 'profil'],
    name: ['name', 'nama', 'nama_pelanggan', 'pelanggan'],
    region: ['region', 'wilayah'],
    area: ['area', 'daerah'],
    phone: ['phone', 'telepon', 'telp', 'hp', 'wa', 'whatsapp', 'no_hp', 'nomor_hp'],
    due: ['due', 'jatuh_tempo', 'tanggal_jatuh_tempo', 'tgl_jatuh_tempo'],
    staticIp: ['static_ip', 'staticip', 'ip_statik', 'ip', 'remote_address'],
  };
  const hkey = (h) => String(h || '').trim().toLowerCase().replace(/[\s\-]+/g, '_');
  const COLS = ['username', 'password', 'name', 'phone', 'region', 'area', 'profile', 'static_ip', 'due'];

  app.get('/api/app-settings/customers/template', (req, res) => {
    const lines = [COLS.join(','), ['budi01', 'rahasia123', 'Budi Santoso', '08123456789', 'Wilayah A', '', 'PAKET-10M', '', '2026-12-10'].map(csvCell).join(',')];
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="template-import-pelanggan.csv"');
    res.send('\uFEFF' + lines.join('\r\n') + '\r\n');
  });

  // ---------- Export pelanggan ----------
  app.get('/api/app-settings/customers/export', async (req, res) => {
    try {
      const list = visibleRouters(req);
      if (!list.length) return fail(res, 'Belum ada router tersimpan. Tambahkan router dulu di menu Servers › Mikrotik.');
      const results = await mapWithConcurrency(list, 3, async (r) => { try { return await fetchCustomersTemp(r); } catch (e) { return null; } });
      const failed = results.filter((x) => x === null).length;
      if (failed === list.length) return fail(res, 'Semua router gagal dibaca, coba lagi sebentar.', 502);
      const areas = rd('customer-areas.json', {}); const due = rd('due.json', {});
      const seen = new Set(); const rows = [];
      for (const c of [].concat(...results.filter(Boolean))) {
        if (isScoped(req.user) && !regionAllowed(req.user, c.region)) continue;
        const key = c.routerId + '|' + c.username; if (seen.has(key)) continue; seen.add(key);
        rows.push([c.username, '', c.name, c.phone, c.region === 'Tanpa wilayah' ? '' : c.region, areas[c.username] || '', c.profile, c.staticIp || '', due[c.username] || '', c.router || '', c.online ? 'online' : 'offline']);
      }
      rows.sort((a, b) => String(a[0]).localeCompare(String(b[0])));
      const head = [...COLS, 'router', 'status'];
      const body = [head.join(','), ...rows.map((r) => r.map(csvCell).join(','))].join('\r\n') + '\r\n';
      audit(req, 'Export pelanggan', `${rows.length} baris` + (failed ? `, ${failed} router gagal dibaca` : ''));
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="pelanggan-${todayIso()}.csv"`);
      res.setHeader('X-Export-Rows', String(rows.length));
      res.setHeader('X-Export-Failed-Routers', String(failed));
      res.send('\uFEFF' + body);
    } catch (e) { fail(res, e, 500); }
  });

  // ---------- Import pelanggan (CSV -> PPP secret di router yang sedang terhubung) ----------
  const IPV4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
  app.post('/api/app-settings/customers/import', express.text({ type: () => true, limit: '3mb' }), async (req, res) => {
    const dry = req.query.dry === '1';
    const text = typeof req.body === 'string' ? req.body : '';
    if (!text.trim()) return fail(res, 'File CSV kosong.');
    const rows = parseCsv(text);
    if (rows.length < 2) return fail(res, 'CSV harus berisi baris judul dan minimal satu pelanggan.');
    const idx = {};
    rows[0].forEach((h, i) => { const k = hkey(h); for (const f of Object.keys(HEAD_ALIAS)) if (HEAD_ALIAS[f].includes(k) && idx[f] === undefined) idx[f] = i; });
    const miss = ['username', 'password', 'profile', 'region'].filter((f) => idx[f] === undefined);
    if (miss.length) return fail(res, 'Kolom wajib tidak ditemukan: ' + miss.join(', ') + '. Unduh template untuk format yang benar.');
    const data = rows.slice(1);
    if (data.length > 1000) return fail(res, 'Maksimal 1000 pelanggan sekali import. Pecah file CSV Anda.');
    const cell = (r, f) => (idx[f] === undefined ? '' : String(r[idx[f]] == null ? '' : r[idx[f]]).trim());

    let profiles, secrets;
    try {
      profiles = new Set((await api(req, '/ppp/profile/print', ['=.proplist=name'])).map((x) => x.name));
      secrets = await api(req, '/ppp/secret/print', ['=.proplist=name,remote-address'], 40000);
    } catch (e) {
      return fail(res, e.code === 'NOT_AUTH' ? 'Belum terhubung ke router. Pilih router dulu (Ganti Router).' : 'Gagal membaca router: ' + ((e && e.message) || e), 502);
    }
    const existing = new Set(secrets.map((s) => s.name));
    const usedIps = new Set(secrets.map((s) => s['remote-address']).filter(Boolean));
    const regions = rd('regions.json', []) || [];
    const areas = rd('areas.json', []) || [];
    const regionByName = (n) => regions.find((r) => norm(r.name) === norm(n));
    const sep = ` ${process.env.CUSTOMER_COMMENT_SEPARATOR || '|'} `;

    const ok = []; const errors = []; const warnings = [];
    const seenUser = new Set(); const seenIp = new Set();
    data.forEach((r, i) => {
      const line = i + 2; const bad = (m) => errors.push({ line, username: cell(r, 'username'), error: m });
      const username = cell(r, 'username'); const password = cell(r, 'password'); const profile = cell(r, 'profile');
      if (!username) return bad('username kosong');
      if (/[\s"'\\]/.test(username) || username.length > 60) return bad('username tidak boleh berisi spasi/tanda kutip (maks. 60 karakter)');
      if (!password) return bad('password kosong');
      if (!profile) return bad('paket kosong');
      if (!profiles.has(profile)) return bad(`paket "${profile}" tidak ada di router`);
      if (existing.has(username)) return bad('username sudah ada di router');
      if (seenUser.has(username)) return bad('username dobel di file CSV');
      const regName = cell(r, 'region'); const reg = regionByName(regName);
      if (!reg) return bad(`wilayah "${regName}" tidak ada di daftar Wilayah`);
      if (!regionAllowed(req.user, reg.name)) return bad(`wilayah "${reg.name}" di luar akses akun Anda`);
      const phoneRaw = cell(r, 'phone'); const phone = phoneRaw ? normPhone(phoneRaw) : '';
      if (phoneRaw && !/^628\d{7,12}$/.test(phone)) return bad('nomor telepon tidak valid');
      const due = cell(r, 'due');
      if (due && (!DATE_RE.test(due) || Number.isNaN(Date.parse(due)))) return bad('jatuh tempo harus format YYYY-MM-DD');
      const ip = cell(r, 'staticIp');
      if (ip && !IPV4.test(ip)) return bad('IP statik tidak valid');
      if (ip && (usedIps.has(ip) || seenIp.has(ip))) return bad(`IP statik ${ip} sudah dipakai`);
      let area = cell(r, 'area');
      if (area) { const a = areas.find((x) => norm(x.name) === norm(area)); if (a) area = a.name; else { warnings.push({ line, username, error: `daerah "${area}" tidak dikenal, diabaikan` }); area = ''; } }
      seenUser.add(username); if (ip) seenIp.add(ip);
      ok.push({ line, username, password, profile, name: cell(r, 'name') || username, region: reg.name, phone, due, ip, area });
    });

    if (dry) return res.json({ ok: true, dry: true, valid: ok.length, invalid: errors.length, errors: errors.slice(0, 50), warnings: warnings.slice(0, 20), total: data.length });

    const created = []; const apiFail = [];
    const dueMap = rd('due.json', {}); const areaMap = rd('customer-areas.json', {});
    for (const c of ok) {
      try {
        const comment = [c.name, c.region, c.phone].filter((x, i) => i < 2 || x).join(sep);
        const params = ['=name=' + c.username, '=password=' + c.password, '=profile=' + c.profile, '=service=pppoe', '=comment=' + comment];
        if (c.ip) params.push('=remote-address=' + c.ip);
        await api(req, '/ppp/secret/add', params);
        if (c.due) dueMap[c.username] = c.due;
        if (c.area) areaMap[c.username] = c.area;
        created.push(c.username);
      } catch (e) { apiFail.push({ line: c.line, username: c.username, error: (e && e.message) || String(e) }); }
    }
    if (created.length) { wr('due.json', dueMap); wr('customer-areas.json', areaMap); }
    audit(req, 'Import pelanggan', `${created.length} dibuat, ${errors.length + apiFail.length} gagal dari ${data.length} baris`);
    res.json({ ok: true, created: created.length, invalid: errors.length, failed: apiFail.length, errors: errors.concat(apiFail).slice(0, 50), warnings: warnings.slice(0, 20), total: data.length });
  });

  // ---------- Penjadwal: Auto Isolir & Auto Invoice ----------
  const jobStatus = { isolir: { last: null, summary: '', running: false }, invoice: { last: null, summary: '', running: false } };
  const SYSTEM_REQ = { user: { username: 'sistem', role: 'admin', regions: [] }, session: {} };

  // Hutang yang masih terbuka: pelanggan dengan invoice berstatus "debt" ditoleransi (tidak diisolir) bila hutang diizinkan
  function debtUsers() {
    const inv = rd('invoices.json', { items: [] });
    return new Set((inv.items || []).filter((x) => x.status === 'debt').map((x) => x.username));
  }

  // scheduled: hanya router yang kebijakan efektif wilayahnya mengaktifkan Auto Isolir. Manual: semua router (atau satu wilayah).
  // Jumlah hari & toleransi hutang mengikuti kebijakan efektif wilayah tiap router.
  async function runIsolir({ dry, force, by, scheduled, onlyRegion }) {
    const job = jobStatus.isolir;
    if (job.running) return { error: 'Proses isolir sedang berjalan.' };
    job.running = true;
    const today = todayIso();
    const dueMap = rd('due.json', {}); const orig = rd('expired.json', {});
    const debtSet = debtUsers();
    const routers = loadRouters().filter((r) => {
      if (onlyRegion && norm(r.region) !== norm(onlyRegion)) return false;
      if (scheduled && !eff(r.region).policy.autoIsolir) return false;
      return true;
    });
    const out = { candidates: [], isolated: 0, exempt: 0, routers: routers.length, routerErrors: [], blocked: false };
    try {
      for (const r of routers) {
        let conn;
        const pol = eff(r.region).policy; const days = pol.isolirDays;
        const exempt = pol.allowDebt && !pol.requirePrepaid ? debtSet : new Set();
        try {
          conn = await connectWithCreds({ host: r.host, user: r.user, password: r.password || '', port: r.port, ssl: !!r.ssl });
          const profs = await W(conn, '/ppp/profile/print', ['=.proplist=name,address-list']);
          const iso = String((r.isolirProfile || '') || pickIsolirProfile(profs) || ISOLIR()).trim();
          const pf = profs.filter((p) => p.name === iso);
          if (!pf.length) { out.routerErrors.push(`${r.label || r.host}: profil isolir "${iso}" belum ada`); continue; }
          const secrets = await W(conn, '/ppp/secret/print', ['=.proplist=.id,name,profile,disabled']);
          const list = [];
          for (const s of secrets) {
            if (s.disabled === 'true' || s.profile === iso) continue;
            const due = dueMap[s.name];
            if (!DATE_RE.test(due || '')) continue;
            if (today <= plusDays(due, days)) continue; // belum lewat batas
            if (exempt.has(s.name)) { out.exempt++; continue; }
            list.push(s);
          }
          out.candidates.push(...list.map((s) => ({ username: s.name, due: dueMap[s.name], profile: s.profile, router: r.label || r.host })));
          if (dry) continue;
          const guardMax = 100;
          if (!force && list.length > guardMax) { out.blocked = true; out.routerErrors.push(`${r.label || r.host}: ${list.length} pelanggan akan diisolir sekaligus (> ${guardMax}), dihentikan demi keamanan. Cek tanggal jatuh tempo lalu jalankan manual.`); continue; }
          const act = list.length ? await W(conn, '/ppp/active/print', ['=.proplist=.id,name']).catch(() => []) : [];
          for (const s of list) {
            try {
              orig[s.name] = s.profile;
              await W(conn, '/ppp/secret/set', ['=.id=' + s['.id'], '=profile=' + iso]);
              for (const a of act.filter((x) => x.name === s.name)) await W(conn, '/ppp/active/remove', ['=.id=' + a['.id']]).catch(() => {});
              out.isolated++;
            } catch (e) { delete orig[s.name]; out.routerErrors.push(`${s.name}: ${(e && e.message) || e}`); }
          }
        } catch (e) { out.routerErrors.push(`${r.label || r.host}: ${(e && e.message) || e}`); }
        finally { if (conn) safeClose(conn); }
      }
      if (!dry && out.isolated) wr('expired.json', orig);
      job.last = new Date().toISOString();
      job.summary = dry ? `Simulasi: ${out.candidates.length} pelanggan akan diisolir` : `${out.isolated} diisolir` + (out.exempt ? `, ${out.exempt} ditoleransi (hutang)` : '') + (out.routerErrors.length ? `, ${out.routerErrors.length} masalah` : '');
      if (!dry && (out.isolated || out.blocked)) audit(by || SYSTEM_REQ, by ? 'Isolir otomatis (manual)' : 'Isolir otomatis', job.summary);
    } finally { job.running = false; }
    return out;
  }

  async function runAutoInvoice(by, opts) {
    const job = jobStatus.invoice;
    if (job.running) return { error: 'Proses auto invoice sedang berjalan.' };
    if (!hooks.autoInvoice) return { error: 'Modul invoice belum siap.' };
    job.running = true;
    try {
      const r = await hooks.autoInvoice({ scheduled: !!(opts && opts.scheduled), region: (opts && opts.region) || '' });
      job.last = new Date().toISOString();
      job.summary = `${r.created} invoice dibuat` + (r.skippedNoPrice ? `, ${r.skippedNoPrice} tanpa harga paket` : '') + (r.routersFailed ? `, ${r.routersFailed} router gagal dibaca` : '');
      if (r.created) audit(by || SYSTEM_REQ, by ? 'Auto invoice (manual)' : 'Auto invoice', job.summary);
      return r;
    } catch (e) { job.last = new Date().toISOString(); job.summary = 'Gagal: ' + ((e && e.message) || e); return { error: job.summary }; }
    finally { job.running = false; }
  }

  // Jalankan sekarang / simulasi (admin semua wilayah)
  app.post('/api/app-settings/run/:job', async (req, res) => {
    if (!adminOnly(req, res)) return;
    const b = req.body || {};
    try {
      if (req.params.job === 'isolir') {
        const r = await runIsolir({ dry: !!b.dry, force: !!b.force, by: req });
        if (r.error) return fail(res, r.error, 409);
        return res.json({ ok: true, dry: !!b.dry, ...r, candidates: r.candidates.slice(0, 200), candidateCount: r.candidates.length });
      }
      if (req.params.job === 'invoice') {
        const r = await runAutoInvoice(req);
        if (r.error) return fail(res, r.error, 409);
        return res.json({ ok: true, ...r });
      }
      fail(res, 'Job tidak dikenal.', 404);
    } catch (e) { fail(res, e, 500); }
  });

  // ---------- Pengaturan per wilayah (admin semua wilayah, atau admin wilayah untuk wilayahnya sendiri) ----------
  const regionOf = (name) => (rd('regions.json', []) || []).find((r) => norm(r.name) === norm(name));
  function regGuard(req, res) {
    const reg = regionOf(req.params.name);
    if (!reg) { fail(res, 'Wilayah tidak ditemukan.', 404); return null; }
    if (!regionAllowed(req.user, reg.name)) { fail(res, 'Wilayah ini di luar akses akun Anda.', 403); return null; }
    return reg;
  }
  const regionView = (reg) => {
    const o = RS(reg.name) || {};
    return { region: reg.name, logo: o.logoFile ? `/branding/region-logo/${o.logoId}?v=${o.logoVer}` : '', override: { company: o.company || null, tax: o.tax || null, policy: o.policy || null },
      global: { company: S.company, tax: S.tax, policy: S.policy }, effective: eff(reg.name), isolirProfile: ISOLIR(), jobs: jobStatus };
  };
  app.get('/api/app-settings/region/:name', (req, res) => {
    const reg = regGuard(req, res); if (!reg) return;
    res.json({ ok: true, ...regionView(reg) });
  });
  // Body: { company, tax, policy } - objek = pakai override (nilai yang tidak dikirim diambil dari efektif saat ini), null = ikut global.
  app.put('/api/app-settings/region/:name', (req, res) => {
    const reg = regGuard(req, res); if (!reg) return;
    try {
      const b = req.body || {}; const key = RK(reg.name);
      const cur = RS(reg.name) || { name: reg.name };
      const next = { name: reg.name };
      if (cur.logoFile) { next.logoFile = cur.logoFile; next.logoId = cur.logoId; next.logoVer = cur.logoVer; } // logo punya tombol sendiri; tidak ikut "kembali ke global"
      if (b.company === undefined) { if (cur.company) next.company = cur.company; }
      else if (b.company && typeof b.company === 'object') { const o = { name: '', address: '', phone: '', email: '', website: '' }; fillCompany(o, b.company, false); next.company = o; }
      if (b.tax === undefined) { if (cur.tax) next.tax = cur.tax; }
      else if (b.tax && typeof b.tax === 'object') { const o = { ...S.tax }; fillTax(o, b.tax); next.tax = o; }
      if (b.policy === undefined) { if (cur.policy) next.policy = cur.policy; }
      else if (b.policy && typeof b.policy === 'object') {
        const o = { ...S.policy, ...(cur.policy || {}) }; fillPolicy(o, b.policy);
        if (o.requirePrepaid && o.allowDebt && b.policy.allowDebt !== true) o.allowDebt = false;
        next.policy = o;
      }
      const was = RS(reg.name);
      const turnedOnIsolir = !!(next.policy && next.policy.autoIsolir && !(was && was.policy && was.policy.autoIsolir));
      if (next.company || next.tax || next.policy || next.logoFile) S.regions[key] = next; else delete S.regions[key];
      persist();
      const sections = ['company', 'tax', 'policy'].filter((k) => b[k] !== undefined).map((k) => k + (b[k] === null ? ':global' : '')).join(', ');
      audit(req, 'Edit pengaturan wilayah', `${reg.name} (${sections || '-'})`);
      if (turnedOnIsolir) audit(req, 'Auto isolir wilayah diaktifkan', `${reg.name}: setelah ${next.policy.isolirDays} hari dari jatuh tempo`);
      res.json({ ok: true, ...regionView(reg) });
    } catch (e) { fail(res, e); }
  });
  // Logo per wilayah (PNG/JPG/WebP maks. 2 MB), dipakai di kop invoice pelanggan wilayah itu
  app.post('/api/app-settings/region/:name/logo', express.raw({ type: () => true, limit: '2mb' }), (req, res) => {
    const reg = regGuard(req, res); if (!reg) return;
    const buf = req.body;
    if (!Buffer.isBuffer(buf) || !buf.length) return fail(res, 'File logo kosong.');
    const ext = sniff(buf);
    if (!ext) return fail(res, 'Logo harus berupa gambar PNG, JPG, atau WebP (maks. 2 MB).');
    try {
      fs.mkdirSync(BRAND_DIR, { recursive: true });
      const key = RK(reg.name); const cur = RS(reg.name) || { name: reg.name };
      if (cur.logoFile) { try { fs.unlinkSync(path.join(BRAND_DIR, cur.logoFile)); } catch (e) { /* abaikan */ } }
      const id = cur.logoId || require('crypto').randomBytes(8).toString('hex');
      const file = `region-${id}.${ext}`;
      fs.writeFileSync(path.join(BRAND_DIR, file), buf);
      S.regions[key] = { ...cur, name: reg.name, logoFile: file, logoId: id, logoVer: Date.now() }; persist();
      audit(req, 'Ganti logo wilayah', `${reg.name} (${ext}, ${Math.round(buf.length / 1024)} KB)`);
      res.json({ ok: true, ...regionView(reg) });
    } catch (e) { fail(res, e, 500); }
  });
  app.delete('/api/app-settings/region/:name/logo', (req, res) => {
    const reg = regGuard(req, res); if (!reg) return;
    const cur = RS(reg.name);
    if (cur && cur.logoFile) {
      try { fs.unlinkSync(path.join(BRAND_DIR, cur.logoFile)); } catch (e) { /* abaikan */ }
      const { logoFile, logoId, logoVer, ...rest } = cur;
      if (rest.company || rest.tax || rest.policy) S.regions[RK(reg.name)] = rest; else delete S.regions[RK(reg.name)];
      persist(); audit(req, 'Hapus logo wilayah', reg.name);
    }
    res.json({ ok: true, ...regionView(reg) });
  });
  app.get('/branding/region-logo/:id', (req, res) => {
    const r = Object.values(S.regions).find((x) => x.logoId && x.logoId === req.params.id && x.logoFile);
    if (!r || !MIME[r.logoFile.split('.').pop()]) return res.status(404).end();
    const f = path.join(BRAND_DIR, r.logoFile);
    if (!fs.existsSync(f)) return res.status(404).end();
    res.setHeader('Content-Type', MIME[r.logoFile.split('.').pop()]);
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    fs.createReadStream(f).pipe(res);
  });
  app.post('/api/app-settings/region/:name/run/:job', async (req, res) => {
    const reg = regGuard(req, res); if (!reg) return;
    const b = req.body || {};
    try {
      if (req.params.job === 'isolir') {
        const r = await runIsolir({ dry: !!b.dry, force: !!b.force, by: req, onlyRegion: reg.name });
        if (r.error) return fail(res, r.error, 409);
        return res.json({ ok: true, dry: !!b.dry, ...r, candidates: r.candidates.slice(0, 200), candidateCount: r.candidates.length });
      }
      if (req.params.job === 'invoice') {
        const r = await runAutoInvoice(req, { region: reg.name });
        if (r.error) return fail(res, r.error, 409);
        return res.json({ ok: true, ...r });
      }
      fail(res, 'Job tidak dikenal.', 404);
    } catch (e) { fail(res, e, 500); }
  });

  const T_ISOLIR = 30 * 60 * 1000; const T_INVOICE = 60 * 60 * 1000;
  const tickIsolir = () => { if (global.__pulseLocked && global.__pulseLocked()) return; if (anyPolicy('autoIsolir')) runIsolir({ dry: false, force: false, scheduled: true }).catch((e) => console.error('[auto-isolir]', e && e.message)); };
  const tickInvoice = () => { if (global.__pulseLocked && global.__pulseLocked()) return; if (anyPolicy('autoInvoice')) runAutoInvoice(null, { scheduled: true }).catch((e) => console.error('[auto-invoice]', e && e.message)); };
  setInterval(tickIsolir, T_ISOLIR).unref();
  setInterval(tickInvoice, T_INVOICE).unref();
  setTimeout(() => { tickIsolir(); tickInvoice(); }, 3 * 60 * 1000).unref();

  // Error parser body (mis. logo > 2 MB, CSV > 3 MB) dijawab JSON, bukan halaman HTML
  app.use('/api/app-settings', (err, req, res, next) => { // eslint-disable-line no-unused-vars
    if (err && err.type === 'entity.too.large') return fail(res, 'File terlalu besar.', 413);
    return fail(res, err && err.message ? err.message : 'Permintaan tidak valid.', err && err.status ? err.status : 400);
  });
};
