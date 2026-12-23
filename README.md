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

## Try it on your own sessions first

`align audit` reads the Claude Code and Codex logs already on your computer. It shows what your agents used (after 0.5.0), which instructions you keep repeating, and one thing to try first. It needs no account, server, or API key. It sends nothing and writes nothing.

On a Mac with Homebrew:

```sh
brew install liminalworksinc/tap/align
```

Or on macOS or Linux with Node.js 24 or later:

```sh
curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash -s -- --cli-only
```

Then:

```sh
align audit
```

The start of the output after 0.5.0, from 24 made-up sessions:

```text
Align audit, last 30 days (Nov 23 to Dec 23, 2026)
Read on this computer only. Nothing was sent and nothing was written.

Your agents used $119.18 at list price in 24 sessions: Claude Code $70.01, Codex $49.17.
You gave one instruction 12 times, in 12 sessions: run the tests before saying it is done.
  1 instruction file was checked, and no line in it says so.
5 of your turns may be corrections, about one in every 5 sessions you typed in.
  Checked by hand in one person's logs, about 7 in 10 of these were corrections, and at least as many others were missed.

Try first: read what you said with align audit --show-text, then write "run the tests before saying it is done" once in CLAUDE.md or AGENTS.md.
Check it: on Jan 7, run align audit --since 2026-12-23 --rule "run the tests before saying it is done"
```

This part names no folder and no person and quotes nothing you typed, so you can paste it to a colleague. `align audit --show-text` also prints your own words, and after 0.5.0 `align audit --spend` shows which folders and models the money went to. The audit looks for patterns and can miss some, so treat its counts as a prompt to look. [How the audit works](packages/align-agent/README.md#local-audit-align-audit)

## Why Align

If you repeat yourself to one agent, a team repeats itself to all of them. Plans change in Slack or a doc, and sessions that are already running keep building the old one.

| Without Align | With Align |
| --- | --- |
| **Agents drift.** Running sessions keep working from yesterday's spec. | Goals have versions, owners, and limits. When an approver launches a new version, sessions shared toward that goal get it at their next prompt or tool call. In release 0.5.0 it can take one prompt more. |
| **Stopping an agent means finding its terminal.** | Hold a goal or stop a shared session from the web app. After 0.5.0, its next tool calls are refused within about 15 seconds, until you lift it. A hold blocks reading files too. After a stop, an agent can still read files, except in Codex. |
| **Agent edits are hard to trace and undo.** | Sandboxed edits need your approval, leave a receipt of exactly what was sent, and reverse with `align undo`. |
| **Teammates paste diffs into chat.** | Send a review or edit request to a teammate's inbox. Incoming edits can land on a draft branch, away from their working files. |
| **Token spend shows up on the invoice.** | See usage by goal, estimated at list price, and set monthly team budgets, with notices at 80% and 100%. |

## Quick Start

Requires **Node.js 24 or later** and git. Everything runs on your computer and needs no outside account. The first start downloads packages and, after 0.5.0, builds the web app, which takes a few minutes; later starts take seconds. The installer gets the latest release: the web app's code, verified by its commit id, and the prebuilt `align` command, verified by its checksum. Run it again to update; if Align is running, stop it with Ctrl+C and start it again.

**1. Install the CLI and the web app.** On macOS or Linux, this puts both in `~/.align-app`:

```sh
curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash
```

Or on macOS, get the CLI from Homebrew, then only the web app:

```sh
brew install liminalworksinc/tap/align
curl -fsSL https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh | bash -s -- --app-only
```

If you already installed the CLI [above](#try-it-on-your-own-sessions-first), run only the line with `--app-only`: it adds the web app. If your shell cannot find `align` after the curl install, add `~/.local/bin` to your `PATH`: the installer prints the line to add.

**2. Start the web app.** The first time, this also installs its packages and, after 0.5.0, builds it. Then it opens your sign-in link.

```sh
cd ~/.align-app
npm run quickstart
```

On first start, Align serves the interactive public preview at `/` (zero login required), creates a **Local owner** account (`owner@align.localhost`), and prints a one-time sign-in link in your terminal (also saved to `data/v2/sign-in.txt`). Open it, press **Sign in**, then **Create the Northstar sample**: the next steps use it. Leave the app running. Next time, start it from any folder with `align start`.

**3. Connect your coding agents, in a second terminal.**

```sh
align login --server http://127.0.0.1:3100
align install
```

`align login` links to a page where you approve this computer; on a Mac the page opens by itself. `align install` adds Align to the coding apps on this computer: Claude Code, Codex, Antigravity, Cursor and Gemini CLI.

**4. Share a folder's new sessions toward a goal.** Only shared sessions get plan updates, holds, and stops. The names here are from the sample workspace; use your own.

```sh
cd ~/your-project
align goals
align share --dir --workspace "Northstar (sample)" --goal "Pass the security review"
```

`align goals` lists the goals you can choose. `align share` prints what will be sent, then asks whether to share the folder: answer `y`. After 0.5.0 it also asks, separately, whether to record commits. To share it without the questions, for example in a script, use this instead:

```sh
align share --dir --workspace "Northstar (sample)" --goal "Pass the security review" --yes
```

Now start a new Claude Code or Codex session in that folder or, after 0.5.0, in a git worktree of its repository: it opens with the goal, its measures and its limits. In Codex, first open `/hooks` and trust the Align hooks. To share only the session you are in, type `::align share` in it. `align unshare --dir` removes the folder rule.

**5. Change the plan while the agent works.** Leave that session open and type one message in it. In the browser, open **Northstar (sample)**, where a change to "Pass the security review" waits for you. Press **Review**, **Approve and launch**, **Review this decision**, then **Confirm: Approve and launch**. Back in the session, type anything, for example "What changed in my goal?" Align adds this to your message, and the agent can answer from it:

```text
[Align] Goal "Pass the security review" is now v2 (active). Added measure: "Pen test window booked" (target: end of April). The rest of the goal is unchanged. No added authority.
```

In 0.5.0 the line lists all of the goal's measures, and it may come only with your second message: the first one starts fetching the change.

That is the point of Align: people approve a change, and the agents already working on it get it with their next message.

To see every agent on this computer and what it needs from you, run `align open` (after 0.5.0): it opens **Mission Control** in your browser and starts Align's background service if it is not running. If it did, leave out `align supervise up` in step 5.

**Optional: turn on reviews, sandboxed edits, and teammate requests.**

```sh
align on --provider anthropic
align supervise install
align supervise up
```

The provider can also be `openai` (the default), or `openai-compatible` with `--base-url` and `--model`. On Linux, add `--allow-software-key`. `align supervise install` gives your coding apps the review tools: start a new session after it. `align supervise up` runs the service that those reviews and the inbox use: leave it running. Stop it with Ctrl+C or, after 0.5.0, with `align supervise stop` from any terminal.

### With your team

The steps above run Align on one computer, and nobody else can open its links. Today there are two ways to work with other people:

- **A workspace on the hosted sandbox**, at `https://align-pg-draft.fly.dev`. You need an invite from someone who has a workspace there, or a creation code: [ask for one](https://align-pg-draft.fly.dev/app/request-access), and a person answers.
- **Your own server.** [docs/HOSTING.md](docs/HOSTING.md) has the container image, the settings and the backups.

On either, each person pairs their own computer with `align login --server <address>`. To work toward the same goal, both need to be in the team the goal is for: see [Invite teammates](docs/user/getting-started.md#invite-teammates).

For the full walkthrough (passkeys, inviting teammates, MCP setup, and daily usage), see [docs/user/getting-started.md](docs/user/getting-started.md). For environment variables, retention, team budgets, tests, and self-hosting (`HOSTED=1`), see [docs/OPERATIONS.md](docs/OPERATIONS.md).

## How It Works

```mermaid
flowchart LR
    Team["Your team"] -- "propose and approve" --> Goals["Versioned goals"]
    Goals -- "launch, hold, stop" --> CLI["align CLI and hooks<br/>on each computer"]
    CLI <--> Agents["Claude Code, Codex, Cursor,<br/>Gemini CLI, Antigravity"]
    Goals -. "read-only MCP" .-> Apps["Other AI apps"]
```

1. **People decide.** Any teammate except a viewer can propose a change to someone else's goal. Only the goal's approvers can accept it. **Approving is not launching:** shared sessions stay on the current version until an approver launches the new one. The owner of a goal can also save a new version directly, without a proposal, and its sessions get it as they do a launched one.
2. **Local hooks deliver.** Hooks read only local files, never the network, and have a 300 ms deadline. A separate process fetches updates. After 0.5.0, a prompt in a shared session waits up to 1.5 seconds for the newest plan, and so does a tool call when the last look was more than 15 seconds ago. A hold blocks every tool call until it is released. A stop blocks every one except reading and searching files, which only Codex blocks too, until the session is resumed. An agent in the middle of its work is blocked within about 15 seconds, so a few tool calls can still run before that.
3. **You approve what leaves your computer.** Reviews, sandboxed edits, and teammate requests need your confirmation with Touch ID on macOS or a local key on Linux and SSH. You can save permissions for people and repositories you trust.

**Your prompts and model traffic do not go through Align's server.** Prompts, replies and code reach it only when you send them yourself, in a review or request to a teammate or in an excerpt you pick. Sessions stay private until you share one, and sharing sends only metadata by default. Next.js, the web app's framework, sends usage reports to its maker unless they are turned off: versions after 0.5.0 turn them off, and in 0.5.0 and earlier you set `NEXT_TELEMETRY_DISABLED=1`. See the [security overview](docs/trust/security-overview.md) and [privacy policy](docs/trust/privacy-policy.md).

## What Align does not do yet

- **It does not check the work.** Align records which goals were delivered and read, not whether the agent met them. Evidence links are labelled by who added them and are not verified.
- **It can only update or stop sessions you share through the `align` CLI.** An AI app connected only over MCP can read goals, but Align cannot stop it or tell which version it acted on.
- **A crashed hook may block nothing.** If Align's hook itself crashes, most coding apps let that tool call run, even during a hold or stop; Cursor is set to block it.
- **Coverage differs by agent.** For example, Codex's hosted `WebSearch` bypasses the hook. Cursor shows no requests from teammates, and its token use cannot be metered locally. See [what works in each app and how it was tested](packages/align-agent/README.md#coding-apps).
- **Goal limits and block rules are not a security boundary.** A goal's limits reach the agent as context and block nothing. The local block rules you can add read the command the agent wrote and, after 0.5.0, the scripts, aliases and git hooks they find in it. What another program then does, they cannot see. For a branch that must not be pushed to, use branch protection on your git host.
- **Goal decision records are not cryptographically signed.** They live in Align's database. This is separate from the local signatures used to approve transfers.
- **No outside team has independently evaluated it yet.** See the [roadmap](docs/roadmap/README.md).

## CLI at a glance

<details>
<summary>Common commands</summary>

| Command | What it does |
| --- | --- |
| `align status` | One read-only summary: the workspaces this computer is paired with, hooks, reviews, teammate requests and the local service (`--json` supported) |
| `align doctor` | Check the local state stores, each coding app's hooks and the approval key, and the connection with `--online` (`--fix` tightens file permissions and clears what a stopped service left behind) |
| `align audit` | Read your own Claude Code and Codex sessions of the last 30 days on this machine and print what your agents used, what you keep repeating and where you may have corrected them, with one thing to try (`--days <n>`, `--last <n>`, `--show-text`, `--json`). `--since <date>` compares the days before and after a change you made. `--spend` shows the folders and models. Nothing is sent or written |
| `align on` | Set up approvals (Touch ID on a Mac, a local key on Linux and over SSH), the model provider with your own API key (Anthropic, OpenAI or a local one), the sandbox for edits, and teammate requests |
| `align ask <email> [--files <path> --files <path>...] "<summary>"` | Create a handoff link for a teammate: a review by default, or `--change` or `--message`. Give each file its own `--files`. You approve each one in the Align window first |
| `align sent` | List the reviews, edits and teammate requests sent off your computer (`align sent --show <sha256>` prints exact bytes; `align sent --share-card` prints a zero-code Markdown PR safety receipt). Data from shared sessions is not in this list: `align sessions` shows which are shared |
| `align undo` | Reverse the most recent sandbox edit applied in the current repository |
| `align inbox` | View incoming and outgoing teammate code reviews and edit requests (mirrors `/app/inbox`) |
| `align approve [<id>]` | Answer a teammate request (`ho_...`), or, after 0.5.0, sign an approval a coding app is waiting for on Linux or over SSH (`ap_...`) in your own terminal; without an id, list the ones waiting (see also `align decline`, `align withdraw`) |
| `align drafts <person> on` | Land a teammate's incoming edit requests on a new draft branch without touching your working files |
| `align permissions` | List or revoke saved permissions for a repository or teammate |
| `align limit <dollars>` | Set how much the reviews and edits Align runs with your API key may cost per day, in USD |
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
