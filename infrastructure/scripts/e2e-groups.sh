#!/usr/bin/env bash

# Keep validation and execution sourced from one file-to-group assignment.
E2E_CHAT_SPECS=(tests/chat-flow.spec.ts)
E2E_OTHER_SPECS=(
  tests/archive-chat.spec.ts
  tests/auth-flow.spec.ts
  tests/auth-v3-cutover.spec.ts
  tests/auth-v3-real-session.spec.ts
  tests/auth-v3-release-artifact.spec.ts
  tests/giphy-live.spec.ts
  tests/group-list-pagination.spec.ts
  tests/kyc-flow.spec.ts
  tests/legacy-message-fixture.spec.ts
  tests/login-code.spec.ts
  tests/otp-session.spec.ts
  tests/pwa-offline.spec.ts
  tests/swipe-back.spec.ts
  tests/visual-baseline.spec.ts
)

e2e_spec_assignments_are_unique() {
  local spec assigned=" "
  for spec in "$@"; do
    case "$assigned" in
      *" $spec "*) return 1 ;;
    esac
    assigned+="$spec "
  done
}
