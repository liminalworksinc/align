<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/align-banner-light.png">
    <img src="docs/assets/align-banner-dark.png" alt="Align: Keep every coding agent on the approved plan" width="100%">
  </picture>
</p>

<h1 align="center">Align</h1>

<p align="center">
  <strong>Keep every coding agent on the approved plan.</strong><br>
  Change the plan once. Align delivers it to the Claude Code, Codex, Cursor, Gemini CLI, and Antigravity sessions your team shares, and can stop an agent before its next edit.
</p>

<p align="center">
  <a href="https://github.com/liminalworksinc/align/actions/workflows/app-tests.yml"><img src="https://img.shields.io/github/actions/workflow/status/liminalworksinc/align/app-tests.yml?branch=main&style=flat-square&label=CI" alt="CI status"></a>
  <a href="https://github.com/liminalworksinc/align/stargazers"><img src="https://img.shields.io/github/stars/liminalworksinc/align?style=flat-square&logo=github" alt="GitHub stars"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-green?style=flat-square" alt="License: MIT"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/Node.js-%3E%3D24-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js 24+"></a>
</p>

<p align="center">
  <sub><b>English</b> · <a href="docs/i18n/README.zh-CN.md">简体中文</a> · <a href="docs/i18n/README.zh-TW.md">繁體中文</a> · <a href="docs/i18n/README.ja.md">日本語</a> · <a href="docs/i18n/README.ko.md">한국어</a> · <a href="docs/i18n/README.es.md">Español</a> · <a href="docs/i18n/README.pt-BR.md">Português (Brasil)</a> · <a href="docs/i18n/README.fr.md">Français</a> · <a href="docs/i18n/README.de.md">Deutsch</a> · <a href="docs/i18n/README.ru.md">Русский</a> · <a href="docs/i18n/README.hi.md">हिन्दी</a> · <a href="docs/i18n/README.tr.md">Türkçe</a> · <a href="docs/i18n/README.vi.md">Tiếng Việt</a> · <a href="docs/i18n/README.id.md">Bahasa Indonesia</a></sub>
</p>

<p align="center">
  <a href="#quick-start">Quick Start</a> · <a href="#why-align">Why Align</a> · <a href="#how-it-works">How It Works</a> · <a href="#what-align-does-not-do-yet">Limits</a> · <a href="docs/user/getting-started.md">Docs</a>
</p>

<a id="see-it-in-action"></a>
<p align="center">
  <img src="docs/assets/align-control-loop.gif" alt="A plan change is approved, launched to a running Claude Code session, and then put on hold, which blocks the agent's next edit. A teammate's edit then lands on a draft branch." width="100%">
</p>

<p align="center"><sub>The interactive preview, with sample data: approve a plan change, launch it to a running session, then hold the goal. The agent's next edit is denied.</sub></p>

## Try it on your own sessions first

`align audit` reads the Claude Code and Codex logs already on your computer and shows which instructions you keep repeating. It needs no account, server, or API key. It sends nothing and writes nothing.

```sh
# macOS with Homebrew
brew install liminalworksinc/tap/align

# or macOS / Linux with Node.js 24+
curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash -s -- --cli-only
```

```sh
align audit --show-text
```

Part of the output, from five made-up sessions:

```text
Sessions read: 5 (5 Claude Code, 0 Codex) from 5 log files.
Possible corrections: 3 (1 facts, 1 redo, 1 scope).

Instructions you keep repeating:
- "verify before relying on it": stated 4 times across 4 sessions.
- In your words, "Don't edit the lockfile.": 4 times across 4 sessions.
```

It matches patterns in what you typed, so treat the counts as a prompt to look, not a measurement. [How the audit works](packages/align-agent/README.md#local-audit-align-audit)

## Why Align

If you repeat yourself to one agent, a team repeats itself to all of them. Plans change in Slack or a doc, and sessions that are already running keep building the old one.

| Without Align | With Align |
| --- | --- |
| **Agents drift.** Running sessions keep working from yesterday's spec. | Goals have versions, owners, and limits. When an approver launches a new version, sessions shared toward that goal get it at their next prompt. |
| **Stopping an agent means finding its terminal.** | Hold a goal or stop a shared session from the web app. The local hook blocks the agent's next tool call. |
| **Agent edits are hard to trace and undo.** | Sandboxed edits need your approval, leave a receipt of exactly what was sent, and reverse with `align undo`. |
| **Teammates paste diffs into chat.** | Send a review or edit request to a teammate's inbox. Incoming edits can land on a draft branch, away from their working files. |
| **Token spend shows up on the invoice.** | See usage by goal and set monthly team budgets, with notices at 80% and 100%. |

## Quick Start

This runs the web app on your computer, with data in a single SQLite file and no outside accounts. You need Git and **Node.js 24 or later** on your `PATH`, even if you installed the CLI with Homebrew.

**1. Start the web app.**

```sh
git clone https://github.com/liminalworksinc/align.git ~/.align-app
cd ~/.align-app
npm run quickstart    # installs dependencies, starts Align, and opens the sign-in link
```

Leave it running. The preview at `http://127.0.0.1:3100` needs no login. Sign in with the link to create a workspace or open the **Northstar** sample. If the link does not open, copy it from the terminal or `data/v2/sign-in.txt`.

**2. Connect your coding agents.** Install the `align` CLI [as above](#try-it-on-your-own-sessions-first), then in a second terminal:

```sh
align login --server http://127.0.0.1:3100   # approve the code in your browser
align install                                # add hooks for the coding agents it finds
```

If your shell cannot find `align` after the curl install, add `~/.local/bin` to your `PATH`.

**3. Share a project's sessions toward a goal.** Nothing is shared until you do this, and only shared sessions get plan updates, holds, and stops. From the project folder:

```sh
align goals                                               # list your goals
align share --dir . --workspace <name> --goal <goal>      # share new sessions started in this folder
```

To share only the session you are in, type `::align share` in it. `align unshare --dir .` removes the folder rule.

**4. Optional: turn on reviews, sandboxed edits, and teammate requests.**

```sh
align on    # uses your own Anthropic, OpenAI, or local OpenAI-compatible model
```

Next: [invite teammates and learn the daily workflow](docs/user/getting-started.md), [connect AI apps over MCP](docs/MCP.md), or [host Align for your team](docs/HOSTING.md).

## How It Works

```mermaid
flowchart LR
    Team["Your team"] -- "propose and approve" --> Goals["Versioned goals"]
    Goals -- "launch, hold, stop" --> CLI["align CLI and hooks<br/>on each computer"]
    CLI <--> Agents["Claude Code, Codex, Cursor,<br/>Gemini CLI, Antigravity"]
    Goals -. "read-only MCP" .-> Apps["Other AI apps"]
```

1. **People decide.** Anyone can propose a change to a goal. Only its approvers can accept it. **Approving is not launching:** shared sessions stay on the current version until an approver launches the new one.
2. **Local hooks deliver.** Hooks read only local files, never the network, and have a 300 ms deadline. A short background sync fetches updates. Holds and stops block tool calls until they are lifted.
3. **You approve what leaves your computer.** Reviews, sandboxed edits, and teammate requests need your confirmation with Touch ID on macOS or a local key on Linux and SSH. You can save permissions for people and repositories you trust.

**Your prompts and model traffic never pass through Align.** Sessions stay private until you share one, and sharing sends only metadata by default. See the [security overview](docs/trust/security-overview.md) and [privacy policy](docs/trust/privacy-policy.md).

## What Align does not do yet

- **It does not check the work.** Align records which goals were delivered and read, not whether the agent met them. Evidence links are labelled by who added them and are not verified.
- **It can only update or stop sessions you share through the `align` CLI.** An AI app connected only over MCP can read goals, but Align cannot stop it or tell which version it acted on.
- **Coverage differs by agent.** For example, Codex's hosted `WebSearch` bypasses the hook, and Cursor's token use cannot be metered locally. See [what each agent supports](packages/align-agent/HARNESS_FACTS.md).
- **Goal decision records are not cryptographically signed.** They live in Align's database. This is separate from the local signatures used to approve transfers.
- **No outside team has independently evaluated it yet.** See the [roadmap](docs/roadmap/active-work.md).

## CLI at a glance

<details>
<summary>Common commands</summary>

| Command | What it does |
| --- | --- |
| `align status` | Unified read-only summary across paired workspaces, active hooks, reviews, Teammate Inbox, and local service (`--json` supported) |
| `align doctor` | Verify local state stores, harness hook probes, approval key status, and optional online connectivity (`--fix`, `--online`) |
| `align audit` | Read your own recent coding sessions on this machine and print what you keep repeating and where you may have corrected the agent, with one change to try (`--last <n>`, `--days <n>`, `--show-text`, `--json`). `--since <date>` compares the days before and after a change you made. Nothing is sent or written |
| `align on` | Configure cross-OS approval (macOS Touch ID or Linux/SSH Ed25519 TTY), BYOK provider (Anthropic / OpenAI / local), zero-Docker or sealed-container sandbox, and Teammate Inbox |
| `align ask <email> <summary>` | Create a handoff link for a teammate: a review by default, or `--change` or `--message` (`--files <path>...` picks what to include). You approve each one in the Align window first |
| `align sent` | List every payload sent off your computer (`align sent --show <sha256>` prints exact bytes; `align sent --share-card` prints a Markdown receipt for a PR, with no source code in it) |
| `align undo` | Reverse the most recent sandbox edit applied in the current repository |
| `align inbox` | View incoming and outgoing teammate code reviews and edit requests (mirrors `/app/inbox`) |
| `align approve <id>` | Approve a teammate request or pending headless TTY challenge (see also `align decline`, `align withdraw`) |
| `align drafts <person> on` | Land a teammate's incoming edit requests on a new draft branch without touching your working files |
| `align permissions` | List or revoke saved permissions for a repository or teammate |
| `align limit <dollars>` | Set your daily spending limit in USD |
| `align budget` | Inspect your folder's UTC monthly team budget (`align budget request` files a request for approval) |
| `align data-sharing` | Review and control what metadata, `--signals`, derived findings, or excerpts can leave your machine |

</details>

Run `align advanced` for lower-level commands, or see the [full CLI reference](packages/align-agent/README.md).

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

## Community & Contributing

If Align helps keep your coding agents on track, star the repo, open an [issue](https://github.com/liminalworksinc/align/issues) with bugs or workflow friction, or send a [pull request](https://github.com/liminalworksinc/align/pulls). Contributions to code, docs, and README translations in `docs/i18n/` are welcome; see [CONTRIBUTING.md](CONTRIBUTING.md) to get started and [SECURITY.md](SECURITY.md) for responsible disclosure.

<p align="center">
  Released under the <a href="LICENSE">MIT License</a>.<br>
  Built by <strong>Sean Nejad</strong> and <strong>Shruti Rajagopal Nejad</strong> at Liminal.
</p>
