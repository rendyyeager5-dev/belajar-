'use strict';
// Provisioner Pulse: agen di VPS (host yang punya Docker) yang membuat instance tenant otomatis.
// Alur: tanya control plane (GET /admin/provision/next) -> jalankan provision.sh (docker) -> tulis konfigurasi nginx -> lapor hasil.
// Tanpa dependensi npm (Node 18+). Jalankan sebagai root/user yang boleh memakai docker dan menulis NGINX_DIR. Contoh service: cloud/pulse-provisioner.service
//
// Env:
//   CLOUD_URL=http://127.0.0.1:5000   CLOUD_ADMIN_TOKEN=...            (wajib)
//   LICENSE_URL=https://cloud.domain.id/license                         (wajib; alamat yang dilihat instance tenant)
//   BASE_DOMAIN=pulse.domain.id       tenant dapat https://<slug>.pulse.domain.id (wajib bila NGINX_DIR diisi)
//   NGINX_DIR=/etc/nginx/conf.d       kosong = tidak menulis nginx (Anda atur proxy sendiri)
//   SSL_CERT / SSL_KEY                sertifikat wildcard *.BASE_DOMAIN (wajib bila NGINX_DIR diisi)
//   PULSE_ROOT=/opt/pulse  PULSE_IMAGE=pulse:latest  POLL_SECONDS=10
// Pakai: node control-plane/provisioner.js [--once]
const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');

const CLOUD = (process.env.CLOUD_URL || 'http://127.0.0.1:5000').replace(/\/$/, '');
const ADMIN = process.env.CLOUD_ADMIN_TOKEN || '';
const LICENSE_URL = process.env.LICENSE_URL || '';
const BASE = String(process.env.BASE_DOMAIN || '').replace(/^\.+|\.+$/g, '');
const NGINX_DIR = process.env.NGINX_DIR || '';
const SSL_CERT = process.env.SSL_CERT || '', SSL_KEY = process.env.SSL_KEY || '';
const ROOT = process.env.PULSE_ROOT || '/opt/pulse';
const POLL = (parseInt(process.env.POLL_SECONDS, 10) || 10) * 1000;
const SH = process.env.PROVISION_SH || path.join(__dirname, 'provision.sh');
const log = (...a) => console.log('[provisioner]', ...a);

const SLUG = /^[a-z0-9][a-z0-9-]{1,30}$/, TOKEN = /^pls_[0-9a-f]{48}$/;
const okPort = (n) => Number.isInteger(n) && n >= 1024 && n <= 65535;
const run = (cmd, args, opt = {}) => new Promise((res, rej) => execFile(cmd, args, { timeout: 180000, maxBuffer: 1 << 20, ...opt }, (e, out, err) => (e ? rej(new Error(String(err || e.message).trim().slice(-300))) : res(String(out)))));
const api = (p, o = {}) => fetch(CLOUD + p, { ...o, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + ADMIN }, signal: AbortSignal.timeout(15000) });

function nginxConf(slug, port) {
  const host = slug + '-app.' + BASE;
  const proxy = `  client_max_body_size 20m;
  location / {
    proxy_pass http://127.0.0.1:${port};
    proxy_set_header Host $host; proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for; proxy_set_header X-Forwarded-Proto $scheme;
    proxy_http_version 1.1; proxy_set_header Upgrade $http_upgrade; proxy_set_header Connection "upgrade";
    proxy_read_timeout 120s;
  }`;
  // Tanpa SSL_CERT/SSL_KEY: cukup HTTP di origin (cocok bila TLS diterminasi Cloudflare/proxy lain).
  if (!SSL_CERT || !SSL_KEY) {
    return `# dibuat otomatis oleh pulse provisioner, jangan diedit manual
server {
  listen 80; server_name ${host};
${proxy}
}
`;
  }
  return `# dibuat otomatis oleh pulse provisioner, jangan diedit manual
server { listen 80; server_name ${host}; return 301 https://$host$request_uri; }
server {
  listen 443 ssl; http2 on; server_name ${host};
  ssl_certificate ${SSL_CERT}; ssl_certificate_key ${SSL_KEY};
${proxy}
}
`;
}

async function writeNginx(slug, port) {
  if (!NGINX_DIR) return;
  if (!BASE) throw new Error('BASE_DOMAIN wajib bila NGINX_DIR diisi');
  const file = path.join(NGINX_DIR, 'pulse-' + slug + '.conf');
  fs.writeFileSync(file, nginxConf(slug, port), { mode: 0o644 });
  try { await run('nginx', ['-t']); await run('nginx', ['-s', 'reload']); }
  catch (e) { try { fs.unlinkSync(file); } catch (_) { /* noop */ } throw new Error('nginx menolak konfigurasi: ' + e.message); }
}

async function handle(job) {
  if (!SLUG.test(job.slug) || !TOKEN.test(job.token) || !okPort(job.port) || !okPort(job.isolirPort)) throw new Error('data pekerjaan tidak valid');
  if (job.kind === 'retoken') { // token baru: ganti di .env instance lalu restart
    const envFile = path.join(ROOT, job.slug, '.env');
    const txt = fs.readFileSync(envFile, 'utf8');
    if (!/^LICENSE_TOKEN=/m.test(txt)) throw new Error('LICENSE_TOKEN tidak ada di ' + envFile);
    fs.writeFileSync(envFile, txt.replace(/^LICENSE_TOKEN=.*$/m, 'LICENSE_TOKEN=' + job.token), { mode: 0o600 });
    await run('docker', ['restart', 'pulse-' + job.slug]);
    return;
  }
  if (!LICENSE_URL) throw new Error('LICENSE_URL belum diisi');
  try { await run('bash', [SH, job.slug, String(job.port), String(job.isolirPort), job.token, LICENSE_URL], { env: process.env }); }
  catch (e) { if (!/sudah ada/.test(e.message)) throw e; log('container sudah ada, lanjut ke proxy:', job.slug); } // percobaan ulang setelah gagal di tengah jalan
  await writeNginx(job.slug, job.port);
}

async function tick() {
  let d;
  try { const r = await api('/admin/provision/next'); if (r.status === 401) throw new Error('token admin ditolak'); d = await r.json(); } catch (e) { log('tidak bisa menghubungi cloud:', e.message); return false; }
  const job = d && d.job; if (!job) return false;
  log('mengerjakan', job.kind, job.slug);
  let body;
  try { await handle(job); body = { ok: true, url: BASE ? 'https://' + job.slug + '-app.' + BASE : undefined }; log('selesai', job.slug); }
  catch (e) { body = { ok: false, error: e.message }; log('GAGAL', job.slug, e.message); }
  try { await api('/admin/provision/' + encodeURIComponent(job.tenantId) + '/result', { method: 'POST', body: JSON.stringify(body) }); } catch (e) { log('gagal melapor:', e.message); }
  return true;
}

if (require.main === module) {
  if (ADMIN.length < 16) { console.error('CLOUD_ADMIN_TOKEN wajib diisi.'); process.exit(1); }
  if (process.argv.includes('--once')) tick().then(() => process.exit(0));
  else { log('berjalan, polling tiap', POLL / 1000, 'dtk ke', CLOUD); const loop = async () => { let more = true; while (more) more = await tick(); setTimeout(loop, POLL); }; loop(); }
}
module.exports = { nginxConf, handle };
