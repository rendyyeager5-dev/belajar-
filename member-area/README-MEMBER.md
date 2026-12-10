# Pulse Member Area (v4.14.0)

> **Catatan penyatuan (Pulse 4.15.0):** dokumen ini berasal dari paket terpisah. Folder sekarang `pulse/` dengan 6 bagian (lihat `README.md` di folder induk). Path server baru: `/opt/pulse-app/<bagian>/`, file `.env` ada di dalam folder bagian masing-masing, dan pemasangan memakai `scripts/install-all.sh`. Bila langkah "Pasang" di bawah masih menyebut path lama (`/opt/pulse-cloud`, `cp -r member-web ...`), ikuti `README.md` induk.\n
Dua sisi, dua pintu masuk (versi 4.14.0 menggantikan login token dengan email + kata sandi):

| Untuk | Alamat bawaan | Login |
|---|---|---|
| **Kamu (admin)**: `admin-web` | `:4050` | username + password |
| **Pelanggan billing kamu**: `member-web` | `:4060` | **email + kata sandi** akun yang mereka buat saat daftar |

## Yang dilihat pelanggan di Member Area
- **Sisa langganan**: hitung mundur hari, tanggal berakhir, status (Aktif / Masa percobaan / Masa tenggang / Terkunci / Ditangguhkan), peringatan bila ≤ 7 hari.
- **Pemakaian paket**: router MikroTik, pelanggan (client), dan akun login terhadap batas paket, dengan warna hijau, kuning (≥ 80%, "mendekati batas"), dan merah (penuh). Ada rekomendasi paket yang muat bila hampir penuh.
- **Riwayat pembayaran**: tanggal, nomor invoice, paket, periode, nominal, status, referensi, dan tombol **Bukti** (cetak / simpan PDF dari browser).
- **Tagihan terbuka** dan **Perpanjang / ganti paket** (bulanan, atau tahunan = bayar 10 bulan), dengan peringatan bila paket yang dipilih lebih kecil dari pemakaian saat ini.
- Tombol **Buka dashboard Pulse**, **Ganti sandi**, dan bantuan WhatsApp ke admin.

## Yang bertambah di sisi kamu (panel admin)
- Kolom **pemakaian** (Router 2/5, Client 340/400, Akun) di tab Pelanggan.
- Kartu **"Mendekati atau mencapai batas paket (≥ 80%)"** di Ringkasan, lengkap dengan tombol WhatsApp, supaya kamu bisa menawarkan upgrade.

## Cara kerjanya
Dashboard Pulse tiap tenant **melapor** jumlah router, client, dan akun ke control plane tiap 15 menit (`POST /license/usage`, memakai token tenant). Control plane menyimpannya, lalu member area dan panel admin menampilkannya.
Pelanggan masuk dengan email + kata sandi; member-web meneruskannya ke `POST /portal/login` di control plane dan hanya menyimpan **sesi** yang dikembalikan (di memori server, bukan di browser). Sesi itu hanya membuka endpoint `/portal/*` milik tenant tersebut. **`CLOUD_ADMIN_TOKEN` tidak dipakai**, dan token lisensi tidak dipakai untuk login.

## File yang berubah / baru
```
control-plane/server.js        endpoint /license/usage, /portal/invoices, /portal/plans; /portal/me lebih lengkap; MEMBER_URL di notifikasi
admin-panel/panel.html       kolom pemakaian + kartu "mendekati batas"
cloud/cloud.env.example
license.js             melapor pemakaian tiap 15 menit
extra.js               1 baris: global.__pulseCountClients = countClients;
package.json           versi 4.12.0 + script "member"
member-web/            BARU: server.js, app.html, login.html, install.sh, service, env contoh
```
Skema database diperbarui otomatis saat control plane start (4 kolom `usage_*` pada `tenants`, aman untuk data lama).

## Pasang / perbarui (urutan penting)
1. **Control plane**: salin `cloud/*` dan `package.json` ke `/opt/pulse-cloud`, lalu `systemctl restart pulse-cloud`.
   Opsional di `cloud.env`: `MEMBER_URL=https://member.domainmu.id` (tautan ikut dikirim di WA/email).
2. **Panel admin** tidak perlu dipasang ulang: `systemctl restart pulse-admin-web` (ia membaca `admin-panel/panel.html` yang baru).
3. **Member area**:
   ```
   cp -r member-web /opt/pulse-cloud/member-web
   cd /opt/pulse-cloud && bash member-area/install.sh     # pertama kali: membuat member-web.env, lalu jalankan lagi
   nano /opt/pulse-app/member-area/member-web.env                  # isi WA_CS dan BANK_INFO (atau LANDING_URL)
   systemctl restart pulse-member-web
   ```
4. **Instance Pulse tiap tenant**: ganti `license.js` dan `extra.js`, `docker build -t pulse:latest .`, lalu restart container tiap tenant.
   Selama instance belum diperbarui, member area menampilkan "belum melaporkan pemakaian" (tidak error).

## Pengaturan `member-web.env`
| Variabel | Fungsi |
|---|---|
| `MEMBER_PORT` | port (4060) |
| `MEMBER_BIND` | bawaan `127.0.0.1`; buka ke publik lewat nginx + HTTPS |
| `WA_CS` | nomor WhatsApp admin (62…) untuk bantuan dan konfirmasi bayar |
| `BANK_INFO` | teks rekening yang tampil saat bayar manual (`\n` = baris baru) |
| `LANDING_URL` | bila diisi (mis. `http://127.0.0.1:3000`), tombol bayar memakai web jualan `pulse-landing` sehingga **Midtrans ikut jalan**. Kosong = transfer manual |
| `MEMBER_TRUST_PROXY` | `true` bila di belakang nginx (cookie jadi `Secure`, IP asli terbaca) |
| `MEMBER_SESSION_HOURS` | lama sesi (72) |
| `BRAND_NAME` | nama di header |

**Mode manual**: pelanggan memilih paket, tagihan dibuat, pelanggan transfer dan konfirmasi lewat WhatsApp. Kamu menandai lunas di panel admin (tab Invoice) dan masa aktif otomatis bertambah.

## HTTPS (sangat disarankan)
Kata sandi dikirim saat login, jadi member area **wajib** di belakang HTTPS. Service ini hanya mendengarkan di `127.0.0.1`; contoh nginx lengkap ada di `deploy/nginx-pulse.conf.example`. Login salah 5x dari satu IP terkunci 15 menit (dan dibatasi per email di control plane).

## Catatan jujur
- **Diuji**: control plane sungguhan (usage, portal, bayar, lunas, histori, token diganti), `license.js` melapor ke cloud, admin-web dengan panel baru, dan tampilan di Chromium (desktop + HP).
- **Belum diuji**: (a) hitungan client dari router MikroTik asli (README-mu sendiri mencatat logika `countClients` belum diuji dengan router asli; di sini hanya memakai stub), (b) pembayaran Midtrans sungguhan lewat `LANDING_URL` (diuji dengan stub web jualan, bukan `landing.js` asli).
- Angka **client** = PPP secret unik di semua router (akun RADIUS tidak terhitung), sama dengan aturan penegakan batas di Pulse.
- Pemakaian bisa terlambat sampai 15 menit; bila data lebih dari 3 jam, member area menandainya "data lama".
- Lupa kata sandi: admin menekan **Reset sandi** di panel, lalu pelanggan menggantinya sendiri lewat **Ganti sandi**. Token lisensi hanya untuk instance Pulse; bila bocor pakai **Token baru**.
- Akun lama (sebelum v4.14.0) belum punya sandi: admin menekan **Atur sandi**, atau pelanggan memakai tautan "Akun lama tanpa kata sandi?" di halaman login (sekali, dengan token lisensinya).
