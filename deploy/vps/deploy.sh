#!/usr/bin/env bash
# Deploys the image of one commit, by digest, on both instances (sandbox, and production once .env.production
# exists): backup, pull, up, running digest and /health of each, prune; both back to the previous version if
# any of it fails.
#   /opt/ebay-core/deploy.sh <40-hex commit sha> sha256:<64-hex digest>      # by hand on the VPS
# Forced command of the CI deploy key (OPERATIONS.md, "Déploiement automatique"): "<sha> <digest>" then comes
# from SSH_ORIGINAL_COMMAND and anything else is refused. The version in place is the EBAY_CORE_TAG line of
# .env, <sha>@<digest> (none: main, and then no rollback). Never prints the content of the env files.
set -euo pipefail
umask 077
cd "$(dirname "$0")"

TAG_FILE=.env
WAIT_TIMEOUT=180
IMAGE_LABEL=org.opencontainers.image.source=https://github.com/RomainDesson/ebay-core

if [ -n "${SSH_ORIGINAL_COMMAND+set}" ]; then
  input="$SSH_ORIGINAL_COMMAND"
elif [ "$#" -eq 2 ]; then
  input="$1 $2"
else
  input=""
fi
# Strict: "<40 lowercase hex> sha256:<64 lowercase hex>", one space, nothing else (never echoed back).
if ! [[ "$input" =~ ^([0-9a-f]{40})\ (sha256:[0-9a-f]{64})$ ]]; then
  echo "refused: expected <40-hex commit sha> sha256:<64-hex digest>" >&2
  exit 2
fi
sha="${BASH_REMATCH[1]}"
digest="${BASH_REMATCH[2]}"
# Docker pulls and runs by digest; the sha is a readable label only.
version="$sha@$digest"

# One deploy at a time (CI or by hand): a second one fails at once, without touching anything.
exec 9>.deploy.lock
if ! flock -n 9; then
  echo "refused: another deploy is running" >&2
  exit 1
fi

# Production joins once its env file exists; until then the sandbox is deployed alone.
profile=()
services=(app-sandbox)
health_urls=(http://127.0.0.1:3000/health)
if [ -f .env.production ]; then
  profile=(--profile production)
  services+=(app-production)
  health_urls+=(http://127.0.0.1:3001/health)
else
  echo "production not configured (.env.production missing): sandbox only"
fi

compose() { docker compose ${profile[@]+"${profile[@]}"} "$@"; }
up() { EBAY_CORE_TAG="$1" compose up -d --wait --wait-timeout "$WAIT_TIMEOUT" --quiet-pull; }

# The version to go back to. None pinned (or `main`): the local `main` image could be anything, so no rollback.
previous="$(grep -E '^EBAY_CORE_TAG=' "$TAG_FILE" | tail -n 1 | cut -d= -f2- || true)"
[ "$previous" = main ] && previous=""

saved="$TAG_FILE.before-deploy"
cp -p "$TAG_FILE" "$saved"
trap 'rm -f "$saved" "$TAG_FILE.next"' EXIT

./backup.sh
# The app services only: Postgres keeps its image (no moving tag pulled, no Docker Hub at deploy time).
EBAY_CORE_TAG="$version" compose pull -q "${services[@]}"

# Pins the new version in .env (same mode), so that a later `up` keeps it.
awk -v line="EBAY_CORE_TAG=$version" '
  /^EBAY_CORE_TAG=/ { if (!done) print line; done = 1; next }
  { print }
  END { if (!done) print line }
' "$TAG_FILE" >"$TAG_FILE.next"
mv "$TAG_FILE.next" "$TAG_FILE"

# Each app container must run an image recorded under the expected digest.
runs_digest() {
  local service container image
  for service in "${services[@]}"; do
    if ! container="$(compose ps -q "$service")" ||
      ! image="$(docker inspect --format '{{.Image}}' "$container")" ||
      ! docker image inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' "$image" | grep "@$digest\$" >/dev/null; then
      echo "digest check failed: $service does not run $digest" >&2
      return 1
    fi
  done
}

healthy() {
  local url
  for url in "${health_urls[@]}"; do
    [ "$(curl -fsS --max-time 5 --retry 5 --retry-delay 2 --retry-connrefused "$url")" = '{"status":"ok"}' ] || return 1
  done
}

if up "$version" && runs_digest && healthy; then
  docker image prune -af --filter "label=$IMAGE_LABEL" >/dev/null || echo "warning: image prune failed" >&2
  echo "deploy ok: $version"
  exit 0
fi

cp -p "$saved" "$TAG_FILE"
if [ -z "$previous" ]; then
  echo "deploy failed: $version; no previous version pinned in $TAG_FILE, nothing restarted (deploy a known version by hand)" >&2
  exit 1
fi
echo "deploy failed: $version, rolling back to $previous" >&2
if up "$previous"; then
  echo "rolled back to $previous" >&2
else
  echo "rollback failed: $previous did not start either" >&2
fi
exit 1
