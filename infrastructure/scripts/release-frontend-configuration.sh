#!/bin/sh
set -eu

if [ "$#" -ne 1 ]; then
  echo 'Usage: release-frontend-configuration.sh <browser-auth-protocol>' >&2
  exit 2
fi

case "$1" in
  ''|v2) printf '%s\n' production ;;
  v3) printf '%s\n' production,auth-v3 ;;
  *) echo 'Invalid FRONTEND_AUTH_PROTOCOL: use v2 or v3.' >&2; exit 1 ;;
esac
