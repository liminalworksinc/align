#!/usr/bin/env bash
# Every test of this package as one command, with nothing skipped: the build, the approval helper with its Swift
# self-test, the gate shim, then every suite with the sealed container, the built helper and the gate shim required,
# the live requests to the provider, and the v3 timing bench. It fails when a test fails and when a test was skipped.
#
#   ALIGN_V3_TEST_KEY_FILE=/path/to/key npm run test:complete
#
# It needs:
#   - a running container runtime that holds the pinned image (`align v3 on` downloads it). Set DOCKER_HOST when the
#     runtime does not listen on the default socket, as Colima does not.
#   - Swift, Go and openssl.
#   - a provider key in a file. The live tests make three small requests with the cheap test model.
#
# Not run here: test/supervision/perf/gate-hook.bench.test.ts, which times a preview that is switched off and has its
# own command (npm run test:gate-shim:perf).
set -uo pipefail
cd "$(dirname "$0")/.."

fail() { printf 'test:complete: %s\n' "$1" >&2; exit 2; }
need() { command -v "$1" >/dev/null 2>&1 || fail "$2"; }

need swift "Swift is not installed, so the approval helper cannot be built. Install the Xcode command line tools."
need go "Go is not installed, so the gate shim cannot be built."
need openssl "openssl is not on the PATH, so the local TLS tests cannot run."
need docker "No container command line was found. Install Docker, Colima or OrbStack."
docker info >/dev/null 2>&1 || fail "The container runtime is not running. Start it, and set DOCKER_HOST when it does not use the default socket."
if [ -z "${ALIGN_V3_TEST_KEY_FILE:-}" ] || [ ! -r "${ALIGN_V3_TEST_KEY_FILE}" ]; then
  fail "Set ALIGN_V3_TEST_KEY_FILE to a readable file that holds a provider key. The live tests make three small requests."
fi

export ALIGN_V3_RUNNER_REQUIRED=1 ALIGN_V3_HELPER_REQUIRED=1 ALIGN_GATE_SHIM_REQUIRED=1 ALIGN_V3_LIVE_TEST=1
export ALIGN_CONFIRM_HELPER_BINARY="$PWD/native/align-confirm-helper/.build/release/align-confirm-helper"

LOGS="$(mktemp -d "${TMPDIR:-/tmp}/align-test-complete.XXXXXX")"
trap 'rm -rf "$LOGS"' EXIT
failed=""

step() {
  local name="$1"
  shift
  printf '\n== %s\n' "$name"
  if ! "$@" 2>&1 | tee "$LOGS/$name.log"; then
    failed="$failed $name"
    printf '== %s FAILED\n' "$name"
  fi
}

step build npm run --silent build
step helper npm run --silent test:confirm-helper
step gate-shim npm run --silent build:gate-shim
step unit npm run --silent test:concurrent
step serial npm run --silent test:serial
step supervision npm run --silent test:supervision
# Alone and one case at a time: anything running beside it changes the numbers.
step bench node --import ./test/hermetic.ts --expose-gc --test --test-concurrency=1 test/supervision/perf/v3-friction.bench.test.ts

count() { cat "$LOGS"/*.log | grep -E "^ℹ $1 [0-9]+" | awk '{ sum += $3 } END { print sum + 0 }'; }
tests="$(count tests)"; passed="$(count pass)"; failures="$(count fail)"; skipped="$(count skipped)"; cancelled="$(count cancelled)"
# A test marked todo still runs. The count is shown so that none is hidden.
todo="$(count todo)"
selftest="$(grep -E '^self-test: [0-9]+ passed, [0-9]+ failed' "$LOGS/helper.log" | tail -1)"

printf '\n== Summary\n'
printf 'tests %s, passed %s, failed %s, skipped %s, cancelled %s, marked todo %s\n' "$tests" "$passed" "$failures" "$skipped" "$cancelled" "$todo"
printf 'Swift %s\n' "${selftest:-self-test: no result}"

status=0
if [ -n "$failed" ]; then printf 'Failed steps:%s\n' "$failed"; status=1; fi
if [ "$failures" != "0" ] || [ "$cancelled" != "0" ]; then status=1; fi
if [ "$skipped" != "0" ]; then
  printf 'Skipped tests count as a failure here:\n'
  grep -hE '^[[:space:]]*﹣ |# SKIP' "$LOGS"/*.log | sed 's/^[[:space:]]*/  /' | head -40
  status=1
fi
case "$selftest" in *", 0 failed") ;; *) printf 'The Swift self-test did not report a clean run.\n'; status=1 ;; esac
[ "$tests" != "0" ] || { printf 'No test ran.\n'; status=1; }
exit "$status"
