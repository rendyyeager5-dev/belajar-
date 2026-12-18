#!/bin/bash
# Sinkronkan kode panel dari /opt/pulse-app/mikrotik-monitor ke semua container tenant.
# Data tenant (/app/data), .env, license-pub.pem, node_modules, package*.json, dan file cadangan tidak disentuh.
# by pulse app
set -euo pipefail
SRC=/opt/pulse-app/mikrotik-monitor
cd "$SRC"
mapfile -t FILES < <(find . \
  \( -path ./node_modules -o -path ./data -o -path ./acs \) -prune -o \
  -type f \( -name '*.js' -o -name '*.css' -o -name '*.html' -o -name '*.json' -o -name '*.png' -o -name '*.svg' -o -name '*.ico' -o -name '*.webmanifest' \) \
  ! -name '*.bak-*' ! -name 'package.json' ! -name 'package-lock.json' ! -name 'host-agent*' -print \
  | sed 's#^\./##')
echo "file yang disinkronkan: ${#FILES[@]}"
# pastikan file sumber world-readable supaya hasil docker cp terbaca user node di container
for f in "${FILES[@]}"; do chmod 644 "$SRC/$f"; done
find "$SRC/public" -type d -exec chmod 755 {} +
for c in $(docker ps -a --format '{{.Names}}' | grep '^pulse-'); do
  for f in "${FILES[@]}"; do
    docker cp "$SRC/$f" "$c:/app/$f" >/dev/null
  done
  docker exec -u 0 "$c" sh -c 'find /app -maxdepth 4 -not -path "/app/data*" -not -path "/app/node_modules*" -type f \( -name "*.js" -o -name "*.css" -o -name "*.html" -o -name "*.json" -o -name "*.png" -o -name "*.svg" -o -name "*.ico" -o -name "*.webmanifest" \) -not -name "package.json" -not -name "package-lock.json" -exec chmod 644 {} +; chown node:node /app/*.js; chown -R node:node /app/public; chmod 640 /app/.env 2>/dev/null || true; chown root:root /app/.env 2>/dev/null || true'
  docker restart "$c" >/dev/null
  printf '%s tersinkron (%d file)\n' "$c" "${#FILES[@]}"
done
