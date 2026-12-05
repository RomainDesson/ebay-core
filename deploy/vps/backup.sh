#!/usr/bin/env bash
# pg_dump of ebay-core to the data volume, keeping the BACKUP_KEEP most recent dumps.
# Run from the systemd timer (ebay-core-backup.timer) or by hand: /opt/ebay-core/backup.sh
set -euo pipefail
umask 077
cd "$(dirname "$0")"

BACKUP_DIR="${EBAY_CORE_DATA_DIR:-/mnt/ebay-core}/backups"
KEEP="${BACKUP_KEEP:-14}"
compose() { docker compose --env-file .env.production "$@"; }

if [ ! -d "$BACKUP_DIR" ]; then
  echo "backup failed: $BACKUP_DIR is missing (data volume not mounted?)" >&2
  exit 1
fi

stamp="$(date -u +%Y%m%dT%H%M%SZ)"
tmp="$BACKUP_DIR/.ebay_core-$stamp.dump.partial"
trap 'rm -f "$tmp"' EXIT

compose exec -T postgres pg_dump -U ebay -d ebay_core --format=custom >"$tmp"
# A truncated or empty dump fails here and never replaces a good one.
compose exec -T postgres pg_restore --list >/dev/null <"$tmp"
mv "$tmp" "$BACKUP_DIR/ebay_core-$stamp.dump"

# Names sort by date: keep the newest $KEEP, never delete when a backup failed (set -e).
ls -1 "$BACKUP_DIR"/ebay_core-*.dump | sort -r | tail -n +"$((KEEP + 1))" | xargs -r rm -f --
echo "backup ok: ebay_core-$stamp.dump ($(ls -1 "$BACKUP_DIR"/ebay_core-*.dump | wc -l) kept)"
