#!/bin/bash
# Perbarui container tenant ke image Pulse terbaru tanpa kehilangan data.
# Pemakaian:
#   bash scripts/update-tenants.sh                 # semua tenant
#   bash scripts/update-tenants.sh --slug ancaran  # satu tenant
# Data tenant di /opt/pulse/<slug>/data dicadangkan lebih dulu.
set -euo pipefail

REPO="${PULSE_REPO:-/opt/pulse-app}"
ROOT="${PULSE_ROOT:-/opt/pulse}"
IMAGE="${PULSE_IMAGE:-pulse:latest}"
BIND="${BIND_ADDR:-127.0.0.1}"
DB="$REPO/control-plane/data/cloud.db"
PROV="$REPO/control-plane/provision.sh"
TS=$(date +%Y%m%d-%H%M%S)
BK="/opt/pulse-backups/$TS-tenants"
ONLY=""
if [ "${1:-}" = "--slug" ]; then ONLY="${2:-}"; fi

[ -f "$DB" ] || { echo "cloud.db tidak ada: $DB" >&2; exit 1; }
[ -x "$PROV" ] || { echo "provision.sh tidak ada: $PROV" >&2; exit 1; }
docker image inspect "$IMAGE" >/dev/null 2>&1 || { echo "image $IMAGE belum ada" >&2; exit 1; }
mkdir -p "$BK"

rows=$(python3 - "$DB" "$ONLY" <<'PY'
import sqlite3,sys
db,only=sys.argv[1],sys.argv[2]
c=sqlite3.connect(db)
q="select slug,port,isolir_port,prov_url from tenants where status='active'"
if only:
    q+=" and slug=?"
rows=c.execute(q,((only,) if only else ())).fetchall()
for r in rows:
    print('\t'.join('' if v is None else str(v) for v in r))
PY
)
[ -n "$rows" ] || { echo "tidak ada tenant yang cocok" >&2; exit 1; }

fail=0
while IFS=$'\t' read -r SLUG PORT ISOLIR URL; do
  [ -n "$SLUG" ] || continue
  NAME="pulse-$SLUG"; DIR="$ROOT/$SLUG"; OLD="$NAME-old-$TS"
  ENVF="$DIR/.env"
  echo "=== $SLUG ($PORT/$ISOLIR) ==="
  if [ ! -f "$ENVF" ]; then echo "  ! .env tidak ada, dilewati"; fail=1; continue; fi
  TOKEN=$(grep -m1 '^LICENSE_TOKEN=' "$ENVF" | cut -d= -f2-)
  if [ -z "$TOKEN" ]; then echo "  ! token kosong, dilewati"; fail=1; continue; fi
  tar czf "$BK/$SLUG-data.tgz" -C "$DIR" data 2>/dev/null || echo "  ! backup data gagal (lanjut)"
  if ! docker inspect "$NAME" >/dev/null 2>&1; then
    echo "  container belum ada, provisioning baru"
    "$PROV" "$SLUG" "$PORT" "$ISOLIR" "$TOKEN" "$URL" || { fail=1; continue; }
  else
    docker stop "$NAME" >/dev/null
    docker rename "$NAME" "$OLD" >/dev/null
    if ! "$PROV" "$SLUG" "$PORT" "$ISOLIR" "$TOKEN" "$URL" >/tmp/prov-$SLUG.log 2>&1; then
      echo "  ! provisioning gagal, mengembalikan container lama"
      tail -5 /tmp/prov-$SLUG.log | sed 's/^/    /'
      docker rm -f "$NAME" >/dev/null 2>&1 || true
      docker rename "$OLD" "$NAME" >/dev/null
      docker start "$NAME" >/dev/null
      fail=1; continue
    fi
  fi
  ok=0
  for i in $(seq 1 30); do
    code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 "http://$BIND:$PORT/" || true)
    case "$code" in 200|302) ok=1; break;; esac
    sleep 1
  done
  if [ "$ok" = 1 ]; then
    echo "  ok (HTTP $code)"
    docker rm "$OLD" >/dev/null 2>&1 || true
  else
    echo "  ! tidak merespons, mengembalikan container lama"
    docker rm -f "$NAME" >/dev/null 2>&1 || true
    if docker inspect "$OLD" >/dev/null 2>&1; then
      docker rename "$OLD" "$NAME" >/dev/null; docker start "$NAME" >/dev/null
    fi
    fail=1
  fi
done <<< "$rows"

echo "Backup: $BK"
if [ "$fail" = 0 ]; then echo "Semua tenant berhasil diperbarui."; else echo "Ada tenant yang gagal/dilewati — periksa log di atas."; exit 1; fi
