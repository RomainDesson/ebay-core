#!/usr/bin/env bash
# Off-site copy: encrypts the newest local dump of each database with age (public key only: the private key is never on the VPS)
# and sends them by SFTP to the Storage Box, then keeps the REMOTE_KEEP most recent of each database there.
# Run after backup.sh by ebay-core-backup.service (never by deploy.sh). Never deletes a local file.
#   /opt/ebay-core/offsite.sh
# Configuration: offsite.env next to this script (chmod 600), parsed and never executed. Procedure and keys:
# OPERATIONS.md, "Copie hors serveur (Storage Box)".
set -euo pipefail
umask 077
cd "$(dirname "$0")"

CONFIG=offsite.env
BACKUP_DIR="${EBAY_CORE_DATA_DIR:-/mnt/ebay-core}/backups"
DUMP_RE='^([a-z0-9_]+)-([0-9]{8}T[0-9]{6}Z)\.dump$'
REMOTE_RE='^([a-z0-9_]+)-([0-9]{8}T[0-9]{6}Z)\.dump\.age$'

fail() {
  echo "offsite failed: $1" >&2
  exit 1
}

[ -f "$CONFIG" ] || fail "$CONFIG is missing"
perms="$(ls -l "$CONFIG" | cut -c1-10)"
[ "${perms:4:6}" = "------" ] || fail "$CONFIG must not be readable or writable by group or others (chmod 600)"

STORAGE_BOX_USER=""
STORAGE_BOX_HOST=""
AGE_RECIPIENT=""
REMOTE_DIR=ebay-core
REMOTE_KEEP=30
SSH_KEY="$HOME/.ssh/storagebox_ed25519"
KNOWN_HOSTS="$PWD/storagebox_known_hosts"

# KEY=value lines, comments and blank lines. Values are never printed: an error names the key only.
while IFS= read -r line || [ -n "$line" ]; do
  case "$line" in '' | '#'*) continue ;; esac
  key="${line%%=*}"
  [ "$key" != "$line" ] || fail "$CONFIG: a line is not KEY=value"
  value="${line#*=}"
  case "$key" in
    STORAGE_BOX_USER) STORAGE_BOX_USER="$value" ;;
    STORAGE_BOX_HOST) STORAGE_BOX_HOST="$value" ;;
    AGE_RECIPIENT) AGE_RECIPIENT="$value" ;;
    REMOTE_DIR) REMOTE_DIR="$value" ;;
    REMOTE_KEEP) REMOTE_KEEP="$value" ;;
    SSH_KEY) SSH_KEY="$value" ;;
    KNOWN_HOSTS) KNOWN_HOSTS="$value" ;;
    *) fail "$CONFIG: unknown key ${key//[^A-Za-z0-9_]/?}" ;;
  esac
done <"$CONFIG"

check() { [[ "$2" =~ $3 ]] || fail "$CONFIG: $1 is missing or invalid"; }
check STORAGE_BOX_USER "$STORAGE_BOX_USER" '^[a-z0-9-]+$'
check STORAGE_BOX_HOST "$STORAGE_BOX_HOST" '^[a-z0-9.-]+$'
check AGE_RECIPIENT "$AGE_RECIPIENT" '^age1[0-9a-z]+$'
check REMOTE_DIR "$REMOTE_DIR" '^[A-Za-z0-9_][A-Za-z0-9._-]*$'
check REMOTE_KEEP "$REMOTE_KEEP" '^[1-9][0-9]*$'
[ -f "$SSH_KEY" ] || fail "SSH_KEY: no such file"
[ -f "$KNOWN_HOSTS" ] || fail "KNOWN_HOSTS: no such file"

local_dumps=()
for file in "$BACKUP_DIR"/*.dump; do
  name="$(basename "$file")"
  if [[ "$name" =~ $DUMP_RE ]]; then local_dumps+=("$name"); fi
done
[ "${#local_dumps[@]}" -gt 0 ] || fail "no local dump in $BACKUP_DIR"

# The host key is pinned (known_hosts), never accepted blindly; port 23 is the Storage Box SSH port.
sftp_batch() {
  sftp -b "$1" -P 23 -i "$SSH_KEY" -o IdentitiesOnly=yes -o BatchMode=yes -o ConnectTimeout=30 \
    -o StrictHostKeyChecking=yes -o UserKnownHostsFile="$KNOWN_HOSTS" "$STORAGE_BOX_USER@$STORAGE_BOX_HOST"
}

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

printf '%s\n' "-mkdir $REMOTE_DIR" "cd $REMOTE_DIR" "ls -1" >"$work/list"
listing="$(sftp_batch "$work/list")" || fail "cannot list the Storage Box (connection, key or host key?)"
remote=()
while IFS= read -r name; do
  if [[ "$name" =~ $REMOTE_RE ]]; then remote+=("$name"); fi
done <<<"$listing"

# Newest remote stamp of a database ("" when none). Stamps sort as text.
newest_remote() {
  printf '%s\n' ${remote[@]+"${remote[@]}"} | sed -n "s/^$1-\\([0-9TZ]*\\)\\.dump\\.age\$/\\1/p" | sort | tail -n 1
}

# Only the newest local dump of each database, and only if newer than its newest remote copy: the other local
# dumps (one per deploy) never take a remote slot, so REMOTE_KEEP slots cover REMOTE_KEEP nights.
to_send=()
for db in $(printf '%s\n' "${local_dumps[@]}" | sed -E "s/$DUMP_RE/\\1/" | sort -u); do
  name="$(printf '%s\n' "${local_dumps[@]}" | grep -E "^$db-[0-9]{8}T[0-9]{6}Z\\.dump\$" | sort | tail -n 1)"
  [[ "$name" =~ $DUMP_RE ]]
  if [[ "${BASH_REMATCH[2]}" > "$(newest_remote "$db")" ]]; then to_send+=("$name"); fi
done

if [ "${#to_send[@]}" -eq 0 ]; then
  echo "offsite ok: 0 uploaded (nothing new)"
  exit 0
fi

{
  echo "cd $REMOTE_DIR"
  echo "-rm *.partial"
} >"$work/send"
for name in "${to_send[@]}"; do
  age -r "$AGE_RECIPIENT" -o "$work/$name.age" "$BACKUP_DIR/$name" || fail "encryption of $name"
  [ "$(head -c 21 "$work/$name.age")" = age-encryption.org/v1 ] || fail "encryption of $name gave no age file"
  # Uploaded under a temporary name, renamed once complete: a cut transfer never counts as a backup.
  printf '%s\n' "put \"$work/$name.age\" $name.age.partial" "rename $name.age.partial $name.age" >>"$work/send"
  remote+=("$name.age")
done

# Remote retention, in the same session and after the uploads: sftp -b stops at the first failed put,
# so nothing is deleted when an upload fails.
for db in $(printf '%s\n' "${remote[@]}" | sed -E "s/$REMOTE_RE/\\1/" | sort -u); do
  printf '%s\n' "${remote[@]}" | grep -E "^$db-[0-9]{8}T[0-9]{6}Z\\.dump\\.age\$" | sort -r |
    tail -n +"$((REMOTE_KEEP + 1))" | sed 's/^/rm /' >>"$work/send"
done

sftp_batch "$work/send" >/dev/null || fail "upload to the Storage Box (local dumps kept)"
echo "offsite ok: ${#to_send[@]} uploaded, the newest $REMOTE_KEEP of each database kept on the Storage Box"
