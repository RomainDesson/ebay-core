#!/usr/bin/env bash
# Restores a dump into a throwaway database (never a live one), prints its row counts, then drops it.
#   /opt/ebay-core/restore-check.sh                 # newest dump of each database in the backups dir
#   /opt/ebay-core/restore-check.sh <file.dump>     # one file, e.g. fetched from the Storage Box and decrypted
# An encrypted .age file is refused: backups are decrypted off the VPS, where the private key is.
set -euo pipefail
cd "$(dirname "$0")"

BACKUP_DIR="${EBAY_CORE_DATA_DIR:-/mnt/ebay-core}/backups"
CHECK_DB=ebay_core_restore_check
compose() { docker compose --env-file .env.production "$@"; }
# The Postgres superuser is read inside the container: never hard-coded here.
in_postgres() { compose exec -T postgres sh -c "$1" sh "${@:2}"; }

refuse() {
  echo "restore check refused: $1" >&2
  exit 1
}

dumps=()
if [ $# -gt 0 ]; then
  dumps=("$1")
else
  for db in $(ls -1 "$BACKUP_DIR" 2>/dev/null | sed -n 's/^\([a-z0-9_]*\)-[0-9TZ]*\.dump$/\1/p' | sort -u); do
    dumps+=("$(ls -1 "$BACKUP_DIR/$db"-*.dump | sort -r | head -n 1)")
  done
  [ "${#dumps[@]}" -gt 0 ] || refuse "no dump found in $BACKUP_DIR"
fi

# Every file is checked before Postgres is touched.
for dump in "${dumps[@]}"; do
  [ -f "$dump" ] || refuse "$dump does not exist"
  magic="$(head -c 21 "$dump" | tr -d '\000')"
  if [[ "$dump" == *.age || "$magic" == age-encryption.org* ]]; then
    refuse "$(basename "$dump") is encrypted: decrypt it off the VPS first (OPERATIONS.md, Storage Box)"
  fi
  [[ "$magic" == PGDMP* ]] || refuse "$(basename "$dump") is not a pg_dump custom-format file"
done

drop() { in_postgres 'dropdb -U "$POSTGRES_USER" --if-exists "$1"' "$CHECK_DB"; }
trap drop EXIT
count() {
  in_postgres "psql -U \"\$POSTGRES_USER\" -d \"\$1\" -v ON_ERROR_STOP=1 -Atc 'select count(*) from \"$1\"'" "$CHECK_DB"
}

for dump in "${dumps[@]}"; do
  drop
  in_postgres 'createdb -U "$POSTGRES_USER" "$1"' "$CHECK_DB"
  in_postgres 'pg_restore -U "$POSTGRES_USER" -d "$1" --no-owner --exit-on-error' "$CHECK_DB" <"$dump"
  echo "restore ok: $(basename "$dump") (accounts: $(count Account), tokens: $(count Token))"
done
