# Pulse Landing

> **Catatan penyatuan (Pulse 4.15.0):** dokumen ini berasal dari paket terpisah. Folder sekarang `pulse/` dengan 6 bagian (lihat `README.md` di folder induk). Path server baru: `/opt/pulse-app/<bagian>/`, file `.env` ada di dalam folder bagian masing-masing, dan pemasangan memakai `scripts/install-all.sh`. Bila langkah "Pasang" di bawah masih menyebut path lama (`/opt/pulse-cloud`, `cp -r member-web ...`), ikuti `README.md` induk.\n
Web jualan Pulse Billing. Satu file `landing.js` berisi halaman + penghubung ke control plane billing.

## Isi folder
- `landing.js`: server + halaman (HTML di blok komentar paling bawah; harga/paket/WhatsApp ada di `CFG`)
- `.env.example`: contoh pengaturan
- `deploy/`: contoh service systemd dan nginx

## Jalankan
```
npm install
cp .env.example .env     # isi CLOUD_ADMIN_TOKEN
npm start                # http://localhost:3000
```

## Paket (harus sama dengan ID di control plane)
| ID | Paket | Router | Client | Harga/bln |
|---|---|---|---|---|
| hemat-a | Hemat | 2 | 150 | Rp 79.999 |
| reguler-1 | Reguler | 5 | 350 | Rp 159.999 |
| pro | Pro | 10 | 750 | Rp 329.000 |
| super | Super | 25 | 1.500 | Rp 599.999 |

Di atas 25 router atau 1.500 client: kartu "Hubungi admin" (WhatsApp). Teksnya mengikuti batas paket tertinggi secara otomatis.

**PENTING: samakan paket di control plane.** Web ini mengambil harga dan batas dari `GET /api/plans` (control plane). Bila control plane masih memakai paket lama, yang tampil di web adalah paket lama. Jalankan sekali di server control plane (file `plans-baru.json` ada di folder ini):
```
curl -X PUT -H "Authorization: Bearer $CLOUD_ADMIN_TOKEN" -H "Content-Type: application/json" \
  --data @plans-baru.json http://127.0.0.1:5000/admin/plans
```
Perintah ini memperbarui paket dengan ID yang sama (`hemat-a`, `reguler-1`, `super`) dan menambah `pro`. Pelanggan yang sudah ada di paket lama otomatis ikut batas dan harga baru, jadi cek `GET /admin/tenants` dulu.

Batas client tampil di web dan ikut di lisensi. Penegakannya ada di Pulse v4.9.0 ke atas (lihat README-SAAS.md); uji dulu di satu tenant dengan router asli sebelum dijual.


## Langganan dan pembayaran
Bagian **Langganan** di halaman (`#akun`): pelanggan masuk dengan **email + kata sandi** yang dibuat saat daftar (bukan token lisensi), lalu melihat paket, masa aktif, dan batas; memilih paket dan periode (bulanan, atau tahunan = bayar 10 bulan); lalu membayar. Setelah lunas, masa aktif bertambah dari sisa masa aktif dan paket berpindah bila memilih paket lain.
Email dan kata sandi hanya diteruskan ke control plane (`POST /portal/login`) dan tidak disimpan di server ini; yang dipakai browser selanjutnya adalah sesi 12 jam (`pmt_…`) di `sessionStorage`. Sesi tidak memberi akses admin.

**Mode `manual` (bawaan, tanpa gateway):** pelanggan melihat total dan `BANK_INFO`, transfer, lalu konfirmasi lewat WhatsApp. Anda tandai lunas:
```
curl -X POST -H "Authorization: Bearer $CLOUD_ADMIN_TOKEN" -d '{"ref":"transfer"}' http://127.0.0.1:5000/admin/invoices/<invoiceId>/pay
```
(`GET /admin/invoices?status=open` untuk melihat tagihan yang menunggu.)

**Mode `midtrans`:** isi `PAY_PROVIDER=midtrans`, `MIDTRANS_SERVER_KEY`, `MIDTRANS_ENV`, `PUBLIC_URL`, dan `PAYMENT_WEBHOOK_SECRET` (sama dengan di control plane). Di dashboard Midtrans, isi **Payment Notification URL** dengan `https://domain-anda/api/midtrans/notify`.
Server ini memverifikasi tanda tangan dan nominal notifikasi, lalu meneruskannya ke `/webhook/payment` control plane (idempoten). Uji dulu di sandbox sebelum `MIDTRANS_ENV=production`.

Endpoint web: `GET /api/plans`, `POST /api/signup` (nama, email, WhatsApp, **kata sandi**, paket), `POST /api/login`, `POST /api/portal`, `POST /api/pay`, `POST /api/midtrans/notify`.

## Deploy (VPS Ubuntu)
1. Salin folder ini ke `/opt/pulse-app/web-penjualan`, lalu `npm install --omit=dev`.
2. Buat `.env` (`chmod 600 .env`), `chown -R www-data /opt/pulse-app/web-penjualan`.
3. `cp deploy/pulse-landing.service /etc/systemd/system/ && systemctl enable --now pulse-landing`.
4. Pasang `deploy/nginx.conf` (ganti domain), lalu `certbot --nginx -d domain-anda`.
5. Pastikan control plane (`control-plane/server.js`) jalan di `127.0.0.1:5000`. Dari luar hanya `GET /license` yang perlu terjangkau (dipakai instance Pulse tiap tenant). `/webhook/payment` dan `/portal/*` cukup diakses lewat server ini di localhost.
6. Uji: `curl https://domain-anda/api/plans`.

Update: ganti `landing.js`, lalu `systemctl restart pulse-landing`.

## Perubahan v1.2.0
- Daftar harga: kartu paket lengkap (router, pelanggan, akun admin, trial, dukungan, daftar semua fitur), harga tahunan dengan penghematan, tabel perbandingan paket, dan kartu paket khusus. Daftar harga selalu tampil dari `CFG.plans` bila server billing tidak terjangkau.
- Batas `null` dari control plane tampil "Tanpa batas" (sebelumnya "0 akun"), dan nilai yang tidak dikirim API memakai data `CFG.plans`.
- Mobile: menu hamburger, daftar fitur tidak lagi menjorok, tombol rata tengah, toggle bulanan/tahunan muat di layar kecil, input 16px (tidak zoom di iOS), modal token tersusun vertikal, tombol WhatsApp tidak menutup footer. Diuji pada lebar 390 dan 320 px.
- Perhatian saat mengedit `landing.js`: jangan menulis `*/` di dalam blok HTML (menutup komentar dan merusak halaman).

## Perubahan v1.3.0
- Perbaikan layar putih di HP: stylesheet Google Fonts tidak lagi memblokir tampilan. Sebelumnya, bila koneksi ke fonts.googleapis.com lambat atau menggantung (umum di jaringan seluler), halaman tidak tampil sama sekali sampai koneksi itu habis. Kini halaman tampil langsung dengan font sistem, lalu berganti ke Inter bila font sudah termuat.
- Bagian yang muncul saat di-scroll tidak lagi tersembunyi bila JavaScript gagal atau browser lama tidak punya IntersectionObserver.
- Semua emoji dan simbol (centang, bintang, hamburger, titik) diganti ikon SVG bawaan di halaman. Tidak ada file gambar tambahan.

## Perubahan v1.4.0
- Harga dan paket baru: 4 paket (Hemat, Reguler, Pro, Super), di atas itu hubungi admin.
- Copy ditulis ulang dengan gaya "kamu": hero, bagian baru "Kenapa pilih Pulse?", fitur, harga, FAQ, dan pesan sistem.
- Hanya fitur yang benar-benar ada di Pulse yang disebut (monitor MikroTik, invoice, WhatsApp, isolir, GenieACS, remote modem, agen). Voucher hotspot, aplikasi Android pelanggan, payment gateway untuk pelanggan, dan peta ODP tidak ada di Pulse, jadi tidak diklaim.
- Daftar harga 4 kolom di desktop, 2 kolom di tablet, 1 kolom di HP. Teks "Mulai dari Rp ..." di hero ikut harga termurah.
- Nomor WhatsApp CS di `CFG.wa` (landing.js): 6285147486142.

## Perubahan v1.5.0
- Daftar membutuhkan **kata sandi** (min. 8 karakter); login ke Langganan memakai **email + kata sandi**, tombol **Keluar**, dan otomatis masuk setelah daftar. Token lisensi tidak lagi dipakai untuk login (hanya ditampilkan sebagai info pemasangan).
- Perbaikan: nomor WhatsApp dari formulir daftar sebelumnya tidak ikut terkirim ke control plane; sekarang tersimpan.
- Email yang sudah terdaftar ditolak dengan pesan jelas.
- Wajib: control plane v4.14.0 ke atas (endpoint `/portal/login`). Akun lama tanpa kata sandi: lihat bagian "Akun pelanggan" di README-SAAS.md.
- Pasang di belakang HTTPS: contoh nginx ada di `pulse-saas/deploy/nginx-pulse.conf.example`.
