#!/usr/bin/env bash

set -Eeuo pipefail

ROOT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)"
SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
cd "$ROOT_DIR/infrastructure"
source "$SCRIPT_DIR/e2e-env.sh"

if [[ "${E2E_FRONTEND_CONFIGURATION:-}" != e2e-auth-v3 ]]; then
  printf '%s\n' 'Set E2E_FRONTEND_CONFIGURATION=e2e-auth-v3 for v3 artifact acceptance' >&2
  exit 2
fi
if [[ -z "${E2E_V3_PRODUCTION_APP:-}" || ! -d "$E2E_V3_PRODUCTION_APP" || -L "$E2E_V3_PRODUCTION_APP" ]]; then
  printf '%s\n' 'Set E2E_V3_PRODUCTION_APP to a real production browser artifact directory' >&2
  exit 2
fi
E2E_V3_PRODUCTION_APP="$(cd "$E2E_V3_PRODUCTION_APP" && pwd -P)"
export E2E_V3_PRODUCTION_APP
validate_local_e2e_targets "$SCRIPT_DIR/../.env" managed
validate_development_e2e_targets "$SCRIPT_DIR/../.env"

ARTIFACT_ROOT="$ROOT_DIR/e2e/test-results"
if [[ -L "$ARTIFACT_ROOT" || ( -e "$ARTIFACT_ROOT" && ! -d "$ARTIFACT_ROOT" ) ]]; then
  printf '%s\n' 'Expected e2e/test-results to be a real directory' >&2
  exit 2
fi
mkdir -p "$ARTIFACT_ROOT"
mkdir -p "$ROOT_DIR/e2e/visual-baselines"
if docker network ls -q | while IFS= read -r network; do
  [[ -n "$network" ]] || continue
  docker network inspect --format '{{range .IPAM.Config}}{{.Subnet}}{{"\n"}}{{end}}' "$network"
done | python3 -c '
import ipaddress
import sys
candidate = ipaddress.ip_network("172.30.10.0/24")
for line in sys.stdin:
    subnet = line.strip()
    if not subnet:
        continue
    try:
        existing = ipaddress.ip_network(subnet, strict=False)
    except ValueError:
        continue
    if candidate.overlaps(existing):
        raise SystemExit(f"Refusing v3 artifact E2E: subnet {candidate} overlaps existing Docker network {existing}")
'; then
  :
else
  printf '%s\n' 'Unable to verify that the isolated v3 E2E subnet is available' >&2
  exit 2
fi
RUN_ID="$(date -u +%Y%m%d%H%M%S)-$$"
PROJECT="messenger-v3-e2e-$RUN_ID"
IMAGE="zwei-e2e:v3-$RUN_ID"
export E2E_RUNNER_IMAGE="$IMAGE"
export E2E_NETWORK_SUBNET=172.30.10.0/24 E2E_TRAEFIK_IP=172.30.10.250 E2E_COTURN_IP=172.30.10.251
export TURN_EXTERNAL_IP="$E2E_COTURN_IP"
export PLAYWRIGHT_HOST_RESOLVER_RULES="MAP turn.chat.localhost $E2E_COTURN_IP,MAP *.localhost host.docker.internal"
E2E_V3_COOKIE_BOOTSTRAP_KEY="$(python3 -c 'import secrets; print(secrets.token_hex(32))')"
export E2E_V3_COOKIE_BOOTSTRAP_KEY
COMPOSE=(docker compose -p "$PROJECT" --env-file .env.dist --env-file .env
  -f docker-compose.yml -f docker-compose.override.yml -f docker-compose.test.yml
  -f docker-compose.e2e-parallel.yml -f docker-compose.e2e-v3.yml -f docker-compose.e2e-v3-artifact.yml)
cleanup() {
  local status=$?
  trap - EXIT
  docker compose -p "$PROJECT" --env-file .env.dist --env-file .env \
    -f docker-compose.yml -f docker-compose.override.yml -f docker-compose.test.yml \
    -f docker-compose.e2e-parallel.yml -f docker-compose.e2e-v3.yml -f docker-compose.e2e-v3-artifact.yml \
    down --timeout 10 --rmi local --volumes --remove-orphans >/dev/null || status=1
  docker image rm "$IMAGE" >/dev/null 2>&1 || true
  exit "$status"
}
trap cleanup EXIT

docker compose version --short | python3 -c '
import sys
parts = sys.stdin.read().strip().split(".")
try:
    version = tuple(int(part.split("-")[0]) for part in parts[:3])
except ValueError:
    raise SystemExit("Unable to parse Docker Compose version")
if version < (2, 24, 4):
    raise SystemExit("V3 artifact E2E requires Docker Compose v2.24.4 or newer")
'
python3 - "$E2E_V3_PRODUCTION_APP" <<'PY'
from pathlib import Path
import sys
artifact = Path(sys.argv[1])
if not artifact.is_absolute() or artifact.is_symlink() or not (artifact / "index.html").is_file():
    raise SystemExit("E2E_V3_PRODUCTION_APP must be an absolute production browser artifact directory containing index.html")
PY
python3 "$SCRIPT_DIR/ensure-local-push-secrets.py"
"${COMPOSE[@]}" build frontend e2e
"${COMPOSE[@]}" up -d --wait --wait-timeout 60 database redis
"${COMPOSE[@]}" run -T --rm --no-deps frontend npm run build -- --configuration production --output-path dist/e2e-v3-harness
bash "$SCRIPT_DIR/e2e-pwa-build.sh" "${COMPOSE[@]}"
"${COMPOSE[@]}" up -d frontend traefik mailpit coturn
"${COMPOSE[@]}" stop auth chat realtime >/dev/null
bash "$SCRIPT_DIR/migrate-test.sh" "$PROJECT" docker-compose.e2e-parallel.yml
"${COMPOSE[@]}" exec -T redis redis-cli -n 1 FLUSHDB >/dev/null
printf '%s\n' 'Password123!' | "${COMPOSE[@]}" run -T --rm --no-deps auth /usr/bin/service admin create --email e2e-admin@example.test --display-name "E2E Admin"
"${COMPOSE[@]}" run -T --rm --no-deps auth /usr/bin/service admin cutover-browser-v3 --confirm-maintenance --confirm-global-signout
"${COMPOSE[@]}" up -d --wait --wait-timeout 60 --force-recreate auth chat realtime >/dev/null
"${COMPOSE[@]}" run --rm -v "$ARTIFACT_ROOT:/e2e/test-results" \
  -v "$ROOT_DIR/e2e/visual-baselines:/e2e/visual-baselines:ro" e2e npm run test -- \
  tests/auth-v3-cutover.spec.ts tests/auth-v3-release-artifact.spec.ts tests/auth-v3-real-session.spec.ts
printf 'V3 cutover and release artifact acceptance passed. Artifacts: %s\n' "$ARTIFACT_ROOT"
