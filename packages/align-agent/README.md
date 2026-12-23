# `@liminal/align-agent`

[Align README](../../README.md) · [README translations](../../docs/i18n/) · [Getting started](../../docs/user/getting-started.md) · [Operations](../../docs/OPERATIONS.md) · [Wire contract](../../docs/v2/WIRE.md) · [Harness facts](HARNESS_FACTS.md)

The local CLI and coding-app integration for Align (`0.5.0`): the `align` CLI, offline hooks across Claude Code, Codex, Antigravity, Cursor, Gemini CLI, and OpenCode, local transcript metering, multi-provider BYOK reviews (Anthropic, OpenAI, or local OpenAI-compatible endpoints), zero-Docker (`patch_worktree`) and sealed-container undoable sandbox edits with macOS Touch ID or Linux/SSH Ed25519 TTY approval, Teammate inbox coordination (`/app/inbox` and `/app/h/<token>`), and the optional Align background service.

- **Zero runtime dependencies** (Node.js 24+: `node:sqlite`, `node:crypto`, `fetch`).
- **No daemon required for workspace sync:** hooks read only local files and, at most every 10 to 30 seconds, start a short `align sync` in the background that makes one pass and exits. The optional Align background service (`align supervise`) runs in the foreground or as an opt-in background user service.
- **Local-first privacy:** provider traffic never passes through Align. Sessions stay private until you share one, and only shared sessions ever reach the server.

**Contents:** [Quick start & install](#install) · [Isolated reviews & Teammate inbox](#isolated-code-reviews-sandbox-edits-and-teammate-inbox) · [Commands](#commands) · [How updates reach a session](#how-updates-reach-a-session) · [Local supervision](#align-background-service-local-supervision) · [Session analysis & sharing](#session-analysis) · [Team budgets](#team-budgets) · [State & privacy rules](#privacy-rules-in-code) · [Development](#development)

---

## Install

Requires **Node.js 24 or later**.

### From a local checkout

```sh
cd packages/align-agent
npm ci && npm run build
node dist/cli.js install
node dist/cli.js login --dev      # local server at http://127.0.0.1:3100
```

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

- `align login` prints a link to Align's device page with its code filled in: press **Look up**, check the code matches, tick the workspaces, press **Approve**, and keep the terminal open until it says `Signed in as` you.
- Run `align` later as `~/.local/bin/align` or add `~/.local/bin` to your `PATH`. Hooks do not need it on `PATH`; they run the copy in `~/.align/bin/current`.
- Server selection: defaults to the hosted server (`https://align-pg-draft.fly.dev`) unless told otherwise. Pass `--server <url>`, pass `--dev` (or `ALIGN_DEV=1`) for `127.0.0.1:3100`, or set `ALIGN_SERVER=<url>` to override both. A server saved by an earlier login is kept.

<details>
<summary>Publishing a release (founder only)</summary>

1. Once, in repository settings, enable **immutable releases** (Settings -> General -> Releases -> "Enable release immutability"), so a published release's assets and tag cannot be changed or replaced afterwards.
2. In Actions, run **agent-release** on `main`. It stops unless **app-tests** has already passed on that exact commit, so wait for main's run to finish. It then typechecks, tests, runs `npm pack`, attests build provenance, and uploads the tarball, the Touch ID helper, their checksums and the filled-in Homebrew formula as an artifact (creating no tag or release).
3. Download and verify the artifact (must be attested from this workflow on `main`):
   ```sh
   gh attestation verify liminal-align-agent-<version>.tgz --repo liminalworksinc/align \
     --signer-workflow liminalworksinc/align/.github/workflows/agent-release.yml --source-ref refs/heads/main
   shasum -a 256 -c liminal-align-agent-<version>.tgz.sha256
   ```
4. Create release `agent-v<version>` from that commit with every file of the bundle the summary lists as its assets, then publish it.
5. In one PR, set every pin that names a release. The run's summary prints each value:
   - `AGENT_RELEASE` in `lib/paste-lines.ts` (`{ version, sha256 }`) and the build commit in its comment: the line the Apps tab shows.
   - `PINNED_RELEASE_VERSION`, `PINNED_TARBALL_SHA256` and `PINNED_HELPER_SHA256` in `scripts/install.sh`: what `--cli-only` and the Touch ID helper download.
   - `PINNED_RELEASE_COMMIT` in `scripts/install.sh`: the commit the tag points at. The default install checks out that tag and refuses any other commit.
   - The Homebrew tap: replace its `Formula/align.rb` with the `align.rb` from the run's artifact.

   `scripts/test-install.sh` fails when `lib/paste-lines.ts` and `scripts/install.sh` disagree. Until the PR merges, people keep getting the previous release. The new release's own checkout still names the previous CLI version on its Apps tab, because the pins are set after the tag.

</details>

---

## Isolated code reviews, sandbox edits, and Teammate inbox

Turn on local coordination on macOS or Linux with `align on` to run multi-provider BYOK code reviews (Anthropic, OpenAI, or local OpenAI-compatible endpoints) or undoable sandbox edits (`patch_worktree` zero-Docker Tier 1 or sealed-container Tier 2) from your coding app, and to exchange reviews and edit requests through **Teammate inbox** (`/app/inbox` and zero-bytes-at-rest `/app/h/<token>` handoff invites):

```sh
align on --provider anthropic   # or openai (the default), or openai-compatible with --base-url and --model; asks for that provider's API key and sets up approval, the sandbox and Teammate inbox
                          # on Linux, add --allow-software-key: approvals are signed with a key kept in a file, because there is no Touch ID
align supervise up        # the background service the reviews and the inbox use; leave it running
align status              # check identity, sync, hooks, limits, and saved permissions
align doctor              # check local stores, harness hook probes, and approval key status
align ask <email> [--files <path>...] "<summary>"  # create a /app/h/<token> handoff link: a redacted review, or --change or --message
align sent                # list the reviews, edits and teammate requests sent off your computer (alias: align receipt); shared-session data is not in this list, see align sessions
align sent --show <sha>   # inspect the exact bytes of one transfer
align sent --share-card [sha256]  # print a zero-code Markdown PR safety receipt
align undo --cwd <dir>    # reverse the most recent sandbox edit applied in a repository
align permissions         # list saved permissions (`align permissions remove` or `align revoke` to end one)
align limit 25            # set the daily spending limit in USD
align pause               # immediately stop new requests and running sandboxes
align resume              # allow new requests again (confirmed with Touch ID / Ed25519 TTY)
align inbox               # view teammate reviews and edit requests (`align approve`, `align decline`, `align withdraw`)
align drafts <person> on  # save a teammate's edit requests on a new `align/*` draft branch without touching your working files
align off                 # end all saved permissions and stop every isolated sandbox
```

Every transfer and action is confirmed locally via macOS Touch ID (Secure Enclave P-256) or Linux/SSH Ed25519 TTY software key (WebAuthn passkeys are used for browser sign-in) unless covered by a saved permission you created, runs inside an isolated zero-Docker `patch_worktree` or sealed container sandbox, and is logged locally. The older `align v3 <subcommand>` prefix remains available as a compatibility alias for all of these commands.

---

## Commands

### Local coordination and Teammate inbox

| Command | Description |
| --- | --- |
| `align on [--provider <openai\|anthropic\|openai-compatible>] [--base-url <url>] [--model <id>] [--key-file <path>] [--allow-software-key] [--skip-image] [--no-requests]` | Turn on macOS Touch ID or Linux/SSH Ed25519 TTY approval, BYOK provider, zero-Docker or sealed-container sandbox, and Teammate inbox. `--provider` defaults to `openai`; `--base-url` is for `openai-compatible`; Linux needs `--allow-software-key` |
| `align off [--forget-keys]` | End every saved permission and stop running sandboxes |
| `align pause` / `align resume` | Immediately pause or resume new requests and sandboxes |
| `align ask <email> [--change \| --message] [--workspace <name\|id>] [--files <path>...] [--cwd <dir>] [--hours <n>] "<summary>"` | Send a redacted review, edit request, or message to a teammate through a zero-bytes-at-rest `/app/h/<token>` handoff invite link. The person at the computer approves each one in the Align window first |
| `align sent [--since <hours>h\|<days>d] [--conversation <id>] [--json]` | List the reviews, edits and teammate requests sent off your computer (alias: `align receipt`). Shared-session data is not in this list: `align sessions` shows which sessions are shared |
| `align sent --show <sha256>` | Print the exact bytes of one transfer |
| `align sent --share-card [sha256]` | Print a zero-code Markdown PR safety receipt for a transfer |
| `align undo [--cwd <dir>]` | Reverse the most recent sandbox edit applied in a repository |
| `align permissions` | List saved permissions (`align permissions remove` or `align revoke` to end one) |
| `align limit <dollars>` | Set the daily spending limit in USD |
| `align inbox [--json]` | View teammate code reviews and edit requests (also on `/app/inbox`) |
| `align approve [<id>]` | Answer a teammate request (`rq_...`), or sign an approval a coding app is waiting for on Linux or over SSH (`ap_...`) in your own terminal. Without an id, list the ones waiting |
| `align decline <id>` / `align withdraw <id>` | Decline a teammate request or a waiting approval, or withdraw a request you sent |
| `align drafts <name or email> on\|off` | Save a teammate's edit requests on a new `align/*` draft branch without touching working files |
| `align v3 <subcommand>` | Compatibility alias for the commands above |

### Pairing, sessions, and goal sharing

| Command | Description |
| --- | --- |
| `align login [--server <url> \| --dev] [--name <name>]` | Device flow with key-bound tokens; names your other paired computers |
| `align logout` | Revokes this computer, wipes tokens and device key, and stops shares (sessions stopped or held from the web stay blocked until re-shared and lifted; offline revokes complete on the next `align sync` or `align login`) |
| `align status` | Identity, last sync, hooks + hash, outbox, unpriced count and the models without a price, and context characters added |
| `align sessions [--all] [--json]` | Local sessions, tokens, basis, and list-price estimate (offline) |
| `align goals [--workspace <name\|id>] [--refresh]` | Cached goal feed |
| `align share --dir [folder] --workspace W --goal G [--signals]` | Share every new session started in a folder (rule stays local) |
| `align share --dir <folder> --past <days> --workspace W --goal G [--signals] [--yes]` | Also share that folder's metered sessions from the last 1 to 14 days from their start |
| `align share <session\|--latest> [--cwd [dir]] --workspace W --goal <ref\|none> [--alias <name>] [--from start\|now] [--yes]` | Share a single session toward a goal |
| `align unshare --dir [folder]` / `align rules` | Remove a folder rule / list folder rules |
| `align stop-sharing <session>` | Keep future usage local |
| `align delete-history <session> [--yes]` | Server hard delete from any paired computer; totals change |
| `align bind <session> --goal <ref\|none>` | Rebind a session at the next prompt (root turn) |

### Team awareness, directives, allocation, and budgets

| Command | Description |
| --- | --- |
| `align team [--cwd <dir>]` | Work in flight toward this folder's goal and related goals, plus asks of your teams (offline; alias `align pod`; open asks shown only in a terminal, never where an agent may read them) |
| `align asks [--workspace W] [--all] [--json]` | Asks of your teams and your own asks from cache (offline) |
| `align requests [--all] [--json] [--session <s>]` | Requests sent to your sessions and their answers (offline) |
| `align requests accept\|decline <id> [--session S]` | Answer a request; receipt goes to the sender |
| `align latch status` | Stop latches and goal holds issued from the web |
| `align allocation [--workspace W] [--week YYYY-MM-DD] [--refresh] [--json]` | Agent time per goal against its target, plus this machine's local-only unshared share |
| `align stamp <commit>` | Which goal version an agent had in context when it made a commit, from this computer's record (offline) |
| `align data-sharing commits [on\|off]` | Read the notice about recording commits, accept it or decline it, for one workspace (`--workspace <name>`). Nothing about a commit is recorded until a person accepts. Confirming a share doesn't accept it: a person is asked separately afterwards, once per workspace. `::align commits` shows it in a session and `::align commits yes` then accepts it (in Claude Code; from Codex, use the terminal command). `off` always works; records already sent stay until 13 months after their session ends or until you delete its shared history |
| `align stamp pr [--base <branch>] [--title]` | One line about this branch's commits to paste into a pull request. Posts nothing; leaves out goal titles unless asked |
| `align steering status [--workspace W]` | Steering switch, lines shown this week, and lines waiting to report |
| `align budget [--team <name>] [--workspace <name\|id>]` | Show this UTC month's team budget, burn, forecast, and allowance left |
| `align budget request --amount <USD> --reason <text> [--goal <ref>] [--team <name>] [--session <ref> ...]` | File a monthly budget request that waits for a person in Align |

### Hooks, settings, sync, and diagnostics

| Command | Description |
| --- | --- |
| `align install [--claude] [--codex] [--antigravity] [--cursor] [--gemini] [--dry-run]` | Install hooks for detected coding harnesses (Claude Code, Codex, Antigravity, Cursor, Gemini CLI, plus OpenCode adapter) |
| `align uninstall [--purge]` | Remove hooks (`--purge` also revokes this computer and removes its key) |
| `align sync` | One pass: spool, transcripts, outbox, directives, upload (exits 1 naming server if unreachable) |
| `align config [drift on\|off]` | Local settings (drift notice on by default) |
| `align config questions on\|off` | Let this computer ask a goal's owner when a shared session may be crossing a limit (off by default; only a person can turn it on) |
| `align questions [withdraw <id>]` | List the questions this computer sent, or take one back |
| `align data-sharing` | Inspect and manage local analysis, decision model, and excerpt opt-ins |
| `align analysis show\|delete <session> [--json]` | Inspect or delete local turn analysis and limit findings |
| `align doctor` | Health checks plus hook latency |
| `align audit [--last <n> \| --days <n>] [--show-text] [--json]` | Read your own recent sessions locally and print what you keep repeating and where you may have corrected the agent, with one change to try |
| `align audit --since <YYYY-MM-DD> [--days <n>] [--rule "<instruction>"] [--json]` | Compare equal periods before and after the day you changed something, to see whether you repeat an instruction less |

### Inline session commands

Type these directly inside a Claude Code or Codex prompt. They are answered locally by the hook and never reach the model:

`::align status` · `::align goals` · `::align share [--dir] [--signals] [goal]` (then `... confirm`) · `::align bind <goal>` · `::align unshare [--dir]` · `::align task <label>` · `::align claim <file> [what for]` · `::align team` · `::align requests` · `::align accept <id>` · `::align decline <id>` · `::align question withdraw` · `::align dismiss` · `::align not this` · `::align quiet` · `::align suggestions on` · `::align drift wrong [limit id]` · `::align drift missed`

---

## How updates reach a session

1. A hook fires (`SessionStart` always; `UserPromptSubmit` at most every 10 s; `PreToolUse` at most every 30 s) and starts `align sync --hook` detached, then returns. The hook itself never touches the network.
2. The sync pass reads new transcript lines, uploads usage for shared sessions, fetches new directives by cursor, writes them to local files (`hot/`, `latch/`), and exits. A lock file prevents overlapping passes.
3. The next hook reads those files: a goal change enters context at the next prompt as a short delta (in Cursor, after the next tool call); a stop or goal hold makes the next tool call fail closed.

A goal change, request, stop, or hold issued from the web lands within one sync interval, at the next prompt or tool call.

---

## Align background service (local supervision)

The same `align` build can keep a local execution ledger and show session briefs through the optional Align background service (`align supervise`).

### Setup and MCP registration

- Run `align install` for shared Claude Code and Codex hooks, then `align supervise install` for the local runtime and MCP registration. Start in the foreground with `align supervise up`, or pass `--start` during installation to activate the background user service. Check health with `align supervise brief` or `align supervise doctor`. Stop it with `align supervise stop`, however it was started. Your ledger and rules stay.
- Stores its ledger in `~/.align-local` by default (override via `ALIGN_SUPERVISION_HOME`, including when launching your coding app). The CLI and optional stdio MCP command `align supervise mcp-stdio` connect over the user's private Unix socket (a named pipe on Windows; see [Windows](#windows)).
- Registers local MCP as `align-supervise` in detected Claude Code, Codex, and Antigravity installs alongside any hosted `align` MCP (pass `--no-mcp` to skip). Also registers passive hooks for detected Antigravity and OpenCode installs.
- Workspace hooks decide stop and hold first, then forward passive observations when the background service is running. Supervision reads supported local transcripts and captures prompts, tool arguments, and results into the local ledger (briefs, execution history, spend, steering provenance, and retention); workspace sync keeps its own sharing rules.
- **What is waiting on you:** every two minutes the background service asks `claude agents` which Claude Code sessions are blocked, and the brief lists each as waiting on you with what it says it needs (Claude Code's own job record, else the closing ask of its last reply). A session held by a usage or rate limit is listed as that, not as a question. It only reads, and nothing leaves this computer; `ALIGN_BLOCKED_PROBE=0` turns it off.
- **Projects:** Agents can list projects over the installed service; only `align supervise project` changes them.

### Guardrails, steering, pause, and wake

- **Guardrails (`--guardrails`):** Pass to `align supervise up` or `align supervise install` to enforce local rules in Claude Code, Codex, Cursor, Gemini CLI, Antigravity, and OpenCode. Without `--guardrails` nothing enforces a rule; `guardrail add` and `list` say so. Workspace stops and goal holds take precedence. A goal's own limits are not rules: they reach the agent as context and block nothing. Manage rules via `align supervise guardrail list|add|remove|check`, for example:
  ```sh
  align supervise guardrail add '{"scope":"session","target_id":"SESSION_ID","enforcement":"block","rule_type":"deny_git_push"}'
  ```
  Before a tool call that a `block` rule could cover, the hook waits for the Align background service inside its 300 ms deadline. If the service is off, too slow, or gives a reply the hook cannot read, the action is not run, and the agent is told that Align could not check the rule, not that the rule was broken. So an allowed action is sometimes blocked while the service is busy or stopped; `align supervise doctor` shows whether it is running, and `align supervise guardrail remove` works without it. If the database cannot be opened, stop the service and run `align supervise uninstall`: it turns block rules off and keeps the history. Rules with `"enforcement":"observe"`, and sessions no block rule names, are never blocked this way. A custom adapter follows this when its app obeys the `deny` the adapter prints. A custom adapter that sends no session id is checked by its folder, and is blocked when a block rule names one of that app's sessions.

  Block rules guide an agent; they are not a security boundary. An agent runs as you, so a process it starts can remove a rule, stop the service, or change the files this check reads (`block-rules.json` in the supervision folder). Codex hosted tools, such as web search, never reach this hook, so no rule covers them. A rule on a repository also covers its linked worktrees, and commands from elsewhere that act on it (`cd <repo> && git push`, `git -C <repo> push`). Push and path rules read the command the agent wrote and what it makes run: variables, functions, shell and git aliases, shell scripts, `make` targets, package scripts, git hooks, and code for Python, Node, Perl or Ruby. The reason says where the action was found, such as `(in ./deploy.sh)`. Rules catch ordinary commands. They are not a sandbox: a program that builds the action while it runs is not caught, and neither is one inside a compiled program, an imported module, a script over 128 KB, a script nobody can read before it runs (`curl ... | sh`) or a command on another machine. Path rules know a list of common programs (such as `cat`, `cp`, `rm`, `tar`, `curl` and git); a file opened by any other program is not seen. In-place editors are covered when the file is named: `sed -i`, `prettier --write`, `eslint --fix`, `black`, `yq -i`, `patch`, `sponge` and `ex`. Others, such as `ruff`, `gofmt -w`, `rustfmt` and `isort`, are not, and neither is a formatter run on a folder above the protected one. A script that holds a covered action is blocked even when that run would skip it. A `deny_cmd_pattern` rule matches only the command as typed. When a rule names branches and Align cannot tell which branch a push updates, the push is blocked and the reason says so. For a branch that must not be pushed to, use branch protection on the git host.
- **Local steering (`--steering`):** Queue local messages via `align supervise steer '{"target":"SESSION_ID","mode":"next_turn","message":"Confirm the result before continuing."}'`. Modes: `next_turn`, `mid_turn_advisory`, `mid_turn_interrupt` (can deny a tool call; Antigravity and OpenCode can also deliver in next-turn context), and `stop_gate` (can continue once; OpenCode uses its local plugin client's asynchronous prompt). Every mode is yours when you run the command yourself at your terminal. Run from a shell with no person at it (an agent's shell), or sent with the `align_steer` MCP tool, the message goes as a message from another agent session: an interrupt is sent as `mid_turn_advisory`, a stop gate as `next_turn`, and guardrails, `force` and an answer to a session's question are left out. A session under a session or workstream lock of design only or draft only cannot run `align supervise steer` or `align supervise wake`. Receipts record hook output or client acceptance; if a hook times out or a receipt is lost, a later eligible hook can deliver it. Workspace stops and holds retain precedence.
- **Local pause and control:** Pause a known session with `align supervise control '{"session_id":"SESSION_ID","action":"pause","reason":"Review the result"}'`; use `resume` or `cancel_pending_steer` to reverse. A local pause blocks tools even while the background service is offline (Claude Code and Codex also block prompt submission; Antigravity and OpenCode show the pause in prompt context). A managed installation adopts the previous service's private pause records.
- **Wake (`--wake`):** After queuing steering, run `align supervise wake <message-id>`. Delivers when safe after checking workspace stops, goal holds, and local pauses; otherwise returns a receipt explaining why it remains queued. Live Claude relay requires the target app to accept incoming session messages; OpenCode uses its recorded loopback server; Antigravity receives queued messages at its hooks.

### Custom adapters, provider proxy, and OTLP ingress

- **Custom adapters:** Manifests live in `~/.align-local/adapters/*.json` and register under `align-supervise`. Use `{{node}}` and `{{mcp_stdio}}` for stdio entries, or `{{mcp_url}}` for HTTP entries (token-protected loopback port, default `4199` or `ALIGN_PORT`; refuses requests if the HTTP config is no longer private). Route custom hooks via `align supervise adapter-hook <id> <event>` with native hook JSON on stdin (set `ALIGN_SUPERVISION_HOME` or `--home <dir>` for nondefault homes).
- **Provider proxy and OTLP (`--proxy`, `--otlp`):** Enable independently on `up` or `install`. Loopback listener defaults to port `4200` (override with `ALIGN_INGRESS_PORT`); credentials save to `ingress.json`. Get private URLs with `align supervise ingress-url <target>` (`anthropic`, `openai`, `google`, or `otlp`).
  - Provider clients keep their normal API credentials; override upstreams via `ALIGN_UPSTREAM_ANTHROPIC`, `ALIGN_UPSTREAM_OPENAI`, or `ALIGN_UPSTREAM_GOOGLE` (managed service reads private `ingress-overrides.json`). The proxy streams responses and records local usage, system context, and tool names while excluding auth headers from the ledger.
  - For OTLP traces, set `OTEL_EXPORTER_OTLP_PROTOCOL=http/json` and `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` to the `ingress-url otlp` URL (accepts plain JSON or gzip).

### Mission Control

Mission Control is the part of the background service that follows missions (a piece of work, its folder and branch, and the sessions working on it), holds an agent's sends and pushes for your approval when a lock or boundary says so, and shows all of it in one place. It runs inside `align supervise up` (or the managed service) and makes no model call. What it records stays in the supervision home on this machine.

It is off until you turn it on with `align mission enable`. While it is off, the service checks no watch, keeps no cloud lease, runs neither `gh` nor `gcloud` for Mission Control, shows no notice, does not use Slack, and gives agents none of the mission tools. A coding app that asks for them is told that Mission Control is off and that a person can turn it on. Locks, boundaries, `align top`, `align open`, `align audit --spend`, `align lane` and the brief work either way.

- **In a terminal:** `align top` shows what needs your call, the active missions, today's external receipts and resources, and refreshes every second (`--interval 5s` changes that). `--once` prints one screen and exits, `--json` prints the state, `--ascii` and `--no-color` change how it draws, and `--offline` shows the state the background service saved while it is not running, with every action off. Keys: `j` and `k` move, Enter shows details, `h` the handoff notes, `c` turns On a Call on or off, `p` pauses the mission, `P` gives it a Mission Pass for 24 hours, `a` and `d` approve or deny the selected held send, `o` opens the browser page, `?` shows help and `q` quits. Anything that loosens a lock asks for your approval the same way the command line does. The service cannot tell you from a program running as you on `align top` or the browser page, so what you tighten there counts as an agent's: a call turned on there pauses sessions but does not hold your alerts, and a lock set there ends after 2 hours. `align fleet call on` and `align mode` in your own terminal make them yours.
- **In a browser:** `align open` opens the same view in your browser. The background service serves it on `127.0.0.1` only; it is not the web app that `align start` runs. The link works once, for 60 seconds. `align open --print` prints the link instead of opening a browser, and `align open --stop` closes the page; it also closes by itself after 30 minutes without use.
- **Turning it on:** `align mission enable` starts Mission Control in the running service within a few seconds and gives agents the mission tools (`align_audit`, `align_handoff`, `align_delegate`, `align_mode`, `align_sent_log` and `align_watch`). It is for a person only and is confirmed with your approval key. It switches each MCP registration that `align supervise install` made to `align supervise mcp-stdio --profile mission` (an HTTP registration gets `?profile=mission`); hooks, the service and the runtime are not touched, and running sessions pick up the change when they restart. An agent cannot turn it on: the service checks the signed approval itself. `align mission disable` stops it and switches the registrations back (anyone may run it) and `align mission status` shows the switch. `align mission list`, `show` and `archive` list, show and hide missions (`show`, like `align lane list`, says when a session has stalled, as the brief does), and `align handoff` prints a mission's verified handoff to paste into another coding app.
- **Locks:** `align mode design-only|draft-only|gated` limits what the agents of a session, a mission or a repository may do. `align boundary add` holds sends or pushes for your approval, or blocks listed terms, secrets, local paths or destructive commands (such as a force push to a protected branch or `rm -rf` outside the folders you allow). `align mission pass` lets agents on a gated mission do local work without asking for a while, and `align fleet call on` pauses network-heavy sessions while you are on a call. A held send waits for `align approve-action <id>` or `align deny-action <id>`; `align sent --pending` lists what waits. Align holds a send only when it can read all of it: `git push REMOTE BRANCH`, `gh pr comment|create|edit|review|merge|close`, `gh issue comment|create|edit|close`, `gh release create` with named files, `gh api` with fields in the command, `curl` with one address and one body, `npm publish` in the package's folder, `scp` or `rsync` of named files, or one call of a connected app. Every other send is refused, and the reason says how to write it, for example `--body-file notes.md` in place of `--body "$(cat notes.md)"`, or the send in a call of its own. A send is also refused when a settings file or a variable that can change its content or address cannot be read in full, such as an unusual `gh` `hosts.yml` or an `npm_config_userconfig`. The approval screen lists every part: the full address, each header's name, each body part, each file with its name, size and hash, and the commits a push carries. An approval covers one send. If the command, a file, the address or the commit changes, the send is held again. In gated mode a script that pushes or sends is refused too. Anyone, an agent included, may tighten. Loosening (ending a lock, approving a send, a pass) is for a person only and is confirmed with your approval key: Touch ID on a Mac, a key you unlock in the terminal on Linux (the first time, add `--allow-software-key`). Approve only what you started. `align advanced` lists every option.
- **What your agents spent:** `align audit --spend` reads local files only and shows what your agents spent, where and on which models over a window (`--window 7d` by default, from 1m to 365d), with what to change. `--json` prints it as JSON, `--cold` reads every transcript again, and `--mission <mission id>` narrows it to one mission. `align focus set <focus key> <percent>` sets the share of spend you aim for on a focus key, and the audit shows the drift from it (`align focus list`, `align focus clear <focus key>`).
- **Reports for other people:** `align audit --pr-receipt` (a pull request receipt) and `align audit --rubric` (a review with three sections) cover this repository, or one mission with `--mission`, and leave out other projects and machine paths. Which sessions belong to the repository comes from the Align ledger, so both need it (with `--cold` and no ledger they stop with exit 1), and requests in transcripts whose sessions the ledger never recorded are left out and counted in a "Not counted" line. `align update <mission> --for cofounder|team|pr|jira` writes a status update for a mission from what Align recorded; it does not update Align. Its window is `--window 24h|7d|30d` (30 days by default for `pr` and `jira`, else 7). Both check the text against your blocked terms (`align boundary add` with `--terms`) first: a text that holds one is not printed (exit 3) unless you add `--redact-blocked`, which replaces each term with `[removed]`. Operator jargon you list in `updates.json` in the supervision home (`{ "strip_terms": [...] }`) is taken out. `--for jira` also saves the review as JSON under `updates/<mission id>/` in the supervision home; each save deletes that mission's saved reviews older than 90 days.
- **Posting a receipt:** `--post-pr <n>` (with `align update --for pr`, `align audit --pr-receipt` or `align audit --rubric`) posts the text as one comment on pull request `<n>` of the repository on `github.com`, and edits that same comment on the next post. It is for a person only and is confirmed with your approval key over the exact text printed. The post runs your own `gh`, under your login; the text goes to `gh` on its input, never on its command line. The post is recorded with your other external receipts (`align sent --external`).
- **Disk space:** `align clean --preview` lists the build cache folders (`.next`, `dist`, `target`, `__pycache__`, `node_modules/.cache`) in the repositories Align saw in the last 30 days, with their sizes, and deletes nothing. `align clean --caches` deletes the ones git ignores and tracks no file in. `align clean --archive-to <folder>` packs each finished lane folder and each archived mission's folder (a checkout with its `.git` folder; a lane's history stays in its repository) into `<folder>`, checks the archive, then removes the folder. `<folder>` must be yours and writable by no other account (a shared folder such as `/tmp` is refused), because the archive becomes the only copy. A folder with uncommitted work, a commit that is on no remote (on a branch or on a detached checkout), another worktree depending on it, or a session in the last 7 days is kept. Both print the list first and are for a person only, confirmed with your approval key over that list.

### Watches and phone approvals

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
- **Slack:** Nothing until `align remote slack setup`. After it, the service connects from your machine to `slack.com` with your app's tokens. A card shows the channel of the held send, a masked recipient, the subject with secrets and email addresses removed, the names of the parts it leaves out, and which checks held it. A card or alert never carries the body of a send, text from a watched file, or a CI log.
- **An automatic fix:** The log lines go to the local session with secrets scrubbed, and from there to that session's model provider like anything else the agent reads.
- These features send nothing to the Align server.

Turning parts off:

- **One watch, or one lease:** `align watch cancel <watch-id>`. Cancelling a watch a person set, or a lease, asks for your approval key (on Linux with no key yet, add `--allow-software-key`). On Windows, where Align has no approval key yet, such a watch cannot be cancelled and ends at its own end time; an agent's watch can be cancelled there.
- **Slack:** `align remote slack off` (anyone may run it, an agent's shell included); `--forget` also deletes the settings and the tokens from this computer. When the running service was connected to Slack and finds it switched off, it tells you once on the desktop and the terminal badge, within about 30 seconds. It posts nothing to Slack about it, and a service that was not running at the time, or is restarted before it notices, says nothing.
- **Automatic failover:** `align mission failover <mission id> --auto off`.
- **All of it:** run `align mission disable`. The running service stops within a few seconds. To keep it off for one service even while mission mode is on, start it with `align supervise up --no-mission-control`, or with `ALIGN_MISSION_CONTROL=0` in its environment; for the managed service, run `align supervise install --no-mission-control` (or run the install with `ALIGN_MISSION_CONTROL=0` set), which writes the switch into the service's arguments, so to change it later, uninstall and install again. Watches can still be added while it is off, but nothing checks them, and `align watch add` says so.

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
- **Watched files on a slow disk.** The service reads a watched file with blocking calls on the same thread that answers hooks. A file on a network folder that stops answering holds hooks up for as long as the folder hangs: an observation is dropped after 75 ms and a call under a lock is refused after 1 second. `align watch add --file` prints a note when the file is on a different file system than your home folder (another volume, a mounted drive or a network folder); it cannot tell whether that file system is a network folder.

### Windows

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

Align and your coding agents run as the same user on this computer. Align makes the easy ways around it fail, and puts back or reports what it can, but it cannot stop a program running as you that sets out to defeat it:

- **Programs that run as you.** A script an agent writes and runs (for example `node fix.mjs`) can open the ledger or the approvals folder without naming either, so the hook sees only `node fix.mjs`. The service puts a deleted or changed lock back within about a second and sends a high notice, but the agent's calls in that second are not stopped, and other changes to the ledger are not undone.
- **Hooks removed from a coding app's settings.** An agent can remove Align's hooks from Claude Code, Codex, Cursor, Gemini CLI or Antigravity settings. After that no tool call reaches Align. `align supervise doctor` reports a missing hook.
- **The background service stopped.** While it is stopped, nothing puts a deleted lock back; the hooks enforce only what the lock file in the supervision home holds, and that file is in your home. A way of stopping the service that Align does not recognize (a signal sent from a script) is not refused. When the service starts it records which approval key is set up (in `approvals/pin.json` in the supervision home) and sends a high notice if the key is not the one it recorded last time; a program that replaces both the key and that file while the service is stopped is not detected.
- **A Linux key without a passphrase.** It is stored unencrypted, so any program running as you can read it and approve in your name, and an agent driving the command line can read the code the terminal shows and type it back. Align warns at key setup and in `align mission status`. Set a passphrase.
- **Approving a window you did not start.** An agent cannot press Touch ID, but it can start a command that opens the Touch ID window. The window names the command and what it acts on. Approve only what you started. While a lock is set, the service refuses from a session's shell the commands that loosen a lock, and those that would ask for your key in that state (changing a Hold to a switch, cancelling a watch you set or a lease, resuming a session the budget breaker paused, landing a lane whose landing a lock holds), as far as its text matching reads them. `align lane create --verify` is not refused: from a session's shell it sets a check command of the agent's own, and the window opens only when that shell passes the terminal check.
- **Worker sessions Align starts.** With `align mission enable --allow-spawn`, Align may start a Claude Code or Codex session of its own (a worker, with no person at it) in a lane, for a task no open session can take. Align passes it no permission option, so your own Claude Code or Codex settings decide what it may do. Which settings let such a worker edit files without stopping at a prompt has not been checked: a worker may stop at a prompt nobody sees, or run with wider permissions than you meant. Look at those settings before you allow workers.
- **Locks on Windows.** With no approval key on Windows, a lock there ends only at its end time (at most 30 days), and a send it holds cannot be approved from that computer.
- **What an approved send does not cover.** A file, a setting or a branch changed in the moment between the check and the program reading it; what is on the server; `~/.ssh/config`, DNS, and the account a program is signed in with; what a `pre-push` hook does (the approval screen names it); what `rg --pre`, shell aliases and startup files, or another program of the same name on `PATH` do; a script that sends when only an approval boundary is set and no gated lock; and programs Align does not know as senders, such as `ssh HOST` with input.
- **Text matching.** In design only and draft only, Align refuses shell commands it cannot fully read. Use plain separate steps for loops, aliases, backticks, and other unsupported forms. `bash -n` and a copy of a source file to `/tmp` are refused as well. It also reads the scripts, package scripts, `make` targets and Git aliases a command runs, and refuses what they push, send or change beyond the mode. Code given to an interpreter (`python -c`, `node -e`, a heredoc, `curl ... | bash`) runs only when every call in it is one Align knows to read or print. That includes a reading Git command, a `select` on an existing SQLite file, and an import of a source file that only reads. Tests, linters and builds run, and may write to folders like `dist` and `coverage`. A program file such as `node tool.js` that builds a file name while it runs can still write without Align seeing it. A repository lock applies in that repository and to commands that name its root. With no lock or in gated mode, matching is best effort. A program written in one call and run later can still do things its command line does not show. Unknown Git and GitHub CLI commands count as possible pushes or sends under the applicable locks and approval boundaries.
- **Symbolic links.** Align follows existing links when checking paths and changes of directory. It blocks recognized link commands that target your home, the supervision home or a parent of the supervision home, even without a lock. An editor or script can create a link without showing its target to the hook. While the service runs, the lock watch restores changed lock rows.
- **Copies of a locked repository.** Local edits in a separate copy have their own scope. Under design only or draft only, Align checks Git pushes and repository-changing GitHub CLI calls from any folder, including changes to issues and releases. It checks all current remotes and the destinations recorded when the lock was set. Older locks may lack that snapshot. A direct web API call or an unrecognized destination can escape this check.
- **Proof Gate checks dropped in a pause.** When a pause lands while the hook waits, a Proof Gate bounce the coding app never shows still counts within its stop sequence. The sequence ends when the session is resumed, or when it comes back to code after 5 minutes with no tool activity.
- **Messages between agents.** Align scrubs and labels peer messages. A receiving model can still follow instructions in them. If Align cannot identify an agent in a strictly locked folder, a person must confirm and send the handoff. A queued peer message can start a turn only while the sender and recipient meet the mission and activity checks.
- **A Codex shell call told to run in another folder.** Codex's hook sends Align the command of a shell call but not the folder the agent asked Codex to run it in, so Align reads the command as run in the session's folder: a push, commit, edit or delete such a call makes in another repository is judged as if it were made in the session's folder. For OpenCode, Gemini CLI and Antigravity, and for a command inside a Codex code-mode script, the folder a shell call names is read.
- **Who ran `align supervise steer`.** A steer counts as yours only when the command passes the terminal check (a terminal at both ends and no coding agent's marker). An agent can pass that check by running the command under a pseudo-terminal (`script`), so the supervisor label on a message is a strong hint, not proof.
- **File leases between lanes.** A lease is a promise lanes keep with each other, not a lock. The service compares the path an edit or a shell command names with the leased files as text, so a file named through a symbolic link (a checkout under a linked folder, or `/tmp` for `/private/tmp` on macOS) is not matched, while the same file named by its real path is refused. Leases are not in the lock file, so while the background service is stopped the hooks do not check them. A path Align cannot read from the call (one held in a variable, or a file a script or an interpreter writes) is not checked either.
- **The browser page.** A program running as you can read the launch file or ask the service for a link itself. Loosening anything from the page still needs your approval.
- **A junction in the supervision home on Windows.** A program running as you can create a junction inside the supervision home (Windows needs no special right for that). Align then refuses to change the home's access list, so the service does not start until the junction is removed. This is one more way a program running as you can stop the service.

### List prices

Dollar amounts are estimates from exact token counts and the list prices in `src/shared/prices.ts`. A request whose model has no price keeps its tokens and is left out of every dollar total. Align does not guess: Antigravity's `gemini-4-hydrogen-tiered-high`, for example, has no price, because none of Google's pages says what "tiered" costs.

- **See which models have no price:** `align status` prints a `No price:` line for the sessions `align sync` reads. The brief's summary line and the `unpriced_models` list of the `align_spend` tool show the same for the background service.
- **Set a price for the background service:** put a `prices.json` in its home, `~/.align-local` (or `ALIGN_SUPERVISION_HOME`), under the model's exact name. Rates are US dollars per million tokens; the numbers here only show the format:

  ```json
  {
    "gemini-4-hydrogen-tiered-high": { "provider": "google", "input": 1.0, "output": 5.0, "cache_read": 0.1 }
  }
  ```

  The service reads a change within about 30 seconds and also prices the requests it had already stored for that model. `align supervise doctor` lists the entries it skipped. An Anthropic model also needs `cache_write_5m` and `cache_write_1h`; for the others `cache_write` is optional.
- **What it does not change:** `align sync` never reads `prices.json`, so your own price stays on this computer, and a shared session's requests on that model still reach the workspace without an estimate.

### Upgrading and rollback from standalone supervision

1. Run `align supervise install --dry-run` and back up your supervision home.
2. Stop and unload the old user service, then run `align supervise install --retire-legacy` (checks ownership, saves old registration bytes, keeps the SQLite ledger in place).
3. To roll back, run `align supervise stop`, then `align supervise uninstall` (and `align uninstall` if workspace hooks were installed as part of cutover; pairing key is kept), then `align supervise rollback-legacy`. Rollback refuses registrations modified since cutover.

---

## Local audit (`align audit`)

`align audit` reads the Claude Code and Codex session logs already on your machine and prints the instructions you keep repeating and the turns where you may have corrected the agent. It needs no workspace, no pairing and no background service.

```bash
align audit               # the 10 sessions you spoke in most recently
align audit --last 25     # the 25 most recent (1 to 200)
align audit --days 14     # every session with a turn of yours in the last 14 days (1 to 365)
align audit --show-text   # also print your own repeated instructions and project folder names
align audit --json        # counts, code-written labels and the change to try, as JSON on stdout
align audit --since 2026-12-01            # compare equal periods before and after the day you changed something
align audit --since 2026-12-01 --days 7   # the same, with 7 days on each side
```

It reads your turns, not what the agent did. It keeps two things apart and reports no third:

- **Repeated instruction:** you stated the same instruction in 3 or more sessions.
- **Possible correction:** a short turn of yours that comes after the agent produced something and opens by rejecting or redirecting ("no, undo that change"). A question ("did you run the tests?"), an acknowledgement ("no problem, thanks") and an instruction for the future ("do not push without approval") are not counted. This is a pattern match on the opening words of your turn, so it is wrong in both directions: a plain "no" that answers the agent's own question is counted, and a correction phrased another way ("that broke the build, put it back") is missed. Treat the count as a prompt to look, not a measurement.
- It never reports that a rule was broken. Nothing in your turns can establish that.

What it reports, all computed in code:

- Sessions read, the dates your turns in them span, and logs not counted, with the reason: subagent, automated, forked replay, no human turn, outside the window, older than requested, duplicate, unreadable, or no timestamps. Claude Code's nested subagent logs are never opened, and symbolic links under the Codex sessions folder are not followed.
- Which sessions are recent is decided by your own turns recorded inside each log, never by file times, which a copy or a restore changes. Every log is read on every run for that reason. With `--last`, each session kept is read whole, however long it ran.
- Copies of one session count once. Two files are copies only when they carry the same tool and session id and the turns of one are the start of the other's. Files that share an id and then differ, such as two forks of one session, are separate sessions, and their shared opening turns are counted in each.
- Possible corrections by kind, and an estimate of session activity after them in minutes. That figure includes time the agent worked on its own, and sessions that ran at the same time are each counted. It is not your time and not a cost.
- Instructions you repeated in 3 or more sessions, and how many later turns may have been corrections about each.
- For the one instruction it points at, whether lines matching its keywords are in your instruction files, as a count of lines and files out of the files it checked. It looks only at the sessions you stated that instruction in. It checks the global Claude Code `CLAUDE.md` and the global Codex `AGENTS.md`; then, for each folder one of those sessions ran in, `CLAUDE.md` and `AGENTS.md` in that folder and in each folder above it up to one level above the project root, plus `CLAUDE.local.md` and `.claude/CLAUDE.md` at the project root. Instruction files in folders below the one a session ran in are not checked.
- One change to try, chosen from a fixed table and worded as something to test. No model is asked.

### Did the change help? (`align audit --since`)

After you act on the change to try, give the audit the date you made it. It compares the days since then with the same number of days before, and says whether you repeated the instruction in a smaller share of sessions.

- **Periods.** Whole days only. The day of the change is in neither period, because it holds turns from both sides of it, and today is left out because it is not over. `--days <n>` shortens both periods. A session that ran across the change is counted in both, each time with its own turns only.
- **Which instruction.** The one you repeated most in the earlier period, among the instructions the audit has a label for. Name a different one with `--rule "verify before relying on it"`; a wrong name prints the list. Instructions in your own words are not compared.
- **The result.** "Smaller share" or "larger share" only when a gap that size would come up by chance less than 1 time in 20 for an instruction chosen in advance (Fisher's exact test on sessions). One picked because it was coming up a lot drops more often than that with no real change, and a smaller share says so. Otherwise it says the result is too close to call. It compares the share of sessions, not the totals, because a few long sessions can make up most of a total. Each period needs at least 5 sessions.
- **Missing logs.** Coding tools can delete old logs. It counts a coding tool only if it still has a log last used before the earlier period began. Otherwise it names the tool, says how many of its sessions it left out, and gives no result if no tool remains. One old session that you resumed later does not count, because it can hide that the rest are gone.
- **What can mislead.** Next to every result it says what may have moved it: a drop is expected after a bad stretch, however the instruction was chosen; at least a quarter of sessions in different projects or coding tools; sessions at least twice as long; a session that ran across the change; a different number of weekend days; logs it could not read. Each extra date, instruction or number of days you try is another chance for a gap to come up by luck, so choose them before you look. `--json` carries the same sentences in `cautions`. Possible corrections are shown for both periods but not tested for chance.
- **What it cannot show.** That your change caused the difference. The work, the agent or the model may have changed too.

It keeps no record between runs: the date is all it needs. Counts can differ slightly from a plain `align audit`, which groups similar sentences before counting; here each sentence is counted on its own, the same way in both periods.

Boundaries:

- **Nothing leaves the machine and nothing is written.** The command opens no network connection, starts no child process and creates or changes no file, including `ALIGN_HOME`. Tests load and run the audit module with network and child-process modules blocked, and compare a content hash of every file before and after a run.
- **Counts and code-written labels by default.** A rule in your own words is counted, not quoted, unless you pass `--show-text`. Output goes to stdout only, so it stays on your screen unless you redirect it. `--json` never contains your words or folder names. Before printing, the command checks its own JSON three ways and stops if any fails: every key is on a fixed list, every text value is a code-written label, and no sentence of yours appears in any value. The change to try can carry only a label from a fixed list and numbers.
- **Which instruction files it reads.** Only the working folder a session itself recorded is used, never a folder named inside the agent's commands. A working folder whose real location is on a mounted volume (which may be a network share) is not looked in, nor are folders beyond the first 50. A project's instruction file that is a link is read only when it leads to a regular file inside the folder it was found in; a link that leads anywhere else is left unread. The two global files are your own configuration and may be links to any regular file that is not on a mounted volume, as when they live in a dotfiles folder. A session run in a worktree under `.claude/worktrees/` or `.worktrees/` also checks the repository it belongs to. Anything that is not a regular file, or is over 1 MB, is left unread. The report says how many files and folders were left out. Working out where a folder really is reads link targets along its path, so this keeps instruction files on a mount from being read; it is not a promise that a mount is never touched.
- **A log it cannot read does not stop it.** Logs are read a line at a time, so a large log costs time, not memory; every log is parsed on every run, with no progress shown (about 7 seconds for 3.4 GB on the machine it was built on). A single line over 32 million characters is dropped as it is read and counted. Unreadable logs and folders, unreadable lines and turns without a usable timestamp are counted and shown in the report and in `--json`, so a thin result can be told from a real one. On an unexpected error it prints only the kind of error; run it again with `ALIGN_DEBUG=1` for the details, which can include file paths.
- **Limits.** Rule discovery and the correction patterns were tuned on very few people's logs: they may miss instructions you state in your own way, and may count a turn that was not a correction. The instruction-file check is a keyword match: it does not show that a file states the rule the same way, that it applied to those sessions, or that the agent loaded it. Automated and subagent sessions are not read, so the audit describes your own exchanges with an agent, not a whole agent hierarchy. It reads coding session logs and the instruction files listed above, nothing else, and it does not read git history.

## Session analysis

After sync releases its lock, a short local pass reads completed turns from original transcript files.

- Run `align analysis show <session>` for record counts, limit findings, and local feedback (`--json` shows exact records Align acknowledged). Run `align analysis delete <session>` to remove local results and request deletion of shared findings.
- Inside a session, `::align drift wrong [limit id]` and `::align drift missed` record local feedback.
- Run `align data-sharing` to review what can leave the machine. Everything above metadata starts off and works only with a local Align server whose operator allows it. File names, derived results and excerpts are turned on by you, in the browser: the `on` commands print the page and change nothing.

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
4. Within 10 minutes, repeat with `share` instead of `preview` and `--confirm <code>`. The expiry starts on acceptance; sharer and named readers view it on Sessions, and the sharer can revoke it there. Disable new uploads with `align data-sharing excerpts off`.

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
- **Goal holds:** A `hold` writes `latch/<lid>.hold.json`, failing closed on every tool call (including read-only tools) without needing sync; unreadable files also deny. `release` removes it and notifies once. Holds persist across goal switches until released; holds and stop latches are independent, and stopping sharing lifts both.
- **Goal tree and pod awareness:** Starting context includes parent goal (with measures) and dependency goals; new versions of either send one short note to child sessions. PreToolUse records edits, reads, commits, and `::align task`/`::align claim` in `ALIGN_HOME/activity/<lid>.jsonl` (paths/text uploaded only with `--signals`, else hashes). Prompts receive at most one pod card (<= 300 chars) every 10 minutes (or sooner on file overlap; 0 bytes when unchanged), ending with ``The user can type `::align team` for details.``
- **Edit evidence and local conflict holds:** Edits count only on execution evidence (`PostToolUse` in this build's Claude Code plugin; file/reflog verification at next hook in Codex/older plugins, `src/hooks/evidence.ts`), so refused or failed edits are never reported. On the same machine, editing a file changed in the last 20 minutes by another same-goal session (and unread since) is held once with the reason; across teammates, overlapping or claimed edits receive a short note instead of a hold.

---

## Limits, accepted asks, drift notice, and past sessions

- **Limits:** Up to 5 limits (`must` / `must not` / `out of scope`) per goal version, quoted in the envelope (1,800-char budget with limits; clipped to 100 chars before dropping). Later limit changes arrive as deltas (`limits_seen` in `injected/<lid>.json`), re-listing all limits if more than one is added.
- **Accepted asks:** Sync revalidates `GET /api/v2/workspaces/:ws/asks` (ETag) into `feeds/asks-<ws>.json` (up to 200). Only *accepted* asks addressed to the goal's team (up to 5, newest first, <= 280 chars each) enter the envelope as quoted information (<= 2,200 chars for newly accepted updates). Open, declined, done, withdrawn, or other teams' asks never enter model context; `align team` prints open asks only in an interactive terminal.
- **Drift notice:** After each turn of a shared session with limits, the Stop hook checks the agent's last reply locally against each limit's verb, clause polarity, and contrast words (ignoring lists, quotes, questions, code, conditions, and goal titles/measures). Potential conflicts show *you* a `systemMessage` on the next prompt (up to 3 per prompt, 3 per limit per session, deduped by sentence digest). The notice uploads nothing, enters no model context and blocks nothing. Disable it, and questions, with `align config drift off`.
- **Questions to the goal's owner (proposed, off by default):** With `align config questions on`, a workspace owner's switch on, and the local supervisor running with steering (`align supervise up --steering`), a stretch of possible crossings in a shared session sends the goal's owner one question. It holds ids, the kind of evidence, counts and times: no text, file name or path. The answer reaches the agent's next turn once, marked as from the owner. A Switch goal answer moves the session only if you accept it.
- **Past sessions (`--past <days>`):** Shares metered sessions from the last 1 to 14 days whose recorded folders all fall strictly inside `<folder>` (after preview). Skips sessions with no folder, previously shared sessions, or deleted history (`epoch_overlap` refused by server).

---

## Allocation and steering

- Goals can carry versioned target shares of workspace agent time. The goals feed carries each active goal's trailing-7-day whole-percent share, gap (one decimal), hold state, and the workspace steering switch.
- With steering on, a shared session starting (or `/clear`ing) on a goal >= 10 points over target while another visible goal is >= 10 points under gets one context line naming both goals and shares (once per session; never on resume/compaction/stopped/held/on-hold goals; never names people; queued in `ALIGN_HOME/steering/` and uploaded with session key, goal ids, and whole percents only).
- Once a week on the first fresh session, a local-only user note summarizes the machine's unshared agent time over the last 7 days by folder (`ALIGN_HOME/unshared-digest.json`, never uploaded or sent to the model).

---

## Team budgets

- `align budget` reads the folder's goal team (or sole team) for this UTC month's budget, spend, forecast, and allowance left (list-price estimates; lower/upper bounds labelled `at least`/`at most`; unpriced requests counted), then makes a best-effort local cache refresh when sync is not holding its lock.
- `align budget request` files a monthly request that always waits for a person in Align (even within allowance), records the device, and notes Align cannot tell whether a person or agent ran the command. Never decides a request or grants authority.
- Sync refreshes up to 100 shared sessions per pass with rotation, caching attribution and team budgets for 5 minutes while directive change stamps are unchanged (at most 120 budget reads, 2-second cap per pass; cached snapshots in `budgets-cache/`, dedupe markers in `budget-shown/`).
- Hooks read only local files and deliver at most one model-context line and one separate person-only message at 80% and 100% per session and UTC month when a fresh priced subtotal crosses a threshold (Claude Code can show the person-only warning on the next main-session tool call during a long turn; Codex uses next-prompt). Model-context notes include no commands and grant no authority; only the person-only message names Spend and the request command.
- Visibility is restricted to team members and workspace owners (note: teams with fewer than three members can reveal one person's spend). Sign-out clears delivery markers; `stop-sharing` keeps them so re-sharing in the same month does not repeat a note.

---

## What `align install` changes

Copies `dist/` to `ALIGN_HOME/bin/<version>/` (with `"type": "module"`) and points `ALIGN_HOME/bin/current` at it so hooks never run from a git checkout. `ALIGN_HOME/install.json` records installed files; `dist/build.json` tracks version, file hash, and writer generation (`gen`) so older builds warn on stderr and avoid clobbering newer `align.db` state while still enforcing stop latches and holds.

- **`--claude` (default):** Writes `$CLAUDE_CONFIG_DIR/skills/align/` (default `~/.claude/skills/align/`): `.claude-plugin/plugin.json` and `hooks/hooks.json` covering `SessionStart`, `UserPromptSubmit`, `PreToolUse` (`--post-tool-use`), `PostToolUse`, `PostToolUseFailure`, `Stop`, `StopFailure`, and `Notification` (timeout 5). Loaded automatically by Claude Code (`align@skills-dir`); `settings.json` is untouched except migrating away older Align handlers (with timestamped backup).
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

- Hooks read only local state, never the network or credentials, and exit within 300 ms. The sole transcript read in hooks is the Stop hook's local drift check, which stores no text. Stop latches and goal holds deny tools fail-closed even if sync never ran.
- A shared session's own key and its repo key are HMACs with a secret that never leaves this computer. Folder rules are never sent; titles are sent as `null`. Branch names and repo-relative paths are uploaded only with `--signals`.
- Without `--signals`, activity carries `repo_id` and `path_hash` in their place. These are plain SHA-256 hashes, `repo_id` of the workspace id and the git remote, `path_hash` of `repo_id` and the path, because teammates' computers must compute the same value to see that they touch the same file. They have no secret, so someone who can read your workspace's activity and guesses a remote and a path can check the guess.
- Everything reaching the model passes through the same sanitizer within strict character budgets: ratified goal envelope (<= 1,200 chars, or 1,800 with limits), goal delta (<= 300 chars), team's accepted asks (<= 2,200 chars, quoted), Align-worded requests with sender note quoted as data, pod card/notes (<= 300 chars), and at most one steering line per session (<= 320 chars), and 0 bytes when unchanged. Other people's free-text task labels, commit subjects, and claim reasons never enter model context; they appear only in `::align team` and `align team`.

---

## Development

```sh
npm install
npm run build                  # tsc -> dist/
npm test                       # build, then node --test test/*.test.ts (temp dirs + localhost fake server)
npm run test:confirm-helper    # macOS Touch ID helper and agent confirmation tests
```

Overridable environment variables for tests and dry runs: `HOME`, `ALIGN_HOME`, `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `ALIGN_SERVER`, `ALIGN_NO_AUTOSTART=1` (stops hooks from spawning sync), and `ALIGN_ALLOW_UNSUPPORTED_NODE=1` (bypasses the Node 24+ guard for older test machines, unsupported in production).
