#!/usr/bin/env python3
"""Verify E2E isolation and OTP settings using resolved Compose models."""

import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile


ROOT = Path(__file__).resolve().parent.parent
groups = ROOT / "scripts" / "e2e-groups.sh"
subprocess.run(
    [
        "bash",
        "-c",
        'source "$1"; e2e_spec_assignments_are_unique "${E2E_CHAT_SPECS[@]}" "${E2E_OTHER_SPECS[@]}"',
        "e2e-groups-test",
        str(groups),
    ],
    check=True,
)
duplicate_assignments = subprocess.run(
    [
        "bash",
        "-c",
        'source "$1"; e2e_spec_assignments_are_unique tests/a.spec.ts tests/a.spec.ts',
        "e2e-groups-test",
        str(groups),
    ],
    check=False,
)
assert duplicate_assignments.returncode != 0, "parallel E2E assignments must reject duplicate specs"
override = "docker-compose.override.yml"
if not (ROOT / override).exists():
    override = "docker-compose.override.dist.yml"
BASE_FILES = ["docker-compose.yml", override]
PARALLEL_FILES = BASE_FILES + [
    "docker-compose.test.yml",
    "docker-compose.e2e-parallel.yml",
]
V3_FILES = PARALLEL_FILES + ["docker-compose.e2e-v3.yml", "docker-compose.e2e-v3-artifact.yml"]
V3_RUNNER = ROOT / "scripts" / "e2e-v3-artifact.sh"

# Exercise the real local generator without touching the developer's .env.
with tempfile.TemporaryDirectory(prefix="zwei-e2e-config-") as directory:
    fixture = Path(directory)
    (fixture / "scripts").mkdir()
    generator = fixture / "scripts" / "ensure-local-push-secrets.py"
    shutil.copyfile(ROOT / "scripts" / generator.name, generator)
    subprocess.run(["python3", str(generator)], check=True)
    env_file = fixture / ".env"
    generated = dict(line.split("=", 1) for line in env_file.read_text().splitlines())
    subprocess.run(["python3", str(generator)], check=True)
    assert env_file.read_text() == "".join(f"{key}={value}\n" for key, value in generated.items())
    assert env_file.stat().st_mode & 0o777 == 0o600

with tempfile.TemporaryDirectory(prefix="zwei-existing-env-") as directory:
    fixture = Path(directory)
    (fixture / "scripts").mkdir()
    generator = fixture / "scripts" / "ensure-local-push-secrets.py"
    shutil.copyfile(ROOT / "scripts" / generator.name, generator)
    env_file = fixture / ".env"
    env_file.write_text(
        "# preserve operator notes\nJWT_SECRET=operator-value\n"
        "LOGIN_OTP_VERIFIER_KEY=stable-verifier\n"
        "LOGIN_OTP_BUDGET_KEY=stable-budget\n"
        "CUSTOM_VALUE=keep exact spacing  \n"
    )
    subprocess.run(["python3", str(generator)], check=True)
    preserved = env_file.read_text()
    assert preserved.startswith(
        "# preserve operator notes\nJWT_SECRET=operator-value\n"
        "LOGIN_OTP_VERIFIER_KEY=stable-verifier\n"
        "LOGIN_OTP_BUDGET_KEY=stable-budget\n"
        "CUSTOM_VALUE=keep exact spacing  \n"
    )
    subprocess.run(["python3", str(generator)], check=True)
    assert env_file.read_text() == preserved

test_keys = [generated["E2E_LOGIN_OTP_VERIFIER_KEY"], generated["E2E_LOGIN_OTP_BUDGET_KEY"]]
local_keys = [generated["LOGIN_OTP_VERIFIER_KEY"], generated["LOGIN_OTP_BUDGET_KEY"]]
assert len(set(test_keys + local_keys)) == 4
assert all(len(value) == 64 and len(bytes.fromhex(value)) == 32 for value in test_keys + local_keys)


def config(project, files, hostile_smtp=False, artifact=None):
    env = os.environ.copy()
    for key in ("LOGIN_OTP_VALIDATORS_READY", "LOGIN_OTP_LOCAL_MAILPIT"):
        env.pop(key, None)
    env.update(
        E2E_NETWORK_SUBNET="172.30.10.0/24",
        E2E_TRAEFIK_IP="172.30.10.250",
        E2E_COTURN_IP="172.30.10.251",
        E2E_RUNNER_IMAGE="e2e-config-test:local",
        E2E_LOGIN_OTP_VERIFIER_KEY=test_keys[0],
        E2E_LOGIN_OTP_BUDGET_KEY=test_keys[1],
        E2E_V3_COOKIE_BOOTSTRAP_KEY="ab" * 32,
        SMTP_USERNAME="e2e-credential-sentinel-user",
        SMTP_PASSWORD="e2e-credential-sentinel-password",
    )
    if artifact is not None:
        env["E2E_FRONTEND_CONFIGURATION"] = "e2e-auth-v3"
        env["E2E_V3_PRODUCTION_APP"] = str(artifact)
    command = ["docker", "compose", "-p", project, "--env-file", ".env.dist"]
    with tempfile.TemporaryDirectory(prefix="zwei-e2e-smtp-") as directory:
        fixture = Path(directory) / "smtp.yml"
        fixture.write_text(
            "services:\n  auth:\n    environment:\n"
            "      SMTP_USERNAME: ${SMTP_USERNAME}\n"
            "      SMTP_PASSWORD: ${SMTP_PASSWORD}\n"
        )
        for file in files:
            if hostile_smtp and file == "docker-compose.test.yml":
                command.extend(["-f", str(fixture)])
            command.extend(["-f", file])
        command.extend(["config", "--format", "json"])
        return json.loads(subprocess.check_output(command, cwd=ROOT, env=env))


def mounts(model):
    return {mount["target"]: mount for mount in model["services"]["frontend"]["volumes"]}


dev = config("zwei", BASE_FILES)
serial = config("e2eserial", BASE_FILES + ["docker-compose.test.yml"], hostile_smtp=True)
first = config("e2econfiga", PARALLEL_FILES, hostile_smtp=True)
second = config("e2econfigb", PARALLEL_FILES, hostile_smtp=True)
with tempfile.TemporaryDirectory(prefix="zwei-v3-artifact-") as directory:
    v3 = config("e2ev3config", V3_FILES, artifact=directory)
    assert v3["services"]["frontend"]["command"][-1] == "--configuration=e2e-auth-v3"
    v3_harness = (ROOT / "scripts" / "e2e-v3-artifact.sh").read_text()
    assert "--output-path dist/e2e-v3-harness" in v3_harness
    e2e = v3["services"]["e2e"]
    assert e2e["environment"]["E2E_V3_PRODUCTION_APP"] == "/production-v3-app"
    artifact_mount = next(mount for mount in e2e["volumes"] if mount["target"] == "/production-v3-app")
    assert artifact_mount["source"] == directory and artifact_mount["read_only"]
    assert e2e["environment"]["E2E_FIXTURE_DATABASE"] == "messenger_test"
    assert v3["services"]["auth"]["environment"]["DATABASE_URL"].endswith("@database:5432/messenger_test?sslmode=disable")
    assert v3["services"]["auth"]["environment"]["REDIS_URL"] == "redis://redis:6379/1"
    auth = v3["services"]["auth"]["environment"]
    assert auth["AUTH_V3_ACTIVATION_READY"] == "true"
    bootstrap_key = auth["AUTH_V3_COOKIE_BOOTSTRAP_KEY"]
    assert len(bootstrap_key) == 64 and len(bytes.fromhex(bootstrap_key)) == 32
    assert bootstrap_key not in test_keys + local_keys
    assert auth["AUTH_V3_COOKIE_BINDINGS"] == (
        "https://auth.localhost=https://chat.localhost,"
        "https://kyc.localhost=https://kyc.localhost"
    )
    assert all(not service.get("ports") for service in v3["services"].values())
    assert dev["services"]["auth"]["environment"].get("AUTH_V3_ACTIVATION_READY", "false") != "true"

runner = V3_RUNNER.read_text()
required_runner_steps = [
    '"${COMPOSE[@]}" stop auth chat realtime >/dev/null',
    'bash "$SCRIPT_DIR/migrate-test.sh"',
    'admin cutover-browser-v3 --confirm-maintenance --confirm-global-signout',
    '"${COMPOSE[@]}" up -d --wait --wait-timeout 60 --force-recreate auth chat realtime',
]
positions = [runner.find(step) for step in required_runner_steps]
assert all(position >= 0 for position in positions), "v3 runner must stop services, migrate, cut over, then start"
assert positions == sorted(positions), "v3 cutover must run after migrations while auth/chat/realtime are stopped"
stop_command = required_runner_steps[0]
assert f"{stop_command} ||" not in runner, "failed service stop must abort before migration and cutover"
assert "set -Eeuo pipefail" in runner, "v3 runner must fail closed on a stop error"
assert "secrets.token_hex(32)" in runner, "v3 E2E must use an ephemeral bootstrap key"
assert "--output-path dist/e2e-v3-harness" in runner, "harness build must not overwrite supplied production artifact"
assert "tests/auth-v3-real-session.spec.ts" in runner, "v3 artifact acceptance must include the real-session flow"

# Production builds must not run inside a live `ng serve` container. Both
# commands share Angular's `.angular` cache; concurrent cache writers can make
# Vite return 504 for every optimized dependency and leave a blank browser page.
parallel_runner = (ROOT / "scripts" / "e2e-parallel.sh").read_text()
serial_runner = (ROOT / "scripts" / "e2e.sh").read_text()
pwa_builder = (ROOT / "scripts" / "e2e-pwa-build.sh").read_text()
v3_runner = (ROOT / "scripts" / "e2e-v3-artifact.sh").read_text()
assert 'run -T --rm --no-deps frontend npm run build -- --configuration production' in parallel_runner
assert parallel_runner.index('run -T --rm --no-deps frontend npm run build') < parallel_runner.index(
    'up -d database frontend traefik mailpit redis coturn'
), "parallel production build must finish before the frontend dev server starts"
assert 'run -T --rm --no-deps frontend npm run build' in pwa_builder
assert serial_runner.index("run -T --rm --no-deps frontend npm run build") < serial_runner.index(
    "up -d frontend traefik mailpit"
), "serial production build must finish before the frontend dev server starts"
assert v3_runner.index("run -T --rm --no-deps frontend npm run build") < v3_runner.index(
    'up -d frontend traefik mailpit coturn'
), "v3 harness build must finish before the frontend dev server starts"
frontend_readiness = serial_runner.rindex("wait_for_frontend_application")
playwright_execution = serial_runner.index('E2E_PHASE="Playwright execution"')
assert frontend_readiness < playwright_execution, (
    "isolated v3 suites must wait for Angular to render before starting Playwright"
)
assert "Angular frontend did not render after retries" in serial_runner
assert "exec -T frontend" not in pwa_builder, "PWA builds must not run inside the live frontend container"
for sensitive_spec in ("auth-v3-cutover.spec.ts", "auth-v3-release-artifact.spec.ts", "auth-v3-real-session.spec.ts"):
    source = (ROOT.parent / "e2e" / "tests" / sensitive_spec).read_text()
    assert "trace: 'off'" in source and "screenshot: 'off'" in source, (
        f"{sensitive_spec} must not retain credential-bearing automatic artifacts"
    )
assert dev["services"]["auth"]["environment"]["LOGIN_OTP_VALIDATORS_READY"] == "false"
for model in (serial, first, second):
    auth = model["services"]["auth"]["environment"]
    assert auth["LOGIN_OTP_VALIDATORS_READY"] == "true"
    assert auth["LOGIN_OTP_LOCAL_MAILPIT"] == "true"
    assert auth["SMTP_HOST"] == "mailpit" and auth["SMTP_PORT"] == "1025"
    assert not auth.get("SMTP_USERNAME") and not auth.get("SMTP_PASSWORD")
    verifier = auth["LOGIN_OTP_VERIFIER_KEY"]
    budget = auth["LOGIN_OTP_BUDGET_KEY"]
    assert len(verifier) == len(budget) == 64 and verifier != budget
    assert len(bytes.fromhex(verifier)) == len(bytes.fromhex(budget)) == 32

# Resolve production with the example defaults, never with the caller's secrets.
production_env = {key: value for key, value in os.environ.items()
                  if key in ("PATH", "HOME", "DOCKER_CONFIG", "DOCKER_HOST")}
for service in ("AUTH", "CHAT", "REALTIME", "FRONTEND", "MIGRATOR"):
    production_env[f"IMAGE_{service}"] = "example.invalid/test:latest"
production = json.loads(subprocess.check_output(
    ["docker", "compose", "-p", "e2eproductionconfig",
     "--env-file", "production/.env.example",
     "-f", "production/docker-compose.yml", "config", "--format", "json"],
    cwd=ROOT, env=production_env,
))
production_auth = production["services"]["auth"]["environment"]
assert production_auth["AUTH_V3_ACTIVATION_READY"] == "false"
assert not production_auth.get("AUTH_V3_COOKIE_BOOTSTRAP_KEY")
assert not production_auth.get("AUTH_V3_COOKIE_BINDINGS")
assert production_auth["LOGIN_OTP_VALIDATORS_READY"] == "false"
assert production_auth.get("LOGIN_OTP_LOCAL_MAILPIT", "false") == "false"
assert production_auth["SMTP_HOST"] != "mailpit"

dev_mounts = mounts(dev)
assert "/app/.angular" not in dev_mounts, "development cache mount changed"
assert dev_mounts["/app"]["type"] == "bind"
assert dev_mounts["/app/node_modules"]["type"] == "volume"

cache_names = []
for project, model in (("e2econfiga", first), ("e2econfigb", second)):
    frontend = mounts(model)
    assert frontend["/app"] == dev_mounts["/app"], "source bind changed"
    assert frontend["/app/node_modules"]["type"] == "volume"
    node_modules = frontend["/app/node_modules"]["source"]
    assert node_modules == dev_mounts["/app/node_modules"]["source"]
    assert model["volumes"][node_modules]["name"] == f"{project}_{node_modules}"
    cache = frontend["/app/.angular"]
    assert cache["type"] == "volume"
    volume = model["volumes"][cache["source"]]
    assert not volume.get("external", False)
    assert volume["name"] == f"{project}_e2e-angular-cache"
    cache_initializer = model["services"]["angular-cache-init"]
    assert cache_initializer["user"] == "0:0"
    assert "chown -R" in cache_initializer["command"][-1]
    assert any(mount["source"] == cache["source"] for mount in cache_initializer["volumes"])
    assert model["services"]["frontend"]["depends_on"]["angular-cache-init"]["condition"] == (
        "service_completed_successfully"
    )
    cache_names.append(volume["name"])
assert cache_names[0] != cache_names[1], "parallel caches are shared"
print("E2E OTP and parallel frontend cache configuration checks passed.")
