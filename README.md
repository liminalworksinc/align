<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/align-banner-light.png">
    <img src="docs/assets/align-banner-dark.png" alt="Align: Keep every coding agent on the approved plan" width="100%">
  </picture>
</p>

<h1 align="center">Align</h1>

<p align="center">
  <strong>Keep every coding agent on the approved plan.</strong><br>
  Inspect agent work, coordinate it against approved goals, and choose when to enable human-authorized controls. Keep your existing coding tools.
</p>

<p align="center">
  <a href="https://github.com/liminalworksinc/align/actions/workflows/app-tests.yml"><img src="https://img.shields.io/github/actions/workflow/status/liminalworksinc/align/app-tests.yml?branch=main&style=flat-square&label=CI" alt="CI status"></a>
  <a href="https://github.com/liminalworksinc/align/stargazers"><img src="https://img.shields.io/github/stars/liminalworksinc/align?style=flat-square&logo=github" alt="GitHub stars"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-green?style=flat-square" alt="License: MIT"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/Node.js-%3E%3D24-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js 24+"></a>
  <a href="packages/align-agent/README.md"><img src="https://img.shields.io/badge/Coding%20Harnesses-6%20Adapters-111827?style=flat-square" alt="Adapters for Claude Code, Codex, Antigravity, Cursor, Gemini CLI, and OpenCode; capabilities vary"></a>
  <a href="docs/MCP.md"><img src="https://img.shields.io/badge/Protocol-MCP%20%2B%20OAuth-2563EB?style=flat-square" alt="Protocol: MCP + OAuth"></a>
  <a href="docs/OPERATIONS.md"><img src="https://img.shields.io/badge/Local--First-SQLite%20%2B%20Touch%20ID%20%2F%20Ed25519%20TTY-0F766E?style=flat-square" alt="Local-First: SQLite + macOS Touch ID and Linux/SSH Ed25519 TTY"></a>
</p>

<p align="center">
  <sub><b>English</b> · <a href="docs/i18n/README.zh-CN.md">简体中文</a> · <a href="docs/i18n/README.zh-TW.md">繁體中文</a> · <a href="docs/i18n/README.ja.md">日本語</a> · <a href="docs/i18n/README.ko.md">한국어</a> · <a href="docs/i18n/README.es.md">Español</a> · <a href="docs/i18n/README.pt-BR.md">Português (Brasil)</a> · <a href="docs/i18n/README.fr.md">Français</a> · <a href="docs/i18n/README.de.md">Deutsch</a> · <a href="docs/i18n/README.ru.md">Русский</a> · <a href="docs/i18n/README.hi.md">हिन्दी</a> · <a href="docs/i18n/README.tr.md">Türkçe</a> · <a href="docs/i18n/README.vi.md">Tiếng Việt</a> · <a href="docs/i18n/README.id.md">Bahasa Indonesia</a></sub>
</p>

<p align="center">
  <a href="#start-with-your-workflow">Start Here</a> · <a href="#see-it-in-action">See It in Action</a> · <a href="#quick-start">Quick Start</a> · <a href="#how-it-works">How It Works</a> · <a href="#why-align">Why Align</a> · <a href="packages/align-agent/README.md">CLI &amp; Commands</a> · <a href="docs/MCP.md">MCP</a> · <a href="docs/OPERATIONS.md">Operations &amp; Self-Hosting</a> · <a href="SECURITY.md">Security &amp; Trust</a>
</p>

---

## Start with your workflow

Already running your own agent harness, rules, or memory? You do not need to replace them to evaluate Align. Start with a small synthetic workflow, inspect the evidence, and decide whether the additional visibility is useful before enabling coordination or control.

| Start here | What you can evaluate | Next step |
| --- | --- | --- |
| **Observe** | Local execution briefs, tool-event history, instruction changes, collisions and spend estimates, within adapter coverage | [Evaluate an existing harness](docs/user/evaluate-existing-harness.md) |
| **Coordinate** | Versioned goals, proposal decisions, launch receipts, team visibility and explicit sharing | [Run the local web app](#quick-start) |
| **Control (optional)** | Supported goal holds, steering, guardrails, approved reviews and sandboxed edits | [CLI and approval setup](packages/align-agent/README.md) |

**Source versus release.** This README describes the source tree you are viewing. The [published CLI releases](https://github.com/liminalworksinc/align/releases) are immutable snapshots; an installed CLI can lag behind `main` even if the version string is unchanged. Check the release commit and use documentation for that revision. Localized READMEs summarize the same adoption paths and boundaries; use the English guide and revision-matched source for the complete reference. No independent external evaluation has been completed yet.

## See it in action

**33-second walkthrough (interactive Northstar control loop, Teammate Inbox, harness setup, `align doctor`, and `align sent --share-card`):**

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
| **Agent drift** | Plan changes sit in Slack or Notion while running sessions keep building the old spec. | Versioned goals, explicit approval sets, goal-read and delivery records, and replan, hold or stop directives on supported hook paths. |
| **YOLO edits & reviews** | One-off shell runs mutate your working tree with no audit trail or rollback. | Multi-provider BYOK reviews (Anthropic, OpenAI, or local OpenAI-compatible endpoints), patch-worktree edits or opt-in sealed-container execution, local approval or applicable saved permissions, transfer receipts (`align sent --share-card <sha256>`), and supported undo. |
| **Invisible spend** | No visibility into which goals burn tokens or when a team crosses its monthly budget. | Local transcript metering at list price (with honest unmetered labels where a harness is cloud-opaque), goal-level agent-time target shares, and monthly team budgets with 80% / 100% notices. |
| **Slack copy-paste reviews** | Teammates trade patches over chat and step on each other's working files. | Multiplayer **Teammate Inbox** (`/app/inbox`) and zero-bytes-at-rest `/app/h/<token>` handoff invite links to approve once, save permissions, or land incoming edits onto a new draft branch (`align drafts`). |

---

## Capabilities in this repository

The following describes implemented paths in this source tree, not a promise that every capability is in a particular binary or hosted deployment. Some require explicit setup and differ by harness.

<table>
  <tr>
    <td><b>Versioned goals &amp; proposals</b></td>
    <td>Define company and team goals with clear owners, measures, and limits (<code>must</code>, <code>must not</code>, <code>out of scope</code>). Eligible members can propose changes on <b>Goal proposals</b> (<code>/app/w/&lt;ws&gt;/requests</code>), only the approval set decides (HTTP 403 for everyone else), and <b>approving is not launching</b>: connected sessions stay on the current version until an approver launches the update.</td>
  </tr>
  <tr>
    <td><b>Hooks and adapters for six coding harnesses</b></td>
    <td>Pair your computer with the zero-dependency <code>align</code> CLI to connect <b>Claude Code</b>, <b>OpenAI Codex</b>, <b>Antigravity</b>, <b>Cursor</b>, and <b>Gemini CLI</b> (plus OpenCode). Hooks use a bounded local path and can trigger a background sync. Depending on the adapter, they meter local usage and deliver goal changes, requests, stops or holds at supported hook events. See the <a href="packages/align-agent/HARNESS_FACTS.md">harness facts</a> for coverage, enforcement and metering limits.</td>
  </tr>
  <tr>
    <td><b>Local supervision (optional)</b></td>
    <td>Use <code>align supervise</code> to inspect execution briefs, recorded activity, instruction snapshots, spend and attention items. It can read supported local transcripts and maintain a separate local ledger. Some tools can change local project assignments; this is not a strictly read-only environment. Active supervision features are opt-in. See the <a href="docs/user/evaluate-existing-harness.md">evaluation guide</a>.</td>
  </tr>
  <tr>
    <td><b>Multi-provider BYOK, patch worktrees &amp; cross-OS approval</b></td>
    <td>Run <code>align on</code> with <b>Anthropic</b>, <b>OpenAI</b>, or <b>local / OpenAI-compatible</b> BYOK endpoints using direct provider connections (or a configured local endpoint). Tier 1 (<code>patch_worktree</code>) supports patch-only draft-branch edits without Docker; Tier 2 sealed-container execution is opt-in (<code>align sandbox setup</code>). Supported transfers use local approval or an applicable saved permission. Local approval uses <b>macOS Touch ID</b> (Secure Enclave P-256) or an explicitly enabled Linux/SSH <b>Ed25519 TTY software key</b>; <b>WebAuthn passkeys</b> are for browser sign-in. Inspect recorded receipts with <code>align sent</code>, export Markdown cards with <code>align sent --share-card</code>, configure spend limits with <code>align limit</code>, and reverse supported applied changes with <code>align undo</code>.</td>
  </tr>
  <tr>
    <td><b>Multiplayer Teammate Inbox &amp; <code>/app/h/&lt;token&gt;</code> handoffs</b></td>
    <td>Send and receive code reviews and edit requests across teammates with <code>align ask</code>, <code>/app/inbox</code>, or <code>align inbox</code>. Share zero-bytes-at-rest <code>/app/h/&lt;token&gt;</code> handoff invite links with teammates who are not yet in your workspace (no source payload uploaded by the invite alone; recipient, redacted summary and payload metadata go to the workspace server), approve once, save a repo/teammate permission, decline, or land incoming edits onto a fresh draft branch (<code>align drafts</code>) without touching your working tree.</td>
  </tr>
  <tr>
    <td><b>Agent-time allocation &amp; team budgets</b></td>
    <td>Attach versioned target shares of agent time to goals, track trailing 7-day and 6-week actuals on Spend, and optionally steer new sessions away from over-target goals (<a href="docs/ALLOCATION_EXPERIMENT.md">details</a>). Set monthly UTC team budgets, allowances, CSV exports, and non-blocking 80% / 100% notices.</td>
  </tr>
  <tr>
    <td><b>OAuth MCP goal reads and opt-in evidence</b></td>
    <td>Connect AI apps over OAuth to <code>/api/mcp</code> to read goals, limits, proposals, decision records, directives, team asks, and briefs acting as the connected user. No MCP tool can create, edit, or approve goals; opt-in <code>changes:evidence</code> attaches labelled evidence links (<a href="docs/MCP.md">setup</a>).</td>
  </tr>
  <tr>
    <td><b>Local-first &amp; built-in trust pages</b></td>
    <td>Runs locally on <code>127.0.0.1:3100</code> with a local workspace SQLite database without an external account (optional integrations have their own dependencies and settings), or self-hosted in hosted mode (<code>HOSTED=1</code>) with Turnstile, passkeys, Google/GitHub OAuth, email codes, automated retention, and live <code>/privacy</code> and <code>/trust</code> pages built from <code>docs/trust/</code>.</td>
  </tr>
</table>

---

## How It Works

```mermaid
flowchart LR
    People["Team and Approvers (/app)"] --> Proposals["Versioned Goals and Proposals"]
    People --> Inbox["Teammate Inbox (/app/inbox & /app/h/token)"]
    Proposals -- "Launch / hold / stop" --> CLI["align CLI and Hooks (Local SQLite)"]
    Proposals -- "OAuth reads / opt-in evidence" --> MCP["/api/mcp (MCP Server)"]
    Inbox <--> CLI
    CLI <--> Agents["Supported coding harnesses"]
    CLI -- "Touch ID / Ed25519 TTY" --> Sandbox["BYOK Reviews & Zero-Docker / Container Sandbox"]
    MCP -. "Goals, limits, briefs" .-> Agents
```

1. **People decide in the web app.** Goals carry immutable versions, measures, limits, and target shares. Approvers decide proposals and choose when to launch them to running sessions.
2. **Local hooks keep supported sessions in sync.** Hooks use local state and can trigger a background `align sync`. Delivery and enforcement depend on the installed adapter and tool event; a receipt is not proof that an agent followed the plan.
3. **Optional local controls add explicit authorization.** Supported reviews, patch edits and handoffs use local approval or applicable saved permissions. Inspect transfer receipts with `align sent`; review the assurance level and sandbox tier before use. WebAuthn passkeys sign users into the browser, not into an approval key's assurance level.

---

## Quick Start

Requires **Node.js 24 or later**. Choose one path; Homebrew and the CLI-only installer do not clone or start the web app. Initial dependency installation and builds can take time.

### A. Full local app and source-built CLI (macOS / Linux)

Review the installer before running it. The full installer clones the repository to `~/.align-app` by default and builds the CLI from that checkout. It does not install harness hooks until you explicitly request them.

```sh
curl -fsSLo align-install.sh https://raw.githubusercontent.com/liminalworksinc/align/main/scripts/install.sh
less align-install.sh
bash align-install.sh --dry-run
bash align-install.sh
```

For repeatable evaluation, review and check out a specific commit instead of relying on a moving `main`; see the [source-build instructions](docs/user/evaluate-existing-harness.md#build-from-a-reviewed-revision). Follow any PATH instructions printed by the installer.

```sh
cd ~/.align-app
npm run quickstart    # installs missing dependencies, starts Align and opens sign-in
```

The app binds to `127.0.0.1:3100` by default. On first start, it serves the public preview, creates a local owner and prints a one-time sign-in link (also saved to `data/v2/sign-in.txt` under the default data directory). Open it and try the built-in Northstar sample workspace before connecting real agents. Keep sign-in codes private.

### B. CLI only (existing server or local supervision)

Choose **one** CLI-only method.

```sh
# macOS: published CLI and optional macOS approval helper
brew install liminalworksinc/tap/align
```

Or use the reviewed installer from path A (macOS / Linux):

```sh
bash align-install.sh --cli-only --dry-run
bash align-install.sh --cli-only
```

After either installation, inspect the installed build and state:

```sh
align --version
align doctor
```

`align doctor` can report missing optional setup on a new account. The installer verifies the release checksums it pins; inspect [release metadata](https://github.com/liminalworksinc/align/releases) and verify build provenance when appropriate. These installs do not create `~/.align-app`; use path A or an existing compatible server for workspace features.

### Connect one harness when ready

For a local workspace server you started in path A, pair explicitly. The bare login command may select a hosted server or a previously saved server. Review the hook changes before installing them; choose only the adapters you intend to evaluate.

```sh
align login --server http://127.0.0.1:3100
# Example: preview and install Claude Code hooks only
align install --claude --dry-run
align install --claude
```

Use `--codex`, `--antigravity`, `--cursor`, `--gemini` or `--opencode` as appropriate; check `align install --help` for your installed revision. Use a disposable account/environment first if you have existing hooks, live sessions or sensitive transcripts. Restart the selected harness if required, and follow any native hook-trust prompt.

**Already have a harness?** The [existing-harness guide](docs/user/evaluate-existing-harness.md) explains local supervision, review-only first steps, a synthetic acceptance fixture and cleanup. Workspace pairing is not a prerequisite for local supervision.

### Optional: approvals, reviews and sandboxed edits

Only when you want the additional active features, review the CLI documentation and run `align on`. It configures local approval, a BYOK provider and supported review/edit workflows; Linux/SSH software-key approval requires explicit opt-in in current source. Do not enable it merely to inspect a brief.

See [getting started](docs/user/getting-started.md), [operations](docs/OPERATIONS.md) and [security](SECURITY.md) for complete setup, hosting, sharing and trust boundaries.

---

## CLI at a glance

Top-level commands for local coordination, privacy, budgets, and teammate workflows (run `align advanced` for lower-level commands; the `align v3 <subcommand>` prefix remains available as a compatibility alias):

| Command | What it does |
| --- | --- |
| `align status` | Unified read-only summary across paired workspaces, active hooks, reviews, Teammate Inbox, and local service (`--json` supported) |
| `align doctor` | Inspect local state and hooks; `--fix` and `--online` are explicit additional actions |
| `align supervise brief --window 7d` | Read a seven-day local execution brief from the running supervision service |
| `align supervise retention status` | Inspect local raw-event retention and coverage |
| `align on` | Configure cross-OS approval (macOS Touch ID or Linux/SSH Ed25519 TTY), BYOK provider (Anthropic / OpenAI / local), zero-Docker or sealed-container sandbox, and Teammate Inbox |
| `align ask <email> [--cwd <dir>] [--files <path>] <summary>` | Create a redacted review or `--change` handoff invite; choose attachments with `--files` and the repository with `--cwd` |
| `align sent` | Inspect recorded review and coordination transfer receipts (`align sent --show <sha256>` prints recorded bytes; `align sent --share-card <sha256>` prints a zero-code Markdown PR receipt) |
| `align undo` | Reverse the most recent supported applied sandbox change in the current repository |
| `align inbox` | View incoming and outgoing teammate code reviews and edit requests (mirrors `/app/inbox`) |
| `align approve <id>` | Approve a teammate request or pending headless TTY challenge (see also `align decline`, `align withdraw`) |
| `align drafts <person> on` | Land a teammate's incoming edit requests on a new draft branch without touching your working files |
| `align permissions` | List or revoke saved permissions for a repository or teammate |
| `align limit <dollars>` | Set your daily spending limit in USD |
| `align budget` | Inspect your folder's UTC monthly team budget (`align budget request` files a request for approval) |
| `align data-sharing` | Review and control what metadata, `--signals`, derived findings, or excerpts can leave your machine |

See [packages/align-agent/README.md](packages/align-agent/README.md) for the complete CLI reference, inline `::align` session commands, and optional local supervision (`align supervise`).

---

## Built for trust, not hype

**Separate local collection from sharing.** Workspace sharing sends metadata by default; repo-relative paths and labels require `--signals`, derived limit findings are opt-in and shared only to a local server, and deliberate excerpts require separate confirmation. Original transcripts stay in their source files, but the optional supervision service can read them and record prompts, tool arguments, results and derived evidence in its own local ledger (`~/.align-local` by default). That ledger has separate retention; uninstalling hooks does not erase it. Review [local supervision and retention](docs/user/evaluate-existing-harness.md#data-and-cleanup) before connecting a real harness.

**Network and approval boundaries.** The workspace server does not proxy model calls. BYOK reviews use the selected provider directly; optional local provider proxy/OTLP ingress and decision-model calls have distinct configuration and data flows. Teammate handoffs and excerpts have separate consent, recipient and retention rules. Inspect the [security overview](docs/trust/security-overview.md) and [privacy policy](docs/trust/privacy-policy.md); do not treat a local install or a transfer receipt as a security certification.

**What Align does not do yet:**

- **It does not automatically diagnose every recurring correction or verify architectural reasoning.** Local execution briefs and deterministic attention signals are available in source; the historical-run audit and generalized recommendation workflow are experimental, not a released guarantee.

- **It does not verify evidence or outcomes.** Evidence links are labelled by who added them (`self-reported` or `agent-reported`) and never checked. Align records goal reads and delivery receipts, not whether an agent's work met the goal.
- **Coverage and enforcement depend on the connected adapter.** Goal updates and holds require compatible installed hooks; a crashed hook, a tool that bypasses hooks, and a cloud-opaque session can limit what Align observes or enforces. An app connected only through the workspace MCP endpoint can read authorized goals, not be stopped by Align. See [harness facts](packages/align-agent/HARNESS_FACTS.md).
- **It does not know which goal version an MCP app acted on.** Home and Apps show when an app last connected and when it last read goals, not how it used them.
- **Goal decision records are not cryptographically signed.** Workspace decision records live in Align's database without external signatures (separate from local macOS Touch ID hardware and Linux/SSH Ed25519 software-key approval signatures used for transfers and Teammate Inbox approvals, and WebAuthn passkeys used for browser sign-in, which are never conflated in the UI or receipts).
- **No outside team has completed an independent evaluation yet.** Align is preparing for Phase A external pilot teams (see [docs/HOSTING.md](docs/HOSTING.md) and [docs/roadmap/active-work.md](docs/roadmap/active-work.md)).

---

## Documentation & Architecture

| Topic | Reference |
| --- | --- |
| Walkthrough & daily workflow | [Getting Started](docs/user/getting-started.md) · [Existing-harness evaluation](docs/user/evaluate-existing-harness.md) · [Project Guide](docs/README.md) |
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
  Built at Liminal by <strong>Shruti Rajagopal Nejad</strong> and <strong>Sean Nejad</strong>.
</p>
