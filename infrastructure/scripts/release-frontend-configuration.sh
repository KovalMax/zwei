#!/bin/sh
set -eu

if [ "$#" -ne 0 ]; then
  echo 'Usage: release-frontend-configuration.sh' >&2
  exit 2
fi

printf '%s\n' production,auth-v3
