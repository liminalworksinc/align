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
assert_contains "$help_out" "--app-only" "--help lists --app-only"
assert_contains "$help_out" "--from-source" "--help lists --from-source"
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

# A git command that is there and does not run: a new Mac's only offers to install Apple's developer tools.
NO_GIT="${TMP_ROOT}/no-git"
mkdir -p "$NO_GIT"
printf '#!/bin/sh\necho "xcode-select: note: No developer tools were found, requesting install." >&2\nexit 1\n' >"${NO_GIT}/git"
chmod 755 "${NO_GIT}/git"
set +e
no_git_out="$(PATH="${NO_GIT}:${PATH}" bash "$INSTALLER" --dir "$DRY_DIR" --bin-dir "$DRY_BIN" --repo "$TEST_REPO" 2>&1)"
no_git_rc=$?
set -e
if [ "$no_git_rc" -ne 0 ] && [ ! -e "$DRY_DIR" ]; then pass "a git command that does not run stops the install"; else fail "a git command that does not run stops the install" "rc=${no_git_rc} out=${no_git_out}"; fi
assert_contains "$no_git_out" "xcode-select --install" "a git command that does not run is answered with how to install git"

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
# zsh, a Mac's shell, would pass such a comment on to the command as arguments.
if printf '%s\n' "$install_out" | grep -Eq '^ +(cd|align) .*[[:space:]]#'; then
  fail "no command the installer prints has a comment after it" "$(printf '%s\n' "$install_out" | grep -E '^ +(cd|align) .*[[:space:]]#')"
else
  pass "no command the installer prints has a comment after it"
fi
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
assert_contains "$cli_dry_out" "nothing is compiled" "--cli-only --dry-run plans the prebuilt command"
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
assert_contains "$cli_real_out" "Align CLI installed (--cli-only)." "--cli-only prints its summary"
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

# 12. The default install is the pinned release: its tag, verified against its commit id, never the tip of main.
# The fixture is a tiny stand-in for the repository (no packages to download), and the installer under test is a copy
# whose pinned commit is the fixture's: the real installer has no setting that changes the pin.
FAKE_REPO="${TMP_ROOT}/release-origin"
FAKE_URL="file://${FAKE_REPO}"
REL_TAG="$(sed -nE 's/^PINNED_RELEASE_VERSION="([^"]+)"$/agent-v\1/p' "$INSTALLER")"
fake_git() { git -C "$FAKE_REPO" -c user.email=test@example.com -c user.name=Test "$@"; }
fake_commit() { # fake_commit <text the CLI prints> <database schema>
  printf '{"name":"fake","version":"1.0.0","scripts":{"build":"mkdir -p dist && cp cli.js dist/cli.js"}}\n' >"${FAKE_REPO}/packages/align-agent/package.json"
  printf '{"name":"fake","version":"1.0.0","lockfileVersion":3,"requires":true,"packages":{"":{"name":"fake","version":"1.0.0"}}}\n' >"${FAKE_REPO}/packages/align-agent/package-lock.json"
  printf 'console.log("%s");\n' "$1" >"${FAKE_REPO}/packages/align-agent/cli.js"
  printf 'export const SCHEMA_VERSION = %s;\n' "$2" >"${FAKE_REPO}/lib/v2/core.mts"
  printf '# Rules\n\n- One.\n' >"${FAKE_REPO}/AGENTS.md"
  fake_git add .gitignore AGENTS.md packages lib
  fake_git commit --quiet -m "$1"
}
mkdir -p "${FAKE_REPO}/packages/align-agent" "${FAKE_REPO}/lib/v2"
git -C "$FAKE_REPO" init --quiet -b main
printf 'node_modules/\ndist/\n.next/\n' >"${FAKE_REPO}/.gitignore"
fake_commit "old release" 1
fake_git tag agent-v0.0.1
OLD_SHA="$(fake_git rev-parse HEAD)"
fake_commit "released" 2
fake_git tag "$REL_TAG"
REL_SHA="$(fake_git rev-parse HEAD)"
fake_commit "tip of main" 2
TIP_SHA="$(fake_git rev-parse HEAD)"

# The release's prebuilt command, which says so when it runs.
FAKE_PKG="${TMP_ROOT}/fake-package"
mkdir -p "${FAKE_PKG}/package/dist"
printf 'console.log("prebuilt");\n' >"${FAKE_PKG}/package/dist/cli.js"
FAKE_TGZ="${TMP_ROOT}/fake-release.tgz"
tar -czf "$FAKE_TGZ" -C "$FAKE_PKG" package
FAKE_SHA="$( (sha256sum "$FAKE_TGZ" 2>/dev/null || shasum -a 256 "$FAKE_TGZ") | awk '{print tolower($1)}')"

PINNED_COPY="${TMP_ROOT}/install-pinned.sh"
sed -E -e "s/^PINNED_RELEASE_COMMIT=.*/PINNED_RELEASE_COMMIT=\"${REL_SHA}\"/" \
  -e "s#^PINNED_TARBALL_URL=.*#PINNED_TARBALL_URL=\"file://${FAKE_TGZ}\"#" \
  -e "s/^PINNED_TARBALL_SHA256=.*/PINNED_TARBALL_SHA256=\"${FAKE_SHA}\"/" "$INSTALLER" >"$PINNED_COPY"

REL_DIR="${TMP_ROOT}/release-app"
REL_BIN="${TMP_ROOT}/release-bin"
install_pinned() { bash "$PINNED_COPY" --dir "$REL_DIR" --bin-dir "$REL_BIN" --repo "$FAKE_URL" --skip-helper "$@" 2>&1; }
head_of() { git -C "$1" rev-parse HEAD 2>/dev/null || echo none; }
expect() { # expect <label> <wanted exit: 0 or 1> <actual exit> <output> <wanted HEAD> <dir>
  local as_wanted=1
  if [ "$2" -eq 0 ] && [ "$3" -ne 0 ]; then as_wanted=0; fi
  if [ "$2" -ne 0 ] && [ "$3" -eq 0 ]; then as_wanted=0; fi
  if [ "$as_wanted" -eq 1 ] && [ "$(head_of "$6")" = "$5" ]; then pass "$1"; else fail "$1" "rc=$3 head=$(head_of "$6") want=$5 out=$4"; fi
}

set +e
rel_out="$(install_pinned)"; rel_rc=$?
expect "default install checks out the pinned release, not the tip of main" 0 "$rel_rc" "$rel_out" "$REL_SHA" "$REL_DIR"
assert_contains "$rel_out" "Verified ${REL_TAG} is commit ${REL_SHA}" "default install says which commit it verified"
assert_contains "$("${REL_BIN}/align" 2>&1)" "prebuilt" "default install's align is the release's prebuilt command"
assert_contains "$rel_out" "Verified tarball SHA-256 (${FAKE_SHA})" "default install checks the prebuilt command's checksum"
rel_out="$(install_pinned)"; rel_rc=$?
expect "default install re-runs cleanly on its own checkout" 0 "$rel_rc" "$rel_out" "$REL_SHA" "$REL_DIR"
assert_contains "$("${REL_BIN}/align" 2>&1)" "prebuilt" "default install puts the prebuilt command back on a re-run"
case "$rel_out" in
  *"if it is running now"*) fail "a re-run that changes nothing asks nobody to stop a running Align" "$rel_out" ;;
  *) pass "a re-run that changes nothing asks nobody to stop a running Align" ;;
esac

# The default install compiles nothing and downloads no packages; a source build is asked for.
NO_NPM="${TMP_ROOT}/no-npm"
mkdir -p "$NO_NPM"
printf '#!/bin/sh\n[ "$1" = "-v" ] && { echo 11.0.0; exit 0; }\necho "npm $*" >>"%s/calls"\nexit 1\n' "$NO_NPM" >"${NO_NPM}/npm"
chmod 755 "${NO_NPM}/npm"
rel_out="$(PATH="${NO_NPM}:${PATH}"; install_pinned)"; rel_rc=$?
if [ "$rel_rc" -eq 0 ] && [ ! -e "${NO_NPM}/calls" ]; then pass "default install runs no npm install or build"; else fail "default install runs no npm install or build" "rc=${rel_rc} $(cat "${NO_NPM}/calls" 2>/dev/null)"; fi
rel_out="$(install_pinned --from-source)"; rel_rc=$?
expect "--from-source builds the released source" 0 "$rel_rc" "$rel_out" "$REL_SHA" "$REL_DIR"
assert_contains "$("${REL_BIN}/align" 2>&1)" "released" "--from-source runs the command it built"
rel_out="$(ALIGN_TARBALL_URL="$FAKE_TGZ" ALIGN_TARBALL_SHA256="$(printf '0%.0s' $(seq 64))" install_pinned)"; rel_rc=$?
if [ "$rel_rc" -ne 0 ]; then pass "default install refuses a prebuilt command with another checksum"; else fail "default install refuses a prebuilt command with another checksum" "$rel_out"; fi
assert_contains "$("${REL_BIN}/align" 2>&1)" "released" "the refused command leaves the installed one in place"
both_out="$(bash "$INSTALLER" --from-source --cli-only --dry-run 2>&1)"; both_rc=$?
if [ "$both_rc" -ne 0 ]; then pass "--from-source and --cli-only together are refused"; else fail "--from-source and --cli-only together are refused" "$both_out"; fi

# main is a choice, and leaving it returns to the release. A local web app is not left on an old production build.
rel_out="$(install_pinned --branch main)"; rel_rc=$?
expect "--branch main follows the tip of main" 0 "$rel_rc" "$rel_out" "$TIP_SHA" "$REL_DIR"
assert_contains "$("${REL_BIN}/align" 2>&1)" "tip of main" "--branch builds that branch's own command"
assert_contains "$rel_out" "is not a release" "--branch says the code is not a release"
mkdir -p "${REL_DIR}/.next"; printf 'x\n' >"${REL_DIR}/.next/BUILD_ID"
rel_out="$(install_pinned)"; rel_rc=$?
expect "a checkout on main moves to the pinned release" 0 "$rel_rc" "$rel_out" "$REL_SHA" "$REL_DIR"
assert_contains "$("${REL_BIN}/align" 2>&1)" "prebuilt" "a checkout on main moves to the release's prebuilt command"
assert_contains "$rel_out" "if it is running now, stop it first with Ctrl+C" "an update says to stop a running Align before starting the new version"
if [ ! -e "${REL_DIR}/.next/BUILD_ID" ]; then pass "an update retires the old production build"; else fail "an update retires the old production build"; fi

# The checkout an installer before this pin made: branch main, cloned with --branch main.
LEGACY_DIR="${TMP_ROOT}/legacy-app"
git clone --quiet --depth 1 --branch main "$FAKE_URL" "$LEGACY_DIR"
rel_out="$(REL_DIR="$LEGACY_DIR"; install_pinned)"; rel_rc=$?
expect "an install made by an earlier installer updates to the pinned release" 0 "$rel_rc" "$rel_out" "$REL_SHA" "$LEGACY_DIR"

# Starting the web app appended the framework's own block to AGENTS.md, which must not read as the person's edit.
LEGACY_RAN="${TMP_ROOT}/legacy-ran"
git clone --quiet --depth 1 --branch main "$FAKE_URL" "$LEGACY_RAN"
framework_block() { printf '\n<!-- BEGIN:nextjs-agent-rules -->\n\n## Read the docs\n\n<!-- END:nextjs-agent-rules -->\n' >>"${LEGACY_RAN}/AGENTS.md"; }
framework_block
rel_out="$(REL_DIR="$LEGACY_RAN"; install_pinned --dry-run)"; rel_rc=$?
expect "--dry-run on an install whose web app has run changes nothing" 0 "$rel_rc" "$rel_out" "$TIP_SHA" "$LEGACY_RAN"
assert_contains "$(cat "${LEGACY_RAN}/AGENTS.md")" "nextjs-agent-rules" "--dry-run leaves AGENTS.md as it is"
rel_out="$(REL_DIR="$LEGACY_RAN"; install_pinned)"; rel_rc=$?
expect "an install whose web app has run still updates" 0 "$rel_rc" "$rel_out" "$REL_SHA" "$LEGACY_RAN"
framework_block
printf 'My own rule.\n' >>"${LEGACY_RAN}/AGENTS.md"
rel_out="$(REL_DIR="$LEGACY_RAN"; install_pinned)"; rel_rc=$?
expect "a person's own edit to AGENTS.md is still refused" 1 "$rel_rc" "$rel_out" "$REL_SHA" "$LEGACY_RAN"
assert_contains "$(cat "${LEGACY_RAN}/AGENTS.md")" "My own rule." "the refused edit is kept"

# An install of an earlier release (detached at its tag) updates too.
OLDREL_DIR="${TMP_ROOT}/oldrel-app"
git -c advice.detachedHead=false clone --quiet --depth 1 --branch agent-v0.0.1 "$FAKE_URL" "$OLDREL_DIR"
expect "fixture: an earlier release is installed" 0 0 "" "$OLD_SHA" "$OLDREL_DIR"
rel_out="$(REL_DIR="$OLDREL_DIR"; install_pinned)"; rel_rc=$?
expect "an earlier release updates to the pinned release" 0 "$rel_rc" "$rel_out" "$REL_SHA" "$OLDREL_DIR"

# A commit made on the detached release checkout is not lost.
printf 'mine\n' >"${OLDREL_DIR}/mine.txt"
git -C "$OLDREL_DIR" add mine.txt
git -C "$OLDREL_DIR" -c user.email=test@example.com -c user.name=Test commit --quiet -m "Mine"
MINE_SHA="$(head_of "$OLDREL_DIR")"
rel_out="$(REL_DIR="$OLDREL_DIR"; install_pinned)"; rel_rc=$?
expect "a local commit on a release checkout is refused safely" 1 "$rel_rc" "$rel_out" "$MINE_SHA" "$OLDREL_DIR"

# Main ahead by a database step: the release could not open that database, so the installer stops.
fake_commit "newer schema" 3
NEWER_SHA="$(fake_git rev-parse HEAD)"
rel_out="$(install_pinned --branch main)"; rel_rc=$?
expect "--branch main advances over a schema step" 0 "$rel_rc" "$rel_out" "$NEWER_SHA" "$REL_DIR"
rel_out="$(install_pinned)"; rel_rc=$?
expect "going back over a database schema step is refused" 1 "$rel_rc" "$rel_out" "$NEWER_SHA" "$REL_DIR"
assert_contains "$rel_out" "--branch main" "the schema refusal says how to stay on unreleased code"

# --app-only: the web app for a CLI that came from Homebrew. No build, no second `align` on PATH.
APP_DIR="${TMP_ROOT}/app-only"
APP_BIN="${TMP_ROOT}/app-only-bin"
app_out="$(bash "$PINNED_COPY" --app-only --dir "$APP_DIR" --bin-dir "$APP_BIN" --repo "$FAKE_URL" 2>&1)"; app_rc=$?
expect "--app-only checks out the pinned release" 0 "$app_rc" "$app_out" "$REL_SHA" "$APP_DIR"
if [ ! -e "$APP_BIN" ] && [ ! -e "${APP_DIR}/packages/align-agent/dist" ]; then
  pass "--app-only builds no CLI and writes no align command"
else
  fail "--app-only builds no CLI and writes no align command"
fi
assert_contains "$app_out" "npm run quickstart" "--app-only says how to start the web app"
both_out="$(bash "$INSTALLER" --app-only --cli-only --dry-run 2>&1)"; both_rc=$?
if [ "$both_rc" -ne 0 ]; then pass "--app-only and --cli-only together are refused"; else fail "--app-only and --cli-only together are refused" "$both_out"; fi

# A tag that was moved is refused before anything is checked out, for an existing checkout and for a new one.
git -C "$LEGACY_DIR" checkout --quiet main
fake_git tag -f "$REL_TAG" >/dev/null
rel_out="$(REL_DIR="$LEGACY_DIR"; install_pinned)"; rel_rc=$?
expect "a moved release tag is refused on update, and the checkout is left as it was" 1 "$rel_rc" "$rel_out" "$TIP_SHA" "$LEGACY_DIR"
assert_contains "$rel_out" "not the pinned ${REL_SHA}" "a moved release tag is named in the refusal"
MOVED_DIR="${TMP_ROOT}/moved-app"
rel_out="$(REL_DIR="$MOVED_DIR"; REL_BIN="${TMP_ROOT}/moved-bin"; install_pinned)"; rel_rc=$?
if [ "$rel_rc" -ne 0 ] && [ ! -e "$MOVED_DIR" ] && [ ! -e "${TMP_ROOT}/moved-bin" ]; then
  pass "a moved release tag is refused on a new install, and nothing is left behind"
else
  fail "a moved release tag is refused on a new install, and nothing is left behind" "rc=${rel_rc} out=${rel_out}"
fi
fake_git tag -d "$REL_TAG" >/dev/null
rel_out="$(REL_DIR="$MOVED_DIR"; REL_BIN="${TMP_ROOT}/moved-bin"; install_pinned)"; rel_rc=$?
if [ "$rel_rc" -ne 0 ] && [ ! -e "$MOVED_DIR" ]; then pass "a missing release tag fails and leaves nothing"; else fail "a missing release tag fails and leaves nothing" "$rel_out"; fi
assert_contains "$rel_out" "--branch <name>" "a missing release tag says how to name a branch"
set -e

# 13. The places that name the release agree: a bump that misses one fails here.
PIN_CHECK="$(cd "$REPO_ROOT" && node --no-warnings --input-type=module -e '
  import fs from "node:fs";
  import { AGENT_RELEASE } from "./lib/paste-lines.ts";
  const sh = fs.readFileSync("scripts/install.sh", "utf8");
  const pin = (n) => new RegExp("^" + n + "=\"([^\"]*)\"$", "m").exec(sh)?.[1];
  const problems = [];
  if (pin("PINNED_RELEASE_VERSION") !== AGENT_RELEASE?.version) problems.push("version differs from AGENT_RELEASE");
  if (pin("PINNED_TARBALL_SHA256") !== AGENT_RELEASE?.sha256) problems.push("tarball SHA-256 differs from AGENT_RELEASE");
  if (!/^[0-9a-f]{40}$/.test(pin("PINNED_RELEASE_COMMIT") ?? "")) problems.push("PINNED_RELEASE_COMMIT is not a full commit id");
  if (!fs.readFileSync("lib/paste-lines.ts", "utf8").includes(pin("PINNED_RELEASE_COMMIT"))) problems.push("lib/paste-lines.ts names another build commit");
  console.log(problems.join("; ") || "agree");
' 2>&1)" || true
if [ "$PIN_CHECK" = "agree" ]; then pass "install.sh and lib/paste-lines.ts pin the same release"; else fail "install.sh and lib/paste-lines.ts pin the same release" "$PIN_CHECK"; fi
PIN_COMMIT="$(sed -nE 's/^PINNED_RELEASE_COMMIT="([^"]+)"$/\1/p' "$INSTALLER")"
if TAG_COMMIT="$(git -C "$REPO_ROOT" rev-parse --verify --quiet "refs/tags/${REL_TAG}^{commit}")"; then
  if [ "$TAG_COMMIT" = "$PIN_COMMIT" ]; then pass "the pinned commit is where ${REL_TAG} points"; else fail "the pinned commit is where ${REL_TAG} points" "tag=${TAG_COMMIT} pin=${PIN_COMMIT}"; fi
else
  printf 'SKIP  the pinned commit is where %s points (this checkout has no tags; the default install itself checks it)\n' "$REL_TAG"
fi

# 14. Running the web app from the installed checkout sends no usage reports and edits no file in it.
if grep -Eq '^[[:space:]]*agentRules: false,' "${REPO_ROOT}/next.config.ts"; then pass "the web app does not edit AGENTS.md when it runs"; else fail "the web app does not edit AGENTS.md when it runs"; fi
if [ "$(grep -Ec '"(dev|build|start)": "node scripts/next.mjs ' "${REPO_ROOT}/package.json")" -eq 3 ] &&
  grep -q 'NEXT_TELEMETRY_DISABLED ??= "1"' "${REPO_ROOT}/scripts/next.mjs" &&
  grep -q 'NEXT_TELEMETRY_DISABLED ??= "1"' "${REPO_ROOT}/scripts/quickstart.mjs" &&
  [ "$(grep -c 'NEXT_TELEMETRY_DISABLED=1' "${REPO_ROOT}/Dockerfile")" -eq 2 ]; then
  pass "every shipped way to build or start the web app turns usage reports off"
else
  fail "every shipped way to build or start the web app turns usage reports off"
fi

printf '\nSummary: %d passed, %d failed\n' "$PASS_COUNT" "$FAIL_COUNT"
if [ "$FAIL_COUNT" -ne 0 ]; then
  exit 1
fi
