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
