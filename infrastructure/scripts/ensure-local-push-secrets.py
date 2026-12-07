#!/usr/bin/env python3
"""Fill missing local push and OTP secrets without rewriting existing .env values."""

from pathlib import Path
import secrets
import os
import tempfile


env_file = Path(__file__).resolve().parents[1] / ".env"
lines = env_file.read_text(encoding="utf-8").splitlines() if env_file.exists() else []
values = {
    line.partition("=")[0]: line.partition("=")[2].strip()
    for line in lines
    if "=" in line and not line.lstrip().startswith("#")
}
current = values.get("PUSH_SUBSCRIPTION_ENCRYPTION_CURRENT_VERSION", "v1") or "v1"
updates = {}
if not values.get("LOGIN_OTP_LOCAL_MAILPIT"):
    updates["LOGIN_OTP_LOCAL_MAILPIT"] = "true" if values.get("SMTP_HOST", "mailpit") == "mailpit" else "false"
needed = ["PUSH_SUBSCRIPTION_ENCRYPTION_KEY_V1", "PUSH_SUBSCRIPTION_FINGERPRINT_KEY", "LOGIN_OTP_VERIFIER_KEY", "LOGIN_OTP_BUDGET_KEY", "E2E_LOGIN_OTP_VERIFIER_KEY", "E2E_LOGIN_OTP_BUDGET_KEY"]
if current == "v2":
    needed.append("PUSH_SUBSCRIPTION_ENCRYPTION_KEY_V2")
for key in needed:
    value = values.get(key, "")
    # Generate only absent/empty values. Never rotate a stable local secret as
    # a side effect of stack startup; malformed values are surfaced by service config.
    if not value:
        updates[key] = secrets.token_hex(32)

if updates:
    updated = []
    seen = set()
    for line in lines:
        key, separator, _ = line.partition("=")
        if separator and key in updates:
            updated.append(f"{key}={updates[key]}")
            seen.add(key)
        else:
            updated.append(line)
    updated.extend(f"{key}={value}" for key, value in updates.items() if key not in seen)
    content = "\n".join(updated) + "\n"
    env_file.parent.mkdir(parents=True, exist_ok=True)
    descriptor, temporary = tempfile.mkstemp(prefix=".env.", dir=env_file.parent)
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8") as output:
            output.write(content)
        os.chmod(temporary, 0o600)
        os.replace(temporary, env_file)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)
