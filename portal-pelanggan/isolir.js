'use strict';
// Halaman isolir: SATU halaman yang sama untuk semua pelanggan (tanpa data per pelanggan), dilayani di ISOLIR_PAGE_PORT.
// MikroTik me-redirect HTTP pelanggan berprofil isolir ke sini lewat VPN. Teks dari .env, tampilan dari isolir.html.
const fs = require('fs');
const path = require('path');
const http = require('http');

module.exports = function setupIsolirPage() {
  const port = parseInt(process.env.ISOLIR_PAGE_PORT, 10) || 8081;
  const esc = (t) => String(t || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const title = process.env.ISOLIR_TITLE || 'Layanan Internet Anda Dinonaktifkan Sementara';
  const text = process.env.ISOLIR_MESSAGE || 'Masa aktif layanan Anda telah berakhir. Silakan lakukan pembayaran tagihan agar internet aktif kembali.';
  const contact = process.env.ISOLIR_CONTACT || '';
  const clientUrl = /^https?:\/\//i.test(process.env.ISOLIR_CLIENT_URL || '') ? process.env.ISOLIR_CLIENT_URL : '';
  let tpl;
  try { tpl = fs.readFileSync(path.join(__dirname, 'isolir.html'), 'utf8'); } catch (e) { console.warn('[isolir] isolir.html tidak ditemukan:', e.message); return; }
  const cut = (s, tag, keep) => s.replace(new RegExp(`<!--${tag}-->([\\s\\S]*?)<!--/${tag}-->`), keep ? '$1' : '');
  let out = cut(tpl, 'CONTACT', !!contact); out = cut(out, 'CLIENT', !!clientUrl);
  const page = out.replace(/__TITLE__/g, esc(title)).replace(/__MESSAGE__/g, esc(text)).replace(/__CONTACT__/g, esc(contact)).replace(/__CLIENT_URL__/g, esc(clientUrl));
  const srv = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(req.method === 'HEAD' ? undefined : page); });
  srv.on('error', (e) => console.warn('[isolir] halaman isolir tidak aktif:', e.message));
  srv.listen(port, '0.0.0.0', () => console.log('[isolir] halaman isolir di port ' + port));
};
