#!/usr/bin/env bash
# Instalasi GenieACS (TR-069) di Ubuntu 22.04 / Debian 12. Jalankan sebagai root:
#   sudo bash install-genieacs.sh
# Opsional: ACS_USER=billing ACS_PASS=xxx CR_USER=billing CR_PASS=yyy sudo -E bash install-genieacs.sh
set -euo pipefail
[ "$(id -u)" -eq 0 ] || { echo "Jalankan sebagai root (sudo)."; exit 1; }

rand() { head -c 32 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c 16; }
ACS_USER="${ACS_USER:-acsuser}";  ACS_PASS="${ACS_PASS:-$(rand)}"      # login perangkat -> ACS (cwmp.auth)
CR_USER="${CR_USER:-acsconn}";    CR_PASS="${CR_PASS:-$(rand)}"        # connection request: ACS -> perangkat
JWT_SECRET="$(head -c 48 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c 48)"
SERVER_IP="${SERVER_IP:-$(hostname -I | awk '{print $1}')}"

# MongoDB 7 butuh CPU dengan AVX. Cek dulu supaya tidak gagal di tengah jalan.
if ! grep -q avx /proc/cpuinfo; then
  echo "CPU server tidak mendukung AVX -> MongoDB 7 tidak bisa jalan. Pakai MongoDB 4.4 atau ganti VM/CPU type (host)."; exit 1
fi

echo "==> Paket dasar"
apt-get update -y
apt-get install -y curl gnupg ca-certificates lsb-release

echo "==> Node.js 20"
if ! command -v node >/dev/null || [ "$(node -v | cut -d. -f1 | tr -d v)" -lt 18 ]; then
  curl -fsSL https://deb.nodesource.com/setup_20.x | bash -
  apt-get install -y nodejs
fi

echo "==> MongoDB 7.0"
if ! command -v mongod >/dev/null; then
  . /etc/os-release
  CODENAME="$VERSION_CODENAME"; DIST="$ID"
  [ "$DIST" = "debian" ] && CODENAME="bookworm"
  curl -fsSL https://www.mongodb.org/static/pgp/server-7.0.asc | gpg --dearmor -o /usr/share/keyrings/mongodb-server-7.0.gpg
  if [ "$DIST" = "ubuntu" ]; then
    echo "deb [signed-by=/usr/share/keyrings/mongodb-server-7.0.gpg] https://repo.mongodb.org/apt/ubuntu ${CODENAME}/mongodb-org/7.0 multiverse" > /etc/apt/sources.list.d/mongodb-org-7.0.list
  else
    echo "deb [signed-by=/usr/share/keyrings/mongodb-server-7.0.gpg] https://repo.mongodb.org/apt/debian ${CODENAME}/mongodb-org/7.0 main" > /etc/apt/sources.list.d/mongodb-org-7.0.list
  fi
  apt-get update -y && apt-get install -y mongodb-org
fi
systemctl enable --now mongod

echo "==> GenieACS"
npm install -g genieacs@1.2.13
id genieacs >/dev/null 2>&1 || useradd --system --no-create-home --user-group genieacs
mkdir -p /opt/genieacs/ext /var/log/genieacs
chown -R genieacs:genieacs /opt/genieacs /var/log/genieacs

# NBI (7557) hanya localhost; buka hanya bila Pulse berada di server lain.
cat > /opt/genieacs/genieacs.env <<ENV
GENIEACS_CWMP_ACCESS_LOG_FILE=/var/log/genieacs/genieacs-cwmp-access.log
GENIEACS_NBI_ACCESS_LOG_FILE=/var/log/genieacs/genieacs-nbi-access.log
GENIEACS_FS_ACCESS_LOG_FILE=/var/log/genieacs/genieacs-fs-access.log
GENIEACS_UI_ACCESS_LOG_FILE=/var/log/genieacs/genieacs-ui-access.log
GENIEACS_DEBUG_FILE=/var/log/genieacs/genieacs-debug.yaml
GENIEACS_EXT_DIR=/opt/genieacs/ext
GENIEACS_UI_JWT_SECRET=${JWT_SECRET}
GENIEACS_NBI_INTERFACE=127.0.0.1
ENV
chown genieacs:genieacs /opt/genieacs/genieacs.env && chmod 600 /opt/genieacs/genieacs.env

mkunit() { # nama, binary, deskripsi
cat > "/etc/systemd/system/genieacs-$1.service" <<UNIT
[Unit]
Description=GenieACS $3
After=network.target mongod.service
[Service]
User=genieacs
EnvironmentFile=/opt/genieacs/genieacs.env
ExecStart=$(command -v genieacs-$1)
Restart=always
[Install]
WantedBy=multi-user.target
UNIT
}
mkunit cwmp cwmp "CWMP (TR-069, port 7547)"
mkunit nbi nbi "NBI API (port 7557)"
mkunit fs fs "File Server (port 7567)"
mkunit ui ui "Web UI (port 3000)"
systemctl daemon-reload
systemctl enable --now genieacs-cwmp genieacs-nbi genieacs-fs genieacs-ui

echo "==> Autentikasi perangkat (cwmp.auth) + provision connection request"
sleep 5
mongosh --quiet genieacs --eval "
db.config.updateOne({_id:'cwmp.auth'},{\$set:{value:'AUTH(\"${ACS_USER}\",\"${ACS_PASS}\")'}},{upsert:true});
db.provisions.updateOne({_id:'default-conn-req'},{\$set:{script:
'const u=\"${CR_USER}\"; const p=\"${CR_PASS}\";\n'+
'declare(\"InternetGatewayDevice.ManagementServer.ConnectionRequestUsername\",{value:1},{value:u});\n'+
'declare(\"InternetGatewayDevice.ManagementServer.ConnectionRequestPassword\",{value:1},{value:p});\n'+
'declare(\"Device.ManagementServer.ConnectionRequestUsername\",{value:1},{value:u});\n'+
'declare(\"Device.ManagementServer.ConnectionRequestPassword\",{value:1},{value:p});'}},{upsert:true});
db.presets.updateOne({_id:'default-conn-req'},{\$set:{weight:0,channel:'default',events:{'0 BOOTSTRAP':true,'1 BOOT':true},precondition:'',configurations:[{type:'provision',name:'default-conn-req',args:null}]}},{upsert:true});
"

cat <<INFO

================ SELESAI ================
Info Konfigurasi ACS (isi di router/ONT pelanggan):
  URL                            : http://${SERVER_IP}:7547
  Username                       : ${ACS_USER}
  Password                       : ${ACS_PASS}
  Connection Request Username    : ${CR_USER}
  Connection Request Password    : ${CR_PASS}

Web UI GenieACS : http://${SERVER_IP}:3000   (buat user admin saat pertama dibuka)
NBI (untuk Pulse): http://127.0.0.1:7557     -> GENIEACS_NBI_URL di .env Pulse
Buka firewall   : 7547/tcp dari jaringan pelanggan, 3000/tcp hanya dari IP admin.
Simpan password di atas, tidak ditampilkan lagi.
INFO
