#!/usr/bin/env bash
# Creates the database and the role of one instance, then appends its DATABASE_URL to .env.<instance>.
# Once per instance, Postgres running (OPERATIONS.md, "Deux instances"):
#   /opt/ebay-core/create-database.sh sandbox|production
# The role owns its database only; CONNECT is revoked from everyone else, so an instance never reaches the
# other one's data. The generated password is never printed nor passed on a command line.
set -euo pipefail
umask 077
cd "$(dirname "$0")"

case "${1-}" in
  # Sandbox keeps the historical database name (existing data, backup.sh).
  sandbox) db=ebay_core ;;
  production) db=ebay_production ;;
  *)
    echo "usage: $0 sandbox|production" >&2
    exit 2
    ;;
esac
instance="$1"
role="ebay_$instance"
env_file=".env.$instance"

if [ ! -f "$env_file" ]; then
  echo "refused: $env_file is missing (create it first, see OPERATIONS.md)" >&2
  exit 1
fi
if grep -q '^DATABASE_URL=' "$env_file"; then
  echo "refused: $env_file already has a DATABASE_URL" >&2
  exit 1
fi

psql() { docker compose exec -T postgres psql -U ebay -d postgres -v ON_ERROR_STOP=1 -q "$@"; }

# A leftover (e.g. from an interrupted run) is never reused: its password is unknown.
leftovers="$(psql -Atc "select (select count(*) from pg_roles where rolname = '$role') + (select count(*) from pg_database where datname = '$db')")"
if [ "$leftovers" != 0 ]; then
  echo "refused: role $role or database $db already exists (drop it first, see OPERATIONS.md)" >&2
  exit 1
fi

# Hex only: it goes into a URL.
password="$(openssl rand -hex 24)"
if ! psql <<SQL; then
CREATE ROLE "$role" LOGIN PASSWORD '$password';
CREATE DATABASE "$db" OWNER "$role";
REVOKE ALL ON DATABASE "$db" FROM PUBLIC;
SQL
  # Neither existed before: undo the half-done creation, so that a rerun starts clean.
  psql -c "DROP DATABASE IF EXISTS \"$db\"" -c "DROP ROLE IF EXISTS \"$role\"" || true
  echo "failed: nothing kept for $role / $db, $env_file unchanged" >&2
  exit 1
fi
echo "DATABASE_URL=postgresql://$role:$password@postgres:5432/$db" >>"$env_file"
echo "database ok: $db (role $role), DATABASE_URL added to $env_file"
