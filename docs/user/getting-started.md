# Getting started

[Project guide](../README.md) -> getting started

## What Align does

Align keeps your team and your coding apps on the approved plan. People sign in as themselves, define versioned company and team goals with explicit approval sets and limits, and propose updates on **Goal proposals** (`/app/w/<ws>/requests`) that reach sessions only after approval and launch. The owner of a goal can also save a new version directly, without a proposal.

The local `align` CLI (`0.5.0`) pairs your computer, delivers launched goal updates and stop directives into shared Claude Code, Codex, Antigravity, Cursor, Gemini CLI, and OpenCode sessions, and meters token usage locally (with honest unmetered labels where a harness bills cloud-side, such as Cursor). On macOS and Linux, you can also run `align on` to enable multi-provider BYOK reviews (Anthropic, OpenAI, or local OpenAI-compatible endpoints), zero-Docker (`patch_worktree`) or sealed-container undoable sandbox edits with macOS Touch ID or Linux/SSH Ed25519 TTY approval (WebAuthn passkeys are used for browser sign-in), and a **Teammate inbox** (`/app/inbox` and zero-bytes-at-rest `/app/h/<token>` handoff invite links). Connected AI apps read approved goals and decision records through a read-only OAuth MCP endpoint (`/api/mcp`).

## Installation

The [root README](../../README.md#quick-start) has the shortest way: the installer puts the released version in `~/.align-app`, and `npm run quickstart` there starts it. If the CLI came from Homebrew, run the installer with `--app-only` for the web app. From a source checkout, use the steps below.

Align runs from the repository root and requires Node.js 24 or later. See the [root README](../../README.md) for full local mode and hosted mode configuration details. Standalone packaging and service distribution are tracked in [active work](../roadmap/active-work.md).

### Run the web app in local mode

Local mode binds `127.0.0.1:3100` (loopback only), stores state in a single SQLite file at `data/v2/align.sqlite` (or `$ALIGN_DATA_DIR/v2/align.sqlite`), and creates a local owner account (`owner@align.localhost`, or `ALIGN_LOCAL_OWNER_EMAIL`):

```sh
npm ci
npm run dev        # or: npm run build && npm start
```

On startup, the server serves the public landing page and interactive Northstar preview at `/` (zero login required), prints a one-time sign-in link in its terminal, and writes it to `data/v2/sign-in.txt`. `npm run quickstart` also opens that link for you. On the page, press **Sign in** (the link fills in the code), and create a workspace or the built-in Northstar sample workspace on `/app`. Verify readiness with `curl -sf http://127.0.0.1:3100/app/sign-in >/dev/null`. The link works for 5 minutes. For a fresh one while the server is running, run `npm run sign-in-link`: the new link appears in the server's terminal and in `data/v2/sign-in.txt`. Delete `data/` to reset local state.

For hosted mode deployments (`HOSTED=1`), set `ALIGN_HOSTS`, `ALIGN_PUBLIC_ORIGIN`, `ALIGN_SECRET`, `BETTER_AUTH_SECRET`, `ALIGN_DATA_DIR` (outside the app directory), and a sign-in provider (email API or Google/GitHub OAuth). See [HOSTING.md](../HOSTING.md) for the container image, the volume, and the backup, restore and rollback steps.

### Install and pair the `align` CLI

Install the `align` CLI with Homebrew on macOS (`brew install liminalworksinc/tap/align`), the one-line installer (`curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash`), or from a local checkout:

```sh
cd packages/align-agent
npm ci && npm run build
node dist/cli.js login --server http://127.0.0.1:3100   # approve the code at /app/device
node dist/cli.js install                                # install hooks for detected harnesses
```

To remove hooks and sign out later, run `align uninstall` and `align logout`.

### Share your first session

Pairing and hooks alone send no session data and tell your agent nothing. Choose a goal for the folder you work in:

```sh
cd ~/your-project
align goals                                                        # the goals you can choose
align share --dir --workspace "<workspace>" --goal "<goal title>"         # prints what will be sent
align share --dir --workspace "<workspace>" --goal "<goal title>" --yes   # turns it on
```

Every new Claude Code or Codex session started in that folder is then shared from its start, and opens with the goal, its measures and its limits. In Codex, first open `/hooks` and trust the Align hooks. `::align unshare` typed in a session keeps that one private, and `align unshare --dir` ends the folder's rule. To share one session that already ran, use `align share --latest --workspace "<workspace>" --goal "<goal title>"`.

A goal's limits are given to the agent as context. Align does not block a tool call because it breaks a goal limit. What blocks tools is a stop, a goal hold, a local pause, or a local block rule you add.

### Turn on BYOK reviews, zero-Docker or container sandbox edits, and Teammate inbox

This part is optional and needs an API key from a model provider, or a local model. Once paired:

```sh
align on --provider anthropic     # or openai (the default); asks for that provider's API key
align on --provider openai-compatible --base-url http://127.0.0.1:11434/v1 --model <id>   # a local model
align supervise up                # the background service the reviews and the inbox use; leave it running
```

On Linux, add `--allow-software-key`: approvals are then signed with a key kept in a file, because there is no Touch ID.

`align on` walks through local approval setup (macOS Touch ID Secure Enclave P-256 or Linux/SSH Ed25519 TTY software key, confirmed in your browser at `/app/approval-key`), your BYOK provider (Anthropic, OpenAI, or a local OpenAI-compatible endpoint), zero-Docker Tier 1 (`patch_worktree`) or optional Tier 2 sealed-container sandbox setup, and Teammate inbox linking. You can inspect or control it at any time with top-level commands:

- `align status` to check active settings, limits, saved permissions, and connected hooks.
- `align doctor` to verify local state stores, harness hook probes, and approval key status.
- `align ask <email> [--files <path>...] "<summary>"` to create a zero-bytes-at-rest `/app/h/<token>` handoff invite link for a redacted review, or for an edit request with `--change` or a message with `--message`. It needs `align on`, and you approve each one in the Align window first.
- `align sent` to inspect the reviews, edits and teammate requests sent off your computer; data from shared sessions is not in this list, and `align sessions` shows which are shared (`align sent --show <sha256>` prints exact bytes; `align sent --share-card <sha256>` prints a zero-code Markdown PR safety receipt).
- `align undo --cwd <dir>` to reverse the most recent sandbox edit applied to a repository.
- `align inbox` to view code reviews and edit requests between teammates (or open `/app/inbox` in the web app).
- `align permissions` to review or remove saved permissions for a repository or teammate.
- `align limit <dollars>` to set your daily spending limit.
- `align off` to end all saved permissions and stop running sandboxes.

The older `align v3 <subcommand>` prefix remains available as a compatibility alias.

## Daily usage

- **Goals and goal proposals (`/app`, `/app/w/<ws>/requests`):** Open Home or navigate the 4-item daily-loop workspace nav (`Inbox`, `Live Agents`, `Plan`, `Spend & Audit`) to see goal proposals, team asks, budget requests, and alignment requests waiting on you, active goals, and when connected AI apps last read goals. Approving a proposal marks it "Approved, not yet launched"; launching publishes the new version to connected coding-app sessions.
- **Teammate inbox (`/app/inbox` and `/app/h/<token>`):** Review incoming code reviews and edit requests from teammates. Choose **Allow once**, **Always allow**, or **Decline**, or let a teammate's edit requests land on a new `align/*` draft branch without touching your working files (`align drafts <name or email> on`).
- **Coding sessions, budgets, and the Align background service:** Share a session toward a goal with `align share`, check status with `align status`, inspect monthly team budgets with `align budget`, or file a budget request with `align budget request`. Optional local supervision (`align supervise install` and `align supervise up`) runs the Align background service and keeps local execution briefs in `~/.align-local`.
- **Audit your own sessions locally:** Run `align audit` to read your recent Claude Code and Codex sessions on your machine and see what you keep repeating and where you may have corrected the agent, with one change to try. It reads your turns, not what the agent did, so it does not show that a rule was broken. It works before pairing, sends nothing and writes nothing. Add `--show-text` to print your own repeated instructions, or `--json` for counts and code-written labels without your words. After you change something, `align audit --since <date>` compares equal periods before and after that day and says whether you repeated the instruction in a smaller or larger share of sessions, that it is too close to call, or that there is too little to compare. Each result lists what may have moved it, and none shows that your change was the cause.
- **Connect AI apps via MCP:** Open the workspace Apps tab for the `/api/mcp` URL and paste-ready setup commands for Claude Code, Codex, Antigravity, Cursor, and Gemini CLI, or use `packages/align-connect` for MCP clients without OAuth support.

---

## Development workflow

Behavioral specifications live in `specs/align/` alongside the Next.js app (`app/`, `lib/`), the local `align` CLI (`packages/align-agent/`), and the stdio MCP bridge (`packages/align-connect/`). See [AGENTS.md](../../AGENTS.md) for contributor invariants.

Run the verification suite from a git worktree at the repository root:

```sh
npm run lint
npx next typegen && npx tsc --noEmit
node scripts/check-docs.mjs
npm test
```
