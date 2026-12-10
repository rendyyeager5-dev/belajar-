#!/usr/bin/env bash
# Pasang / perbarui Pulse Member Area. Jalankan sebagai root, dari mana saja:
#   bash /opt/pulse-app/member-area/install.sh
set -euo pipefail
ROOT="${ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"   # folder pulse/ (induk member-area)
UNIT_DIR="${UNIT_DIR:-/etc/systemd/system}"
ENVF="$ROOT/member-area/member-web.env"

[ -f "$ROOT/control-plane/server.js" ] || { echo "Tidak menemukan $ROOT/control-plane/server.js"; exit 1; }
NODE="$(command -v node)" || { echo "node tidak ditemukan"; exit 1; }

if [ ! -f "$ENVF" ]; then
  cp "$ROOT/member-area/member-web.env.example" "$ENVF"
  chmod 600 "$ENVF"
  echo "Dibuat $ENVF. Isi WA_CS dan BANK_INFO di sana, lalu jalankan ulang skrip ini."
fi

sed "s|/usr/bin/node|$NODE|; s|/opt/pulse-app|$ROOT|g" "$ROOT/member-area/pulse-member-web.service" > "$UNIT_DIR/pulse-member-web.service"
systemctl daemon-reload
systemctl enable pulse-member-web >/dev/null 2>&1 || true
systemctl restart pulse-member-web

PORT="$(grep -E '^MEMBER_PORT=' "$ENVF" | tail -1 | cut -d= -f2)"; PORT="${PORT:-4060}"
BINDV="$(grep -E '^MEMBER_BIND=' "$ENVF" | tail -1 | cut -d= -f2)"; BINDV="${BINDV:-127.0.0.1}"
# Port dibuka di firewall HANYA bila sengaja di-bind ke luar (tanpa HTTPS). Bawaannya 127.0.0.1 + nginx.
if [ "$BINDV" != "127.0.0.1" ] && command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q "Status: active"; then ufw allow "$PORT/tcp" >/dev/null; echo "PERINGATAN: port $PORT dibuka ke publik tanpa HTTPS. Sebaiknya pakai nginx + HTTPS."; fi

sleep 1
if curl -fs "http://127.0.0.1:$PORT/healthz" >/dev/null; then echo "OK  Member area jalan di port $PORT"; else echo "GAGAL  cek: journalctl -u pulse-member-web -n 30 --no-pager"; exit 1; fi
echo "Member Area jalan di 127.0.0.1:$PORT. Pasang nginx + HTTPS (deploy/nginx-pulse.conf.example), lalu buka https://member.domainanda.id"
echo "Pelanggan masuk dengan email + kata sandi akun mereka."
