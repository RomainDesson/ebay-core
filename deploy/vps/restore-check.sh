#!/usr/bin/env bash
# Restores a dump into a throwaway database (never the live one), prints its row counts, then drops it.
#   /opt/ebay-core/restore-check.sh                 # newest dump
#   /opt/ebay-core/restore-check.sh <file.dump>
set -euo pipefail
cd "$(dirname "$0")"

BACKUP_DIR="${EBAY_CORE_DATA_DIR:-/mnt/ebay-core}/backups"
CHECK_DB=ebay_core_restore_check
compose() { docker compose --env-file .env.production "$@"; }

dump="${1:-$(ls -1 "$BACKUP_DIR"/ebay_core-*.dump 2>/dev/null | sort -r | head -n 1)}"
if [ -z "$dump" ] || [ ! -f "$dump" ]; then
  echo "no dump found in $BACKUP_DIR" >&2
  exit 1
fi

trap 'compose exec -T postgres dropdb -U ebay --if-exists "$CHECK_DB"' EXIT
compose exec -T postgres dropdb -U ebay --if-exists "$CHECK_DB"
compose exec -T postgres createdb -U ebay "$CHECK_DB"
compose exec -T postgres pg_restore -U ebay -d "$CHECK_DB" --no-owner --exit-on-error <"$dump"
count() { compose exec -T postgres psql -U ebay -d "$CHECK_DB" -v ON_ERROR_STOP=1 -Atc "select count(*) from \"$1\""; }
echo "restore ok: $(basename "$dump") (accounts: $(count Account), tokens: $(count Token))"
