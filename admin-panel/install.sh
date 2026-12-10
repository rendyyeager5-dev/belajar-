#!/usr/bin/env bash
# Pasang / perbarui Pulse Admin Panel. Jalankan sebagai root, dari mana saja:
#   bash /opt/pulse-app/admin-panel/install.sh
set -euo pipefail
ROOT="${ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"   # folder pulse/ (induk admin-panel)
UNIT_DIR="${UNIT_DIR:-/etc/systemd/system}"
ENVF="$ROOT/admin-panel/admin-web.env"

[ -f "$ROOT/control-plane/server.js" ] || { echo "Tidak menemukan $ROOT/control-plane/server.js"; exit 1; }
[ -f "$ROOT/control-plane/cloud.env" ] || { echo "cloud.env belum ada di $ROOT/control-plane (jalankan control-plane/install.sh dulu)"; exit 1; }
NODE="$(command -v node)" || { echo "node tidak ditemukan"; exit 1; }

NEWPASS=""
if [ ! -f "$ENVF" ]; then
  NEWPASS="$(openssl rand -base64 12 | tr -d '/+=' | cut -c1-12)"
  cat > "$ENVF" <<EOT
ADMIN_USER=admin
ADMIN_PASS=$NEWPASS
ADMIN_PORT=4050
ADMIN_BIND=127.0.0.1
ADMIN_TRUST_PROXY=true
EOT
  chmod 600 "$ENVF"
fi

sed "s|/usr/bin/node|$NODE|; s|/opt/pulse-app|$ROOT|g" "$ROOT/admin-panel/pulse-admin-web.service" > "$UNIT_DIR/pulse-admin-web.service"
systemctl daemon-reload
systemctl enable pulse-admin-web >/dev/null 2>&1 || true
systemctl restart pulse-admin-web

PORT="$(grep -E '^ADMIN_PORT=' "$ENVF" | tail -1 | cut -d= -f2)"; PORT="${PORT:-4050}"
BINDV="$(grep -E '^ADMIN_BIND=' "$ENVF" | tail -1 | cut -d= -f2)"; BINDV="${BINDV:-127.0.0.1}"
# Port dibuka di firewall HANYA bila sengaja di-bind ke luar. Bawaannya 127.0.0.1 + nginx HTTPS.
if [ "$BINDV" != "127.0.0.1" ] && command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q "Status: active"; then ufw allow "$PORT/tcp" >/dev/null; echo "PERINGATAN: port $PORT dibuka ke publik tanpa HTTPS."; fi

sleep 1
if curl -fs "http://127.0.0.1:$PORT/healthz" >/dev/null; then echo "OK  Admin web jalan di port $PORT"; else echo "GAGAL  cek: journalctl -u pulse-admin-web -n 30 --no-pager"; exit 1; fi
if [ -n "$NEWPASS" ]; then
  echo
  echo "Login pertama (catat sekarang):"
  echo "  username : admin"
  echo "  password : $NEWPASS"
  echo "Ubah kapan saja di $ENVF lalu: systemctl restart pulse-admin-web"
fi
echo "Admin web jalan di 127.0.0.1:$PORT. Pasang nginx + HTTPS (deploy/nginx-pulse.conf.example di folder pulse/), lalu buka https://admin.domainanda.id"
echo "Sementara belum ada HTTPS: ssh -L $PORT:127.0.0.1:$PORT user@IP-SERVER lalu buka http://localhost:$PORT"
