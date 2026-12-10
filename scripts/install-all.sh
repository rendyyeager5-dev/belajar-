#!/usr/bin/env bash
# Pasang / perbarui semua service server sekaligus (urutan penting). Jalankan sebagai root:
#   bash scripts/install-all.sh [--no-landing] [--provisioner]
# Dashboard Pulse per tenant (mikrotik-monitor + portal-pelanggan) berjalan di Docker: lihat scripts/build-image.sh.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LANDING=1; PROV=""
for a in "$@"; do case "$a" in --no-landing) LANDING=0;; --provisioner) PROV="--provisioner";; *) echo "opsi tidak dikenal: $a" >&2; exit 2;; esac; done
echo "== 1/4 control plane";  bash "$ROOT/control-plane/install.sh" $PROV
echo "== 2/4 admin panel";    bash "$ROOT/admin-panel/install.sh"
echo "== 3/4 member area";    bash "$ROOT/member-area/install.sh"
if [ "$LANDING" = 1 ]; then echo "== 4/4 web penjualan"; bash "$ROOT/web-penjualan/install.sh"; fi
echo "Selesai. Pasang nginx + HTTPS: $ROOT/deploy/nginx-pulse.conf.example"
