# Pulse Admin Web

> **Catatan penyatuan (Pulse 4.15.0):** dokumen ini berasal dari paket terpisah. Folder sekarang `pulse/` dengan 6 bagian (lihat `README.md` di folder induk). Path server baru: `/opt/pulse-app/<bagian>/`, file `.env` ada di dalam folder bagian masing-masing, dan pemasangan memakai `scripts/install-all.sh`. Bila langkah "Pasang" di bawah masih menyebut path lama (`/opt/pulse-cloud`, `cp -r member-web ...`), ikuti `README.md` induk.\n
Panel admin terpisah dengan login username + password. Tanpa npm install.
Memakai `admin-panel/panel.html` yang sama. Token `CLOUD_ADMIN_TOKEN` tetap di server dan tidak dikirim ke browser.

## Pasang (Ubuntu)
    cp -r admin-web /opt/pulse-cloud/admin-web
    cd /opt/pulse-cloud
    cp admin-web/admin-web.env.example admin-web.env
    nano admin-web.env            # isi ADMIN_PASS (min 8 karakter)
    chmod 600 admin-web.env
    cp admin-web/pulse-admin-web.service /etc/systemd/system/
    systemctl daemon-reload && systemctl enable --now pulse-admin-web

Admin web mendengarkan di `127.0.0.1:4050` (bawaan) dan **tidak** membuka port di firewall. Buka lewat nginx + HTTPS (lihat bawah). Sementara belum ada domain: `ssh -L 4050:127.0.0.1:4050 user@IP-SERVER`, lalu buka `http://localhost:4050`.

## Opsi
- `SHOW_NOTIFICATIONS=true` menampilkan tab Notifikasi (bawaan disembunyikan).
- `ADMIN_TRUST_PROXY=true` bila di belakang nginx (cookie jadi `Secure`).
- `ADMIN_BIND` bawaan `127.0.0.1`. Mengubahnya ke `0.0.0.0` membuka login lewat HTTP polos (akan ada peringatan di log), jangan dipakai kecuali sementara.
- Sesi disimpan ke `sessions.json` (hanya hash id sesi, mode 0600; folder bisa diubah dengan `ADMIN_DATA_DIR`) sehingga restart service tidak memaksa login ulang.
- Tombol **Atur sandi / Reset sandi** per pelanggan (tab Pelanggan) mengatur kata sandi login Member Area pelanggan.
- Login salah 5x dari satu IP terkunci 15 menit. Sesi berlaku 12 jam (`ADMIN_SESSION_HOURS`).

## Nginx (bila sudah punya domain)
    server {
      listen 443 ssl; server_name admin.domainanda.com;
      # ssl_certificate ... (certbot)
      location / {
        proxy_pass http://127.0.0.1:4050;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto https;
      }
    }
Lalu `ADMIN_TRUST_PROXY=true` dan `ADMIN_BIND=127.0.0.1` (sudah bawaan). Contoh lengkap semua domain: `../deploy/nginx-pulse.conf.example`.

## Login dengan Google (opsional)
Halaman login punya dua pilihan: username + password, atau tombol **Masuk dengan Google**. Google hanya aktif bila `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_ALLOWED_EMAILS`, dan `ADMIN_PUBLIC_URL` terisi di `admin-web.env`.
1. Google Cloud Console → APIs & Services → Credentials → Create credentials → OAuth client ID → Web application.
2. Authorized redirect URI: `https://admin.domainmu.id/auth/google/callback` (Google menolak alamat IP polos; harus domain HTTPS, atau `http://localhost:4050/...` lewat SSH tunnel).
3. Isi env, lalu `systemctl restart pulse-admin-web`.

Keamanan: hanya email di `GOOGLE_ALLOWED_EMAILS` yang diterima (email harus terverifikasi oleh Google); memakai `state` + PKCE; salah 5x terkunci 15 menit per IP; sesi sama seperti login password. Menghapus semua variabel Google mematikan tombolnya.
