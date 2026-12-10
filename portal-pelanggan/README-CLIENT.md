# Pulse Client Area (v4.14.0)

> **Catatan penyatuan (Pulse 4.15.0):** dokumen ini berasal dari paket terpisah. Folder sekarang `pulse/` dengan 6 bagian (lihat `README.md` di folder induk). Path server baru: `/opt/pulse-app/<bagian>/`, file `.env` ada di dalam folder bagian masing-masing, dan pemasangan memakai `scripts/install-all.sh`. Bila langkah "Pasang" di bawah masih menyebut path lama (`/opt/pulse-cloud`, `cp -r member-web ...`), ikuti `README.md` induk.\n
Tiga pintu masuk, tiga jenis pengguna:

| Untuk | Aplikasi | Port bawaan | Login |
|---|---|---|---|
| Kamu (admin) | `admin-web` / dashboard Pulse | 4050 / 4000 | akun admin |
| Pelanggan **billing** kamu | `member-web` (Member Area) | 4060 | email + kata sandi akun |
| Pelanggan **WiFi** kamu | **Client Area** (baru) | **4070** | username + kata sandi PPPoE |

Plus **satu halaman isolir** yang sama untuk semua pelanggan.

## Yang dilihat pelanggan WiFi
- **Status layanan**: Aktif / Terisolir / Dihentikan, Online/Offline, IP, lama terhubung.
- **Paket, tarif, jatuh tempo** dan hitung mundur; peringatan bila ≤ 3 hari, lewat tempo, atau diisolir.
- **Tagihan belum dibayar** + cara bayar (`CLIENT_BANK_INFO`) + tombol **Konfirmasi bayar** (WhatsApp, teks sudah terisi kode invoice dan nominal).
- **Riwayat pembayaran** dengan tombol **Bukti** (cetak / simpan PDF dari browser).
- Tombol bantuan WhatsApp ke admin (nomor perusahaan di Pengaturan, wilayah pelanggan diikuti).

## Cara kerjanya
`client.js` dimuat dari `server.js` (satu baris) dan membuka server HTTP **sendiri** di `CLIENT_PORT`, jadi panel admin tidak ikut terbuka ke publik. Hanya **membaca**:
- login: mencari username di PPP secret semua router tenant, mencocokkan kata sandi PPPoE (perbandingan konstan waktu);
- status: PPP secret + sesi aktif dari router; jatuh tempo dari `due.json`; tagihan dari `invoices.json`; harga lewat `hooks.priceOf`.
Tidak ada aksi tulis (tidak bisa bayar, ganti paket, atau ubah akun dari sini).

Keamanan: sesi cookie HttpOnly/SameSite, 8 gagal/15 menit per IP dan 10 gagal/15 menit per username → terkunci sementara, pesan error sama untuk "username salah" dan "sandi salah", semua teks dari router/invoice di-escape, CSP ketat. Kata sandi PPPoE dikirim saat login, jadi **HTTPS wajib**: dengan `CLIENT_TRUST_PROXY=true` (di belakang nginx HTTPS) login lewat `http://` otomatis ditolak (`CLIENT_REQUIRE_HTTPS` untuk mengubahnya; `false` hanya untuk uji lokal).

## Halaman isolir (satu untuk semua)
`isolir.html` + `isolir.js` menggantikan blok halaman isolir di `extra.js`. Isinya identik untuk semua pelanggan, tanpa data per pelanggan. Teks diatur lewat `.env` (`ISOLIR_TITLE`, `ISOLIR_MESSAGE`, `ISOLIR_CONTACT`); tampilan diubah di `isolir.html`. Mekanisme redirect MikroTik dan port `ISOLIR_PAGE_PORT` (8081) tidak berubah.

## File
```
client.js              BARU  modul Client Area
client-web/login.html  BARU
client-web/app.html    BARU
isolir.js, isolir.html BARU  halaman isolir tunggal
extra.js               blok isolirPage diganti: require('./isolir')()  (basis v4.12.0)
server.js              +2 baris: require('./client')(...)             (basis v4.11.0)
package.json           versi 4.13.0
client.env.example     variabel .env baru
```

## Pasang
1. Salin file di atas ke folder aplikasi Pulse (timpa `extra.js`, `server.js`, `package.json`), tambahkan isi `client.env.example` ke `.env` tenant.
2. `docker build -t pulse:latest .`
3. Buka port Client Area saat menjalankan container (hanya ke localhost). `provision.sh` **belum** diubah, jadi tambahkan `-p "127.0.0.1:<port-client>:4070"` pada `docker run` tenant (atau edit `provision.sh`), lalu proxy dari nginx dengan HTTPS, mis. `client.domainmu.id` → `127.0.0.1:<port-client>`, dan set `CLIENT_TRUST_PROXY=true`.
4. Restart container tenant. Cek: `curl http://127.0.0.1:<port-client>/healthz`.

## Catatan jujur
- **Diuji**: login (benar/salah/tidak ada), penguncian setelah gagal berulang, status aktif dan terisolir, tagihan dan riwayat, escape teks halaman isolir, memakai router tiruan (stub) dan data contoh.
- **Belum diuji**: dengan router MikroTik asli dan data tenant asli; tampilan di browser/HP (hanya diperiksa lewat kode); dijalankan di dalam `server.js` penuh.
- **Pembayaran online tidak ada**: aplikasi tenant ini belum punya gateway untuk pelanggan WiFi, jadi pembayaran manual (transfer + konfirmasi WhatsApp) dan kamu menandai lunas di panel admin seperti biasa.
- Pelanggan **RADIUS** (tidak ada di PPP secret) belum bisa login. Ini keterbatasan desain (login memakai PPP secret di router), bukan bug; mendukungnya butuh akses ke database RADIUS dan belum dikerjakan.
- Data router di-cache di memori selama `CLIENT_CACHE_SECONDS` (bawaan 20 detik; `0` = mati) sehingga banyak pelanggan yang membuka halaman bersamaan tidak membanjiri router. Perubahan di router baru terlihat setelah cache habis. Batas 60 permintaan/menit per IP tetap berlaku.
- `CLIENT_BIND=0.0.0.0` di dalam container itu normal (agar pemetaan port Docker bekerja); yang menentukan keamanan adalah `-p 127.0.0.1:<port-client>:4070` pada `docker run`, jadi port tidak terbuka langsung ke internet.
- Pelanggan yang diisolir hanya bisa menjangkau halaman isolir lewat firewall MikroTik, jadi tombol "Client Area" di halaman isolir (`ISOLIR_CLIENT_URL`) baru berfungsi bila alamat itu diizinkan di aturan isolir. Kosongkan bila tidak.
