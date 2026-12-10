#!/usr/bin/env bash
# Pasang / perbarui web penjualan. Jalankan sebagai root:  bash /opt/pulse-app/web-penjualan/install.sh
set -euo pipefail
ROOT="${ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
UNIT_DIR="${UNIT_DIR:-/etc/systemd/system}"
D="$ROOT/web-penjualan"
NODE="$(command -v node)" || { echo "node tidak ditemukan"; exit 1; }
[ -f "$D/.env" ] || { cp "$D/.env.example" "$D/.env"; echo "Dibuat $D/.env. Isi CLOUD_ADMIN_TOKEN, PUBLIC_URL, BANK_INFO / Midtrans, lalu jalankan ulang."; chmod 600 "$D/.env"; chown www-data "$D/.env" 2>/dev/null || true; exit 0; }
( cd "$D" && npm install --omit=dev )
chown -R www-data "$D" 2>/dev/null || true
sed "s|/usr/bin/node|$NODE|; s|/opt/pulse-app|$ROOT|g" "$D/pulse-landing.service" > "$UNIT_DIR/pulse-landing.service"
systemctl daemon-reload; systemctl enable pulse-landing >/dev/null 2>&1 || true; systemctl restart pulse-landing
PORT="$(grep -E '^LANDING_PORT=' "$D/.env" | tail -1 | cut -d= -f2)"; PORT="${PORT:-3000}"
sleep 1
if curl -fs "http://127.0.0.1:$PORT/api/plans" >/dev/null; then echo "OK  Web penjualan jalan di 127.0.0.1:$PORT"; else echo "GAGAL  cek: journalctl -u pulse-landing -n 30 --no-pager"; exit 1; fi
