#!/usr/bin/env bash
# Backup harian Pulse SaaS: database cloud (snapshot konsisten), kunci lisensi, dan data semua tenant.
# Pakai: control-plane/backup.sh [folder-tujuan]   (bawaan: /var/backups/pulse). Jadwalkan lewat cron, mis.:
#   15 3 * * * /opt/pulse-app/control-plane/backup.sh >> /var/log/pulse-backup.log 2>&1
# Env: CLOUD_DATA_DIR (bawaan ./data di folder control-plane), TENANT_ROOT (bawaan /opt/pulse), KEEP_DAYS (bawaan 14)
set -euo pipefail
DEST="${1:-/var/backups/pulse}"; KEEP="${KEEP_DAYS:-14}"; ROOT="${TENANT_ROOT:-/opt/pulse}"
HERE="$(cd "$(dirname "$0")" && pwd)"; DATA="${CLOUD_DATA_DIR:-$HERE/data}"
STAMP="$(date +%Y%m%d-%H%M%S)"; TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
umask 077; mkdir -p "$DEST" "$TMP/cloud"
# snapshot SQLite yang aman walau server sedang menulis
CLOUD_DB="$DATA/cloud.db" OUT="$TMP/cloud/cloud.db" node -e "
const {DatabaseSync}=require('node:sqlite');const d=new DatabaseSync(process.env.CLOUD_DB);d.exec(\"VACUUM INTO '\"+process.env.OUT.replace(/'/g,\"''\")+\"'\");d.close();"
cp -p "$DATA"/license-priv.pem "$DATA"/license-pub.pem "$TMP/cloud/" 2>/dev/null || echo "peringatan: kunci lisensi tidak ditemukan di $DATA"
[ -d "$ROOT" ] && tar -C "$ROOT" --exclude='*/node_modules' -cf "$TMP/tenants.tar" . || true
tar -C "$TMP" -czf "$DEST/pulse-$STAMP.tar.gz" .
find "$DEST" -name 'pulse-*.tar.gz' -mtime +"$KEEP" -delete
echo "[backup] OK $DEST/pulse-$STAMP.tar.gz ($(du -h "$DEST/pulse-$STAMP.tar.gz" | cut -f1)). SALIN keluar server (mis. rclone/scp): arsip ini berisi kunci RAHASIA."
