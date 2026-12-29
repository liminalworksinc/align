# Getting started

[Project guide](../README.md) -> getting started

## What Align does

Align keeps your team and your coding apps on the approved plan. People sign in as themselves, define versioned company and team goals with explicit approval sets and limits, and propose updates on **Goal proposals** (`/app/w/<ws>/requests`) that reach sessions only after approval and launch. The owner of a goal can also save a new version directly, without a proposal.

The local `align` CLI pairs your computer, delivers launched goal updates and stop directives into shared Claude Code, Codex, Antigravity, Cursor, and Gemini CLI sessions, and meters token usage locally (and says so where it cannot, as in Cursor, which bills on its own servers). OpenCode sessions cannot be shared yet, so a team's plan, hold or stop does not reach them. See [what works in each app and how it was tested](../../packages/align-agent/README.md#coding-apps). On macOS and Linux, you can also run `align on` to enable multi-provider BYOK reviews (Anthropic, OpenAI, or local OpenAI-compatible endpoints), zero-Docker (`patch_worktree`) or sealed-container undoable sandbox edits with macOS Touch ID or Linux/SSH Ed25519 TTY approval (WebAuthn passkeys are used for browser sign-in), and **Teammate requests** (`/app/inbox`, and `/app/h/<token>` links, each for one person). Connected AI apps read approved goals and decision records through a read-only OAuth MCP endpoint (`/api/mcp`).

## Installation

The [root README](../../README.md#quick-start) has the shortest way: the installer puts the released version in `~/.align-app`, and `npm run quickstart` there, or `align start` from any folder, starts it. If the CLI came from Homebrew, run the installer with `--app-only` for the web app. From a source checkout, use the steps below.

Align runs from the repository root and requires Node.js 24 or later. See the [root README](../../README.md) for full local mode and hosted mode configuration details. Standalone packaging and service distribution are tracked in [active work](../roadmap/active-work.md).

### Run the web app in local mode

Local mode binds `127.0.0.1:3100` (loopback only), stores state in a single SQLite file at `data/v2/align.sqlite` (or `$ALIGN_DATA_DIR/v2/align.sqlite`), and creates a local owner account (`owner@align.localhost`, or `ALIGN_LOCAL_OWNER_EMAIL`):

```sh
npm run quickstart
```

It installs and builds the web app when needed, starts it and opens the sign-in link. For work on Align itself, `npm run dev` (after `npm ci`) runs the development server.

On startup, the server serves the public landing page and interactive Northstar preview at `/` (zero login required), prints a one-time sign-in link in its terminal, and writes it to `data/v2/sign-in.txt`. On the page, press **Sign in** (the link fills in the code), and create a workspace or the built-in Northstar sample workspace on `/app`. Verify readiness with `curl -sf http://127.0.0.1:3100/app/sign-in >/dev/null`. The link works for 5 minutes. For a fresh one while the server is running, run `npm run sign-in-link`: the new link appears in the server's terminal and in `data/v2/sign-in.txt`. Delete `data/` to reset local state.

For hosted mode deployments (`HOSTED=1`), set `ALIGN_HOSTS`, `ALIGN_PUBLIC_ORIGIN`, `ALIGN_SECRET`, `BETTER_AUTH_SECRET`, `ALIGN_DATA_DIR` (outside the app directory), and a sign-in provider (email API or Google/GitHub OAuth). See [HOSTING.md](../HOSTING.md) for the container image, the volume, and the backup, restore and rollback steps.

### Install and pair the `align` CLI

Install the `align` CLI with Homebrew on macOS (`brew install liminalworksinc/tap/align`), the one-line installer (`curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash`), or from a local checkout:

```sh
cd packages/align-agent
npm ci && npm run build
node dist/cli.js login --server http://127.0.0.1:3100
node dist/cli.js install
```

`login` links to a page where you approve this computer. `install` adds Align to the coding apps on it.

To remove hooks and sign out later, run `align uninstall` and `align logout`.

### Share your first session

Pairing and hooks alone send no session data and tell your agent nothing. Choose a goal for the folder you work in:

```sh
cd ~/your-project
align goals
align share --dir --workspace "<workspace>" --goal "<goal title>"
```

`align goals` lists the goals you can choose. `align share` prints what will be sent, then asks whether to share the folder and separately whether to record commits. With `--yes` it shares the folder without asking.

Every new session started in that folder is then shared from its start, in each coding app you connected except OpenCode, and opens with the goal, its measures and its limits. A git worktree of the repository counts as the folder too, wherever it is on your computer. In Codex, first open `/hooks` and trust the Align hooks. `::align unshare` typed in a session stops sharing that one: nothing more is sent. What was sent before, at least the app, this computer's name, the times and the goal, stays on the server until you run `align delete-history <session>`. `align unshare --dir` ends the folder's rule. To share one session that already ran, use `align share --latest --workspace "<workspace>" --goal "<goal title>"`.

When someone approves and launches a change to that goal, each shared session gets it with its next message, as one line that names the new version and what changed. The README's [Quick Start](../../README.md#quick-start) shows it with the sample workspace.

A goal's limits are given to the agent as context. Align does not block a tool call because it breaks a goal limit. What blocks tools is a stop, a goal hold, a local pause, or a local block rule you add.

### Invite teammates

An Align that runs in local mode opens only on its own computer, and so do its invite links. To work with other people, use a workspace on the hosted sandbox or your own server: see [With your team](../../README.md#with-your-team).

There, a workspace owner opens **People**, fills in **Invite someone** (their email address, a role and, if you like, a team) and presses **Create invite link**. Align sends no email: send the link yourself. It works once, for that address, for 7 days. Your teammate opens it, signs in with that address and accepts, then pairs their own computer with `align login --server <address>` and runs `align install`.

To work toward the same goal, put both of you in one team:

1. On **People**, under **Teams**, enter a name and press **Create team**. You then lead the team.
2. Add your teammate to the team. An invite can also name the team.
3. On **Goals**, choose the team under **Who approves changes to it**.

A goal without a team is one that only its owner's agents can work toward without asking. The owner can give it to a team on the goal's page.

### Turn on BYOK reviews, zero-Docker or container sandbox edits, and teammate requests

This part is optional and needs an API key from a model provider, or a local model. Once paired:

```sh
align on --provider anthropic
align supervise install
align supervise up
```

`align on` asks for that provider's API key. The provider can also be `openai` (the default), or a local model with `align on --provider openai-compatible --base-url http://127.0.0.1:11434/v1 --model <id>`. `align supervise install` gives your coding apps the review tools: start a new session after it. `align supervise up` runs the background service that the reviews and the inbox use: leave it running.

On Linux, add `--allow-software-key`: approvals are then signed with a key kept in a file, because there is no Touch ID.

`align on` walks through local approval setup (macOS Touch ID Secure Enclave P-256 or Linux/SSH Ed25519 TTY software key, confirmed in your browser at `/app/approval-key`), your BYOK provider (Anthropic, OpenAI, or a local OpenAI-compatible endpoint), zero-Docker Tier 1 (`patch_worktree`) or optional Tier 2 sealed-container sandbox setup, and teammate requests. You can inspect or control it at any time with top-level commands:

- `align status` to check active settings, limits, saved permissions, and connected hooks.
- `align doctor` to check Align's local files, its hooks in each coding app, and your approval key.
- `align open` to see every agent on this computer and what it needs from you, in your browser. It starts the background service if it is not running.
- `align ask <email> [--files <path> --files <path>...] "<summary>"` to make a `/app/h/<token>` link to a redacted review, or to an edit request with `--change` or a message with `--message`. Give each file its own `--files`. It needs `align on`, and you approve each one first; the approval shows the exact text and files. The Align server gets the summary with the link, and anyone who has the link can read it: for a message that is the whole text. The files stay on your computer until the person accepts. The server then keeps them until their computer collects them, 72 hours at most.
- `align withdraw <id>` to take back a request or a link nobody has answered yet (`align ask` prints the id). From then on `align inbox` also shows when a link was declined, ran out or was taken back.
- `align sent` to inspect the reviews, edits and teammate requests sent off your computer; data from shared sessions is not in this list, and `align sessions` shows which are shared (`align sent --show <sha256>` prints exact bytes; `align sent --share-card <sha256>` prints a zero-code Markdown PR safety receipt).
- `align undo --cwd <dir>` to reverse the newest sandbox edit applied to a repository; run it again to go back one more.
- `align inbox` to list the requests between you and your teammates, and `align inbox <id>` to read the text of one you received, in your own terminal. The web app (`/app/inbox`) shows who sent it, its kind, size and summary, without the text.
- `align permissions` to review or remove saved permissions for a repository or teammate, including those you gave in the browser.
- `align limit <dollars>` to set your daily spending limit.
- `align off` to end all saved permissions, stop running sandboxes, cancel open approvals, and end what you allowed in the browser.

The older `align v3 <subcommand>` prefix remains available as a compatibility alias.

### Turn on the step guard

New after 0.6.0. The step guard looks at each step of your coding agents before it runs: a shell command, a file change, a tool call. It is off until you turn it on.

1. `align guard replay` reads the logs your coding apps keep on this computer and counts what the guard would have said about the last 30 days. `--show` also prints the commands. Files and scripts are read as they are now.
2. `align guard watch` counts from now on and stops nothing.
3. `align guard stop` also refuses a step that looks harmful. The agent tells you why, and gives you an id.

If you agree with a stopped step, run `align guard allow <id>` in your own terminal. It lets that same step through once, within 10 minutes. `align guard status` shows how many steps were stopped and how many of them you allowed, and `align guard off` turns the guard off.

Everything stays on your computer: your requests, the commands and the counts. Only the second look below sends anything, and it is off until you turn it on.

The guard can stop a step that was fine, and it can miss a harmful one. It is a safety net, not a security boundary:

- Most apps let the action run if a hook crashes or takes too long.
- Commands only you may run, such as `align guard allow`, check for a terminal and for the marks a coding agent leaves. An agent works under your own user account and can fake both.
- While it stops steps, the guard refuses a command that changes Align's own folder, removes a folder it is in, or runs `align guard off` or `allow`, also through a variable. It reads commands as text, so it does not see one that a program puts together as it runs.

#### Ask a model about suspicious steps

New after 0.6.0: `align guard look on` adds a second look. For a step the guard finds suspicious, Align asks a model of the provider you set up with `align on`. It costs money, on your own key.

- **What is sent:** your last request, the step, the last 6 steps with the start of their output, the start of the files the step touches, the folder's path, and lines of warning in files of that folder. Known secret formats are removed first. A secret in a form Align does not know is sent.
- **When:** only for suspicious steps, about 4 in 100 ordinary steps in our tests.
- **Limit:** 0.50 USD a day, or the amount you name with `--limit`. When it is reached, or no answer comes within 3.5 seconds, the guard decides alone.

The command shows all this with your provider and model, and asks before it turns anything on. `align guard status` shows how often it was asked and the cost, `align sent` lists each request, and `align guard look off` turns it off. The model reads text from your files and commands, and that text can try to mislead it.

## Daily usage

- **Goals and goal proposals (`/app`, `/app/w/<ws>/requests`):** Open Home from the menu (**Home**, **Agents**, **Spend**) to see goal proposals, team asks, budget requests, teammate requests, and alignment requests waiting on you, active goals, and when connected AI apps last read goals. Approving a proposal marks it "Approved, not yet launched"; launching publishes the new version to connected coding-app sessions.
- **Agents (`/app/w/<ws>/sessions`):** See which agent works on which goal, which version of the goal it has and when Align last heard from it. Stop one, or put every agent on a goal on hold.
- **Spend (`/app/w/<ws>/spend`):** The list price of your team's shared sessions, agent time against targets, and team budgets. It opens on the last 30 days.
- **Teammate requests (`/app/inbox`, a tab under Agents, and `/app/h/<token>`):** Review incoming code reviews and edit requests from teammates. Choose **Allow once**, **Always allow**, or **Decline**, or let a teammate's edit requests be drafted on a new `align/*` branch without touching your working files. That needs your approval on your own computer (`align drafts <name or email> on`); the box on the page alone drafts nothing. A draft starts from your last commit, so work you have not committed is never in it, and `--repo <folder>` names the repository to draft in when you share more than one with that workspace. Someone who accepts a link before Align is on their computer is shown how to install it, turn requests on and start the service.
- **Coding sessions, budgets, and the Align background service:** Share a session toward a goal with `align share`, check status with `align status`, inspect monthly team budgets with `align budget`, or file a budget request with `align budget request`. Home shows a team's leads and owners when it has used 80% or more of its budget, and in the first week of a month asks them about a team whose budget ended with the last one. Optional local supervision (`align supervise install` and `align supervise up`) runs the Align background service and keeps local execution briefs in `~/.align-local`.
- **Audit your own sessions locally:** Run `align audit` to read your own Claude Code and Codex sessions of the last 30 days on your machine. It opens with what your agents used at list price, what you keep repeating, how many of your turns may be corrections, and one thing to try with the day and the command to check it. Those lines name no folder and no person and quote nothing you typed, so you can paste them to a colleague. It reads your turns, not what the agent did, so it does not show that a rule was broken. It works before pairing, sends nothing and writes nothing. Add `--show-text` to print your own words, among them the sentences behind each repeated instruction, or `--json` for counts and code-written labels without them. `align audit --spend` shows which folders and models the money went to. After you change something, `align audit --since <date>` compares equal periods before and after that day and says whether you repeated the instruction in a smaller or larger share of sessions, that it is too close to call, or that there is too little to compare. Each result lists what may have moved it, and none shows that your change was the cause.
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
