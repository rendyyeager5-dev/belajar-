# Pulse SaaS

> **Catatan penyatuan (Pulse 4.15.0):** dokumen ini berasal dari paket terpisah. Folder sekarang `pulse/` dengan 6 bagian (lihat `README.md` di folder induk). Path server baru: `/opt/pulse-app/<bagian>/`, file `.env` ada di dalam folder bagian masing-masing, dan pemasangan memakai `scripts/install-all.sh`. Bila langkah "Pasang" di bawah masih menyebut path lama (`/opt/pulse-cloud`, `cp -r member-web ...`), ikuti `README.md` induk.\n
Model: **satu instance (container) per tenant** + satu **control plane** (`cloud/`) yang mengurus tenant, paket, invoice, dan lisensi.
Semua add-on sudah terpasang di paket ini (patch sudah diterapkan), jadi tidak ada langkah `patch` lagi.

## 1. Control plane (`cloud/`)
Butuh Node 22.5+ (memakai `node:sqlite`, tanpa dependensi npm).

    CLOUD_ADMIN_TOKEN=<acak ≥16> PAYMENT_WEBHOOK_SECRET=<acak> node control-plane/server.js
    # atau: npm run cloud (env tetap harus diisi)

Env: `CLOUD_PORT` (5000), `CLOUD_BIND` (127.0.0.1 — taruh nginx/Caddy + HTTPS di depannya), `CLOUD_DATA_DIR`,
`TRUST_PROXY=true` bila di belakang proxy, `RENEW_WINDOW_DAYS` (7), `AUTO_INVOICE` (true: invoice dibuat otomatis tiap 12 jam).

Pertama jalan membuat `cloud/data/license-priv.pem` (**RAHASIA**, backup, jangan masuk image/git) dan `license-pub.pem` (publik).
Empat paket awal dibuat otomatis (hanya bila tabel paket masih kosong), sama dengan web jualan (pulse-landing): `hemat-a` Hemat (2 router, 150 client, Rp79.999), `reguler-1` Reguler (5/350/Rp159.999), `pro` Pro (10/750/Rp329.000), `super` Super (25/1.500/Rp599.999). Ubah lewat `PUT /admin/plans`.
**Control plane yang sudah berjalan tidak berubah sendiri**: kirim `pulse-landing/plans-baru.json` lewat `PUT /admin/plans` agar harganya sama dengan web jualan.
Batas `maxRouters`, `maxUsers`, dan `maxClients` ditegakkan oleh Pulse (lihat "Batas client" di bawah).

Admin: header `Authorization: Bearer $CLOUD_ADMIN_TOKEN`
- `POST /admin/tenants {name,email,phone,password,planId,trialDays}` → token tenant (tampil sekali; dipakai instance Pulse, bukan untuk login pelanggan). `password` (min. 8 karakter) bersifat opsional dan membuat akun login pelanggan dengan email tersebut (email harus unik). · `GET /admin/tenants`
- `POST /admin/tenants/:id/rotate-token` · `/suspend` · `/resume` · `/plan {planId}` · `/password {password}` (atur / reset kata sandi pelanggan)
- `GET/PUT /admin/plans` (`[{id,name,price,maxRouters,maxUsers,periodDays,active}]`, batas `null` = tanpa batas)
- `POST /admin/invoices/generate` · `GET /admin/invoices?status=open` · `POST /admin/invoices/:id/pay {ref}`
- `GET /admin/invoices/:id`
- Tenant menarik lisensi: `GET /license` (Bearer token tenant). Cek sehat: `GET /healthz`.
- Akun pelanggan: `POST /portal/login {email,password,hours}` → `session` (`pmt_…`, berlaku 12 jam atau sesuai `hours`, maks. 72; gugur otomatis bila sandi diganti). Sandi disimpan sebagai hash scrypt; penanda sesi memakai `data/portal-secret` (dibuat otomatis, 0600, ikut di backup).
- Portal swalayan (Bearer **sesi login** `pmt_…`, atau token tenant `pls_…` untuk kompatibilitas; dipakai web jualan dan Member Area): `POST /portal/password {currentPassword,newPassword}` (ganti sandi; akun lama tanpa sandi boleh mengatur sandi pertama dengan token `pls_…`), `GET /portal/me` (status, batas, tagihan terbuka) dan `POST /portal/invoice {planId,months}` (months 12 = tahunan, bayar 10 bulan). Tidak memberi akses admin.

Pembayaran otomatis: gateway Anda memanggil `POST /webhook/payment` dengan body `{"invoiceId":"...","status":"paid","ref":"..."}`
dan header `x-signature` = HMAC-SHA256 hex dari **body mentah** memakai `PAYMENT_WEBHOOK_SECRET`. Idempoten.
Adaptor **Midtrans** sudah ada di web jualan (`pulse-landing`, `/api/midtrans/notify`) dan meneruskan ke endpoint ini. Untuk gateway lain (Xendit/Tripay) buat adaptor serupa,
atau pakai konfirmasi manual lewat `/admin/invoices/:id/pay`.
Invoice yang sudah di-void (pelanggan berganti pilihan paket) tetap dikreditkan bila ternyata dibayar. Membayar invoice paket lain = berpindah paket.
Pembayaran memperpanjang masa aktif dari sisa masa aktif (atau dari sekarang bila sudah lewat).

## 2. Instance per tenant
    docker build -t pulse:latest .
    control-plane/provision.sh <slug> <port> <port-isolir> <token-tenant> https://cloud.domain.id/license

Skrip membuat `/opt/pulse/<slug>/` (`.env` 0600, `data/`), memasang kunci publik read-only, dan membuka port hanya di 127.0.0.1.
Setelah itu buka dashboard tenant dan buat akun owner pertama (halaman setup).
Pulse menarik lisensi tiap jam; bila cloud tidak terjangkau, lisensi terakhir tetap dipakai.

## 3. Perilaku
Aktif → habis masa aktif = grace (`LICENSE_GRACE_DAYS`, 7) → terkunci: semua penulisan API ditolak 402 (baca tetap jalan;
login, logout, dan setup akun pertama tetap boleh), auto-isolir / auto-invoice / reminder / alarm monitor berhenti.
Penangguhan dari cloud langsung terkunci. Batas router & akun mengikuti paket. Banner status tampil di dashboard bila ≤7 hari / grace / terkunci.
Dimatikan total bila `LICENSE_REQUIRED` bukan `true` (instalasi sendiri tidak berubah).

## Catatan
- Isolasi antar tenant = isolasi container + volume `data/` masing-masing. Jangan menjalankan dua tenant pada satu folder `data/`.
- Pindahkan token tenant lewat jalur aman; bila bocor, `rotate-token`.
- Data lama `cloud/data/db.json` (bila ada) diimpor otomatis ke SQLite sebisanya; periksa hasilnya dengan `GET /admin/tenants`.

## Status kesiapan SaaS (10 Nov 2026)
**Sudah ada:** control plane (tenant, paket, invoice, lisensi bertanda tangan Ed25519), satu container + volume per tenant, kunci/lock otomatis (aktif → grace → baca-saja), batas router dan akun login, pembayaran manual atau Midtrans lewat web jualan (`pulse-landing`), portal langganan swalayan.

**Belum / perlu dikerjakan sebelum dijual ke banyak pelanggan:**
1. ~~Batas client~~ **sudah ditegakkan** (v4.9.0), lihat di bawah.
2. ~~Provisioning~~ **bisa otomatis** (opsional, lihat "Provisioning otomatis" di bawah). Tetap bisa manual lewat `provision.sh`.
3. ~~Panel admin cloud~~ **sudah ada** (lihat di bawah). Notifikasi WhatsApp/email otomatis **sudah ada** (lihat di bawah).
4. ~~Backup~~ **skrip sudah ada** (`control-plane/backup.sh`); Anda tinggal menjadwalkannya lewat cron dan menyalin arsipnya ke luar server.

## Perubahan frontend (v4.8.1)
- `safe.js`: error satu panel tidak lagi diam-diam mematikan halaman di HP; muncul notifikasi singkat.
- Penjagaan data kosong/gagal di Pengaturan, Keuangan, Invoice, dan Anomali Login (sebelumnya bisa error saat server membalas `ok:false`, misalnya router belum terhubung).
- Cache service worker dinaikkan (`pulse-shell-v59`) agar HP yang memakai PWA lama memuat file baru.

## Panel admin cloud (baru)
Buka panel admin di port 4050 (`https://admin.domain.id`), login username + sandi. (Port 5000 tidak punya halaman login lagi.) Isinya: ringkasan (pelanggan aktif/trial/habis, MRR, terbayar bulan ini),
daftar pelanggan (tambah, perpanjang +hari, ganti paket, tangguhkan/aktifkan, token baru, catatan, tombol WhatsApp), invoice (tandai lunas), dan edit paket.
Setelah membuat pelanggan atau token baru, panel menampilkan token sekali dan **perintah `provision.sh` siap salin**.
`CLOUD_ADMIN_TOKEN` hanya dipakai antar-server (admin-panel → control plane), tidak pernah diketik di browser. Jangan buka `/admin` port 5000 ke internet.
API baru: `GET /admin/stats`, `POST /admin/tenants/:id/extend {days}`, `POST /admin/tenants/:id/note {note}`; `POST /admin/tenants` menerima `phone`.

## Backup
    chmod +x control-plane/backup.sh
    # cron harian 03:15
    15 3 * * * /opt/pulse-app/control-plane/backup.sh >> /var/log/pulse-backup.log 2>&1
Arsip berisi snapshot `cloud.db`, kunci lisensi, dan `/opt/pulse/*/data` semua tenant (simpan 14 hari). Arsip memuat kunci RAHASIA: salin ke luar server dan jangan dibagikan.

## Batas client (v4.9.0)
Saat menambah pelanggan (`POST /api/ppp/secrets`), Pulse menghitung username PPP secret unik di **semua router** tenant (cache 60 dtk; dekat batas dihitung ulang langsung).
Bila jumlahnya sudah mencapai `maxClients` paket, penambahan ditolak (402) dengan pesan upgrade. Catatan perilaku:
- Akun yang dikelola RADIUS tidak terhitung (hanya PPP secret lokal di router). Username yang sama di dua router dihitung satu.
- Router yang tak terjangkau memakai hitungan terakhirnya; bila belum pernah terhitung, penambahan tetap diizinkan (fail-open) agar gangguan jaringan tidak menghentikan pendaftaran.
- Pelanggan yang sudah melebihi batas (mis. setelah turun paket) tidak dihapus atau diisolir; hanya penambahan baru yang diblokir.
- `GET /api/license` kini memuat `maxClients` dan `usage.clients`. **Belum diuji dengan router MikroTik sungguhan** (logika hitung diuji dengan stub); uji dulu di satu tenant sebelum dijual.

## Provisioning otomatis (v4.10.0)
Alurnya: pelanggan daftar (web jualan atau panel) -> cloud mengantre pekerjaan -> `control-plane/provisioner.js` di VPS membuat container (`provision.sh`) dan konfigurasi nginx `<slug>.BASE_DOMAIN` -> cloud menandai **Instance siap** dan mengirim alamat dashboard ke pelanggan.
Cloud sendiri tidak punya akses Docker; hanya provisioner di host yang menjalankannya, dan ia memvalidasi slug, port, dan token sebelum menjalankan apa pun.

**Cloud** (env tambahan): `AUTO_PROVISION=true`, `PORT_BASE=4100` (port dialokasikan 4100/4101, 4102/4103, ...), `BASE_DOMAIN=pulse.domain.id`.
**Provisioner** (di host Docker): salin `control-plane/provisioner.env.example` ke `/opt/pulse-app/control-plane/provisioner.env`, lalu pasang `control-plane/pulse-provisioner.service` (`systemctl enable --now pulse-provisioner`). Uji tanpa service: `node control-plane/provisioner.js --once`.
Syarat nginx: DNS wildcard `*.BASE_DOMAIN` ke VPS, sertifikat wildcard (`SSL_CERT`, `SSL_KEY`), dan folder `NGINX_DIR`. Bila `NGINX_DIR` dikosongkan, proxy Anda atur sendiri (container tetap dibuat).
- Gagal (mis. docker error): status **Instance gagal** + pesan galat di panel, tombol **Coba lagi**. Pekerjaan yang macet >10 menit diulang otomatis.
- **Token baru** untuk tenant yang instance-nya sudah jalan: provisioner otomatis mengganti `LICENSE_TOKEN` di `.env` instance dan me-restart container-nya.
- Token tenant disimpan sementara di cloud **hanya** sampai provisioning sukses, lalu dihapus.
- Tenant yang dibuat sebelum fitur ini tidak punya slug/port, jadi tidak ikut diantre (pakai cara manual).

## Notifikasi WhatsApp dan email (v4.10.0)
Terkirim otomatis: pendaftaran (berisi token), token baru, invoice terbit, pembayaran diterima, dan dashboard siap. Pesan masuk antrean `outbox` dan diulang sampai 5x bila gagal; riwayatnya terlihat di tab **Notifikasi** panel.
Tanpa konfigurasi, tidak ada yang dikirim (tidak error).
- WhatsApp (gateway generik yang menerima `{target, message}`, sama seperti pengaturan WA di Pulse): `WA_API_URL`, `WA_API_KEY`, `WA_AUTH_HEADER` (Authorization), `WA_AUTH_PREFIX`, `WA_TARGET_FIELD`, `WA_MESSAGE_FIELD`, `WA_CONTENT_TYPE` (json/form).
- Email (SMTP): `SMTP_HOST`, `SMTP_PORT` (465), `SMTP_SECURE` (true untuk 465, false untuk STARTTLS 587), `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM`.
- Lainnya: `SITE_URL` (alamat web jualan untuk tautan bayar), `BRAND_NAME`, `NOTIFY_SEND_TOKEN=false` bila token tidak boleh dikirim lewat WA/email.
Nomor WhatsApp dinormalkan ke format 62xxxx; nomor tidak valid dilewati. Catatan keamanan: token dikirim apa adanya lewat WA/email; matikan dengan `NOTIFY_SEND_TOKEN=false` bila tidak mau.
Pengujian: pengiriman WA dan SMTP (tanpa TLS) diuji dengan server tiruan. **Jalur TLS langsung (465) dan STARTTLS (587) belum diuji dengan server SMTP sungguhan**, jadi kirim satu email uji dulu (buat tenant uji berisi emailmu) sebelum dipakai.

## Admin web (v4.11.0)
Panel admin terpisah dengan login username + password, folder `admin-web/` (tanpa dependensi npm). Memakai `admin-panel/panel.html`; token admin tetap di server.
Pasang atau perbarui: `cd /opt/pulse-cloud && bash admin-panel/install.sh` (membuat `admin-web.env` dengan password acak pada pemasangan pertama, memasang service `pulse-admin-web`, dan membuka port di ufw bila aktif).
Admin web hanya mendengarkan di `127.0.0.1:4050` (bawaan). Buka lewat nginx + HTTPS: `https://admin.domainmu.id` (contoh di `deploy/nginx-pulse.conf.example`); sementara belum ada HTTPS, pakai SSH tunnel. Login salah 5x dari satu IP terkunci 15 menit. Tab Notifikasi disembunyikan; tampilkan dengan `SHOW_NOTIFICATIONS=true`. Detail di `admin-web/README.md`.

## Akun pelanggan: email + kata sandi (v4.14.0)
Pelanggan **tidak lagi login memakai token lisensi**. Saat daftar di web jualan mereka membuat kata sandi; login ke Member Area dan bagian Langganan di web jualan memakai **email + kata sandi** itu.
Token lisensi tetap ada, tetapi hanya untuk instance Pulse milik tenant (`LICENSE_TOKEN`) dan tidak dipakai untuk masuk.
- **Akun lama (dibuat sebelum v4.14.0)** belum punya sandi. Pilih salah satu: admin menekan **Atur sandi** di panel (tab Pelanggan), atau pelanggan membuka Member Area → "Akun lama tanpa kata sandi?" lalu mengatur sandi sekali dengan token lisensinya.
- **Lupa sandi**: admin menekan **Reset sandi** di panel lalu mengirim sandi sementara; pelanggan menggantinya lewat tombol **Ganti sandi** di Member Area.
- Satu email = satu akun (email unik di antara akun yang punya sandi). Percobaan login dibatasi per IP dan per email.
- Notifikasi pendaftaran masih bisa memuat token lisensi; matikan dengan `NOTIFY_SEND_TOKEN=false` bila pelanggan tidak perlu memasang sendiri.

## Akses publik (wajib HTTPS)
Semua aplikasi (cloud, admin-web, member-web, landing) bawaannya hanya mendengarkan di `127.0.0.1`. Buka ke publik lewat nginx + HTTPS memakai `deploy/nginx-pulse.conf.example` dan `deploy/pulse-proxy.conf`. Di control plane, buka hanya `/license` dan `/license/usage`; `/admin`, `/portal`, `/webhook` jangan dibuka ke internet.


## Akses database (port 5000, baca-saja)
`cloud.db` bisa dilihat lewat API control plane (butuh `Authorization: Bearer $CLOUD_ADMIN_TOKEN`, hanya dari server):

    GET  /admin/db/tables                 daftar tabel + jumlah baris + kolom
    GET  /admin/db/tables/<tabel>?limit=50&offset=0
    POST /admin/db/query   {"sql":"SELECT ..."}   satu SELECT, maks. 500 baris

Lewat browser: login di admin-panel (port 4050), tab **Database**. Aturan: koneksi terpisah mode baca-saja (INSERT/UPDATE/DELETE ditolak), kolom `token_hash`, `pw_hash`, `prov_token` ditampilkan `••••` dan tidak boleh di-query. Untuk mengubah data tetap pakai fitur di panel, atau `sqlite3 cloud.db` langsung di server.


## Daftar dengan OTP WhatsApp (Fonnte) dan login Google
- `cloud.env`: `WA_API_URL=https://api.fonnte.com/send`, `WA_API_KEY=<token device Fonnte>`, `SSO_SECRET=<acak>`. Device Fonnte harus status *connect*.
- Pendaftaran di web jualan: form → kode OTP ke WA → verifikasi → akun. Tanpa WA terkonfigurasi, pendaftaran ditolak.
- Login Google (web jualan, member area, panel admin) memakai **satu OAuth client** dengan tiga redirect URI: `<PUBLIC_URL web jualan>/auth/google/callback`, `<MEMBER_PUBLIC_URL>/auth/google/callback`, `<ADMIN_PUBLIC_URL>/auth/google/callback`.
- Akun yang daftar lewat Google tidak punya kata sandi ketikan; pelanggan masuk dengan Google. Admin bisa mengatur sandi lewat tombol "Atur sandi" di tab Pelanggan bila diminta.
