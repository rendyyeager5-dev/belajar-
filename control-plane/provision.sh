#!/usr/bin/env bash
# Provisioning satu instance Pulse per tenant (Docker).
# Pakai: control-plane/provision.sh <slug> <port> <port-isolir> <token-tenant> <url-lisensi>
# Contoh: control-plane/provision.sh isp-maju 4101 8101 pls_xxx https://cloud.domain.id/license
#
# Opsional (env): PULSE_IMAGE=pulse:latest  PULSE_ROOT=/opt/pulse  BIND_ADDR=127.0.0.1
# Instance hanya dibuka di BIND_ADDR (bawaan localhost) — pasang reverse proxy (nginx/caddy + HTTPS) di depannya.
set -euo pipefail

if [ "$#" -ne 5 ]; then
  echo "Pakai: $0 <slug> <port> <port-isolir> <token-tenant> <url-lisensi>" >&2
  exit 2
fi
SLUG="$1"; PORT="$2"; ISOLIR_PORT="$3"; TOKEN="$4"; LICENSE_URL="$5"

[[ "$SLUG" =~ ^[a-z0-9][a-z0-9-]{1,30}$ ]] || { echo "slug tidak valid (a-z, 0-9, '-', 2-31 karakter)" >&2; exit 2; }
[[ "$PORT" =~ ^[0-9]+$ && "$PORT" -ge 1024 && "$PORT" -le 65535 ]] || { echo "port tidak valid (1024-65535)" >&2; exit 2; }
[[ "$ISOLIR_PORT" =~ ^[0-9]+$ && "$ISOLIR_PORT" -ge 1024 && "$ISOLIR_PORT" -le 65535 ]] || { echo "port-isolir tidak valid (1024-65535)" >&2; exit 2; }
[ "$PORT" != "$ISOLIR_PORT" ] || { echo "port dan port-isolir tidak boleh sama" >&2; exit 2; }
[[ "$TOKEN" =~ ^pls_[0-9a-f]{48}$ ]] || { echo "token tenant tidak valid" >&2; exit 2; }
[[ "$LICENSE_URL" =~ ^https?://[^[:space:]]+$ ]] || { echo "url-lisensi tidak valid" >&2; exit 2; }
command -v docker >/dev/null || { echo "docker tidak ditemukan" >&2; exit 1; }

IMAGE="${PULSE_IMAGE:-pulse:latest}"
ROOT="${PULSE_ROOT:-/opt/pulse}"
BIND="${BIND_ADDR:-127.0.0.1}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PUB="$HERE/data/license-pub.pem"
[ -f "$PUB" ] || { echo "kunci publik tidak ada: $PUB (jalankan control plane sekali dulu)" >&2; exit 1; }

NAME="pulse-$SLUG"
DIR="$ROOT/$SLUG"
if docker inspect "$NAME" >/dev/null 2>&1; then echo "container $NAME sudah ada. Hapus dulu: docker rm -f $NAME" >&2; exit 1; fi

umask 077
mkdir -p "$DIR/data"
cp "$PUB" "$DIR/license-pub.pem"
chmod 644 "$DIR/license-pub.pem"
# container berjalan sebagai user 'node' (uid 1000)
chown -R 1000:1000 "$DIR/data" 2>/dev/null || true

if [ ! -f "$DIR/.env" ]; then
  SECRET="$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')"
  cat > "$DIR/.env" <<EOF
SERVER_PORT=4000
SESSION_SECRET=$SECRET
ISOLIR_PAGE_PORT=8081
LICENSE_REQUIRED=true
LICENSE_URL=$LICENSE_URL
LICENSE_TOKEN=$TOKEN
LICENSE_PUBKEY_FILE=/app/license-pub.pem
LICENSE_GRACE_DAYS=7
EOF
  chmod 600 "$DIR/.env"
else
  echo "[!] $DIR/.env sudah ada, tidak ditimpa."
fi

docker run -d --name "$NAME" --restart unless-stopped \
  --env-file "$DIR/.env" \
  -p "$BIND:$PORT:4000" -p "$BIND:$ISOLIR_PORT:8081" \
  -v "$DIR/data:/app/data" \
  -v "$DIR/license-pub.pem:/app/license-pub.pem:ro" \
  --security-opt no-new-privileges:true --cap-drop ALL \
  "$IMAGE" >/dev/null

echo "OK: $NAME berjalan — dashboard $BIND:$PORT, halaman isolir $BIND:$ISOLIR_PORT"
echo "Buka dashboard lalu buat akun owner pertama (setup). Data tenant: $DIR/data"
