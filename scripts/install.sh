#!/usr/bin/env bash
# Align CLI and local setup installer.
#
# Intended usage:
#   curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash
#
# Audit before running, or preview with:
#   curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash -s -- --dry-run

set -euo pipefail

MIN_NODE_MAJOR=24
DEFAULT_INSTALL_DIR="${ALIGN_INSTALL_DIR:-$HOME/.align-app}"
DEFAULT_CLI_DIR="${ALIGN_CLI_DIR:-$HOME/.local/lib/align-agent}"
DEFAULT_BIN_DIR="${ALIGN_BIN_DIR:-$HOME/.local/bin}"
DEFAULT_REPO_URL="${ALIGN_REPO_URL:-https://github.com/liminalworksinc/align.git}"
DEFAULT_BRANCH="${ALIGN_BRANCH:-main}"
PINNED_RELEASE_VERSION="0.3.0"
PINNED_TARBALL_URL="https://github.com/liminalworksinc/align/releases/download/agent-v${PINNED_RELEASE_VERSION}/liminal-align-agent-${PINNED_RELEASE_VERSION}.tgz"
PINNED_TARBALL_SHA256="8e82c5c4b773fd19f8fc7f7a1869c35734d9b0a5451ff537fb54d9ea3ac33294"
PINNED_HELPER_URL="https://github.com/liminalworksinc/align/releases/download/agent-v${PINNED_RELEASE_VERSION}/align-confirm-helper-${PINNED_RELEASE_VERSION}-darwin-universal.tar.gz"
PINNED_HELPER_SHA256="fd8448aae1ada0626fddd17fd5abd1313d6ac636b03e8ea39b6a432432dcfe0e"

INSTALL_DIR="$DEFAULT_INSTALL_DIR"
DIR_EXPLICIT=0
BIN_DIR="$DEFAULT_BIN_DIR"
REPO_URL="$DEFAULT_REPO_URL"
BRANCH="$DEFAULT_BRANCH"
CLI_ONLY=0
TARBALL_URL="${ALIGN_TARBALL_URL:-}"
TARBALL_SHA256="${ALIGN_TARBALL_SHA256:-}"
HELPER_URL="${ALIGN_HELPER_URL:-}"
HELPER_SHA256="${ALIGN_HELPER_SHA256:-}"
SKIP_HELPER=0
DRY_RUN=0
NODE_BIN=""
CLI_TMP_WORK=""

cleanup_cli_tmp() {
  if [ -n "${CLI_TMP_WORK:-}" ] && [ -d "$CLI_TMP_WORK" ]; then
    rm -rf "$CLI_TMP_WORK"
  fi
  CLI_TMP_WORK=""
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
Align Installer - installs the Align repository and builds the local \`align\` CLI.

Usage:
  install.sh [options]

Options:
  --cli-only        Fast path: install the prebuilt verified CLI tarball only (no git clone or web app; default dir: ${DEFAULT_CLI_DIR})
  --tarball-url <u|p>
                    Tarball URL or local path for --cli-only (requires --tarball-sha256)
  --tarball-sha256 <hex>
                    Expected lowercase 64-char SHA-256 checksum for --tarball-url
  --helper-url <u|p>
                    macOS Touch ID helper archive URL or local path for --cli-only (requires --helper-sha256)
  --helper-sha256 <hex>
                    Expected lowercase 64-char SHA-256 checksum for --helper-url
  --dir <path>      Install directory (default: ${DEFAULT_INSTALL_DIR})
  --bin-dir <path>  Directory for the \`align\` executable wrapper (default: ${DEFAULT_BIN_DIR})
  --repo <url>      Git repository URL or local path (default: ${DEFAULT_REPO_URL})
  --branch <ref>    Git branch to install or update (default: ${DEFAULT_BRANCH})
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
    if ! command -v git >/dev/null 2>&1; then
      die "git is not installed. Install git first (macOS: xcode-select --install, Debian/Ubuntu: sudo apt install git)."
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

  if [ "$CLI_ONLY" -eq 1 ]; then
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
    ok "CLI-only fast-path tools found (tar, sha256 verifier)"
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
        [ "$#" -ge 2 ] || die "Missing value for --branch"
        BRANCH="$2"
        shift 2
        ;;
      --branch=*)
        BRANCH="${1#--branch=}"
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

  if [ "$CLI_ONLY" -eq 1 ]; then
    local using_pinned_tarball=0
    if [ "$DIR_EXPLICIT" -eq 0 ] && [ -z "${ALIGN_INSTALL_DIR:-}" ]; then
      INSTALL_DIR="$DEFAULT_CLI_DIR"
    fi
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
  [ -n "$BRANCH" ] || die "--branch must not be empty"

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

install_cli_only() {
  step "Installing prebuilt Align CLI (--cli-only fast path)"
  info "Tarball:   ${TARBALL_URL}"
  info "SHA-256:   ${TARBALL_SHA256}"
  if [ -n "$HELPER_URL" ]; then
    info "Helper:    ${HELPER_URL}"
    info "SHA-256:   ${HELPER_SHA256}"
  fi
  info "Directory: ${INSTALL_DIR}"

  if [ -e "$INSTALL_DIR" ]; then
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
    info "[dry-run] extract tarball into \"${INSTALL_DIR}\" (zero git clone, zero npm ci, zero tsc)"
    if [ -n "$HELPER_URL" ]; then
      info "[dry-run] fetch verified macOS Touch ID helper from \"${HELPER_URL}\""
      info "[dry-run] verify helper SHA-256 matches ${HELPER_SHA256}"
      info "[dry-run] install align-confirm-helper into \"${INSTALL_DIR}/dist/native/align-confirm-helper\""
    fi
    return 0
  fi

  local parent_dir tmp_tgz stage_dir actual_sha backup_dir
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

  backup_dir=""
  if [ -e "$INSTALL_DIR" ]; then
    backup_dir="${INSTALL_DIR}.prev.$$"
    mv "$INSTALL_DIR" "$backup_dir"
  fi
  if mv "$stage_dir" "$INSTALL_DIR"; then
    [ -n "$backup_dir" ] && rm -rf "$backup_dir"
  else
    [ -n "$backup_dir" ] && mv "$backup_dir" "$INSTALL_DIR"
    die "Failed to move extracted CLI into ${INSTALL_DIR}."
  fi
  cleanup_cli_tmp
  INSTALL_DIR="$(cd "$INSTALL_DIR" && pwd)"
  ok "Installed verified Align CLI into ${INSTALL_DIR}"
}

sync_repo() {
  step "Fetching Align source (${BRANCH})"
  info "Repository: ${REPO_URL}"
  info "Directory:  ${INSTALL_DIR}"

  if [ -e "$INSTALL_DIR/.git" ]; then
    local dirty
    dirty="$(git -C "$INSTALL_DIR" status --porcelain)"
    if [ -n "$dirty" ]; then
      if [ "$DRY_RUN" -eq 1 ]; then
        warn "[dry-run] ${INSTALL_DIR} has uncommitted changes; a real install would stop here to avoid overwriting local edits."
        return 0
      fi
      die "${INSTALL_DIR} has uncommitted changes. Refusing to overwrite local edits. Commit or stash your changes, or install elsewhere with --dir <path>."
    fi

    local prev_head prev_origin
    prev_head="$(git -C "$INSTALL_DIR" rev-parse HEAD 2>/dev/null || true)"
    prev_origin="$(git -C "$INSTALL_DIR" rev-parse --verify "refs/remotes/origin/${BRANCH}" 2>/dev/null || true)"
    if [ -n "$prev_origin" ] && [ -n "$prev_head" ] && [ "$prev_head" != "$prev_origin" ]; then
      if [ "$DRY_RUN" -eq 1 ]; then
        warn "[dry-run] ${INSTALL_DIR} has local commits not matching origin/${BRANCH}; a real install would stop here."
        return 0
      fi
      die "${INSTALL_DIR} has local commits on ${BRANCH} (HEAD does not match origin/${BRANCH}). Refusing to overwrite local history; push/branch your commits or use --dir <path>."
    fi

    if [ "$DRY_RUN" -eq 1 ]; then
      info "[dry-run] git -C \"${INSTALL_DIR}\" fetch --depth 1 origin \"${BRANCH}\""
      info "[dry-run] git -C \"${INSTALL_DIR}\" checkout -B \"${BRANCH}\" \"origin/${BRANCH}\""
      return 0
    fi

    git -C "$INSTALL_DIR" fetch --depth 1 origin "+refs/heads/${BRANCH}:refs/remotes/origin/${BRANCH}"
    git -C "$INSTALL_DIR" checkout -B "$BRANCH" "origin/${BRANCH}"
    INSTALL_DIR="$(cd "$INSTALL_DIR" && pwd)"
    ok "Updated existing checkout in ${INSTALL_DIR}"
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
    info "[dry-run] git clone --depth 1 --branch \"${BRANCH}\" \"${REPO_URL}\" \"${INSTALL_DIR}\""
    return 0
  fi

  mkdir -p "$(dirname "$INSTALL_DIR")"
  git clone --depth 1 --branch "$BRANCH" "$REPO_URL" "$INSTALL_DIR"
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

print_summary() {
  local wrapper_path="${BIN_DIR}/align"

  printf '\n'
  if [ "$DRY_RUN" -eq 1 ]; then
    printf '%sDry run complete.%s No files were modified.\n' "$C_BOLD" "$C_RESET"
    return 0
  fi

  if [ "$CLI_ONLY" -eq 1 ]; then
    printf '%sAlign CLI installed (--cli-only fast path).%s\n' "$C_GREEN$C_BOLD" "$C_RESET"
    printf '  Install dir: %s\n' "$INSTALL_DIR"
    printf '  CLI binary:  %s\n' "$wrapper_path"

    if ! in_path "$BIN_DIR"; then
      printf '\n%sPATH notice:%s %s is not in your current PATH.\n' "$C_YELLOW$C_BOLD" "$C_RESET" "$BIN_DIR"
      printf 'Add this line to ~/.zshrc or ~/.bashrc (this installer does not edit shell profiles automatically):\n'
      # shellcheck disable=SC2016
      printf '  export PATH="%s:$PATH"\n' "$BIN_DIR"
    fi

    printf '\n%sNext steps:%s\n' "$C_BOLD" "$C_RESET"
    printf '  1. Pair the CLI with your Align server:\n'
    printf '     align login --dev && align install\n'
    printf '  2. Enable approvals, sandbox, and Teammate Inbox:\n'
    printf '     align on\n'
    printf '\nNote: Installed CLI-only without cloning the local web app.\n'
    printf 'Re-run without --cli-only to clone the local web app, or install via Homebrew (`brew install liminalworksinc/tap/align`).\n'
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
  printf '  1. Start the local Align web app:\n'
  printf '     cd "%s" && npm run quickstart\n' "$INSTALL_DIR"
  printf '  2. Pair the CLI with your local server:\n'
  printf '     align login --server http://127.0.0.1:3100 && align install\n'
  printf '  3. Enable macOS Touch ID, sandbox, and Teammate Inbox:\n'
  printf '     align on\n'
}

main() {
  parse_args "$@"
  check_prerequisites
  if [ "$CLI_ONLY" -eq 1 ]; then
    install_cli_only
  else
    sync_repo
    build_agent
  fi
  install_wrapper
  print_summary
}

main "$@"
