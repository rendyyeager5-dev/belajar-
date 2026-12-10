# Pulse 4.16.0 — ONT/ACS per wilayah, ubah nama + sandi WiFi, redaman lengkap, perangkat tersambung

1. **ACS per wilayah.** Pengaturan › Wilayah › Edit kini punya bagian *GenieACS* (URL NBI, user, sandi, tombol Tes koneksi). ACS yang sudah diisi di data Router ikut terbaca otomatis (masuk ke wilayah router itu). Tab ONT/ACS punya kartu per wilayah, filter Online/Offline/Redaman perlu dicek, dan urutan. Admin wilayah hanya melihat & mengubah ONT wilayahnya. Bila beberapa wilayah berbagi satu ACS: beri tag `wilayah:Nama` di GenieACS atau tetapkan lewat tombol *Ubah wilayah* di Detail.
2. **Ubah nama & sandi WiFi** lewat dialog sendiri (bukan prompt bawaan browser): hitung karakter, tombol lihat/acak sandi, aktif/nonaktif WiFi, validasi (SSID maks 32 byte, sandi 8–63). Mendukung TR-098 (`InternetGatewayDevice`) dan TR-181 (`Device`). Bila ONT offline, perintah masuk antrean dan pelanggan diberi tahu. Sandi tidak pernah masuk log aktivitas.
3. **Redaman lengkap**: RX, TX, suhu, tegangan, bias dengan skala warna (ambang buruk mengikuti Ambang Redaman di Notifikasi). Nilai dalam 0.1/0.01/0.001 dBm dinormalkan otomatis; nilai positif ditandai "Tidak wajar". Panel *Parameter terdeteksi* menampilkan path parameter yang dipakai.
4. **Perangkat tersambung** (HP/laptop/TV): nama, IP, MAC, band 2.4G/5G/LAN, kekuatan sinyal. Tombol *Segarkan dari ONT* meminta data terbaru langsung dari ONT.
5. Alarm redaman ONT kini memeriksa semua ACS (semua wilayah) dan mencantumkan nama wilayah.
6. Dashboard tidak lagi mengambil seluruh daftar ONT tiap 3 detik (cukup ringkasan tiap 30 detik).
7. File baru: `acs.js`, `public/acs.js`, `public/acs.css`; `server.js`, `extra.js`, `modules.js`, `app.js`, `index.html`, `sw.js` berubah. Data baru: `data/acs-assign.json`, dan `regions.json` kini punya field `acs`.

---

# Pulse 4.15.4 — login Google di semua panel akun + OTP WhatsApp (Fonnte) saat daftar

1. **Daftar mandiri (web jualan) wajib OTP WhatsApp.** Alur: isi form → kode 6 digit dikirim ke WA → verifikasi → akun dibuat. Kode berlaku 10 menit, maks. 5 kali salah, kirim ulang tiap 1 menit (maks. 3x), maks. 5 permintaan/jam/nomor, maks. 2 akun per nomor. Jalur lama `/api/signup` (tanpa OTP) dihapus. Tanpa `WA_API_URL`, pendaftaran ditolak (tidak ada jalan pintas).
2. **Login/daftar dengan Google** di web jualan dan member area, selain email + kata sandi. Daftar lewat Google tetap meminta nomor WA + OTP; email diambil dari Google (bukan isian). Panel admin (port 4050) sudah punya login Google (daftar email yang diizinkan) sejak 4.15.3.
3. Control plane: `POST /sso/google` (rahasia `SSO_SECRET`), `POST /admin/signup/{start,resend,verify}`, tabel `signups`, kolom `tenants.email_verified`. Akun daftar-ketik tidak bisa masuk lewat Google dengan email yang sama (`email_unverified`) agar akun tidak bisa diambil alih lewat email orang lain.
4. `notify.js`: Fonnte membalas HTTP 200 walau gagal (`{"status":false}`); kini dianggap gagal dan dicatat.
5. Folder baru `shared/` (modul Google OAuth). Wajib ikut ter-upload.

Belum dicakup: dashboard Pulse per-pelanggan (port 4000/instance tenant) dan Client Area pelanggan WiFi, keduanya punya akun sendiri di tiap instance.

---

