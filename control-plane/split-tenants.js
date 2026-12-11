#!/usr/bin/env node
'use strict';
/*
 * Migrasi: pisahkan tiap akun admin wilayah menjadi tenant Pulse sendiri.
 * Mode:
 *   node split_tenants.js            -> dry-run (tidak menulis apa pun)
 *   node split_tenants.js --apply    -> tulis data tenant + baris cloud.db + skrip provisioning
 *
 * Yang TIDAK disalin ke tenant (agar tidak bocor antar wilayah):
 *   audit, metrics-history, olt-status, alert-state, uptime-daily, hotspot,
 *   incidents, notes, expired, psb, tickets, sessions, vpn.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { DatabaseSync } = require('node:sqlite');

const APPLY = process.argv.includes('--apply');
const MAIN = '/opt/pulse-app/mikrotik-monitor';
const DATA = path.join(MAIN, 'data');
const DB_PATH = '/opt/pulse-app/control-plane/data/cloud.db';
const ROOT = '/opt/pulse';
const STAMP = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
const OUT = `/root/tenant-migration-${STAMP}`;
const HUB = 'https://bill.ntwr-mon.web.id';

const TENANTS = [
  { username: 'azalea', slug: 'jatipancur',           name: 'Jatipancur',                  port: 4201, isolir: 8201 },
  { username: 'lutfi',  slug: 'rando-bwa-dukuh-lor',  name: 'Rando Bwa & Dukuh Lor',       port: 4203, isolir: 8203 },
  { username: 'juhri',  slug: 'ancaran',              name: 'Ancaran',                     port: 4205, isolir: 8205 },
  { username: 'asep',   slug: 'cihideng-hilir',       name: 'Cihideng Hilir',              port: 4207, isolir: 8207 },
  { username: 'rian',   slug: 'ciawi-japura',         name: 'Ciawi Japura',                port: 4209, isolir: 8209 },
  { username: 'adhi',   slug: 'windu-haji',           name: 'Windu Haji',                  port: 4211, isolir: 8211 },
  { username: 'marwan', slug: 'sepatan-benda',        name: 'Sepatan Baru & Benda Baru',   port: 4213, isolir: 8213 },
];

const norm = (s) => String(s == null ? '' : s).trim().toLowerCase();
const readJson = (f) => JSON.parse(fs.readFileSync(path.join(DATA, f), 'utf8'));
const clone = (o) => JSON.parse(JSON.stringify(o));
const rupiah = (n) => 'Rp ' + Number(n || 0).toLocaleString('id-ID');

function loadLicenseUrl() {
  try {
    const txt = fs.readFileSync('/opt/pulse-app/control-plane/provisioner.env', 'utf8');
    const m = txt.match(/^LICENSE_URL=(.*)$/m);
    return m ? m[1].trim().replace(/^['"]|['"]$/g, '') : '';
  } catch (e) { return ''; }
}

function usedPorts() {
  try {
    const out = execFileSync('ss', ['-ltnH'], { encoding: 'utf8' });
    const set = new Set();
    for (const line of out.split(/\r?\n/)) {
      const m = line.match(/:(\d+)\s/);
      if (m) set.add(Number(m[1]));
    }
    return set;
  } catch (e) { return new Set(); }
}

function main() {
  const users = readJson('users.json');
  const routers = readJson('routers.json');
  const packages = readJson('packages-catalog.json');
  const publicPackages = readJson('public-packages.json');
  const areas = readJson('areas.json');
  const olts = readJson('olts.json');
  const regions = readJson('regions.json');
  const finance = readJson('finance.json');
  const due = readJson('due.json');
  const customerAreas = readJson('customer-areas.json');
  const pricesRegion = readJson('prices-region.json');
  const settings = readJson('settings.json');
  const appSettings = readJson('app-settings.json');
  const templates = readJson('templates.json');
  const business = readJson('business.json');

  const publicLicenseUrl = loadLicenseUrl();
  if (!publicLicenseUrl) throw new Error('LICENSE_URL tidak ditemukan di provisioner.env');
  // Pakai jalur internal Docker (host gateway) seperti tenant zztest yang sudah terbukti;
  // jalur publik hanya cadangan.
  const licenseUrl = 'http://172.17.0.1:5000/license';

  const portsInUse = usedPorts();
  const db = new DatabaseSync(DB_PATH);
  db.exec('PRAGMA busy_timeout=5000');
  const existingSlugs = new Set(db.prepare('SELECT slug FROM tenants WHERE slug IS NOT NULL').all().map((r) => r.slug));
  const existingPlan = db.prepare("SELECT * FROM plans WHERE id='internal'").get();

  const plan = [];
  for (const t of TENANTS) {
    const user = users.find((u) => norm(u.username) === norm(t.username));
    if (!user) { plan.push({ ...t, error: 'akun tidak ditemukan' }); continue; }
    const regs = (user.regions || []).map(String).filter(Boolean);
    if (!regs.length) { plan.push({ ...t, error: 'akun tidak punya wilayah' }); continue; }
    const inR = (x) => regs.some((r) => norm(r) === norm(x));
    const routersT = routers.filter((r) => inR(r.region));
    const packagesT = packages.filter((p) => inR(p.region));
    const publicT = publicPackages.filter((p) => inR(p.region));
    const areasT = areas.filter((a) => inR(a.region));
    const oltsT = olts.filter((o) => inR(o.region));
    const regionsT = regions.filter((r) => inR(r.name));
    const paymentsT = (finance.payments || []).filter((p) => inR(p.region));
    const expensesT = (finance.expenses || []).filter((e) => inR(e.region));
    const payUsers = new Set(paymentsT.map((p) => p.username).filter(Boolean));
    const areaNames = new Set(areasT.map((a) => norm(a.name)));
    const custAreasT = {};
    for (const [cust, area] of Object.entries(customerAreas || {})) {
      if (payUsers.has(cust) || areaNames.has(norm(area))) custAreasT[cust] = area;
    }
    const dueT = {};
    for (const [cust, date] of Object.entries(due || {})) {
      if (payUsers.has(cust) || custAreasT[cust]) dueT[cust] = date;
    }
    const pricesT = {};
    for (const [k, v] of Object.entries(pricesRegion || {})) {
      if (regs.some((r) => norm(r) === norm(k))) pricesT[k] = v;
    }
    const dataDir = path.join(ROOT, t.slug, 'data');
    const conflicts = [];
    if (existingSlugs.has(t.slug)) conflicts.push('slug sudah ada di cloud.db');
    if (portsInUse.has(t.port)) conflicts.push('port ' + t.port + ' terpakai');
    if (portsInUse.has(t.isolir)) conflicts.push('port isolir ' + t.isolir + ' terpakai');
    if (fs.existsSync(path.join(dataDir, 'users.json'))) conflicts.push('data tenant sudah ada');
    plan.push({
      ...t, user, regions: regs,
      counts: {
        routers: routersT.length, packages: packagesT.length, publicPackages: publicT.length,
        areas: areasT.length, olts: oltsT.length, regions: regionsT.length,
        payments: paymentsT.length, expenses: expensesT.length,
        due: Object.keys(dueT).length, customerAreas: Object.keys(custAreasT).length,
        pricesRegions: Object.keys(pricesT).length,
      },
      routerLabels: routersT.map((r) => r.label),
      dataDir, conflicts,
      payload: {
        routers: routersT, packages: packagesT, publicPackages: publicT,
        areas: areasT, olts: oltsT, regions: regionsT,
        payments: paymentsT, expenses: expensesT, due: dueT,
        customerAreas: custAreasT, pricesRegion: pricesT,
      },
    });
  }

  console.log('STAMP :', STAMP);
  console.log('LICENSE_URL :', licenseUrl, '(publik:', publicLicenseUrl + ')');
  console.log('PLAN internal :', existingPlan ? 'sudah ada' : 'akan dibuat (harga 0, maks 50 router / 10000 klien)');
  console.log('');
  for (const p of plan) {
    if (p.error) { console.log(`!! ${p.username.padEnd(8)} GAGAL: ${p.error}`); continue; }
    console.log(`== ${p.username.padEnd(8)} -> ${p.slug} (${p.name})`);
    console.log(`   wilayah : ${p.regions.join(', ')}`);
    console.log(`   router  : ${p.counts.routers} ${p.routerLabels.length ? '[' + p.routerLabels.join(', ') + ']' : '(kosong)'}`);
    console.log(`   paket   : ${p.counts.packages} | area: ${p.counts.areas} | OLT: ${p.counts.olts} | region: ${p.counts.regions}`);
    console.log(`   bayar   : ${p.counts.payments} | biaya: ${p.counts.expenses} | due: ${p.counts.due} | cust-area: ${p.counts.customerAreas}`);
    console.log(`   port    : ${p.port}/${p.isolir} | data: ${p.dataDir}`);
    if (p.conflicts.length) console.log('   KONFLIK : ' + p.conflicts.join('; '));
    console.log('');
  }
  const bad = plan.filter((p) => p.error || p.conflicts.length);
  if (bad.length) {
    console.log('ADA MASALAH pada', bad.length, 'tenant. Perbaiki dulu sebelum --apply.');
    if (!APPLY) return;
    throw new Error('dibatalkan karena ada konflik');
  }
  if (!APPLY) { console.log('DRY-RUN selesai. Tidak ada perubahan.'); return; }

  // ---------- APPLY ----------
  fs.mkdirSync(OUT, { recursive: true, mode: 0o700 });
  const manifest = { stamp: STAMP, licenseUrl, tenants: [] };
  const provLines = ['#!/bin/bash', 'set -euo pipefail', '', "export PULSE_IMAGE=${PULSE_IMAGE:-pulse:latest}", ''];

  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare("INSERT OR IGNORE INTO plans (id,name,price,max_routers,max_users,period_days,active,max_clients) VALUES ('internal','Internal',0,50,NULL,30,1,10000)").run();
    const now = Date.now();
    const validUntil = now + 365 * 86400000;
    for (const p of plan) {
      const id = 'ten_' + crypto.randomBytes(6).toString('hex');
      const token = 'pls_' + crypto.randomBytes(24).toString('hex');
      const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
      const provUrl = `${HUB}/pilih-set?k=${encodeURIComponent(p.slug)}`;
      db.prepare(`INSERT INTO tenants
        (id,name,email,phone,plan_id,token_hash,status,valid_until,created_at,slug,port,isolir_port,
         prov_status,prov_url,prov_at,note)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        id, p.name, p.user.email || null, p.user.phone || null, 'internal', tokenHash,
        'active', validUntil, now, p.slug, p.port, p.isolir,
        'done', provUrl, now, 'internal-split-' + STAMP
      );
      manifest.tenants.push({
        id, slug: p.slug, name: p.name, username: p.username, email: p.user.email || null,
        regions: p.regions, port: p.port, isolirPort: p.isolir, token, provUrl,
        dataDir: p.dataDir, counts: p.counts, routers: p.routerLabels,
      });
      provLines.push(`docker inspect 'pulse-${p.slug}' >/dev/null 2>&1 && echo 'SKIP pulse-${p.slug} (sudah ada)' || bash /opt/pulse-app/control-plane/provision.sh '${p.slug}' '${p.port}' '${p.isolir}' '${token}' '${licenseUrl}'`);
    }
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch (_) {}
    throw e;
  }

  // Seed data tenant
  for (const p of plan) {
    const dir = p.dataDir;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const owner = {
      id: p.user.id, username: p.user.username, salt: p.user.salt, hash: p.user.hash,
      role: 'admin', owner: true, regions: [], email: p.user.email || '', phone: p.user.phone || '',
      createdAt: p.user.createdAt || new Date().toISOString(), sessionVersion: Number(p.user.sessionVersion || 1),
    };
    // Tenant berjalan di dalam container: pengecekan layanan host (systemd/nginx/backup)
    // pasti gagal dan hanya menghasilkan alarm palsu. Matikan, biarkan cek router tetap jalan.
    const tenantSettings = clone(settings);
    tenantSettings.monitor = tenantSettings.monitor || {};
    tenantSettings.monitor.healthChecks = Object.assign({}, tenantSettings.monitor.healthChecks || {}, {
      enabled: false, services: [], http: [], tcp: [],
    });
    const files = {
      'users.json': [owner],
      'routers.json': p.payload.routers,
      'packages-catalog.json': p.payload.packages,
      'public-packages.json': p.payload.publicPackages,
      'areas.json': p.payload.areas,
      'olts.json': p.payload.olts,
      'regions.json': p.payload.regions,
      'finance.json': { payments: p.payload.payments, expenses: p.payload.expenses, agents: [], assign: {}, settlements: [] },
      'due.json': p.payload.due,
      'customer-areas.json': p.payload.customerAreas,
      'prices-region.json': p.payload.pricesRegion,
      'app-settings.json': clone(appSettings),
      'settings.json': tenantSettings,
      'templates.json': clone(templates),
      'business.json': clone(business),
      'sessions.json': {},
      'audit.json': [],
      'incidents.json': [],
      'notes.json': [],
      'expired.json': [],
      'psb.json': [],
      'tickets.json': [],
      'acs-assign.json': [],
      'metrics-history.json': { updatedAt: 0, series: {} },
      'olt-status.json': {},
      'alert-state.json': {},
      'uptime-daily.json': { series: {} },
      'hotspot.json': { vouchers: [] },
      'vpn.json': { server: {}, clients: [], forwards: [] },
    };
    for (const [f, val] of Object.entries(files)) {
      fs.writeFileSync(path.join(dir, f), JSON.stringify(val, null, 2) + '\n', { mode: 0o644 });
    }
  }

  fs.writeFileSync(path.join(OUT, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600 });
  fs.writeFileSync(path.join(OUT, 'provision.sh'), provLines.join('\n') + '\n', { mode: 0o700 });
  console.log('APPLY selesai.');
  console.log('Manifest (rahasia, berisi token):', path.join(OUT, 'manifest.json'));
  console.log('Skrip provisioning             :', path.join(OUT, 'provision.sh'));
  console.log('Jalankan provisioning         : bash ' + path.join(OUT, 'provision.sh'));
  console.log('');
  console.log('Ringkasan:');
  for (const m of manifest.tenants) console.log(`  ${m.slug.padEnd(20)} port ${m.port}/${m.isolirPort}  ${m.provUrl}`);
}

main();
