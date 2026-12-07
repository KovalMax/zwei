# Auth v3 wire contract and rollout guard

Auth wires the complete v3 backend only when `AUTH_V3_ACTIVATION_READY=true`
and the required configuration is present. Readiness and operation admission
then also require an authoritative primary-database epoch of 3. Migrations
leave epoch 2 active. See `infrastructure/production/DEPLOYMENT.md` for the
separate offline operator procedure; neither a deployment nor application
startup runs the cutover.

The optional process configuration is `AUTH_V3_COOKIE_BOOTSTRAP_KEY` (one
independently generated 32-byte key encoded as hex, shared by every Auth
replica) and `AUTH_V3_COOKIE_BINDINGS` (comma-separated
`https://<cookie-authority>=https://<browser-origin>` pairs, no paths). Each
origin must also be in `ALLOWED_ORIGINS`; each authority still passes the Auth
host policy and any applicable KYC IP check. Cookies do not isolate ports: two
bindings cannot share the same cookie hostname. Do not configure deployment
secrets or expose this surface before the coordinated rollout. Key changes
are not a bootstrap recovery mechanism.

The ledger requires the additive `0051_browser_cookie_ledger_admission`
migration. Suggested initial ceilings (also in `.env.dist`) are
`AUTH_V3_COOKIE_PROVISIONAL_LIMIT=10000`,
`AUTH_V3_COOKIE_CONFIRMED_LIMIT=10000`,
`AUTH_V3_COOKIE_RESERVATION_LIMIT=10000000`. There is no per-scope lifetime
reservation limit: a continuously refreshed session would otherwise exhaust a
small lifetime cap. Each bootstrap/tombstone and reservation consumes
irreversible lifetime capacity; reaching a ceiling requires an explicit
operational policy change, not cleanup or eviction. The first ready Auth
replica records its configured limits and current durable occupancy in the
database; all replicas must use identical values, and startup fails on a
database policy mismatch. The provisional counter covers unconfirmed rows,
including permanent abandoned tombstones; the expiry scrub only scrubs their
secret and never refunds this budget. First confirmation atomically transfers
one unit from provisional to confirmed occupancy. Confirmed scopes and
reservation records are durable and never time-deleted or evicted. At capacity new
bootstrap, confirmation, or reservation admissions fail closed; existing
bootstrap retries and existing in-flight state are unaffected.

The public bootstrap route has a separate Traefik source-IP limiter (5/minute,
burst 10), keyed by Traefik's transport peer address rather than
caller-supplied forwarding headers. This edge guard reduces unauthenticated
budget burning; it does not replace the database's cross-replica hard ceilings.
The existing per-browser cookie-slot capacity response remains HTTP 431 with
reason `browser_cookie_capacity` and keeps its current jar-recovery semantics.
The permanent global ledger ceiling instead returns HTTP 409 with reason
`browser_cookie_ledger_capacity`, no `Retry-After`, and no automatic retry
or fallback expectation. Clearing browser cookies cannot refund the global
durable quota. A denied bootstrap, confirmation, or reservation admission is
rejected before credential issuance or existing-session mutation; the denial
does not revoke, replace, or otherwise mutate existing sessions. An operator
must explicitly expand the durable admission policy to recover from a global
ceiling. Traefik's rate-limit response is distinct (HTTP 429). V3 remains
disabled until operational acceptance.

## Staged wire surface

All paths below are under `/api/auth/v3/cookies/`. Use `POST`, an exact JSON
object with string fields, credentialed requests, and the configured HTTPS
origin and authority. The responses are `no-store`. Neither scope, refresh,
nor deletion-receipt capabilities are returned in JSON or URLs. The UI
supplies explicit selectors: `scope_id` is not a credential and `cookie_name`
is not a refresh token.

| Route | Request fields | Success |
|---|---|---|
| `bootstrap` | `bootstrap_id` (securely generated v4 UUID) | `200` with `scope_id`; a provisional result sets a selector-specific cookie that expires at the DB confirmation deadline. A confirmed scope never reissues from a bootstrap ID alone. |
| `confirm` | `scope_id` | `204` after a separate cookie echo authenticates the selected scope. First confirmation sets a different, selector-specific confirmed cookie and expires only its provisional cookie. Reconfirming an echoed confirmed cookie does not renew it. |
| `observe` | `scope_id`, `cookie_name` | `200` with `newly_observed`; does not authorize or change a session. |
| `reserve` | `scope_id`, `request_id`, `purpose`, `browser_id`, `generation`, and `cookie_name` only for `rotation` | `201` with `deadline`; the reservation cannot issue a proof on its own. |
| `status` | `scope_id` | `200` with `pending`, `unseen`, `observed`, `deleting`; no proof or session details. |
| `request/status` | `scope_id`, `request_id`, `purpose`, `browser_id`, `generation` | `200` with `state`: `pending`, `unavailable`, `committed_unconfirmed`, or `committed_present`. Only `committed_present` includes `cookie_name`, and only on echo of the exact committed proof. |
| `retire` | `scope_id`, `cookie_name` | `200` with the deletion-send `deadline`, exact proof-cookie deletion, and an HttpOnly receipt cookie for that scope and name. Each selected scope may present at most eight outstanding receipts before using confirmation or waiting for their 24-hour browser expiry. A delayed acknowledgment may still confirm after the send window; expiry itself never refunds a debit. |
| `retire/confirm` | `scope_id`, `cookie_name` | `204` after the receipt cookie is echoed and a complete parsed header does not contain the target name; only then does the ledger refund the debit. |
| `retire/expired` | `scope_id`, `cookie_name` | `204` only for an observed once-issued proof with an expired primary session and a complete snapshot without that name. Unseen proofs remain charged. |
| `scope/conflict` | `scope_id` to keep, `discard_scope_id` | `204` with deletion of only the discarded scope's cookies. Both scopes must be explicitly echoed and the discarded scope must have no possible issuance. |

Reservation purposes are `password`, `invitation`, `setup`, `otp`, and
`rotation`. All v3 cookies use Secure, HttpOnly, SameSite=None, and host-only
`__Host-` names with path `/`; legacy names are never observed or deleted by
these routes. A malformed, oversized, or ambiguous cookie snapshot cannot
confirm retirement. A lost or ambiguous response is not proof of absence.
The front-end owner must persist a pending attempt before dispatch and
explicitly select its scope. It must not mint another bootstrap after an
ambiguous response. An authoritative `scope_bootstrap_expired` outcome
clears only that attempt's provisional cookie and permits recovery with a
fresh durable attempt if no competing scope remains.

## Session and OTP routes

These are under `/api/auth/v3/`, with the same credentialed JSON POST
boundary. `readiness` takes `{}` and returns only `{"ready":boolean}`;
unavailable, malformed, or anything other than `true` means disabled.
`login/code/availability` takes `{}` and returns `{"enabled":boolean}`;
OTP is chat-origin only. The session writers below share
`scope_id`, `request_id`, `browser_id`, and `generation`:

| Route | Additional fields | Result |
|---|---|---|
| `login` | `email`, `password`, `device_id`, optional `device_name` | `200`, epoch-3 access token and non-secret refresh cookie name |
| `register/invitation` | `email`, `password`, `display_name`, `device_id`, `invitation_code`, optional `device_name` | Same session result |
| `activate/setup` | `token`, `password`, `device_id`, optional `device_name` | Same session result |
| `login/code/verify` | `challenge_id`, `code`, `device_id`, optional `device_name` | Same session result; exact `422` / `wrong_code` is request-local |
| `refresh` | `cookie_name` | Same session result for the explicitly selected binding |
| `logout`, `logout/retry` | `subject`, `cookie_name`, `mode: "account_wide"` | `204`; retry is proof-bound and read-only |

`register` takes `email`, `display_name`, `device_id`, and optional
`device_name`; it returns `202` / `{"status":"pending"}` without a scope
or cookie. `login/code/request` takes `scope_id`, `email`, and `device_id`
and returns `202` plus the `challenge_id`. The server derives OTP proof
from the confirmed scope; no dedicated OTP cookie or raw proof is sent.
`login/code/fence` and `login/code/restart` both take `scope_id`,
`challenge_id`, and `device_id`. A fence `204` invalidates only the
challenge and a head tagged by it. Restart `204` proves the known
challenge cannot redeem after expiry, not that any issued head was
revoked. An active restart returns `409` / `challenge_not_expired` with
bounded `Retry-After`. Wrong scope, wrong device, and a missing retained
marker never confirm recovery.

Each issuer consumes its reservation with the epoch-3 head, session, and
proof in one transaction. Refresh revokes the prior proof without deleting
its cookie; retirement is a separate workflow. After an ambiguous write,
never replay issuance. `committed_present` can inform a deliberate new
rotation using a fresh reservation, but does not prove the head is still
live. The other statuses never authorize rotation or imply a delayed write
cannot arrive. Neither status nor OTP recovery issues credentials.

Verification of the irreversible race fixture requires a newly migrated,
isolated `zwei_v3_issuance_test` database, explicitly provided via
`ZWEI_V3_DISPOSABLE_DATABASE_URL` when running
`go test ./services/auth/internal/persistence/postgres -run TestBrowserV3SessionsFullSchema`
inside the Compose Go container. Do not point that test at an existing or
shared database.

## Before cutover

- Connect the staged frontend API to the actual Auth UI/token owner and
  verify clients never fall back to v2 during or after the offline cutover.
- Prove a single durable bootstrap owner across tabs and ambiguous handoffs.
  The ledger binds a bootstrap identity, not a physical cookie jar. A
  cookie-less concurrent request with a different bootstrap ID can still
  provision another provisional scope; delayed responses cannot overwrite
  the confirmed cookie. Competing confirmations are rejected when visible;
  concurrently confirmed scopes are unusable together, not aggregated.
  Browser multi-tab, cookie-loss, expiry and recovery policy, rate/retention
  limits, and physical jar capacity remain rollout gates.
- Verify through the actual HTTPS proxy and supported browsers that all
  `Cookie` fields and `Set-Cookie` headers are preserved, host and origin
  rules are enforced, and interrupted issuance/retirement fails closed.
  Neither the isolated HTTP tests nor this document authorizes applying
  migrations, flipping the epoch, or signing out live users now.
