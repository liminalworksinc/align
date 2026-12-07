# @liminal/align-agent

The local CLI and coding-app integration for Align: the `align` CLI, Claude Code and Codex hooks, local transcript metering, isolated Codex code reviews and undoable sandbox edits with macOS Touch ID approval, Teammate inbox coordination, and the optional Align background service.

Workspace sync has no background service and no telemetry setup: hooks answer from local files and, at most every 10 to 30 seconds, start a short `align sync` in the background that makes one pass and exits. The optional Align background service (`align supervise`, below) can run in the foreground or as an opt-in background user service.

Provider traffic never passes through Align. Sessions are private until you share one, and only shared sessions ever reach the server. Wire contract: `docs/v2/WIRE.md`. Coding-app integration facts and sources: `HARNESS_FACTS.md`.

Zero runtime dependencies (Node 24+: `node:sqlite`, `node:crypto`, `fetch`).

## Isolated code reviews, sandbox edits, and Teammate inbox

Turn on local coordination on macOS with `align on` to ask Codex for an isolated code review or an undoable sandbox edit from your coding app, and to exchange reviews and edit requests through **Teammate inbox** (`/app/inbox`):

```sh
align on                # set up Touch ID approval (/app/approval-key), provider key, isolated sandbox, and Teammate inbox
align status            # check identity, sync, hooks, limits, and saved permissions
align sent              # list everything sent off your computer (alias: align receipt)
align sent --show <sha> # inspect the exact bytes of one transfer
align undo              # reverse the most recent sandbox edit applied in this repository
align permissions       # list saved permissions (`align permissions remove` or `align revoke` to end one)
align limit 25          # set the daily spending limit in USD
align pause             # immediately stop new requests and running sandboxes
align resume            # allow new requests again (confirmed with Touch ID / Mac password)
align inbox             # view teammate reviews and edit requests (`align approve`, `align decline`, `align withdraw`)
align drafts <person> on  # save a teammate's edit requests on a new branch without touching your working files
align off               # end all saved permissions and stop every isolated sandbox
```

Every transfer and action is confirmed with macOS Touch ID (or your Mac password) unless covered by a saved permission you created, runs inside an isolated sandbox, and is logged locally. The older `align v3 <subcommand>` prefix remains available as a compatibility alias for all of these commands.

## Align background service (local supervision)

The same `align` build can keep a local execution ledger and show session briefs through the optional Align background service. Run `align install` for the shared Claude Code and Codex hooks, then `align supervise install` for the local runtime and MCP registration. Start with `align supervise up` in the foreground, or pass `--start` during installation to activate the Align background service. In another terminal, run `align supervise brief` or `align supervise doctor`.

Supervision stores its ledger in `~/.align-local` by default. Set `ALIGN_SUPERVISION_HOME` to use another directory, including when launching your coding app. The supervision CLI and the optional stdio MCP command `align supervise mcp-stdio` connect through the user's private Unix socket. The installer registers local MCP as `align-supervise` in detected Claude Code, Codex, and Antigravity installs, alongside any existing hosted `align` MCP. Use `--no-mcp` to skip registration.

The workspace hooks decide stop and hold first, then forward a passive observation when the Align background service is running. The supervision installer also registers passive hooks for detected Antigravity and OpenCode installs. Supervision can read supported local transcripts and capture prompts, tool arguments, and results. This data belongs to the local ledger. Workspace sync uses its existing sharing rules.

This local supervision runtime includes briefs, execution history, spend, steering provenance, and retention.

Use `align supervise up --guardrails` to enforce local guardrails in Claude Code, Codex, Antigravity, and OpenCode. Pass `--guardrails` to `align supervise install` to include that option in the Align background service definition. Workspace stops and goal holds take precedence. Guardrail checks use the running Align background service. Local rules can flag or deny matching calls. Manage them with `align supervise guardrail list|add|remove|check` from the terminal. For example, to block pushes for one session, run `align supervise guardrail add '{"scope":"session","target_id":"SESSION_ID","enforcement":"block","rule_type":"deny_git_push"}'`.

Use `align supervise up --steering` to deliver queued local messages through Claude Code, Codex, Antigravity, and OpenCode. The installer accepts the same flag for the Align background service. From a terminal, queue a message with `align supervise steer '{"target":"SESSION_ID","mode":"next_turn","message":"Confirm the result before continuing."}'`. The other modes are `mid_turn_advisory`, `mid_turn_interrupt`, and `stop_gate`. An interrupt can deny a tool call. Antigravity and OpenCode can also deliver an interrupt in the next turn's context. Workspace stops and holds take precedence. A stop gate can continue the session once. OpenCode uses its local plugin client's asynchronous prompt for that mode and acknowledges it after the client accepts the request.

Steering receipts record the hook output or client acceptance. If a hook times out or a receipt is lost, a later eligible hook can receive the message.

Pause a known local session from the terminal with `align supervise control '{"session_id":"SESSION_ID","action":"pause","reason":"Review the result"}'`. Use `resume` to lift that pause or `cancel_pending_steer` to cancel that session's queued steering. A local pause blocks tools even while the Align background service is offline. Claude Code and Codex also block prompt submission. Antigravity and OpenCode show the pause in prompt context. Workspace stops and holds retain precedence. A managed installation adopts the previous service's private pause records.

Use `align supervise up --wake` to enable terminal wake requests. The installer accepts the same flag. After queuing steering, pass the returned message ID to `align supervise wake <message-id>`. A wake delivers through the target coding app when it can safely continue, and otherwise returns a receipt explaining why the message remains queued. It checks workspace stops, goal holds, and local pauses before attempting delivery. Live Claude relay also needs the target coding app to accept incoming session messages. OpenCode wake uses its recorded loopback server. Antigravity receives its queued messages at its hooks.

Custom adapter manifests live in `~/.align-local/adapters/*.json`. The
supervision installer registers detected adapters under `align-supervise`.
Use `{{node}}` and `{{mcp_stdio}}` in stdio entries, or use `{{mcp_url}}` as a
complete URL in an HTTP entry. HTTP-only adapters use a token-protected
loopback port, 4199 by default or the `ALIGN_PORT` set at installation.
The installer keeps the bridge credentials in private files. The bridge refuses
requests when a registered HTTP config is no longer private.

Route custom hook commands through `align supervise adapter-hook <id> <event>`
and pass native hook JSON on stdin. The adapter's manifest maps event and
field names. The helper returns the existing custom adapter response format
for guardrails, pauses and steering. For a nondefault supervision directory,
set `ALIGN_SUPERVISION_HOME` or append `--home <supervision-directory>`.

Use `align supervise up --proxy --otlp` to enable provider passthrough and
OTLP trace collection. Enable either flag independently. The installer
accepts both flags for the user service. The loopback listener defaults to
port 4200. Set `ALIGN_INGRESS_PORT` to choose another port. The endpoint
credential is saved to `~/.align-local/ingress.json`, or to `ingress.json` in
the selected supervision directory. Use the URLs from
`align supervise ingress-url <target>` to connect clients, and keep them private.

For a provider client, get the base URL with `ingress-url anthropic`,
`ingress-url openai`, or `ingress-url google`. Keep the client's normal API
credential. Configure the provider API path as the client expects. Upstream
bases default to the providers' APIs. An explicit `ALIGN_UPSTREAM_ANTHROPIC`,
`ALIGN_UPSTREAM_OPENAI`, or `ALIGN_UPSTREAM_GOOGLE` overrides its provider
base. The managed service reads installed overrides from private
`ingress-overrides.json`. The proxy streams responses and records local usage, system context and
tool names. Provider authentication headers are forwarded and excluded from
the ledger.

For a trace exporter, set `OTEL_EXPORTER_OTLP_PROTOCOL=http/json` and set
`OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` to the full URL from
`align supervise ingress-url otlp`. The receiver accepts plain JSON or gzip.

For upgrading from a standalone supervision install, first run `align supervise install --dry-run` and back up
the supervision home. Stop and unload the old user service, then run
`align supervise install --retire-legacy`. The command checks recorded
ownership and saves the old registration bytes. It keeps the SQLite ledger
in place. Install the workspace hooks and Align background service as above.

For rollback, stop the Align background service and use `align supervise uninstall`.
If the workspace hooks were installed as part of the cutover, remove that
installation with `align uninstall` before `align supervise rollback-legacy`.
The workspace uninstall keeps the pairing key. Rollback refuses registrations
that have changed since cutover. Review any reported files before continuing.

## Session analysis

After sync releases its lock, a short local pass reads completed turns from their original transcript files. Run
`align analysis show <session>` for record counts, limit findings and local feedback. Add `--json` to see the
exact records Align acknowledged. Run `align analysis delete <session>` to remove the results and request deletion
of shared findings.
Inside a session, `::align drift wrong [limit id]` and `::align drift missed` record feedback on this machine.
Run `align data-sharing` to see what can leave the machine and who receives it. The proposed derived-results option
starts off and only works with a local Align server. Findings stay on the machine with hosted Align.

After a completed turn, Align can suggest a goal using folder rules, repository and branch matches, or your
bindings on this machine. The next turn shows the suggestion to you. Use `::align share` to preview it,
`::align share <goal>` to pick a goal, or `::align dismiss` to skip it. Use `::align not this` to mark a wrong
suggestion and `::align quiet` to stop suggestions in a folder. `::align suggestions on` turns them back on there.
A shared session can offer `::align bind <goal>` if several turns point to a different goal.

The workspace can block both proposed model choices. Both start off.

- `align data-sharing session-question on` records your choice for a short fork that uses the original provider and
  account. It can send eligible goal ids and titles and use tokens on that account. The current integrations skip
  this option because they cannot keep the original provider and account for a fork.
- `align data-sharing decision-model on [typesafe|openai|google]` sends your first prompt, branch when known,
  saved repository alias and eligible goal ids and titles to the named decision provider, using your own key. The default choice is
  TypeSafe Jev. Supply the corresponding `ALIGN_DECISION_TYPESAFE_KEY`, `ALIGN_DECISION_OPENAI_KEY` or
  `ALIGN_DECISION_GOOGLE_KEY` in the environment of the process running `align sync`.
- `align data-sharing decision-model on workspace` opts in to the address a workspace owner set in People.
  It uses `ALIGN_DECISION_WORKSPACE_KEY` from the local worker. An owner can use HTTPS or loopback HTTP in
  local mode. After a change to the address, opt in again if you want to send to it. Add `--workspace <name>`
  to choose where the decision setting applies.
- Replace `on` with `off` to turn either choice off. `align analysis show <session>` shows locally recorded
  suggestions and feedback. A confirmed binding goes to Align with its goal id and sharing source.

## Install

From a checkout: `npm ci && npm run build` here, then `align install` and `align login`. Once release
`agent-v<version>` is published (and `AGENT_RELEASE` in `lib/paste-lines.ts` names it, which is what makes the Apps tab
show it), a pinned tarball whose checksum is checked before npm installs it, into `~/.local` in your home folder, so no
administrator rights or `sudo` are needed (a plain `npm install -g` fails with EACCES where Node's global folder belongs
to root, as with Node's official installer):

```
curl -fsSLO https://github.com/liminalworksinc/align/releases/download/agent-v<version>/liminal-align-agent-<version>.tgz && echo '<sha256>  liminal-align-agent-<version>.tgz' | shasum -a 256 -c && npm install --global --prefix "$HOME/.local" ./liminal-align-agent-<version>.tgz && "$HOME/.local/bin/align" install && "$HOME/.local/bin/align" login
```

`align login` prints a link to Align's device page with its code filled in: press **Look up**, check the code matches,
tick the workspaces and press **Approve**, and keep the terminal open until it says "Signed in as" you. Run `align`
later as `~/.local/bin/align`, or add `~/.local/bin` to your PATH. The hooks `align install` adds don't need it on PATH:
they run the copy it keeps in `~/.align/bin/current`.

`align login` says which server it pairs with and why. It signs in to the hosted server
(`https://align-pg-draft.fly.dev`) unless told otherwise: `align login --server <url>` for another one,
`align login --dev` (or `ALIGN_DEV=1`) for the local dev server on 127.0.0.1:3100, and `ALIGN_SERVER=<url>` overrides
both. A server saved by an earlier login is kept.

### Publishing a release (founder only)

1. Once, in the repo's settings: turn on **immutable releases** (Settings, General, Releases, "Enable release
   immutability"), so a published release's assets and tag can't be changed or replaced afterwards.
2. Actions, **agent-release**, Run workflow (on `main`). It typechecks, tests, runs `npm pack`, attests the tarball's
   build provenance and uploads it with its `.sha256` as an artifact. It creates no tag or release and publishes nothing.
3. Download the artifact and verify it. The attestation must come from this workflow, run on `main`; a build attested
   from any other workflow or branch fails here:
   ```
   gh attestation verify liminal-align-agent-<version>.tgz --repo liminalworksinc/align \
     --signer-workflow liminalworksinc/align/.github/workflows/agent-release.yml --source-ref refs/heads/main
   shasum -a 256 -c liminal-align-agent-<version>.tgz.sha256
   ```
4. Create release `agent-v<version>` from that commit with the `.tgz` as its asset, then publish it.
5. In a PR, set `AGENT_RELEASE` in `lib/paste-lines.ts` to `{ version, sha256 }` from the run's summary. Until then the
   Apps tab keeps its current steps (no step 4), so it never shows a link that 404s.

## Commands

```
align on [--model <id>] [--key-file <path>] [--skip-image] [--no-requests]
                                                      turn on Touch ID approval, isolated sandbox, and Teammate inbox
align off [--forget-keys]                             end every saved permission and stop running sandboxes
align pause | align resume                            immediately pause or resume new requests and sandboxes
align sent [--since <hours>h|<days>d] [--conversation <id>] [--json]
                                                      list everything sent off your computer (alias: align receipt)
align sent --show <sha256>                            print the exact bytes of one transfer
align undo [--cwd <dir>]                              reverse the most recent sandbox edit applied in a repository
align permissions                                     list saved permissions (`align permissions remove` or `align revoke`)
align limit <dollars>                                 set the daily spending limit
align inbox [--json]                                  teammate code reviews and edit requests (also on /app/inbox)
align approve <id> | align decline <id> | align withdraw <id>
                                                      respond to a teammate request or withdraw one you sent
align drafts <name or email> on|off                   save a teammate's edit requests on a new branch without touching working files
align v3 <subcommand>                                 compatibility alias for the commands above

align login [--server <url> | --dev] [--name <name>]  device flow; key-bound tokens; names your other paired computers
align logout                                          revokes this computer, wipes tokens and the device key; this
                                                      machine's shares stop (sessions stopped or held from the web
                                                      stay blocked: after `align login`, `::align share` shares one
                                                      again and the web can lift it). If the server can't be
                                                      reached, the next `align sync` or `align login` revokes it
align status                                          identity, last sync, hooks + hash, outbox, unpriced
align sessions [--all] [--json]                       local sessions, tokens, basis, list-price estimate (offline)
align goals [--workspace <name|id>] [--refresh]       cached goal feed
align share --dir [folder] --workspace W --goal G [--signals]   share every new session started in a folder (rule stays local)
align share --dir <folder> --past <days> --workspace W --goal G [--signals] [--yes]
                                                      also share that folder's sessions of the last 1-14 days, from their start
align share <session|--latest> [--cwd [dir]] --workspace W --goal <ref|none> [--alias <name>] [--from start|now] [--yes]
align unshare --dir [folder] · align rules            remove a folder rule · list them
align team [--cwd <dir>]                              work in flight toward this folder's goal and related goals, and what
                                                      was asked of your teams (offline; alias align pod; open asks only
                                                      in a terminal, never where an agent may read it)
align asks [--workspace W] [--all] [--json]           asks of your teams and your own asks, from the cache (offline)
align config [drift on|off]                           local settings; drift notice on by default
align stop-sharing <session>                          future usage stays local
align delete-history <session> [--yes]                server hard delete (from any of your paired computers); totals change
align bind <session> --goal <ref|none>                takes effect at the next prompt (root turn)
align requests [--all] [--json] [--session <s>]       requests sent to your sessions and their answers (offline)
align requests accept|decline <id> [--session S]      answer one; the receipt goes to the sender
align latch status                                    stop latches and goal holds (they come from the web)
align allocation [--workspace W] [--week YYYY-MM-DD] [--refresh] [--json]
                                                      agent time per goal against its target, and this machine's
                                                      unshared share (local only)
align steering status [--workspace W]                 steering switch, lines shown this week, lines waiting to report
align install [--claude] [--codex] [--dry-run]
align uninstall [--purge]                             --purge also revokes this computer first (its key goes)
align sync                                            one pass: spool, transcripts, outbox, directives, upload;
                                                      exits 1 naming the server when it can't be reached
align doctor                                          checks plus hook latency
```

In a session: `::align status`, `::align goals`, `::align share [--dir] [--signals] [goal]` (then `... confirm`),
`::align bind <goal>`, `::align unshare [--dir]`, `::align task <label>`, `::align claim <file> [what for]`,
`::align team`, `::align requests`, `::align accept <id>`, `::align decline <id>`. These are answered locally and never
reach the model.

## How updates reach a session

1. A hook fires (SessionStart always; UserPromptSubmit at most every 10 s; PreToolUse at most every 30 s) and starts
   `align sync --hook` detached, then returns. The hook itself never touches the network.
2. The sync pass reads new transcript lines, uploads usage for shared sessions, fetches new directives by cursor and
   writes them to local files (`hot/`, `latch/`), then exits. A lock file keeps passes from overlapping.
3. The next hook reads those files: a goal change goes into context at the next prompt as a short delta; a stop or a
   goal hold makes the next tool call fail closed.

So a goal change, request, stop or hold issued from the web lands within one sync interval, at the next prompt or tool
call.

## Context added by Align

`align status` shows how many characters Align has added to the most recently active session in the current folder,
how many additions there were, and when the last one happened. `align sessions` shows the same line for each session:

```
Align has added 742 characters to this session's context in 1 addition, last at session start (2026-11-17T10:00:00.000Z).
```

A session with no additions says `Align has added no characters to this session's context.` These are character
counts, with the same string-length measure used for context budgets. They are not token or cost estimates.
Each nonempty hook return counts once per audience, including newlines within the returned strings. The total
includes start blocks, goal and ask changes, requests and answers, steering, activity notes, tool denial reasons
and notices that tools can
run again. Budget context lines count toward model context, and person-only budget messages at session start,
prompts and tool calls count toward the separate person-only total. Clear, compact and resume blocks count when
returned again. Ordinary unchanged prompts add nothing and leave the recorded totals, addition counts and
last-addition times unchanged. Hooks preserve every existing shared-state read and write, including silent prompts
and choices that keep the same goal.

Counters live in `~/.align/context-cost/<lid>.jsonl`, separate from shared hook state. Each nonempty audience
addition appends one short line with its audience, character count, time and hook event. A return with both
audiences writes both lines in one append call. Counter writes refuse symlinks and special files. A silent hook
touches no counter file. Accounting reads no file,
takes no lock and adds no network request or directory scan to a hook. The file is append-only until expiry or
uninstall. It is never rewritten or rotated because replacement could lose a concurrent append.

`align status` and `align sessions` sum complete valid lines, ignoring malformed lines and an incomplete final
line. Commands read at most the last 1 MiB of each log. Larger logs show `at least` for characters and additions,
and both JSON totals include `lower_bound: true`. Person-only notices and local command replies have their own total, excluded from model context. `align sessions --json`
includes `context_added` and `notices_added`, each with `characters`, `additions`, `last_at` and `last_event`.
A missing file starts at zero; Align cannot reconstruct earlier additions. Counters from earlier unshipped builds
in shared hook state are not migrated. A hook with no session reference cannot update a session total.
On an unsupported runtime, hooks leave all storage untouched, including counters and shared hook state.

Unsharing and sign-out retain counters. During sync, a log expires after 30 days without an addition, using its
modification time. Each pass lists and sorts names once, resumes after the saved last examined name, examines
at most 500 paths with `lstat` and removes at most 100 files. Listing names is outside the 10 millisecond
examination budget. The saved position wraps after the last name; remaining expired files wait for later passes. Hooks and ordinary command reads never run
cleanup. Expired additions cannot be reconstructed; a later addition starts a new total. Ongoing additions keep
a log alive, without a size cap. Uninstall removes counters, including without `--purge`.

## Requests and goal holds

- **Requests.** Someone who can approve a goal (or a workspace owner) can send its sessions a `replan`, `checkpoint`
  or `switch_goal` request. The sync stores it and posts `received`. At the session's next prompt (never mid-turn,
  once) you see a notice naming the sender, and the model gets fixed Align wording for that type, with the sender's
  note quoted as data. A checkpoint and drafting an updated plan are safe: they reach the agent without waiting for
  you, and if you have not declined by the end of that turn, the Stop hook reports the request as delivered to the
  agent and not declined (an `accepted` receipt with `auto_accepted: true`). That is not a report that the agent did
  it: Align has no agent-reported completion. You can still decline. A replan never changes course until you agree (tell the agent,
  or `::align accept <id>`, which tells it to follow the updated plan), and a
  `switch_goal` waits for `::align accept <id>` (or `align requests accept <id>`), which moves the session to the
  target goal at its next prompt like `align bind`. Your answer goes back as an `accepted` or `declined` receipt and
  reaches the model as one line at the next prompt. A request withdrawn by its sender, or whose goal was achieved or dropped
  before you answered, is one notice for you and nothing for the model. After a compact, requests still waiting are put back into context.
- **Goal holds.** A `hold` directive writes `latch/<lid>.hold.json`; while it exists, every tool (read-only ones too)
  is denied with who paused the goal and why, without needing a sync, and an unreadable file denies too. `release`
  removes it and tells you once. A session that moves to another goal stays held until that goal's release reaches it.
  Holds and the stop latch are independent: a tool runs only when neither blocks it.
  Stopping sharing lifts both.

## Goal tree and pod awareness

- A session's starting context also names the goal its goal contributes to (with its measures) and the goals it depends
  on. A new version of either reaches every session under the child goal as one short note at its next prompt or tool
  call, flagged when the child's owner has not reviewed the child against it yet.
- Each shared session's PreToolUse hook records the files it edits and reads, its commit subjects, and its
  `::align task` and `::align claim` lines in `ALIGN_HOME/activity/<lid>.jsonl`. The sync pass uploads them (paths and
  text only with `--signals`, otherwise keyed hashes) and caches other machines' activity in `feeds/activity-<ws>.json`.
- At a prompt, a session gets one card (<= 300 chars) about work in flight toward its goal and related goals (parents,
  dependencies, children, and goals under the same parent): this machine's sessions and other people's, grouped per
  person, overlap with its own files first. At most one card per 10 minutes unless work overlaps; 0 bytes when nothing
  is new. The card ends ``The user can type `::align team` for details.``; nothing points the agent at `align team`.
- Edits are seen three ways: edit tools (Claude Edit/Write/MultiEdit, Codex apply_patch), plain shell writes (`>`,
  `>>`, `tee`, `sed -i`, `touch`, `cp`/`mv` targets; `git add` is no edit), and, in the sync pass, the repo's working
  tree and new commits since the previous pass (for files a script wrote), credited to the session most recently
  active there unless a hook (in any session here, shared now or not) already recorded the file's latest change, or an
  earlier pass credited it. An edit or commit counts only on evidence that its own tool call made it: with this
  build's Claude Code plugin, its `PostToolUse` (never a refused call, which fires no hook, nor `PostToolUseFailure`);
  in Codex and with an older plugin, the lines the call was to write are in the file and were not before, no other
  session's edit explains them (a commit: the repo's reflog has it), checked at the session's next hook
  (`src/hooks/evidence.ts`). So a refused or failed edit is never reported, whoever writes the file later, the same
  content included. Reads are Claude's `Read` and plain shell reads (`cat`, `head`, `sed -n`, `git
  diff <path>` ...). Activity carries the goal it was recorded toward, so a session that moves to another goal brings
  none of its earlier work along. The activity file is trimmed only of lines the sync pass has uploaded.
- On this machine, an edit to a file another same-goal session changed in the last 20 minutes (and this session has not
  read since) is held once with the reason. Claude Code refuses such an edit itself before any hook runs, so every
  prompt and tool call of the main agent (never a subagent's) also tells the session, once, which session changed a file it read or edited. When several sessions changed it, one hold names them all. A session a folder rule shares at its start counts from its first tool call, before the sync makes its share. Only hook-seen edits can hold an edit. Across people nothing is held; the next edit of an overlapping or claimed
  file gets one short note.

## Limits, accepted asks and the drift notice

- **Limits.** A goal version can carry up to 5 limits (must / must not / out of scope), set by the people who approve
  the goal. The envelope lists them after the measures, quoted, as context set by the goal's approvers (budget 1,800
  characters when there are limits; they are clipped to 100 characters before one is ever dropped). A later version
  whose limits changed reaches the session as the usual `updated` delta naming the first added or removed limit
  (`limits_seen` in `injected/<lid>.json`); when it adds more than one, all the goal's limits follow the note, since a
  running session gets the envelope again only at startup, clear or compact.
- **Accepted asks.** The sync pass revalidates `GET /api/v2/workspaces/:ws/asks` (ETag) into `feeds/asks-<ws>.json`,
  keeping the asks of your teams and the ones you recorded (at most 200). The envelope of a shared session adds the
  *accepted* asks addressed to its goal's team (at most 5, newest first, each at most 280 characters), quoted with who
  asked and who accepted them, as information, not instructions. When that accepted set changes, the next prompt gets
  one note quoting every newly accepted ask (one line for one, a list within the 2,200-character budget for several);
  otherwise nothing. Open, declined, done or withdrawn asks and other teams' asks are never put into the model's
  context by Align: hooks never carry them, `::align team` shows them to the user only, and `align team` lists open
  asks only when a person runs it in a terminal (not when its output is piped, or inside Claude Code's or Codex's
  shell, where an agent may read it). `align asks` lists them for whoever runs it; nothing tells the agent to. An
  accepted ask of a team you are not in, kept because a session here follows that team's goal through an approved
  alignment, is listed apart in `align asks` as read-only.
- **Drift notice.** After each turn of a shared session whose goal has limits, the Stop hook reads the agent's last
  reply on this machine (the hook input's `last_assistant_message`, else the end of the transcript) and runs a word
  check against each limit: a sentence that uses the limit's own verb (the word after its "must"/"not", or its first
  word) and two more of its words, in the sense the limit rules out, read from the clause that holds that verb (a
  "no" elsewhere in the sentence doesn't count) and from the limit's own with/without, before/after or during/outside
  contrast. Lists of the limits, quotes, questions, code, conditions, someone else's ask and Align's own goal titles
  and measures never count. If one may conflict, the next prompt shows *you* a `systemMessage` naming every limit it
  may conflict with (up to 3 per prompt; at most 3 notices per limit per session). Each crossing sentence is told
  once (only a digest of it is kept), so a false alarm never silences a later, different crossing. Nothing is
  uploaded by the legacy reply check. These notices stay out of the session context and never block. `align config drift
  off` turns it off.
- **Past sessions.** `align share --dir <folder> --past <days>` writes the folder rule and also shares the sessions
  already metered on this machine in the last 1 to 14 days whose own recorded folders (the first one and any it later
  reported) are all the folder or inside it (`/work/app-secret` is not inside `/work/app`). Each is shared from its own
  start after a preview that lists them by start time and coding app. Sessions with no folder, sessions that were ever
  shared, and sessions whose shared history was deleted (on the web or with `align delete-history`) are skipped; a
  session shared before, even one whose history was deleted since, is only ever shared again from now, by an explicit
  `align share <session>` or `::align share`. The server also refuses an epoch that would start before history it already holds
  (`epoch_overlap`), and the CLI reports that session as skipped.

## Allocation and steering

- Each goal can carry a target share of the workspace's agent time. It is versioned goal content: the owner sets it in
  a new version, and anyone else proposes new targets (for one goal or several at once) that each goal's approvers
  approve and someone launches, on the web. The goals feed carries each active goal's trailing-7-day share (a whole
  percent) and gap (to one decimal, as the Spend tab shows it), whether it is on hold, and the workspace's steering switch (owners turn it on or off on the web).
- With steering on, a shared session that starts (or `/clear`s) on a goal at least 10 points over its target, while
  another goal you can see is at least 10 points under, gets one line in context naming both goals and shares. Once
  per session; never at resume or compaction, never while the session is stopped or held, never from or toward a goal
  on hold; never names people. Each line shown is queued in `ALIGN_HOME/steering/` and reported by the next sync
  (session key, goal ids and whole percents only).
- Once a week, at the first fresh session, a user-only note says how much of this machine's agent time in the last 7
  days was in sessions not shared toward any goal, and in which folders. The sync pass computes it from local
  transcripts into `ALIGN_HOME/unshared-digest.json`; it is never uploaded and never reaches the model.
- `align allocation` prints share, target and gap per goal from the cached feed (`--refresh` refetches; `--week`
  asks the server for a past week) and the local unshared share. `align steering status` shows the switch, the lines
  shown this week and those waiting to be reported.

## What `align install` changes

Copies the built `dist/` to `ALIGN_HOME/bin/<version>/` (adds a `package.json` with `"type": "module"`) and points the
symlink `ALIGN_HOME/bin/current` at it, so hooks never run from a git checkout. `ALIGN_HOME/install.json` records
what was added. Each build records its identity in `dist/build.json` (version and a hash of the built files): when
the hooks' copy is another build than the `align` you run (an older `align` still on `PATH`, a newer one not installed
yet), every command says so on stderr and `align doctor` shows a `WARN hooks build` line until `align install` runs
with that `align`. `build.json` also carries the build's writer generation (`gen`, ordered), and every command and
pass records in `align.db` the newest build that has written to it: an older build that finds a newer one's record
writes no share-state notice or hot file (it still meters and writes the stop latch and hold file for a stop or hold it hears, and says so on stderr and in `align doctor`),
and the newest build re-renders every session from the state now whenever another build wrote. `--dry-run` writes
nothing, not even `ALIGN_HOME`.

- `--claude` (default when no flag is given): writes the Claude Code plugin folder
  `$CLAUDE_CONFIG_DIR/skills/align/` (default `~/.claude/skills/align/`): `.claude-plugin/plugin.json` and
  `hooks/hooks.json` with one handler each for `SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse` and
  `PostToolUseFailure` (matcher `"*"`; these two confirm that an edit recorded at `PreToolUse` ran), `Stop` and
  `StopFailure`: `'<node>' '<ALIGN_HOME>/bin/current/hook.js' claude <Event>`, timeout 5 (`PreToolUse` adds
  `--post-tool-use`: this plugin has `PostToolUse`, so edits wait for it from the first call; `align status` and
  `align doctor` name a plugin an older Align wrote). Claude Code
  loads it in every new session with no install step (`claude plugin list` shows `align@skills-dir`);
  `claude plugin disable align@skills-dir` turns it off. `settings.json` is not edited, except that handlers an
  earlier Align merged there are removed (with a `settings.json.align-backup-<timestamp>` copy first). Install
  refuses to replace a `skills/align` folder that is not Align's.
- `--codex` (default when no flag is given): `$CODEX_HOME/hooks.json` (default `~/.codex/hooks.json`) gets
  `SessionStart`, `UserPromptSubmit`, `PreToolUse` and `Stop` with `codex`, after a
  `hooks.json.align-backup-<timestamp>` copy. Codex lists new hooks for review; trust them in Codex `/hooks`.
  `config.toml` is not edited.
- `--dry-run` prints the plan and writes nothing. A reinstall that changes nothing writes no backup. `align uninstall`
  deletes the plugin folder (and the `skills/` folder when Align's install created it and it is empty again), removes
  only Align's Codex handlers (and the backups Align made of those files) and keeps `ALIGN_HOME` unless `--purge`.

Workspaces: a device reaches the workspaces you ticked when you approved it. When you accept an invite to a workspace
(joining it, or rejoining after being removed), the invite page lists your paired devices: tick a device there and its
next sync picks the workspace up (`align sync` and the sessions that lost it say so once), with no `align login`, so
shares in your other workspaces carry on. A workspace you joined without ticking this device can be given to it later
on the Devices page ("Give this device the workspace"); until then `--workspace <it>` says so and points there.

## State (`ALIGN_HOME`, default `~/.align`, 0700, must be owned by you)

`config.json`, `credentials.json` (0600; `clock_offset_ms` while this computer's clock is a minute or more off the
server's, measured from its answers' `Date` header: every time the CLI sends is put on the server's clock),
`revoke.json` (0600, only while a revoke waits for the server: each device an offline logout signed out or a login
replaced and could not revoke, with its tokens and key, kept until the server confirms it),
`device_key` (Ed25519 PKCS#8, 0600), `device_secret` (32 random bytes,
0600, never sent), `align.db` (SQLite WAL: sessions, root turns, epochs, request ledger, file offsets, outbox,
directives, requests, holds, shares, aliases), `rules.json` folder share rules, `hot/` and `injected/` per-session JSON for hooks,
`latch/` stop latches and goal holds, `spool/` hook records for the next sync, `feeds/` cached goals (`<ws>.json`), team activity
(`activity-<ws>.json`) and asks (`asks-<ws>.json`), `drift/` drift notices waiting for the next prompt (limit ids and sentence digests only),
`steering/` steering lines shown and not yet reported, `unshared-digest.json` and `unshared-shown.json` (this machine's
agent time outside shared sessions, by folder, and the week its note was shown; never sent), `me.json`,
`last-sync.json`, `logs/`.

Set `"default_workspace": "<ws id>"` in `config.json` if you belong to several workspaces and want `::align share`
without `--dir`; `align config` shows it. Otherwise the default is the only workspace this device reaches, or none.

## Proposed model limit checks

The CLI checks completed turns after sync when this machine has opted in and the workspace permits it. The
workspace owner sets the decision service address in People. Use HTTPS, or HTTP on loopback in local mode. Set
`ALIGN_DECISION_WORKSPACE_KEY` in the environment that runs sync.

Run `align data-sharing model preview` and use the printed command to allow that recipient on this pairing
for the chosen workspace. Run the preview again if the workspace address changes. This choice and its workspace
block are independent of goal suggestions.
The recipient gets the last assistant reply up to 2,000 UTF-8 bytes, selected limit wording and types, and fixed
questions. Use `align analysis show <session>` to read the evidence for a finding, or mark a notice wrong with
`::align drift wrong`. `align data-sharing model off` stops requests. Sharing a finding with Align also requires
`align data-sharing results on`, a local Align server, and workspace permission.

## Proposed deliberate excerpts

1. Run `align data-sharing excerpts on` and `align excerpt readers <session>`.
2. Use `align analysis show <session> --json` to find the completed turn's `root`. Copy the exact portion of one prompt
   or reply into a text file. Match the original line breaks, including whether the selection ends with a newline.
3. Run `align excerpt preview <session> --turn <root> --file <path> --reader <id> --purpose "<purpose>" --hours <n>`.
   Repeat `--reader` to name up to five people. Choose 1 to 168 whole hours.
4. Review the text and audience. Within ten minutes repeat the command with `share` in place of `preview` and add
   `--confirm <code>` using the preview's code. The expiry starts when Align accepts the share.

The sharer and the named readers can open the excerpt in the workspace's Sessions page. The sharer can revoke it
there. `align data-sharing excerpts off` stops new uploads.

## Privacy rules in code

- Hooks read only local state, never the network or credentials, and exit within 300 ms. The one transcript read is
  the Stop hook's drift check, which keeps no text. The only thing they start is the detached sync. A stop latch or a
  goal hold denies tools fail-closed, even if the sync never ran.
- Uploads: session key and repo key are per-workspace HMACs; folder rules are never sent; titles are sent as null.
  Branch names and repo-relative paths go up only as work signals with `--signals`; without it, keyed hashes only.
  What reaches the model: ratified goal fields (with the version's limits) inside a fixed envelope (<= 1,200 chars, or
  1,800 with limits) or delta (<= 300 chars), the accepted asks of the goal's team (<= 2,200 more, quoted with who
  asked and who accepted), Align-worded requests that name their sender and quote the sender's note as data, and the
  pod card and notes (<= 300 chars), at most one steering line per session (<= 320 chars: two goal titles and whole
  percents), all passed through the same sanitizer, and
  nothing at all when unchanged. From
  this machine's own sessions the card carries file paths, task labels and commit subjects. From other people it
  carries only a first name (letters only) and paths made of path characters (overlap is named by this session's own
  path); their task labels, commit subjects and claim reasons are free text from someone else's machine, so they
  appear only in `::align team` and `align team` (alias `align pod`), which mark them as information, not
  instructions.

## Development

```
npm install
npm run build     # tsc -> dist/
npm test          # build, then node --test test/*.test.ts (temp dirs and a localhost fake server only)
```

Every location is overridable for tests and dry runs: `HOME`, `ALIGN_HOME`, `CLAUDE_CONFIG_DIR`, `CODEX_HOME`,
`ALIGN_SERVER`. `ALIGN_NO_AUTOSTART=1` stops hooks from starting syncs. Below Node 24 the CLI refuses to run (one
line on stderr, exit 1) and the hooks do nothing but keep stop latches and goal holds closed;
`ALIGN_ALLOW_UNSUPPORTED_NODE=1` skips that check (the tests set it, since a test machine may run an older Node).

## Team budgets

`align budget [--team <name>] [--workspace <name|id>]` reads this folder's goal team or sole team and shows
this UTC month's budget, spend, forecast and allowance left. Amounts are list-price estimates. Lower bounds
say "at least" and upper bounds say "at most". Unpriced requests are counted. No budget is stated plainly. After printing its figures, a successful read makes a best-effort update to that team's local figure and matching confirmed session snapshots. It skips the update while sync holds its lock and confirms only the current folder's latest shared session when attribution is stale. A local update failure does not fail the read.

`align budget request --amount <USD> --reason <text> [--goal <ref>] [--team <name>] [--session <ref> ...]`
files a request for this month, using the folder's goal by default. `--workspace` selects a workspace when
needed. Teams are listed by name. An ambiguous team needs `--team <name>`. Attached sessions must be your shared sessions in that workspace.
Every terminal request waits for a person in Align, including amounts within the allowance. Its record says
the device it was filed from and that Align cannot tell whether the person or an agent on that device ran the command. These commands never decide a request or grant authority.

The existing one-pass sync refreshes at most 100 shared sessions at a time, with rotation. It briefly reuses
matching session attribution, including nothing-to-report answers, and each workspace/team/month budget for five minutes across passes while its change stamp is unchanged. The existing directive response carries private stamps without names or amounts. Setting, changing or removing a budget, granting more or passing a grant expiry invalidates the matching team read in that pass. An unchanged cached pass makes zero budget requests. Missing fields and 404 budget routes leave sync working. It makes at most 120 budget reads and waits at most two seconds per pass. Local
snapshots live in `budgets-cache/`, outside goal feeds; persistent dedupe markers live in `budget-shown/`.
Uninstall removes these directories and the attribution cache. Stopping sharing, removal and sign-out remove session caches; old-month markers are pruned. Hooks use only local files, with no network or lock wait. At the next
turn they may deliver one `[Align]` note at 80 percent and one at 100 percent per session and UTC month.
A fresh known priced subtotal can cross a threshold even when it is a lower bound. An unpriced request alone
cannot cross; unknown totals, future observations and session mismatches give no new crossing. Once a sync observes a crossing, it remains due at the next turn however long the pause within the same UTC month and team, unless a newer accepted read shows a removed budget or changed effective amount. Removing a budget clears due notes on the next successful pass. Claude Code can show a user-only warning at the next main-session tool call during a long turn, with no budget context added then. The next prompt still gets its context line. Each threshold has at most one user message and one context line across all delivery points and restarts. Codex user-only tool messages are not verified, so it keeps next-prompt behavior. Notes state
what was reached, when the estimate was read, that work continues, that they grant no authority and that the person can ask for more in
Align. Model-context notes contain no runnable command or instruction. The separate person-only message addresses the person and names Spend and the request command. Workspace sync uses no background service.

Budget, burn, forecast, history and spend in no goal are visible only to that team's members and workspace owners. The monthly CSV names the same goal-bound team rows as the on-screen report. Hidden goals remain unnamed and other teams' spend in no goal remains unallocated.

Spend states current 80 and 100 percent crossings with the computation time. Home shows first observed monthly
crossings to team leads and workspace owners under Since you last looked's existing visit rules. These are
information and never affect Needs or its count. Existing refreshes suffice; no polling is added.

Team budgets have no minimum team size. Align offers no per-person spend view; totals for a team with fewer
than three members can reveal one person's spend. Earlier no-goal usage without a recorded home team stays
unallocated and prevents an exact team total. Closed-month budget reads include grants that applied in that month.
Requests name their authenticated filing source. Terminal records name the device and say Align cannot tell
whether the person or an agent on that device ran the command. Terminal requests always wait for a person.
Creation limits apply per requester, with a larger workspace ceiling.

Running sessions can act on a figure up to five minutes old. `align budget` refreshes this device's cached figure.
Budget reads run last in a sync pass. Local snapshots include the non-secret server clock offset, preserve pending
crossings through rejected figures and temporary refusals, and store only needed fields. Hooks deliver separate model-context and person-only
messages; only the person's message may name the request command. Sign-out removes budget delivery markers;
stop-sharing keeps them so sharing again in the same month does not repeat a note.
