# Catatan Operasional Pulse Billing

Dokumen singkat untuk pemilik/operator. Tidak berisi kata sandi.

## 1. Alamat layanan

| Layanan | URL |
|---|---|
| Web jualan (landing) | https://ntwr-mon.web.id |
| Aplikasi billing tenant (domain utama) | https://bill.ntwr-mon.web.id |
| Panel admin SaaS | https://admin.ntwr-mon.web.id |
| Member area pelanggan | https://memberarea.ntwr-mon.web.id |
| API lisensi / control plane | https://app.ntwr-mon.web.id |
| Monitoring server | https://uptime-kuma.ntwr-mon.web.id |

Semua TLS diterminasi di Cloudflare (mode Flexible). Origin hanya membuka port 80
dan hanya Cloudflare + localhost yang bisa menjangkau layanan internal (UFW).

## 2. Akses tenant

- **Cara utama:** `https://<slug>-app.ntwr-mon.web.id` (butuh DNS wildcard `*` di Cloudflare,
  proxied ke origin yang sama). Selama wildcard belum dibuat, gunakan cara cadangan.
- **Cara cadangan (sudah aktif):** buka `https://bill.ntwr-mon.web.id/pilih`,
  masukkan slug tenant (mis. `zztest`), lalu login. Pilihan disimpan di cookie
  `pulse_tenant` selama 1 tahun.
- Tautan **buka dashboard** di member area/admin otomatis memakai mode cadangan
  (`https://bill.ntwr-mon.web.id/pilih-set?k=<slug>`) karena
  `TENANT_URL_MODE=path` di `cloud.env`. Setelah DNS wildcard tersedia, ubah
  menjadi `TENANT_URL_MODE=subdomain` lalu `systemctl restart pulse-cloud`.
- Peta tenant (`/etc/nginx/conf.d/pulse-tenants-map.conf`) dan routing subdomain
  (`pulse-host-routing.conf`) dibuat otomatis dari `cloud.db` tiap 2 menit oleh
  `pulse-sync-tenants.sh` dan `pulse-sync-nginx.sh`.

### 2.1 Daftar tenant internal (dipisah per wilayah)

Dibuat 11 Des 2026 dari data instance utama. Tiap tenant punya container,
data, dan akun owner sendiri (password sama dengan akun lamanya). Instance
utama tetap utuh dan tetap dipegang `rendy` sebagai owner pusat.

| Akun owner | Slug | Wilayah | Router | Jumlah router | Link masuk |
|---|---|---|---|---|---|
| azalea | `jatipancur` | JATIPANCUR | SIGNALL-AZNET | 1 | `/pilih-set?k=jatipancur` |
| lutfi | `rando-bwa-dukuh-lor` | RANDO BWA, DUKUH LOR | (belum ada) | 0 | `/pilih-set?k=rando-bwa-dukuh-lor` |
| juhri | `ancaran` | ANCARAN | PMY-ANC | 1 | `/pilih-set?k=ancaran` |
| asep | `cihideng-hilir` | CIHIDENG HILIR | PMY-CHDNG HLR | 1 | `/pilih-set?k=cihideng-hilir` |
| rian | `ciawi-japura` | CIAWI JAPURA | RO-PMY-CWI J | 1 | `/pilih-set?k=ciawi-japura` |
| adhi | `windu-haji` | WINDU HAJI | RO-BYN-WINDU | 1 | `/pilih-set?k=windu-haji` |
| marwan | `sepatan-benda` | SEPATAN BARU, BENDA BARU | RO-DIST-SPT01, RO-DISTRB-BENDA | 2 | `/pilih-set?k=sepatan-benda` |

Awali dengan `https://bill.ntwr-mon.web.id`. Lisensi tiap tenant: plan
**Internal** (Rp0), berlaku sampai **11 Des 2027**. Port dashboard 4201–4213,
halaman isolir 8201–8213 (hanya di `127.0.0.1`).

Catatan: `lutfi` belum punya router karena wilayahnya belum terdaftar di
`routers.json`; router bisa ditambahkan dari dalam tenant-nya sendiri.

### 2.2 Pindah antar tenant / kembali ke utama

- Masuk tenant: `/pilih-set?k=<slug>` (cookie 1 tahun).
- Kembali ke instance utama: `/pilih-keluar`.
- Cookie sesi (`connect.sid`) ikut dihapus saat berganti tenant agar tidak
  tertukar.

## 3. Billing

Diatur lewat `/opt/pulse-app/control-plane/cloud.env` lalu
`systemctl restart pulse-cloud`.

| Variabel | Arti | Bawaan |
|---|---|---|
| `TAX_PERCENT` | PPN yang ditambahkan ke subtotal (0 = tanpa PPN) | `0` |
| `RENEW_WINDOW_DAYS` | Invoice dibuat otomatis bila sisa masa aktif ≤ N hari | `7` |
| `DUNNING_DAYS` | Hari pengingat sebelum jatuh tempo | `7,3,1` |
| `AUTO_SUSPEND` | Tangguhkan otomatis setelah masa tenggang | `true` |
| `SUSPEND_GRACE_DAYS` | Masa tenggang setelah jatuh tempo sebelum ditangguhkan | `3` |
| `AUTO_INVOICE` | Buat invoice otomatis tiap 12 jam | `true` |

- Nomor invoice: `INV/YYYYMM/NNNN` (berurutan per bulan, unik).
- Total invoice = subtotal + PPN. `amount` selalu berisi total (kompatibel kode lama).
- Pembayaran yang diterima otomatis menghapus status pengingat dan mengaktifkan
  kembali tenant yang ditangguhkan.
- Ekspor: `GET /admin/export/invoices.csv` dan `/admin/export/tenants.csv`
  (tombol unduh ada di tab Ringkasan dan Invoice panel admin).
- Cetak invoice: tombol **Cetak** di tab Invoice atau modal Pembayaran.
- Kuitansi pelanggan: tombol **Bukti** di Member Area (cetak/simpan PDF lewat browser).

### Mengaktifkan PPN

```
TAX_PERCENT=11
```

Harga di landing akan otomatis menampilkan “Harga belum termasuk PPN 11%”.
Invoice baru memakai PPN; invoice lama tidak diubah.

## 4. Pembayaran online

`web-penjualan/.env`:

```
PAY_PROVIDER=midtrans
MIDTRANS_SERVER_KEY=...
MIDTRANS_ENV=production
PAYMENT_WEBHOOK_SECRET=...   # harus sama dengan cloud.env
```

Webhook Midtrans: `https://ntwr-mon.web.id/api/midtrans/notify`.
Tanpa kredensial, provider tetap `manual` (transfer + konfirmasi admin).

## 5. Backup & restore

- Jadwal: setiap hari 02:17 UTC, `/usr/local/sbin/pulse-backup-full.sh`.
- Isi: kode app, snapshot konsisten `cloud.db`, kunci lisensi, seluruh data tenant,
  `.env`, nginx, systemd, fail2ban, dan skrip operasional.
- Lokasi: `/root/backups/pulse/pulse-full-*.tar.gz` (+ `.sha256`), retensi 14 hari.
- Verifikasi otomatis: baris `verify=OK` di `/var/log/pulse-backup.log`.
- Offsite: isi `RCLONE_REMOTE=remote:path` di `/etc/pulse-backup.env`.

Restore singkat:

```
tar -xzf /root/backups/pulse/pulse-full-XXXX.tar.gz -C /tmp/restore
# hentikan layanan, salin balik pulse-app, data tenant, nginx, systemd, lalu:
systemctl daemon-reload && systemctl restart pulse-cloud pulse-provisioner \
  pulse-admin-web pulse-member-web pulse-landing nginx
```

## 6. Pemantauan

- `/usr/local/sbin/pulse-health.sh` tiap 5 menit; hasil masalah ke
  `/var/log/pulse-health.log` dan syslog (`logger -t pulse-health`).
- Uptime Kuma: `https://uptime-kuma.ntwr-mon.web.id` (database sudah diperbaiki,
  silakan buat akun admin pertama dan tambahkan monitor HTTP:
  landing `/api/plans`, admin `/login`, member `/login`, bill `/`, cloud `/healthz`).

## 7. Keamanan

- Panel admin dan member area hanya listen di `127.0.0.1`, diakses lewat nginx.
- Header keamanan (HSTS, nosniff, frame, referrer, permissions, CSP report-only)
  dipasang di landing, admin, member, dan cloud.
- `server_tokens off` aktif; versi nginx tidak dibocorkan.
- Login dibatasi (`limit_req zone=pulse_login`) dan fail2ban aktif.
- **Tindakan yang disarankan:** ganti kata sandi SSH `root` (kata sandi lama sempat
  tertulis di chat/plaintext), lalu pasang login kunci SSH dan nonaktifkan
  `PasswordAuthentication`.

## 8. Jika router atau akun terlihat kosong

Data tidak hilang. Biasanya penyebabnya adalah **akun yang dipakai saat login**:

- **Owner** (`rendy`) melihat **semua** router dan menu **Akun**.
- **Admin Wilayah** (mis. `rian` = CIAWI JAPURA, `juhri` = ANCARAN) hanya melihat
  router di wilayahnya (1 router) dan daftar akunnya kosong. Ini memang desain
  pembatasan wilayah, bukan data hilang.
- Cek badge di kanan atas: `Owner` / `Admin Wilayah - <wilayah>`.
- Untuk melihat semuanya: tombol **Keluar**, lalu login dengan username **rendy**
  (owner) dan hapus centang **Ingat saya** agar username admin wilayah tidak
  terisi otomatis lagi. Dari panel admin, tombol **Buka Pulse Monitor** juga
  masuk otomatis sebagai owner (SSO).
- Jangan memakai `/pilih-set?k=zztest` untuk akun utama. Itu instance demo tenant
  yang memang kosong (0 router). Untuk kembali: `/pilih-keluar`.
- Saat berganti tenant, nginx menghapus cookie sesi (`connect.sid`) sekaligus,
  supaya sesi aplikasi utama dan aplikasi tenant tidak saling tertukar.

## 9. Yang masih perlu disiapkan pemilik

1. **DNS wildcard** `*` (atau `*.ntwr-mon.web.id`) di Cloudflare, proxied, agar
   subdomain `<slug>-app` berfungsi. Tanpa itu, pakai `/pilih` (mode `path`).
   Setelah wildcard aktif, set `TENANT_URL_MODE=subdomain` di `cloud.env`.
2. **Kredensial Midtrans** (atau gateway lain) untuk pembayaran otomatis.
3. **Offsite backup** (rclone ke Google Drive/S3) agar backup tidak hanya di VPS.
4. **WhatsApp/SMTP** di `cloud.env` (`WA_API_URL`, `SMTP_*`) agar pengingat dan
   invoice benar-benar terkirim. Tanpa itu pesan hanya masuk antrean.
   Setelah WA/SMTP aktif dan DNS wildcard siap, set `AUTO_PROVISION=true` agar
   tenant baru dibuat otomatis (sekarang masih manual lewat panel admin).

## 10. VPN WireGuard, Isolir, dan Ping Pelanggan (11 Des 2026)

- **VPN server** memakai WireGuard `wg0` di `10.88.0.1/24`, port publik
  `51820/udp` (UFW dibuka). Konfigurasi: `/etc/wireguard/wg0.conf`; daftar peer
  router: `/opt/pulse-app/mikrotik-monitor/data/wireguard-peers.json`.
  Peer ikut dipulihkan otomatis saat `wg-quick@wg0` restart (PostUp `wg addconf`).
- **Halaman isolir** tetap di port `8081/tcp` (UFW dibuka). RouterOS 7 diarahkan
  lewat tunnel ke `10.88.0.1:8081`; RouterOS 6 memakai URL publik
  `http://191.222.33.37:8081/` karena belum mendukung WireGuard.
- Menu **Mikrotik › VPN Server & Isolir**:
  - `Siapkan / Perbarui VPN Server` membuat kunci + menyalakan `wg0` + UFW.
  - `Buat / Perbarui VPN` membuat peer dan mengunduh skrip `.rsc` per router.
  - Skrip **tidak** diterapkan otomatis. Tempel di WinBox › New Terminal.
  - Profil isolir memakai profil yang sudah ada di router (mis. `prof-expire`,
    `EXPIRE`, `EXPIRE-USER`, `isolir`, `EXPIRE_PULSE`). Profil lama **tidak
    diubah**; skrip hanya membuat profil baru bila belum ada.
  - Profil bisa dipaksa per router lewat kolom **Profil Isolir** di form router.
- **Ping pelanggan**: tombol `Ping` di kartu pelanggan menjalankan `/ping` dari
  router tempat pelanggan terdaftar. Hasil: alamat, status online, packet loss,
  dan min/rata-rata/maks (durasi RouterOS seperti `1ms200us` sudah dikonversi).
- **Penting (JATIPANCUR/SIGNALL-AZNET):** grup user API `pulse` belum punya
  policy `test`, jadi ping ditolak `not enough permissions (9)`. Tambahkan
  policy `test` ke grup/user API itu bila ping dari Pulse ingin dipakai.
- **Image tenant:** `pulse:latest` sudah di-rebuild dengan fitur ini. Container
  tenant yang sedang jalan masih memakai image lama sampai di-recreate
  (`docker rm -f pulse-<slug>` + jalankan `provision.sh`). Data tenant tidak
  terhapus. Jangan recreate tanpa persetujuan karena terjadi downtime singkat.

## 2026-12-13 — Perbaikan SSTP SoftEther (upgrade 5.2.5192)

- Server SoftEther di-upgrade dari paket Ubuntu 5.01.9674 ke **SoftEther VPN 5.2.5192** (build dari source, OQS/post-quantum dimatikan).
- Lokasi baru: `/opt/softether/vpnserver/` (binary `vpnserver`, `vpncmd`, `hamcore.se2`, config `vpn_server.config`, log di `server_log/`).
- Service: `softether-vpnserver` (systemd unit diperbarui, `WorkingDirectory=/opt/softether/vpnserver`, `ReadWritePaths=/opt/softether /var/lib/softether`).
- `/usr/bin/vpncmd` sekarang symlink ke binary 5.2.
- Backup sebelum upgrade: `/opt/pulse-backups/20261213-004956-softether/`.
- Hasil uji: SSTP membalas `HTTP/1.1 200 OK`; klien SSTP `sstpc` berhasil autentikasi dan mendapat IP `10.90.0.10` peer `10.90.0.254`.
- L2TP/IPsec tetap aktif (UDP 500/4500 listening), local bridge `PULSE -> tap_pulse` berstatus Operating.
- Catatan: bila suatu saat paket `softether-vpnserver` dari apt di-upgrade, unit systemd bisa tertimpa; service Pulse memakai binary di `/opt/softether`, bukan paket apt.

### Ping pelanggan JATIPANCUR (tertunda)

- User API `pulse` di JATIPANCUR tidak punya izin `policy`, jadi `/user group set` ditolak (`not enough permissions`).
- Jalankan di WinBox/terminal router JATIPANCUR sebagai admin penuh:
  `/user group set [find name="pulse"] policy="read,write,sensitive,api,!local,!telnet,!ssh,!ftp,!reboot,!policy,test,!winbox,!password,!web,!sniff,!romon,!rest-api"`
- Setelah itu ping dari Pulse ke pelanggan JATIPANCUR akan diizinkan.

## 2026-12-14 — Client area baru + restrukturisasi aset panel

### Client area pelanggan (`https://clientarea.ntwr-mon.web.id`)
- `portal-pelanggan/client-web/login.html` dan `app.html` ditulis ulang:
  login PPPoE dengan tampilan kartu modern, tombol lihat sandi, ingat username,
  pesan galat yang jelas, dan layout responsif.
- Dashboard pelanggan: kartu sambutan + status layanan/online, chip paket,
  jatuh tempo & tarif, banner isolir/terlambat, data layanan (paket, IP, uptime,
  sisa hari), tagihan belum dibayar, cara membayar (salin info), riwayat
  pembayaran dengan modal bukti bayar + cetak, tombol WhatsApp, serta
  refresh otomatis 60 detik.
- Modal keluar, modal bukti pembayaran, toast, dan print memakai gaya sendiri
  (bukan alert bawaan browser).
- Backup sebelum perubahan: `/opt/pulse-backups/20261214-021442-portal-client/`.
- Login diuji langsung terhadap router produksi (kredensial PPPoE valid → 200,
  `/api/me` mengembalikan data pelanggan); validasi kosong dan sandi salah
  menampilkan pesan yang sesuai.

### Restrukturisasi aset panel (`mikrotik-monitor/public`)
- Aset dipindah ke folder fitur (URL lama di root dihapus):
  - `css/` — semua stylesheet panel + paket.
  - `js/core/` — safe, dialog, app, ui, mobile, license-banner.
  - `js/pelanggan/` — customers (tambah/semua pelanggan), catalog (paket internet).
  - `js/jaringan/` — acs (ONT), olt, ops (interfaces/MikroTik/VPN).
  - `js/keuangan/` — finance, invoice.
  - `js/pengaturan/` — appsettings, modules (wilayah/daerah/integrasi), history.
  - `js/paket/` — paket.js.
- `index.html`, `paket.html`, dan daftar cache `sw.js` diperbarui; cache shell
  dinaikkan ke `pulse-shell-v80`. Semua 30 tab diuji aktif tanpa galat JS/404.
- Backup sebelum restrukturisasi: `/opt/pulse-backups/20261214-022208-public-restructure/`.
- Image `pulse:latest` di-rebuild dan `public/` + portal baru disalin ke seluruh
  container tenant yang berjalan; semuanya merespons 200.

### Uji ulang SSTP & temuan CIAWI (2026-12-14)

- Port API CIAWI `remote.digitaljb.com:30844` kini **terbuka** dari server.
- Router CIAWI sudah punya interface SSTP bernama **PULSE**:
  `connect-to=191.222.33.37:443`, user `pulse-ro-pmy-cwi-j`,
  `verify-server-certificate=false`, `profile=default-encryption`,
  tetapi masih `disabled=yes` / `running=false`. Belum diaktifkan karena
  perubahan konfigurasi router harus disetujui admin.
- Uji kredensial yang sama dari server berhasil: `sstpc` mendapat
  `10.90.0.10`/`10.90.0.11` peer `10.90.0.254`, ping ke `10.90.0.1` dan
  `10.90.0.254` lolos, dan halaman isolir `http://10.90.0.1:8081/`
  merespons **200** lewat tunnel.
- Setelah restart SoftEther, `tap_pulse` tampil `NO-CARRIER` tetapi local
  bridge berstatus `Operating` dan trafik tunnel tetap jalan. Tidak perlu
  tindakan; cukup pastikan `pulse-tap` aktif sebelum `softether-vpnserver`.
- L2TP/IPsec: listener UDP 500/4500 aktif. CIAWI juga punya client L2TP lain
  (`PMY`) yang sedang running, tidak diubah.

### Perbaikan alamat server SoftEther (2026-12-14)

- Local bridge SoftEther membuat interface **tap_tap_pulse** (bukan `tap_pulse`).
  Host diberi alamat **10.90.0.2/24** oleh `pulse-vpn-tap-ip.service`
  (`/usr/local/sbin/pulse-vpn-tap-ip.sh`), berjalan setelah SoftEther.
- `10.90.0.1` adalah gateway SecureNAT dan tidak menjawab ping; karena
  router memakai `add-default-route=no`, gateway ini tidak dipakai.
  Halaman isolir **hanya** bisa diakses di `http://10.90.0.2:8081/`.
- `vpn.js`: `SE_SERVER_IP` diubah dari `10.90.0.1` menjadi `10.90.0.2`
  (dipakai untuk dst-nat HTTP isolir dan filter accept). Sudah disalin ke
  7 container tenant dan service `pulse-monitor` di-restart.
  **Catatan:** perubahan ini masih hasil `docker cp`; rebuild image
  `pulse:latest` diperlukan sebelum container di-recreate.
- Verifikasi: klien SSTP uji (`sstpc`) mendapat `10.90.0.11`, ping ke
  `10.90.0.2` lolos, `curl http://10.90.0.2:8081/` = **200**.
- CIAWI: interface `PULSE` diaktifkan, `running=true`, mendapat
  `10.90.0.10/32` peer `10.90.0.254`; ping router ke `10.90.0.2` lolos.
  `/tool fetch` di CIAWI diblokir `device-mode`, jadi uji HTTP dilakukan
  dari host.
- Backup sebelum perubahan:
  `/opt/pulse-backups/20261214-025103-softether-ip/`.

### Handover owner & isolir CIAWI (2026-12-14)

- Peran **owner pusat** pada akun `rendy` dicabut (`owner` dihapus dari
  `mikrotik-monitor/data/users.json`). Akun tetap admin pusat untuk
  perawatan VPN/router. Login `rendy` sudah diuji (`ok:true`).
  Backup: `/opt/pulse-backups/20261214-025652-handover-owner/users.json`.
- Setiap tenant sudah punya owner sendiri di `data/users.json` container
  masing-masing; pengelolaan billing ada di tangan pengelola tenant.
- **CIAWI — isolir terpasang:**
  - Profil `EXPIRE-USER` diberi `address-list=ISOLIR`.
  - Filter (urutan benar): `pulse-isolir-dns` (UDP 53),
    `pulse-isolir-allow` (TCP ke `10.90.0.2:8081`), lalu
    `pulse-isolir-block` (drop) di posisi ketiga.
  - NAT `pulse-isolir-http`: dstnat TCP 80 -> `10.90.0.2:8081`.
  - Tidak ada pelanggan aktif di profil `EXPIRE-USER` saat pemasangan;
    counter aturan masih 0. Halaman isolir sudah diuji `200` lewat tunnel.
- **Generator skrip diperbaiki** (`vpn.js`): aturan blokir dibuat lebih
  dulu, lalu pengecualian disisipkan `place-before=[find
  comment="pulse-isolir-block"]`. Untuk profil yang sudah ada, skrip kini
  menambahkan `set ... address-list="ISOLIR"` agar isolir benar-benar
  berlaku. Sudah diverifikasi lewat API pembuatan skrip CIAWI.
- **GitHub:** remote `origin` = `git@github.com:rendyyeager5-dev/belajar-.git`.
  Commit lokal sudah dibuat; `git push` masih menunggu deploy key
  `pulse-vps-deploy` didaftarkan di repo GitHub (Settings > Deploy keys,
  centang *Allow write access*).
  Publik key:
  `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIH7DAJ4/riua1txYd4DZRIBXA68Q++3Xs/dBFs9h3eak pulse-vps-deploy`
- Skrip deploy baru: `scripts/deploy-vps.sh` (pull GitHub, backup data,
  npm install bila perlu, restart service host).

### Rebuild image & pembaruan semua tenant (2026-12-15)

- Image `pulse:latest` dibangun ulang (ID `4f45467d25dd`) dari kode terbaru,
  termasuk `vpn.js` (server SoftEther `10.90.0.2`, urutan aturan isolir,
  `address-list` profil lama), panel hasil restrukturisasi, dan portal baru.
- Skrip baru: `scripts/update-tenants.sh`.
  - `bash scripts/update-tenants.sh --slug <slug>` untuk satu tenant.
  - `bash scripts/update-tenants.sh` untuk semua tenant aktif di `cloud.db`.
  - Alur: backup data -> stop + rename container lama -> provision container
    baru dengan `.env`/data yang sama -> cek HTTP -> hapus container lama.
    Bila gagal, container lama dikembalikan otomatis.
- Uji canary `rando-bwa-dukuh-lor`: HTTP 200, data `lutfi` utuh,
  `SE_SERVER_IP = 10.90.0.2`.
- Semua 7 tenant diperbarui: panel `4201..4213` 200, halaman isolir
  `8201..8213` 200, domain `*-app.ntwr-mon.web.id` 200, data pengelola utuh.
  Backup: `/opt/pulse-backups/20261215-050854-tenants/`.

### Portal login & menu pelanggan (2026-12-15)

- Halaman login client area (`NETSTREAM`) didesain ulang: panel kiri bergradasi
  navy-indigo dengan brand, tiga poin layanan, dan kartu login putih di kanan.
  Tampilan mobile memakai header brand berwarna + kartu putih. Bukan lagi
  sekadar putih-hitam.
- Sidebar/drawer panel: menu **Interfaces** dipindah ke dalam grup
  **Pelanggan** (Tambah Pelanggan, Semua Pelanggan, Paket Internet,
  Interfaces, PSB, Anomali Login, Paket Halaman Publik). Grup Pengaturan tetap:
  Pengaturan, Notifikasi, Daerah, Wilayah, Integrasi & API, Akun Saya, Log.
- Service worker dinaikkan ke `pulse-shell-v81`, `mobile.js?v=16`.
- Akun pengelola tenant sudah berstatus **owner**:
  `juhri` (ancaran), `rian` (ciawi-japura), `asep` (cihideng-hilir),
  `azalea` (jatipancur), `lutfi` (rando-bwa-dukuh-lor), `marwan`
  (sepatan-benda), `adhi` (windu-haji). Badge panel menampilkan "Owner".
- Image `pulse:latest` dibangun ulang dan 7 tenant diperbarui; panel 200,
  halaman isolir 200, domain tenant 200.
- Backup: `/opt/pulse-backups/20261215-052207-login-menu/` dan
  `/opt/pulse-backups/20261215-052255-tenants/`.

### Desain ulang panel Pulse (2026-12-15)

- Sidebar/drawer panel sekarang terang: brand putih, menu abu-gelap, item aktif
  indigo, grup Pelanggan/Pengaturan, dan pencarian menu (`Ctrl+K`).
- Topbar putih bersih, bottom navigation terang, kartu konten dan status server
  lebih rapi.
- Dashboard mendapat sapaan + tanggal, tombol cepat Tambah Pelanggan /
  Pelanggan / Tagihan, dan tiga kartu KPI berwarna (Total, Online, Offline)
  mengikuti gaya referensi billing.
- Persentase pelanggan offline dipindah ke dalam kartu Total.
- Halaman login panel memakai latar gradasi indigo dengan kartu putih.
- Service worker `pulse-shell-v83`, `mobile.js?v=17`, `panel.css?v=2`,
  `panel-ui.js?v=1`.
- File baru: `public/css/panel.css`, `public/js/core/panel-ui.js`.
- Image `pulse:latest` dibangun ulang dan 7 tenant diperbarui; panel 200,
  domain tenant 200. Backup:
  `/opt/pulse-backups/20261215-053259-panel-ui/` dan
  `/opt/pulse-backups/20261215-053444-tenants/`.

### GitHub aktif (2026-12-15)

- Deploy key `pulse-vps-deploy` sudah terdaftar di repo
  `rendyyeager5-dev/belajar-`.
- `~/.ssh/config` di VPS diarahkan ke `/root/.ssh/pulse_github`, sehingga
  `git push`/`git ls-remote` berjalan tanpa variabel tambahan.
- Branch `master` sudah ter-push ke GitHub.

### OpenVPN, paket per wilayah, akun owner (2026-12-15)

- OpenVPN server aktif di VPS: TCP 1194, subnet 10.91.0.0/24, server tunnel
  10.91.0.1, autentikasi user/password per router (`data/openvpn-users.json`
  + `/etc/openvpn/pulse/users.txt`). Layanan `openvpn@pulse`.
- Panel MikroTik > VPN & Isolir punya tombol **OpenVPN** per router. Skrip
  `.rsc` berisi `/interface ovpn-client` + profil isolir + redirect HTTP ke
  `10.91.0.1:8081`, tidak diterapkan otomatis.
- Uji tunnel dari host berhasil: klien 10.91.0.6, halaman isolir 200.
- Server cert OpenVPN diberi EKU serverAuth; RouterOS memakai
  `verify-server-certificate=no`.
- Paket publik per wilayah: `https://bill.ntwr-mon.web.id/<slug-wilayah>/paket`
  (mis. `/jatipancur/paket`, `/ciawi-japura/paket`). Sumber data Katalog Paket
  Internet; centang **Tampilkan di halaman paket publik** pada paket.
- Menu **Paket Halaman Publik** dan **Konfigurasi MikroTik** dihapus dari panel.
- Seluruh akun pengelola wilayah (juhri, rian, asep, azalea, lutfi, marwan,
  adhi) ber-`owner: true`; `rendy` tetap admin pusat tanpa owner.
- Password semua akun pengelola wilayah disamakan menjadi `netstream123`
  (session lama otomatis logout). Backup:
  `/opt/pulse-backups/20261215-054217-passwords`.
- Asset: `app.js?v=23`, `mobile.js?v=18`, `catalog.js?v=7`, `ops.js?v=8`,
  `paket.js?v=3`, service worker `pulse-shell-v84`.
- Backup deploy: `/opt/pulse-backups/20261215-055158-paket-ovpn`,
  `/opt/pulse-backups/20261215-055427-tenants`.

### Panel pusat dimatikan, paket pindah ke domain wilayah (2026-12-15)

- `bill.ntwr-mon.web.id` dan `paket.ntwr-mon.web.id` **dinonaktifkan**:
  keduanya sekarang 301 ke `https://ntwr-mon.web.id/`. Panel pusat tidak
  dipakai lagi; pengelolaan dilakukan dari domain tenant masing-masing.
- Halaman paket penjualan ada di `https://<slug>-app.ntwr-mon.web.id/paket`
  (contoh `jatipancur-app`, `ciawi-japura-app`, `windu-haji-app`).
- Data paket tetap memakai katalog tenant masing-masing. Wilayah CIHIDENG
  HILIR, RANDO BWA/Dukuh Lor masih kosong karena katalognya belum diisi.
  KALIGAWE belum punya tenant/domain sendiri.
- Owner kini melewati batas fitur Admin Wilayah: menu Pengaturan,
  Notifikasi, WhatsApp API, Template, Wilayah, dan Log terbuka. Batas
  wilayah tetap dipakai untuk menyaring data pelanggan/router.
- Sesi MikroTik tidak lagi diwarisi antar akun di browser yang sama.
  Ini memperbaiki kasus login rian yang menampilkan 0 pelanggan karena
  masih terhubung ke router ANCARAN milik akun sebelumnya.
- Router dengan satu perangkat langsung terhubung otomatis, sehingga
  dashboard tidak menampilkan 0 pelanggan sebelum router dipilih.
- Halaman MikroTik dirapikan: daftar perangkat + status online, tombol
  **+ Tambah Router** membuka dialog, form tambah router tidak lagi
  tampil permanen.
- Backup: `/opt/pulse-backups/20261215-061022-mikrotik-ui-owner`,
  `/opt/pulse-backups/20261215-061220-owner-session`,
  `/opt/pulse-backups/20261215-061232-tenants`,
  `/opt/pulse-backups/20261215-061754-bill-off`.

- Halaman `/paket` di domain tenant tidak lagi menampilkan pemilih wilayah;
  chip wilayah otomatis disembunyikan karena tiap domain hanya melayani
  satu wilayah. Asset `paket.js?v=4`.

- 16 Des 2026: SoftEther CLI dipulihkan. Build 5.02 (13 Des) gagal memuat
  `hamcore.se2` bawaannya sehingga panel VPN SoftEther error. Dipakai
  salinan `vpncmd` + `hamcore.se2` stabil di `/opt/softether-cli`, dan
  konstanta `VPNCMD` di `vpn.js` diarahkan ke sana. Layanan `vpnserver`
  tidak diubah; hub PULSE, SSTP 443, dan L2TP/IPsec tetap aktif.

## 16 Des 2026 ? Uji OpenVPN + tenant KALIGAWE

- OpenVPN server diubah dari `topology net30` ke `topology subnet`
  (`/etc/openvpn/pulse.conf`, backup `20261216-073556-ovpn-subnet`).
  Dengan net30 server tidak punya rute balik ke IP klien sehingga halaman
  isolir tidak bisa dibuka; setelah subnet, tun0 = `10.91.0.1/24` dan rute
  `10.91.0.0/24` tersedia.
- Klien uji terpasang dan aktif:
  - SIGNALL-AZNET (JATIPANCUR) ? `pulse-signall-aznet`, `10.91.0.2`, 7.24.5.
  - RO-DISTRB-KALIGW (KALIGAWE) ? `pulse-kaligw`, `10.91.0.3`, 7.23.1.
  Keduanya lolos uji balik dari server dan `/tool/fetch` halaman isolir
  (`http://10.91.0.1:8081/`) dari router KALIGAWE (HTTP 200).
- WireGuard KALIGAWE tetap aktif sebagai cadangan; NAT isolir KALIGAWE
  masih mengarah ke `10.88.0.1:8081`.
- Tenant KALIGAWE dibuat: slug `kaligawe`, tenant id `ten_87aabfdd062e`,
  port 4215 / isolir 8215, domain `https://kaligawe-app.ntwr-mon.web.id`,
  owner `kaligawe` (password `netstream123`), router RO-DISTRB-KALIGW,
  5 paket KALIGAWE. Backup `20261216-074157-tenant-kaligawe`.
- Catatan: di dalam container tenant, status OpenVPN/SoftEther terbaca
  `installed=false`/`active=false` karena layanan ada di host. Akun dan
  unduhan skrip tetap jalan, tetapi tombol buat akun di tenant akan
  menolak sampai ada jalur status/akun lintas host.

## 16 Des 2026 ? Kartu perangkat MikroTik + aksi cepat pelanggan

- Halaman **MikroTik** tidak lagi memakai tabel. Perangkat kini tampil sebagai
  kartu yang dikelompokkan per wilayah: status Online/Offline, mode koneksi
  (OpenVPN/WireGuard/SSTP/Langsung), IP, port, waktu sinkron, dan sandi
  bertopeng yang bisa dibuka lewat tombol mata.
- Ringkasan di atas kartu: Total / Online / Offline + bar proporsi. Filter
  wilayah dan filter status, tombol **Refresh**, **Sync Semua**, dan
  **+ Tambah** (dialog `openRouterModal`).
- Endpoint baru `GET /api/routers/:id/credentials` (butuh login, dibatasi
  wilayah akun) untuk membuka sandi router saat tombol mata ditekan.
  Sandi tidak pernah ikut di `GET /api/routers`.
- Modal **Detail pelanggan** (halaman PPPoE) mendapat blok **Aksi cepat**:
  Ping, Jatuh tempo, Isolir/Aktifkan, Edit, Catatan, WhatsApp. Isolir dan
  aktifkan memakai `POST /api/ppp/bulk` (profil isolir router + putus sesi),
  jatuh tempo menulis `due.json` dan menyegarkan invoice belum dibayar.
- Deploy: `/opt/pulse-app/sync-tenants.sh` (baru) menyalin
  `server.js`, `public/index.html`, `public/js/core/app.js`,
  `public/js/pengaturan/modules.js`, `public/css/panel.css`, `public/sw.js`
  ke semua container `pulse-*` lalu restart. Service worker `pulse-shell-v87`.
- Backup: `20261216-075017-router-cards`.

## 16 Des 2026 ? Port Forwarding (nftables VPS)

- Menu baru **08 ? Port Forwarding** (khusus admin penuh/owner). Mengelola DNAT
  di VPS: port publik ? IP:port tujuan pada jaringan privat/tunnel.
- Arsitektur: container tenant tidak punya akses nft, jadi dibuat
  **pulse-host-agent** (`/opt/pulse-app/host-agent/agent.js`,
  systemd `pulse-host-agent`, listen `172.17.0.1:4310`, token 64 hex di
  `/opt/pulse-app/host-agent/token.txt`). Modul Pulse `portforward.js`
  meneruskan permintaan ke agent; token dibaca dari
  `data/host-agent.token` (dimiliki uid 1000 agar terbaca container node).
- Aturan disimpan di `/opt/pulse-app/host-agent/portforwards.json` (global,
  dipakai semua tenant) dan ditulis ke nftables table `ip pulse_fwd`
  (chain prerouting/postrouting/forward). Setiap penerapan membuat backup
  `nft list table` di `/opt/pulse-backups/<stamp>-nft-pulse_fwd.nft` dan
  rollback otomatis bila `nft -f` gagal.
- Pengaman: port layanan Pulse/VPS (22, 80, 443, 1194, 3001, 4000, 4070,
  4310, 5432, 8080?8082, 51820, 4201?4221, 8201?8221) ditolak; port yang
  sedang dipakai proses lain ditolak; IP tujuan wajib privat/tunnel;
  sumber bisa dibatasi CIDR.
- Uji: aturan sementara 18081/18082 ? `10.91.0.1:8081` mengembalikan
  HTTP 200 dari internet, lalu dihapus (port tertutup lagi).
- Deployment: `sync-tenants.sh` sekarang juga menyalin `portforward.js` dan
  `public/js/jaringan/portforward.js`. Service worker `pulse-shell-v89`.
  Backup `20261216-082047-portforward`.

## 17 Des 2026 ? Menu mobile & akun rendy

- Menu **Port Forwarding** sebelumnya tidak muncul karena drawer mobile memakai
  daftar `ITEMS` sendiri di `public/js/core/mobile.js`. Sekarang masuk grup
  **Servers** bersama Mikrotik (`mobile.js?v=19`), judul halaman ditambah.
- `sync-tenants.sh` ikut menyalin `public/js/core/mobile.js` supaya perubahan
  menu tidak lagi tertinggal di tenant.
- Akun `rendy` dibuat/direset dengan sandi `netstream123` di panel pusat
  (`/opt/pulse-app/mikrotik-monitor/data/users.json`) dan di 8 tenant
  (`/opt/pulse/<slug>/data/users.json`), peran admin, bukan owner, tanpa batas
  wilayah. Login diuji di 4201?4215 semuanya `{"ok":true,"username":"rendy"}`.
  Backup: `20261216-085243-rendy-password` (pusat) dan
  `20261217-021857-rendy-tenants` (tenant).

## 17 Des 2026 ? Perbaikan VPN dari panel tenant (SSTP & hapus akun OpenVPN)

- Masalah: di panel tenant (container) tombol **SSTP/L2TP** menampilkan
  "SoftEther belum terpasang di server ini." karena container tidak melihat
  `/opt/softether-cli/vpncmd` dan tidak punya `systemctl`; tombol **Hapus akun**
  OpenVPN gagal `EACCES: /app/data/openvpn-users.json` karena file di
  `/opt/pulse/<slug>/data` dibuat root (container jalan sebagai uid 1000).
- Perbaikan:
  - `pulse-host-agent` (`/opt/pulse-app/host-agent/agent.js`) mendapat endpoint
    VPN: `GET /vpn/status` (status OpenVPN/SoftEther host), `POST /vpn/openvpn/user`
    (upsert/hapus akun di `data/openvpn-users.json` host lalu menulis ulang
    `/etc/openvpn/pulse/users.txt`), `POST /vpn/softether/user` (UserCreate/
    UserPasswordSet/UserDelete di hub PULSE via vpncmd, sekaligus memperbarui
    `data/softether-users.json` host).
  - `vpn.js`: bila dijalankan di container (tidak ada vpncmd/dir OpenVPN host),
    status/sinkron akun didelegasikan ke host agent; di host tetap langsung.
    Semua fungsi terkait menjadi async (`seStatus`, `seEnsureUser`, `seDeleteUser`,
    `ovpnStatus`, `ovpnEnsureUser`, `ovpnDeleteUser`).
  - `openvpn-users.json` milik tenant di-chown ke 1000:1000.
  - `sync-tenants.sh` kini ikut menyalin `vpn.js`.
- Uji di tenant ANCARAN (router PMY-ANC) lalu dibersihkan: status OpenVPN &
  SoftEther aktif, buat akun OpenVPN ? users.txt host bertambah ? hapus ? kembali;
  buat akun SSTP ? user hub dibuat ? hapus ? user hub hilang. "Perbarui OpenVPN"
  JATIPANCUR tetap memakai username/password yang sama (users.txt tidak berubah).
- Backup: `20261217-022955-vpn-agent`.

## 18 Des 2026 - Hapus UI Wilayah, logo proporsional, perbaikan Tes Ping

- **UI wilayah dihapus**: menu mobile `Wilayah`, tab `wilayah` di Pengaturan, dan
  seksi "Pengaturan per Wilayah" (`#asRegWrap`, `initRegionSection`, `renderRegion`,
  `wilayahPanel`) dihapus dari UI. Backend wilayah tetap dipakai untuk pelanggan,
  router, akun, harga, dan Devices WhatsApp/Telegram. Tab **Devices** kini
  menampilkan tabel gateway per wilayah (`#dvTable`).
- **Logo proporsional**: `applyBrand()` di `appsettings.js` menambahkan class
  `has-logo` pada `.brand-mark` dan `has-logo-parent` pada induknya; logo
  memakai `<img class="brand-logo">` tanpa kotak latar ungu. Ukuran disesuaikan
  lewat `panel.css` (login, drawer, topbar) dan `paket.css` (halaman paket):
  tinggi 34px di drawer, 32px di plat putih login, lebar otomatis proporsional
  (`object-fit: contain`). Ditambah blok `#appAuthBrand` di login overlay.
  Cache-bust aset: `panel.css?v=7`, `app.js?v=27`, `mobile.js?v=20`,
  `modules.js?v=26`, `appsettings.js?v=4`, `invoice.js?v=20`, `acs.js?v=3`,
  `paket.css`/`paket.js` naik, service worker `pulse-shell-v91`.
- **Tes Ping / izin RouterOS**: `server.js` kini menyimpan `currentCreds(req)`
  yang membaca kredensial router terbaru dari `routers.json` (bukan salinan lama
  sesi). `getConnection` palsu/kedaluwarsa dibuang lewat `reconnect()` saat
  error izin (`not enough permissions|permission denied`) atau koneksi putus,
  lalu perintah diulang sekali dengan koneksi baru. Berlaku di endpoint
  `POST /api/ppp/customers/:username/ping` dan `GET /api/ppp/active/ping`.
  Pesan error izin hanya muncul bila percobaan ulang tetap gagal. Diuji:
  `062ipadah@aznet` dan `111ekoksmb@aznet` di SIGNALL-AZNET sukses loss 0%.
- **Finance**: `today()`/`monthsBack()` memakai WIB (`+7*3600e3`), dan
  `DELETE /api/finance/refunds/:id` memulihkan status invoice lewat
  `restoreInvoicePaid` (sudah ter-deploy).
- **sync-tenants.sh**: dideploy ulang. Sekarang memakai `docker cp` per file
  (61 file) dengan `chmod 644` file sumber lebih dulu, karena `docker cp`
  menjadikan file milik root; tanpa mode 644 container gagal start
  (`EACCES /app/license.js`). Pelajaran operasional: setelah sync selalu cek
  container `Up` dan endpoint `/api/app-branding` sebelum lanjut.
- Backup sebelum deploy: `/opt/pulse-backups/20261218-052001-ui-logo-ping`.
- Verifikasi: 8 container tenant sehat (4201-4215 `/`, `/paket`,
  `/api/app-branding` = 200); login/drawer/paket JATIPANCUR menampilkan logo
  SIGNALL proporsional; menu/tab/seksi Wilayah tidak ada; tab Devices jalan;
  tenant lain tetap logo default kosong; API ping rendy sukses.
