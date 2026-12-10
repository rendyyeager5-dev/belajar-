# Pulse — MikroTik Monitor

Dashboard web untuk memonitor **PPPoE aktif**, **interfaces**, dan **traffic real-time** pada router MikroTik lewat RouterOS API. Backend Node.js/Express yang konek langsung ke router, plus dashboard di browser yang auto-refresh tiap 3 detik.

## Pembaruan v4.15.1 — Fitur NAS, Port Forwarding, dan Remote dihapus

Dihapus: menu **Servers › NAS** (server VPN CHR, script CHR/VPS/MikroTik, IP pool /22 per NAS), **Servers › Port Forwarding**, tombol **Remote** (Remote Access Link) di kartu pelanggan, pengaturan **Default Port Remote**, dan semua endpoint `/api/vpn/*` serta `/api/remote/*`. File yang dibuang: `vpn.js`, `remote.js`, `vpn-uninstall.sh.tpl`, `public/servers.js`, `public/servers.css`. Variabel `.env` `VPN_*` dan `REMOTE_MAX_*` tidak dipakai lagi. Menu **Mikrotik** (daftar router) tetap ada.

File data lama (`data/vpn.json`, `data/remote-sessions.json`) tidak dibaca lagi dan boleh dihapus manual. Aturan NAT/firewall dan peer VPN yang sudah terpasang di CHR/MikroTik tidak ikut terhapus — bersihkan lewat router bila perlu.

## Pembaruan v4.10 — Pengingat tagihan otomatis (WhatsApp)

Modul baru `reminder.js`. Mengirim pengingat **bertahap** relatif terhadap jatuh tempo tiap pelanggan (`data/due.json`). Bawaan: H-3, H (hari ini), H+3, H+7. **Nonaktif secara bawaan** — aktifkan dulu, lalu cek lewat *preview*.

- **Anti-dobel**: tiap (pelanggan, jatuh tempo, tahap) hanya dikirim sekali. Bila pelanggan membayar dan jatuh tempo maju, siklus baru dimulai otomatis. Tahap yang terlewat (server mati) masih dikirim dalam toleransi `graceDays` (bawaan 2 hari), tahap yang sudah dilewati tidak dikirim mundur.
- **Pengaman**: hanya dalam jam kirim (bawaan 08:00–20:00, zona `Asia/Jakarta`), jeda acak antar pesan (1,5–4 dtk), maks. 100 pesan per putaran (15 menit), berhenti bila 5 kirim gagal beruntun (gateway bermasalah), menyerah setelah 3 kali gagal untuk pesan yang sama. Nomor tidak valid dilewati dan dihitung.
- **Nilai tagihan**: sebelum jatuh tempo = harga paket; setelah lewat = tunggakan nyata dari modul keuangan (cicilan sudah dikurangi), bila tidak tersedia = harga × ceil(hari telat / 30).
- **Template**: placeholder `{name} {username} {paket} {wilayah} {jatuh_tempo} {hari} {tagihan} {perusahaan}`; `{hari}` = jumlah hari sebenarnya (sebelum/sesudah jatuh tempo).
- **Per wilayah**: pengaturan global + override per wilayah (enabled, tahap, jam, toleransi). Opsi jeda/maks/zona waktu hanya global. Admin wilayah hanya mengatur wilayahnya; operator tidak punya akses.
- **API**: `GET/PUT /api/reminders/config` (PUT: `{region?, config:{enabled, steps:[{offset,template}], hours:{from,to}, graceDays, maxPerRun, delayMinMs, delayMaxMs, tz}, reset?}`), `GET /api/reminders/preview` (siapa yang akan dikirimi, tanpa mengirim), `POST /api/reminders/run` (kirim sekarang, `{region?, ignoreWindow?}`), `GET /api/reminders/history`.
- **Gateway WhatsApp**: sama seperti kuitansi — `hooks.waConfig(region)` bila ada, selain itu WhatsApp global.
- **.env**: `REMINDER_DISABLED=true` mematikan penjadwal (wajib bila menjalankan lebih dari satu instance Pulse, supaya tidak kirim ganda).
- Data: `data/reminders.json`, `data/reminder-log.json`.

**Langkah aman mengaktifkan**: (1) `PUT /api/reminders/config` dengan `enabled:true` untuk satu wilayah kecil; (2) `GET /api/reminders/preview` dan baca teksnya; (3) `POST /api/reminders/run` untuk uji; (4) baru aktifkan wilayah lain.

## Pembaruan v4.9 — Billing: cicilan, refund, tunggakan (aging), rekap, kuitansi + WhatsApp

Semua ada di `finance.js` (skema `data/finance.json` tidak berubah; data baru di `data/finance-ext.json`: refund, nomor kuitansi, status kirim WA). Endpoint hanya untuk admin / admin wilayah (dibatasi wilayah seperti fitur keuangan lain).

**1. Pembayaran sebagian (cicilan)** — `POST /api/finance/payments` menerima `billAmount` (total tagihan periode). Bila `amount < billAmount`, pembayaran tercatat sebagai cicilan; pembayaran berikutnya untuk pelanggan+periode+wilayah yang sama diizinkan sampai lunas (tidak boleh melebihi sisa; `force:true` untuk melewati). **Jatuh tempo (`extend`) baru diperpanjang tepat saat tagihan lunas**, bukan saat cicilan. Pembayaran lama tanpa `billAmount` dianggap lunas. Respons memuat `groupStatus` (`paid`/`partial`/`refunded`) dan `remaining`.

**2. Refund** — `POST /api/finance/payments/:id/refund` `{amount?, reason, date?, revertDue?}`. Alasan wajib; jumlah kosong = seluruh sisa yang bisa direfund; komisi agen dibalik proporsional. `revertDue:true` memundurkan jatuh tempo 1 bulan hanya bila belum diubah sejak pembayaran itu. Refund penuh membuka kembali invoice asal (bila ada). `GET /api/finance/refunds?period=`, `DELETE /api/finance/refunds/:id` (batalkan salah input). Di `/api/finance`: `summary.refund`, `net = income − refund − komisi − pengeluaran`; saldo agen ikut dikurangi refund. Menghapus pembayaran ikut menghapus refund & nomor kuitansinya.

**3. Tunggakan & umur piutang** — `GET /api/finance/aging?asOf=&region=&bucket=&agentId=&q=&limit=` dan `/api/finance/aging/export` (CSV). Memakai jatuh tempo (`due.json`) + daftar pelanggan dari router yang boleh dilihat akun. Kelompok umur: `current` (cicilan berjalan), `1-7`, `8-30`, `31-60`, `61-90`, `>90` hari, dengan total per kelompok, wilayah, dan agen. **Nilai adalah estimasi**: harga paket (`prices-region.json` → `prices.json`) × ceil(hari telat / 30), dikurangi cicilan yang sudah masuk. Paket tanpa harga ditandai `priceMissing`; router yang gagal dibaca tercantum di `failedRouters`; pelanggan terisolir ditandai.

**4. Rekap bulanan** — `GET /api/finance/report?period=YYYY-MM&groupBy=region|agent|method|profile`, `/report/export` (CSV: ringkasan + rincian transaksi + refund + pengeluaran), `/report/print` (halaman cetak → Simpan sebagai PDF). Pengeluaran hanya bisa dipecah per wilayah; pada pengelompokan lain tampil sebagai total.

**5. Kuitansi + WhatsApp** — `GET /api/finance/payments/:id/receipt` (halaman cetak/PDF dengan kop perusahaan wilayah dari `app-settings.json`, terbilang, status lunas/cicilan, sisa tagihan), `/receipt.json` (nomor + teks pesan), `POST /api/finance/payments/:id/receipt/send` `{phone?}` (jeda 30 dtk antar kirim). Nomor kuitansi `KW-YYYYMM-00001` dibuat sekali. Kirim otomatis saat mencatat pembayaran: kirim `sendReceipt:true`, atau set `.env` `FINANCE_AUTO_RECEIPT=true`; kegagalan kirim tidak membatalkan pembayaran (lihat `receipt.error` di respons). Nomor tujuan: `phone` di request → `phone` pembayaran → telepon pelanggan dari router. Gateway: `hooks.waConfig(region)` bila `extra.js` menyediakannya, selain itu WhatsApp global dari Notifikasi.

**Catatan**: penjahitan di `server.js` — `require('./finance')` kini menerima `visibleRouters`, `fetchCustomersTemp`, `mapWithConcurrency`, `waSendRaw`, `normPhone`, `waConfigFor`. Fitur baru terdeteksi di `/api/version` sebagai `finance-v2`. Tampilan (tombol cicilan/refund/kuitansi, tab Tunggakan & Rekap) belum ada di frontend; endpoint siap dipakai.

## Pembaruan v4.5 — Katalog Paket Internet (kartu per wilayah)

Menu **Paket Internet** kini punya dua tampilan: **Katalog Paket** (baru, default) dan **Profile Router** (tabel PPP profile router aktif, fitur lama, tidak berubah).

- **Kartu paket dikelompokkan per Wilayah** — nama, lencana Aktif/Nonaktif, Fix/Burst, Tampil Upgrade, Legacy, Profile Name, jumlah pelanggan, kecepatan download/upload, Harga Provider, harga pelanggan, tombol Edit/Hapus. Filter: cari nama, status, wilayah, Reset Filter. Tombol **Informasi**, **Refresh**, **Impor dari Router**, **Tambah**.
- **Form Tambah/Edit** — Nama Paket, Tipe Kecepatan (Fix / Burst dengan burst limit, threshold, burst time), Periode Aktif (Fix jatuh tempo tetap / Masa Aktif dari hari bayar), Geser Jatuh Tempo Otomatis Saat Telat Bayar, Gunakan Profile Name, Tampilkan di Halaman Upgrade, Paket Legacy, Paket Aktif, Harga Provider, Harga Reseller (harga pelanggan), Wilayah (wajib, tidak bisa dipindah setelah dibuat), serta pengaturan lanjutan opsional (local address, IP pool, parent queue).
- **Sinkron ke MikroTik** — saat disimpan, PPP profile dengan Profile Name itu dibuat di semua router milik wilayah. Profile yang sudah ada tidak ditimpa; hanya rate-limit-nya diperbarui bila kecepatan paket diubah. Gagal di satu router tidak membatalkan simpan; peringatan ditampilkan. Menghapus paket hanya menghapus dari katalog (profile, harga, pelanggan aman).
- **Harga** — Harga Reseller disimpan sebagai harga wilayah (`prices-region.json`, kunci = Profile Name) sehingga invoice, auto invoice, prorata, dan broadcast otomatis mengikutinya. Harga Provider hanya tersimpan di katalog. Satu Profile Name hanya boleh dipakai satu paket per wilayah.
- **Aturan jatuh tempo (berlaku di Bayar Invoice Perpanjangan)** — *Masa Aktif*: jatuh tempo baru = tanggal bayar + 1 bulan. *Fix tanpa geser*: jatuh tempo + 1 bulan (tanggal tetap, walau telat). *Fix + geser*: bila sudah lewat, mulai dari hari bayar. Paket yang tidak ada di katalog tetap memakai perilaku lama (sama dengan Fix + geser).
- **Impor dari Router** — memasukkan PPP profile yang sudah ada ke katalog (rate-limit sederhana atau burst dikenali; profile `default` dan yang rate-limit-nya kosong/tidak dikenali dilewati). Harga memakai harga tersimpan; aturan jatuh tempo diset ke perilaku lama.
- Tersimpan tetapi baru berefek saat modulnya ada: *Tampilkan di Halaman Upgrade* dan *Paket Legacy* (belum ada portal pelanggan di Pulse). *Nonaktif* = penanda di katalog.
- Data: `data/packages-catalog.json`. API: `GET/POST /api/catalog`, `PUT/DELETE /api/catalog/:id`, `GET /api/catalog/usage`, `POST /api/catalog/import`. Admin wilayah hanya melihat/mengelola wilayahnya; operator tidak punya akses. Wilayah yang masih punya paket tidak bisa dihapus; ganti nama wilayah ikut mengubah paketnya.

## Multi-tenant: fitur mana yang terpisah per wilayah (v4.4)

Tenant = Wilayah. Admin wilayah hanya melihat/mengubah data wilayahnya; admin semua wilayah melihat semuanya.

| Fitur | Perlakuan |
|---|---|
| Router, pelanggan, sesi PPPoE, daerah | Per wilayah (sudah sejak v4.2) |
| WhatsApp & Telegram (Devices) | Per wilayah; admin wilayah mengatur wilayahnya sendiri |
| Perusahaan/kop invoice, **logo**, pajak, kebijakan (auto invoice/isolir, prorata, kode unik, hutang, prabayar) | Per wilayah, bisa override dari global |
| **Paket & harga** | Harga per wilayah (`prices-region.json`), harga umum sebagai cadangan |
| Invoice & auto invoice | Mengikuti wilayah pelanggan (harga, pajak, kode unik, kop) |
| Keuangan: pembayaran, reseller/biller | Per wilayah; agen & pembayaran wilayah lain tidak terlihat; cek pembayaran dobel hanya dalam wilayah yang sama |
| Keuangan: **pengeluaran** | Per wilayah (admin wilayah mencatat untuk wilayahnya; admin pusat boleh "Umum") |
| **Akun operator** | Admin wilayah membuat/mengubah/menghapus operator di dalam wilayahnya saja |
| **Log aktivitas** | Admin wilayah melihat aktivitas akun di wilayahnya (dirinya + operatornya) |
| Jatuh tempo & catatan pelanggan | Difilter ke username milik router wilayahnya; gagal-tertutup bila router tidak terbaca |
| Broadcast | Per wilayah; status job hanya untuk pembuatnya |
| ACS/ONT | Per router (URL ACS diatur di router masing-masing) |
| **Tetap global (khusus admin semua wilayah)** | Akun admin, notifikasi, vendor WA external, template WA, nama & logo aplikasi, prefix & nomor urut invoice |

Catatan: `due.json`, `notes.json`, `customer-areas.json`, dan `expired.json` masih dikunci dengan username saja. Jika dua wilayah punya username PPPoE yang sama, jatuh tempo/catatan/daerahnya akan bertabrakan. Hindari username yang sama lintas wilayah.

## Pembaruan v4.4 — Pengaturan per Wilayah (multi-site)

Tiap site = satu **Wilayah**; satu wilayah boleh punya banyak router (mis. Site C = Mikrotik C + D). Admin wilayah kini bisa mengatur wilayahnya sendiri:

- **WhatsApp & Telegram wilayah sendiri** — menu **Devices** dan **Devices Telegram** sekarang tampil untuk Admin Wilayah (hanya wilayahnya): API URL, token, target, tombol Tes. Mengganti nama, membuat, dan menghapus wilayah tetap khusus admin semua wilayah; server menolak (403) akses ke wilayah lain.
- **Pengaturan › Pengaturan › Pengaturan per Wilayah (baru)** — untuk admin semua wilayah (semua wilayah) dan admin wilayah (wilayahnya). Tiga bagian bisa dibuat *khusus wilayah* atau ikut global:
  - **Informasi Perusahaan** — kop invoice cetak/PDF dan ucapan registrasi memakai data wilayah invoice (kolom kosong ikut global).
  - **Pajak** — PPN/BHP/USO & Sudah Termasuk Pajak per wilayah; invoice baru memakai pajak wilayah pelanggannya.
  - **Kebijakan** — Auto Invoice (hari, WA), Auto Isolir (hari), Prorata, Kode Unik, Izinkan Hutang, Wajib Prabayar, Port Remote per wilayah. Penjadwal memakai kebijakan tiap router/pelanggan sesuai wilayahnya; wilayah tanpa override ikut global.
  - Tombol **Simulasi Isolir** dan **Jalankan Auto Invoice** per wilayah (hanya menyentuh router/pelanggan wilayah itu). **Kembali ke global** menghapus semua override wilayah.
- **Logo per wilayah** — tiap wilayah bisa punya logo sendiri (PNG/JPG/WebP maks. 2 MB, disimpan di `data/branding/region-*.ext`) yang tampil di kop invoice pelanggan wilayah itu; tanpa logo wilayah dipakai logo aplikasi. Admin wilayah bisa mengganti logo wilayahnya sendiri. Logo tidak ikut hilang saat "Kembali ke global", ikut pindah saat wilayah diganti nama, dan dihapus saat wilayah dihapus. API: `POST/DELETE /api/app-settings/region/:nama/logo`.
- **Paket & harga per wilayah (multi-tenant)** — harga paket kini milik wilayah: `data/prices-region.json` (`{wilayah: {paket: harga}}`), `data/prices.json` tetap jadi harga umum/cadangan sehingga data lama tetap jalan. Menu **Paket Internet** menampilkan wilayah router yang terhubung dan asal harga (wilayah/umum); menyimpan harga di router yang punya wilayah otomatis jadi harga wilayah itu. Bagian **Paket & Harga per Wilayah** di bawah tabel membaca paket dari semua router tiap wilayah (gabungan bila satu wilayah punya beberapa router) dan harga bisa diubah langsung tanpa pindah router. Invoice, auto invoice, prorata, broadcast `{harga}`, serta estimasi di Keuangan/Invoice memakai harga wilayah pelanggan. Admin wilayah hanya melihat dan mengubah harga wilayahnya; harga umum hanya admin semua wilayah. API: `GET /api/packages`, `PUT /api/packages/price`.
- Prefix dan nomor urut invoice tetap satu untuk semua wilayah. Nama & logo aplikasi serta pengaturan global tetap khusus admin semua wilayah.
- Data override di `data/app-settings.json` (kunci `regions`); ikut berubah saat wilayah diganti nama dan dihapus saat wilayah dihapus.
- API baru: `GET/PUT /api/app-settings/region/:nama`, `POST /api/app-settings/region/:nama/run/(isolir|invoice)`.

## Pembaruan v4.3 — Pengaturan Aplikasi

Menu baru **Pengaturan › Pengaturan** (admin semua wilayah) berisi:

- **Import & Export Pelanggan** — Export CSV semua pelanggan dari router tersimpan (tanpa password). Import CSV (judul kolom: `username, password, name, phone, region, area, profile, static_ip, due`; pemisah koma/titik-koma, ada tombol *Unduh template*) membuat PPPoE secret di router yang sedang terhubung. Selalu ada **pratinjau** dulu: baris bermasalah (username dobel, paket/wilayah tidak ada, telepon/IP/tanggal salah) dilaporkan dan dilewati. Maks. 1000 baris per import. Admin wilayah hanya bisa import/export untuk wilayahnya.
- **Informasi Aplikasi** — nama, deskripsi, dan **logo** (PNG/JPG/WebP maks. 2 MB, disimpan di `data/branding/`). Nama & logo dipakai di halaman login, header, drawer, dan judul tab.
- **Informasi Perusahaan** — nama, alamat, telepon, email, website, **prefix invoice**. Dipakai di kop invoice cetak/PDF dan ucapan registrasi. *Data perusahaan bawaan lama (Digital Jaringan Bersama + logo DJB) sudah dihapus dari kode*; tanpa logo unggahan, invoice memakai ikon aplikasi.
- **Pengaturan Pajak** — PPN, BHP, USO (%), dan *Sudah Termasuk Pajak*. Berlaku untuk invoice baru: bila termasuk, total tetap dan pajak hanya dirinci; bila tidak, pajak ditambahkan di atas harga. Rinciannya tampil di invoice cetak.
- **Pengaturan Sistem & Kebijakan** (12 kartu). Yang sudah berefek:
  - **Auto Invoice** — tiap jam membuat invoice Perpanjangan untuk pelanggan yang jatuh temponya tinggal N hari (atau lewat maks. 45 hari); aman diulang. Opsi kirim WhatsApp, tombol *Jalankan sekarang*.
  - **Auto Isolir** — tiap 30 menit memindahkan pelanggan yang lewat jatuh tempo + N hari ke profil isolir (`ISOLIR_PROFILE`) dan memutus sesinya; profil asal disimpan di `data/expired.json` (bisa diaktifkan lagi lewat Aksi Massal). Pelanggan ber-invoice *Hutang* ditoleransi bila Izinkan Hutang aktif. Ada tombol **Simulasi** (tanpa mengubah apa pun) dan pengaman: bila >100 pelanggan akan diisolir sekaligus, proses berhenti.
  - **Prorata**, **Kode Unik**, **Izinkan Hutang**, **Wajib Prabayar** (melarang invoice dijadikan Hutang), **Default Port Remote** (tombol Remote di daftar pelanggan).
  - Tersimpan tetapi baru aktif saat modulnya ada: **Ubah Paket, Wajib PG, Izin Pelanggan memperbarui data, Tiket ke semua teknisi, Wajib Inventory** (belum ada portal pelanggan / Payment Gateway / Tiket / Inventory di Pulse).
- Menu **Invoice › Pengaturan kode** kini hanya mengatur jumlah digit & nomor berikutnya; sisanya pindah ke Pengaturan.

Data: `data/app-settings.json`. Pertama kali dijalankan, prefix invoice dan kode unik dibawa dari `data/invoices.json` lama supaya perilaku tidak berubah.

## Pembaruan v4.2

- **Admin Wilayah (baru)** — peran ketiga di **Akun**: *Admin* (semua wilayah), *Admin wilayah*, dan *Operator*. Admin wilayah wajib punya minimal satu wilayah dan hanya bisa mengelola **router, pelanggan, paket, keuangan, dan broadcast** di wilayahnya. Server menolak (403) akses ke pengaturan global: akun, notifikasi, log, vendor WhatsApp, template, konfigurasi wilayah, dan login router bebas (`/api/login`). Menu-menu itu juga disembunyikan di tampilan. Admin wilayah hanya bisa menambah/mengubah/menghapus router di wilayahnya dan tidak bisa memindahkannya ke wilayah lain. Admin (semua wilayah) terakhir tidak bisa dihapus atau diturunkan.
- **Edit Router dari "Ganti Router" (baru)** — tiap router di layar pilih router punya tombol **Edit** (label, wilayah, host, port, user, password, SSL, ACS). Password/ACS password dikosongkan = tidak berubah. Admin wilayah mendapat tombol **+ Tambah router** (modal) menggantikan form login bebas. Kalau router yang sedang dipakai diedit, koneksi sesi diperbarui otomatis.
- **Dropdown tidak "mental" lagi** — menu pilihan (paket, pool, parent queue, wilayah, dll.) sebelumnya tertutup sendiri saat keyboard HP muncul/layar bergeser, dan kotak cari otomatis fokus sehingga keyboard ikut muncul. Sekarang di HP cukup **tap pilihan** (tanpa kotak ketik), dan menu mengikuti tombolnya saat layar bergeser. Kotak cari tetap ada di PC untuk daftar panjang.
- **IP Pool & Parent Queue muncul (baru)** — penyebab daftar kosong: hitung pelanggan (ribuan secret) yang timeout menutup koneksi bersama sehingga permintaan pool/queue ikut gagal tanpa pesan. Sekarang pool & queue diambil lebih dulu, jumlah pelanggan terakhir, error ditampilkan di form, ada tombol **Muat ulang daftar pool & parent queue**, dan daftar kosong otomatis dimuat ulang.
- **Wilayah di Ganti Router disamakan** — form "Tambah router baru" di layar pilih router kini punya pilihan **Wilayah** (dari daftar, sama seperti tab Mikrotik) dan ikut tersimpan; modal Edit memakai pilihan yang sama.
- **Edit pelanggan** — di bawah pilihan Paket kini tampil rincian paket terpilih (kecepatan, IP pool, parent queue).

## Servers: Mikrotik

Menu **Servers** (drawer ☰) kini hanya berisi **Mikrotik** (daftar router). Tambah router dengan host/IP yang bisa dijangkau langsung dari server Pulse (IP LAN, IP publik, atau VPN buatan sendiri). Fitur **NAS (VPN)**, **Port Forwarding**, dan **Remote Access Link** sudah dihapus (lihat v4.15.1).

**Tampilan PC:** bottom navigation sekarang hanya tampil di HP; di PC dihapus (menu lewat drawer ☰).

## Fitur

- **WhatsApp External API (baru)** — menu **Whatsapp › WhatsApp External API**: tambah vendor/gateway (per wilayah), atur tiap event (Pengingat Expired, Pengingat Tagihan, OTP, Ucapan Registrasi, Ucapan Setelah Bayar, Tiket, Tiket Group) dengan preset vendor (Fonnte, Wablas, Starsender, Watzap, Custom), endpoint, header auth + API key (disimpan di server, tidak ditampilkan lagi), delay acak, konfigurasi JSON (field parent, array container, mode template/individual), tombol **Lihat payload** dan **Kirim tes**.
- **Template Manager (baru)** — template berbentuk kartu dengan kategori (Reminder/Expired/Promo/Info/Umum), Preview, Edit, Hapus, dan penanda Default per kategori; placeholder `{name}`, `{username}`, `{invoice_id}`, `{full_amount}`, dst. bisa disisipkan dengan satu klik.
- **Akun web (baru)** — sebelum masuk dashboard, pengguna wajib login dengan **akun Pulse sendiri** (username/password aplikasi, terpisah dari kredensial MikroTik). Saat pertama kali dijalankan (belum ada akun sama sekali), Pulse akan menampilkan form "buat akun admin pertama". Setelah itu, akun baru hanya bisa ditambahkan oleh yang sudah login, lewat tab **07 · Akun**.
- **Akun dengan email & WhatsApp (baru)** — akun yang dibuat lewat tab **07 · Akun** wajib punya email dan nomor WhatsApp (format 08xx / +62 8xx otomatis dinormalisasi ke 628xx). Akun pertama (owner) tidak wajib mengisinya dan tidak bisa dihapus. Login bisa memakai username **atau** email.
- **Tampilan PC = tampilan mobile (baru)** — header hamburger + judul halaman + avatar, drawer menu bergrup, dan bottom navigation sekarang dipakai di semua ukuran layar (HP maupun PC). Di PC konten dipusatkan (maks. 1080px).
- **Menu Telegram di bawah WhatsApp (baru)** — grup menu **Telegram** berisi **Broadcast** (kirim ke grup Telegram wilayah) dan **Devices** (Bot Token & Chat ID per wilayah, tombol Tes Telegram).
- **IP statik pelanggan (baru)** — kartu pelanggan menampilkan IP statik (atau "Otomatis (pool paket)"), bisa dicari, difilter (Semua/IP statik/IP dinamis), dan dihitung di statistik. Diisi saat Tambah Pelanggan atau Edit; form menampilkan rentang pool paket sebagai petunjuk.
- **Dropdown profil** — tap avatar di header untuk Profil & Akun, Ganti Router, dan Keluar.
- **Router tersimpan / multi-router (baru)** — router (host, user, password, port, SSL, ACS) bisa disimpan sebagai daftar lewat tab **06 · Router** atau langsung dari form login (centang "Simpan router ini ke daftar"). Setelah tersimpan, login berikutnya cukup klik **Hubungkan** pada router yang diinginkan tanpa mengetik ulang kredensial. Router yang tidak dipakai bisa dihapus dari daftar.
- **Login via web** — kredensial MikroTik (host, user, password, port, SSL) dimasukkan lewat form di browser saat membuka dashboard, bukan disimpan di file `.env`. Setiap sesi login membuka koneksi API-nya sendiri ke router.
- **Overview** — identity router, uptime, CPU load, free memory, ringkasan jumlah PPPoE aktif, interface up/down, dan ringkasan ONT online/offline (jika ACS diaktifkan).
- **PPPoE** — tabel sesi aktif (user, IP, uptime, caller-id, service, encoding), pencarian, tombol putuskan koneksi.
- **Interfaces** — status up/down, tipe, MTU, total RX/TX byte per interface.
- **Traffic** — grafik garis live RX/TX per interface (bps), dipilih dari dropdown.
- **ONT / GenieACS** *(opsional)* — daftar ONT dari GenieACS (status online/offline, serial, model, sinyal optik RX/TX) yang dikorelasikan dengan username PPPoE aktif. Bisa ubah SSID dan reboot ONT langsung dari dashboard.
- **Notifikasi WhatsApp & Telegram** *(opsional)* — alarm otomatis (jalan di background, bukan cuma pas dashboard dibuka) untuk ping timeout tinggi, redaman SFP MikroTik naik, dan redaman ONT pelanggan naik. Bisa kirim ke grup, bukan cuma nomor pribadi.
- **Mobile-friendly & bisa di-install (PWA)** — tampilan responsif untuk HP, plus bisa ditambahkan ke home screen Android/iOS seperti aplikasi biasa.
- Strip "pulse" di header menampilkan agregat throughput seluruh interface.

## Install ke Home Screen (Android/iOS)

Pulse adalah Progressive Web App (PWA), jadi bisa "diinstall" dari browser tanpa app store:

**Android (Chrome):**
1. Buka alamat dashboard-nya di Chrome.
2. Akan muncul banner "Install Pulse sebagai app di perangkat ini?" di atas — tap **Install**.
3. Kalau banner tidak muncul/sudah ditutup, buka menu titik tiga di Chrome → **Add to Home screen** / **Install app**.

**iOS (Safari):**
1. Buka alamat dashboard-nya di Safari (harus Safari, bukan Chrome/lainnya — hanya Safari yang bisa install PWA di iOS).
2. Tap ikon **Share** (kotak dengan panah ke atas) di bagian bawah.
3. Pilih **Add to Home Screen**, lalu tap **Add**.

Setelah diinstall, ikon Pulse muncul di home screen dan terbuka full-screen tanpa address bar browser, seperti aplikasi native. Login tetap harus dilakukan tiap kali sesi berakhir (default 8 jam), sama seperti versi web biasa.

> Catatan: PWA butuh domain/alamat yang konsisten untuk diinstall (idealnya juga HTTPS untuk fitur PWA yang lebih lengkap seperti service worker di beberapa browser). Akses lewat `http://` di jaringan lokal biasanya tetap bisa diinstall di Chrome Android, tapi kalau nanti pindah ke HTTPS, ikon yang sudah di-install akan tetap connect ke domain yang sama.

## Integrasi GenieACS (opsional)

Kalau Anda punya [GenieACS](https://genieacs.com/) untuk manajemen ONT/CPE lewat TR-069, Pulse bisa menariknya lewat **NBI (Northbound Interface)** GenieACS (default port `7557`).

Saat login, klik **"+ Genia ACS (opsional)"** di form, lalu isi:

- **ACS NBI URL** — misalnya `http://127.0.0.1:7557` kalau GenieACS satu server dengan Pulse, atau alamat lain kalau terpisah.
- **ACS User/Password** — kosongkan kalau NBI Anda tidak diproteksi Basic Auth (default GenieACS memang tanpa auth); isi kalau Anda taruh di belakang reverse proxy dengan Basic Auth.

Tab **"ONT/ACS"** akan menampilkan semua device dari ACS beserta:

- Status online/offline (dihitung dari `_lastInform`, ambang waktu diatur lewat `GENIEACS_ONLINE_THRESHOLD_SEC`)
- Serial number, merek, model
- Tipe PON (GPON/EPON) — dideteksi dari nama parameter yang mengandung "gpon"/"epon"
- Redaman / RX Power dan TX Power
- SSID 2.4G dan SSID 5G beserta status aktif/nonaktifnya (kalau parameter enable-nya terdeteksi)
- Username PPPoE yang dicocokkan dengan sesi PPPoE yang sedang aktif di MikroTik

**Tips supaya deteksi field lebih akurat:** karena penamaan parameter TR-069 beda-beda tiap merk ONT, Pulse mencoba beberapa pola path standar TR-069 lebih dulu. Kalau device Anda punya parameter yang sulit dideteksi otomatis, buat **Virtual Parameter** di GenieACS dengan nama umum berikut supaya langsung terbaca Pulse tanpa perlu ubah kode:

| Data | Nama Virtual Parameter yang dikenali |
|---|---|
| Redaman / RX Power | `redaman`, `attenuation`, atau `rxpower` |
| TX Power | `txpower` |
| SSID 2.4G | `ssid2g`, `ssid_2g`, atau `ssid24` |
| SSID 5G | `ssid5g` atau `ssid_5g` |
| Merek | `merek` atau `brand` |
| Tipe PON | `pontype`, `ponmode`, atau `ponstandard` |

**Catatan tentang nilai RX/TX Power (redaman):** nilai ini diambil apa adanya dari parameter device. Satuan dan skala nilai ini **berbeda-beda tergantung vendor ONT** (ada yang langsung dBm, ada yang perlu dibagi/dikali faktor tertentu) — Pulse tidak menebak-nebak konversinya, jadi silakan sesuaikan interpretasinya dengan datasheet ONT Anda, atau normalisasi lewat Virtual Parameter di atas kalau mau nilainya sudah dalam dBm siap pakai.

Kalau field ACS URL dikosongkan saat login, tab ONT/ACS akan menampilkan pesan bahwa ACS belum dikonfigurasi, dan bagian lain dashboard tetap berjalan normal.

### Mengubah SSID dari Pulse

Kolom **SSID 2.4G** dan **SSID 5G** di tabel ONT bisa diklik langsung untuk mengubah nama WiFi ONT tersebut. Prosesnya:

1. Klik nama SSID di tabel → muncul dialog isi nama SSID baru.
2. Konfirmasi perubahan.
3. Pulse mengirim task `setParameterValues` ke GenieACS dengan flag `connection_request`, yang membuat GenieACS langsung menghubungi ONT untuk menerapkan perubahan (bukan menunggu jadwal *periodic inform* berikutnya).

**Yang perlu diperhatikan:**
- Perubahan ini **langsung diterapkan ke perangkat pelanggan** — pastikan Anda yakin sebelum konfirmasi.
- Kalau ONT sedang offline / tidak merespons *connection request*, GenieACS biasanya tetap akan menerapkan task itu saat ONT berikutnya melakukan *inform* (tergantung konfigurasi ACS Anda) — Pulse tidak menunggu proses itu, jadi silakan cek lagi di tab ONT/ACS setelah beberapa saat untuk memastikan SSID benar-benar berubah.
- Kalau parameter SSID untuk device tersebut tidak berhasil dideteksi (lihat bagian Virtual Parameter di atas), Pulse akan menampilkan pesan error dan tidak mengirim perubahan apa pun.
- Fitur ubah data lain (password WiFi, dsb) belum tersedia di versi ini — beri tahu saya kalau perlu ditambahkan.

### Reboot ONT dari Pulse

Tombol **Reboot** ada di kolom Aksi tiap baris tabel ONT/ACS. Cara kerjanya sama seperti ubah SSID — mengirim task `reboot` ke GenieACS dengan `connection_request`.

**Perhatian:** ini akan **memutus koneksi internet pelanggan sementara** (biasanya 1-3 menit sampai ONT menyala dan konek kembali). Pulse menampilkan dialog konfirmasi sebelum mengirim perintah, tapi tetap pastikan Anda benar-benar yakin device yang dipilih sudah tepat sebelum konfirmasi.

## Notifikasi WhatsApp & Telegram

Tab **"05 · Notifikasi"** mengatur alarm otomatis yang jalan di **background server**, terus-menerus, terlepas dari ada tidaknya orang yang sedang login ke dashboard. Karena itu, bagian ini butuh kredensial MikroTik & ACS sendiri (terpisah dari form login), yang tersimpan di `data/settings.json` di server — **bukan** cuma di sesi browser.

> **Keamanan:** karena `data/settings.json` menyimpan password MikroTik, API key WA, dan bot token Telegram dalam bentuk plain text, pastikan folder `data/` tidak bisa diakses publik (sudah otomatis ter-exclude dari static file serving), dan batasi akses SSH/filesystem server ke orang yang tepercaya saja.

### Yang dipantau

1. **Ping ke target upstream/infra tetap** — misalnya IP gateway ISP, DNS publik (`google.com`, `8.8.8.8`), atau core router lain yang Anda daftarkan manual. Alarm terkirim kalau packet loss dari sekian ping ≥ ambang.
2. **Ping ke semua client PPPoE (otomatis)** — Pulse ambil daftar client PPPoE aktif langsung dari MikroTik tiap siklus cek (jadi otomatis ikut client yang connect/disconnect, tidak perlu didaftarkan manual satu-satu), lalu ping IP masing-masing.
   - Kalau cuma beberapa client yang bermasalah → alarm **per-client**, sebagai indikasi jalur/ONT client itu spesifik bermasalah.
   - Kalau **banyak client timeout bersamaan** (melewati ambang gabungan yang Anda atur) → Pulse mengenali ini sebagai kemungkinan **satu jalur/perangkat bersama yang bermasalah** (misal satu OLT, satu switch distribusi, satu uplink), dan mengirim **satu notifikasi gabungan** saja — notifikasi per-client individual disenyapkan sementara supaya grup WA/Telegram Anda tidak dibanjiri ratusan pesan sekaligus saat terjadi outage besar.
3. **Redaman SFP MikroTik naik** — memantau RX power di port SFP/SFP+ yang Anda daftarkan (misal uplink fiber ke ISP atau OLT). Alarm terkirim kalau RX power turun sampai ke/lewat ambang (makin negatif = makin buruk).
4. **Redaman ONT pelanggan naik** — memantau RX power semua ONT yang terdaftar di GenieACS (field yang sama dengan tab ONT/ACS). Alarm terkirim per-ONT kalau redamannya melewati ambang.

Semua alarm bersifat **stateful**: notifikasi cuma dikirim saat kondisi *berubah* dari normal → bermasalah (dan sebaliknya, ada notifikasi "sudah normal lagi" saat pulih), supaya tidak spam tiap siklus cek. Kalau masalahnya belum juga pulih, Pulse akan mengirim ulang notifikasi tiap sekian menit sesuai pengaturan "Ulangi alarm tiap (menit)" — isi 0 untuk cuma sekali per kejadian.

### Setup WhatsApp Gateway

Pulse **tidak terikat ke satu provider WA gateway tertentu** — Anda isi sendiri detail API-nya, jadi bisa dipakai dengan gateway apa pun (Fonnte, Wablas, WooWA, dsb) selama gateway itu punya endpoint HTTP untuk kirim pesan. Isi:

- **API URL** — endpoint kirim pesan dari provider Anda.
- **API Key/Token** — biasanya dikirim lewat header, defaultnya header `Authorization`.
- **Target** — nomor tujuan (`628xxxxxxxxxx`) **atau ID grup WhatsApp** (biasanya format `xxxxxxxxx-xxxxxxxxxx@g.us`, tergantung provider) — bukan cuma satu nomor pribadi, isi ID grup di sini untuk kirim ke grup.

Kalau format API gateway Anda beda dari default (misal nama field bukan `target`/`message`, atau butuh prefix `Bearer` di header, atau pakai form-urlencoded bukan JSON), buka **"+ Pengaturan lanjutan"** dan sesuaikan:

| Field | Fungsi |
|---|---|
| Nama Header Auth | Nama header HTTP untuk API key, default `Authorization` |
| Prefix Auth | Ditempel di depan API key, misal `Bearer ` (kalau providernya butuh) |
| Nama Field Target | Nama field JSON/form untuk nomor/ID grup tujuan, default `target` |
| Nama Field Pesan | Nama field JSON/form untuk isi pesan, default `message` |
| Content-Type | JSON atau Form (`x-www-form-urlencoded`), sesuaikan dengan yang diminta provider |

Cara mencari nilai yang tepat: buka dokumentasi API provider WA gateway Anda, cari contoh `curl`/request untuk kirim pesan, lalu samakan field-field di atas dengan apa yang ada di contoh tersebut. Pakai tombol **"Kirim Test WhatsApp"** untuk memastikan konfigurasinya benar sebelum disimpan.

### Setup Telegram

Lebih standar karena semua bot Telegram pakai format API yang sama:

1. Chat dengan **@BotFather** di Telegram, buat bot baru (`/newbot`), catat **Bot Token**-nya.
2. Untuk kirim ke grup: invite bot itu ke grup WhatsApp target terlebih dahulu.
   *(catatan: yang dimaksud di sini grup Telegram, bukan WhatsApp)*
3. Cari **Chat ID** grup itu — cara termudah: kirim pesan apa saja di grup, lalu buka `https://api.telegram.org/bot<TOKEN>/getUpdates` di browser, cari nilai `"chat":{"id":...}` di respons JSON-nya (untuk grup, angkanya negatif, misal `-1001234567890`).
4. Isi Bot Token dan Chat ID itu di form, aktifkan toggle, lalu tes dengan tombol **"Kirim Test Telegram"**.

### Ambang & interval

- **Interval cek** — seberapa sering Pulse menjalankan semua pengecekan di atas (default 60 detik). Untuk banyak target ping/SFP, jangan set terlalu kecil supaya tidak membebani router.
- **Ambang packet loss (ping)** — persentase, misal `50` berarti alarm kalau lebih dari separuh ping gagal.
- **Ping client PPPoE — performa** — karena men-ping semua client aktif tiap siklus, untuk jumlah client yang banyak (ratusan), pertimbangkan: naikkan interval cek (misal 120-300 detik), turunkan jumlah ping per client (2-3 sudah cukup untuk deteksi), dan jangan set ambang gabungan terlalu rendah supaya tidak salah kira gangguan kecil sebagai gangguan bersama.
- **Ambang redaman (SFP & ONT)** — dalam dBm, ingat semakin negatif = semakin buruk. Sesuaikan dengan datasheet perangkat Anda karena tiap perangkat beda-beda (lihat catatan satuan redaman di bagian GenieACS di atas).

## 1. Siapkan API di MikroTik

Login ke router (Winbox/terminal), lalu aktifkan service API:

```
/ip service
set api port=8728 disabled=no
;; atau untuk API-SSL:
set api-ssl port=8729 disabled=no certificate=your-cert
```

Port **bebas diganti** sesuai kebutuhan Anda (tinggal disesuaikan di `.env`, lihat langkah 3). Sebaiknya juga batasi `address` yang boleh mengakses API:

```
/ip service set api address=192.168.88.0/24
```

Buat user khusus untuk monitoring (bukan admin utama) dengan grup `read` bila memungkinkan, agar aplikasi ini tidak punya akses penuh ke router:

```
/user add name=monitor password=xxxxx group=read
```

> Catatan: grup `read` bisa membaca data tapi tidak bisa memutus sesi PPPoE. Jika ingin fitur "Putuskan" di tab PPPoE berfungsi, user perlu izin `write` pada `/ppp/active`.

## 2. Install dependencies

Pastikan Node.js versi 18+ terpasang, lalu di folder ini jalankan:

```bash
npm install
```

## 3. Konfigurasi

Salin `.env.example` menjadi `.env`:

```bash
cp .env.example .env
```

Isi sesuai kebutuhan Anda:

```
SERVER_PORT=4000
SESSION_SECRET=ganti-dengan-string-acak-panjang
MIKROTIK_HOST=192.168.88.1    # opsional, hanya default form login
MIKROTIK_API_PORT=8728       # opsional, hanya default form login
MIKROTIK_USE_SSL=false       # opsional, hanya default form login
MIKROTIK_TIMEOUT=10
```

Kredensial (user & password) MikroTik **tidak** diisi di `.env` — itu dimasukkan lewat form login di browser tiap kali membuka dashboard. `SESSION_SECRET` sebaiknya diisi string acak Anda sendiri agar sesi login tidak ter-reset tiap kali server di-restart.

## 4. Jalankan

```bash
npm start
```

Buka `http://localhost:4000` (atau host server tempat aplikasi ini dijalankan). Anda akan disambut halaman login — isi host router, username, password, port API (bebas custom), dan centang "Gunakan API-SSL" bila perlu.

## Akun Web & Router Tersimpan

Sejak versi ini, Pulse punya dua lapis login:

1. **Akun web** (tab **07 · Akun**) — akun untuk masuk ke dashboard Pulse itu sendiri. Disimpan di `data/users.json`, password di-hash (bukan plain text) pakai `scrypt`. Saat instalasi baru (belum ada akun), Pulse otomatis meminta Anda membuat akun admin pertama. Akun tambahan hanya bisa dibuat oleh yang sudah login. Tidak bisa menghapus satu-satunya akun yang tersisa (supaya tidak terkunci dari aplikasi sendiri).
2. **Router tersimpan** (tab **06 · Router**) — daftar router MikroTik (host, user, password, port, SSL, ACS opsional) yang tersimpan di `data/routers.json` supaya tidak perlu ketik ulang tiap login. **Password router disimpan plain text** di file ini (sama seperti `data/settings.json` yang sudah ada sebelumnya) — bukan dienkripsi — jadi perlakukan sama: jangan expose folder `data/` ke publik.

Tombol **"Ganti Router"** di header memutus koneksi MikroTik saat ini dan kembali ke layar pilih router, tanpa keluar dari akun web. Tombol **"Keluar"** logout penuh dari akun web (otomatis memutus koneksi MikroTik juga).

## Catatan keamanan

- Jalankan aplikasi ini di jaringan yang tepercaya, atau taruh di belakang reverse proxy dengan autentikasi (mis. Nginx + basic auth) jika diakses dari luar.
- Jangan expose port API MikroTik (8728/8729 atau port custom Anda) langsung ke internet publik — batasi lewat firewall/VPN.
- Kalau server monitoring ini diakses via internet, gunakan API-SSL (`MIKROTIK_USE_SSL=true`) agar kredensial tidak lewat dalam bentuk plain text.
- `data/users.json` menyimpan password akun web dalam bentuk hash (aman kalau bocor), tapi `data/routers.json` dan `data/settings.json` menyimpan password MikroTik/ACS **plain text** — pastikan folder `data/` tidak bisa diakses publik dan batasi akses filesystem/SSH server ke orang tepercaya saja.

## Struktur proyek

```
mikrotik-monitor/
├── server.js          # backend Express + koneksi RouterOS API + GenieACS proxy + monitor notifikasi
├── package.json
├── .env.example
├── data/
│   └── settings.json  # pengaturan notifikasi & monitor (dibuat otomatis, jangan dishare)
└── public/
    ├── index.html     # dashboard + form login
    ├── style.css
    ├── app.js         # polling API + render tabel & grafik + logika PWA + form notifikasi
    ├── manifest.json  # PWA manifest (nama, ikon, warna tema)
    ├── sw.js          # service worker (cache shell, bukan data API)
    └── icons/         # ikon untuk home screen Android/iOS
```

## Troubleshooting

- **Gagal login / "Gagal terhubung ke router"** → cek host, user, password, port yang diisi di form; pastikan `/ip service` untuk api (atau api-ssl) sudah aktif di router dan tidak diblok firewall.
- **Ter-logout sendiri setelah restart server** → isi `SESSION_SECRET` di `.env` dengan nilai tetap (bukan dikosongkan), karena secret acak dibuat ulang tiap server start.
- **Tab ONT/ACS kosong / "ACS belum dikonfigurasi"** → pastikan field "Genia ACS" diisi saat login. Login MikroTik tetap berhasil walau ACS gagal terhubung; error ACS baru muncul saat tab ONT/ACS dibuka.
- **RX/TX Power tidak masuk akal atau kosong** → path parameter TR-069 untuk sinyal optik berbeda-beda tiap merk ONT; kalau tidak ketemu otomatis oleh Pulse, cek langsung di GenieACS UI parameter mana yang dipakai perangkat Anda.
- **Notifikasi tidak terkirim** → cek dulu dengan tombol "Kirim Test" di tab Notifikasi. Kalau test gagal, periksa API URL/token/target-nya. Kalau test berhasil tapi alarm asli tidak pernah muncul, cek log terminal server (`npm start`) — semua error monitor dicetak di situ, termasuk kalau MikroTik/ACS untuk monitor gagal connect.
- **Alarm ping/SFP tidak pernah aktif** → pastikan field "Koneksi MikroTik untuk Monitor" di tab Notifikasi sudah diisi (ini terpisah dari form login dashboard) dan sudah di-Simpan.
- **Data interface/PPPoE kosong** → pastikan user API punya izin baca pada menu terkait (`/ppp`, `/interface`).
- **Grafik traffic datar** → pastikan interface yang dipilih memang sedang lewat trafik; MikroTik `monitor-traffic` butuh interface aktif untuk memberi angka non-nol.

## Peran akun & wilayah (baru)

- **Admin** — akses penuh. Akun lama tanpa field `role` otomatis dianggap admin.
- **Operator wilayah** — hanya melihat router yang `Wilayah`-nya cocok dengan wilayah akunnya, serta pelanggan/PPPoE di wilayah itu. Tab Interfaces, Traffic, ONT/ACS, Notifikasi, Router, dan daftar akun disembunyikan; server juga menolaknya (HTTP 403).
- Wilayah router diisi di tab **06 · Router**. Wilayah pelanggan diambil dari comment PPP secret (`Nama | Wilayah | 0812...`), dan kalau kosong memakai wilayah router.
- Overview punya pemilih (dropdown) router: **Semua router** atau satu router tertentu, untuk total online & offline gabungan. Router yang tidak terjangkau ditandai di bar.
- Atur role/wilayah akun di tab **07 · Akun** (tombol *Edit*; kosongkan wilayah = jadi admin).

## Menu baru: Pelanggan, Whatsapp, Pengaturan (baru)

- **Wilayah sekarang dipilih dari daftar** (Pengaturan › Wilayah), bukan diketik: di form Router, Tambah Akun, Edit Akun, dan Tambah Pelanggan. Wilayah yang sudah terlanjur dipakai router/akun otomatis diimpor ke daftar saat pertama kali jalan (`data/regions.json`). Mengganti nama wilayah ikut memperbarui router & akun.
- **WhatsApp & Telegram per wilayah**: tiap wilayah punya gateway WA (API URL/key/target) dan bot Telegram (token/chat ID) sendiri. Atur lewat Whatsapp › Devices atau Pengaturan › Wilayah (ada tombol tes). Dipakai oleh Broadcast.
- **Whatsapp › Broadcast** (kirim ke pelanggan satu wilayah, filter online/offline, jeda 1,5 dtk per pesan) dan **Template** (variabel `{nama} {username} {paket} {wilayah} {status}`). Telegram dikirim satu pesan ke grup wilayah.
- **Pelanggan**: Tambah Pelanggan (membuat PPP secret + comment `Nama | Wilayah | Telepon`), Semua Pelanggan (tab PPPoE), Anomali Login (gagal login dari log router, sesi ganda, caller-ID dipakai banyak user — khusus admin), Paket Internet (PPP profile: lihat/tambah/ubah rate-limit).
- **Pengaturan**: Notifikasi, Router, Wilayah, Manajemen Akun, Log aktivitas (`data/audit.json`, 1000 entri terakhir).
- **Edit akun** kini lewat dialog: username, password (opsional), email, telepon, peran, dan wilayah (centang).
- **Perbaikan**: "Ganti Router" tidak lagi membuat login ulang (sebelumnya menghancurkan seluruh sesi akun web).
- Alarm otomatis (ping/SFP/ONT) masih memakai pengaturan notifikasi global; belum dipecah per wilayah.

## Pembaruan: PPPoE kartu pelanggan, IP Pool, sesi persisten

- Tab **PPPoE** sekarang menampilkan **kartu pelanggan** (username, nama, paket, wilayah, telepon + tombol WA/Copy, IP, aktivitas) dengan tombol **Remote / Detail / Edit / Note**. Tombol **Sesi Aktif** membuka tabel lama (Putuskan, Tes Ping). Data tagihan/ODP/reseller tidak ada di MikroTik sehingga tidak ditampilkan.
- **Edit pelanggan**: nama, wilayah (dropdown), telepon, paket (dropdown dari PPP profile router), password PPPoE; opsional putuskan sesi supaya paket baru langsung berlaku. **Note** disimpan di `data/notes.json`.
- **Paket Internet**: IP Pool dibaca dari MikroTik (`/ip pool`) — muncul sebagai pilihan dan rentang IP-nya tampil di tabel.
- **Sesi login kini tersimpan di `data/sessions.json`** (dan secret di `data/session-secret.txt`), jadi restart server tidak lagi memaksa login ulang. Pastikan folder `data/` bisa ditulis oleh proses Node.
