# Production deployment and shared edge

This runbook describes the production edge migration and ongoing automated
release path. Local development continues to use
`infrastructure/docker-compose.yml`; this directory contains the separate
ARM64 production application Compose setup.

## Before the first release

Provision a Linux ARM64 VM with Docker Engine, the Docker Compose plugin, and
`rsync`. Point the production hostnames at the VM and allow TCP 80/443, TURN
TCP/UDP 3478, and UDP 49160–49200. The app uses `chat.false.tel`,
`kyc.chat.false.tel`, `auth.chat.false.tel`, `api.chat.false.tel`,
`ws.chat.false.tel`, and `turn.chat.false.tel`; change the deployment
configuration and edge policy together if using other hostnames.

Set `DEPLOY_PATH` to the absolute path of a dedicated deployment directory; it
may be outside `/opt/zwei`. The release workflow rejects relative paths and
unsafe path syntax, then verifies the remote canonical path before running its
destructive sync. The directory must be owned by the deploy user and must be
provisioned before the first release (the deploy user must be able to create a
child directory when one is selected). The release workflow synchronizes
`infrastructure/production/` there with
`rsync --delete`, excluding only `.env` and `.deploy.env`; do not store unrelated
files or data in that directory. Create a VM-owned `.env` from `.env.example`.
Protect it and never commit its values. Configure registry access on the VM if
the GHCR packages are private.

## Shared Traefik edge

The edge Compose project (`compose.yaml` and `Makefile` from the shared-traefik
configuration) should be copied to `~/traefik/` on the VM; it alone owns host
ports 80/443, the Let's Encrypt resolver, and certificate storage. It must create a
Docker network named `public-edge` on a subnet that does not overlap any VM
network. The configuration in this repository assumes `172.30.0.0/24` with the
Traefik container fixed at `172.30.0.250`. Set
`TRUSTED_PROXY_CIDRS=172.30.0.250/32` in Zwei's VM `.env`; this value must match
the actual central Traefik address. If you choose another subnet/address,
update the Compose network, this setting, and the Horizon integration contract
together.

Use the same VM account for the edge Compose project and the app release
workflows so their `~/traefik/dynamic/` paths refer to one directory. Configure
Traefik's file provider to watch `~/traefik/dynamic/` (mounted into the container
as a directory, with watching enabled). Keep the project route files separate:
the Zwei release workflow atomically installs
`infrastructure/production/traefik/dynamic.yml` as `zwei.yml`; Horizon installs
its own `horizon.yml`. Do not use `rsync --delete` against the shared route
directory. The central Compose project must also mount the KYC htpasswd file
read-only at `/run/secrets/kyc.htpasswd` for the existing KYC Basic Auth
middleware. Keep that host file and the central Traefik `.env` outside both app
deployment directories.

For the first migration, use a maintenance window. The current Zwei-owned
Traefik still holds ports 80/443 and its app containers are on the old
`zwei_edge` network. The cutover requires a short period of unavailable public
routes. Prepare and validate the central Compose project first; reuse the
existing Docker volume `zwei_traefik-acme` for ACME state so certificates are
retained. Stage both route files into `~/traefik/dynamic/` before starting the
new proxy. Then run these targeted steps:

1. From Zwei's current VM deployment directory, stop and remove only its old
   Traefik service while the old Compose file still defines it:

   ```sh
   docker compose stop traefik
   docker compose rm -f traefik
   ```

2. Start the standalone Traefik Compose project. The application services are
   still on `zwei_edge`, so routes may return 502 until their next deploy.
3. Deploy the updated Zwei release so its application containers join
   `public-edge`, then deploy Horizon. Verify health endpoints, HTTPS
   certificates, and KYC Basic Auth.

Do not run `docker compose down -v` or remove either application's
database/Redis volumes. The release workflows never stop or reconfigure the
standalone Traefik project.

Set up the GitHub `production` environment:

- Secrets: `DEPLOY_HOST`, `DEPLOY_KNOWN_HOSTS` (verified host key),
  `DEPLOY_SSH_PRIVATE_KEY`.
- Variables: `DEPLOY_USER`, `DEPLOY_PATH`.

Use independent random values for application and TURN secrets. Set the same
push encryption and fingerprint keys and VAPID public key for Auth and
Realtime; only Realtime receives the VAPID private key and subject. See
`docs/push-fingerprint-key-operations.md` for the push fingerprint-key
invariant. Keep `GIPHY_API_KEY` in the Auth VM environment only. Do not place
application/runtime secrets in GitHub variables, build arguments, or browser
configuration.

## Email-code login rollout and capacity

### Independent sign-in cutover

Password sign-in, invitation registration and OTP verification create independent
browser heads only. Password or invitation requests without explicit
`"mode":"independent"` receive `409` with `reason:"client_upgrade_required"`;
OTP verification rejects replacement mode. They do not select, revoke or clear
an ambient head. Upgrade the frontend and require old tabs to reload before
reopening sign-in; do not silently retry a rejected request in legacy mode.

Use a maintenance window: stop admission and drain **all** old Auth issuers and
in-flight sign-ins before starting new Auth replicas; deploy marker-aware Auth,
Chat and Realtime validators and the compatible frontend before enabling OTP.
For an existing deployment, the user has authorized an optional one-time global
session invalidation during that window. If the operator chooses it, first
coordinate and back up data, then atomically increment every user's
`session_version`, revoke existing session rows and remove push subscriptions;
all users must sign in again and re-enroll push. Do not run this destructive
operation automatically or assume an existing production database. Do not
manually clear marker tags. Rollback must not reintroduce old ambient-head
issuers or validators; keep keys and recovery-capable code until intents expire.

Independent issuance does not adopt ambient cookies. At the bounded cookie
limit, Auth may delete only observed name-bound cookies whose hashes are absent
from both the primary session and browser-head tables; referenced proofs,
including expired/revoked rows, are retained. Cleanup never revokes a session.
If the header is too large or no safely removable proof frees a slot, Auth
returns `431` with `reason:"browser_cookie_capacity"` before mutation. The UI
must offer explicit browser-cookie recovery and warn that other sessions can
remain active; proxy-level header rejection may occur before Auth can respond.

Email-code login is disabled unless two independent OTP keys are configured
and `LOGIN_OTP_VALIDATORS_READY=true`. Keep the flag false while applying
migrations and deploying **all** marker-aware Auth, Chat and Realtime replicas;
old validators do not reject fenced heads. Only enable it after confirming that
no old validator can serve traffic. Password login remains available when the
flag is false or the keys are absent. Production SMTP for login codes requires
verified STARTTLS and SMTP authentication; the Mailpit exception is local only.
Stop and drain all older OTP issuers before applying the upgrade: an initially
empty delivery ledger cannot account for mail sent concurrently by old code.
When recent earlier issuance is detected, the upgrade conservatively reserves
the global delivery capacity for one minute; requests receive a uniform `503`
rather than a challenge that cannot be sent.
For rollback, set `LOGIN_OTP_VALIDATORS_READY=false` but retain both unchanged
OTP keys, the marker-aware validators and the migrated schema while pending
verification intents can still need fence/restart recovery. Availability then
reports disabled and new code requests/verifications fail closed, while those
recovery operations remain available. Removing or rotating keys early can make
proof-bound recovery unavailable; restart remains fail-closed on errors.

All Auth replicas issuing browser access tokens must use an access lifetime no
longer than one hour. Auth, PostgreSQL and every token verifier must remain
within five minutes of each other; a detected Auth/PostgreSQL skew or an
unattested old rotation conservatively retains an infinite cleanup horizon.
During the proof window, a fenced marker denies the matching generation without
account-wide revocation. The proof window lasts until the later of one hour from
creation or the challenge's actual expiry. After that window, bounded maintenance detaches
unfenced markers without disturbing active bearer, refresh or open-socket
sessions; fenced generations are closed before their marker is removed. Existing
open WebSockets revalidate periodically rather than disconnecting immediately.

Operators can inspect aggregate capacity without printing identities or proofs:

```sh
docker compose exec -T database sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB"' <<'SQL'
SELECT (SELECT count(*) FROM sessions WHERE otp_challenge_id IS NOT NULL) AS bindings,
       (SELECT count(*) FROM login_otp_fence_records) AS markers,
       (SELECT count(*) FROM login_otp_restart_barriers) AS restart_barriers,
       (SELECT count(*) FROM login_otp_delivery_events) AS delivery_events,
       (SELECT count(*) FROM login_otp_recipient_events) AS recipient_events,
       (SELECT count(*) FROM login_otp_reservation_cooldowns) AS reservation_cooldowns,
       (SELECT count(*) FROM login_otp_legacy_id_guards) AS legacy_id_guards,
       (SELECT count(*) FROM login_otp_recovery_events) AS recovery_events,
       (SELECT count(*) FROM browser_auth_heads WHERE otp_fence_id IS NOT NULL
          AND otp_access_cleanup_after = 'infinity'::timestamptz) AS unattested_heads,
       (SELECT count(*) FROM browser_auth_heads h JOIN login_otp_fence_records f
          ON f.challenge_id=h.otp_fence_id
          WHERE f.created_at <= clock_timestamp() - interval '1 hour') AS attached_past_proof_window;
SQL
```

Binding, marker, restart-barrier, delivery-event, recipient-event and public
cooldown caps are respectively 65,536, 67,584, 2,048, 512, 16,384 and 4,096.
At capacity, requests fail closed; record-cap
denials schedule bounded cleanup and delivery reservation prunes expired slots.
Do not manually delete markers or clear head tags, since that can revive a fenced
session. Investigate sustained capacity or unattested heads and confirm the
replica/clock cutover before any operator intervention. OTP is not end-to-end
encrypted and email delivery is best-effort; do not log codes or proof cookies.
Issuance admission and delivery-slot reservations are each bounded globally
(24/minute), including decoy requests. Delivery saturation returns a uniform
`503` before allocating a challenge. A keyed recipient is limited to **three
delivery reservations**, not SMTP attempts, per rolling hour. Reservations
are retained for decoys, failed handoffs and failed sends. Actual SMTP attempts
can be shifted or bunched by asynchronous scheduling and are not guaranteed
to fit the reservation windows; review provider-side abuse controls separately.
Per-source admission is limited to 6/minute, and a keyed browser proof to 3
per 15 minutes, at least one minute apart for active/settled jobs. An attacker
can temporarily exhaust recipient or global quotas; password remains the fallback.

Each new unsent reservation starts pending for at most 25 seconds according to
PostgreSQL. A queued job is discarded if its monotonic queue age reaches 20
seconds before a worker begins preparation; preparation itself has a five-second
deadline. Settlement and replacement serialize across replicas. If handoff or
shutdown loses a pending job, its challenge is reclaimed in bounded batches but
the independent public cooldown and recipient/delivery reservations remain.
Reclamation replaces the unsent verifier with a keyed pseudonymous filler while
retaining the separate proof marker needed for recovery. No proof, verifier,
code, address or delivery outcome is kept in the cooldown.
Once a job is
settled for delivery, SMTP remains best-effort and an actual send failure can
still leave the code unavailable until challenge expiry. Fenced challenges and
settled codes are not removed by pending cleanup.
For the same keyed browser proof and address, every accepted reservation starts
a ten-minute cooldown regardless of eligibility, delivery, cancellation,
redemption or fencing. Resends receive `429` with `Retry-After` based only on
the reservation timestamp. `202` means accepted for best-effort handling, not
that mail was delivered. This preserves a usable earlier code and hides delivery
outcomes; if mail does not arrive, use password or wait for the cooldown.
The browser client serializes cookie operations across tabs. Direct concurrent
first requests without a shared proof cookie can create distinct challenges and
codes; each remains independently proof-bound, and the server does not claim a
strict single-challenge guarantee for that no-cookie race.
During an upgrade from an early OTP version, an active challenge without a
browser-budget key temporarily pauses new issuance uniformly until that
challenge expires or is fenced; existing verification/recovery stays available.
The first application of recipient limits pauses issuance and verification for
one conservative hour on an existing installation whose older history is
incomplete; fence/restart and password login remain available. Denied attempts
do not extend this cutover or recipient windows. Verification allows at most
five wrong attempts per challenge and enforces source (30/minute), global
(120/minute), and recipient (10 proof-valid attempts per rolling hour) limits.
The recipient check occurs before comparing correct, incorrect or malformed
codes. Proof-valid retries on exhausted, expired or fenced challenges count while
their marker remains, even if they cannot authenticate. An exhausted recipient
receives `429` and must wait or use password; there is no unauthenticated reset.
The first application of the reservation-cooldown migration also pauses issuance
uniformly for ten minutes if older issuance activity exists, because older
versions could discard evidence of a failed handoff. It also backfills linked
legacy challenges conservatively through their actual expiry. Migration reruns
do not extend the pause or backfill; password, fence and restart remain available.
An issued marker owns one proof-authorized fence and one expiry restart barrier;
neither first transition draws from an exhaustible global recovery quota. Storage
is bounded by the existing marker cap and issuance admissions. Invalid fence,
unknown-ID restart and idempotent recovery/probes have separate bounded lanes
(30/source/minute and 120/global/minute per lane), independent of verification
and first-time recovery. Each marker reserves one proof-authorized fence replay
per minute. Unauthenticated restart replays use only the shared lane and cannot
consume a marker-owned reservation; when that lane is saturated, confirmation
of a previously successful restart must wait. Database unavailability also
fails closed. Marker-backed barriers are retained until
their encoded deadline. Drain older OTP issuers throughout this upgrade: they
do not understand marker-backed restart barriers.
Legacy 0031/0032 challenge IDs are opaque rather than deadline-prefixed. Stop
and drain all older OTP issuers **and recovery operations** before migration
0046. It snapshots at most 67,584 pre-cutover markers as SHA-256 ID digests and
their actual expiries; no code or proof is stored. The snapshot is permanent but
finite and never grows in runtime. Above the cap, migration fails closed for
operator investigation. New issuers reject every snapshotted ID, so expired
legacy markers can be reclaimed normally instead of being pinned until 2106.
After reclamation, restart uses the snapshotted actual expiry and the bounded
unauthenticated recovery lane. An unknown far-future ID still fails closed.
Do not roll back to an issuer that ignores this guard.
If an opaque ID and its marker were already reclaimed before the snapshot,
recovery cannot reconstruct them. The user-approved fallback is an explicit
independent password session; it does not prove that a prior OTP session was
revoked, and the UI must warn that such a session may still exist.
Allowed cross-origin callers may read `Retry-After` on Auth responses. An edge
rate-limit response does not gain CORS permission: a cross-origin browser treats
that `429` as opaque, without an invented delay; preflights remain rate-limited.

## Publish and deploy

Publish a GitHub Release for the intended source commit. The release workflow
runs Go tests, Angular tests/production build, Go vulnerability scanning, and
high-severity npm audits against the exact commit resolved from the published
tag. Publishing is blocked unless both CI and Security pass. The workflow
publishes five ARM64 images (Auth, Chat, Realtime, Frontend, and Migrator) and
records each Buildx-produced digest. Production Compose consumes only those
validated `repository@sha256:...` references; release and commit-SHA tags remain
aliases for discovery and are not used to select deployment images. Strict
host-key SSH is limited to the deployment step and uses a temporary key removed
on completion or interruption. The deployment uses the protected `production`
environment and is serialized with other release jobs.

The VM must be able to pull the published images. The deployment script stops
and health-checks the application services, applies migrations, and starts the
candidate application. It does not stop, restart, or reconfigure shared
Traefik; route changes are picked up from the watched directory. Public endpoint
and security-header checks are intentionally manual: after the workflow
completes, create the initial administrator, then run them from the VM console
and complete browser acceptance before inviting users.

The release workflow atomically installs a `.deploy.env` containing the five
digest references. Do not replace these values with a release or commit tag.
For rollback, use a previously reviewed digest set only after checking schema
compatibility; digest pinning does not roll back database migrations.

On the first deployment only, bootstrap the administrator after the release
workflow has completed successfully and the Auth service is healthy. From the
deployment directory, load the VM-owned Compose settings and run the Auth
container's interactive command:

```sh
set -a
. ./.env
. ./.deploy.env
set +a
docker compose run --rm --no-deps auth /usr/bin/service admin create
```

Enter the administrator email, display name, and a strong unique password at
the prompts. The password is read interactively; do not put it in shell history,
command arguments, or deployment configuration. This account unlocks the KYC
admin UI for approving pending registrations.

### One-time browser Auth v3 cutover

This is a manual maintenance operation, not a release hook or startup
migration. It revokes every pre-v3 browser session and detaches old heads.
It preserves user accounts and versions, messages, devices, and push
subscriptions. The active epoch cannot be rolled back to v2.

**Select the release artifact explicitly.** The GitHub repository Actions
variable `FRONTEND_AUTH_PROTOCOL` is unset or `v2` for normal pre-cutover
releases (`production`). After approving the cutover release, set it to `v3`
**before publishing the release**. The workflow rejects any other value,
resolves the selected configuration once for the run, verifies the exact
release source with `production,auth-v3`, and passes it only to the frontend
Buildx job. The selected digest is deployed through the existing manifest,
not rebuilt on the VM. The selected-build browser regression intercepts all
network requests; it does not probe production or change a database.

Keep the variable set to `v3` for later releases. Deployment verifies the
frontend configuration label on the pulled digest before stopping or
migrating services. A v3 selection records `.browser-auth-v3` in the
deployment directory; subsequent releases cannot deploy a v2 frontend there,
even with readiness temporarily disabled. Preserve that marker across VM
restores. Do not publish old tags whose deployment workflow predates this
safeguard. `AUTH_V3_ACTIVATION_READY` is separate and does not choose the
frontend bundle; with the v3 bundle installed, false or absent readiness
displays maintenance and never falls back to v2.

1. Rehearse on an isolated fresh database and an upgrade from 0049. Confirm
   the shipped frontend actually uses v3, OTP delivery and validators are
   ready, exact HTTPS bindings work (including KYC), and the lost-response
   and multi-tab acceptance scenarios pass. A staged but unused frontend
   service does **not** satisfy this requirement. Back up the database.
2. Notify users to close all tabs/PWAs and stop accepting new traffic. Stop
   every Auth, Chat, Realtime, frontend, and applicable worker replica; close
   existing sockets and pause any automated deploys. For this single-host
   Compose deployment, from the dedicated deployment directory:

   ```sh
   docker compose stop frontend auth chat realtime coturn
   docker compose --profile migration run --rm --no-deps migrate
   ```

   Verify these services are stopped before proceeding. Keep the database
   running and do not remove volumes. Migration 0050 only adds the `otp`
   reservation purpose; migration does not itself switch epochs.

   As a read-only preflight, verify there are no running writers in Compose
   and no unexplained client backends on the target database. Check external
   replicas and scheduled jobs separately; these snapshots cannot prove
   that a disconnected writer will stay offline.

   ```sh
   docker compose --profile migration ps --status running auth chat realtime frontend coturn migrate
   docker compose exec -T database sh -c \
     'exec psql -X -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"' <<'SQL'
   SELECT application_name, client_addr, state, count(*)
   FROM pg_stat_activity
   WHERE datname=current_database() AND backend_type='client backend'
     AND pid<>pg_backend_pid()
   GROUP BY application_name, client_addr, state;
   SQL
   ```

   Stop if any writer is still running or a connection is unexplained.
   Do not terminate database clients from this preflight.
3. Use the reviewed compatible images. With ingress still blocked, publish
   the selected v3 release and confirm its pinned `IMAGE_FRONTEND` digest
   reports `production,auth-v3` (load `.deploy.env` first):

   ```sh
   docker image inspect --format '{{ index .Config.Labels "io.zwei.frontend-build-configuration" }}' "$IMAGE_FRONTEND"
   ```

   The release deploy starts the new services but does not flip the epoch.
   Stop the application services again and verify they remain stopped before
   proceeding. Set `AUTH_V3_COOKIE_BOOTSTRAP_KEY`
   to an independently generated, shared 32-byte key encoded as hex in the
   deployment secret store. Set `AUTH_V3_COOKIE_BINDINGS` to exact pairs,
   for example
    `https://auth.chat.false.tel=https://chat.false.tel,https://kyc.chat.false.tel=https://kyc.chat.false.tel`.
    Set the same positive database admission ceilings on every Auth replica:
    `AUTH_V3_COOKIE_PROVISIONAL_LIMIT=10000`,
    `AUTH_V3_COOKIE_CONFIRMED_LIMIT=10000`,
    `AUTH_V3_COOKIE_RESERVATION_LIMIT=10000000` are suggested starting values.
    There is deliberately no per-scope lifetime ceiling: refresh rotation
    consumes durable reservation budget over time. Unconfirmed bootstrap and
    abandoned tombstones count against provisional capacity; confirmation
    transfers a scope from provisional to confirmed occupancy. Tombstone and
    reservation capacity is irreversible; hitting a ceiling requires an
    explicit operational policy change, not cleanup or eviction.
    The public bootstrap endpoint also has a dedicated Traefik source-peer
    limiter of 5 requests/minute with burst 10. Its HTTP 429 edge response is
    separate from per-browser cookie-slot capacity (HTTP 431,
    `browser_cookie_capacity`). Irreversible global ledger capacity returns
    HTTP 409 `browser_cookie_ledger_capacity` without `Retry-After`; it cannot
    be recovered by clearing browser cookies.
    The `0051_browser_cookie_ledger_admission` migration is additive. The
    first ready Auth replica records these ceilings and current occupancy;
    every other replica must match or startup fails.
    Capacity denial does not evict records or affect existing scopes.
   Before the command, explicitly set `AUTH_V3_ACTIVATION_READY=true` only
   after every gate in step 1 passes. Confirm `DATABASE_URL` targets the
   intended deployment and `LOGIN_OTP_VALIDATORS_READY=true` with the OTP
   keys and SMTP configured. Then execute:

   ```sh
   docker compose run --rm --no-deps auth /usr/bin/service admin cutover-browser-v3 \
     --confirm-maintenance --confirm-global-signout
   ```

   The command revokes and detaches old sessions and changes the epoch in a
   single transaction. A successful repeat is a no-op, not another sign-out.
   If the command fails, keep maintenance in place and inspect the epoch
   before restarting. Never attempt to reset the epoch to v2.
4. With traffic still blocked, start the compatible services. Verify v3
   readiness reports `{"ready":true}` through the intended HTTPS origin,
   v2 requests return `client_upgrade_required`, and an old bearer token or
   socket ticket is rejected. Verify sign-in, refresh and OTP on v3, then
    reopen traffic and have users launch the new client and sign in again.
    If a browser or installed PWA still serves the pre-cutover shell, reload
    with a fresh app shell before trying to sign in. Do not restore an old
    bundle to accommodate a stale service-worker cache.
   If verification fails, stay in maintenance and fix forward.


From the VM console, verify valid HTTPS certificates and these results:

- `https://chat.false.tel/` serves the app shell.
- `https://kyc.chat.false.tel/` returns the expected `401` Basic Auth challenge.
- `/health/ready` succeeds on `auth.chat.false.tel`, `api.chat.false.tel`, and
  `ws.chat.false.tel`.
- POST `{}` to
  `https://auth.chat.false.tel/api/auth/activate?token=invalid` returns `400`.
- The chat response has
  `Permissions-Policy: geolocation=(), microphone=(self), camera=()` and a CSP
  with exactly one `connect-src` directive containing
  `https://media.giphy.com` and `https://media0.giphy.com` through
  `https://media4.giphy.com`, and no removed font origin such as
  `fonts.googleapis.com`.

Then use a supported browser to sign in, exercise direct and group messaging
over `/ws/v4`, and verify calls/TURN and push as configured. Check that no
secrets or bearer values appear in logs. Coturn intentionally sends no
per-session logs to stdout or stderr: its session output can contain TURN
usernames and peer metadata, even in simple-log mode. The Coturn Compose service
also caps any container logs at 10 MiB across three files; do not enable verbose
or stdout TURN logging without a reviewed redaction path. Standalone anonymous
STUN Binding is disabled; the pinned Coturn version keeps its CLI off by default,
so do not add unsupported `--cli`/`--no-cli` flags. Authenticated TURN relay
remains enabled. UDP
unauthorized (401) responses use a provisional cap of 100 per source IP per
second to reduce reflection amplification. Coturn applies fixed one-second
windows; this is not an allocation quota or a general authentication throttle.
Revisit the provisional threshold against representative shared-NAT traffic
before treating it as a measured capacity limit.

## Data protection and failed deployments

The first installation has no previous production backup to restore. Before
accepting real user data, configure and test a database backup and recovery
procedure. Before later releases that can modify user data, take and verify a
backup and review the migration's recovery implications before publishing.
For PostgreSQL or Redis image upgrades, also verify the effective image tags,
take backups using each server's supported procedure, and test recovery from
copies before deployment. Do not roll back by attaching a data volume that has
been opened and changed by a newer server image to an older image; restore a
verified pre-upgrade backup instead. If PostgreSQL incremental backups are in
use, establish a new full backup after an 18.7 update.

If deployment fails, the workflow stops the Zwei application services; the
independently managed public edge remains running. The workflow does not roll
back images or migrations. If deployment fails or state is uncertain, inspect
workflow logs and VM/container/database state before retrying. Do not remove or
recreate the shared edge, ACME, PostgreSQL, or Redis volumes as a recovery step.
Do not start older application images against a database changed by a newer
migration; recovery requires a reviewed forward fix or an approved database
restore with its data-loss consequences understood.
