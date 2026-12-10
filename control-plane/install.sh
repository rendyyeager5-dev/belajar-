#!/usr/bin/env bash
# Pasang / perbarui Pulse Control Plane (+ provisioner bila diminta). Jalankan sebagai root:
#   bash /opt/pulse-app/control-plane/install.sh [--provisioner]
# Butuh Node.js 22+ (memakai node:sqlite). Data ada di control-plane/data (cloud.db + kunci lisensi).
set -euo pipefail
ROOT="${ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
UNIT_DIR="${UNIT_DIR:-/etc/systemd/system}"
ENVF="$ROOT/control-plane/cloud.env"
NODE="$(command -v node)" || { echo "node tidak ditemukan"; exit 1; }
[ "$("$NODE" -p 'process.versions.node.split(".")[0]')" -ge 22 ] || { echo "Butuh Node.js 22+ (node:sqlite)"; exit 1; }

if [ ! -f "$ENVF" ]; then
  cp "$ROOT/control-plane/cloud.env.example" "$ENVF"
  TOKEN="$(openssl rand -hex 24)"; WH="$(openssl rand -hex 24)"; SSO="$(openssl rand -hex 24)"
  sed -i "s|^CLOUD_ADMIN_TOKEN=.*|CLOUD_ADMIN_TOKEN=$TOKEN|; s|^PAYMENT_WEBHOOK_SECRET=.*|PAYMENT_WEBHOOK_SECRET=$WH|; s|^SSO_SECRET=.*|SSO_SECRET=$SSO|" "$ENVF"
  chmod 600 "$ENVF"
  echo "Dibuat $ENVF dengan CLOUD_ADMIN_TOKEN dan PAYMENT_WEBHOOK_SECRET acak. Lengkapi sisanya (WA/SMTP/BASE_DOMAIN) lalu jalankan ulang."
fi
mkdir -p "$ROOT/control-plane/data"; chmod 700 "$ROOT/control-plane/data"

sed "s|/usr/bin/node|$NODE|; s|/opt/pulse-app|$ROOT|g" "$ROOT/control-plane/pulse-cloud.service" > "$UNIT_DIR/pulse-cloud.service"
systemctl daemon-reload
systemctl enable pulse-cloud >/dev/null 2>&1 || true
systemctl restart pulse-cloud

if [ "${1:-}" = "--provisioner" ]; then
  PENV="$ROOT/control-plane/provisioner.env"
  [ -f "$PENV" ] || { cp "$ROOT/control-plane/provisioner.env.example" "$PENV"; chmod 600 "$PENV"; echo "Dibuat $PENV. Isi CLOUD_ADMIN_TOKEN (sama dengan cloud.env), LICENSE_URL, BASE_DOMAIN, lalu jalankan ulang dengan --provisioner."; exit 0; }
  sed "s|/usr/bin/node|$NODE|; s|/opt/pulse-app|$ROOT|g" "$ROOT/control-plane/pulse-provisioner.service" > "$UNIT_DIR/pulse-provisioner.service"
  systemctl daemon-reload; systemctl enable pulse-provisioner >/dev/null 2>&1 || true; systemctl restart pulse-provisioner
fi

PORT="$(grep -E '^CLOUD_PORT=' "$ENVF" | tail -1 | cut -d= -f2)"; PORT="${PORT:-5000}"
sleep 1
if curl -fs "http://127.0.0.1:$PORT/healthz" >/dev/null; then echo "OK  Control plane jalan di 127.0.0.1:$PORT"; else echo "GAGAL  cek: journalctl -u pulse-cloud -n 30 --no-pager"; exit 1; fi
