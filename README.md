# Pulse 4.15.0 — satu paket

Semua bagian Pulse sekarang dalam satu folder `pulse/`:

```
pulse/
├── mikrotik-monitor/   Dashboard Pulse (aplikasi utama, jalan per tenant di Docker) + vpn, invoice, keuangan, ACS
├── portal-pelanggan/   Client area pelanggan WiFi + halaman isolir (dimuat oleh mikrotik-monitor, ikut masuk image Docker)
├── member-area/        Portal pelanggan billing (login email + kata sandi), port 4060
├── admin-panel/        Panel admin dengan login username + sandi, port 4050 (berisi panel.html)
├── web-penjualan/      Web jualan (landing.js), port 3000
├── shared/             Modul login Google (dipakai web-penjualan dan member-area), wajib ikut ter-upload
├── control-plane/      Database pelanggan/invoice/lisensi (cloud.db), provisioner, backup, port 5000 (API + akses database baca-saja, tanpa halaman login)
├── deploy/             Contoh nginx (HTTPS) untuk semua pintu masuk
└── scripts/            migrate-data.sh · install-all.sh · build-image.sh
```

**Satu tambahan di luar daftar 5 folder Anda: `control-plane/`.** Admin panel, member area, dan web penjualan sama-sama bicara ke control plane (di sinilah `cloud.db` berisi nama, nomor HP, dan pembayaran pelanggan), jadi ia perlu rumah sendiri.

Sumber: `pulse-saas v4.14.0` (sudah gabungan monitor + member + client + admin) dan `pulse-landing v1.5.0`. Zip `member-area v4.12.0`, `client-area v4.13.0`, dan `admin-web-port4050` adalah versi lama dari bagian yang sama, jadi tidak dipakai lagi. Daftar perubahan v4.14.0: `CHANGES-v4.14.0.md`.

## Pindah dari server lama (data dibawa)

Data tidak ada di dalam zip; ia ada di server Anda. Yang dipindahkan oleh skrip: `cloud.db` (pelanggan, nomor HP, invoice, pembayaran, kata sandi), kunci lisensi (`license-*.pem`) dan berkas lain di folder data, semua file `.env`, dan sesi admin. **Data tenant di `/opt/pulse/<slug>/data` tidak disentuh.**

> ⚠️ **Jangan unzip langsung ke `/opt`.** Zip ini berisi folder bernama `pulse`, sedangkan `/opt/pulse` di server Anda adalah folder data tenant. Pasang ke `/opt/pulse-app`:

```bash
cd /tmp && unzip pulse-v4_15_0.zip && mv /tmp/pulse /opt/pulse-app

# 1. Cek dulu tanpa mengubah apa pun
bash /opt/pulse-app/scripts/migrate-data.sh --dry-run
# 2. Pindahkan (menghentikan service, membuat cadangan di /var/backups/pulse, menyalin, lalu MEMBANDINGKAN isi tiap tabel)
bash /opt/pulse-app/scripts/migrate-data.sh
# 3. Pasang ulang service dari lokasi baru
bash /opt/pulse-app/scripts/install-all.sh            # tambah --provisioner bila sebelumnya memakai provisioning otomatis
# 4. Image dashboard tenant
bash /opt/pulse-app/scripts/build-image.sh
```

Bila folder lama bukan `/opt/pulse-cloud` dan `/opt/pulse-landing`, tambahkan `--old-cloud <path> --old-landing <path>`.
Skrip berhenti bila data baru sudah ada (tidak menimpa), tidak menghapus folder lama, dan keluar dengan galat bila isi tabel lama dan baru berbeda.

Setelah langkah 3, cek di panel admin: daftar pelanggan (nama, nomor HP), invoice yang sudah lunas, dan login Member Area dengan email + sandi pelanggan. Bila semua cocok dan sudah beberapa hari aman, folder lama boleh diarsipkan.

**Container tenant** yang sedang jalan masih memakai image lama. Setelah `build-image.sh`, buat ulang tiap tenant:
`docker rm -f pulse-<slug>` lalu jalankan `control-plane/provision.sh` dengan argumen yang sama (port, token, url lisensi). `provision.sh` tidak menimpa `.env` maupun data tenant. `docker restart` saja **tidak** cukup karena memakai image lama.

## Pasang baru (tanpa data lama)

```bash
cd /tmp && unzip pulse-v4_15_0.zip && mv /tmp/pulse /opt/pulse-app
bash /opt/pulse-app/scripts/install-all.sh        # jalankan dua kali: pertama membuat file .env, kedua memasang
bash /opt/pulse-app/scripts/build-image.sh
```
Lalu isi `.env` tiap bagian (lihat `*.env.example` di foldernya) dan pasang nginx + HTTPS dari `deploy/nginx-pulse.conf.example`.

## Tata letak konfigurasi

| Bagian | File konfigurasi | Service | Port (127.0.0.1) |
|---|---|---|---|
| control-plane | `control-plane/cloud.env`, `provisioner.env` | `pulse-cloud`, `pulse-provisioner` | 5000 |
| admin-panel | `admin-panel/admin-web.env` | `pulse-admin-web` | 4050 |
| member-area | `member-area/member-web.env` | `pulse-member-web` | 4060 |
| web-penjualan | `web-penjualan/.env` | `pulse-landing` | 3000 |
| mikrotik-monitor + portal-pelanggan | `/opt/pulse/<slug>/.env` (per tenant) | container Docker | 4000, isolir 8081, client area 4070 (di dalam container) |

Data control plane: `control-plane/data/` (`cloud.db` + kunci lisensi). Backup harian: `control-plane/backup.sh` (jadwalkan lewat cron).

## Yang berubah dari kode (selain lokasi file)

- `mikrotik-monitor/server.js` dan `extra.js` memanggil `../portal-pelanggan/client` dan `../portal-pelanggan/isolir` (sebelumnya `./client`, `./isolir`). Di image Docker, portal berada di `/portal-pelanggan` sehingga jalur relatifnya sama.
- `mikrotik-monitor/Dockerfile` dibangun dari folder `pulse/` (`-f mikrotik-monitor/Dockerfile .`), bukan dari dalam foldernya.
- `control-plane/server.js` membaca `panel.html` dari `admin-panel/`; admin-panel membacanya dari folder sendiri.
- File service/installer memakai `/opt/pulse-app/<bagian>/` dan menentukan lokasi dari posisi skripnya, jadi tidak terpaku pada satu path. Baru: `pulse-cloud.service`, `pulse-landing.service`, `control-plane/install.sh`, `web-penjualan/install.sh`.
- Tidak ada perubahan perilaku fitur.

## Sudah diuji, belum diuji

Diuji di sandbox dengan data tiruan: `migrate-data.sh` (dry-run, pindah, verifikasi per tabel, penolakan menimpa, DB mode WAL, kunci lisensi identik); control plane, admin panel (login sandi dan daftar pelanggan/invoice), dan member area (login email + sandi akun hasil pindahan) jalan dari lokasi baru; semua file `.js` lolos cek sintaks; jalur `require` monitor → portal benar di tata letak biasa maupun tata letak image Docker.

**Belum diuji:** `docker build` dan pembuatan ulang container, systemd/nginx/HTTPS di server sungguhan, web penjualan berjalan (di sandbox tanpa `npm install`; hanya cek sintaks), serta keterbatasan lama dari `CHANGES-v4.14.0.md` (router MikroTik asli, Midtrans, SMTP). Coba di satu tenant dulu sebelum semuanya.
