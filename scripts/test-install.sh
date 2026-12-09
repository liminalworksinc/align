#!/usr/bin/env bash
# Automated verification for scripts/install.sh.
# Runs isolated checks in a temporary directory and cleans up on EXIT.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
INSTALLER="${REPO_ROOT}/scripts/install.sh"

TMP_BASE="${TMPDIR:-/tmp}"
TMP_BASE="${TMP_BASE%/}"
TMP_ROOT="$(mktemp -d "${TMP_BASE}/align-install-test.XXXXXX")"
cleanup() {
  rm -rf "$TMP_ROOT"
}
trap cleanup EXIT

PASS_COUNT=0
FAIL_COUNT=0

pass() {
  PASS_COUNT=$((PASS_COUNT + 1))
  printf 'PASS  %s\n' "$1"
}

fail() {
  FAIL_COUNT=$((FAIL_COUNT + 1))
  printf 'FAIL  %s\n' "$1" >&2
  if [ -n "${2:-}" ]; then
    printf '      %s\n' "$2" >&2
  fi
}

assert_contains() {
  local haystack="$1"
  local needle="$2"
  local label="$3"
  if printf '%s' "$haystack" | grep -Fq -- "$needle"; then
    pass "$label"
  else
    fail "$label" "expected output to contain: ${needle}"
  fi
}

# Resolve current branch name (fallback to a temporary local branch if detached HEAD).
CURRENT_BRANCH="$(git -C "$REPO_ROOT" rev-parse --abbrev-ref HEAD)"
TEST_REPO="$REPO_ROOT"
if [ "$CURRENT_BRANCH" = "HEAD" ]; then
  TEST_REPO="${TMP_ROOT}/detached-source"
  git clone --quiet "$REPO_ROOT" "$TEST_REPO"
  git -C "$TEST_REPO" checkout -B test-install-branch >/dev/null 2>&1
  CURRENT_BRANCH="test-install-branch"
fi

# 1. Syntax check
if bash -n "$INSTALLER"; then
  pass "bash -n scripts/install.sh"
else
  fail "bash -n scripts/install.sh"
fi

# Verify executable bit
if [ -x "$INSTALLER" ]; then
  pass "scripts/install.sh is executable"
else
  fail "scripts/install.sh is executable"
fi

# 2. --help check
set +e
help_out="$(bash "$INSTALLER" --help 2>&1)"
help_rc=$?
set -e
if [ "$help_rc" -eq 0 ]; then
  pass "--help exits 0"
else
  fail "--help exits 0" "exit code=${help_rc}"
fi
assert_contains "$help_out" "--cli-only" "--help lists --cli-only"
assert_contains "$help_out" "--dir" "--help lists --dir"
assert_contains "$help_out" "--bin-dir" "--help lists --bin-dir"
assert_contains "$help_out" "--repo" "--help lists --repo"
assert_contains "$help_out" "--branch" "--help lists --branch"
assert_contains "$help_out" "--skip-helper" "--help lists --skip-helper"
assert_contains "$help_out" "--dry-run" "--help lists --dry-run"

# 3. Unknown flag exits non-zero
set +e
bad_flag_out="$(bash "$INSTALLER" --unknown-flag 2>&1)"
bad_flag_rc=$?
set -e
if [ "$bad_flag_rc" -ne 0 ]; then
  pass "unknown flag exits non-zero"
else
  fail "unknown flag exits non-zero" "got exit code 0"
fi
assert_contains "$bad_flag_out" "Unknown option" "unknown flag prints helpful error"

# 4. --dry-run prints planned steps and modifies nothing on disk
DRY_DIR="${TMP_ROOT}/dry-app"
DRY_BIN="${TMP_ROOT}/dry-bin"
set +e
dry_out="$(bash "$INSTALLER" \
  --dir "$DRY_DIR" \
  --bin-dir "$DRY_BIN" \
  --repo "$TEST_REPO" \
  --branch "$CURRENT_BRANCH" \
  --skip-helper \
  --dry-run 2>&1)"
dry_rc=$?
set -e
if [ "$dry_rc" -eq 0 ]; then
  pass "--dry-run exits 0"
else
  fail "--dry-run exits 0" "exit code=${dry_rc}"
fi
assert_contains "$dry_out" "[dry-run]" "--dry-run prints dry-run steps"
assert_contains "$dry_out" "git clone --depth 1" "--dry-run plans shallow git clone"
assert_contains "$dry_out" "npm ci" "--dry-run plans npm ci"
assert_contains "$dry_out" "npm run build" "--dry-run plans npm run build"
if [ ! -e "$DRY_DIR" ] && [ ! -e "$DRY_BIN" ]; then
  pass "--dry-run does not create target directories"
else
  fail "--dry-run does not create target directories" "found created path on disk"
fi

# 5. Dirty working tree in --dir is refused safely
DIRTY_DIR="${TMP_ROOT}/dirty-app"
DIRTY_BIN="${TMP_ROOT}/dirty-bin"
mkdir -p "$DIRTY_DIR"
git -C "$DIRTY_DIR" init --quiet
git -C "$DIRTY_DIR" config user.email "test@example.com"
git -C "$DIRTY_DIR" config user.name "Test User"
printf 'original\n' >"${DIRTY_DIR}/tracked.txt"
git -C "$DIRTY_DIR" add tracked.txt
git -C "$DIRTY_DIR" commit --quiet -m "initial"
printf 'local-edit\n' >"${DIRTY_DIR}/tracked.txt"

set +e
dirty_out="$(bash "$INSTALLER" \
  --dir "$DIRTY_DIR" \
  --bin-dir "$DIRTY_BIN" \
  --repo "$TEST_REPO" \
  --branch "$CURRENT_BRANCH" \
  --skip-helper 2>&1)"
dirty_rc=$?
set -e
if [ "$dirty_rc" -ne 0 ]; then
  pass "dirty --dir exits non-zero"
else
  fail "dirty --dir exits non-zero" "got exit code 0"
fi
assert_contains "$dirty_out" "uncommitted changes" "dirty --dir explains uncommitted changes"
if [ "$(cat "${DIRTY_DIR}/tracked.txt")" = "local-edit" ] && [ ! -e "${DIRTY_BIN}/align" ]; then
  pass "dirty --dir preserves local edits and skips wrapper install"
else
  fail "dirty --dir preserves local edits and skips wrapper install"
fi

# 6. Non-empty non-git directory in --dir is refused safely
NONGIT_DIR="${TMP_ROOT}/non-git"
NONGIT_BIN="${TMP_ROOT}/non-git-bin"
mkdir -p "$NONGIT_DIR"
printf 'keep-me\n' >"${NONGIT_DIR}/existing.txt"

set +e
nongit_out="$(bash "$INSTALLER" \
  --dir "$NONGIT_DIR" \
  --bin-dir "$NONGIT_BIN" \
  --repo "$TEST_REPO" \
  --branch "$CURRENT_BRANCH" \
  --skip-helper 2>&1)"
nongit_rc=$?
set -e
if [ "$nongit_rc" -ne 0 ] && [ "$(cat "${NONGIT_DIR}/existing.txt")" = "keep-me" ]; then
  pass "non-empty non-git --dir is refused safely"
else
  fail "non-empty non-git --dir is refused safely" "rc=${nongit_rc} output=${nongit_out}"
fi

# 7. Isolated end-to-end install with --skip-helper
INSTALL_DIR="${TMP_ROOT}/align-app"
TMP_BIN="${TMP_ROOT}/bin"
set +e
install_out="$(bash "$INSTALLER" \
  --dir "$INSTALL_DIR" \
  --bin-dir "$TMP_BIN" \
  --repo "$TEST_REPO" \
  --branch "$CURRENT_BRANCH" \
  --skip-helper 2>&1)"
install_rc=$?
set -e
if [ "$install_rc" -eq 0 ]; then
  pass "isolated --skip-helper install exits 0"
else
  fail "isolated --skip-helper install exits 0" "exit code=${install_rc}"
fi
assert_contains "$install_out" "align login --server http://127.0.0.1:3100 && align install" "install prints pairing next step"
assert_contains "$install_out" "align on" "install prints align on next step"
assert_contains "$install_out" "export PATH=" "install prints PATH export hint for non-PATH bin dir"

if [ -x "${TMP_BIN}/align" ]; then
  pass "installed wrapper ${TMP_BIN}/align is executable"
else
  fail "installed wrapper ${TMP_BIN}/align is executable"
fi

RESOLVED_NODE="$(command -v node)"
wrapper_text="$(cat "${TMP_BIN}/align")"
assert_contains "$wrapper_text" "NODE_BIN=\"${RESOLVED_NODE}\"" "wrapper pins validated Node 24+ binary path"
assert_contains "$wrapper_text" 'NODE_BIN="node"' "wrapper includes fallback to node on PATH"

# Verify wrapper works in a minimal non-interactive PATH without node on PATH
set +e
minimal_path_out="$(PATH="/usr/bin:/bin" "${TMP_BIN}/align" --version 2>&1)"
minimal_path_rc=$?
set -e
if [ "$minimal_path_rc" -eq 0 ]; then
  pass "wrapper executes under minimal PATH using pinned Node binary"
else
  fail "wrapper executes under minimal PATH using pinned Node binary" "rc=${minimal_path_rc} out=${minimal_path_out}"
fi

# Verify installed CLI executes and exits 0
set +e
cli_help_out="$("${TMP_BIN}/align" --help 2>&1)"
cli_help_rc=$?
set -e
if [ "$cli_help_rc" -eq 0 ]; then
  pass "installed align --help executes and exits 0"
else
  fail "installed align --help executes and exits 0" "exit code=${cli_help_rc}"
fi
assert_contains "$cli_help_out" "align" "installed align --help outputs CLI usage"

# 8. Re-running installer against clean existing checkout updates cleanly
set +e
rerun_out="$(bash "$INSTALLER" \
  --dir "$INSTALL_DIR" \
  --bin-dir "$TMP_BIN" \
  --repo "$TEST_REPO" \
  --branch "$CURRENT_BRANCH" \
  --skip-helper 2>&1)"
rerun_rc=$?
set -e
if [ "$rerun_rc" -eq 0 ]; then
  pass "idempotent update re-run exits 0"
else
  fail "idempotent update re-run exits 0" "exit code=${rerun_rc}"
fi
assert_contains "$rerun_out" "Updated existing checkout" "re-run updates existing clean checkout"

if "${TMP_BIN}/align" --help >/dev/null 2>&1; then
  pass "align --help works after update re-run"
else
  fail "align --help works after update re-run"
fi

# 9. True shallow-clone update (via file://) succeeds even when upstream advances by multiple commits
UPSTREAM_REPO="${TMP_ROOT}/upstream-origin"
ADVANCE_DIR="${TMP_ROOT}/align-advance"
ADVANCE_BIN="${TMP_ROOT}/advance-bin"
git clone --quiet --branch "$CURRENT_BRANCH" "$TEST_REPO" "$UPSTREAM_REPO"
UPSTREAM_URL="file://${UPSTREAM_REPO}"

set +e
init_shallow_out="$(bash "$INSTALLER" \
  --dir "$ADVANCE_DIR" \
  --bin-dir "$ADVANCE_BIN" \
  --repo "$UPSTREAM_URL" \
  --branch "$CURRENT_BRANCH" \
  --skip-helper 2>&1)"
init_shallow_rc=$?
set -e
if [ "$init_shallow_rc" -eq 0 ] && [ "$(git -C "$ADVANCE_DIR" rev-parse --is-shallow-repository)" = "true" ]; then
  pass "file:// install creates a true shallow clone"
else
  fail "file:// install creates a true shallow clone" "rc=${init_shallow_rc} shallow=$(git -C "$ADVANCE_DIR" rev-parse --is-shallow-repository 2>/dev/null || echo err) out=${init_shallow_out}"
fi

git -C "$UPSTREAM_REPO" config user.email "test@example.com"
git -C "$UPSTREAM_REPO" config user.name "Test"
printf 'upstream-1\n' >"${UPSTREAM_REPO}/upstream-advance.txt"
git -C "$UPSTREAM_REPO" add upstream-advance.txt
git -C "$UPSTREAM_REPO" commit -q -m "Upstream commit 1"
printf 'upstream-2\n' >>"${UPSTREAM_REPO}/upstream-advance.txt"
git -C "$UPSTREAM_REPO" add upstream-advance.txt
git -C "$UPSTREAM_REPO" commit -q -m "Upstream commit 2"
NEW_UPSTREAM_SHA="$(git -C "$UPSTREAM_REPO" rev-parse HEAD)"

set +e
advance_out="$(bash "$INSTALLER" \
  --dir "$ADVANCE_DIR" \
  --bin-dir "$ADVANCE_BIN" \
  --repo "$UPSTREAM_URL" \
  --branch "$CURRENT_BRANCH" \
  --skip-helper 2>&1)"
advance_rc=$?
set -e
if [ "$advance_rc" -eq 0 ] && [ "$(git -C "$ADVANCE_DIR" rev-parse HEAD)" = "$NEW_UPSTREAM_SHA" ]; then
  pass "shallow-clone update advances cleanly across new upstream commits"
else
  fail "shallow-clone update advances cleanly across new upstream commits" "rc=${advance_rc} head=$(git -C "$ADVANCE_DIR" rev-parse HEAD) want=${NEW_UPSTREAM_SHA} out=${advance_out}"
fi

# 10. Local unpushed commits in --dir are refused safely
git -C "$ADVANCE_DIR" config user.email "test@example.com"
git -C "$ADVANCE_DIR" config user.name "Test"
printf 'local-commit\n' >"${ADVANCE_DIR}/local-only.txt"
git -C "$ADVANCE_DIR" add local-only.txt
git -C "$ADVANCE_DIR" commit -q -m "Local commit"
LOCAL_SHA="$(git -C "$ADVANCE_DIR" rev-parse HEAD)"

set +e
local_out="$(bash "$INSTALLER" \
  --dir "$ADVANCE_DIR" \
  --bin-dir "$ADVANCE_BIN" \
  --repo "$UPSTREAM_URL" \
  --branch "$CURRENT_BRANCH" \
  --skip-helper 2>&1)"
local_rc=$?
set -e
if [ "$local_rc" -ne 0 ] && [ "$(git -C "$ADVANCE_DIR" rev-parse HEAD)" = "$LOCAL_SHA" ]; then
  pass "local unpushed commits in --dir are refused safely"
else
  fail "local unpushed commits in --dir are refused safely" "rc=${local_rc} out=${local_out}"
fi
assert_contains "$local_out" "local commits" "local commit refusal explains why"

# 11. --cli-only fast-path dry-run, fail-closed checksum checks, and real isolated tarball install
CLI_DRY_DIR="${TMP_ROOT}/cli-only-dry"
CLI_DRY_BIN="${TMP_ROOT}/cli-only-dry-bin"
set +e
cli_dry_out="$(bash "$INSTALLER" \
  --cli-only \
  --dir "$CLI_DRY_DIR" \
  --bin-dir "$CLI_DRY_BIN" \
  --dry-run 2>&1)"
cli_dry_rc=$?
set -e
if [ "$cli_dry_rc" -eq 0 ]; then
  pass "--cli-only --dry-run exits 0"
else
  fail "--cli-only --dry-run exits 0" "exit code=${cli_dry_rc} out=${cli_dry_out}"
fi
assert_contains "$cli_dry_out" "zero git clone, zero npm ci, zero tsc" "--cli-only --dry-run uses fast path"
if printf '%s' "$cli_dry_out" | grep -Fq -- "git clone --depth 1"; then
  fail "--cli-only --dry-run skips git clone" "unexpected git clone in output"
else
  pass "--cli-only --dry-run skips git clone"
fi
if [ ! -e "$CLI_DRY_DIR" ] && [ ! -e "$CLI_DRY_BIN" ]; then
  pass "--cli-only --dry-run modifies nothing on disk"
else
  fail "--cli-only --dry-run modifies nothing on disk" "found created path on disk"
fi

# --tarball-url without --tarball-sha256 fails closed
set +e
no_sha_out="$(bash "$INSTALLER" --cli-only --tarball-url "/tmp/fake.tgz" --dir "$CLI_DRY_DIR" --bin-dir "$CLI_DRY_BIN" 2>&1)"
no_sha_rc=$?
set -e
if [ "$no_sha_rc" -ne 0 ]; then
  pass "--cli-only refuses --tarball-url without --tarball-sha256"
else
  fail "--cli-only refuses --tarball-url without --tarball-sha256" "got exit code 0"
fi
assert_contains "$no_sha_out" "--tarball-sha256 is required" "--cli-only explains missing checksum"

# Build a real local tarball from the already-built align-agent inside INSTALL_DIR (zero network)
PACK_OUT="${TMP_ROOT}/packed"
mkdir -p "$PACK_OUT"
(cd "${INSTALL_DIR}/packages/align-agent" && npm pack --quiet --pack-destination "$PACK_OUT" >/dev/null)
PACK_TGZ="$(ls "$PACK_OUT"/liminal-align-agent-*.tgz | head -n 1)"
if command -v sha256sum >/dev/null 2>&1; then
  PACK_SHA="$(sha256sum "$PACK_TGZ" | awk '{print tolower($1)}')"
else
  PACK_SHA="$(shasum -a 256 "$PACK_TGZ" | awk '{print tolower($1)}')"
fi

# Wrong SHA-256 fails closed and does not create wrapper
CLI_BAD_DIR="${TMP_ROOT}/cli-bad-sha"
CLI_BAD_BIN="${TMP_ROOT}/cli-bad-sha-bin"
set +e
bad_sha_out="$(bash "$INSTALLER" \
  --cli-only \
  --tarball-url "file://${PACK_TGZ}" \
  --tarball-sha256 "0000000000000000000000000000000000000000000000000000000000000000" \
  --dir "$CLI_BAD_DIR" \
  --bin-dir "$CLI_BAD_BIN" 2>&1)"
bad_sha_rc=$?
set -e
if [ "$bad_sha_rc" -ne 0 ] && [ ! -e "${CLI_BAD_BIN}/align" ]; then
  pass "--cli-only rejects bad SHA-256 and skips wrapper install"
else
  fail "--cli-only rejects bad SHA-256 and skips wrapper install" "rc=${bad_sha_rc} out=${bad_sha_out}"
fi
assert_contains "$bad_sha_out" "SHA-256 checksum mismatch" "--cli-only reports checksum mismatch"

# Valid SHA-256 installs cleanly and executes align --version and align --help
CLI_REAL_DIR="${TMP_ROOT}/cli-only-real"
CLI_REAL_BIN="${TMP_ROOT}/cli-only-real-bin"
set +e
cli_real_out="$(bash "$INSTALLER" \
  --cli-only \
  --tarball-url "file://${PACK_TGZ}" \
  --tarball-sha256 "$PACK_SHA" \
  --dir "$CLI_REAL_DIR" \
  --bin-dir "$CLI_REAL_BIN" 2>&1)"
cli_real_rc=$?
set -e
if [ "$cli_real_rc" -eq 0 ] && [ -x "${CLI_REAL_BIN}/align" ]; then
  pass "--cli-only verified tarball install succeeds"
else
  fail "--cli-only verified tarball install succeeds" "rc=${cli_real_rc} out=${cli_real_out}"
fi
assert_contains "$cli_real_out" "Align CLI installed (--cli-only fast path)." "--cli-only prints fast-path summary"
if printf '%s' "$cli_real_out" | grep -Fq -- "npx -y @liminal/align-agent"; then
  fail "--cli-only post-install note omits unpublished npx package" "found npx -y @liminal/align-agent in output"
else
  pass "--cli-only post-install note omits unpublished npx package"
fi
# Verify no leftover staging directories remain in parent dir after both failed and successful --cli-only installs
leftover_tmp="$(find "$TMP_ROOT" -maxdepth 2 -name '.align-cli-install.*' 2>/dev/null || true)"
if [ -z "$leftover_tmp" ]; then
  pass "--cli-only leaves no .align-cli-install.* staging dirs after failures or success"
else
  fail "--cli-only leaves no .align-cli-install.* staging dirs after failures or success" "found: ${leftover_tmp}"
fi
# Verify fetch_archive enforces HTTPS (--proto '=https') and rejects plain http://
if grep -Fq -- "--proto '=https'" "$INSTALLER"; then
  pass "scripts/install.sh passes --proto '=https' to curl for remote downloads"
else
  fail "scripts/install.sh passes --proto '=https' to curl for remote downloads"
fi
set +e
http_out="$(bash "$INSTALLER" \
  --cli-only \
  --tarball-url "http://example.com/liminal-align-agent.tgz" \
  --tarball-sha256 "$PACK_SHA" \
  --dir "${TMP_ROOT}/cli-http-reject" \
  --bin-dir "${TMP_ROOT}/cli-http-reject-bin" 2>&1)"
http_rc=$?
set -e
if [ "$http_rc" -ne 0 ]; then
  pass "--cli-only rejects plain http:// tarball URL"
else
  fail "--cli-only rejects plain http:// tarball URL" "got exit code 0"
fi
assert_contains "$http_out" "must use https://" "--cli-only explains plain http:// refusal"
PACK_VER="$(node -p 'require(process.argv[1]).version' "${INSTALL_DIR}/packages/align-agent/package.json")"
cli_ver="$("${CLI_REAL_BIN}/align" --version 2>&1)"
assert_contains "$cli_ver" "$PACK_VER" "--cli-only installed binary reports packed version (${PACK_VER})"
if "${CLI_REAL_BIN}/align" --help >/dev/null 2>&1; then
  pass "--cli-only installed align --help exits 0"
else
  fail "--cli-only installed align --help exits 0"
fi

# --helper-url without --helper-sha256 fails closed
set +e
no_hsha_out="$(bash "$INSTALLER" --cli-only --tarball-url "file://${PACK_TGZ}" --tarball-sha256 "$PACK_SHA" --helper-url "/tmp/fake-helper.tar.gz" --dir "$CLI_DRY_DIR" --bin-dir "$CLI_DRY_BIN" 2>&1)"
no_hsha_rc=$?
set -e
if [ "$no_hsha_rc" -ne 0 ]; then
  pass "--cli-only refuses --helper-url without --helper-sha256"
else
  fail "--cli-only refuses --helper-url without --helper-sha256" "got exit code 0"
fi
assert_contains "$no_hsha_out" "--helper-sha256 is required" "--cli-only explains missing helper checksum"

# Build a real local dummy helper archive (zero network) and verify fail-closed + verified install + --skip-helper
HELPER_SRC_DIR="${TMP_ROOT}/helper-src"
mkdir -p "$HELPER_SRC_DIR"
printf '#!/bin/sh\necho helper-ok\n' > "${HELPER_SRC_DIR}/align-confirm-helper"
chmod 755 "${HELPER_SRC_DIR}/align-confirm-helper"
HELPER_TGZ="${TMP_ROOT}/align-confirm-helper-test.tar.gz"
tar -czf "$HELPER_TGZ" -C "$HELPER_SRC_DIR" align-confirm-helper
if command -v sha256sum >/dev/null 2>&1; then
  HELPER_SHA="$(sha256sum "$HELPER_TGZ" | awk '{print tolower($1)}')"
else
  HELPER_SHA="$(shasum -a 256 "$HELPER_TGZ" | awk '{print tolower($1)}')"
fi

CLI_BAD_HELPER_DIR="${TMP_ROOT}/cli-bad-helper"
CLI_BAD_HELPER_BIN="${TMP_ROOT}/cli-bad-helper-bin"
set +e
bad_hsha_out="$(bash "$INSTALLER" \
  --cli-only \
  --tarball-url "file://${PACK_TGZ}" \
  --tarball-sha256 "$PACK_SHA" \
  --helper-url "file://${HELPER_TGZ}" \
  --helper-sha256 "0000000000000000000000000000000000000000000000000000000000000000" \
  --dir "$CLI_BAD_HELPER_DIR" \
  --bin-dir "$CLI_BAD_HELPER_BIN" 2>&1)"
bad_hsha_rc=$?
set -e
if [ "$bad_hsha_rc" -ne 0 ] && [ ! -e "${CLI_BAD_HELPER_BIN}/align" ]; then
  pass "--cli-only rejects bad helper SHA-256 and skips wrapper install"
else
  fail "--cli-only rejects bad helper SHA-256 and skips wrapper install" "rc=${bad_hsha_rc} out=${bad_hsha_out}"
fi
assert_contains "$bad_hsha_out" "SHA-256 checksum mismatch for helper archive" "--cli-only reports helper checksum mismatch"

CLI_HELPER_DIR="${TMP_ROOT}/cli-with-helper"
CLI_HELPER_BIN="${TMP_ROOT}/cli-with-helper-bin"
set +e
cli_helper_out="$(bash "$INSTALLER" \
  --cli-only \
  --tarball-url "file://${PACK_TGZ}" \
  --tarball-sha256 "$PACK_SHA" \
  --helper-url "file://${HELPER_TGZ}" \
  --helper-sha256 "$HELPER_SHA" \
  --dir "$CLI_HELPER_DIR" \
  --bin-dir "$CLI_HELPER_BIN" 2>&1)"
cli_helper_rc=$?
set -e
if [ "$cli_helper_rc" -eq 0 ] && [ -x "${CLI_HELPER_DIR}/dist/native/align-confirm-helper" ]; then
  pass "--cli-only installs verified macOS Touch ID helper into dist/native/align-confirm-helper"
else
  fail "--cli-only installs verified macOS Touch ID helper into dist/native/align-confirm-helper" "rc=${cli_helper_rc} out=${cli_helper_out}"
fi

CLI_SKIP_HELPER_DIR="${TMP_ROOT}/cli-skip-helper"
CLI_SKIP_HELPER_BIN="${TMP_ROOT}/cli-skip-helper-bin"
set +e
cli_skip_out="$(bash "$INSTALLER" \
  --cli-only \
  --tarball-url "file://${PACK_TGZ}" \
  --tarball-sha256 "$PACK_SHA" \
  --helper-url "file://${HELPER_TGZ}" \
  --helper-sha256 "$HELPER_SHA" \
  --skip-helper \
  --dir "$CLI_SKIP_HELPER_DIR" \
  --bin-dir "$CLI_SKIP_HELPER_BIN" 2>&1)"
cli_skip_rc=$?
set -e
if [ "$cli_skip_rc" -eq 0 ] && [ ! -e "${CLI_SKIP_HELPER_DIR}/dist/native/align-confirm-helper" ]; then
  pass "--cli-only --skip-helper omits helper install cleanly"
else
  fail "--cli-only --skip-helper omits helper install cleanly" "rc=${cli_skip_rc} out=${cli_skip_out}"
fi

printf '\nSummary: %d passed, %d failed\n' "$PASS_COUNT" "$FAIL_COUNT"
if [ "$FAIL_COUNT" -ne 0 ]; then
  exit 1
fi
