#!/bin/sh
# One backup: the database and all pictures, checked, dated, old ones thinned out. Usage: scripts/backup.sh [folder]
# Needs pg_dump. Reads DATABASE_URL, DATA_DIR and BACKUP_DIR from the environment or from server/.env.
set -eu
cd "$(dirname "$0")/.."
[ -f .env ] && { set -a; . ./.env; set +a; }
DB="${DATABASE_URL:-postgres://127.0.0.1:5432/jhatpat_food}"; DATA="${DATA_DIR:-data}"; OUT="${1:-${BACKUP_DIR:-data/backups}}"
umask 077; mkdir -p "$OUT"
NAME="$OUT/$(date -u +%Y%m%d-%H%M%S)"; TMP="$NAME.part"; mkdir "$TMP"; trap 'rm -rf "$TMP"' EXIT
pg_dump --format=custom --no-owner --dbname="$DB" --file="$TMP/database.dump"
pg_restore --list "$TMP/database.dump" | grep -q "TABLE DATA public orders" || { echo "The backup is not complete" >&2; exit 1; }
set --; for d in uploads papers; do [ -d "$DATA/$d" ] && set -- "$@" "$d"; done
[ $# -gt 0 ] && tar -czf "$TMP/pictures.tar.gz" -C "$DATA" "$@"
(cd "$TMP" && { sha256sum ./* 2>/dev/null || shasum -a 256 ./*; } > ../sums.tmp && mv ../sums.tmp SHA256SUMS)
mv "$TMP" "$NAME"; trap - EXIT
psql "$DB" -qc "INSERT INTO settings (key, value) VALUES ('backup', jsonb_build_object('at', (extract(epoch FROM now()) * 1000)::bigint, 'bytes', $(du -sk "$NAME" | cut -f1) * 1024)) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = now()"
# the last 14 stay, and one of every month
ls -1d "$OUT"/20??????-?????? 2>/dev/null | sort -r | awk '{ m = substr($0, length($0) - 14, 6); if (NR > 14 && seen[m]++) print; else seen[m]++ }' | while read -r old; do rm -rf "$old"; done
# a copy somewhere else, if there is a place for it (rclone: https://rclone.org)
[ -n "${BACKUP_REMOTE:-}" ] && rclone copy "$NAME" "$BACKUP_REMOTE/$(basename "$NAME")"
echo "$NAME"
