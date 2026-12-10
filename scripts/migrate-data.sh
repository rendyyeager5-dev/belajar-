#!/usr/bin/env bash
# Pindahkan DATA + KONFIGURASI dari tata letak lama (/opt/pulse-cloud, /opt/pulse-landing) ke folder pulse/ ini.
# Yang dipindah: cloud.db (pelanggan, nomor HP, invoice, pembayaran), kunci lisensi, file .env semua komponen,
# sesi admin. Data tenant (/opt/pulse/<slug>/data) TIDAK disentuh: tetap di tempatnya.
# Folder lama TIDAK dihapus dan dibuat cadangan dulu. Aman diulang (berhenti bila data baru sudah ada, kecuali --force).
#
# Pakai (root):  bash scripts/migrate-data.sh [--old-cloud /opt/pulse-cloud] [--old-landing /opt/pulse-landing] [--dry-run] [--force]
# Env opsional:  BACKUP_DIR=/var/backups/pulse   TENANT_ROOT=/opt/pulse   SKIP_SERVICES=1 (jangan stop/start service)
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OLD_CLOUD=/opt/pulse-cloud; OLD_LANDING=/opt/pulse-landing; DRY=0; FORCE=0
BACKUP_DIR="${BACKUP_DIR:-/var/backups/pulse}"; TENANT_ROOT="${TENANT_ROOT:-/opt/pulse}"
while [ $# -gt 0 ]; do case "$1" in
  --old-cloud) OLD_CLOUD="$2"; shift 2;; --old-landing) OLD_LANDING="$2"; shift 2;;
  --dry-run) DRY=1; shift;; --force) FORCE=1; shift;;
  *) echo "opsi tidak dikenal: $1" >&2; exit 2;; esac; done
say() { echo "[migrate] $*"; }
run() { if [ "$DRY" = 1 ]; then echo "  (dry-run) $*"; else "$@"; fi; }
command -v node >/dev/null || { echo "node tidak ditemukan" >&2; exit 1; }
[ "$("$(command -v node)" -p 'process.versions.node.split(".")[0]')" -ge 22 ] || { echo "Butuh Node.js 22+ (node:sqlite)" >&2; exit 1; }
[ "$(cd "$OLD_CLOUD" 2>/dev/null && pwd)" != "$ROOT" ] || { echo "Folder lama dan baru sama ($ROOT). Pasang pulse/ di folder lain, mis. /opt/pulse-app." >&2; exit 1; }
[ -d "$OLD_CLOUD" ] || { echo "Folder control plane lama tidak ada: $OLD_CLOUD (pakai --old-cloud)" >&2; exit 1; }

# --- 1. cari folder data lama (cloud.db) ---
envval() { [ -f "$1" ] && grep -E "^[[:space:]]*$2=" "$1" | tail -1 | cut -d= -f2- | sed "s/^['\"]//; s/['\"]\$//" || true; }
CAND=()
V="$(envval "$OLD_CLOUD/cloud.env" CLOUD_DATA_DIR)"
if [ -n "$V" ]; then case "$V" in /*) CAND+=("$V");; *) CAND+=("$OLD_CLOUD/$V" "$OLD_CLOUD/cloud/$V");; esac; fi
CAND+=("$OLD_CLOUD/cloud/data" "$OLD_CLOUD/data")
OLD_DATA=""; for c in "${CAND[@]}"; do [ -f "$c/cloud.db" ] && { OLD_DATA="$(cd "$c" && pwd)"; break; }; done
[ -n "$OLD_DATA" ] || { echo "cloud.db lama tidak ditemukan. Dicari di: ${CAND[*]}" >&2; exit 1; }
NEW_DATA="$ROOT/control-plane/data"
say "data lama : $OLD_DATA"; say "data baru : $NEW_DATA"
if [ -f "$NEW_DATA/cloud.db" ] && [ "$FORCE" != 1 ]; then
  echo "Sudah ada $NEW_DATA/cloud.db. Berhenti agar data baru tidak tertimpa (pakai --force bila yakin; yang lama disimpan sebagai .bak)." >&2; exit 1; fi

# --- 2. hentikan service supaya salinan konsisten ---
SERVICES="pulse-landing pulse-member-web pulse-admin-web pulse-provisioner pulse-cloud"
if [ "${SKIP_SERVICES:-0}" != 1 ] && command -v systemctl >/dev/null; then
  for s in $SERVICES; do say "stop $s"; run systemctl stop "$s" 2>/dev/null || true; done
fi

# --- 3. cadangan dulu ---
TS="$(date +%Y%m%d-%H%M%S)"; BK="$BACKUP_DIR/pre-migrate-$TS.tar.gz"
say "cadangan -> $BK"
if [ "$DRY" != 1 ]; then
  umask 077; mkdir -p "$BACKUP_DIR"
  FILES=("$OLD_DATA"); for f in "$OLD_CLOUD"/*.env "$OLD_CLOUD/admin-web/sessions.json" "$OLD_LANDING/.env"; do [ -e "$f" ] && FILES+=("$f"); done
  tar -czf "$BK" "${FILES[@]}" 2>/dev/null
  say "cadangan selesai ($(du -h "$BK" | cut -f1)). Berisi kunci RAHASIA: simpan aman."
fi

# --- 4. salin database (snapshot konsisten) + kunci + berkas lain di folder data ---
run mkdir -p "$NEW_DATA"; run chmod 700 "$NEW_DATA"
if [ -f "$NEW_DATA/cloud.db" ]; then run mv "$NEW_DATA/cloud.db" "$NEW_DATA/cloud.db.bak-$TS"; run rm -f "$NEW_DATA/cloud.db-wal" "$NEW_DATA/cloud.db-shm"; fi
say "salin cloud.db (VACUUM INTO)"
if [ "$DRY" != 1 ]; then
  OLD_DB="$OLD_DATA/cloud.db" NEW_DB="$NEW_DATA/cloud.db" node -e "
const {DatabaseSync}=require('node:sqlite');
const d=new DatabaseSync(process.env.OLD_DB);d.exec(\"VACUUM INTO '\"+process.env.NEW_DB.replace(/'/g,\"''\")+\"'\");d.close();"
  chmod 600 "$NEW_DATA/cloud.db"
fi
for f in "$OLD_DATA"/* "$OLD_DATA"/.[!.]*; do
  [ -f "$f" ] || continue; b="$(basename "$f")"
  case "$b" in cloud.db|cloud.db-wal|cloud.db-shm) continue;; esac
  if [ -e "$NEW_DATA/$b" ] && [ "$FORCE" != 1 ]; then say "lewati $b (sudah ada di data baru)"; else say "salin $b"; run cp -p "$f" "$NEW_DATA/$b"; fi
done
run chmod 600 "$NEW_DATA"/*.pem 2>/dev/null || true

# --- 5. salin konfigurasi (.env) ke lokasi baru ---
copyenv() { # sumber tujuan
  [ -f "$1" ] || { say "tidak ada $1 (dilewati)"; return 0; }
  if [ -f "$2" ] && [ "$FORCE" != 1 ]; then say "lewati $(basename "$2") (sudah ada)"; return 0; fi
  say "salin $1 -> $2"; run cp -p "$1" "$2"; run chmod 600 "$2"
}
copyenv "$OLD_CLOUD/cloud.env"          "$ROOT/control-plane/cloud.env"
copyenv "$OLD_CLOUD/provisioner.env"    "$ROOT/control-plane/provisioner.env"
copyenv "$OLD_CLOUD/admin-web.env"      "$ROOT/admin-panel/admin-web.env"
copyenv "$OLD_CLOUD/member-web.env"     "$ROOT/member-area/member-web.env"
copyenv "$OLD_LANDING/.env"             "$ROOT/web-penjualan/.env"
[ -f "$OLD_CLOUD/admin-web/sessions.json" ] && copyenv "$OLD_CLOUD/admin-web/sessions.json" "$ROOT/admin-panel/sessions.json" || true
# CLOUD_DATA_DIR lama menunjuk ke folder lama: matikan agar control plane memakai data baru
if [ -f "$ROOT/control-plane/cloud.env" ] && grep -qE '^[[:space:]]*CLOUD_DATA_DIR=' "$ROOT/control-plane/cloud.env"; then
  say "menonaktifkan CLOUD_DATA_DIR lama di control-plane/cloud.env"
  run sed -i -E 's/^[[:space:]]*(CLOUD_DATA_DIR=.*)$/# (dimatikan oleh migrate-data.sh) \1/' "$ROOT/control-plane/cloud.env"
fi
[ "$DRY" = 1 ] || chown -R www-data "$ROOT/web-penjualan/.env" 2>/dev/null || true

# --- 6. verifikasi: isi tiap tabel lama vs baru harus identik ---
if [ "$DRY" != 1 ]; then
  say "verifikasi isi database..."
  OLD_DB="$OLD_DATA/cloud.db" NEW_DB="$NEW_DATA/cloud.db" node -e "
const {DatabaseSync}=require('node:sqlite');const crypto=require('crypto');
const a=new DatabaseSync(process.env.OLD_DB,{readOnly:true}),b=new DatabaseSync(process.env.NEW_DB,{readOnly:true});
const tabs=a.prepare(\"SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name\").all().map(r=>r.name);
let bad=0;
const sig=(db,t)=>{const rows=db.prepare('SELECT * FROM \"'+t+'\" ORDER BY 1').all();return [rows.length,crypto.createHash('sha256').update(JSON.stringify(rows,(k,v)=>typeof v==='bigint'?String(v):v)).digest('hex').slice(0,12)];};
for(const t of tabs){let x,y;try{x=sig(a,t);y=sig(b,t);}catch(e){console.log('  '+t.padEnd(22)+'GAGAL dibandingkan: '+e.message);bad++;continue;}
  const ok=x[0]===y[0]&&x[1]===y[1];if(!ok)bad++;console.log('  '+t.padEnd(22)+String(x[0]).padStart(7)+' baris  '+(ok?'cocok':'BEDA ('+y[0]+' baris di baru)'));}
if(!tabs.length){console.log('  database lama tidak berisi tabel!');bad++;}
process.exit(bad?1:0);" || { echo "VERIFIKASI GAGAL. Data lama tetap utuh di $OLD_DATA dan cadangan di $BK." >&2; exit 1; }
fi

# --- 7. ringkasan ---
if [ -d "$TENANT_ROOT" ]; then say "data tenant tetap di $TENANT_ROOT ($(find "$TENANT_ROOT" -mindepth 1 -maxdepth 1 -type d | wc -l) folder), tidak diubah."; fi
cat <<MSG

[migrate] SELESAI$( [ "$DRY" = 1 ] && echo ' (dry-run: tidak ada yang diubah)').
Langkah berikut:
  1. bash $ROOT/scripts/install-all.sh        # pasang service dari lokasi baru (menimpa unit systemd lama)
  2. Cek: login admin, daftar pelanggan, invoice, dan nomor HP tampil seperti sebelumnya.
  3. Bila sudah yakin (beberapa hari), folder lama ($OLD_CLOUD, $OLD_LANDING) boleh diarsipkan/dihapus manual.
MSG
