<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/align-banner-light.png">
    <img src="docs/assets/align-banner-dark.png" alt="Align: Keep every coding agent on the approved plan" width="100%">
  </picture>
</p>

<h1 align="center">Align</h1>

<p align="center">
  <strong>Keep every coding agent on the approved plan.</strong><br>
  Versioned team goals, isolated Codex reviews, undoable sandbox edits confirmed with macOS Touch ID, and a multiplayer teammate inbox for Claude Code and Codex.
</p>

<p align="center">
  <a href="https://github.com/liminalworksinc/align/actions/workflows/app-tests.yml"><img src="https://img.shields.io/github/actions/workflow/status/liminalworksinc/align/app-tests.yml?branch=main&style=flat-square&label=CI" alt="CI status"></a>
  <a href="https://github.com/liminalworksinc/align/stargazers"><img src="https://img.shields.io/github/stars/liminalworksinc/align?style=flat-square&logo=github" alt="GitHub stars"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-green?style=flat-square" alt="License: MIT"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/Node.js-%3E%3D24-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js 24+"></a>
  <a href="packages/align-agent/README.md"><img src="https://img.shields.io/badge/Works%20with-Claude%20Code%20%26%20Codex-111827?style=flat-square" alt="Works with Claude Code and Codex"></a>
  <a href="docs/MCP.md"><img src="https://img.shields.io/badge/Protocol-MCP%20%2B%20OAuth-2563EB?style=flat-square" alt="Protocol: MCP + OAuth"></a>
  <a href="docs/OPERATIONS.md"><img src="https://img.shields.io/badge/Local--First-SQLite%20%2B%20macOS%20Touch%20ID-0F766E?style=flat-square" alt="Local-First: SQLite + macOS Touch ID"></a>
</p>

<p align="center">
  <sub><b>English</b> · <a href="docs/i18n/README.zh-CN.md">简体中文</a> · <a href="docs/i18n/README.zh-TW.md">繁體中文</a> · <a href="docs/i18n/README.ja.md">日本語</a> · <a href="docs/i18n/README.ko.md">한국어</a> · <a href="docs/i18n/README.es.md">Español</a> · <a href="docs/i18n/README.pt-BR.md">Português (Brasil)</a> · <a href="docs/i18n/README.fr.md">Français</a> · <a href="docs/i18n/README.de.md">Deutsch</a> · <a href="docs/i18n/README.ru.md">Русский</a> · <a href="docs/i18n/README.hi.md">हिन्दी</a> · <a href="docs/i18n/README.tr.md">Türkçe</a> · <a href="docs/i18n/README.vi.md">Tiếng Việt</a> · <a href="docs/i18n/README.id.md">Bahasa Indonesia</a></sub>
</p>

<p align="center">
  <a href="#quick-start">Quick Start</a> · <a href="#how-it-works">How It Works</a> · <a href="#why-align">Why Align</a> · <a href="packages/align-agent/README.md">CLI &amp; Commands</a> · <a href="docs/MCP.md">MCP</a> · <a href="docs/OPERATIONS.md">Operations &amp; Self-Hosting</a> · <a href="SECURITY.md">Security &amp; Trust</a>
</p>

---

## Why Align?

Coding agents move fast, and plans change faster. Without a shared control layer, sessions drift off yesterday's spec, edits land unreviewed, token burn stays invisible until the invoice arrives, and cross-teammate agent work turns into pasting diffs in Slack.

| Pain point | Without Align | With Align |
| --- | --- | --- |
| **Agent drift** | Plan changes sit in Slack or Notion while running sessions keep building the old spec. | Immutable versioned goals, explicit approval sets, delivery receipts on every read, and live replan, hold, or stop directives into running sessions. |
| **YOLO edits & reviews** | One-off shell runs mutate your working tree with no audit trail or rollback. | Isolated Codex reviews and container sandbox edits confirmed with macOS Touch ID, logged byte-for-byte in `align sent`, and reversible with `align undo`. |
| **Invisible spend** | No visibility into which goals burn tokens or when a team crosses its monthly budget. | Local transcript metering at list price, goal-level agent-time target shares, and monthly team budgets with 80% / 100% notices. |
| **Slack copy-paste reviews** | Teammates trade patches over chat and step on each other's working files. | Multiplayer **Teammate inbox** (`/app/inbox`) to approve once, save permissions, or land incoming edits onto a new draft branch (`align drafts`). |

---

## What Align ships today

<table>
  <tr>
    <td><b>Versioned goals &amp; proposals</b></td>
    <td>Define company and team goals with clear owners, measures, and limits (<code>must</code>, <code>must not</code>, <code>out of scope</code>). Anyone can propose changes on <b>Goal proposals</b> (<code>/w/&lt;ws&gt;/requests</code>), only the approval set decides (HTTP 403 for everyone else), and <b>approving is not launching</b>: connected sessions stay on the current version until an approver launches the update.</td>
  </tr>
  <tr>
    <td><b>Live Claude Code &amp; Codex hooks</b></td>
    <td>Pair your computer with the zero-dependency <code>align</code> CLI, share chosen sessions toward a goal, meter token usage locally, and deliver launched goal deltas, replan/checkpoint/switch-goal requests, stops, and fail-closed goal holds at the next prompt or tool call.</td>
  </tr>
  <tr>
    <td><b>Isolated Codex reviews &amp; Touch ID edits</b></td>
    <td>Run <code>align on</code> on macOS to enable isolated Codex code reviews and container sandbox edits right from your coding app. Every transfer requires macOS Touch ID (or Mac password) unless covered by a saved permission, is logged in <code>align sent</code>, capped with <code>align limit</code>, and reversed with <code>align undo</code>.</td>
  </tr>
  <tr>
    <td><b>Multiplayer Teammate Inbox</b></td>
    <td>Send and receive code reviews and edit requests across workspace teammates at <code>/app/inbox</code> or via <code>align inbox</code>. Approve once, save a repo/teammate permission, decline, or save incoming edits onto a fresh draft branch without touching your working tree.</td>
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
    <td>Runs locally on <code>127.0.0.1:3100</code> with a single SQLite file and zero external dependencies, or self-hosted in hosted mode (<code>HOSTED=1</code>) with passkeys, Google/GitHub OAuth, email codes, automated retention, and live <code>/privacy</code> and <code>/trust</code> pages built from <code>docs/trust/</code>.</td>
  </tr>
</table>

---

## How It Works

```mermaid
flowchart LR
    People["Team and Approvers (/app)"] --> Proposals["Versioned Goals and Proposals"]
    People --> Inbox["Teammate Inbox (/app/inbox)"]
    Proposals -- "Launch / hold / stop" --> CLI["align CLI and Hooks (Local SQLite)"]
    Proposals -- "Read-only OAuth" --> MCP["/api/mcp (MCP Server)"]
    Inbox <--> CLI
    CLI <--> Agents["Claude Code and Codex Sessions"]
    CLI -- "macOS Touch ID" --> Sandbox["Isolated Codex Review and Undoable Sandbox"]
    MCP -. "Goals, limits, briefs" .-> Agents
```

1. **People decide in the web app.** Goals carry immutable versions, measures, limits, and target shares. Approvers decide proposals and choose when to launch them to running sessions.
2. **Local hooks keep sessions in sync.** Hooks read only local files (never the network), exit within 300 ms, and trigger a short one-pass `align sync` in the background. Stop latches and goal holds fail closed immediately.
3. **Sensitive local actions stay gated.** Isolated Codex reviews, sandbox edits, and teammate requests confirm with macOS Touch ID, run in isolated containers, keep full local receipts, and undo cleanly.

---

## Quick Start

Requires **Node.js 24 or later**. Install the `align` CLI in one line, then start Align locally in 30 seconds with zero external accounts:

```sh
# One-line CLI install (macOS / Linux, Node.js 24+)
curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash
```

```sh
# 1. Start the local web app (binds 127.0.0.1:3100, single SQLite file in data/)
npm ci
npm run dev        # or: npm run build && npm start
```

On first start, Align creates a **Local owner** account (`owner@align.localhost`) and prints a one-time sign-in link in your terminal (also saved to `data/v2/sign-in.txt`). Open it to create a workspace or explore the built-in **Northstar** sample workspace.

```sh
# 2. Pair the align CLI with your local server
align login --server http://127.0.0.1:3100   # approve the code at /app/device
align install                                # install Claude Code and Codex hooks

# 3. Optional (macOS): turn on Touch ID approval, isolated sandbox, and Teammate Inbox
align on
```

For the full walkthrough (passkeys, inviting teammates, MCP setup, and daily usage), see [docs/user/getting-started.md](docs/user/getting-started.md). For environment variables, retention, team budgets, tests, and self-hosting (`HOSTED=1`), see [docs/OPERATIONS.md](docs/OPERATIONS.md).

---

## CLI at a glance

Top-level commands for local coordination, privacy, budgets, and teammate workflows (the `align v3 <subcommand>` prefix remains available as a compatibility alias):

| Command | What it does |
| --- | --- |
| `align on` | Configure macOS Touch ID approval (`/app/approval-key`), provider key, isolated sandbox image, and Teammate Inbox |
| `align sent` | List every payload sent off your computer (`align sent --show <sha256>` prints exact bytes) |
| `align undo` | Reverse the most recent sandbox edit applied in the current repository |
| `align inbox` | View incoming and outgoing teammate code reviews and edit requests (mirrors `/app/inbox`) |
| `align approve <id>` | Approve a teammate request (see also `align decline`, `align withdraw`) |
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
- **Goal updates and holds reach only sessions connected through the `align` CLI.** Updates, requests, stops, and holds reach Claude Code and Codex sessions running CLI hooks. An AI app connected only through MCP can read goals, not be stopped by Align.
- **It does not know which goal version an MCP app acted on.** Home and Apps show when an app last connected and when it last read goals, not how it used them.
- **Goal decision records are not cryptographically signed.** Workspace decision records live in Align's database without external signatures (separate from macOS Touch ID confirmation signatures used for local transfers and teammate inbox approvals).
- **No outside team has completed an independent evaluation yet.** Align is an active prototype that has not yet been deployed for outside teams.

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
  <a href="https://star-history.com/#liminalworksinc/align&Date">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=liminalworksinc/align&type=Date&theme=dark">
      <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=liminalworksinc/align&type=Date">
      <img alt="Align Star History Chart" src="https://api.star-history.com/svg?repos=liminalworksinc/align&type=Date" width="600">
    </picture>
  </a>
</p>

<p align="center">
  Released under the <a href="LICENSE">MIT License</a>.<br>
  Built by <strong>Sean Nejad</strong> and <strong>Shruti Rajagopal Nejad</strong> at Liminal.
</p>
