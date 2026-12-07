#!/bin/sh
# Run in the production Compose directory with .env and .deploy.env exported.
set -eu
: "${IMAGE_FRONTEND:?A verified frontend digest is required}"
: "${FRONTEND_BUILD_CONFIGURATION:?An explicit frontend release configuration is required}"
case "$FRONTEND_BUILD_CONFIGURATION" in
  production)
    if [ "${AUTH_V3_ACTIVATION_READY:-false}" != false ] ||
      [ -e .browser-auth-v3 ] || [ -L .browser-auth-v3 ]; then
      echo 'Refusing to deploy a v2 frontend to a v3-selected deployment.' >&2
      exit 1
    fi
    ;;
  production,auth-v3) ;;
  *) echo 'Invalid frontend release configuration.' >&2; exit 1 ;;
esac

stop_application() {
  docker compose stop frontend auth chat realtime || \
    echo 'Could not stop all Zwei application services after deployment failure.' >&2
}
docker compose --profile migration pull
actual_configuration=$(docker image inspect --format '{{ index .Config.Labels "io.zwei.frontend-build-configuration" }}' "$IMAGE_FRONTEND")
if [ "$actual_configuration" != "$FRONTEND_BUILD_CONFIGURATION" ]; then
  echo 'The selected frontend digest does not match the release configuration.' >&2
  exit 1
fi
if [ "$FRONTEND_BUILD_CONFIGURATION" = production,auth-v3 ]; then
  # Never deploy a v2 frontend after a v3 artifact has been selected here.
  # mkdir fails closed if a file or symlink preoccupies the marker path.
  if [ ! -d .browser-auth-v3 ] || [ -L .browser-auth-v3 ]; then
    mkdir -m 700 .browser-auth-v3
  fi
fi
trap stop_application EXIT
trap 'exit 1' HUP INT TERM
docker compose stop frontend auth chat realtime
running=$(docker compose ps -q --status running frontend auth chat realtime)
test -z "$running"
docker compose up -d --wait --wait-timeout 120 database redis
docker compose run --rm --no-deps migrate
docker compose up -d --no-deps --force-recreate --wait --wait-timeout 120 frontend auth chat realtime
docker compose up -d --no-deps --wait --wait-timeout 120 coturn
trap - EXIT HUP INT TERM
