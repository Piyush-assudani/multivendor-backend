#!/bin/sh
# Brings a backup back into a NEW database and folder. It never writes over anything that exists.
# Usage: scripts/restore.sh <backup folder> <new database name> <new data folder>
set -eu
[ $# -eq 3 ] || { echo "Usage: scripts/restore.sh <backup folder> <new database name> <new data folder>" >&2; exit 1; }
FROM="$(cd "$1" && pwd)"; NEW="$2"; DATA="$3"
[ -e "$DATA" ] && { echo "$DATA already exists. Choose a new folder." >&2; exit 1; }
(cd "$FROM" && { sha256sum -c SHA256SUMS 2>/dev/null || shasum -a 256 -c SHA256SUMS; } > /dev/null) || { echo "The backup is damaged" >&2; exit 1; }
createdb "$NEW"
pg_restore --no-owner --exit-on-error --single-transaction --dbname="$NEW" "$FROM/database.dump"
mkdir -p "$DATA"; [ -f "$FROM/pictures.tar.gz" ] && tar -xzf "$FROM/pictures.tar.gz" -C "$DATA"
psql -d "$NEW" -Atc "SELECT 'orders ' || count(*) FROM orders UNION ALL SELECT 'customers ' || count(*) FROM users UNION ALL SELECT 'restaurants ' || count(*) FROM restaurants UNION ALL SELECT 'payouts ' || count(*) FROM payouts"
echo "Now set DATABASE_URL to $NEW and DATA_DIR to $DATA in server/.env and start the server."
