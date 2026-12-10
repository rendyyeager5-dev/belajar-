# Pulse v4.14.0 (gabungan semua paket)

Paket ini menyatukan: saas v4.11.0 + member area v4.12.0 + client area v4.13.0 + admin web (port 4050), jadi tidak ada lagi tumpang-tindih file antar zip.
`pulse-landing` (v1.5.0) dikirim terpisah.

## Perubahan
1. **Login pelanggan = email + kata sandi** (bukan token lisensi), di Member Area dan Langganan web jualan. Daftar sekarang membuat kata sandi. Ganti sandi dari Member Area; admin bisa Atur/Reset sandi di panel. Akun lama bisa mengatur sandi sekali dengan token.
2. **Tidak ada lagi port yang terbuka tanpa HTTPS secara bawaan**: admin-web dan member-web bind `127.0.0.1`, `install.sh` tidak lagi membuka ufw, ada `deploy/nginx-pulse.conf.example`. Client area menolak login lewat HTTP bila di belakang proxy.
3. **Harga sinkron**: paket bawaan cloud kini sama dengan web jualan (4 paket), README-SAAS diperbarui. Cloud yang sudah berjalan tetap perlu `PUT /admin/plans` dengan `plans-baru.json`.
4. **Port admin web = 4050** di semua file dan dokumentasi (sebelumnya campur 8080).
5. **Versi dirapikan**: satu pohon, `extra.js` = basis member area + `require('./isolir')` dari client area.
6. **Client area**: cache baca router (`CLIENT_CACHE_SECONDS`, bawaan 20 detik).
7. **Admin web**: sesi bertahan setelah restart (hanya hash disimpan).
8. Bug kecil: nomor WhatsApp dari formulir daftar tidak terkirim ke cloud. Sudah diperbaiki.

## Yang TIDAK berubah / masih keterbatasan
- Pelanggan RADIUS belum bisa login ke Client Area.
- Sesi Member Area dan Client Area tetap di memori (restart = login ulang); sengaja, agar tidak menyimpan kredensial ke disk.
- Belum diuji dengan router MikroTik asli, Midtrans sungguhan, atau SMTP sungguhan.

## Peralihan dari versi lama
1. Cadangkan `cloud/data/` lalu pasang file baru; control plane menambah kolom `pw_hash` otomatis.
2. `PUT /admin/plans` dengan `pulse-landing/plans-baru.json` (bila harga belum sinkron).
3. Pasang nginx + HTTPS; setelahnya `systemctl restart pulse-cloud pulse-admin-web pulse-member-web pulse-landing`. Admin web tidak lagi bisa dibuka lewat `http://IP:4050` dari luar server.
4. Beri sandi ke akun lama (panel > Atur sandi) atau minta pelanggan memakai tautan akun lama di halaman login Member Area.
5. Rebuild image `pulse:latest` dan restart container tenant (untuk cache client area, Dockerfile, dan `extra.js` gabungan).
