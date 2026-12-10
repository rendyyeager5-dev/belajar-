# GenieACS untuk Pulse

## Pasang
    sudo bash install-genieacs.sh
Skrip memasang Node 20, MongoDB 7, GenieACS, 4 service systemd, lalu mencetak
URL / username / password / connection request yang diisi di modem.
Perlu CPU dengan AVX (cek `grep avx /proc/cpuinfo`). Di VM pilih CPU type "host".

Hubungkan ke Pulse: di `.env` Pulse isi `GENIEACS_NBI_URL=http://127.0.0.1:7557`
(NBI sengaja hanya localhost; kalau Pulse di server lain, ubah GENIEACS_NBI_INTERFACE).

## Modem tidak muncul / tidak konek ke GenieACS

Periksa berurutan, dari yang paling sering:

1. **Jaringan ke port 7547 tidak sampai**
   Dari jaringan pelanggan: `curl -v http://IP-ACS:7547`. Harus ada respons (kosong/401 itu normal).
   Penyebab umum: firewall server (ufw/iptables), NAT/routing MikroTik, ACS di IP VPN/lokal (mis. 172.20.1.251, IP VPN Pulse)
   yang tidak bisa dijangkau dari VLAN/PPPoE pelanggan.
2. **Service mati** - `systemctl status genieacs-cwmp mongod` dan `tail -f /var/log/genieacs/genieacs-cwmp-access.log`.
   Kalau modem datang tapi tidak ada baris di log, masalahnya di jaringan (butir 1).
3. **Username/password salah (401 terus)**
   Isi modem harus sama dengan `cwmp.auth` (Admin > Config). Cek log: banyak `401` berulang = kredensial tidak cocok.
   Beberapa modem menolak password dengan karakter khusus; pakai huruf+angka saja.
4. **URL salah format** - harus `http://IP:7547` (bukan https, tanpa path). Modem tertentu butuh `http://IP:7547/` atau
   tidak menerima IP privat bila ada validasi; coba dengan hostname.
5. **TR-069 tidak aktif di modem** - menu TR-069/Remote Management/ACS harus Enable. Banyak ONT ISP
   mengunci menu ini; harus lewat akun admin/superadmin atau OLT (OMCI) yang mendorong URL ACS.
6. **Periodic Inform mati / terlalu lama** - set Inform Interval 300-600 detik. Setelah ganti setelan, reboot modem.
7. **Modem terkunci ke ACS operator lain** - provisioning dari OLT/ISP bisa menimpa URL ACS setiap boot.
   Matikan dari OLT atau minta profil ONT diganti.
8. **Waktu/NTP modem salah** - sebagian modem gagal bila jam jauh melenceng. Aktifkan NTP.
9. **Muncul di ACS tapi "offline" / tidak bisa Remote** - itu connection request gagal, bukan inform:
   - Modem di belakang CGNAT/PPPoE tanpa IP publik/routing dari ACS -> ACS tidak bisa menghubungi balik di port 7547 modem.
   - Connection Request Username/Password di modem tidak sama dengan yang di-provision (skrip memasangnya otomatis saat BOOTSTRAP/BOOT).
   - Solusi: pakai ICE/STUN (di Admin > Config `cwmp.*`/STUN modem) atau pastikan rute ACS -> IP modem ada.
10. **Inform sukses tapi data kosong** - modem memakai root `Device.` (TR-181) vs `InternetGatewayDevice.` (TR-098);
    di Pulse pastikan parameter yang dibaca mendukung keduanya.

Perintah bantu:
    journalctl -u genieacs-cwmp -f
    tcpdump -ni any port 7547      # lihat apakah modem benar-benar mengirim Inform
