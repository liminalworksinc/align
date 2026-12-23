# `@liminal/align-agent`

[Align README](../../README.md) · [README translations](../../docs/i18n/) · [Getting started](../../docs/user/getting-started.md) · [Operations](../../docs/OPERATIONS.md) · [Wire contract](../../docs/v2/WIRE.md) · [Harness facts](HARNESS_FACTS.md)

The local CLI and coding-app integration for Align: the `align` CLI, hooks for Claude Code, Codex, Antigravity, Cursor and Gemini CLI, a local plugin for OpenCode ([what works in each app](#coding-apps)), local transcript metering, multi-provider BYOK reviews (Anthropic, OpenAI, or local OpenAI-compatible endpoints), zero-Docker (`patch_worktree`) and sealed-container undoable sandbox edits with macOS Touch ID or Linux/SSH Ed25519 TTY approval, teammate requests (`/app/inbox` and `/app/h/<token>`), and the optional Align background service.

This page describes the development version on `main`, where `align --version` prints `0.5.1-dev`. Homebrew and the install script give you the latest release, `0.5.0`. Commands and behavior that release does not have are marked "after 0.5.0". It has [a page of its own](https://github.com/liminalworksinc/align/blob/agent-v0.5.0/packages/align-agent/README.md).

- **Zero runtime dependencies** (Node.js 24+: `node:sqlite`, `node:crypto`, `fetch`).
- **No daemon required for workspace sync:** hooks read only local files and start short background steps that exit: a full `align sync` at most every 10 to 30 seconds and, after 0.5.0, in shared sessions, one more when the agent was told a new version and a small read of the plan in force and any holds, before a prompt and every few seconds while the agent works. The optional Align background service (`align supervise`) runs in the foreground or as an opt-in background user service.
- **Local-first privacy:** your coding apps talk to their model providers directly, never through Align's server. Sessions stay private until you share one, and only shared sessions ever reach the server.

**Contents:** [Quick start & install](#install) · [Coding apps](#coding-apps) · [For administrators](#for-administrators) · [Isolated reviews & teammate requests](#isolated-code-reviews-sandbox-edits-and-teammate-requests) · [Commands](#commands) · [How updates reach a session](#how-updates-reach-a-session) · [Local supervision](#align-background-service-local-supervision) · [Session analysis & sharing](#session-analysis) · [Team budgets](#team-budgets) · [State & privacy rules](#privacy-rules-in-code) · [Development](#development)

---

## Install

Requires **Node.js 24 or later**.

### From a local checkout

```sh
cd packages/align-agent
npm ci && npm run build
node dist/cli.js install
node dist/cli.js login --dev
```

`--dev` pairs with a server on this computer, at `http://127.0.0.1:3100`.

### From a published release tarball

Once release `agent-v<version>` is published (and `AGENT_RELEASE` in `lib/paste-lines.ts` names it, which is what makes the Apps tab show it), install the checksum-verified tarball into `~/.local` without `sudo` (a plain `npm install -g` fails with `EACCES` where Node's global folder belongs to root):

```sh
curl -fsSLO https://github.com/liminalworksinc/align/releases/download/agent-v<version>/liminal-align-agent-<version>.tgz \
  && echo '<sha256>  liminal-align-agent-<version>.tgz' | shasum -a 256 -c \
  && npm install --global --prefix "$HOME/.local" ./liminal-align-agent-<version>.tgz \
  && "$HOME/.local/bin/align" install \
  && "$HOME/.local/bin/align" login
```

### Pairing (`align login`)

- `align login` prints a link to Align's device page (and opens it on macOS): check that the code there is the one in your terminal, tick the workspaces, press **Approve**, and keep the terminal open until it says `Signed in as` you.
- Run `align` later as `~/.local/bin/align` or add `~/.local/bin` to your `PATH`. Hooks do not need it on `PATH`; they run the copy in `~/.align/bin/current`.
- Server selection: defaults to the hosted server (`https://align-pg-draft.fly.dev`) unless told otherwise. Pass `--server <url>`, pass `--dev` (or `ALIGN_DEV=1`) for `127.0.0.1:3100`, or set `ALIGN_SERVER=<url>` to override both. A server saved by an earlier login is kept.

<details>
<summary>Publishing a release (founder only)</summary>

1. Once, in repository settings, enable **immutable releases** (Settings -> General -> Releases -> "Enable release immutability"), so a published release's assets and tag cannot be changed or replaced afterwards.
2. In one PR, set the number to release, such as `0.6.0`, in `package.json`, `package-lock.json` (twice) and `src/version.ts`. Between releases they hold a development version, such as `0.5.1-dev`, and **agent-release** refuses to build one.
3. In Actions, run **agent-release** on `main`. It stops unless **app-tests** has already passed on that exact commit, so wait for main's run to finish. It then typechecks, tests, runs `npm pack`, attests build provenance, and uploads the tarball, the Touch ID helper, their checksums and the filled-in Homebrew formula as an artifact (creating no tag or release).
4. Download and verify the artifact (must be attested from this workflow on `main`):
   ```sh
   gh attestation verify liminal-align-agent-<version>.tgz --repo liminalworksinc/align \
     --signer-workflow liminalworksinc/align/.github/workflows/agent-release.yml --source-ref refs/heads/main
   shasum -a 256 -c liminal-align-agent-<version>.tgz.sha256
   ```
5. Create release `agent-v<version>` from that commit with every file of the bundle the summary lists as its assets, then publish it.
6. In one PR, set every pin that names a release. The run's summary prints each value:
   - `AGENT_RELEASE` in `lib/paste-lines.ts` (`{ version, sha256 }`) and the build commit in its comment: the line the Apps tab shows.
   - `PINNED_RELEASE_VERSION`, `PINNED_TARBALL_SHA256` and `PINNED_HELPER_SHA256` in `scripts/install.sh`: the prebuilt `align` command and its Touch ID helper, which the default install and `--cli-only` download.
   - `PINNED_RELEASE_COMMIT` in `scripts/install.sh`: the commit the tag points at. The default install checks out that tag and refuses any other commit.
   - `PUBLISHED`, `PUBLISHED_COMMANDS`, `NEWER_FORMS` and `NEWER_WORDS` (both empty again) in `scripts/test-paste-lines.mjs`.
   - The next development version (`0.6.1-dev` after `0.6.0`) in the three files of step 2, and the "after 0.5.0" marks on this page and in the main README: the release has those now.
   - The Homebrew tap: replace its `Formula/align.rb` with the `align.rb` from the run's artifact.

   `scripts/test-install.sh` fails when `lib/paste-lines.ts` and `scripts/install.sh` disagree. Until the PR merges, people keep getting the previous release. The new release's own checkout still names the previous CLI version on its Apps tab, because the pins are set after the tag.

</details>

---

## Coding apps

What works in each app after `align install`:

| App | Gets the plan | Stop and hold | Rules on this computer | Cost | How it was tested |
| --- | --- | --- | --- | --- | --- |
| Claude Code | At its start, the next prompt or the next tool call | Block the next tool call | Yes | From its logs | Run with the real app |
| Codex | At its start, the next prompt or the next tool call | Block the next tool call, except hosted tools such as web search | Yes, except hosted tools | From its logs | Run with the real app |
| Antigravity | At its start and before the next model call | Block the next tool call. In subagents too from app 2.38.0 or command line 1.5.22 | Yes | From its logs, without its subagents | Built from the vendor's documentation, not yet run with the real app |
| Cursor, now the Grok Build desktop app | At its start and after the next tool call | Block the next tool call | Yes | No. It keeps token counts on its servers | Built from the vendor's documentation, not yet run with the real app |
| Grok Build in the terminal (its command line) | No. Its hooks cannot give the agent text | Block the next tool call | Yes | No | Built from the vendor's documentation, not yet run with the real app |
| Gemini CLI | At its start and the next prompt | Block the next tool call | Yes | From its logs | Built from the vendor's documentation, not yet run with the real app |
| OpenCode 1.18.29 or later, or OpenCode 2 | No | No | Yes | From its plugin, on this computer only | Built from the vendor's documentation, not yet run with the real app |

- **OpenCode sessions cannot be shared yet.** A team's plan, hold or stop does not reach them. The plugin applies the rules you set on this computer and counts tokens while the background service runs.
- **Agents in a vendor's cloud are not covered.** Claude Code in the cloud, Codex cloud, and the cloud agents of Cursor and Grok Build do not run the hooks on your computer. No plan, hold or stop from Align reaches them, and Align does not count their cost.
- **Codex** skips Align's hooks until you open `/hooks` in Codex and trust them. `align doctor` says when that is still to do.
- **Grok Build in the terminal:** its page does not say whether it reads `~/.cursor/hooks.json` in your home folder, where Align writes its hooks. If it does not, no stop or hold reaches it. Nor does it say what it calls its tools in a hook, so a rule about files or commands could miss one. The web app shows a plan version there as on the computer, never as delivered.
- **Gemini CLI** needs a company licence or a paid API key since June 18, 2026. Google moved other accounts to Antigravity's command line.
- **After a stop** an agent can still use its app's own reading tools (in Codex there are none). A hold blocks those too.
- **Rules on this computer** need the background service with [`--guardrails`](#guardrails-steering-pause-and-wake).

### For administrators

Settings a company manages can stop Align's hooks on every computer. `align doctor` then names the setting and its file.

- **Claude Code** loads Align as a plugin from the person's skills folder (`align@skills-dir`). If you set `strictKnownMarketplaces`, add `{ "source": "skills-dir" }` to it, and keep that entry out of `blockedMarketplaces`. Leave `strictPluginOnlyCustomization` and `disableAllHooks` unset. With `allowManagedHooksOnly`, Claude Code's page says only managed hooks and plugins your managed settings turn on run, so add `"enabledPlugins": { "align@skills-dir": true }` there. We have not tried that on a managed computer.
- **Codex** runs no hook a person installed when `requirements.toml` has `allow_managed_hooks_only = true`, or `hooks = false` under `[features]`. `hooks = false` in `managed_config.toml` stops them too, and in the computer-wide `config.toml` unless the person or a trusted project sets it back. Align has no managed install for Codex.
- **Gemini CLI** runs no hook when the system settings file has `hooksConfig.enabled` set to false, or when `system-defaults.json` has it and nobody sets it back.

Doctor reads only settings files, and a project's own ones only for the folder you run it in. It does not see settings sent from an admin console, by device management or in the Windows registry. To check those, run `/status` in Claude Code and read **Setting sources**, or `/hooks` in Codex.

---

## Isolated code reviews, sandbox edits, and teammate requests

Turn on local coordination on macOS or Linux with `align on` to run multi-provider BYOK code reviews (Anthropic, OpenAI, or local OpenAI-compatible endpoints) or undoable sandbox edits (`patch_worktree` zero-Docker Tier 1 or sealed-container Tier 2) from your coding app, and to exchange reviews and edit requests through **Teammate requests** (`/app/inbox`, and `/app/h/<token>` links, each for one person):

| Command | What it does |
| --- | --- |
| `align on --provider anthropic` | Asks for that provider's API key, then sets up approvals, the sandbox and teammate requests. The provider can also be `openai` (the default), or `openai-compatible` with `--base-url` and `--model`. On Linux add `--allow-software-key`: without Touch ID, approvals are signed with a key kept in a file |
| `align supervise up` | Runs the background service that the reviews and the inbox use. Leave it running |
| `align status` | Shows identity, sync, hooks, limits and saved permissions |
| `align doctor` | Checks the local stores, each coding app's hooks and the approval key |
| `align ask <email> [--files <path> --files <path>...] "<summary>"` | Creates a handoff link (`/app/h/<token>`): a redacted review, or with `--change` or `--message` an edit request or a message |
| `align withdraw <id>` | Takes back a request or, after 0.5.0, a link nobody has answered yet |
| `align sent` | Lists the reviews, edits and teammate requests sent off your computer (also `align receipt`). Data from shared sessions is not in this list: see `align sessions` |
| `align sent --show <sha>` | Prints the exact bytes of one transfer |
| `align sent --share-card [sha256]` | Prints a Markdown receipt for a pull request, without any code in it |
| `align undo --cwd <dir>` | Reverses the newest sandbox edit applied in a repository. After 0.5.0, run it again to go back one more |
| `align permissions` | Lists saved permissions, after 0.5.0 also those given in the browser. `align permissions remove` or `align revoke` ends one |
| `align limit 25` | Sets the daily spending limit in USD |
| `align pause` | Stops new requests and running sandboxes at once |
| `align resume` | Allows new requests again, confirmed with Touch ID or your key |
| `align inbox` | Shows teammate reviews and edit requests, to answer with `align approve`, `align decline` or `align withdraw` |
| `align inbox <id>` | After 0.5.0: prints the text of one of them, in your own terminal |
| `align drafts <person> on` | Drafts a teammate's edit requests on a new `align/*` branch without touching your working files. After 0.5.0, from your last commit |
| `align off` | Ends all saved permissions and stops every sandbox. After 0.5.0, it also cancels open approvals |

Every transfer and action is confirmed locally via macOS Touch ID (Secure Enclave P-256) or Linux/SSH Ed25519 TTY software key (WebAuthn passkeys are used for browser sign-in) unless covered by a saved permission you created, runs inside an isolated zero-Docker `patch_worktree` or sealed container sandbox, and is logged locally. The older `align v3 <subcommand>` prefix remains available as a compatibility alias for all of these commands.

What a review or a change sends: known secret formats are removed on this computer. Check the exact text for others with `align sent --show <sha256>`. For a change, the model chooses which files it reads, in up to 20 requests, and it can read every file that was not left out. Naming paths limits edits only. Files that git ignores are left out, and so are files with one of the names Align knows for credentials: `.env`, `.npmrc`, `secrets.yaml`, `passwords.txt`, `config/database.yml`, shell histories and others. A file that holds credentials under another name is sent, with the known secret formats removed. A path you name that is left out is named in the answer, with the reason.

---

## Commands

### Local coordination and teammate requests

| Command | Description |
| --- | --- |
| `align on [--provider <openai\|anthropic\|openai-compatible>] [--base-url <url>] [--model <id>] [--key-file <path>] [--allow-software-key] [--skip-image] [--no-requests]` | Turn on macOS Touch ID or Linux/SSH Ed25519 TTY approval, BYOK provider, zero-Docker or sealed-container sandbox, and teammate requests. `--provider` defaults to `openai`; `--base-url` is for `openai-compatible`; Linux needs `--allow-software-key` |
| `align off [--forget-keys]` | End every saved permission and stop running sandboxes. After 0.5.0, also end those given in the browser and cancel open approvals |
| `align pause` / `align resume` | Immediately pause or resume new requests and sandboxes |
| `align ask <email> [--change \| --message] [--workspace <name\|id>] [--files <path> --files <path>...] [--cwd <dir>] [--hours <n>] "<summary>"` | Send a redacted review, edit request, or message to a person through a `/app/h/<token>` link. The person at the computer approves the exact text and files first. The Align server gets the summary with the link, and anyone who has the link can read it: for a message that is the whole text. The files stay on this computer until the link is accepted; the server then keeps them until the other computer collects them, 72 hours at most |
| `align sent [--since <hours>h\|<days>d] [--conversation <id>] [--json]` | List the reviews, edits and teammate requests sent off your computer (alias: `align receipt`). Shared-session data is not in this list: `align sessions` shows which sessions are shared |
| `align sent --show <sha256>` | Print the exact bytes of one transfer |
| `align sent --share-card [sha256]` | Print a zero-code Markdown PR safety receipt for a transfer |
| `align undo [--cwd <dir>]` | Reverse the newest sandbox edit applied in a repository. After 0.5.0, again to reverse the one before it |
| `align permissions` | List saved permissions, after 0.5.0 also those given in the browser (`align permissions remove` or `align revoke` to end one) |
| `align limit <dollars>` | Set the daily spending limit in USD |
| `align inbox [<id>] [--json]` | View teammate code reviews and edit requests (also on `/app/inbox`). After 0.5.0, with an id: print that request's text in your own terminal |
| `align approve [<id>]` | Answer a teammate request (`ho_...`). After 0.5.0, also sign an approval a coding app is waiting for on Linux or over SSH (`ap_...`) in your own terminal and, without an id, list the ones waiting |
| `align decline <id>` / `align withdraw <id>` | Decline a teammate request or a waiting approval, or withdraw a request or, after 0.5.0, a link you sent |
| `align drafts <name or email> on [--repo <folder>] \| off` | Draft a teammate's edit requests on a new `align/*` branch without touching working files. After 0.5.0, from your last commit, and `--repo` names the repository when you share more than one with that workspace |
| `align v3 <subcommand>` | Compatibility alias for the commands above |

### Pairing, sessions, and goal sharing

| Command | Description |
| --- | --- |
| `align login [--server <url> \| --dev] [--name <name>]` | Device flow with key-bound tokens; names your other paired computers |
| `align logout` | Revokes this computer, wipes tokens and device key, and stops shares (sessions stopped or held from the web stay blocked until re-shared and lifted; offline revokes complete on the next `align sync` or `align login`) |
| `align status` | Identity, last sync, hooks + hash, outbox, unpriced count (after 0.5.0, also the models without a price), and context characters added |
| `align sessions [--all] [--json]` | Local sessions, tokens, basis, and list-price estimate (offline) |
| `align goals [--workspace <name\|id>] [--refresh]` | Your workspaces' goals. Asks the server first; when it does not answer within a few seconds, shows the list saved on this computer and says so. `--refresh` waits for the server |
| `align share --dir [folder] --workspace W --goal G [--signals]` | Share every new session started in a folder and, after 0.5.0, in the git worktrees of its repository wherever they are (rule stays local) |
| `align share --dir <folder> --past <days> --workspace W --goal G [--signals] [--yes]` | Also share that folder's metered sessions from the last 1 to 14 days from their start |
| `align share <session\|--latest> [--cwd [dir]] --workspace W --goal <ref\|none> [--alias <name>] [--from start\|now] [--yes]` | Share a single session toward a goal |
| `align unshare --dir [folder]` / `align rules` | Remove a folder rule / list folder rules |
| `align stop-sharing <session>` | Keep future usage local |
| `align delete-history <session> [--yes]` | Server hard delete from any paired computer; totals change |
| `align bind <session> --goal <ref\|none>` | Rebind a session at the next prompt (root turn) |

### Team awareness, directives, allocation, and budgets

`align stamp` and `align data-sharing commits` came after 0.5.0.

| Command | Description |
| --- | --- |
| `align team [--cwd <dir>]` | Work in flight toward this folder's goal and related goals, plus asks of your teams (offline; alias `align pod`; open asks shown only in a terminal, never where an agent may read them) |
| `align asks [--workspace W] [--all] [--json]` | Asks of your teams and your own asks from cache (offline) |
| `align requests [--all] [--json] [--session <s>]` | Requests sent to your sessions and their answers (offline) |
| `align requests accept\|decline <id> [--session S]` | Answer a request; receipt goes to the sender |
| `align latch status` | Stops and goal holds issued from the web. A hold blocks every tool call. After a stop, an agent can still read and search files, except in Codex |
| `align allocation [--workspace W] [--week YYYY-MM-DD] [--refresh] [--json]` | Agent time per goal against its target, plus this machine's local-only unshared share |
| `align stamp <commit>` | Which goal version an agent had in context when it made a commit, from this computer's record (offline) |
| `align data-sharing commits [on\|off]` | Read the notice about recording commits, accept it or decline it, for one workspace (`--workspace <name>`). Until a person accepts, nothing about a commit is recorded or sent, not even when it was made. Confirming a share doesn't accept it: a person is asked separately afterwards, once per workspace. `::align commits` shows it in a session and `::align commits yes` then accepts it (in Claude Code; from Codex, use the terminal command). `off` always works; records already sent stay until 13 months after their session ends or until you delete its shared history |
| `align stamp pr [--base <branch>] [--title]` | One line about this branch's commits to paste into a pull request. Posts nothing; leaves out goal titles unless asked |
| `align steering status [--workspace W]` | Steering switch, lines shown this week, and lines waiting to report |
| `align measure device` | Show this computer's id, for a goal owner who sets a measure's reading to **Command on a machine** |
| `align measure allow <workspace-id> <goal-id> <measure-id> -- <executable> [args...]` | Let this computer run that exact command for the measure; `align measure revoke <workspace-id> <goal-id> <measure-id>` ends it |
| `align measure run <workspace-id> <goal-id> <measure-id>` | Run the allowed command once and send the number it prints as the measure's reading |
| `align budget [--team <name>] [--workspace <name\|id>]` | Show this UTC month's team budget, burn, forecast, and allowance left |
| `align budget request --amount <USD> --reason <text> [--goal <ref>] [--team <name>] [--session <ref> ...]` | File a monthly budget request that waits for a person in Align |

### Hooks, settings, sync, and diagnostics

| Command | Description |
| --- | --- |
| `align install [--claude] [--codex] [--antigravity] [--cursor] [--gemini] [--opencode] [--dry-run]` | Install hooks for the coding apps found on this computer, and say when an app will not run them. [What works in each app](#coding-apps) |
| `align uninstall [--purge]` | Remove hooks (`--purge` also revokes this computer and removes its key) |
| `align sync` | One pass: spool, transcripts, outbox, directives, upload (exits 1 naming server if unreachable) |
| `align config [drift on\|off]` | Local settings (drift notice on by default) |
| `align config questions on\|off` | After 0.5.0: let this computer ask a goal's owner when a shared session may be crossing a limit (off by default; only a person can turn it on) |
| `align questions [withdraw <id>]` | After 0.5.0: list the questions this computer sent, or take one back |
| `align data-sharing` | Inspect and manage local analysis, decision model, and excerpt opt-ins |
| `align analysis show\|delete <session> [--json]` | Inspect or delete local turn analysis and limit findings |
| `align doctor` | Health checks plus hook latency. Exits 1 when a coding app will not run Align's hooks, with the setting and the step that turns them on |
| `align audit [--days <n> \| --last <n>] [--show-text] [--json]` | Read your own sessions of the last 30 days locally and print what your agents used, what you keep repeating and where you may have corrected them, with one thing to try |
| `align audit --since <YYYY-MM-DD> [--days <n>] [--rule "<instruction>"] [--json]` | Compare equal periods before and after the day you changed something, to see whether you repeat an instruction less |

### Inline session commands

Type these directly inside a Claude Code or Codex prompt. They are answered locally by the hook and never reach the model:

`::align status` · `::align goals` · `::align share [--dir] [--signals] [goal]` (then `... confirm`) · `::align bind <goal>` · `::align unshare [--dir]` · `::align task <label>` · `::align claim <file> [what for]` · `::align team` · `::align requests` · `::align accept <id>` · `::align decline <id>` · `::align question withdraw` (after 0.5.0) · `::align dismiss` · `::align not this` · `::align quiet` · `::align suggestions on` · `::align drift wrong [limit id]` · `::align drift missed`

---

## How updates reach a session

1. After 0.5.0, a prompt in a shared session first has the plan read: a small detached process asks the server what was launched, held or stopped since the last read. The hook waits for it at most 1.5 seconds, so the turn starts from the plan in force. A new session in a shared folder does the same before it opens with its goal. During a long turn, tool calls have it read at most every 5 seconds and go on without waiting. A tool call more than 15 seconds after the last read, as after a long command, waits for it as a prompt does. So a hold or a stop takes effect within about 15 seconds: a tool call that starts later is refused. When a read takes longer than that wait (the server is slow, or the computer is busy), the prompt or tool call goes by the last answer, and nothing waits for the next minute unless a read was quick again. While the server can't be reached, nothing waits.
2. Hooks also start `align sync --hook` detached (`SessionStart` always; `UserPromptSubmit` at most every 10 s; `PreToolUse` at most every 30 s; after 0.5.0 also right after a session was told a new version, so your team sees within seconds that the agent has it). The hook itself never touches the network. The sync pass reads new transcript lines, uploads usage for shared sessions, fetches new directives by cursor, writes them to local files (`hot/`, `latch/`), and exits. A lock file prevents overlapping passes.
3. The hook reads those files: a goal change enters context at the next prompt or tool call (in Cursor, after the next tool call) as a short note that names what changed, followed by the goal's limits or measures in full when the note has no room for them. A goal hold blocks every tool call, and a stop blocks every one except reading and searching files, which only Codex blocks too. The next prompt says so too: for a hold who set it and why, for a stop where it is lifted.

A goal change, request, stop, or hold issued from the web arrives at the next prompt, or within seconds during a long turn, at a tool call. In 0.5.0, the first prompt after a pause only starts the sync, so the news can come with the prompt after it. Antigravity runs its hook before every model call, so there the plan is read at most every 5 seconds, and news from the last 5 seconds can come one or two model calls later.

---

## Align background service (local supervision)

The same `align` build can keep a local execution ledger and show session briefs through the optional Align background service (`align supervise`).

### Setup and MCP registration

- Run `align install` for shared Claude Code and Codex hooks, then `align supervise install` for the local runtime and MCP registration. To only see your agents, `align open` (after 0.5.0) is enough: it starts the service in the background. Start in the foreground with `align supervise up`, or pass `--start` during installation to activate the background user service. Check health with `align supervise brief` (after 0.5.0 also `align brief`) or `align supervise doctor`. After 0.5.0, `align supervise stop` stops it, however it was started. Your ledger and rules stay.
- Stores its ledger in `~/.align-local` by default (override via `ALIGN_SUPERVISION_HOME`, including when launching your coding app). The CLI and optional stdio MCP command `align supervise mcp-stdio` connect over the user's private Unix socket (after 0.5.0, a named pipe on Windows; see [Windows](#windows)).
- After 0.5.0, when the disk is full or the ledger file is damaged, `align open`, `align top`, the brief and `align supervise doctor` say so and name the file. For a damaged file, stop the service and run `align supervise replace-ledger` in your own terminal: it moves the file aside (`align.damaged-<time>.db`, which stays until you delete it) and starts a new one. The new ledger has no locks, rules or history, and Mission Control stays off until you turn it on again.
- Registers local MCP as `align-supervise` in detected Claude Code, Codex, and Antigravity installs alongside any hosted `align` MCP (pass `--no-mcp` to skip). Also registers passive hooks for detected Antigravity and OpenCode installs.
- Workspace hooks decide stop and hold first, then forward passive observations when the background service is running. Supervision reads supported local transcripts and captures prompts, tool arguments, and results into the local ledger (briefs, execution history, spend, steering provenance, and retention); workspace sync keeps its own sharing rules.
- **What is waiting on you:** every two minutes the background service asks `claude agents` which Claude Code sessions are blocked, and the brief lists each as waiting on you with what it says it needs (Claude Code's own job record, else the closing ask of its last reply). A session held by a usage or rate limit is listed as that, not as a question. One that its log shows stopped by a usage limit stays listed with the time the limit resets, until it works again or that time has passed (five hours when the log names no time). It only reads, and nothing leaves this computer; `ALIGN_BLOCKED_PROBE=0` turns it off.
- **What the record holds (after 0.5.0):** hooks hand each tool call to the background service and wait at most 75 ms for it, so a call can be missed while the service is off, starting or busy. For Claude Code and Codex the service fills missed calls in from the logs those apps write on this computer, with their results, edits, commits, pushes and sends: within seconds, or within a minute for the new log of a subagent. The log of a forked Claude Code session begins with a copy of the first one's; that work stays the first one's and is counted once. It cannot do that for the other coding apps, whose logs, if they keep any, do not name each call. For them the hooks count what the service did not take, and the brief, `align mission show` and the handoff say from when work is missing. Calls missed before this version are not filled in. While the service is off, `align mission`, `align lane list`, `align sent`, `align update`, `align handoff` and `align audit --spend` first say since when, because they print what it knew then. Nothing is posted with `--post-pr` then, and `align lane land` lands a lane only with `--unverified` and your approval key.
- **Projects:** Agents can list projects over the installed service; only `align supervise project` changes them.

### Guardrails, steering, pause, and wake

- **Guardrails (`--guardrails`):** Pass to `align supervise up` or `align supervise install` to enforce local rules in Claude Code, Codex, Cursor, Gemini CLI, Antigravity, and OpenCode. Without `--guardrails` nothing enforces a rule; `guardrail add` and `list` say so. Workspace stops and goal holds take precedence. A goal's own limits are not rules: they reach the agent as context and block nothing. Manage rules via `align supervise guardrail list|add|remove|check`, for example:
  ```sh
  align supervise guardrail add '{"scope":"session","target_id":"SESSION_ID","enforcement":"block","rule_type":"deny_git_push"}'
  ```
  Before a tool call that a `block` rule could cover, the hook waits for the Align background service inside its 300 ms deadline. If the service is off, too slow, or gives a reply the hook cannot read, the action is not run, and the agent is told that Align could not check the rule, not that the rule was broken. So an allowed action is sometimes blocked while the service is busy or stopped; `align supervise doctor` shows whether it is running, and `align supervise guardrail remove` works without it. If the database cannot be opened, stop the service and run `align supervise uninstall`: it turns block rules off and keeps the history. Rules with `"enforcement":"observe"`, and sessions no block rule names, are never blocked this way. A custom adapter follows this when its app obeys the `deny` the adapter prints. A custom adapter that sends no session id is checked by its folder, and is blocked when a block rule names one of that app's sessions.

  Block rules guide an agent; they are not a security boundary. An agent runs as you, so a process it starts can remove a rule, stop the service, or change the files this check reads (`block-rules.json` in the supervision folder). Codex hosted tools, such as web search, never reach this hook, so no rule covers them. In 0.5.0, push and path rules read only the command the agent wrote. After 0.5.0, a rule on a repository also covers its linked worktrees and commands from elsewhere that act on it (`cd <repo> && git push`, `git -C <repo> push`), and push and path rules read what the command makes run as well: variables, functions, shell and git aliases, shell scripts, `make` targets, package scripts, git hooks, and code for Python, Node, Perl or Ruby. The reason says where the action was found, such as `(in ./deploy.sh)`. Rules catch ordinary commands. They are not a sandbox: a program that builds the action while it runs is not caught, and neither is one inside a compiled program, an imported module, a script over 128 KB, a script nobody can read before it runs (`curl ... | sh`) or a command on another machine. Path rules know a list of common programs (such as `cat`, `cp`, `rm`, `tar`, `curl` and git); a file opened by any other program is not seen. In-place editors are covered when the file is named: `sed -i`, `prettier --write`, `eslint --fix`, `black`, `yq -i`, `patch`, `sponge` and `ex`. Others, such as `ruff`, `gofmt -w`, `rustfmt` and `isort`, are not, and neither is a formatter run on a folder above the protected one. A script that holds a covered action is blocked even when that run would skip it. A `deny_cmd_pattern` rule matches only the command as typed. When a rule names branches and Align cannot tell which branch a push updates, the push is blocked and the reason says so. For a branch that must not be pushed to, use branch protection on the git host.
- **Sessions that repeat a step (after 0.5.0):** When a session edits one file again and again with no passing check in between, or keeps running a command that fails, the brief lists it as a loop and the spend of that stretch counts as waste. A passing test, build, lint or type check ends the first, a success of the same command the second, and the spend then counts as normal work. For repeated edits you also get a notice while Mission Control is on. With `--steering` Align sends the session a message that asks it to run the check, or to explain the problem, before it goes on. Without `--steering` it sends nothing, and the notice says so.
- **Local steering (`--steering`):** Queue local messages via `align supervise steer '{"target":"SESSION_ID","mode":"next_turn","message":"Confirm the result before continuing."}'`. Modes: `next_turn`, `mid_turn_advisory`, `mid_turn_interrupt` (can deny a tool call; Antigravity and OpenCode can also deliver in next-turn context), and `stop_gate` (can continue once; OpenCode uses its local plugin client's asynchronous prompt). Every mode is yours when you run the command yourself at your terminal. After 0.5.0, run from a shell with no person at it (an agent's shell), or sent with the `align_steer` MCP tool, the message goes as a message from another agent session: an interrupt is sent as `mid_turn_advisory`, a stop gate as `next_turn`, and guardrails, `force` and an answer to a session's question are left out. A session under a session or workstream lock of design only or draft only cannot run `align supervise steer` or `align supervise wake`. Receipts record hook output or client acceptance; if a hook times out or a receipt is lost, a later eligible hook can deliver it. Workspace stops and holds retain precedence.
- **Local pause and control:** Pause a known session with `align supervise control '{"session_id":"SESSION_ID","action":"pause","reason":"Review the result"}'`; use `resume` or `cancel_pending_steer` to reverse. A local pause blocks tools even while the background service is offline (Claude Code and Codex also block prompt submission; Antigravity and OpenCode show the pause in prompt context). A managed installation adopts the previous service's private pause records.
- **Wake (`--wake`):** After queuing steering, run `align supervise wake <message-id>`. Delivers when safe after checking workspace stops, goal holds, and local pauses; otherwise returns a receipt explaining why it remains queued. Live Claude relay requires the target app to accept incoming session messages; OpenCode uses its recorded loopback server; Antigravity receives queued messages at its hooks.

### Custom adapters, provider proxy, and OTLP ingress

- **Custom adapters:** Manifests live in `~/.align-local/adapters/*.json` and register under `align-supervise`. Use `{{node}}` and `{{mcp_stdio}}` for stdio entries, or `{{mcp_url}}` for HTTP entries (token-protected loopback port, default `4199` or `ALIGN_PORT`; refuses requests if the HTTP config is no longer private). Route custom hooks via `align supervise adapter-hook <id> <event>` with native hook JSON on stdin (set `ALIGN_SUPERVISION_HOME` or `--home <dir>` for nondefault homes).
- **Provider proxy and OTLP (`--proxy`, `--otlp`):** Enable independently on `up` or `install`. Loopback listener defaults to port `4200` (override with `ALIGN_INGRESS_PORT`); credentials save to `ingress.json`. Get private URLs with `align supervise ingress-url <target>` (`anthropic`, `openai`, `google`, or `otlp`).
  - Provider clients keep their normal API credentials; override upstreams via `ALIGN_UPSTREAM_ANTHROPIC`, `ALIGN_UPSTREAM_OPENAI`, or `ALIGN_UPSTREAM_GOOGLE` (managed service reads private `ingress-overrides.json`). The proxy streams responses and records local usage, system context, and tool names while excluding auth headers from the ledger.
  - For OTLP traces, set `OTEL_EXPORTER_OTLP_PROTOCOL=http/json` and `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` to the `ingress-url otlp` URL (accepts plain JSON or gzip).

### Mission Control

New after 0.5.0: that release has none of the commands in this section.

Mission Control is the part of the background service that follows missions (a piece of work, its folder and branch, and the sessions working on it), holds an agent's sends and pushes for your approval when a lock or boundary says so, and shows all of it in one place. It runs inside `align supervise up` (or the managed service) and makes no model call. What it records stays in the supervision home on this machine.

It is off until you turn it on with `align mission enable`. While it is off, the service checks no watch, keeps no cloud lease, runs neither `gh` nor `gcloud` for Mission Control, shows no notice, does not use Slack, and gives agents none of the mission tools. A coding app that asks for them is told that Mission Control is off and that a person can turn it on. Locks, boundaries, `align top`, `align open`, `align audit --spend`, `align lane` and the brief work either way.

- **What needs your call:** questions and permission prompts come first, then held sends, then one line for each session with an alert, such as a failed check. A session's alert goes when it passes a check or ends, and you can dismiss it. When rows are left out, the heading says how many. A held send shows its full target, its branch, the text that would be sent and when it ends. A later attempt of the same push takes the place of the earlier one; every other send has a line of its own.
- **Pausing a mission:** a pause blocks the next tool call of each session that runs Align's hooks. A session started before `align install`, or a Codex session whose hooks you have not trusted yet, goes on: Align only reads its log, and Mission Control says so. After Resume, an agent that ended its turn while it was paused waits for you to write to it.
- **In a terminal:** `align top` shows what needs your call, your missions (those that need you first), today's external receipts and resources, and refreshes every second (`--interval 5s` changes that). `--once` prints one screen and exits, `--json` prints the state, `--ascii` and `--no-color` change how it draws, and `--offline` shows the state the background service saved while it is not running, with every action off. Keys: `j` and `k` move, Enter shows details, `h` the handoff notes, `c` turns On a Call on or off, `p` pauses the mission and `u` resumes it, `P` gives a mission under a gated lock a Mission Pass for 24 hours, `x` dismisses the selected alert, `a` and `d` approve or deny the selected held send, `o` opens the browser page, `?` shows help and `q` quits. Anything that loosens a lock asks for your approval the same way the command line does. The service cannot tell you from a program running as you on `align top` or the browser page, so what you tighten there counts as an agent's: a call turned on there pauses sessions but does not hold your alerts, and a lock set there ends after 2 hours. `align fleet call on` and `align mode` in your own terminal make them yours.
- **In a browser:** `align open` opens the same view in your browser. When the background service is not running, it starts it in the background, with the options it last had, and says so. The service serves the page on `127.0.0.1` only; it is not the web app that `align start` runs, but it links to your team's plan there when this computer is signed in. A session shared toward a goal shows the goal and the version Align delivered to it, and your first prompt is shown as its task. The link works once, for 60 seconds, and a new one can be pasted into the same tab. `align open --print` prints the link instead of opening a browser, and `align open --stop` closes the page; it also closes by itself after 30 minutes without use.
- **Turning it on:** `align mission enable` starts Mission Control in the running service within a few seconds and gives agents the mission tools (`align_audit`, `align_handoff`, `align_delegate`, `align_mode`, `align_sent_log` and `align_watch`). It is for a person only and is confirmed with your approval key. It switches each MCP registration that `align supervise install` made to `align supervise mcp-stdio --profile mission` (an HTTP registration gets `?profile=mission`); hooks, the service and the runtime are not touched, and running sessions pick up the change when they restart. The service checks the signed approval itself, so writing to the switch file does not turn it on. A program that runs as you and hides that an agent started it can still get past this with an approval key of its own, most easily while you have set up none: the service shows a notice for each new or replaced key, and on a Mac it accepts a key kept in a file only when it was started with `ALIGN_ALLOW_SOFTWARE_KEY=1`. `align mission disable` stops it and switches the registrations back. Anyone may run it, so when it ran in an agent's shell, or the switch file was changed without it, you get one last notice (when the service was stopped then, at its next start), and for as long as it is off the page, `align top`, the brief and `align status` say so. `align mission status` shows the switch. `align mission list`, `show` and `archive` list, show and hide missions (`show`, like `align lane list`, says when a session has stalled, as the brief does), and `align handoff` prints a mission's verified handoff to paste into another coding app.
- **Checks:** a check that failed keeps its mission failing until the same command passes, or one that covers it, even when other checks pass after it. When no failure is open, a test, build or type check that passed after the last code edit makes the state "a check passed". Align looks back one day, or as far as you ask. A test, build, lint or type-check run counts only when it checked something: version, help, list and collect-only runs do not count, and a test run with zero tests is shown as "ran no tests". A linter or formatter that passed is shown as that, and does not stand for tests after a code edit. A check with no result yet is named. For an app that does not say how a command ended, a check failed when its output says so. Antigravity tells Align neither, so a check there counts as passed unless Antigravity reports an error. A project with several checkouts shows the one that needs you most, with counts such as `2 failing, 1 stuck, 3 with checks passed`: a check counts for the checkout it ran in (`cd ../other && npm test`), and a checkout that was removed, or whose lane landed, counts no more. All of this is what Align saw a command report; it does not say that the work is right.
- **Your own check command:** `align mission check <mission id> "npm test"` sets or changes the one command that decides for a mission (a person only, confirmed with your approval key), and `align mission check <mission id>` prints it. From then on only that command decides whether the mission's checks passed or failed, and others are shown beside it. A session that changed code is asked to run it before it stops, up to three times, and a lane of the mission lands only after it passed there. A repository can bring its own in `.align/verify.json`, for example `{ "verify": "npm test" }`: one test, build, lint or type-check command, with no `&&`, pipes, variables or redirects. Align reads it from the base branch when a lane is made, and when a lane lands whose mission has no check command. It never replaces a command that you or an agent chose. On Windows, where Align has no approval key yet, the file is the way to set one.
- **Locks:** `align mode design-only|draft-only|gated` limits what the agents of a session, a mission or a repository may do. `align boundary add` holds sends or pushes for your approval, or blocks listed terms, secrets, local paths or destructive commands (such as a force push to a protected branch or `rm -rf` outside the folders you allow). `align mission pass` lets agents on a gated mission do local work without asking for a while, and `align fleet call on` pauses network-heavy sessions while you are on a call. A held send waits for `align approve-action <id>` or `align deny-action <id>`; `align sent --pending` lists what waits. Align holds a send only when it can read all of it: `git push REMOTE BRANCH`, `gh pr comment|create|edit|review|merge|close`, `gh issue comment|create|edit|close`, `gh release create` with named files, `gh api` with fields in the command, `curl` with one address and one body, `npm publish` in the package's folder, `scp` or `rsync` of named files, or one call of a connected app. Every other send is refused, and the reason says how to write it, for example `--body-file notes.md` in place of `--body "$(cat notes.md)"`, or the send in a call of its own. A send is also refused when a settings file or a variable that can change its content or address cannot be read in full, such as an unusual `gh` `hosts.yml` or an `npm_config_userconfig`. The approval screen lists every part: the full address, each header's name, each body part, each file with its name, size and hash, and the commits a push carries. An approval covers one send. If the command, a file, the address or the commit changes, the send is held again. In gated mode a script that pushes or sends is refused too. Anyone, an agent included, may tighten. Loosening (ending a lock, approving a send, a pass) is for a person only and is confirmed with your approval key: Touch ID on a Mac, a key you unlock in the terminal on Linux (the first time, add `--allow-software-key`). Approve only what you started. `align advanced` lists every option.
- **What your agents spent:** `align audit --spend` reads local files only and shows what your agents spent, where and on which models over a window (`--window 7d` by default, from 1m to 365d), with what to change. It works without the Align service: it then reads every session log of the window, and cannot show edits, commits and test runs, which the service records. Costs are the providers' list prices for tokens, fast mode and US-only inference included; their fees for web search are not in them. `--json` prints it as JSON, `--cold` reads every transcript again, and `--mission <mission id>` narrows it to one mission. `align focus set <focus key> <percent>` sets the share of spend you aim for on a focus key, and the audit shows the drift from it (`align focus list`, `align focus clear <focus key>`).
- **Reports for other people:** `align audit --pr-receipt` (a pull request receipt) and `align audit --rubric` (a review with three sections) cover this repository, or one mission with `--mission`, and leave out other projects and machine paths. Which sessions belong to the repository comes from the Align ledger, so both need it (with `--cold` and no ledger they stop with exit 1), and requests in transcripts whose sessions the ledger never recorded are left out and counted in a "Not counted" line. `align update <mission> --for cofounder|team|pr|jira` writes a status update for a mission from what Align recorded; it does not update Align. Its window is `--window 24h|7d|30d` (30 days by default for `pr` and `jira`, else 7). Both check the text against your blocked terms (`align boundary add` with `--terms`) first: a text that holds one is not printed (exit 3) unless you add `--redact-blocked`, which replaces each term with `[removed]`. Operator jargon you list in `updates.json` in the supervision home (`{ "strip_terms": [...] }`) is taken out. `--for jira` also saves the review as JSON under `updates/<mission id>/` in the supervision home; each save deletes that mission's saved reviews older than 90 days.
- **Posting a receipt:** `--post-pr <n>` (with `align update --for pr`, `align audit --pr-receipt` or `align audit --rubric`) posts the text as one comment on pull request `<n>` of the repository on `github.com`, and edits that same comment on the next post. It is for a person only and is confirmed with your approval key over the exact text printed. The post runs your own `gh`, under your login; the text goes to `gh` on its input, never on its command line. The post is recorded with your other external receipts (`align sent --external`).
- **Disk space:** `align clean --preview` lists the build cache folders (`.next`, `dist`, `target`, `__pycache__`, `node_modules/.cache`) in the repositories Align saw in the last 30 days, with their sizes, and deletes nothing. `align clean --caches` deletes the ones git ignores and tracks no file in. `align clean --archive-to <folder>` packs each finished lane folder and each archived mission's folder (a checkout with its `.git` folder; a lane's history stays in its repository) into `<folder>`, checks the archive, then removes the folder. `<folder>` must be yours and writable by no other account (a shared folder such as `/tmp` is refused), because the archive becomes the only copy. A folder with uncommitted work, a commit that is on no remote (on a branch or on a detached checkout), another worktree depending on it, or a session in the last 7 days is kept. Both print the list first and are for a person only, confirmed with your approval key over that list.

### Watches and phone approvals

New after 0.5.0: that release has none of the commands in this section.

The background service can tell you when something you are waiting on changes, and can take your answer from Slack: deny a held send, pause the session, or approve a held command the card shows in full. It makes no model call for either. Both run inside `align supervise up` (or the managed service), only while it runs, and only after you turned Mission Control on with `align mission enable`.

- **Watches:** `align watch add` takes one of `--pid <n>` (a process exits), `--pr <n>` (a pull request's checks fail or pass, or it is merged or closed), `--ci <run>` (a GitHub Actions run finishes), `--file <path>` (the file changes; `--regex <r>` or `--contains <text>` for a matching line), or `--session <id>` (the session finishes; `--idle` for 10 idle minutes). Options: `--repo <owner/name>`, `--label <text>`, `--ttl` (1m to 7d, default 24h), `--notify desktop,terminal,slack` (default `desktop,terminal`), `--mission <mission id>`. `align watch list [--all] [--json]` shows them; `align watch cancel <watch-id>` stops one. Local watches are checked every 15 seconds and GitHub ones every 60, as long as the service has run `gh` fewer than 30 times in the last minute; with many GitHub watches, or commits with hundreds of checks, each one is checked less often. At most 100 watches are active at once, 20 of them on GitHub. Pull request and CI watches work for repositories on `github.com` only. A `--session` watch tells you when the session finishes a turn after the watch was added; for a session Align only reads from its transcript, that is two quiet minutes after its last reply. A session that reports through hooks is finished when its Stop hook says so, so one that is killed or loses its terminal before that hook runs is never reported as finished; add `--idle` to hear about that one.
- **Automatic CI fix (`--auto-heal`):** On a `--pr` or `--ci` watch, sends the last lines of a failed check's log to a session (the mission's newest, or `--heal-session <id>`) so it can fix it: at most 2 times per commit and 4 times per watch. Because this wakes a session, which uses your plan or credit, adding it is for a person only and is confirmed with your approval key (on Linux with no key yet, add `--allow-software-key`; refused on Windows). The service checks that approval each time before it asks a session. A watch marked for automatic fixes without it asks no session, and you are told. A session can ask for automatic fixes to itself through the `align_watch` tool, with no approval key, but only when Align is certain which session is asking: the session's own hook must have recorded that `align_watch` call. A coding app that runs no hook before a tool call is refused and told to ask you for the terminal command.
- **Watches from agents:** A session adds one through the `align_watch` tool. An agent's watch may name only a file inside its own repository or working folder, and only a GitHub repository that a `github.com` remote of that repository names. Agents share 20 active watches. An agent's watch notifies on the desktop and in the terminal only, never on Slack, and its notices carry a title Align writes, with the agent's own label quoted in the text. An agent can cancel a watch an agent added; it cannot cancel a watch a person set or a cloud lease.
- **Cloud leases:** While Mission Control is on, when an agent's shell command creates a Google Cloud VM or TPU VM, or names a Colab notebook, Align adds a watch itself. After the work that created the machine has been idle for 2 hours, the service asks `gcloud` whether it still runs and tells you. It never stops a machine, and it cannot see a Colab notebook, so that lease is one reminder. Only a person can cancel a lease, with their approval key.
- **Notices:** A notice goes to the desktop (a banner, through `osascript` on macOS or `notify-send` on Linux), the terminal (the badge file `status.json` in the supervision home), or Slack. A watch sends to its own `--notify` list (default desktop and terminal). Align's own notices, such as a held send, a stopped mission or an alert, go by importance: high to all three, medium to desktop and terminal, low to the terminal only. While `align top` runs in a terminal, it rings the terminal bell once each time the count of high notices or of things waiting on you rises (never on its first screen, and never with `--once` or `--json`). On a machine with no desktop notifier and no Slack, a notice otherwise shows only where something reads `status.json`, such as a shell prompt that prints its counts. `align fleet quiet-hours 22:00-07:00` drops medium and low desktop banners during those local hours (they are not shown later; high ones always show); `align fleet quiet-hours off` clears it. At most 30 medium and low banners are shown per hour; a high notice is always shown and does not count toward that limit. While a call you turned on with `align fleet call on` lasts, high desktop and terminal notices wait until it ends (the terminal badge still counts them), medium and low ones are dropped, and Slack is not affected. A call that a session's shell turned on pauses sessions but holds and drops no notice, and you are told once that an agent turned it on.
- **Phone approvals (`align remote slack`):** Create a Slack app with Socket Mode, Interactivity, the bot scope `chat:write`, and an app-level token with `connections:write`. Then run `align remote slack setup --channel <id> --allow <user-id>[,<user-id>]`: a person only, confirmed with your approval key (on Linux with no key yet, add `--allow-software-key`), with the two tokens typed at a hidden prompt before the approval window opens. Your approval covers the workspace, the channel, the approvers and the two tokens, and the service uses Slack only while the settings on this computer are the ones you approved: after any other change to them it connects to nothing, accepts no press, and tells you to run setup again. From then on a held send posts a card with buttons to deny it or pause its mission or session, and a mission whose coding app stopped posts one that offers to move it to another coding app. The card has an Approve button only when it shows everything that would run, such as a short held command. For a send it masks the address and leaves the text out, so it names the missing parts and you approve on your computer with `align approve-action <id>`. A press counts only when a listed Slack user makes it on a card the service posted. A card's buttons work for 5 minutes. A later press approves nothing; within a day it posts a fresh card if the send still waits. `align remote slack status` shows the connection and `align remote slack test` posts a test card, at most one a minute.
- **Failover:** `align mission failover <mission id> [--to <harness>]` hands a mission whose coding app stopped on a usage limit, or whose provider kept returning errors (seen for Claude Code only; see Limits), to another coding app now. One usage-limit refusal is enough to offer the switch; provider errors need two. `--auto on` (a person only, with your approval key) lets Align make that switch without asking, at most once in 6 hours per mission and only while the service runs with `--wake`. The service checks that approval before each automatic switch; a mission marked for automatic failover without it gets the question instead, with a line that says why. `--auto off` goes back to asking and withdraws the approval. When a session's shell runs `align mission failover`, the switch is labelled as asked for from an agent's shell and is not recorded as your decision. That label rests on the terminal check (see A person's terminal under Limits): a program running as you that opens a terminal of its own has its switch recorded as yours. A session's shell cannot change a stop you answered with Hold. Changing your own Hold to a switch asks for your approval key (on Linux with no key yet, add `--allow-software-key`), because a terminal alone does not prove a person, and while a lock is set the service refuses that command from a session's shell before any approval window opens.

What leaves the machine:

- **GitHub:** For `--pr` and `--ci` watches the service runs your own `gh`, under your login, to read the pull request, its checks, the Actions run, and for an automatic fix the failed log. It writes nothing to GitHub. One check of a pull request runs `gh` 3 times or more (the pull request, then each page of 100 checks and of 100 commit statuses), and the service keeps to about 30 runs a minute in all, well under GitHub's hourly limit for your login.
- **Google Cloud:** For a cloud lease the service runs your own `gcloud`, under your login, to read one machine's state and creation time. It changes nothing.
- **Slack:** Nothing until `align remote slack setup`. After it, the service connects from your machine to `slack.com` with your app's tokens. A card shows the channel of the held send, a masked recipient, the subject with known secret formats and email addresses removed, the names of the parts it leaves out, and which checks held it. A card or alert never carries the body of a send, text from a watched file, or a CI log.
- **An automatic fix:** The log lines go to the local session with known secret formats removed, and from there to that session's model provider like anything else the agent reads.
- These features send nothing to the Align server.

Turning parts off:

- **One watch, or one lease:** `align watch cancel <watch-id>`. Cancelling a watch a person set, or a lease, asks for your approval key (on Linux with no key yet, add `--allow-software-key`). On Windows, where Align has no approval key yet, such a watch cannot be cancelled and ends at its own end time; an agent's watch can be cancelled there.
- **Slack:** `align remote slack off` (anyone may run it, an agent's shell included); `--forget` also deletes the settings and the tokens from this computer. When the running service was connected to Slack and finds it switched off, it tells you once on the desktop and the terminal badge, within about 30 seconds. It posts nothing to Slack about it, and a service that was not running at the time, or is restarted before it notices, says nothing.
- **Automatic failover:** `align mission failover <mission id> --auto off`.
- **All of it:** run `align mission disable`. The running service stops within a few seconds. To keep it off for one service even while mission mode is on, start it with `align supervise up --no-mission-control`, or with `ALIGN_MISSION_CONTROL=0` in its environment; for the managed service, run `align supervise install --no-mission-control` (or run the install with `ALIGN_MISSION_CONTROL=0` set), which writes the switch into the service's arguments, so to change it later, uninstall and install again. The page, `align top`, the brief, `align status` and `align mission status` then say that no notices are sent, and why. Watches can still be added while it is off, but nothing checks them, and `align watch add` says so.

Limits:

- **The GitHub remote rule is no sandbox.** An agent with a shell in its repository can add a `github.com` remote first and then watch that repository. Only `github.com` remotes count, `[include]` files and `insteadOf` rewrites are not read, and your `gh` login still decides what can be read.
- **Hard links.** An agent cannot watch a file that has more than one hard link, because it can be a file outside its repository under a second name. This also refuses a harmless file with two names, such as one in a package manager's linked store; a person can watch such a file. A file system that reports one link for every file gets no protection from this rule.
- **Cloud leases** read only `gcloud compute instances create` and `gcloud compute tpus tpu-vm create` on the command line. Not seen: `create-with-container`, bulk create, instance templates, queued resources, a create inside a script, an alias or an `ssh` remote command, a name the shell builds at run time, and a zone or project set outside the command line. The parser does not follow `if` or `||`, so it can register a create that never ran; the check leaves alone any machine that was created before the command started.
- **Windows.** `align mission enable` needs your approval key, which Align does not have on Windows yet, so Mission Control cannot be turned on there: no watches, notices, cloud leases, Slack or mission tools. The rest of the background service runs. See [Windows](#windows).
- **The Slack settings file.** `remote/slack.json` in the supervision home holds the two tokens and the list of approvers. It is private to your account (mode 0600 in a 0700 folder), so any program that runs as you, an agent included, can read or change it. Three things still stand: the service uses the file only while its workspace, channel, approvers and tokens are the ones you confirmed with your approval key, a decision needs a press by a listed Slack user on a message the service posted, and a change to the list of approvers raises a desktop notice. What does not stand against a program that holds both tokens: it can open its own connection to Slack and receive a press in place of the service, and it can edit a card the service posted, so the words or the button labels a listed user sees may no longer be the ones Align wrote. One code serves every button of a card, so such a program can turn a press on one button into another of that card's answers. Align does not detect an edited card. A `deny_path_glob` guardrail on that folder keeps an agent's file tools out of it in the scope you name; it does not stop a shell command.
- **A person's terminal.** A watch added from a terminal counts as a person's. `--auto-heal`, cancelling a watch a person set and cancelling a lease also ask for your approval key, because they make Align act or take away something you rely on. The other things only a person's watch may do (a file anywhere on the disk, a regular expression, any GitHub repository your `gh` login can read, a notice on Slack) only read or tell you something, and rest on that terminal check, which a program that runs as you can pass by opening a terminal of its own. Whether `align fleet call on` holds your notices rests on the same check: a call turned on from a terminal holds and drops notices as described under Notices, and one turned on from a session's shell holds and drops none. So does the label of a failover switch: one asked for from a terminal is recorded as your decision, and one from a session's shell as asked for from an agent's shell. The approval guards `align watch cancel` only: a program that writes the ledger file itself can still end a watch, and the service does not put it back. A watch's life is not one of them: the 72 hour limit applies to the `align_watch` tool only, and `align watch add` from an agent's shell takes `--ttl` up to 7 days like a person's.
- **Provider errors from Codex.** For a Codex session Align sees only the usage limit, from the rate limit figures Codex writes to its session log. It does not see overload or server errors there, because the shape of a Codex error line is not known, so repeated provider errors in a Codex session never offer a failover. Claude Code sessions report both.
- **GitHub checks.** For one commit the service reads at most 500 check runs and 500 commit statuses. Any beyond that are never counted as passed. A failure among the checks it read is still reported; when all of those passed, the watch says how many checks it could not read and keeps waiting.
- **Snap and Flatpak browsers on Linux.** `align open` hands the browser a small launch file in the supervision home, a hidden folder (`~/.align-local`). A browser installed as a Snap (Ubuntu's default Firefox and Chromium) or a Flatpak may not be allowed to read it and shows a file error, while the system still reports the browser as started. `align open` says so after it opens; use the link it printed (it works once, for 60 seconds), or `align open --print`.
- **Watched files on a slow disk.** The service reads a watched file with blocking calls on the same thread that answers hooks. A file on a network folder that stops answering holds hooks up for as long as the folder hangs: an observation is given up after 75 ms (and read later from the app's own log, where there is one) and a call under a lock is refused after 1 second. `align watch add --file` prints a note when the file is on a different file system than your home folder (another volume, a mounted drive or a network folder); it cannot tell whether that file system is a network folder.

### Windows

New after 0.5.0: that release has no background service for Windows.

The background service runs on Windows as a Task Scheduler task named `align-supervise` that starts at login, and listens on a named pipe, `\\.\pipe\align-supervise-<16 hex>`, instead of a socket file. Nothing on this page about Windows has been run on a Windows machine: it was written from Microsoft's documentation and tested with fakes on macOS.

- **The supervision home must stay private.** On Windows the service, and `align supervise install`, refuse to start when the supervision home is not inside your user profile or your local application data folder, or when Align cannot confirm that only you can use it. Align removes the inherited entries from the home's access list with `icacls`, then reads back the lists of the home and of every file and folder in it, and accepts them only when every entry is you, SYSTEM or Administrators, so a file restored from a backup with an entry for another account stops the service too. There is no option to skip this. The read-back expects the English output of `icacls`, so on Windows set to another display language (where account names are translated) the service does not start. The same happens when your user name or domain name has letters outside plain English ones (an accented or non-Latin letter): `icacls` prints them in the console code page, Align reads its output as UTF-8, and the name no longer matches.
- **The pipe proves who is listening.** Other users on the computer can see the pipe's name. Before a hook or a command sends anything on the pipe, the service must prove it holds a random value kept in the home (the file `ipc-salt`), which only you can read. A process of another user that took the name while the service was stopped cannot answer, so Align treats the service as not running and sends it nothing. One gap remains: a process under an account allowed to impersonate other users could act as you for the moment the connection is open, before the proof fails. This proof has never been run on a Windows machine.
- **No approval key yet.** Windows has no Touch ID window or terminal key for Align, so everything that needs your approval key is refused there: `align mission enable`, ending or loosening a lock, approving a held send, a Mission Pass, `align remote slack setup`, `align clean --caches` and `--archive-to`, `--post-pr`, and changing a failover you answered with Hold. Locks need `--ttl` (1h to 30d) and end only at that time. A send or push a lock holds for approval cannot be approved from a Windows machine, and phone approval is not available because Slack cannot be set up there. `align fleet call on` and `align fleet pause-all` are refused too, because nothing could end them there.
- **No window at login.** The task starts `wscript.exe`, which opens no window, on a script in the installed runtime that starts node with its window hidden; Task Scheduler's own Hidden setting would not hide node's console window. Where Windows Script Host is turned off by policy the task cannot start the service; run `align supervise up` yourself there.
- **Stopping the service.** `schtasks /End /TN align-supervise` ends the task's `wscript.exe`. Task Scheduler does not end the node it started, so node checks every 2 seconds that the program that started it is still running, and closes the service when it is not. `align supervise uninstall` refuses while the service still answers.
- **The browser page** opens through `rundll32`, which hands your default browser a small launch file kept in the supervision home; the one-time code is in that file, never on a command line.
- **A home folder you name yourself.** Align does not check that a folder you name as the supervision home (`ALIGN_SUPERVISION_HOME` or `--home`) is empty or already Align's. If it holds other files, their access list is narrowed to you too; `icacls <folder> /reset /T` undoes that.
- **`align supervise doctor` on Windows** does not judge the home or `align.db` by mode bits, which Windows does not have. It reports what the service checks at start, changing nothing: whether the home is inside your profile, and the access list read back with `icacls <home> /T /L`. When the install has a service it also asks `schtasks /Query /TN align-supervise` whether the task is registered. `align doctor` likewise skips the mode checks for the supervision home there.

Checks to run on a Windows machine before relying on any of this. Each is UNKNOWN until someone runs it:

1. The service listens on a real named pipe, and the hooks and `align top` reach it.
2. A second `align supervise up` on the same home stops with "already running" (the pipe is in use, EADDRINUSE).
3. A command run while the service is stopped says it is not running (the pipe is missing, ENOENT).
4. The pipe proof against a real pipe: the service passes it, and a process holding the name without the salt is refused.
5. The same pipe name for one home reached through a `subst` drive letter and through a mapped network drive.
6. The `icacls` grant and the recursive read-back (`icacls <home> /T /L`) on a real home: the `/L` and `/T` options, a blank line between the files listed, and a summary line that counts them.
7. `rundll32` opening the launch file in the default browser, and the page loading.
8. `schtasks /Query /TN align-supervise` shows the task after `align supervise install --start`, and `align supervise doctor` then reports no failure for the home and says Task Scheduler lists the task (and warns after `schtasks /Delete /TN align-supervise /F`).
9. No console window appears at login when the task starts the service (the task runs `wscript.exe` on a small script that starts node with its window hidden), and the service finds `git` and `gh` on your PATH. `schtasks /End /TN align-supervise` ends `wscript.exe`; node, which watches the program that started it, closes within a few seconds after that. Then `align supervise uninstall` removes the task (while the service still answers, uninstall refuses and says how to stop it).
10. The desktop notice (Windows PowerShell) shows a banner.
11. After `schtasks /End /TN align-supervise`, a forced shutdown or a crash, the service starts again at the next login (the `align-d.pid` file left behind does not stop it).

### What Align cannot stop

New after 0.5.0: locks, held sends and lanes. What this list says about programs that run as you, removed hooks and a stopped service holds for 0.5.0 too.

Align and your coding agents run as the same user on this computer. Align makes the easy ways around it fail, and puts back or reports what it can, but it cannot stop a program running as you that sets out to defeat it:

- **Programs that run as you.** A script an agent writes and runs (for example `node fix.mjs`) can open the ledger or the approvals folder without naming either, so the hook sees only `node fix.mjs`. The service puts a deleted or changed lock back within about a second and sends a high notice, but the agent's calls in that second are not stopped, and other changes to the ledger are not undone.
- **Hooks removed from a coding app's settings.** An agent can remove Align's hooks from Claude Code, Codex, Cursor, Gemini CLI or Antigravity settings. After that no tool call reaches Align. `align supervise doctor` reports a missing hook.
- **The background service stopped.** While it is stopped, nothing puts a deleted lock back; the hooks enforce only what the lock file in the supervision home holds, and that file is in your home. A way of stopping the service that Align does not recognize (a signal sent from a script) is not refused. When the service starts it records which approval key is set up (in `approvals/pin.json` in the supervision home) and sends a high notice if the key is not the one it recorded last time; a program that replaces both the key and that file while the service is stopped is not detected.
- **A Linux key without a passphrase.** It is stored unencrypted, so any program running as you can read it and approve in your name, and an agent driving the command line can read the code the terminal shows and type it back. Align warns at key setup and in `align mission status`. Set a passphrase.
- **Approving a window you did not start.** An agent cannot press Touch ID, but it can start a command that opens the Touch ID window. The window names the command and what it acts on. Approve only what you started. While a lock is set, the service refuses from a session's shell the commands that loosen a lock, and those that would ask for your key in that state (changing a Hold to a switch, cancelling a watch you set or a lease, resuming a session the budget breaker paused, landing a lane whose landing a lock holds, setting a mission's check command), as far as its text matching reads them. `align lane create --verify` is not refused: from a session's shell it sets a check command of the agent's own, and the window opens only when that shell passes the terminal check.
- **Worker sessions Align starts.** With `align mission enable --allow-spawn`, Align may start a Claude Code or Codex session of its own (a worker, with no person at it) in a lane, for a task no open session can take. Align passes it no permission option, so your own Claude Code or Codex settings decide what it may do. Which settings let such a worker edit files without stopping at a prompt has not been checked: a worker may stop at a prompt nobody sees, or run with wider permissions than you meant. Look at those settings before you allow workers.
- **Locks on Windows.** With no approval key on Windows, a lock there ends only at its end time (at most 30 days), and a send it holds cannot be approved from that computer.
- **What an approved send does not cover.** A file, a setting or a branch changed in the moment between the check and the program reading it; what is on the server; `~/.ssh/config`, DNS, and the account a program is signed in with; what a `pre-push` hook does (the approval screen names it); what `rg --pre`, shell aliases and startup files, or another program of the same name on `PATH` do; a script that sends when only an approval boundary is set and no gated lock; and programs Align does not know as senders, such as `ssh HOST` with input.
- **Text matching.** In design only and draft only, Align refuses shell commands it cannot fully read. Use plain separate steps for loops, aliases, backticks, and other unsupported forms. `bash -n` and a copy of a source file to `/tmp` are refused as well. It also reads the scripts, package scripts, `make` targets and Git aliases a command runs, and refuses what they push, send or change beyond the mode. Code given to an interpreter (`python -c`, `node -e`, a heredoc, `curl ... | bash`) runs only when every call in it is one Align knows to read or print. That includes a reading Git command, a `select` on an existing SQLite file, and an import of a source file that only reads. Tests, linters and builds run, and may write to folders like `dist` and `coverage`. A program file such as `node tool.js` that builds a file name while it runs can still write without Align seeing it. A repository lock applies in that repository and to commands that name its root. With no lock or in gated mode, matching is best effort. A program written in one call and run later can still do things its command line does not show. Unknown Git and GitHub CLI commands count as possible pushes or sends under the applicable locks and approval boundaries.
- **Symbolic links.** Align follows existing links when checking paths and changes of directory. It blocks recognized link commands that target your home, the supervision home or a parent of the supervision home, even without a lock. An editor or script can create a link without showing its target to the hook. While the service runs, the lock watch restores changed lock rows.
- **Copies of a locked repository.** Local edits in a separate copy have their own scope. Under design only or draft only, Align checks Git pushes and repository-changing GitHub CLI calls from any folder, including changes to issues and releases. It checks all current remotes and the destinations recorded when the lock was set. Older locks may lack that snapshot. A direct web API call or an unrecognized destination can escape this check.
- **Proof Gate checks dropped in a pause.** When a pause lands while the hook waits, a Proof Gate bounce the coding app never shows still counts within its stop sequence. The sequence ends when the session is resumed, or when it comes back to code after 5 minutes with no tool activity.
- **Messages between agents.** Align scrubs and labels peer messages. A receiving model can still follow instructions in them. If Align cannot identify an agent in a strictly locked folder, a person must confirm and send the handoff. A queued peer message can start a turn only while the sender and recipient meet the mission and activity checks.
- **A Codex shell call told to run in another folder.** Codex 0.166.0 and later send the folder a shell command runs in, and Align reads the command there. An older Codex does not send it, so Align reads the command as run in the session's folder: a push, commit, edit or delete such a call makes in another repository is judged as if it were made in the session's folder. For OpenCode, Gemini CLI and Antigravity, and for a command inside a Codex code-mode script, the folder a shell call names is read.
- **Commands a Claude Code skill runs while it loads.** Claude Code does not send them to the hook Align uses, so a stop, a hold or a rule does not block them and Align does not record them.
- **Who ran `align supervise steer`.** A steer counts as yours only when the command passes the terminal check (a terminal at both ends and no coding agent's marker). An agent can pass that check by running the command under a pseudo-terminal (`script`), so the supervisor label on a message is a strong hint, not proof.
- **File leases between lanes.** A lease is a promise lanes keep with each other, not a lock. The service compares the path an edit or a shell command names with the leased files as text, so a file named through a symbolic link (a checkout under a linked folder, or `/tmp` for `/private/tmp` on macOS) is not matched, while the same file named by its real path is refused. Leases are not in the lock file, so while the background service is stopped the hooks do not check them. A path Align cannot read from the call (one held in a variable, or a file a script or an interpreter writes) is not checked either.
- **The browser page.** A program running as you can read the launch file or ask the service for a link itself. Loosening anything from the page still needs your approval.
- **A junction in the supervision home on Windows.** A program running as you can create a junction inside the supervision home (Windows needs no special right for that). Align then refuses to change the home's access list, so the service does not start until the junction is removed. This is one more way a program running as you can stop the service.

### List prices

Dollar amounts are estimates from exact token counts and the list prices in `src/shared/prices.ts`. A request whose model has no price keeps its tokens and is left out of every dollar total. Align does not guess: Antigravity's `gemini-4-hydrogen-tiered-high`, for example, has no price, because none of Google's pages says what "tiered" costs.

- **Speed (after 0.5.0):** Codex writes the speed of a session's requests to its log. A Fast, Ultrafast or Flex request gets that speed's list price where OpenAI publishes one for the model, else the standard price. When OpenAI slows a Fast request down and bills it at the standard price, the log does not say so and the estimate is too high. A subagent has the speed its own log names.
- **Kept cache:** OpenAI charges more for a cache entry kept 12 hours than for one kept 30 minutes. The log does not say which it was, so Align uses the 30 minute price.
- **Codex's automatic approval reviews** count as requests without a price, because OpenAI publishes none for `codex-auto-review`.
- **See which models have no price (after 0.5.0):** `align status` prints a `No price:` line for the sessions `align sync` reads. The brief's summary line and the `unpriced_models` list of the `align_spend` tool show the same for the background service.
- **Set a price for the background service:** put a `prices.json` in its home, `~/.align-local` (or `ALIGN_SUPERVISION_HOME`), under the model's exact name. Rates are US dollars per million tokens; the numbers here only show the format:

  ```json
  {
    "gemini-4-hydrogen-tiered-high": { "provider": "google", "input": 1.0, "output": 5.0, "cache_read": 0.1 }
  }
  ```

  The service reads a change within about 30 seconds and also prices the requests it had already stored for that model. `align supervise doctor` lists the entries it skipped. `provider` is `anthropic`, `openai`, `google` or `xai`. An Anthropic model also needs `cache_write_5m` and `cache_write_1h`; for the others `cache_write` is optional.
- **What it does not change:** `align sync` never reads `prices.json`, so your own price stays on this computer, and a shared session's requests on that model still reach the workspace without an estimate.

### Upgrading and rollback from standalone supervision

1. Run `align supervise install --dry-run` and back up your supervision home.
2. Stop and unload the old user service, then run `align supervise install --retire-legacy` (checks ownership, saves old registration bytes, keeps the SQLite ledger in place).
3. To roll back, stop the service (after 0.5.0, `align supervise stop` does it), run `align supervise uninstall` (and `align uninstall` if workspace hooks were installed as part of cutover; pairing key is kept), then `align supervise rollback-legacy`. Rollback refuses registrations modified since cutover.

---

## Local audit (`align audit`)

`align audit` reads the Claude Code and Codex session logs already on your machine and prints what your agents used, the instructions you keep repeating and how many of your turns may be corrections. It needs no workspace, no pairing and no background service.

| Command | What it does |
| --- | --- |
| `align audit` | Reads the last 30 days |
| `align audit --days 14` | Reads another number of days (1 to 365) |
| `align audit --last 25` | Reads the 25 sessions you spoke in most recently, each one whole (1 to 200) |
| `align audit --show-text` | Also prints your own words: repeated instructions, possible corrections and folder names |
| `align audit --json` | Prints counts, labels written in the code and the thing to try, as JSON |
| `align audit --since 2026-12-01` | Compares equal periods before and after the day you changed something |
| `align audit --since 2026-12-01 --days 7` | The same, with 7 days on each side |

It opens with a few lines that name no folder and no person and quote nothing you typed, so you can paste them to a colleague: what your agents used, what you kept telling them over the same days, one thing to try first, and the day and the command to check it with. The rest of the output says what was read.

About your turns it keeps two things apart and reports no third:

- **Repeated instruction:** you gave your agent the same standing instruction in 3 or more sessions, in the same or in other words ("ask before you touch the schema", "don't rename anything without asking me first"). A request about one thing ("verify the signup email works") and a sentence about what your product does ("the app should ask before it deletes a project") are not one. Common instructions have a label written in the code, and a label can say more than you did: `--show-text` prints up to three of your sentences under it, so read those before you write the label down. Others are counted, and `--show-text` prints them in your words.
- **Possible correction:** a turn of yours that comes after the agent produced something and rejects or redirects it in its first sentences ("no, undo that change", "that broke the build, put it back"). A question ("did you run the tests?"), an acknowledgement ("no problem, thanks"), a "no" that answers the agent's own question, and an instruction for the future ("do not push without approval") are not counted.
- It never reports that a rule was broken. Nothing in your turns can establish that.

Both are pattern matches: they miss some, and some of what they count is not one. How that was measured:

| Measured on | Repeated instructions | Corrections |
| --- | --- | --- |
| Half of 282 made-up sentences in many styles, by the author of the patterns. The patterns were tuned on the other half | 6 of 13 found, no false one from 40 ordinary sentences | 17 of 22 found, 3 of 62 other turns counted by mistake |
| Made-up sentences by a second author: 120 ordinary ones, which the patterns were tuned on, and 70 for the corrections, which they were not | no false one from the 120 | 15 of 30 found, 7 of 40 other turns counted by mistake |
| Made-up sentences by a third author, who had not read the patterns: 48 ordinary ones, and 12 instructions in other words each of the 3 or 4 times they are said | 5 of 12 found, no false one from the 48 | not measured |
| One person's logs, 68 sessions, read by hand | the 1 reported was right | 13 of the 18 counted were right, and 7 were missed in 150 of the 649 other turns, so about 30 in all |
| The same logs after the patterns were improved on them, read by a second reader | the 1 reported was right | 21 of the 22 counted were right, and 5 were missed in 130 of the 645 other turns, so about 25 in all |

The report prints what the row "One person's logs" found next to its count: about 7 in 10 were corrections, and at least as many others were missed. The last row is no measurement on fresh logs. One person's logs say little about yours: treat the count as a prompt to look.

What it reports, all computed in code:

- What your agents used at list price, in every session of those days, also automated and subagent ones: the total, the split between Claude Code and Codex, the share of the sessions you typed in, what went to requests with more than 500,000 tokens of context, and requests that have no list price. It uses the same prices as `align audit --spend` (both after 0.5.0), your own `prices.json` included, and gives the same total for the same Claude Code and Codex logs when both read the logs. Once the Align background service has recorded them, `--spend` reads its ledger, which keeps the price each request had when it was recorded and leaves out log lines over 512 KiB, so its total can differ. Fees for web search are not included, and a subscription is billed another way. When the logs hold no token counts, it says nothing about money.
- Sessions read, the dates your turns in them span, and logs not counted, with the reason: subagent, automated, forked replay, no human turn, outside the window, older than requested, duplicate, unreadable, or no timestamps. Claude Code's nested subagent logs are opened for the tokens they used only. Codex logs that Codex compressed or archived are read too. Symbolic links under the Codex sessions folder are not followed.
- Which sessions are recent is decided by your own turns recorded inside each log, never by file times, which a copy or a restore changes. Every log is read on every run for that reason. With `--last`, each session kept is read whole, however long it ran, and the money is that of those sessions.
- Copies of one session count once. Two files are copies only when they carry the same tool and session id and the turns of one are the start of the other's. Files that share an id and then differ, such as two forks of one session, are separate sessions, and their shared opening turns are counted in each.
- In `--json`, possible corrections by kind, and an estimate of session activity after them in minutes. That figure includes time the agent worked on its own, and sessions that ran at the same time are each counted. It is not your time and not a cost.
- Instructions you repeated in 3 or more sessions, and how many later turns may have been corrections about each.
- For the one instruction it points at, how many lines of your instruction files already say it, and in how many of the files it checked. A line is read the way your own sentences are: one that only holds the same words ("Run migrations with npm run migrate") does not count, and one that says it in an unusual way can be missed. It looks only at the sessions you stated that instruction in. It checks the global Claude Code `CLAUDE.md` and the global Codex `AGENTS.md`; then, for each folder one of those sessions ran in, `CLAUDE.md` and `AGENTS.md` in that folder and in each folder above it up to one level above the project root, plus `CLAUDE.local.md` and `.claude/CLAUDE.md` at the project root. Instruction files in folders below the one a session ran in are not checked.
- One thing to try, the first of these that your numbers support: keep the context of a session shorter, when large contexts took 5% or more of the spend; read what you said and write that instruction down once (for "ask before acting", what to ask you about), or check that your agents load the file that already says it; read the instructions you repeat in your own words; read the turns that may be corrections; see where the money went. No model is asked. When none applies, it suggests nothing.
- When it finds nothing, it says how many of your turns and sessions it read and that it can miss some.

### Did the change help? (`align audit --since`)

After you change something, give the audit the date you made the change. It compares the days since then with the same number of days before, and says whether you repeated the instruction in a smaller share of sessions.

- **When to look.** The report names a day one or two weeks ahead: the first on which this comparison could show a drop, if you never have to say it again, going by how many sessions you have and how many of them you said it in. When two weeks are not enough for that, it says so and names no day.
- **Periods.** Whole days only. The day of the change is in neither period, because it holds turns from both sides of it, and today is left out because it is not over. `--days <n>` shortens both periods. Claude Code deletes logs after 30 days unless its settings say otherwise, so for a change more than two weeks ago the logs may not reach back far enough: both periods are then as long as the logs cover, and the report says so. A session that ran across the change is counted in both, each time with its own turns only.
- **Which instruction.** The one you repeated most in the earlier period, among the instructions the audit has a label for. Name a different one with `--rule "verify before relying on it"`; a wrong name prints the list, and a name that 0.5.0 printed still works. Instructions in your own words are not compared.
- **The result.** "Smaller share" or "larger share" only when a gap that size would come up by chance less than 1 time in 20 for an instruction chosen in advance (Fisher's exact test on sessions). One picked because it was coming up a lot drops more often than that with no real change, and a smaller share says so. Otherwise it says the result is too close to call. It compares the share of sessions, not the totals, because a few long sessions can make up most of a total. Each period needs at least 5 sessions.
- **Missing logs.** Coding tools can delete old logs. It counts a coding tool only if it still has a log last used before the earlier period began. When you use two tools and only one has older logs, the length that leaves more sessions to compare is taken, and a tool left out is named with how many of its sessions that is. It gives no result if no tool remains. One old session that you resumed later does not count, because it can hide that the rest are gone.
- **What can mislead.** Next to every result it says what may have moved it: a drop is expected after a bad stretch, however the instruction was chosen; at least a quarter of sessions in different projects or coding tools; sessions at least twice as long; a session that ran across the change; a different number of weekend days; logs it could not read. Each extra date, instruction or number of days you try is another chance for a gap to come up by luck, so choose them before you look. `--json` carries the same sentences in `cautions`. Possible corrections are shown for both periods but not tested for chance.
- **What it cannot show.** That your change caused the difference. The work, the agent or the model may have changed too.

It keeps no record between runs: the date is all it needs. Counts can differ slightly from a plain `align audit`, which groups similar sentences before counting; here each sentence is counted on its own, the same way in both periods.

Boundaries:

- **Nothing leaves the machine and nothing is written.** The command opens no network connection, starts no child process and creates or changes no file, including `ALIGN_HOME`. Tests load and run the audit module with network and child-process modules blocked, and compare a content hash of every file before and after a run.
- **Counts and code-written labels by default.** A rule in your own words is counted, not quoted, unless you pass `--show-text`. Output goes to stdout only, so it stays on your screen unless you redirect it. `--json` never contains your words or folder names. Before printing, the command checks its own JSON three ways and stops if any fails: every key is on a fixed list, every text value is a code-written label, and no sentence of yours appears in any value. The thing to try can carry only a label from a fixed list, a date and numbers.
- **Which instruction files it reads.** Only the working folder a session itself recorded is used, never a folder named inside the agent's commands. A working folder whose real location is on a mounted volume (which may be a network share) is not looked in, nor are folders beyond the first 50. A project's instruction file that is a link is read only when it leads to a regular file inside the folder it was found in; a link that leads anywhere else is left unread. The two global files are your own configuration and may be links to any regular file that is not on a mounted volume, as when they live in a dotfiles folder. A session run in a worktree under `.claude/worktrees/` or `.worktrees/` also checks the repository it belongs to. Anything that is not a regular file, or is over 1 MB, is left unread. The report says how many files and folders were left out. Working out where a folder really is reads link targets along its path, so this keeps instruction files on a mount from being read; it is not a promise that a mount is never touched.
- **A log it cannot read does not stop it.** Logs are read a line at a time, so a large log costs time, not memory; every log is read on every run, with no progress shown. A single line over 32 MB is dropped as it is read and counted. Unreadable logs and folders, unreadable lines and turns without a usable timestamp are counted and shown in the report and in `--json`, so a thin result can be told from a real one. On an unexpected error it prints only the kind of error; run it again with `ALIGN_DEBUG=1` for the details, which can include file paths.
- **Limits.** Rule discovery and the correction patterns were tuned on made-up sentences and one person's logs, in English only: they miss instructions you state in your own way, and count some turns that were not corrections. What you pasted is left out where it can be told apart: blocks your coding tool marks as pasted, fenced code, quoted lines, tables, and, after a line that ends in a colon, JSON, markup or a document that opens with a heading. Nothing shows where such a document ends, so what you typed below it is left out too, and so is a sentence over 400 characters. The instruction-file check does not show that a file applied to those sessions, or that the agent loaded it. Of automated and subagent sessions only the tokens are counted, so the rest describes your own exchanges with an agent, not a whole agent hierarchy. It reads coding session logs and the instruction files listed above, nothing else, and it does not read git history.

## Session analysis

After sync releases its lock, a short local pass reads completed turns from original transcript files.

- Run `align analysis show <session>` for record counts, limit findings, and local feedback (`--json` shows exact records Align acknowledged). Run `align analysis delete <session>` to remove local results and request deletion of shared findings.
- Inside a session, `::align drift wrong [limit id]` and `::align drift missed` record local feedback.
- Run `align data-sharing` to review what can leave the machine. Everything above metadata starts off and works only with a local Align server whose operator allows it. After 0.5.0, file names, derived results and excerpts are turned on by you, in the browser: the `on` commands print the page and change nothing.

### Goal suggestions and decision models

After a completed turn, Align can suggest a goal from folder rules, repo/branch matches, or local bindings and show it on the next turn (`::align share`, `::align share <goal>`, `::align dismiss`, `::align not this`, `::align quiet`, `::align suggestions on`; shared sessions can offer `::align bind <goal>`).

Workspace owners can block both model choices; both start off:

- `align data-sharing session-question on`: records opt-in for a short fork using the original provider/account (currently skipped by integrations that cannot preserve original provider/account for a fork).
- `align data-sharing decision-model on [typesafe|openai|google]`: sends first prompt, branch when known, saved repo alias, and eligible goal ids/titles to the named provider using your own key (default TypeSafe Jev; supply `ALIGN_DECISION_TYPESAFE_KEY`, `ALIGN_DECISION_OPENAI_KEY`, or `ALIGN_DECISION_GOOGLE_KEY` in the sync environment).
- `align data-sharing decision-model on workspace`: opts in to the workspace owner's configured address in People (HTTPS, or loopback HTTP in local mode; uses `ALIGN_DECISION_WORKSPACE_KEY`; requires re-opt-in if the address changes; pass `--workspace <name>` to scope).
- Replace `on` with `off` to disable. Confirmed bindings send only goal id and sharing source.

### Proposed model limit checks

- Opt in per pairing/workspace with `align data-sharing model preview` and follow the printed confirmation command (re-preview if the workspace address changes; uses `ALIGN_DECISION_WORKSPACE_KEY`). Independent of goal suggestions.
- Recipient receives the last assistant reply (up to 2,000 UTF-8 bytes), selected limit wording and types, and fixed questions. Stop with `align data-sharing model off`. Sharing a finding with Align also requires turning derived results on in the browser (`align data-sharing results on` prints the page), a local Align server, and workspace permission.

### Proposed deliberate excerpts

1. Run `align data-sharing excerpts on`, turn excerpts on at the page it prints, and run `align excerpt readers <session>`.
2. Find the completed turn's `root` via `align analysis show <session> --json` and save the exact passage (matching line breaks and trailing newline) to a text file.
3. Run `align excerpt preview <session> --turn <root> --file <path> --reader <id> --purpose "<purpose>" --hours <n>` (up to 5 `--reader` flags, 1 to 168 whole hours).
4. Within 10 minutes, repeat with `share` instead of `preview` and `--confirm <code>`. The expiry starts on acceptance; sharer and named readers see it on the web app's Agents page (**Sessions** in 0.5.0), and the sharer can take it back there. Disable new uploads with `align data-sharing excerpts off`.

---

## Context added by Align

`align status` and `align sessions` report exact character counts Align added to each session's context (using the same string-length measure as context budgets, not token/cost estimates):

```text
Align has added 742 characters to this session's context in 1 addition, last at session start (2026-11-17T10:00:00.000Z).
```

- A session with no additions prints `Align has added no characters to this session's context.` Each nonempty hook return counts once per audience (model context vs. separate person-only notices/replies), including start blocks, goal/ask deltas, requests/answers, steering, activity notes, tool denials, resume/clear/compact blocks, and budget notes. Silent hooks and unchanged prompts add nothing.
- Counters append to `~/.align/context-cost/<lid>.jsonl` (refuses symlinks/special files; no reads, locks, network, or directory scans in hooks; never rotated to avoid losing concurrent appends).
- `align status` and `align sessions` read at most the last 1 MiB per log (larger logs show `at least` and set `lower_bound: true` in `--json`, which exposes `context_added` and `notices_added` with `characters`, `additions`, `last_at`, `last_event`). Unsupported runtimes leave all storage untouched.
- Unsharing and sign-out keep counters; uninstall removes them (even without `--purge`). Sync expires logs untouched for 30 days (mtime), scanning at most 500 paths and removing at most 100 files per pass within a 10 ms examination budget.

---

## Requests, goal holds, goal tree, and pod awareness

- **Requests (`replan`, `checkpoint`, `switch_goal`):** Sent by goal approvers or workspace owners, stored by sync (`received`), and surfaced once at the next prompt (never mid-turn) with the sender's note quoted as data. Cursor has no place to show them; use `align requests` there. Checkpoints and updated-plan drafts reach the agent and report `accepted` (`auto_accepted: true`) at Stop if not declined (delivery receipt, not completion). Replans require explicit agreement (`::align accept <id>`); `switch_goal` waits for `::align accept <id>` or `align requests accept <id>` and rebinds at the next prompt. Withdrawn requests or closed goals notify you once with nothing sent to the model. Pending requests survive compaction.
- **Goal holds:** A `hold` writes `latch/<lid>.hold.json` and blocks every tool call, reading files included, without needing sync (a stop lets an agent read and search files, except in Codex); unreadable files also deny. `release` removes it and notifies once. Holds persist across goal switches until released; holds and stop latches are independent, and stopping sharing lifts both.
- **Goal tree and pod awareness:** Starting context includes parent goal (with measures) and dependency goals; new versions of either send one short note to child sessions. PreToolUse records edits, reads, commits, and `::align task`/`::align claim` in `ALIGN_HOME/activity/<lid>.jsonl` (paths/text uploaded only with `--signals`, else hashes). Prompts receive at most one pod card (<= 300 chars) every 10 minutes (or sooner on file overlap; 0 bytes when unchanged), ending with ``The user can type `::align team` for details.``
- **Edit evidence and local conflict holds:** Edits count only on execution evidence (`PostToolUse` in this build's Claude Code plugin; file/reflog verification at next hook in Codex/older plugins, `src/hooks/evidence.ts`), so refused or failed edits are never reported. On the same machine, editing a file changed in the last 20 minutes by another same-goal session (and unread since) is held once with the reason; across teammates, overlapping or claimed edits receive a short note instead of a hold.

---

## Limits, accepted asks, drift notice, and past sessions

- **Limits:** Up to 5 limits (`must` / `must not` / `out of scope`) per goal version, quoted in the envelope (1,800-char budget with limits; clipped to 100 chars before dropping). Later limit changes arrive as deltas (`limits_seen` in `injected/<lid>.json`), re-listing all limits if more than one is added.
- **Accepted asks:** Sync revalidates `GET /api/v2/workspaces/:ws/asks` (ETag) into `feeds/asks-<ws>.json` (up to 200). Only *accepted* asks addressed to the goal's team (up to 5, newest first, <= 280 chars each) enter the envelope as quoted information (<= 2,200 chars for newly accepted updates). Open, declined, done, withdrawn, or other teams' asks never enter model context; `align team` prints open asks only in an interactive terminal.
- **Drift notice:** After each turn of a shared session with limits, the Stop hook checks the agent's last reply locally against each limit's verb, clause polarity, and contrast words (ignoring lists, quotes, questions, code, conditions, and goal titles/measures). Potential conflicts show *you* a `systemMessage` on the next prompt (up to 3 per prompt, 3 per limit per session, deduped by sentence digest). The notice uploads nothing, enters no model context and blocks nothing. Disable it, and questions, with `align config drift off`.
- **Questions to the goal's owner (after 0.5.0, proposed, off by default):** With `align config questions on`, a workspace owner's switch on, and the local supervisor running with steering (`align supervise up --steering`), a stretch of possible crossings in a shared session sends the goal's owner one question. It holds ids, the kind of evidence, counts and times: no text, file name or path. The answer reaches the agent's next turn once, marked as from the owner. A Switch goal answer moves the session only if you accept it.
- **Past sessions (`--past <days>`):** Shares metered sessions from the last 1 to 14 days whose recorded folders all fall strictly inside `<folder>` (after preview). Skips sessions with no folder, previously shared sessions, or deleted history (`epoch_overlap` refused by server).

---

## Allocation and steering

- Goals can carry versioned target shares of workspace agent time. The goals feed carries each active goal's trailing-7-day whole-percent share, gap (one decimal), hold state, and the workspace steering switch.
- With steering on, a shared session starting (or `/clear`ing) on a goal >= 10 points over target while another visible goal is >= 10 points under gets one context line naming both goals and shares (once per session; never on resume/compaction/stopped/held/on-hold goals; never names people; queued in `ALIGN_HOME/steering/` and uploaded with session key, goal ids, and whole percents only).
- Once a week on the first fresh session, a local-only user note summarizes the machine's unshared agent time over the last 7 days by folder (`ALIGN_HOME/unshared-digest.json`, never uploaded or sent to the model).

---

## Team budgets

- `align budget` reads the folder's goal team (or sole team) for this UTC month's budget, spend, forecast, and allowance left (list-price estimates; lower/upper bounds labelled `at least`/`at most`; unpriced requests counted), then makes a best-effort local cache refresh when sync is not holding its lock. Each month has its own budget: when this month has none and the last one had, it says what that was.
- `align budget request` files a monthly request that always waits for a person in Align (even within allowance), records the device, and notes Align cannot tell whether a person or agent ran the command. Never decides a request or grants authority.
- Sync refreshes up to 100 shared sessions per pass with rotation, caching attribution and team budgets for 5 minutes while directive change stamps are unchanged (at most 120 budget reads, 2-second cap per pass; cached snapshots in `budgets-cache/`, dedupe markers in `budget-shown/`).
- Hooks read only local files. When a fresh priced subtotal reaches 80% or 100%, each session's model gets one line and the person gets one of their own per computer and team, in a session they read (not `claude -p`, the Agent SDK or a background session), both with the amounts (`used $8.00 of $10.00 (80%)`) and only for the higher of the two when both are due (Claude Code can show the person-only warning on the next main-session tool call during a long turn; Codex uses next-prompt). A raised budget takes the note away, and it comes once more when the work reaches the threshold again. Model-context notes include no commands and grant no authority; only the person-only message names Spend and the request command.
- Visibility is restricted to team members and workspace owners (note: teams with fewer than three members can reveal one person's spend). Sign-out clears delivery markers; `stop-sharing` keeps them so re-sharing in the same month does not repeat a note.

---

## What `align install` changes

Copies `dist/` to a new folder in `ALIGN_HOME/bin/` (with `"type": "module"`) and points `ALIGN_HOME/bin/current` at it so hooks never run from a git checkout or a half-copied folder. `ALIGN_HOME/install.json` records installed files; `dist/build.json` tracks version, file hash, and writer generation (`gen`) so older builds warn on stderr and avoid clobbering newer `align.db` state while still enforcing stop latches and holds.

- **`--claude` (default):** Writes `$CLAUDE_CONFIG_DIR/skills/align/` (default `~/.claude/skills/align/`): `.claude-plugin/plugin.json` and `hooks/hooks.json` covering `SessionStart`, `UserPromptSubmit`, `PreToolUse` (`--post-tool-use`), `PostToolUse`, `PostToolUseFailure`, `Stop`, `StopFailure`, and, after 0.5.0, `Notification` (timeout 5). Loaded automatically by Claude Code (`align@skills-dir`); `settings.json` is untouched except migrating away older Align handlers (with timestamped backup).
- **`--codex` (default):** Adds `SessionStart`, `UserPromptSubmit`, `PreToolUse`, and `Stop` to `$CODEX_HOME/hooks.json` (default `~/.codex/hooks.json`) with a timestamped backup. Trust new hooks in Codex `/hooks`. `config.toml` is not edited.
- **`--dry-run` and `align uninstall`:** `--dry-run` writes nothing. `align uninstall` removes Align's plugin folder, Codex handlers, backups, counters, and budget/attribution caches, keeping `ALIGN_HOME` unless `--purge` is passed.
- **Workspaces on paired devices:** Devices reach workspaces ticked during approval, on invite acceptance, or later on the Devices page ("Give this device the workspace") with no re-login required.

### State directory (`ALIGN_HOME`, default `~/.align`, mode `0700`)

`config.json` (set `"default_workspace": "<ws id>"` if in multiple workspaces) · `credentials.json` (`0600`, includes `clock_offset_ms` when clock differs by >= 1 min) · `revoke.json` (`0600`, pending offline revokes) · `device_key` (Ed25519 PKCS#8, `0600`) · `device_secret` (32 random bytes, `0600`, never sent) · `align.db` (SQLite WAL) · `rules.json` · `hot/` · `injected/` · `latch/` · `spool/` · `feeds/` (`<ws>.json`, `activity-<ws>.json`, `asks-<ws>.json`) · `drift/` · `steering/` · `context-cost/` · `budgets-cache/` · `budget-shown/` · `unshared-digest.json` · `unshared-shown.json` · `me.json` · `last-sync.json` · `logs/`

---

## Opt-in off-machine flows (model checks, excerpts, decision models)

Nothing below runs unless you explicitly opt in (and, where noted, your workspace allows it):

- **Model limit checks (`align data-sharing model`):** When opted in and permitted by the workspace, the CLI checks completed turns after sync using the workspace owner's decision service address (HTTPS, or loopback HTTP in local mode, authenticated with `ALIGN_DECISION_WORKSPACE_KEY`). Run `align data-sharing model preview` and confirm with the printed command to allow that recipient for the workspace; re-run preview if the address changes. The recipient receives the last assistant reply up to 2,000 UTF-8 bytes, selected limit wording and types, and fixed questions. Inspect evidence with `align analysis show <session>`, mark false positives with `::align drift wrong`, and stop requests anytime with `align data-sharing model off`. Sharing a finding with Align also requires turning derived results on in the browser (`align data-sharing results on` prints the page), a local Align server, and workspace permission.
- **Deliberate excerpts (`align data-sharing excerpts`):** Run `align data-sharing excerpts on` and turn excerpts on at the page it prints, list eligible recipients with `align excerpt readers <session>`, locate a completed turn's `root` via `align analysis show <session> --json`, and save the exact selected prompt or reply text (matching line breaks) to a file. Preview with `align excerpt preview <session> --turn <root> --file <path> --reader <id> --purpose "<purpose>" --hours <n>` (up to 5 named readers, 1 to 168 whole hours), then confirm within 10 minutes by re-running with `share` and `--confirm <code>`. The sharer and named readers can view the excerpt on the workspace's Sessions page, and the sharer can revoke it there. `align data-sharing excerpts off` stops new uploads.
- **Goal-suggestion decision model (`align data-sharing decision-model`):** `align data-sharing decision-model on [typesafe|openai|google]` sends your first prompt, branch when known, saved repository alias, and eligible goal IDs and titles to the named provider using your own key (`ALIGN_DECISION_TYPESAFE_KEY`, `ALIGN_DECISION_OPENAI_KEY`, or `ALIGN_DECISION_GOOGLE_KEY`). `align data-sharing decision-model on workspace` opts in to the address set by a workspace owner in People.

---

## Privacy rules in code

- Hooks read only local state, never the network or credentials, and exit within 300 ms of getting the app's event. After 0.5.0, a prompt, a new session in a shared folder, or a tool call after 15 quiet seconds may wait up to 1.5 seconds more for the newest plan, which a separate process reads. The sole transcript read in hooks is the Stop hook's local drift check, which stores no text. Stops and goal holds block tools even if sync never ran; a stop lets an agent read, except in Codex.
- A shared session's own key and its repo key are HMACs with a secret that never leaves this computer. Folder rules are never sent; titles are sent as `null`. Branch names and repo-relative paths are uploaded only with `--signals`.
- Without `--signals`, activity carries `repo_id` and `path_hash` in their place. These are plain SHA-256 hashes, `repo_id` of the workspace id and the git remote, `path_hash` of `repo_id` and the path, because teammates' computers must compute the same value to see that they touch the same file. They have no secret, so someone who can read your workspace's activity and guesses a remote and a path can check the guess.
- A file counts as the agent's when one of its tools changed it, or when it changed while one of the session's turns was running, so a file you change in the folder at that moment counts too. What you change at any other time is not sent.
- Everything reaching the model passes through the same sanitizer within strict character budgets: ratified goal envelope (<= 1,200 chars, or 1,800 with limits), a note about a changed goal (<= 300 chars, with the goal's title, measures or limits in full after it when they don't fit), team's accepted asks (<= 2,200 chars, quoted), Align-worded requests with sender note quoted as data, pod card/notes (<= 300 chars), and at most one steering line per session (<= 320 chars), and 0 bytes when unchanged. Other people's free-text task labels, commit subjects, and claim reasons never enter model context; they appear only in `::align team` and `align team`.

---

## Development

| Command | What it does |
| --- | --- |
| `npm install` | Installs the packages |
| `npm run build` | Compiles TypeScript into `dist/` |
| `npm test` | Builds, then runs `test/*.test.ts` with temporary folders and a stand-in server on this computer |
| `npm run test:confirm-helper` | Tests the macOS Touch ID helper and the agent's confirmations |

Overridable environment variables for tests and dry runs: `HOME`, `ALIGN_HOME`, `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `ALIGN_SERVER`, `ALIGN_NO_AUTOSTART=1` (stops hooks from spawning sync), and `ALIGN_ALLOW_UNSUPPORTED_NODE=1` (bypasses the Node 24+ guard for older test machines, unsupported in production).
