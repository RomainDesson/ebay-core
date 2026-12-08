#!/usr/bin/env bash
# pg_dump of every application database to the data volume, one file per database (<db>-<UTC stamp>.dump),
# keeping the BACKUP_KEEP most recent dumps of each. Local only, never the network: the off-site copy is
# offsite.sh, run after this script by ebay-core-backup.service. Also run by deploy.sh before each deploy.
#   /opt/ebay-core/backup.sh
set -euo pipefail
umask 077
cd "$(dirname "$0")"

BACKUP_DIR="${EBAY_CORE_DATA_DIR:-/mnt/ebay-core}/backups"
KEEP="${BACKUP_KEEP:-14}"
compose() { docker compose --env-file .env.production "$@"; }
# The Postgres superuser is read inside the container: never hard-coded here.
in_postgres() { compose exec -T postgres sh -c "$1" sh "${@:2}"; }

if [ ! -d "$BACKUP_DIR" ]; then
  echo "backup failed: $BACKUP_DIR is missing (data volume not mounted?)" >&2
  exit 1
fi

listed="$(in_postgres 'psql -U "$POSTGRES_USER" -d postgres -v ON_ERROR_STOP=1 -Atc "select datname from pg_database"')"

failed=0
databases=()
while IFS= read -r db; do
  case "$db" in
    '' | postgres | template* | *_restore_check) continue ;;
  esac
  # The name goes into file names and globs: anything else is refused (and never echoed).
  if [[ "$db" =~ ^[a-z0-9_]+$ ]]; then
    databases+=("$db")
  else
    echo "backup failed: a database has an unexpected name (allowed: a-z, 0-9, _)" >&2
    failed=1
  fi
done <<<"$listed"

if [ "${#databases[@]}" -eq 0 ] && [ "$failed" -eq 0 ]; then
  echo "backup failed: no database to back up" >&2
  exit 1
fi

stamp="$(date -u +%Y%m%dT%H%M%SZ)"
tmp=""
trap 'rm -f "$tmp"' EXIT

for db in ${databases[@]+"${databases[@]}"}; do
  tmp="$BACKUP_DIR/.$db-$stamp.dump.partial"
  # A failed, truncated or empty dump never replaces a good one, and never stops the other databases.
  if in_postgres 'pg_dump -U "$POSTGRES_USER" -d "$1" --format=custom' "$db" >"$tmp" &&
    compose exec -T postgres pg_restore --list >/dev/null <"$tmp"; then
    mv "$tmp" "$BACKUP_DIR/$db-$stamp.dump"
  else
    rm -f "$tmp"
    echo "backup failed: $db" >&2
    failed=1
    continue
  fi
  # Names sort by date: keep the newest $KEEP of this database only (no '-' in a name, so no other db matches).
  ls -1 "$BACKUP_DIR/$db"-*.dump | sort -r | tail -n +"$((KEEP + 1))" | xargs -r rm -f --
  echo "backup ok: $db-$stamp.dump ($(ls -1 "$BACKUP_DIR/$db"-*.dump | wc -l | tr -d ' ') kept)"
done

exit "$failed"
