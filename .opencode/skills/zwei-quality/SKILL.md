---
name: zwei-quality
description: Use when verifying a Zwei change, reviewing maintainability, preparing a pull request, or deciding which tests and static-analysis tools to run across Go, Angular, infrastructure, and Playwright.
---

# Zwei Quality

## Workspace Path Safety

- Treat the shell's current `pwd` as the only authoritative workspace location.
- Prefer relative paths and omit an explicit `workdir` when the command can run from the current workspace.
- Never copy an absolute repository path from stale tool output, screenshots, prior sessions, or another machine. If it differs from `pwd`, treat it as invalid rather than probing or requesting external-directory access.

## Angular Test Setup

Angular 22 discovers `src/**/*.spec.ts` directly. The Karma target loads `src/polyfills.ts` and `zone.js/testing`; do not restore the removed Webpack `require.context` bootstrap. Component smoke tests import `AppModule` to obtain the production provider graph, but feature work must add focused behavior tests with deterministic mocks.

For frontend/E2E source copied into Docker images on the shared local stack, rebuild `frontend` and `e2e`, recreate the frontend service, and wait for Angular compilation before `make e2e` / `make e2e-one`. Those legacy targets use the reserved `messenger_test` database and Redis DB 1, and temporarily stop/recreate development auth/chat/realtime. For fast local full-suite feedback, use `make e2e-parallel`: it builds the E2E runner and frontend images for both isolated projects, compiles one production bundle, then runs two file-based Playwright groups in separate disposable Compose projects with one worker per group. The chat-flow spec runs in one project; the other project receives the remaining discovered specs from a shared assignment list used by both validation and execution. Each project has its own database, Redis DB 1, Mailpit, app services, named volumes, non-overlapping subnet, static proxy/Coturn addresses, and per-run artifact directory; the overlay publishes no host ports and the runner does not stop development services. The parallel target requires Docker Compose v2.24.4 or newer, validates the local E2E HTTPS hosts, rejects subnet conflicts, and permits one invocation per workspace. Do not increase workers within either project without separately proving resource and state safety.

## Verification Order

1. Inspect the diff and changed dependency boundaries.
2. Format changed Go and TypeScript files using repository tooling.
3. Run focused unit tests for the changed package.
4. Run Go static checks and all Go tests.
5. Run the Angular production build and frontend tests for frontend changes.
6. Run Playwright E2E when the change crosses HTTP, WebSocket, persistence, authentication, or visible user behavior.
7. Review logs, error mapping, security exposure, migration compatibility, and shutdown behavior.

For realtime transport changes, run the focused Go WebSocket upgrade tests and focused Angular transport tests before the broad suites. The focused checks must cover ticket purpose/expiry/single-use, origin and connection-budget outcomes, frame-size/type errors, fresh-ticket reconnects, bounded backoff, malformed-event filtering, and close-before-ticket-response lifecycle behavior.

For KYC/admin changes, verify migration reruns are safe in local and fresh-install paths, prove pending versus invitation registration through HTTPS Playwright flows, retrieve the activation email from the local test SMTP sink, and assert one-time activation, admin/non-admin authorization, source-IP rejection, blocking/session revocation, sign-out, theme, and mobile containment. Keep the user-facing activation page URL separate from the auth-service verification API URL; after first deployment, an operator checks the production activation route manually from the VM rather than adding a release probe. When Traefik Basic Auth is added, assert an unauthenticated KYC shell request returns `401` and keep bearer-token API verification separate. Run the pinned Go vulnerability scan after adding SMTP/terminal dependencies.

For KYC activation resend, assert through the application test that the stored hash and expiry rotate, and through HTTPS/Mailpit that the old link fails, the new link activates once, and the resend control is limited to active/unverified accounts. Capture and inspect dark/light desktop and mobile action states, including the table's top/end and horizontal-scroll containment.

For browser-visible changes, add a visual verification pass before broad checks. Reproduce each reported screenshot at its theme, call/message phase, and viewport; inspect the rendered screenshot/trace plus computed geometry. Assert containment and state transitions directly instead of assuming a passing interaction proves layout quality. At minimum, check no horizontal overflow, no overlap between controls/content, correct light/dark surfaces and text, mobile viewport containment, terminal-state copy, and keyboard-visible focus.

For screen-share lifecycle changes, assert the remote video is active on the first share, disappears after stop, and becomes active again after a later start. Use a readiness poll for browser frame state, retain the restart screenshot, and inspect it together with the active dark/light and mobile call artifacts.

For realtime call reliability changes, also cover recipient disconnect cleanup, caller/recipient socket ownership across same-device tabs, stale readiness/call events after reconnect, queued ICE, signaling failure cleanup, late display-stream resolution/rejection, and local call-event ordering. When full E2E is repeated against the shared local edge, allow the configured auth rate-limit window to expire before rerunning; do not weaken the browser assertions to hide a 429 setup failure.

## Post-E2E Screenshot Review

- Playwright runs must retain screenshots for passing browser-visible flows as well as failures. Review the saved image artifacts after the run; do not treat a green test result as proof that CSS, theme, or responsive layout is correct. Use the repository's configured `test-results` artifact location or explicit `page.screenshot({path})` files, and do not commit generated screenshots.
- For each changed visual surface, review at least one light-theme and one dark-theme screenshot at the relevant desktop and mobile viewports. Confirm that the page/card surface, text, borders, controls, focus state, empty/loading/error state, and responsive content are visible and have sufficient contrast without clipping or overlap.
- For every table or long list, capture and inspect both the initial/top state and the scrolled-to-end state. Assert the first data row (or empty state) is visible before scrolling, the last data row is visible after scrolling to the end, the sticky heading remains visible, and the table's vertical/horizontal scroll region stays inside the viewport. Include the scroll container's `scrollTop`, `scrollHeight`, `clientHeight`, `scrollWidth`, and `clientWidth` in the browser assertion when the list is relevant.
- Record which screenshot artifacts were inspected and any visual defect or limitation in the iteration/verification summary.

For rate-limit or edge changes, include a running HTTPS verification that asserts the expected status and `Retry-After` behavior; local middleware or Compose validation alone does not prove the deployed route is enforcing the control.

## Local Docker commands and hosted CI

Use Docker-backed Make targets for all local application, build, and test commands; do not require host Go or Node/npm. `make format`, `make lint`, `make test`, `make frontend-spec`, `make -C infrastructure frontend-test`, `make frontend-build`, `make e2e`, `make e2e-one`, and `make e2e-parallel` run through Docker Compose. Use `make exec <service> <command...>` for checks without a dedicated target. Preserve the serial E2E lifecycle and the parallel target's project, subnet, image, artifact, and cleanup ownership; never reset a shared database/Redis while another run uses it.

The following are commands run by GitHub-hosted workflows, not the supported host-local workflow:

```sh
# Go CI/security
go fmt ./services/...
go vet ./services/...
go test -race ./services/...
go mod verify
GOTOOLCHAIN=go1.27.5 go run golang.org/x/vuln/cmd/govulncheck@v1.10.0 ./services/...

# Angular CI (Node 26)
cd frontend-app && npm run build -- --configuration production
cd frontend-app && npm test -- --coverage

# npm security audits on a GitHub-hosted runner (all package lockfiles)
cd frontend-app && npm audit --audit-level=high
cd e2e && npm audit --audit-level=high
cd .opencode && npm audit --audit-level=high

# Playwright is executed against the Compose stack
make e2e
make e2e-turn
```

## Security CI

`.github/workflows/security.yml` runs module verification, a pinned Go vulnerability scan, and npm audits for `frontend-app`, `e2e`, and `.opencode` on pull requests and pushes to `main`. `.github/workflows/ci.yml` runs Go formatting/vet/race tests with migrated PostgreSQL/Redis integration dependencies, Angular headless coverage tests and production build, then Playwright E2E with artifacts. Its release-contract job also runs `release-deploy-test.sh`, `release-image-manifest-test.sh`, and `coturn-config-test.sh`. On PRs and pushes to `main`, both complete workflows remain enabled. A published release resolves its tag once and calls both CI and Security against that exact SHA; publishing waits for both. Release-mode CI runs Go tests and Angular tests/build plus the contract checks, while skipping the main-only broad quality and E2E jobs. Security is not skipped. Angular coverage is enabled in `angular.json`; CI must fail if the artifact is absent. Keep scanner/toolchain versions explicit and consistent; scan `./services/...` so frontend dependency fixtures are not treated as Go packages.

The `go-test` job, including in release mode, requires a real pass of `TestBrowserV3SessionsFullSchema` before the broad race suite. It creates and fully migrates a new `zwei_v3_issuance_test` database, sets `ZWEI_V3_DISPOSABLE_DATABASE_URL` for that one step, and checks both the exit status and the test's own `--- PASS` line, so a skip or an unmatched selector fails the job. The tested cutover is forward-only: give every run a new database and never point the variable at a shared or fingerprint database. The broad suite does not set the variable and still skips this test.

`.github/workflows/release.yml` is the first-launch path: on a published GitHub Release it publishes ARM64 images to GHCR only after exact-SHA CI and Security pass. Each matrix build uploads its Buildx digest; deploy accepts exactly one digest for each of Auth, Chat, Realtime, Frontend, and Migrator, then production Compose consumes the validated `repository@sha256:...` references. Release and commit-SHA tags remain discovery aliases, never deployment identity. External Actions use reviewed full-SHA pins. Checkout credentials are not persisted, and SSH key material is scoped to the deployment step with strict host verification and temporary-file cleanup. `DEPLOY_PATH` may be any absolute path but must target a dedicated directory because `rsync --delete` removes destination files not present in the deployment source. Preserve the distinction between local Compose and production Compose and never document secret values.

The release path must not start a second Traefik on its fixed edge IP. Keep the published-release path automated and use one deployment script; do not add a parallel manual deployment path or release-only live probes. Public endpoint and security-header verification is a manual operator task after deployment, not a release-workflow step. The release, digest-manifest, and Coturn contract scripts are run locally during development and by the hosted CI contract job. Coturn disables anonymous STUN and applies the user-approved provisional cap of 100 UDP 401 responses per source per second. Its fixed one-second windows mean a sub-second test burst can span two windows; test this separately from browser wrong-credential behavior. For the isolated relay flow, assert the wrong-password 401 and absence of a relay candidate; do not require Chromium to complete ICE gathering after an authentication error.

When npm advisories affect transitive build tooling, prefer a reviewed `overrides` entry pinned to a patched release and regenerate the lockfile. Do not suppress an advisory or lower `--audit-level=high`; document when an upstream package has no patched release and remove the vulnerable dependency path where possible.

For production browser permissions and security headers, the operator must verify the public HTTPS response after deployment. Manual release acceptance requires `Permissions-Policy: geolocation=(), microphone=(self), camera=(self)` for the chat frontend, and `camera=()` elsewhere. Reject stale CSP origins such as removed external font hosts; local configuration tests alone do not prove the deployed edge was synchronized.

## Review Gates

- No behavior change without a regression test or a clear reason testing is not possible.
- No UI change without a state-specific browser check or documented reason a browser check cannot be run. A unit test, TypeScript compile, or production build does not validate CSS layout, responsive flow, theme cascade, or stale terminal content.
- No domain/application import of infrastructure or transport.
- No ignored errors, leaked credentials, sensitive logs, or unsafe protocol parsing.
- No unbounded goroutine, subscription, queue, or WebSocket lifecycle.
- No durable delivery cursor may advance on a rejected socket enqueue; verify this with queue-failure and partial-replay tests rather than only a happy-path browser flow.
- No flaky time, random, network, or browser dependency in a unit test.
- Keep migration history replayable for fresh databases. Assess data loss and recovery consequences for destructive changes; if a migration has already shipped, do not rewrite it in place.
- CI remains reproducible and uses the same meaningful checks as local development.
- When a visual E2E fails intermittently during container startup, rerun the focused scenario and then the full suite once; record the flake rather than weakening or deleting the visual assertion.

## Maintainability Review

Prefer removing duplication and clarifying ownership over adding abstractions. Flag functions with mixed transport/business/persistence responsibilities, interfaces that are too broad, domain objects that are passive bags when invariants exist, and tests that assert implementation details instead of behavior.

## Documentation policy

Follow the documentation policy in `AGENTS.md`. Read `.local/GLOSSARY.md` when available and use its terms in requirements, interfaces, UI copy, and reviews. In a fresh checkout, use the README and source until the private glossary is available. Store internal docs and artifacts under ignored `.local/`; never store secrets there.
