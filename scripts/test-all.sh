#!/usr/bin/env bash
# Gate runner. Usage: scripts/test-all.sh <port>   (run from a worktree; test-v2 also uses <port>+1)
# The same suites as CI (.github/workflows/app-tests.yml), in this order: static checks and docs, the suites that need no
# server, the installer, the suites that start their own production servers on <port> (the later ones reuse the build
# test-v2 made), the Touch ID helper and the align-agent package tests, and last the hosted Docker image.
# scripts/check-gates.mjs fails when a test script is missing here or in CI.
# One summary line per step; exits non-zero if any step fails. What this computer cannot run is a SKIP line with the
# reason, never a pass: the helper needs macOS with Swift, the image needs a running Docker daemon. The agent package
# also skips tests of its own when no pinned container image or provider key is here (see its log for the count).
set -u

PORT="${1:-}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"

die() { echo "test-all: $*" >&2; exit 2; }
[[ "$PORT" =~ ^[0-9]+$ ]] || die "usage: scripts/test-all.sh <port>"
[ "$PORT" = 3100 ] && die "refusing port 3100 (the local server)"
if [ "${ALIGN_ALLOW_MAIN_CHECKOUT:-0}" != "1" ] && git -C "$ROOT" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  GIT_DIR="$(git -C "$ROOT" rev-parse --git-dir 2>/dev/null || true)"
  GIT_COMMON_DIR="$(git -C "$ROOT" rev-parse --git-common-dir 2>/dev/null || true)"
  if [ -n "$GIT_DIR" ] && [ -n "$GIT_COMMON_DIR" ]; then
    ABS_GIT_DIR="$(cd "$ROOT" && cd "$GIT_DIR" && pwd -P)"
    ABS_COMMON_DIR="$(cd "$ROOT" && cd "$GIT_COMMON_DIR" && pwd -P)"
    [ "$ABS_GIT_DIR" = "$ABS_COMMON_DIR" ] && die "refusing the main checkout $ROOT; run from a git worktree (or set ALIGN_ALLOW_MAIN_CHECKOUT=1)"
  fi
fi
lsof -nP -iTCP:"$PORT" -sTCP:LISTEN >/dev/null 2>&1 && die "port $PORT is already in use"
cd "$ROOT"

LOGDIR="$(mktemp -d "${TMPDIR:-/tmp}/align-test-all.XXXXXX")"
FAILS=0
SKIPS=0

summary() { printf '%-5s %-14s %s\n' "$1" "$2" "$3" | tee -a "$LOGDIR/summary"; [ "$1" = PASS ] || FAILS=$((FAILS + 1)); }
step() { # step <name> <command...>: run, keep output in the log dir, one summary line
  local name="$1"; shift
  if "$@" >"$LOGDIR/$name.log" 2>&1; then summary PASS "$name" "$(tail -n 1 "$LOGDIR/$name.log")"
  else summary FAIL "$name" "see $LOGDIR/$name.log"; fi
}
skip() { printf '%-5s %-14s %s\n' SKIP "$1" "$2" | tee -a "$LOGDIR/summary"; SKIPS=$((SKIPS + 1)); }

# ---- static checks ----
step lint npm run lint
step typecheck bash -c 'npx next typegen && npx tsc --noEmit && echo "tsc clean"'
step syntax bash -c 'for f in scripts/*.mjs packages/align-connect/*.mjs; do node --check "$f" || exit 1; done; for f in scripts/*.sh; do bash -n "$f" || exit 1; done; echo "node --check and bash -n clean"'
step check-docs node scripts/check-docs.mjs
step check-docs-test node scripts/test-check-docs.mjs
step check-gates node scripts/check-gates.mjs
step stage-pages node scripts/stage-pages.mjs --out "$LOGDIR/pages-check"

# The Apps tab's terminal lines in sh, bash and zsh (no server).
step paste-lines node scripts/test-paste-lines.mjs
step decision-inbox node --test --test-reporter=tap scripts/test-decision-inbox.mjs
step mcp-authority node --test --test-reporter=tap scripts/test-mcp-authority.mjs
step test-admin node scripts/test-admin.mjs
step invite-races node scripts/test-invite-races.mjs
# What ends when a person's access does, and how the server holds up under a large workspace (no server).
step access node --test --test-reporter=tap scripts/test-access.mjs
step server-load node scripts/test-server-load.mjs
# The health check's write test and what a hosted server logs about an error (no server).
step health node --test --test-reporter=tap scripts/test-health.mjs
# The read-only goal registry snapshot against the real migrations and goal code (no server).
step goal-registry node scripts/test-goal-registry.mjs
step budgets node scripts/test-budgets.mjs
# Google sign-in and shared records through Firebase, against a loopback stand-in for Google (no server).
step firebase node --test --test-reporter=tap scripts/test-firebase.mjs
# Stamps against the real domain modules and migrations (no server).
step stamps node --test --test-reporter=tap scripts/test-stamps.mjs
# LIM-2529: every route a device token can call, and every MCP tool, is classed by what it may carry (no server).
step transfer-routes node scripts/test-transfer-routes.mjs
# Agents' questions to goal owners: every rule, against the real migrations and transactions (no server).
step questions node --test --test-reporter=tap scripts/test-questions.mjs
# Optional workspace launch policies (migration 46, validation, authz, sync delivery, local offline snapshot).
step launch-policy node --test --test-reporter=tap scripts/test-launch-policy.mjs
# The live relay's database rules and approval format against the local agent's own code, and the backup, migrate
# and restore drill over every schema step from 36 (no server).
step live-relay-schema node --test --test-reporter=tap scripts/test-v3-live-relay-schema.mjs
step migration-drill node --test --test-reporter=tap scripts/test-migration-upgrade.mjs
# `npm run quickstart` with a stand-in for Next.js: when it builds, and what it starts.
step quickstart node --test --test-reporter=tap scripts/test-quickstart.mjs
# The curl installer, end to end in temporary folders (downloads the agent's build packages).
step test-install bash scripts/test-install.sh

# ---- servers: each test starts its own production servers on <port> ----
# The v2 server (docs/v2/WIRE.md): Mode L sign-in and local owner, the edge, Mode L with the test identity provider, hosted.
step test-v2 node scripts/test-v2.mjs "$PORT"
# The Agents, goal hold and Spend pages in Chrome: finishing after a new sign-in, who stopped an agent and why, pages that
# follow a change, and the first screen of Spend (reuses the build).
step agents-pages node scripts/test-agents-pages.mjs "$PORT" --no-build
# Connected AI apps: the OAuth server and the MCP endpoint, Mode L and hosted (reuses the build test-v2 made).
step test-oauth node scripts/test-oauth.mjs "$PORT" --no-build
# The live relay between two people's computers, on a production server (reuses the build; picks its own port).
step live-relay node --test --test-reporter=tap scripts/test-v3-live-relay.mjs
# The same relay with nothing stubbed between the two computers: each person signs in with the real `align login` and
# each computer runs the agent's own relay client over HTTP (reuses the build; picks its own port).
step live-relay-agents node --test --test-reporter=tap scripts/test-v3-live-relay-agents.mjs
# Shareable links for a person (/app/h/<token>), the pages in Chrome too (reuses the build; picks its own port).
step handoff-invites node --test --test-reporter=tap scripts/test-v3-handoff-invites.mjs
# The real align CLI and hooks (packages/align-agent) against a real Mode L server: limits, accepted asks, the asks feed,
# the drift notice, share --past, requests and goal holds (reuses the build test-v2 made; builds the agent's dist/).
step test-agent-live node scripts/test-agent-live.mjs "$PORT" --no-build

# ---- the local agent package ----
# The helper first: the agent suite tests the built one, and once it is built here those tests must run.
if [ "$(uname -s)" = Darwin ] && command -v swift >/dev/null 2>&1; then
  step confirm-helper npm --prefix packages/align-agent run test:confirm-helper
  export ALIGN_V3_HELPER_REQUIRED=1
else
  skip confirm-helper "needs macOS with Swift; its tests in align-agent are skipped too"
fi
step align-agent bash -c 'cd packages/align-agent && { [ -d node_modules ] || npm ci; } && npm test' # a fresh copy has no node_modules

# ---- the hosted image ----
if docker info >/dev/null 2>&1; then step test-image bash scripts/test-image.sh "$((PORT + 2))"
else skip test-image "no running Docker daemon"
fi

# ---- one node:test-style total (so `npm test` reports an exact count to tools that read it, e.g. litai) ----
# Each static step counts as one test, and so do the steps without a count of their own; paste-lines, test-admin, invite-races, server-load, budgets, transfer-routes, test-v2, agents-pages, test-oauth, test-agent-live and align-agent contribute their
# own counts from their logs.
TOTAL_PASS=0; TOTAL_FAIL=0
for s in lint typecheck syntax check-docs check-gates stage-pages; do
  if grep -q "^PASS  $s " "$LOGDIR/summary"; then TOTAL_PASS=$((TOTAL_PASS + 1)); else TOTAL_FAIL=$((TOTAL_FAIL + 1)); fi
done
count() { # count <log> <regex with two groups: passed, failed>
  local line; line="$(grep -Eo "$2" "$1" 2>/dev/null | tail -n 1)"
  if [ -z "$line" ]; then TOTAL_FAIL=$((TOTAL_FAIL + 1)); return; fi
  TOTAL_PASS=$((TOTAL_PASS + $(sed -E "s/$2/\1/" <<<"$line"))); TOTAL_FAIL=$((TOTAL_FAIL + $(sed -E "s/$2/\2/" <<<"$line")))
}
count "$LOGDIR/test-v2.log" '^([0-9]+) passed, ([0-9]+) failed$'
count "$LOGDIR/agents-pages.log" '^test-agents-pages: ([0-9]+) passed, ([0-9]+) failed$'
count "$LOGDIR/test-oauth.log" '^test-oauth: ([0-9]+) passed, ([0-9]+) failed$'
count "$LOGDIR/check-docs-test.log" '^test-check-docs: ([0-9]+) passed, ([0-9]+) failed$'
count "$LOGDIR/paste-lines.log" '^test-paste-lines: ([0-9]+) passed, ([0-9]+) failed$'
count "$LOGDIR/test-admin.log" '^test-admin: ([0-9]+) passed, ([0-9]+) failed$'
count "$LOGDIR/goal-registry.log" '^test-goal-registry: ([0-9]+) passed, ([0-9]+) failed$'
count "$LOGDIR/budgets.log" '^test-budgets: ([0-9]+) passed, ([0-9]+) failed$'
count "$LOGDIR/transfer-routes.log" '^test-transfer-routes: ([0-9]+) passed, ([0-9]+) failed$'
count "$LOGDIR/server-load.log" '^test-server-load: ([0-9]+) passed, ([0-9]+) failed$'
count "$LOGDIR/invite-races.log" '^test-invite-races: ([0-9]+) passed, ([0-9]+) failed$'
count "$LOGDIR/test-install.log" '^Summary: ([0-9]+) passed, ([0-9]+) failed$'
count "$LOGDIR/test-agent-live.log" '^([0-9]+) passed, ([0-9]+) failed$'
for s in decision-inbox quickstart health access firebase questions launch-policy mcp-authority stamps live-relay-schema migration-drill live-relay live-relay-agents handoff-invites; do # node:test steps report "# pass N" and "# fail N"
  TAP_PASS="$(sed -nE 's/^# pass ([0-9]+)$/\1/p' "$LOGDIR/$s.log" 2>/dev/null)"
  TAP_FAIL="$(sed -nE 's/^# fail ([0-9]+)$/\1/p' "$LOGDIR/$s.log" 2>/dev/null)"
  if [[ -n "$TAP_PASS" && -n "$TAP_FAIL" ]]; then
    TOTAL_PASS=$((TOTAL_PASS + TAP_PASS)); TOTAL_FAIL=$((TOTAL_FAIL + TAP_FAIL))
  else
    TOTAL_FAIL=$((TOTAL_FAIL + 1))
  fi
done
AGENT_PASS="$(grep -Eo '^(#|ℹ) pass [0-9]+' "$LOGDIR/align-agent.log" 2>/dev/null | awk '{s+=$3} END {print s+0}')"
AGENT_FAIL="$(grep -Eo '^(#|ℹ) fail [0-9]+' "$LOGDIR/align-agent.log" 2>/dev/null | awk '{s+=$3} END {print s+0}')"
if [ "$AGENT_PASS" -eq 0 ]; then TOTAL_FAIL=$((TOTAL_FAIL + 1)); fi
TOTAL_PASS=$((TOTAL_PASS + AGENT_PASS)); TOTAL_FAIL=$((TOTAL_FAIL + AGENT_FAIL))
echo
echo "ℹ tests $((TOTAL_PASS + TOTAL_FAIL))"
echo "ℹ pass $TOTAL_PASS"
echo "ℹ fail $TOTAL_FAIL"

echo
SKIPPED=""
if [ "$SKIPS" -gt 0 ]; then SKIPPED=", $SKIPS step(s) skipped"; fi
if [ "$FAILS" -eq 0 ]; then echo "test-all: all steps passed$SKIPPED (logs in $LOGDIR)"; else echo "test-all: $FAILS step(s) failed$SKIPPED (logs in $LOGDIR)"; fi
[ "$FAILS" -eq 0 ]
