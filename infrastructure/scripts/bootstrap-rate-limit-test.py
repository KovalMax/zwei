#!/usr/bin/env python3
"""Verify bootstrap receives a dedicated per-source-IP Traefik limiter."""
from pathlib import Path
import re

ROOT = Path(__file__).resolve().parents[2]
CASES = (
    (
        ROOT / "infrastructure/traefik/dynamic.yml",
        "cookie-bootstrap",
        "cookie-bootstrap-rate-limit",
        "cookie-bootstrap-response-headers",
        ("auth", "admin-auth"),
        "auth.localhost",
        "kyc.localhost",
    ),
    (
        ROOT / "infrastructure/production/traefik/dynamic.yml",
        "zwei-cookie-bootstrap",
        "zwei-cookie-bootstrap-rate-limit",
        "zwei-cookie-bootstrap-response-headers",
        ("zwei-auth", "zwei-admin-auth"),
        "auth.chat.false.tel",
        "kyc.chat.false.tel",
    ),
)


def block(text: str, section: str, key: str) -> str:
    start = text.index(f"  {section}:")
    tail = text[start + len(f"  {section}:") :]
    match = re.search(rf"(?m)^    {re.escape(key)}:\s*$", tail)
    if not match:
        raise AssertionError(f"missing {section}.{key}")
    body = tail[match.end() :]
    next_entry = re.search(r"(?m)^    [A-Za-z0-9_-]+:", body)
    return body[: next_entry.start()] if next_entry else body


for path, router, middleware, response_headers, auth_routes, auth_host, kyc_host in CASES:
    text = path.read_text()
    routers = text[text.index("  routers:") :]
    route = block(routers, "routers", router)
    assert f"Host(`{auth_host}`)" in route and f"Host(`{kyc_host}`)" in route, path
    assert "Path(`/api/auth/v3/cookies/bootstrap`)" in route, path
    assert "priority: 120" in route and middleware in route and response_headers in route, path
    assert route.index(response_headers) < route.index(middleware), "response-header middleware must wrap the limiter"

    middlewares = text[text.index("  middlewares:") : text.index("  routers:")]
    policy = block(middlewares, "middlewares", middleware)
    assert "average: 5" in policy and "period: 1m" in policy and "burst: 10" in policy, path
    assert "ipStrategy:" not in policy, "bootstrap limiter must not trust forwarded client IPs"
    response_policy = block(middlewares, "middlewares", response_headers)
    assert 'Retry-After: ""' in response_policy, path
    for auth_router in auth_routes:
        assert response_headers not in block(routers, "routers", auth_router), (path, auth_router)

print("bootstrap source-IP rate-limit configuration passed")
