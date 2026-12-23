<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/align-banner-light.png">
    <img src="docs/assets/align-banner-dark.png" alt="Align: Keep every coding agent on the approved plan" width="100%">
  </picture>
</p>

<h1 align="center">Align</h1>

<p align="center">
  <strong>Keep every coding agent on the approved plan.</strong><br>
  Versioned team goals, multi-provider BYOK reviews, zero-Docker and sealed-container undoable sandboxes with cross-OS approval, and a multiplayer Teammate Inbox for Claude Code, Codex, Antigravity, Cursor, and Gemini CLI.
</p>

<p align="center">
  <a href="https://github.com/liminalworksinc/align/actions/workflows/app-tests.yml"><img src="https://img.shields.io/github/actions/workflow/status/liminalworksinc/align/app-tests.yml?branch=main&style=flat-square&label=CI" alt="CI status"></a>
  <a href="https://github.com/liminalworksinc/align/stargazers"><img src="https://img.shields.io/github/stars/liminalworksinc/align?style=flat-square&logo=github" alt="GitHub stars"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-green?style=flat-square" alt="License: MIT"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/Node.js-%3E%3D24-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js 24+"></a>
  <a href="packages/align-agent/README.md"><img src="https://img.shields.io/badge/Works%20with-5%20Coding%20Harnesses-111827?style=flat-square" alt="Works with Claude Code, Codex, Antigravity, Cursor, and Gemini CLI"></a>
  <a href="docs/MCP.md"><img src="https://img.shields.io/badge/Protocol-MCP%20%2B%20OAuth-2563EB?style=flat-square" alt="Protocol: MCP + OAuth"></a>
  <a href="docs/OPERATIONS.md"><img src="https://img.shields.io/badge/Local--First-SQLite%20%2B%20Touch%20ID%20%2F%20Ed25519%20TTY-0F766E?style=flat-square" alt="Local-First: SQLite + macOS Touch ID and Linux/SSH Ed25519 TTY"></a>
</p>

<p align="center">
  <sub><b>English</b> · <a href="docs/i18n/README.zh-CN.md">简体中文</a> · <a href="docs/i18n/README.zh-TW.md">繁體中文</a> · <a href="docs/i18n/README.ja.md">日本語</a> · <a href="docs/i18n/README.ko.md">한국어</a> · <a href="docs/i18n/README.es.md">Español</a> · <a href="docs/i18n/README.pt-BR.md">Português (Brasil)</a> · <a href="docs/i18n/README.fr.md">Français</a> · <a href="docs/i18n/README.de.md">Deutsch</a> · <a href="docs/i18n/README.ru.md">Русский</a> · <a href="docs/i18n/README.hi.md">हिन्दी</a> · <a href="docs/i18n/README.tr.md">Türkçe</a> · <a href="docs/i18n/README.vi.md">Tiếng Việt</a> · <a href="docs/i18n/README.id.md">Bahasa Indonesia</a></sub>
</p>

<p align="center">
  <a href="#see-it-in-action">See It in Action</a> · <a href="#quick-start">Quick Start</a> · <a href="#how-it-works">How It Works</a> · <a href="#why-align">Why Align</a> · <a href="packages/align-agent/README.md">CLI &amp; Commands</a> · <a href="docs/MCP.md">MCP</a> · <a href="docs/OPERATIONS.md">Operations &amp; Self-Hosting</a> · <a href="SECURITY.md">Security &amp; Trust</a>
</p>

---

## See it in action

**33-second walkthrough (interactive Northstar control loop, Teammate Inbox, 5-harness setup, `align doctor`, and `align sent --share-card`):**

<p align="center">
  <img src="docs/assets/align-demo.gif" alt="Align v4 33-second live walkthrough" width="100%">
</p>

**Public landing and interactive Northstar control-loop preview (`/`):**

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/preview-landing-light.png">
    <img src="docs/assets/preview-landing-dark.png" alt="Align public landing page and interactive Northstar control-loop preview" width="100%">
  </picture>
</p>

**Multiplayer Teammate Inbox (`/app/inbox`) with the 4-item daily-loop workspace navigation:**

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/preview-inbox-light.png">
    <img src="docs/assets/preview-inbox-dark.png" alt="Align Teammate Inbox and 4-item daily-loop workspace navigation" width="100%">
  </picture>
</p>

---

## Why Align?

Coding agents move fast, and plans change faster. Without a shared control layer, sessions drift off yesterday's spec, edits land unreviewed, token burn stays invisible until the invoice arrives, and cross-teammate agent work turns into pasting diffs in Slack.

| Pain point | Without Align | With Align |
| --- | --- | --- |
| **Agent drift** | Plan changes sit in Slack or Notion while running sessions keep building the old spec. | Immutable versioned goals, explicit approval sets, delivery receipts on every read, and live replan, hold, or stop directives across Claude Code, Codex, Antigravity, Cursor, and Gemini CLI. |
| **YOLO edits & reviews** | One-off shell runs mutate your working tree with no audit trail or rollback. | Multi-provider BYOK reviews (Anthropic, OpenAI, or local OpenAI-compatible endpoints), zero-Docker `patch_worktree` or sealed-container sandbox edits with cross-OS local approval (macOS Touch ID or Linux/SSH Ed25519 TTY; WebAuthn passkeys for browser sign-in), byte-for-byte receipts (`align sent --share-card`), and instant `align undo`. |
| **Invisible spend** | No visibility into which goals burn tokens or when a team crosses its monthly budget. | Local transcript metering at list price (with honest unmetered labels where a harness is cloud-opaque), goal-level agent-time target shares, and monthly team budgets with 80% / 100% notices. |
| **Slack copy-paste reviews** | Teammates trade patches over chat and step on each other's working files. | Multiplayer **Teammate Inbox** (`/app/inbox`) and zero-bytes-at-rest `/app/h/<token>` handoff invite links to approve once, save permissions, or land incoming edits onto a new draft branch (`align drafts`). |

---

## What Align ships today

<table>
  <tr>
    <td><b>Versioned goals &amp; proposals</b></td>
    <td>Define company and team goals with clear owners, measures, and limits (<code>must</code>, <code>must not</code>, <code>out of scope</code>). Anyone can propose changes on <b>Goal proposals</b> (<code>/app/w/&lt;ws&gt;/requests</code>), only the approval set decides (HTTP 403 for everyone else), and <b>approving is not launching</b>: connected sessions stay on the current version until an approver launches the update. The owner of a goal can also save a new version directly, without a proposal, and its sessions get it at their next turn.</td>
  </tr>
  <tr>
    <td><b>Live hooks across 5 coding harnesses</b></td>
    <td>Pair your computer with the zero-dependency <code>align</code> CLI to connect <b>Claude Code</b>, <b>OpenAI Codex</b>, <b>Antigravity</b>, <b>Cursor</b>, and <b>Gemini CLI</b> (plus OpenCode). Offline hooks run under a 300 ms deadline to meter local token usage, report honest capability and enforcement status, and deliver launched goal deltas, replan/checkpoint/switch-goal requests, stops, and fail-closed goal holds at the next prompt or tool call.</td>
  </tr>
  <tr>
    <td><b>Multi-provider BYOK, zero-Docker sandbox &amp; cross-OS approval</b></td>
    <td>Run <code>align on</code> with <b>Anthropic</b>, <b>OpenAI</b>, or <b>local / OpenAI-compatible</b> BYOK endpoints over direct TLS (prompts never proxy through Align). Start immediately in <b>zero-Docker</b> Tier 1 (<code>patch_worktree</code>) mode or upgrade to a no-network Tier 2 sealed container (<code>align sandbox setup</code>). Every sensitive transfer confirms locally via <b>macOS Touch ID</b> (Secure Enclave P-256) or Linux/SSH <b>Ed25519 TTY software key</b> (with <b>WebAuthn passkeys</b> for browser sign-in), logs byte-for-byte in <code>align sent</code>, exports PR-ready Markdown cards via <code>align sent --share-card</code>, caps spend with <code>align limit</code>, and reverses cleanly with <code>align undo</code>.</td>
  </tr>
  <tr>
    <td><b>Multiplayer Teammate Inbox &amp; <code>/app/h/&lt;token&gt;</code> handoffs</b></td>
    <td>Send and receive code reviews and edit requests across teammates with <code>align ask</code>, <code>/app/inbox</code>, or <code>align inbox</code>. Share zero-bytes-at-rest <code>/app/h/&lt;token&gt;</code> handoff invite links with teammates who are not yet in your workspace, if you own it or an owner lets members invite (zero source bytes upload until both sides confirm), approve once, save a repo/teammate permission, decline, or land incoming edits onto a fresh draft branch (<code>align drafts</code>) without touching your working tree.</td>
  </tr>
  <tr>
    <td><b>Agent-time allocation &amp; team budgets</b></td>
    <td>Attach versioned target shares of agent time to goals, track trailing 7-day and 6-week actuals on Spend, and optionally steer new sessions away from over-target goals (<a href="docs/ALLOCATION_EXPERIMENT.md">details</a>). Set monthly UTC team budgets, allowances, CSV exports, and non-blocking 80% / 100% notices.</td>
  </tr>
  <tr>
    <td><b>Read-only OAuth MCP</b></td>
    <td>Connect AI apps over OAuth to <code>/api/mcp</code> to read goals, limits, proposals, decision records, directives, team asks, and briefs acting as the connected user. No MCP tool can create, edit, or approve goals; opt-in <code>changes:evidence</code> attaches labelled evidence links (<a href="docs/MCP.md">setup</a>).</td>
  </tr>
  <tr>
    <td><b>Local-first &amp; built-in trust pages</b></td>
    <td>Runs locally on <code>127.0.0.1:3100</code> with a single SQLite file and no outside account or database (Teammate Inbox enabled out of the box), or self-hosted in hosted mode (<code>HOSTED=1</code>) with Turnstile, passkeys, Google/GitHub OAuth, email codes, automated retention, and live <code>/privacy</code> and <code>/trust</code> pages built from <code>docs/trust/</code>.</td>
  </tr>
</table>

---

## How It Works

```mermaid
flowchart LR
    People["Team and Approvers (/app)"] --> Proposals["Versioned Goals and Proposals"]
    People --> Inbox["Teammate Inbox (/app/inbox & /app/h/token)"]
    Proposals -- "Launch / hold / stop" --> CLI["align CLI and Hooks (Local SQLite)"]
    Proposals -- "Read-only OAuth" --> MCP["/api/mcp (MCP Server)"]
    Inbox <--> CLI
    CLI <--> Agents["Claude Code, Codex, Antigravity, Cursor, Gemini CLI"]
    CLI -- "Touch ID / Ed25519 TTY" --> Sandbox["BYOK Reviews & Zero-Docker / Container Sandbox"]
    MCP -. "Goals, limits, briefs" .-> Agents
```

1. **People decide in the web app.** Goals carry immutable versions, measures, limits, and target shares. Approvers decide proposals and choose when to launch them to running sessions.
2. **Local hooks keep sessions in sync.** Offline hooks across Claude Code, Codex, Antigravity, Cursor, and Gemini CLI read only local files (never the network), exit within 300 ms, and trigger a short one-pass `align sync` in the background. Stops and goal holds fail closed once a sync has brought them to the computer, so a tool call just before that still runs.
3. **Sensitive local actions stay gated.** Direct BYOK reviews (Anthropic, OpenAI, or local endpoints), zero-Docker or sealed-container sandbox edits, and `/app/h/<token>` teammate handoffs require human approval (macOS Touch ID or Linux/SSH Ed25519 TTY; WebAuthn passkeys are used for browser sign-in), record full local receipts (`align sent --share-card`), and undo cleanly.

---

## Quick Start

Requires **Node.js 24 or later** and git. Everything runs on your computer and needs no outside account. The first run downloads packages and takes a few minutes. The installer checks out the latest released version, verified by its commit id, and running it again updates it.

```sh
# macOS or Linux: the align CLI and the local web app, in ~/.align-app
curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash
```

```sh
# Or on macOS: the CLI from Homebrew, then only the web app
brew install liminalworksinc/tap/align
curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash -s -- --app-only
```

```sh
# 1. Start the local web app (binds 127.0.0.1:3100, single SQLite file in data/)
cd ~/.align-app
npm run quickstart    # installs deps, starts Align, and opens the prefilled sign-in link
# or manually: npm ci && npm run dev
```

On first start, Align serves the interactive public preview at `/` (zero login required), creates a **Local owner** account (`owner@align.localhost`), and prints a one-time sign-in link in your terminal (also saved to `data/v2/sign-in.txt`). Open it to create a workspace or explore the built-in **Northstar** sample workspace.

```sh
# 2. In another terminal, pair the align CLI with your local server
align login --server http://127.0.0.1:3100   # approve the code at /app/device
align install                                # install hooks for detected harnesses (Claude Code, Codex, Antigravity, Cursor, Gemini CLI)

# 3. Share a folder's new sessions toward a goal. Until you do, nothing reaches your agent and no session data is sent
cd ~/your-project
align goals                                  # the goals you can choose
align share --dir --workspace "Northstar (sample)" --goal "Pass the security review"         # prints what will be sent
align share --dir --workspace "Northstar (sample)" --goal "Pass the security review" --yes   # turns it on
```

Now start a new Claude Code or Codex session in that folder: it opens with the goal, its measures and its limits. In Codex, first open `/hooks` and trust the Align hooks.

```sh
# 4. Optional: model reviews, sandbox edits, approval and Teammate Inbox. Asks for the provider's API key
align on --provider anthropic                # or openai (the default), or openai-compatible with --base-url and --model
                                             # on Linux, add --allow-software-key
align supervise up                           # the service those reviews and the inbox use; leave it running
```

For the full walkthrough (passkeys, inviting teammates, MCP setup, and daily usage), see [docs/user/getting-started.md](docs/user/getting-started.md). For environment variables, retention, team budgets, tests, and self-hosting (`HOSTED=1`), see [docs/OPERATIONS.md](docs/OPERATIONS.md).

---

## CLI at a glance

Top-level commands for local coordination, privacy, budgets, and teammate workflows (run `align advanced` for lower-level commands; the `align v3 <subcommand>` prefix remains available as a compatibility alias):

| Command | What it does |
| --- | --- |
| `align status` | Unified read-only summary across paired workspaces, active hooks, reviews, Teammate Inbox, and local service (`--json` supported) |
| `align doctor` | Verify local state stores, harness hook probes, approval key status, and optional online connectivity (`--fix`, `--online`) |
| `align audit` | Read your own recent coding sessions on this machine and print what you keep repeating and where you may have corrected the agent, with one change to try (`--last <n>`, `--days <n>`, `--show-text`, `--json`). `--since <date>` compares the days before and after a change you made. Nothing is sent or written |
| `align on` | Configure cross-OS approval (macOS Touch ID or Linux/SSH Ed25519 TTY), BYOK provider (Anthropic / OpenAI / local), zero-Docker or sealed-container sandbox, and Teammate Inbox |
| `align ask <email> --files <path> "<summary>"` | Send a redacted review or `--change` request to a teammate or mint a zero-bytes-at-rest `/app/h/<token>` handoff invite link. You approve each one in the Align window first |
| `align sent` | List the reviews, edits and teammate requests sent off your computer (`align sent --show <sha256>` prints exact bytes; `align sent --share-card` prints a zero-code Markdown PR safety receipt). Data from shared sessions is not in this list: `align sessions` shows which are shared |
| `align undo` | Reverse the most recent sandbox edit applied in the current repository |
| `align inbox` | View incoming and outgoing teammate code reviews and edit requests (mirrors `/app/inbox`) |
| `align approve [<id>]` | Answer a teammate request (`rq_...`), or, after 0.5.0, sign an approval a coding app is waiting for on Linux or over SSH (`ap_...`) in your own terminal; without an id, list the ones waiting (see also `align decline`, `align withdraw`) |
| `align drafts <person> on` | Land a teammate's incoming edit requests on a new draft branch without touching your working files |
| `align permissions` | List or revoke saved permissions for a repository or teammate |
| `align limit <dollars>` | Set your daily spending limit in USD |
| `align budget` | Inspect your folder's UTC monthly team budget (`align budget request` files a request for approval) |
| `align data-sharing` | Review and control what metadata, `--signals`, derived findings, or excerpts can leave your machine |

See [packages/align-agent/README.md](packages/align-agent/README.md) for the complete CLI reference, inline `::align` session commands, and optional local supervision (`align supervise`).

---

## Built for trust, not hype

**Session privacy by default.** Provider traffic never passes through Align. Sessions remain private on your machine until you explicitly share one (`align share` or `::align share`). Sharing sends metadata only by default; repo-relative paths and labels require `--signals`, derived limit findings stay off by default (and local-only in hosted mode), and deliberate excerpts require separate opt-in and explicit confirmation of passage, audience, purpose, and expiry. Transcript content stays in its original files.

**What Align does not do yet:**

- **It does not verify evidence or outcomes.** Evidence links are labelled by who added them (`self-reported` or `agent-reported`) and never checked. Align records goal reads and delivery receipts, not whether an agent's work met the goal.
- **Goal updates and holds reach only sessions connected through the `align` CLI, with honest per-harness boundaries.** Updates, requests, stops, and holds reach Claude Code, Codex, Antigravity, Cursor, and Gemini CLI sessions running CLI hooks (with known caveats disclosed in the UI, such as Codex hosted `WebSearch` bypassing `PreToolUse` and Cursor token usage marked as unmetered locally). An AI app connected only through MCP can read goals, not be stopped by Align.
- **It does not know which goal version an MCP app acted on.** Home and Apps show when an app last connected and when it last read goals, not how it used them.
- **Goal decision records are not cryptographically signed.** Workspace decision records live in Align's database without external signatures (separate from local macOS Touch ID hardware and Linux/SSH Ed25519 software-key approval signatures used for transfers and Teammate Inbox approvals, and WebAuthn passkeys used for browser sign-in, which are never conflated in the UI or receipts).
- **No outside team has completed an independent evaluation yet.** Align is preparing for Phase A external pilot teams (see [docs/HOSTING.md](docs/HOSTING.md) and [docs/roadmap/active-work.md](docs/roadmap/active-work.md)).

---

## Documentation & Architecture

| Topic | Reference |
| --- | --- |
| Walkthrough & daily workflow | [Getting Started](docs/user/getting-started.md) · [Project Guide](docs/README.md) |
| CLI, hooks, sandbox & supervision | [`packages/align-agent/README.md`](packages/align-agent/README.md) · [Wire Contract](docs/v2/WIRE.md) |
| Configuration, budgets, admin & tests | [Operations & Configuration](docs/OPERATIONS.md) |
| Self-hosting & Docker / Fly.io deploy | [Hosting Guide](docs/HOSTING.md) · [Retention Schedule](docs/RETENTION.md) |
| Connecting AI apps via OAuth MCP | [MCP Setup](docs/MCP.md) |
| Behavioral specifications | [`specs/align/spec.md`](specs/align/spec.md) · [Allocation Experiment](docs/ALLOCATION_EXPERIMENT.md) |
| Security, privacy & vulnerability reports | [Security Overview](docs/trust/security-overview.md) · [Privacy Policy](docs/trust/privacy-policy.md) · [SECURITY.md](SECURITY.md) |
| Contributing & translations | [CONTRIBUTING.md](CONTRIBUTING.md) · [Code of Conduct](CODE_OF_CONDUCT.md) |

---

## Community & Contributing

If Align helps keep your coding agents on track, star the repo, open an [issue](https://github.com/liminalworksinc/align/issues) with bugs or workflow friction, or send a [pull request](https://github.com/liminalworksinc/align/pulls). Contributions to code, docs, and README translations in `docs/i18n/` are welcome; see [CONTRIBUTING.md](CONTRIBUTING.md) to get started and [SECURITY.md](SECURITY.md) for responsible disclosure.

<p align="center">
  Released under the <a href="LICENSE">MIT License</a>.<br>
  Built by <strong>Sean Nejad</strong> and <strong>Shruti Rajagopal Nejad</strong> at Liminal.
</p>
