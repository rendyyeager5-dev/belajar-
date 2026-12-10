#!/usr/bin/env bash
# Bangun image Docker dashboard Pulse (mikrotik-monitor + portal-pelanggan) dari folder pulse/.
#   bash scripts/build-image.sh
# Setelah itu container tenant yang sudah jalan masih memakai image LAMA sampai dibuat ulang:
#   docker rm -f pulse-<slug>   lalu jalankan lagi control-plane/provision.sh dengan argumen yang sama
#   (data dan .env tenant di /opt/pulse/<slug>/ tidak ditimpa oleh provision.sh).
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
command -v docker >/dev/null || { echo "docker tidak ditemukan" >&2; exit 1; }
cd "$ROOT"
docker build -f mikrotik-monitor/Dockerfile -t "${PULSE_IMAGE:-pulse:latest}" .
echo "OK image ${PULSE_IMAGE:-pulse:latest} siap."
