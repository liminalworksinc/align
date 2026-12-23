#!/usr/bin/env bash
# Run a network fetch up to three times, waiting 10 and then 30 seconds. For downloads only (apt, Docker Hub): a retry
# around a build or a test would hide a flaky result.
# Usage: scripts/retry.sh <command> [args...]
set -u
[ "$#" -gt 0 ] || { echo "usage: scripts/retry.sh <command> [args...]" >&2; exit 2; }
for wait in 10 30 ""; do
  "$@" && exit 0
  code=$?
  [ -n "$wait" ] || { echo "retry: gave up after three attempts: $*" >&2; exit "$code"; }
  echo "retry: exit $code from: $*; trying again in ${wait} s" >&2
  sleep "$wait"
done
