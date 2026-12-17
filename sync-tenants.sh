#!/bin/bash
# Sinkronkan kode panel dari /opt/pulse-app/mikrotik-monitor ke semua container tenant.
# by pulse app
set -euo pipefail
SRC=/opt/pulse-app/mikrotik-monitor
FILES=(server.js vpn.js portforward.js public/index.html public/js/core/app.js public/js/core/mobile.js public/js/pengaturan/modules.js public/js/jaringan/portforward.js public/css/panel.css public/sw.js)
for c in $(docker ps --format '{{.Names}}' | grep '^pulse-'); do
  for f in "${FILES[@]}"; do
    docker cp "$SRC/$f" "$c:/app/$f" >/dev/null
  done
  docker restart "$c" >/dev/null
  printf '%s tersinkron\n' "$c"
done
