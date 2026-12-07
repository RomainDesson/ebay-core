#!/usr/bin/env bash
# Deploys the image of one commit: backup, pull, up, /health check, prune; back to the previous version on failure.
#   /opt/ebay-core/deploy.sh <40-hex commit sha>      # by hand on the VPS
# Forced command of the CI deploy key (OPERATIONS.md, "Déploiement automatique"): the SHA then comes from
# SSH_ORIGINAL_COMMAND and anything else is refused. The version in place is the EBAY_CORE_TAG line of
# .env.production (none: main, and then no rollback). Never prints the content of .env.production.
set -euo pipefail
umask 077
cd "$(dirname "$0")"

ENV_FILE=.env.production
HEALTH_URL=http://127.0.0.1:3000/health
WAIT_TIMEOUT=180
IMAGE_LABEL=org.opencontainers.image.source=https://github.com/RomainDesson/ebay-core

if [ -n "${SSH_ORIGINAL_COMMAND+set}" ]; then
  sha="$SSH_ORIGINAL_COMMAND"
else
  sha="${1-}"
fi
# Strict: 40 lowercase hex characters and nothing else (never echoed back).
if ! [[ "$sha" =~ ^[0-9a-f]{40}$ ]]; then
  echo "refused: expected a 40-character lowercase hex commit sha" >&2
  exit 2
fi

# One deploy at a time (CI or by hand): a second one fails at once, without touching anything.
exec 9>.deploy.lock
if ! flock -n 9; then
  echo "refused: another deploy is running" >&2
  exit 1
fi

compose() { docker compose --env-file "$ENV_FILE" "$@"; }
up() { EBAY_CORE_TAG="$1" compose up -d --wait --wait-timeout "$WAIT_TIMEOUT" --quiet-pull; }

# The version to go back to. None pinned (or `main`): the local `main` image could be anything, so no rollback.
previous="$(grep -E '^EBAY_CORE_TAG=' "$ENV_FILE" | tail -n 1 | cut -d= -f2- || true)"
[ "$previous" = main ] && previous=""

saved="$ENV_FILE.before-deploy"
cp -p "$ENV_FILE" "$saved"
trap 'rm -f "$saved" "$ENV_FILE.next"' EXIT

./backup.sh
EBAY_CORE_TAG="$sha" compose pull -q app

# Pins the new version in .env.production (same mode), so that a later `up` keeps it.
awk -v line="EBAY_CORE_TAG=$sha" '
  /^EBAY_CORE_TAG=/ { if (!done) print line; done = 1; next }
  { print }
  END { if (!done) print line }
' "$ENV_FILE" >"$ENV_FILE.next"
mv "$ENV_FILE.next" "$ENV_FILE"

healthy() {
  [ "$(curl -fsS --max-time 5 --retry 5 --retry-delay 2 --retry-connrefused "$HEALTH_URL")" = '{"status":"ok"}' ]
}

if up "$sha" && healthy; then
  docker image prune -af --filter "label=$IMAGE_LABEL" >/dev/null || echo "warning: image prune failed" >&2
  echo "deploy ok: $sha"
  exit 0
fi

cp -p "$saved" "$ENV_FILE"
if [ -z "$previous" ]; then
  echo "deploy failed: $sha; no previous version pinned in $ENV_FILE, nothing restarted (deploy a known sha by hand)" >&2
  exit 1
fi
echo "deploy failed: $sha, rolling back to $previous" >&2
if up "$previous"; then
  echo "rolled back to $previous" >&2
else
  echo "rollback failed: $previous did not start either" >&2
fi
exit 1
