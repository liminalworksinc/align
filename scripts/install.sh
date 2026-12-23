#!/usr/bin/env bash
# Align CLI and local setup installer.
#
# Intended usage:
#   curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash
#
# It installs the released version pinned below, never the tip of main: the web app's source at the release tag, checked
# against the pinned commit id before any of it is checked out or run, and the released, already built `align` command,
# checked against its pinned SHA-256. --from-source builds the command from that same source instead. Developers who want
# unreleased code ask for it with --branch main.
#
# Audit before running, or preview with:
#   curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash -s -- --dry-run

set -euo pipefail

MIN_NODE_MAJOR=24
DEFAULT_INSTALL_DIR="${ALIGN_INSTALL_DIR:-$HOME/.align-app}"
DEFAULT_CLI_DIR="${ALIGN_CLI_DIR:-$HOME/.local/lib/align-agent}"
DEFAULT_BIN_DIR="${ALIGN_BIN_DIR:-$HOME/.local/bin}"
DEFAULT_REPO_URL="${ALIGN_REPO_URL:-https://github.com/liminalworksinc/align.git}"
DEFAULT_BRANCH="${ALIGN_BRANCH:-}"
# The pinned release. Bump all four values together (packages/align-agent/README.md, "Publishing a release");
# scripts/test-install.sh checks them against AGENT_RELEASE in lib/paste-lines.ts and against the tag itself.
PINNED_RELEASE_VERSION="0.5.0"
PINNED_RELEASE_TAG="agent-v${PINNED_RELEASE_VERSION}"
PINNED_RELEASE_COMMIT="907fac39f8a98c71de5d703b15fc891d7d1b5aaa"
PINNED_TARBALL_URL="https://github.com/liminalworksinc/align/releases/download/${PINNED_RELEASE_TAG}/liminal-align-agent-${PINNED_RELEASE_VERSION}.tgz"
PINNED_TARBALL_SHA256="c973437eb91307278305120b79dc6243477467d8bacb3ffd542c39ee7aea44e8"
PINNED_HELPER_URL="https://github.com/liminalworksinc/align/releases/download/${PINNED_RELEASE_TAG}/align-confirm-helper-${PINNED_RELEASE_VERSION}-darwin-universal.tar.gz"
PINNED_HELPER_SHA256="de3446eaf925138f5ad4cf2263bc6fc14cd9c3fd58ccd6cd7578709b9a337fcb"

INSTALL_DIR="$DEFAULT_INSTALL_DIR"
DIR_EXPLICIT=0
BIN_DIR="$DEFAULT_BIN_DIR"
REPO_URL="$DEFAULT_REPO_URL"
BRANCH="$DEFAULT_BRANCH"
CLI_ONLY=0
APP_ONLY=0
FROM_SOURCE=0
PREBUILT=0
TARBALL_URL="${ALIGN_TARBALL_URL:-}"
TARBALL_SHA256="${ALIGN_TARBALL_SHA256:-}"
HELPER_URL="${ALIGN_HELPER_URL:-}"
HELPER_SHA256="${ALIGN_HELPER_SHA256:-}"
SKIP_HELPER=0
DRY_RUN=0
NODE_BIN=""
CLI_TMP_WORK=""
NEW_CLONE=""
WEB_APP_UPDATED=0

cleanup_cli_tmp() {
  if [ -n "${CLI_TMP_WORK:-}" ] && [ -d "$CLI_TMP_WORK" ]; then
    rm -rf "$CLI_TMP_WORK"
  fi
  CLI_TMP_WORK=""
  # A clone this run started and did not finish: remove it, so the next run is not stopped by a half-made folder.
  if [ -n "${NEW_CLONE:-}" ] && [ -d "$NEW_CLONE" ]; then
    rm -rf "$NEW_CLONE"
  fi
  NEW_CLONE=""
}
trap cleanup_cli_tmp EXIT
trap 'cleanup_cli_tmp; exit 130' INT
trap 'cleanup_cli_tmp; exit 143' TERM

# Colors only when stdout is an interactive terminal and NO_COLOR is unset.
if [ -t 1 ] && [ -z "${NO_COLOR:-}" ]; then
  C_BOLD=$'\033[1m'
  C_GREEN=$'\033[32m'
  C_YELLOW=$'\033[33m'
  C_RED=$'\033[31m'
  C_CYAN=$'\033[36m'
  C_RESET=$'\033[0m'
else
  C_BOLD=""
  C_GREEN=""
  C_YELLOW=""
  C_RED=""
  C_CYAN=""
  C_RESET=""
fi

step() { printf '%s==>%s %s%s%s\n' "$C_CYAN" "$C_RESET" "$C_BOLD" "$1" "$C_RESET"; }
info() { printf '    %s\n' "$1"; }
ok()   { printf '%s[ok]%s %s\n' "$C_GREEN" "$C_RESET" "$1"; }
warn() { printf '%s[warn]%s %s\n' "$C_YELLOW" "$C_RESET" "$1" >&2; }
die()  { printf '%s[error]%s %s\n' "$C_RED" "$C_RESET" "$1" >&2; exit 1; }

usage() {
  cat <<EOF
Align Installer - installs the released Align web app and its \`align\` command (${PINNED_RELEASE_TAG}).

Usage:
  install.sh [options]

Options:
  --cli-only        Install the \`align\` command only (no git clone or web app; default dir: ${DEFAULT_CLI_DIR})
  --app-only        Get the web app only, without installing an \`align\` command (for a Homebrew CLI)
  --from-source     Build the \`align\` command from the downloaded source instead of using the prebuilt one
  --tarball-url <u|p>
                    Prebuilt command: tarball URL or local path (requires --tarball-sha256)
  --tarball-sha256 <hex>
                    Expected lowercase 64-char SHA-256 checksum for --tarball-url
  --helper-url <u|p>
                    macOS Touch ID helper archive URL or local path (requires --helper-sha256)
  --helper-sha256 <hex>
                    Expected lowercase 64-char SHA-256 checksum for --helper-url
  --dir <path>      Install directory (default: ${DEFAULT_INSTALL_DIR})
  --bin-dir <path>  Directory for the \`align\` executable wrapper (default: ${DEFAULT_BIN_DIR})
  --repo <url>      Git repository URL or local path (default: ${DEFAULT_REPO_URL})
  --branch <name>   For developers: follow the tip of a git branch, such as main, instead of the pinned release
                    (unreleased code, with no pinned commit to check it against; builds the command from source)
  --skip-helper     Skip installing or building the optional macOS Touch ID confirm helper
  --dry-run         Print planned steps without modifying disk
  -h, --help        Show this help message and exit

Environment overrides:
  ALIGN_INSTALL_DIR, ALIGN_CLI_DIR, ALIGN_BIN_DIR, ALIGN_REPO_URL, ALIGN_BRANCH,
  ALIGN_TARBALL_URL, ALIGN_TARBALL_SHA256, ALIGN_HELPER_URL, ALIGN_HELPER_SHA256
EOF
}

resolve_abs_path() {
  local p="$1"
  # shellcheck disable=SC2088
  case "$p" in
    *$'\n'*) die "Path must not contain newlines." ;;
    "~") p="$HOME" ;;
    "~/"*) p="$HOME/${p#~/}" ;;
  esac
  case "$p" in
    /*) ;;
    *) p="$PWD/$p" ;;
  esac
  while [ "$p" != "/" ] && [ "${p%/}" != "$p" ]; do
    p="${p%/}"
  done
  printf '%s\n' "$p"
}

escape_sh_double_quoted() {
  # shellcheck disable=SC2016
  printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' -e 's/\$/\\$/g' -e 's/`/\\`/g'
}

print_node_install_hints() {
  printf '\n' >&2
  printf 'Align requires Node.js %s or newer. Install or switch to Node.js %s+ using one of:\n' "$MIN_NODE_MAJOR" "$MIN_NODE_MAJOR" >&2
  printf '  - nvm:      nvm install %s && nvm use %s\n' "$MIN_NODE_MAJOR" "$MIN_NODE_MAJOR" >&2
  printf '  - fnm:      fnm install %s && fnm use %s\n' "$MIN_NODE_MAJOR" "$MIN_NODE_MAJOR" >&2
  printf '  - Homebrew: brew install node@%s  (or: brew install node)\n' "$MIN_NODE_MAJOR" >&2
  printf '  - Website:  https://nodejs.org/\n' >&2
}

check_prerequisites() {
  step "Checking prerequisites"

  if [ "$CLI_ONLY" -eq 0 ]; then
    # A new Mac has a git command that only offers to install Apple's developer tools.
    if ! git --version >/dev/null 2>&1; then
      die "git is not installed. Install git first (macOS: xcode-select --install, Debian/Ubuntu: sudo apt install git), then run this again."
    fi
    ok "git found ($(git --version))"
  fi

  if ! command -v node >/dev/null 2>&1; then
    printf '%s[error]%s Node.js is not installed.\n' "$C_RED" "$C_RESET" >&2
    print_node_install_hints
    exit 1
  fi

  local node_ver node_major
  node_ver="$(node -v 2>/dev/null || true)"
  node_major="${node_ver#v}"
  node_major="${node_major%%.*}"

  if ! [[ "$node_major" =~ ^[0-9]+$ ]] || [ "$node_major" -lt "$MIN_NODE_MAJOR" ]; then
    printf '%s[error]%s Found Node.js %s, but Node.js %s or newer is required.\n' \
      "$C_RED" "$C_RESET" "${node_ver:-unknown}" "$MIN_NODE_MAJOR" >&2
    print_node_install_hints
    exit 1
  fi
  NODE_BIN="$(command -v node)"
  case "$NODE_BIN" in
    /*) ;;
    *) NODE_BIN="$(resolve_abs_path "$NODE_BIN")" ;;
  esac
  ok "Node.js found (${node_ver} at ${NODE_BIN})"

  if [ "$PREBUILT" -eq 1 ]; then
    if ! command -v tar >/dev/null 2>&1; then
      die "tar is not installed or not on PATH."
    fi
    if ! command -v sha256sum >/dev/null 2>&1 && ! command -v shasum >/dev/null 2>&1; then
      die "Neither sha256sum nor shasum is installed; cannot verify tarball SHA-256."
    fi
    case "$TARBALL_URL" in
      http://*|https://*)
        if ! command -v curl >/dev/null 2>&1; then
          die "curl is not installed; required to download the verified CLI tarball."
        fi
        ;;
    esac
    case "$HELPER_URL" in
      http://*|https://*)
        if ! command -v curl >/dev/null 2>&1; then
          die "curl is not installed; required to download the verified macOS Touch ID helper."
        fi
        ;;
    esac
    ok "Download tools found (tar, sha256 verifier)"
  fi
  if [ "$CLI_ONLY" -eq 1 ]; then
    return 0
  fi

  if ! command -v npm >/dev/null 2>&1; then
    die "npm is not installed or not on PATH. Reinstall Node.js ${MIN_NODE_MAJOR}+ from https://nodejs.org/."
  fi
  ok "npm found (v$(npm -v))"
}

in_path() {
  local target="$1"
  case ":${PATH:-}:" in
    *":${target}:"*|*":${target}/:"*) return 0 ;;
    *) return 1 ;;
  esac
}

parse_args() {
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --cli-only)
        CLI_ONLY=1
        shift
        ;;
      --app-only)
        APP_ONLY=1
        shift
        ;;
      --from-source)
        FROM_SOURCE=1
        shift
        ;;
      --tarball-url)
        [ "$#" -ge 2 ] || die "Missing value for --tarball-url"
        TARBALL_URL="$2"
        shift 2
        ;;
      --tarball-url=*)
        TARBALL_URL="${1#--tarball-url=}"
        shift
        ;;
      --tarball-sha256)
        [ "$#" -ge 2 ] || die "Missing value for --tarball-sha256"
        TARBALL_SHA256="$2"
        shift 2
        ;;
      --tarball-sha256=*)
        TARBALL_SHA256="${1#--tarball-sha256=}"
        shift
        ;;
      --helper-url)
        [ "$#" -ge 2 ] || die "Missing value for --helper-url"
        HELPER_URL="$2"
        shift 2
        ;;
      --helper-url=*)
        HELPER_URL="${1#--helper-url=}"
        shift
        ;;
      --helper-sha256)
        [ "$#" -ge 2 ] || die "Missing value for --helper-sha256"
        HELPER_SHA256="$2"
        shift 2
        ;;
      --helper-sha256=*)
        HELPER_SHA256="${1#--helper-sha256=}"
        shift
        ;;
      --dir)
        [ "$#" -ge 2 ] || die "Missing value for --dir"
        INSTALL_DIR="$2"
        DIR_EXPLICIT=1
        shift 2
        ;;
      --dir=*)
        INSTALL_DIR="${1#--dir=}"
        DIR_EXPLICIT=1
        shift
        ;;
      --bin-dir)
        [ "$#" -ge 2 ] || die "Missing value for --bin-dir"
        BIN_DIR="$2"
        shift 2
        ;;
      --bin-dir=*)
        BIN_DIR="${1#--bin-dir=}"
        shift
        ;;
      --repo)
        [ "$#" -ge 2 ] || die "Missing value for --repo"
        REPO_URL="$2"
        shift 2
        ;;
      --repo=*)
        REPO_URL="${1#--repo=}"
        shift
        ;;
      --branch)
        [ "$#" -ge 2 ] && [ -n "$2" ] || die "Missing value for --branch"
        BRANCH="$2"
        shift 2
        ;;
      --branch=*)
        BRANCH="${1#--branch=}"
        [ -n "$BRANCH" ] || die "Missing value for --branch"
        shift
        ;;
      --skip-helper)
        SKIP_HELPER=1
        shift
        ;;
      --dry-run)
        DRY_RUN=1
        shift
        ;;
      -h|--help)
        usage
        exit 0
        ;;
      *)
        die "Unknown option: $1 (run with --help for usage)"
        ;;
    esac
  done

  if [ "$CLI_ONLY" -eq 1 ] && [ "$APP_ONLY" -eq 1 ]; then
    die "Pass either --cli-only or --app-only, not both."
  fi
  if [ "$CLI_ONLY" -eq 1 ] && [ "$FROM_SOURCE" -eq 1 ]; then
    die "Pass either --cli-only or --from-source, not both: --cli-only downloads no source."
  fi
  # A branch has no prebuilt command.
  [ -z "$BRANCH" ] || FROM_SOURCE=1
  if [ "$CLI_ONLY" -eq 1 ]; then
    PREBUILT=1
    if [ "$DIR_EXPLICIT" -eq 0 ] && [ -z "${ALIGN_INSTALL_DIR:-}" ]; then
      INSTALL_DIR="$DEFAULT_CLI_DIR"
    fi
  elif [ "$APP_ONLY" -eq 0 ] && [ "$FROM_SOURCE" -eq 0 ]; then
    PREBUILT=1
  fi

  if [ "$PREBUILT" -eq 1 ]; then
    local using_pinned_tarball=0
    if [ -z "$TARBALL_URL" ] && [ -z "$TARBALL_SHA256" ]; then
      TARBALL_URL="$PINNED_TARBALL_URL"
      TARBALL_SHA256="$PINNED_TARBALL_SHA256"
      using_pinned_tarball=1
    elif [ -n "$TARBALL_URL" ] && [ -z "$TARBALL_SHA256" ]; then
      die "--tarball-sha256 is required when --tarball-url is set (refusing unverified tarball)."
    elif [ -z "$TARBALL_URL" ] && [ -n "$TARBALL_SHA256" ]; then
      die "--tarball-url is required when --tarball-sha256 is set."
    fi
    if ! [[ "$TARBALL_SHA256" =~ ^[a-f0-9]{64}$ ]]; then
      die "--tarball-sha256 must be a 64-character lowercase hex SHA-256 digest."
    fi

    if [ -n "$HELPER_URL" ] && [ -z "$HELPER_SHA256" ]; then
      die "--helper-sha256 is required when --helper-url is set (refusing unverified helper archive)."
    elif [ -z "$HELPER_URL" ] && [ -n "$HELPER_SHA256" ]; then
      die "--helper-url is required when --helper-sha256 is set."
    elif [ -z "$HELPER_URL" ] && [ -z "$HELPER_SHA256" ] && [ "$using_pinned_tarball" -eq 1 ] && [ "$(uname -s)" = "Darwin" ] && [ "$SKIP_HELPER" -eq 0 ]; then
      HELPER_URL="$PINNED_HELPER_URL"
      HELPER_SHA256="$PINNED_HELPER_SHA256"
    fi
    if [ -n "$HELPER_SHA256" ] && ! [[ "$HELPER_SHA256" =~ ^[a-f0-9]{64}$ ]]; then
      die "--helper-sha256 must be a 64-character lowercase hex SHA-256 digest."
    fi
    if [ "$SKIP_HELPER" -eq 1 ]; then
      HELPER_URL=""
      HELPER_SHA256=""
    fi
  fi

  [ -n "$INSTALL_DIR" ] || die "--dir must not be empty"
  [ -n "$BIN_DIR" ] || die "--bin-dir must not be empty"
  [ -n "$REPO_URL" ] || die "--repo must not be empty"

  INSTALL_DIR="$(resolve_abs_path "$INSTALL_DIR")"
  BIN_DIR="$(resolve_abs_path "$BIN_DIR")"
}

compute_sha256() {
  local file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file" | awk '{print tolower($1)}'
  else
    shasum -a 256 "$file" | awk '{print tolower($1)}'
  fi
}

fetch_archive() {
  local src="$1"
  local dest="$2"
  local label="$3"
  case "$src" in
    https://*)
      if ! curl -fsSL --proto '=https' --tlsv1.2 "$src" -o "$dest"; then
        return 1
      fi
      ;;
    http://*)
      warn "${label} URL must use https:// (refusing plain http://): ${src}"
      return 1
      ;;
    file://*)
      local local_src="${src#file://}"
      if [ ! -f "$local_src" ]; then
        warn "${label} file not found: ${local_src}"
        return 1
      fi
      cp "$local_src" "$dest"
      ;;
    *)
      if [ ! -f "$src" ]; then
        warn "${label} file not found: ${src}"
        return 1
      fi
      cp "$src" "$dest"
      ;;
  esac
}

# Installs the prebuilt command, checked against its SHA-256: its whole package as INSTALL_DIR for --cli-only, else its
# dist/ folder where a source build would put it, inside the web app's checkout (git ignores it there).
install_prebuilt() {
  local target="$INSTALL_DIR" part=""
  if [ "$CLI_ONLY" -eq 0 ]; then
    target="${INSTALL_DIR}/packages/align-agent/dist"
    part="/dist"
  fi
  step "Installing the prebuilt align command"
  info "Tarball:   ${TARBALL_URL}"
  info "SHA-256:   ${TARBALL_SHA256}"
  if [ -n "$HELPER_URL" ]; then
    info "Helper:    ${HELPER_URL}"
    info "SHA-256:   ${HELPER_SHA256}"
  fi
  info "Directory: ${target}"

  if [ "$CLI_ONLY" -eq 1 ] && [ -e "$INSTALL_DIR" ]; then
    if [ ! -d "$INSTALL_DIR" ]; then
      die "${INSTALL_DIR} exists and is not a directory. Choose another location with --dir <path>."
    fi
    if [ -n "$(ls -A "$INSTALL_DIR")" ] && [ ! -f "${INSTALL_DIR}/dist/cli.js" ]; then
      die "${INSTALL_DIR} already exists and does not look like an Align CLI install. Refusing to overwrite existing files; pass --dir <path>."
    fi
  fi

  if [ "$DRY_RUN" -eq 1 ]; then
    info "[dry-run] fetch verified tarball from \"${TARBALL_URL}\""
    info "[dry-run] verify SHA-256 matches ${TARBALL_SHA256}"
    info "[dry-run] extract it into \"${target}\" (nothing is compiled)"
    if [ -n "$HELPER_URL" ]; then
      info "[dry-run] fetch verified macOS Touch ID helper from \"${HELPER_URL}\""
      info "[dry-run] verify helper SHA-256 matches ${HELPER_SHA256}"
      info "[dry-run] install align-confirm-helper beside it"
    fi
    return 0
  fi

  if [ "$CLI_ONLY" -eq 0 ] && [ ! -f "${INSTALL_DIR}/packages/align-agent/package.json" ]; then
    die "Expected ${INSTALL_DIR}/packages/align-agent/package.json after checkout, but it was not found."
  fi

  local parent_dir tmp_tgz stage_dir actual_sha previous
  parent_dir="$(dirname "$INSTALL_DIR")"
  mkdir -p "$parent_dir"
  CLI_TMP_WORK="$(mktemp -d "${parent_dir}/.align-cli-install.XXXXXX")"
  tmp_tgz="${CLI_TMP_WORK}/align-agent.tgz"
  stage_dir="${CLI_TMP_WORK}/stage"
  mkdir -p "$stage_dir"

  if ! fetch_archive "$TARBALL_URL" "$tmp_tgz" "Tarball"; then
    die "Failed to fetch ${TARBALL_URL}."
  fi

  actual_sha="$(compute_sha256 "$tmp_tgz")"
  if [ "$actual_sha" != "$TARBALL_SHA256" ]; then
    die "SHA-256 checksum mismatch for tarball: expected ${TARBALL_SHA256}, got ${actual_sha}."
  fi
  ok "Verified tarball SHA-256 (${actual_sha})"

  if ! tar -xzf "$tmp_tgz" --strip-components=1 -C "$stage_dir"; then
    die "Failed to extract ${TARBALL_URL}."
  fi
  if [ ! -f "${stage_dir}/dist/cli.js" ]; then
    die "Extracted tarball does not contain dist/cli.js."
  fi

  if [ -n "$HELPER_URL" ]; then
    local tmp_helper helper_stage actual_helper_sha
    tmp_helper="${CLI_TMP_WORK}/align-confirm-helper.tar.gz"
    helper_stage="${CLI_TMP_WORK}/helper-stage"
    mkdir -p "$helper_stage"

    if ! fetch_archive "$HELPER_URL" "$tmp_helper" "Helper archive"; then
      die "Failed to fetch ${HELPER_URL}."
    fi

    actual_helper_sha="$(compute_sha256 "$tmp_helper")"
    if [ "$actual_helper_sha" != "$HELPER_SHA256" ]; then
      die "SHA-256 checksum mismatch for helper archive: expected ${HELPER_SHA256}, got ${actual_helper_sha}."
    fi
    ok "Verified macOS Touch ID helper SHA-256 (${actual_helper_sha})"

    if ! tar -xzf "$tmp_helper" -C "$helper_stage"; then
      die "Failed to extract ${HELPER_URL}."
    fi
    if [ ! -f "${helper_stage}/align-confirm-helper" ]; then
      die "Extracted helper archive does not contain align-confirm-helper."
    fi

    mkdir -p "${stage_dir}/dist/native"
    cp "${helper_stage}/align-confirm-helper" "${stage_dir}/dist/native/align-confirm-helper"
    chmod 755 "${stage_dir}/dist/native/align-confirm-helper"
    ok "Installed verified macOS Touch ID helper into dist/native/align-confirm-helper"
  fi

  previous="${CLI_TMP_WORK}/previous"
  if [ -e "$target" ]; then
    mv "$target" "$previous"
  fi
  if ! mv "${stage_dir}${part}" "$target"; then
    [ ! -e "$previous" ] || mv "$previous" "$target"
    die "Failed to move the align command into ${target}."
  fi
  cleanup_cli_tmp
  INSTALL_DIR="$(cd "$INSTALL_DIR" && pwd)"
  ok "Installed the verified align command into ${target}"
}

# Is there a commit in the checkout that did not come from Align's repository? Counts what HEAD (and the local branch
# about to be reset, if any) holds that no origin branch and no tag does.
has_local_commits() {
  local refs=(HEAD)
  if [ -n "$BRANCH" ] && git -C "$INSTALL_DIR" show-ref --verify --quiet "refs/heads/${BRANCH}"; then
    refs+=("refs/heads/${BRANCH}")
  fi
  git -C "$INSTALL_DIR" rev-parse --verify --quiet HEAD >/dev/null || return 1
  [ -n "$(git -C "$INSTALL_DIR" rev-list --max-count=1 "${refs[@]}" --not --remotes=origin --tags)" ]
}

# The database schema a commit's code migrates to, or nothing when it has none.
schema_of() {
  git -C "$INSTALL_DIR" show "$1:lib/v2/core.mts" 2>/dev/null |
    sed -nE 's/^export const SCHEMA_VERSION = ([0-9]+);.*/\1/p' | head -n 1
}

# Stops unless the commit just fetched for the release tag is the pinned one. Nothing has been checked out yet.
verify_release_commit() {
  local actual
  actual="$(git -C "$1" rev-parse --verify --quiet "$2^{commit}" || true)"
  if [ "$actual" != "$PINNED_RELEASE_COMMIT" ]; then
    die "Tag ${PINNED_RELEASE_TAG} is at commit ${actual:-unknown}, not the pinned ${PINNED_RELEASE_COMMIT}. Nothing from it was installed."
  fi
  ok "Verified ${PINNED_RELEASE_TAG} is commit ${PINNED_RELEASE_COMMIT}"
}

no_release_tag() {
  die "Could not fetch ${PINNED_RELEASE_TAG} from ${REPO_URL}. Check the network connection. If this is your own copy of the repository without that tag, name a branch with --branch <name>."
}

# quickstart installs packages only when they are missing, so an update brings them up to date when the lockfile changed.
# The old build's marker goes too: without it `npm start` doesn't start the old build, and quickstart builds again.
refresh_web_app() {
  local before="$1"
  [ -n "$before" ] && [ "$before" != "$(git -C "$INSTALL_DIR" rev-parse HEAD)" ] || return 0
  WEB_APP_UPDATED=1
  rm -f "${INSTALL_DIR}/.next/BUILD_ID"
  if [ -d "${INSTALL_DIR}/node_modules" ] && ! git -C "$INSTALL_DIR" diff --quiet "$before" HEAD -- package-lock.json; then
    step "Updating the web app's packages"
    (cd "$INSTALL_DIR" && npm ci)
  fi
}

# Starting the web app used to change this checkout itself: `next dev` appended a marked block to AGENTS.md, so every
# install that had run once looked edited and could not be updated. Put the file back when that block is all that changed.
undo_framework_edit() {
  local file="${INSTALL_DIR}/AGENTS.md" kept
  [ "$(git -C "$INSTALL_DIR" status --porcelain)" = " M AGENTS.md" ] || return 0
  # $(...) drops the blank lines the block left at the end of the file, on both sides.
  kept="$(sed '/^<!-- BEGIN:nextjs-agent-rules -->$/,/^<!-- END:nextjs-agent-rules -->$/d' "$file")"
  [ "$kept" = "$(git -C "$INSTALL_DIR" show HEAD:AGENTS.md)" ] || return 0
  [ "$DRY_RUN" -eq 1 ] || git -C "$INSTALL_DIR" checkout --quiet -- AGENTS.md
  FRAMEWORK_EDIT=1
}

update_repo() {
  local dirty FRAMEWORK_EDIT=0
  undo_framework_edit
  dirty="$(git -C "$INSTALL_DIR" status --porcelain)"
  [ "$FRAMEWORK_EDIT" -eq 0 ] || dirty=""
  if [ -n "$dirty" ]; then
    if [ "$DRY_RUN" -eq 1 ]; then
      warn "[dry-run] ${INSTALL_DIR} has uncommitted changes; a real install would stop here to avoid overwriting local edits."
      return 0
    fi
    die "${INSTALL_DIR} has uncommitted changes. Refusing to overwrite local edits. Commit or stash your changes, or install elsewhere with --dir <path>."
  fi

  if has_local_commits; then
    if [ "$DRY_RUN" -eq 1 ]; then
      warn "[dry-run] ${INSTALL_DIR} has local commits that are not in Align's repository; a real install would stop here."
      return 0
    fi
    die "${INSTALL_DIR} has local commits that are not in Align's repository. Refusing to overwrite local history; push/branch your commits or use --dir <path>."
  fi

  local before
  before="$(git -C "$INSTALL_DIR" rev-parse --verify --quiet HEAD || true)"
  if [ -n "$BRANCH" ]; then
    if [ "$DRY_RUN" -eq 1 ]; then
      info "[dry-run] git -C \"${INSTALL_DIR}\" fetch --depth 1 origin \"${BRANCH}\""
      info "[dry-run] git -C \"${INSTALL_DIR}\" checkout -B \"${BRANCH}\" \"origin/${BRANCH}\""
      return 0
    fi
    git -C "$INSTALL_DIR" fetch --depth 1 origin "+refs/heads/${BRANCH}:refs/remotes/origin/${BRANCH}"
    git -C "$INSTALL_DIR" checkout -B "$BRANCH" "origin/${BRANCH}"
  else
    if [ "$DRY_RUN" -eq 1 ]; then
      info "[dry-run] git -C \"${INSTALL_DIR}\" fetch --depth 1 origin tag ${PINNED_RELEASE_TAG}"
      info "[dry-run] verify the tag is commit ${PINNED_RELEASE_COMMIT}"
      info "[dry-run] git -C \"${INSTALL_DIR}\" checkout --detach ${PINNED_RELEASE_COMMIT}"
      return 0
    fi
    # The fetched commit stays out of the checkout's own tags until it is verified.
    git -C "$INSTALL_DIR" fetch --depth 1 --no-tags origin "refs/tags/${PINNED_RELEASE_TAG}" || no_release_tag
    verify_release_commit "$INSTALL_DIR" FETCH_HEAD
    # An older installer followed main, which can be ahead of the release. Align refuses a database newer than its code
    # and has no way to downgrade one, so going back over a schema step would leave a web app that cannot start.
    local have want
    have="$(schema_of HEAD)"
    want="$(schema_of FETCH_HEAD)"
    if [ -n "$have" ] && [ -n "$want" ] && [ "$have" -gt "$want" ]; then
      die "${INSTALL_DIR} follows unreleased code with database schema ${have}; ${PINNED_RELEASE_TAG} has schema ${want} and could not open its database. Nothing was changed. Run this installer again after the next release, or stay on unreleased code with --branch main."
    fi
    git -C "$INSTALL_DIR" update-ref "refs/tags/${PINNED_RELEASE_TAG}" FETCH_HEAD
    git -C "$INSTALL_DIR" -c advice.detachedHead=false checkout --detach "$PINNED_RELEASE_COMMIT"
  fi
  refresh_web_app "$before"
  INSTALL_DIR="$(cd "$INSTALL_DIR" && pwd)"
  ok "Updated existing checkout in ${INSTALL_DIR}"
}

sync_repo() {
  if [ -n "$BRANCH" ]; then
    step "Fetching Align source (branch ${BRANCH})"
    warn "Branch ${BRANCH} is not a release: its commit is not pinned or checked. Leave out --branch (and ALIGN_BRANCH) to install ${PINNED_RELEASE_TAG}."
  else
    step "Fetching Align source (${PINNED_RELEASE_TAG})"
    info "Commit:     ${PINNED_RELEASE_COMMIT}"
  fi
  info "Repository: ${REPO_URL}"
  info "Directory:  ${INSTALL_DIR}"

  if [ -e "$INSTALL_DIR/.git" ]; then
    update_repo
    return 0
  fi

  if [ -e "$INSTALL_DIR" ]; then
    if [ ! -d "$INSTALL_DIR" ]; then
      die "${INSTALL_DIR} exists and is not a directory. Choose another location with --dir <path>."
    fi
    if [ -n "$(ls -A "$INSTALL_DIR")" ]; then
      die "${INSTALL_DIR} already exists and is not an Align git repository. Refusing to overwrite existing files; pass --dir <path>."
    fi
  fi

  if [ "$DRY_RUN" -eq 1 ]; then
    info "[dry-run] mkdir -p \"$(dirname "$INSTALL_DIR")\""
    if [ -n "$BRANCH" ]; then
      info "[dry-run] git clone --depth 1 --branch \"${BRANCH}\" \"${REPO_URL}\" \"${INSTALL_DIR}\""
    else
      info "[dry-run] git clone --depth 1 --no-checkout --branch ${PINNED_RELEASE_TAG} \"${REPO_URL}\" \"${INSTALL_DIR}\""
      info "[dry-run] verify the tag is commit ${PINNED_RELEASE_COMMIT}, then check it out"
    fi
    return 0
  fi

  mkdir -p "$(dirname "$INSTALL_DIR")"
  if [ -n "$BRANCH" ]; then
    git clone --depth 1 --branch "$BRANCH" "$REPO_URL" "$INSTALL_DIR"
  else
    NEW_CLONE="$INSTALL_DIR"
    git -c advice.detachedHead=false clone --depth 1 --no-checkout --branch "$PINNED_RELEASE_TAG" "$REPO_URL" "$INSTALL_DIR" || no_release_tag
    verify_release_commit "$INSTALL_DIR" HEAD
    git -C "$INSTALL_DIR" -c advice.detachedHead=false checkout --detach "$PINNED_RELEASE_COMMIT"
    NEW_CLONE=""
  fi
  INSTALL_DIR="$(cd "$INSTALL_DIR" && pwd)"
  ok "Cloned Align into ${INSTALL_DIR}"
}

build_agent() {
  local agent_dir="${INSTALL_DIR}/packages/align-agent"
  local os_name
  os_name="$(uname -s)"

  step "Building packages/align-agent"

  if [ "$DRY_RUN" -eq 1 ]; then
    info "[dry-run] (cd \"${agent_dir}\" && npm ci)"
    if [ "$os_name" = "Darwin" ] && [ "$SKIP_HELPER" -eq 0 ]; then
      if command -v swift >/dev/null 2>&1 && xcode-select -p >/dev/null 2>&1; then
        info "[dry-run] (cd \"${agent_dir}\" && npm run build:confirm-helper)"
      else
        info "[dry-run] Swift / Xcode Command Line Tools not detected; would skip macOS Touch ID confirm helper with a note."
      fi
    elif [ "$os_name" = "Darwin" ] && [ "$SKIP_HELPER" -eq 1 ]; then
      info "[dry-run] Skipping macOS Touch ID confirm helper (--skip-helper)."
    fi
    info "[dry-run] (cd \"${agent_dir}\" && npm run build)"
    return 0
  fi

  if [ ! -f "${agent_dir}/package.json" ]; then
    die "Expected ${agent_dir}/package.json after checkout, but it was not found."
  fi

  (cd "$agent_dir" && npm ci)

  # Build the optional macOS Touch ID confirm helper before `npm run build` so postbuild copies it into dist/.
  if [ "$os_name" = "Darwin" ]; then
    if [ "$SKIP_HELPER" -eq 1 ]; then
      info "Skipping macOS Touch ID confirm helper (--skip-helper)."
    elif command -v swift >/dev/null 2>&1 && xcode-select -p >/dev/null 2>&1; then
      step "Building macOS Touch ID confirm helper"
      if (cd "$agent_dir" && npm run build:confirm-helper); then
        ok "Built macOS Touch ID confirm helper"
      else
        warn "Could not build the macOS Touch ID confirm helper. Continuing CLI install."
        info "You can retry later with:"
        info "  cd \"${agent_dir}\" && npm run build:confirm-helper && npm run build"
      fi
    else
      warn "Swift / Xcode Command Line Tools not found; skipping macOS Touch ID confirm helper."
      info "To enable Touch ID approval later, install Xcode Command Line Tools and run:"
      info "  xcode-select --install"
      info "  cd \"${agent_dir}\" && npm run build:confirm-helper && npm run build"
    fi
  fi

  (cd "$agent_dir" && npm run build)

  if [ ! -f "${agent_dir}/dist/cli.js" ]; then
    die "Build succeeded but ${agent_dir}/dist/cli.js was not produced."
  fi
  ok "Built Align CLI at ${agent_dir}/dist/cli.js"
}

install_wrapper() {
  local cli_entry
  if [ "$CLI_ONLY" -eq 1 ]; then
    cli_entry="${INSTALL_DIR}/dist/cli.js"
  else
    cli_entry="${INSTALL_DIR}/packages/align-agent/dist/cli.js"
  fi
  local wrapper_path="${BIN_DIR}/align"
  local escaped_entry escaped_node
  escaped_entry="$(escape_sh_double_quoted "$cli_entry")"
  escaped_node="$(escape_sh_double_quoted "${NODE_BIN:-node}")"

  step "Installing CLI wrapper at ${wrapper_path}"

  if [ "$DRY_RUN" -eq 1 ]; then
    info "[dry-run] mkdir -p \"${BIN_DIR}\""
    info "[dry-run] write POSIX wrapper to \"${wrapper_path}\" (chmod 755):"
    info "[dry-run]   exec \"${escaped_node}\" \"${escaped_entry}\" \"\$@\" (with fallback to node on PATH)"
    return 0
  fi

  mkdir -p "$BIN_DIR"
  BIN_DIR="$(cd "$BIN_DIR" && pwd)"
  wrapper_path="${BIN_DIR}/align"

  local tmp_wrapper="${BIN_DIR}/.align.tmp.$$"
  cat >"$tmp_wrapper" <<EOF
#!/bin/sh
set -eu
NODE_BIN="${escaped_node}"
if [ ! -x "\$NODE_BIN" ]; then
  NODE_BIN="node"
fi
exec "\$NODE_BIN" "${escaped_entry}" "\$@"
EOF
  chmod 755 "$tmp_wrapper"
  mv -f "$tmp_wrapper" "$wrapper_path"
  ok "Installed executable wrapper at ${wrapper_path}"
}

# `align on` asks for an OpenAI key unless --provider names another, and off macOS it needs the software key opt-in.
# No comment after a printed command: zsh, a Mac's shell, passes a pasted one on as arguments.
align_on_line() {
  if [ "$(uname -s)" = "Darwin" ]; then
    printf 'align on'
  else
    printf 'align on --allow-software-key'
  fi
}

start_web_app_step() {
  printf '  1. Start the local Align web app:\n'
  [ "$WEB_APP_UPDATED" -eq 0 ] || printf '     (if it is running now, stop it first with Ctrl+C, so that the new version starts)\n'
  printf '     cd "%s" && npm run quickstart\n' "$INSTALL_DIR"
}

print_summary() {
  local wrapper_path="${BIN_DIR}/align"

  printf '\n'
  if [ "$DRY_RUN" -eq 1 ]; then
    printf '%sDry run complete.%s No files were modified.\n' "$C_BOLD" "$C_RESET"
    return 0
  fi

  if [ "$APP_ONLY" -eq 1 ]; then
    printf '%sAlign web app installed (--app-only).%s\n' "$C_GREEN$C_BOLD" "$C_RESET"
    printf '  Install dir: %s\n' "$INSTALL_DIR"
    printf '\n%sNext steps:%s\n' "$C_BOLD" "$C_RESET"
    start_web_app_step
    printf '  2. In another terminal, pair the align CLI you already have:\n'
    printf '     align login --server http://127.0.0.1:3100 && align install\n'
    printf '  3. In the folder you work in, share its new sessions toward a goal (they stay private until you do):\n'
    printf '     align goals\n'
    printf '     align share --dir --workspace "<workspace>" --goal "<goal title>"\n'
    return 0
  fi

  if [ "$CLI_ONLY" -eq 1 ]; then
    printf '%sAlign CLI installed (--cli-only).%s\n' "$C_GREEN$C_BOLD" "$C_RESET"
    printf '  Install dir: %s\n' "$INSTALL_DIR"
    printf '  CLI binary:  %s\n' "$wrapper_path"

    if ! in_path "$BIN_DIR"; then
      printf '\n%sPATH notice:%s %s is not in your current PATH.\n' "$C_YELLOW$C_BOLD" "$C_RESET" "$BIN_DIR"
      printf 'Add this line to ~/.zshrc or ~/.bashrc (this installer does not edit shell profiles automatically):\n'
      # shellcheck disable=SC2016
      printf '  export PATH="%s:$PATH"\n' "$BIN_DIR"
    fi

    printf '\n%sNext steps:%s\n' "$C_BOLD" "$C_RESET"
    printf '  1. Pair the CLI with your Align server (a local one: align login --dev):\n'
    printf '     align login --server <url> && align install\n'
    printf '  2. In the folder you work in, share its new sessions toward a goal (they stay private until you do):\n'
    printf '     align goals\n'
    printf '     align share --dir --workspace "<workspace>" --goal "<goal title>"\n'
    printf '  3. Optional: approvals, sandbox and teammate requests (needs an OpenAI key, or add --provider anthropic for an Anthropic one):\n'
    printf '     %s\n' "$(align_on_line)"
    printf '\nNote: Installed CLI-only without cloning the local web app.\n'
    printf 'Re-run with --app-only to add the local web app.\n'
    return 0
  fi

  printf '%sAlign CLI installed.%s\n' "$C_GREEN$C_BOLD" "$C_RESET"
  printf '  Install dir: %s\n' "$INSTALL_DIR"
  printf '  CLI binary:  %s\n' "$wrapper_path"

  if ! in_path "$BIN_DIR"; then
    printf '\n%sPATH notice:%s %s is not in your current PATH.\n' "$C_YELLOW$C_BOLD" "$C_RESET" "$BIN_DIR"
    printf 'Add this line to ~/.zshrc or ~/.bashrc (this installer does not edit shell profiles automatically):\n'
    # shellcheck disable=SC2016
    printf '  export PATH="%s:$PATH"\n' "$BIN_DIR"
  fi

  printf '\n%sNext steps:%s\n' "$C_BOLD" "$C_RESET"
  start_web_app_step
  printf '  2. In another terminal, pair the CLI with your local server:\n'
  printf '     align login --server http://127.0.0.1:3100 && align install\n'
  printf '  3. In the folder you work in, share its new sessions toward a goal (they stay private until you do):\n'
  printf '     align goals\n'
  printf '     align share --dir --workspace "<workspace>" --goal "<goal title>"\n'
  printf '  4. Optional: approvals, sandbox and teammate requests (needs an OpenAI key, or add --provider anthropic for an Anthropic one):\n'
  printf '     %s\n' "$(align_on_line)"
}

main() {
  parse_args "$@"
  check_prerequisites
  [ "$CLI_ONLY" -eq 1 ] || sync_repo
  if [ "$PREBUILT" -eq 1 ]; then
    install_prebuilt
  elif [ "$APP_ONLY" -eq 0 ]; then
    build_agent
  fi
  [ "$APP_ONLY" -eq 1 ] || install_wrapper
  print_summary
}

main "$@"
