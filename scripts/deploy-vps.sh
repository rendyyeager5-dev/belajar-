#!/bin/bash
# Deploy Pulse dari GitHub ke VPS.
# Pemakaian: bash scripts/deploy-vps.sh
# Aman untuk data: folder data/ tidak di-commit dan tidak ditimpa.
set -euo pipefail

REPO="${PULSE_REPO:-/opt/pulse-app}"
BRANCH="${PULSE_BRANCH:-master}"
cd "$REPO"

TS=$(date +%Y%m%d-%H%M%S)
BK="/opt/pulse-backups/$TS-deploy"
mkdir -p "$BK"
for d in "$REPO/mikrotik-monitor/data" "$REPO/control-plane/data"; do
  [ -d "$d" ] && tar czf "$BK/$(basename "$(dirname "$d")")-data.tgz" -C "$(dirname "$d")" "$(basename "$d")"
done
echo "Backup data: $BK"

OLD=$(git rev-parse HEAD)
git fetch origin "$BRANCH"
git pull --ff-only origin "$BRANCH"
NEW=$(git rev-parse HEAD)
echo "Update: $OLD -> $NEW"

if [ "$OLD" != "$NEW" ]; then
  for app in mikrotik-monitor control-plane admin-panel member-area web-penjualan portal-pelanggan; do
    if [ -f "$app/package.json" ] && git diff --name-only "$OLD" "$NEW" -- "$app/package.json" "$app/package-lock.json" | grep -q .; then
      echo "npm install di $app"
      (cd "$app" && npm install --omit=dev --no-audit --no-fund)
    fi
  done
fi

systemctl restart pulse-monitor pulse-cloud pulse-admin-web pulse-landing pulse-member-web
sleep 2
for s in pulse-monitor pulse-cloud pulse-admin-web pulse-landing pulse-member-web; do
  printf '%-20s %s\n' "$s" "$(systemctl is-active "$s" 2>/dev/null || echo tidak-ada)"
done

echo "Selesai. Untuk container tenant, jalankan pembaruan tenant terpisah"
echo "(rebuild image + provision ulang) agar perubahan kode ikut terbawa."
