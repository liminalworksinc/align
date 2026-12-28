# Harness facts the agent relies on

Verified 2026-10-22 against primary sources. Quotes are short and exact. Local observations come from reading the
shape (field names, counts) of real files on the development machine; no real content was copied into fixtures.

## Claude Code hooks

Source: https://code.claude.com/docs/en/hooks (markdown at https://code.claude.com/docs/en/hooks.md)

- Common input: `session_id`, `prompt_id` ("UUID for the user prompt being processed. Absent until the first user
  input"), `transcript_path` ("written asynchronously and may lag the current turn"), `cwd`, `permission_mode`,
  `hook_event_name`, and `agent_id`/`agent_type` inside subagents.
- `SessionStart` input `source`: `startup`, `resume`, `clear`, `compact`, `fork`. Output
  `hookSpecificOutput.additionalContext`.
- `UserPromptSubmit`: input `prompt`. `decision: "block"` "stops the prompt before it reaches Claude"; `reason` is
  "Shown to the user when decision is block. Not added to context." Plain stdout on exit 0 becomes context, so the hook
  only ever prints JSON or nothing. The block message ends with `Original prompt:` and the text is still written to the
  local transcript (it never reaches the model).
- `PreToolUse`: `hookSpecificOutput.permissionDecision` in `allow | deny | ask | defer`; for deny,
  `permissionDecisionReason` is "shown to Claude".
- Exit codes: 0 applies JSON; 2 blocks; any other code is a non-blocking error and the action proceeds. A crashed hook
  therefore fails open, so the latch path must print the deny JSON itself (it does, including on its own deadline).
- `timeout` is in seconds (600 default; 30 on UserPromptSubmit). Align sets 5 and enforces 300 ms internally.
- `additionalContext` and `systemMessage` are each capped at 10,000 characters (overflow goes to a file plus a
  2,000-character preview). `systemMessage` is "a warning shown to the user". `suppressOutput` "has no effect".
- Subagents: "When a subagent calls a tool, tool events such as `PreToolUse` and `PostToolUse` fire the same
  configured hooks as in the main conversation", with `agent_id`/`agent_type` set. Context lands "at the point where the
  hook fired". Checked with Claude Code 2.1.309 on 10-22: a marker returned from the subagent's PreToolUse appeared only
  in `subagents/agent-<id>.jsonl`, never in the main transcript. So the mid-turn delta skips calls with `agent_id`
  (the stop latch still applies there).
- "When an event fires, Claude Code runs the matching hooks in parallel", and parallel tool calls each fire
  PreToolUse. The mid-turn delta takes a lock directory so only one of them delivers it.
- `Stop` hooks "don't fire on user interrupts. API errors fire StopFailure instead." StopFailure's output and exit
  code are ignored; Align uses it only to start the end-of-turn sync. Codex has no StopFailure.
- A `Stop` hook that returns `additionalContext` or `decision: "block"` keeps the turn going, so Align's Stop prints
  nothing.
- `Stop` input carries `last_assistant_message` (checked 10-30): `transcript_path` "may not yet include the current
  turn's most recent messages when a hook fires. Hooks that need the final assistant text of the current turn should
  use `last_assistant_message` on Stop". Codex's Stop input has `last_assistant_message` (`string | null`, "Latest
  assistant message text, if available"). The drift check (D5) uses it, and reads the transcript tail only when it is
  absent.
- Codex 0.163 "code mode" (observed in the 10-22 recorded demo): the model calls one `exec` tool whose input is
  JavaScript calling `tools.apply_patch(...)` and `tools.exec_command(...)`. A nested `apply_patch` still fires
  PreToolUse with `tool_name: "apply_patch"` and the patch in `tool_input.command` (its edits were recorded and its
  hook context reached the model as a developer message), but a file written by a script inside `exec_command`
  (`python3 - <<PY ... write_bytes`) is invisible to every hook. Claude Sonnet 5.5 and Haiku 5.5 also wrote files with
  `printf >>` and `cat >> <<EOF` in that demo. Hence shell-write parsing in PreToolUse and git-based detection in the
  sync pass.
- Checked with Claude Code 2.1.316 on 11-02 (`claude -p`, a plugin logging every hook input): `PreToolUse` and
  `PostToolUse` carry the same `tool_use_id`. An `Edit` refused at the permission prompt fires `PreToolUse` and no
  `PostToolUse`, `PostToolUseFailure` or `PermissionDenied`. An `Edit` of a file changed since it was read whose
  `old_string` no longer matches fails with `File has been modified since read, either by the user or by a linter.`
  before any hook (no `PreToolUse`, no `PostToolUseFailure`); one that still applies cleanly runs with a note. A Bash
  command that exits non-zero fires `PostToolUseFailure` (with `error: "Exit code 1"`), not `PostToolUse`. Claude
  Code also blocks a standalone `sleep <n>` command. Hence edits counted on `PostToolUse` confirmation, and the
  sibling-change note at the next prompt or tool call (A1-local-1, A1-local-3).
- Checked 11-02 (E2E acycle2 A2-local-1): a session whose only tool call is refused at the permission prompt never
  fires `PostToolUse`, so "this session's PostToolUse hook has run" cannot tell the hook that PostToolUse is installed.
  Hence the plugin's `PreToolUse` command carries `--post-tool-use` (what Claude Code loaded at the session's start
  says so), and edits wait for their own `PostToolUse` from the first call. A subagent's `PreToolUse`/`PostToolUse`
  carry the parent's `session_id` plus `agent_id`; context returned there stays in the subagent, so the
  sibling-change note, like the mid-turn delta, skips calls with `agent_id` (A2-local-3). Real `claude -p` runs with
  2.1.316 on 11-02 (`/tmp/align-work/a2local-fix-home/runs`): rB2's only call, a `Write` refused in
  `--permission-mode default`, was recorded waiting for its PostToolUse and never counted after another session wrote
  the same content (rA2); in rB8 a subagent's `cat`, `git log` and `ls` ran after a sibling edit, got no note, and the
  main agent's re-read after Claude Code's "File has been modified since read" refusal got the note naming the
  sibling; rB11's `git commit -m` with nothing staged fired `PostToolUseFailure` and was recorded `failed`.
- Observed with Claude Code 2.1.316 (E2E acycle3, real `claude -p`): a run killed with SIGKILL or interrupted with
  SIGINT during a Bash call that had already written its file fires no `PostToolUse`, `PostToolUseFailure` or `Stop`
  for it; an interactive Esc interrupt fires the next `UserPromptSubmit` only. A Bash command that writes and then
  exits non-zero fires `PostToolUseFailure` though its file was written, and `mv` keeps the source's change time. Hence
  a shell write is decided by its file's content (hashed at `PreToolUse`) on either event, a commit by HEAD's reflog on
  either event, and a call with no verdict by its content evidence at the session's next hook or, a minute on, by the
  sync pass (A3-local-1, 5, 6). A call refused at the prompt leaves the same traces, so what such a call shows is
  uploaded only when its file last changed before a later hook of the same turn. Claude Code runs a hook command through `/bin/sh -c`, so the hook's parent process is
  that shell, not Claude Code (checked 11-02 with a logging hook): the hook cannot cheaply tell whether its session's
  process is still alive, so liveness is not used.
- Plugins: a folder in `~/.claude/skills/` "that contains a `.claude-plugin/plugin.json` is a skills-directory plugin"
  that Claude Code "loads ... when a session starts, with no flag and no install step"; its `hooks/hooks.json` uses
  the settings `hooks` shape. `claude plugin disable <name>@skills-dir` turns it off. Checked with 2.1.309:
  `claude plugin list` shows `align@skills-dir` loaded and its hooks fire. A hook in both settings.json and a plugin
  "runs twice", hence install removes older Align handlers from settings.json.
- Read 2026-12-22: shell commands arrive as `Bash`, as `PowerShell` (`tool_input.command`; "On Windows without Git Bash
  ... Claude Code doesn't register the Bash tool at all") and as `Monitor` with a `command`. Align reads all three as
  shell commands.
- Read 2026-12-22: a command a skill runs while it loads fires `PreSkillShellCommand` (2.1.332 and later) and never
  `PreToolUse`. Align does not register it, so a stop does not block it. An older version that finds the name in a
  settings file "opens each interactive terminal session with a warning dialog", and no page says what it does with an
  unknown name in a plugin's `hooks/hooks.json`, which is where Align's hooks are.
- Read 2026-12-22: `onFailure: "block"` (2.1.295 and later) blocks the action when the hook fails or times out. Align
  does not set it, so a crashed hook lets the call go on.
- What keeps the plugin from loading, read 2026-12-22 in managed-settings.md, settings.md and plugins/loading.md:
  `disableAllHooks`; `enabledPlugins` with `"align@skills-dir": false`; and in managed settings
  `strictPluginOnlyCustomization` with any kind, `strictKnownMarketplaces` without `{ "source": "skills-dir" }`,
  `blockedMarketplaces` with it, and `allowManagedHooksOnly` unless managed `enabledPlugins` turns the plugin on.
  `claude plugin disable align@skills-dir` was run with 2.1.357 and writes the `enabledPlugins` form.
- A cloud session does not read `~/.claude` ("your copies aren't read in the cloud environment"), so Align is not there.

### Budget warnings at a tool call (2026-11-17)

The synchronous Claude Code PreToolUse contract supports a user-visible `systemMessage` separate from
`hookSpecificOutput.additionalContext`. Budget warnings use only `systemMessage`: they do not enter the model's
context. The current primary hooks reference was re-read for this change:
https://code.claude.com/docs/en/hooks#json-output and https://code.claude.com/docs/en/hooks#pretooluse.
This applies to synchronous hooks only. An async hook's output can become context and is not used here.
Align skips subagents and uses the existing non-waiting delivery lock. Persistent message markers are independent
of next-prompt context markers; prompt-first delivery consumes the message opportunity too. Output-field routing
and dedupe are covered by listener-free tests.

Checked on 2026-11-19 in a real Claude Code 2.1.328 run (`claude -p`, stream output): a PreToolUse command hook
on `Read` that prints only `{"systemMessage": "..."}` produced a `system` event with subtype `informational`,
level `notice` and content `PreToolUse:Read says: <the message>`. Asked afterwards to quote any such text in its
context, the model reported none. So the field reaches the person and not the model. That run used a stand-in hook
that prints the same field. The Align hook itself has not been watched end to end in an interactive terminal
against a server with a crossed budget.

Codex user-visible tool-call messages that stay outside model context are **not verified**. Budget information on
Codex remains at the next prompt. No budget field is added to its tool-call output.

## Claude Code telemetry

Source: https://code.claude.com/docs/en/monitoring-usage and the CHANGELOG at
https://raw.githubusercontent.com/anthropics/claude-code/main/CHANGELOG.md

- Env: `CLAUDE_CODE_ENABLE_TELEMETRY=1`; `OTEL_LOGS_EXPORTER` (`otlp|console|none`); `OTEL_EXPORTER_OTLP_LOGS_PROTOCOL`
  (`grpc|http/json|http/protobuf`; "Claude Code has no default protocol"); `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT` (example
  `http://localhost:4318/v1/logs`); `OTEL_METRICS_EXPORTER=none` is valid; `OTEL_LOGS_EXPORT_INTERVAL` in ms, default
  5000; `OTEL_LOG_USER_PROMPTS` "default: disabled"; `OTEL_LOG_TOOL_DETAILS` default disabled.
- "Claude Code ignores the OpenTelemetry exporter variables in a repository's `.claude/settings.json`"; set them in
  managed settings or `~/.claude/settings.json` `env`. (Align no longer uses telemetry, so install does not edit it.)
- `claude_code.api_request` attributes: `event.name` (`"api_request"`), `event.timestamp`, `model`, `cost_usd`,
  `cost_usd_micros`, `duration_ms`, `input_tokens` ("excluding tokens read from or written to the prompt cache"),
  `output_tokens`, `cache_read_tokens`, `cache_creation_tokens`, `request_id`, `client_request_id`, `speed`,
  `query_source`, `effort`, `agent.name` and other attribution names. Events also carry `prompt.id`; `session.id` is a
  standard attribute ("which `/clear` replaces").
- CHANGELOG 2.1.300: "Added `cache_creation_5m_tokens` and `cache_creation_1h_tokens` to the OpenTelemetry
  `api_request` event". The monitoring page's attribute list does not show them yet.
- "Claude Code counts each streaming response toward the cost and token metrics exactly once"; retries are not logged
  as separate events (`api_error` is terminal). "Cost metrics are approximations."
- `request_id` is "persisted as `requestId` on the transcript's assistant entries" (documented as version-specific),
  which is the cross-source dedupe key.
- Standard attributes include `user.email` when signed in. The receiver drops it with everything else not allowlisted.

## Codex hooks

Source: https://learn.chatgpt.com/docs/hooks (markdown at https://learn.chatgpt.com/docs/hooks.md)

- Locations include `~/.codex/hooks.json` and inline `[hooks]` in `~/.codex/config.toml`; both in one layer are merged
  "and warns at startup". Install uses `hooks.json`.
- Trust: "Codex records trust against the hook's current hash, so new or changed hooks are marked for review and
  skipped until trusted." Review happens in `/hooks`. Align never writes trust entries.
- Common input: `session_id` ("Subagent hooks use the parent session id"), `transcript_path`, `cwd`,
  `hook_event_name`, `model`; turn-scoped events add `turn_id`.
- `SessionStart` `source`: `startup|resume|clear|compact|fork`; `hookSpecificOutput.additionalContext` is developer
  context. `UserPromptSubmit`: `turn_id`, `prompt`; block with `{ "decision": "block", "reason": ... }`.
- `PreToolUse`: deny with `hookSpecificOutput.permissionDecision: "deny"` (legacy `decision: "block"` and exit 2 also
  work). Returning `continue`, `stopReason` or `suppressOutput` there "marks that hook run as failed ... and continues
  the tool call", so the hook never returns them. Hosted tools such as WebSearch do not pass through PreToolUse; the docs
  say to "Treat tool hooks as a useful guardrail, not a complete enforcement boundary."
- Model-visible hook output defaults to "roughly 2,500 tokens" (`additionalContextLimit`). `timeout` is seconds,
  default 600. `matcher` `"*"` matches everything; UserPromptSubmit ignores matchers.
- Background hooks: "Finishing a background hook doesn't start a new turn." Align uses no background hooks.
- Trust, run with Codex 0.179.0 on 2026-12-22 in an isolated home: `hooks/list` calls Align's four hooks `untrusted`
  after `align install`. Trusting one writes `[hooks.state."<hooks.json>:<event>:<group>:<handler>"]` with
  `trusted_hash` to `config.toml`; turning one off writes `enabled = false`. Doctor computes the same hash
  (`src/adapters/shared/hooks-off.ts`) and reads `hooks = false` under `[features]` (older name `codex_hooks`) and
  `allow_managed_hooks_only` in `requirements.toml`.
- Release notes 0.166.0 (2026-10-29): a shell call's `cwd` in `PreToolUse` is the folder the command runs in, no longer
  the session's. So a folder rule is matched on the folder recorded at the session's start.
- Release notes 0.173.0 (2026-12-02): "Supported synchronous command and MCP tool hooks can set `onFailure` to `block`."
  Align does not set it.
- Codex in the cloud "does not support command ... handlers, hooks from local configuration", so Align is not there.
- Re-read 11-02 (E2E acycle2 A2-local-1). Events now listed: `PreToolUse`, `PermissionRequest`, `PostToolUse`,
  `PreCompact`, `PostCompact`, `UserPromptSubmit`, `SubagentStop`, `Stop`. `PreToolUse` and `PostToolUse` input carry
  `tool_use_id` ("Tool-call id for this invocation"); `PostToolUse` adds `tool_response` ("Tool-specific output ...
  Other local function tools normally send their model-facing output"), no documented exit status or success flag.
  `PostToolUse` "runs after supported tools produce output, including Bash, `apply_patch` ... For Bash, it also runs
  after commands that exit with a non-zero status." The docs say nothing about a call refused at the approval prompt
  (whether `PostToolUse` fires, and with what), and `PermissionRequest` "doesn't run for commands that don't need
  approval". A `matcher` of `apply_patch` also matches `Edit` and `Write`, with `tool_name` still `apply_patch`.
  So Align installs no Codex `PostToolUse` (a new hook is also skipped until the user trusts it in `/hooks`) and
  confirms a Codex edit by content instead: at `PreToolUse` the hook keeps hashes of the regions of lines the file is
  to hold afterwards that are not in it yet (each hunk's lines after the patch, context included; an `Add File`'s
  whole content), else of the removed lines present once, else whether the file exists, and of a shell write's target
  content; the edit counts once the file shows them and nothing else explains the change (another session's edit of
  the file that ran meanwhile, one the git pass found, an unshared session's write). The session's next hook from the
  same agent at least 2 seconds on decides either way, so content that appears later never counts (E2E acycle3
  A3-local-3, 4); its `Stop` or next prompt decides the rest (`src/hooks/evidence.ts`). A Codex commit counts once
  HEAD's reflog has its subject after the reflog length recorded at `PreToolUse`. No Codex binary or account was
  available here, so these were exercised through the installed `hook.js codex <event>`, as the acycle2 and acycle3
  testers did. A Codex shell write counts when its file's content changed, whatever the command's exit status.
- Remaining limits of that content evidence (11-03, 12-23): Codex tells hooks nothing about a refused `apply_patch`, so
  when the user or a script writes the patch's content between its `PreToolUse` and a later hook of the same turn
  (usually seconds), it counts; when another change meets it in the same file in that window, neither counts for it
  (missed credit); a Codex session killed or interrupted mid-call has no later hook in that turn, so its edit counts for
  the cards and holds on this computer and is never uploaded. The rollout records the outcome, but reading it is outside a hook's 300 ms and was not verified
  here.

## Codex telemetry

Sources: https://learn.chatgpt.com/docs/config-file/config-reference.md, https://learn.chatgpt.com/docs/config-file/config-advanced.md
(Observability and telemetry), and the emitter source at openai/codex `codex-rs/otel/src/events/session_telemetry.rs`
(main branch, read through the GitHub API).

- `[otel]`: `exporter = none | otlp-http | otlp-grpc`, `exporter.<id>.endpoint`, `exporter.<id>.protocol`
  (`binary | json`), `log_user_prompt` ("Opt in to exporting raw user prompts"). `metrics_exporter` defaults to
  `statsig`; Align does not touch it.
- `codex.sse_event` carries "token counts on `response.completed`". In source the fields are `input_token_count`,
  `output_token_count`, `cached_token_count`, `cache_write_token_count`, `reasoning_token_count`, `tool_token_count`,
  plus common `conversation.id`, `model`, `auth_mode`, `user.email`. There is no response id and no turn id.

## Local file shapes (read-only observation)

- Codex rollouts (`~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`): `token_usage_record.payload` has `thread_id`,
  `turn_id`, `session_id`, `root_turn_id`, `response_id`, `usage{input_tokens, cached_input_tokens,
  cache_write_input_tokens, output_tokens, reasoning_output_tokens, total_tokens}` and no model (the model comes from
  `turn_context.payload.model`). `event_msg/token_count` repeats: one file had 824 token_count lines for 765 responses.
  `session_meta.payload` has `id`, `session_id`, `parent_thread_id`, `source`, `thread_source`
  (`user | subagent | guardian_review`); guardian threads run `codex-auto-review`. Across 78,161 records,
  `cache_write_input_tokens` was always 0 and `total_tokens = input_tokens + output_tokens`.
- Codex rollouts, read 2026-12-23 in the source of 0.180.0 (`protocol/src/protocol.rs`, `rollout/src/policy.rs`,
  `core/src/session`):
  - The speed of a session is `event_msg/thread_settings_applied.thread_settings.service_tier`: `priority` (Fast),
    `ultrafast`, `flex` or `default`, left out for standard. It is written at the first turn, on a change and on resume;
    `thread_id` names its owner, also in copied history. Versions around 0.130 do not write it. No usage record names a
    speed.
  - A paginated log keeps a typed prompt as `event_msg/item_completed` with `item.type: "UserMessage"` and has no
    `user_message` event. The user `response_item` lines hold text the app adds too.
  - An automatic approval review is `raw_response_completed` with `guardian` (0.175.0 and later), under the same response
    id as in the review's own log.
- Claude transcripts: user lines carry `promptId`; assistant lines carry `requestId` and repeat usage per content block.
  950 of 1,255 requests had several finalized rows, never with differing usage. Subagent transcripts often never set
  `stop_reason` (154 of 565 requests in 20 files), so unfinalized rows are billed from their last copy after 10 idle
  minutes, as liminal-desktop does.
- `~/.claude.json` has `oauthAccount` when signed in with a Claude account; `~/.codex/auth.json` has
  `auth_mode: "chatgpt" | "apikey"`.

## Where this contradicts or refines the plan or WIRE.md

0. Metering is transcripts and rollouts only (decided 10-22): no OTel receiver, no telemetry settings written by
   `align install`, no daemon. The OTel facts above are kept for reference. Hooks start a one-pass `align sync`
   instead of feeding a long-running process.
1. Codex OTel could not have been the primary meter anyway: `response.completed` has no response id, so it cannot be
   deduplicated against rollouts. Codex is metered from rollout `token_usage_record` (keyed by `response_id`).
2. `/clear` gives Claude a new `session.id`, so a per-session share does not carry across `/clear`. A folder rule
   (`align share --dir`) covers it: the new session starts in the same folder and is shared from its start. Without a
   rule the new session starts private and the hook shows a user-only hint.
3. The stop latch covers every tool that passes through PreToolUse (Claude matcher `*`; Codex shell, apply_patch, MCP
   and local function tools). Codex hosted tools are outside it, per the Codex docs. A stop issued from the web lands
   at the first tool call after the next sync pass (at most about 30 s during an autonomous run).
4. When a hook blocks a prompt (an `::align` command), Claude Code puts the original text back in the input box; the
   user clears it with Ctrl+U before typing the next prompt.
5. Transcript cache writes without the 5m/1h split stay `cache_write_unsplit` and unpriced instead of assuming a tier.

## Antigravity hooks and transcripts (verified 2026-12-07)

- Config target: `~/.gemini/config/hooks.json` and `~/.gemini/config/mcp_config.json`.
- Disambiguation from Gemini CLI: both Antigravity and Gemini CLI store state under `~/.gemini/`. Detection for
  Antigravity probes `~/.gemini/antigravity/`, `~/.gemini/config/hooks.json`, `~/.gemini/config/mcp_config.json`, or
  `agy` on `PATH`, and never triggers from bare `~/.gemini/` or `~/.gemini/settings.json`. Install never touches
  `~/.gemini/settings.json`.
- Registered events: `SessionStart`, `PreInvocation`, `PreToolUse` (matcher `"*"`), `PostToolUse` (matcher `"*"`),
  `Stop`, timeout `5` seconds.
- Payload shape: `conversation_id` (or `conversationId` / `session_id`), `workspace_paths[0]` (or `cwd` /
  `workspace_root`). `PreToolUse` nests tool fields inside `toolCall: { id, name, args }` (with some argument values
  double-encoded as JSON string literals). The hot adapter unwraps `toolCall` and decodes double-encoded strings before
  the v3 gate and workspace handlers run.
- Output contract: Antigravity requires valid JSON on stdout (never empty string; empty allow is `{}`).
  - `PreToolUse` deny: `{"decision":"deny","reason":...}` (exit 0).
  - `PreInvocation` has no `decision`. A blocked prompt is
    `{"injectSteps":[{"errorMessage":{"userMessage":...}}],"terminationBehavior":"terminate"}`: `terminate` stops before
    the model is called, and the error step is shown to the person and not sent to the model.
  - `SessionStart` / `PreInvocation` context injection: `{"injectSteps":[{"systemMessage":{"systemMessage":...}}]}`
    (capped at 9,000 characters). `PreToolUse` and `PostToolUse` do not support advisory context injection (`midTurnContextInject: false`),
    so goal deltas wait for the next `PreInvocation`.
  - `Stop` continue: `{"decision":"continue","reason":...}` (exit 0).
- The prompt arrives as `lastUserInput` and the model as `modelName`. `PreInvocation` runs before every model call and
  documents no turn id, so each call of a turn is recorded as its own root turn.
- Subagents have a conversation of their own. The page (read again on 2026-12-22) says of `rootConversationId`: "In a
  subagent, this is the ID of the top-level conversation it belongs to, so you can treat a conversation and all of its
  subagents as one unit", equal to `conversationId` otherwise, sent by the app from 2.38.0 and the command line from
  1.5.22. So the hook reads the session as `rootConversationId` and the subagent as `conversationId`. In an older build a
  subagent cannot be told apart from a session of its own, and a stop does not reach it.
- This computer's service knows each conversation as a session of its own. While it runs, a rule, a lock or a message for
  one session is for the conversation it names, so one for the main conversation does not hold its subagents. One for the
  repository holds in both.
- Only the hooks see that field. The log of a subagent is still read as a conversation of its own, so its tokens are not
  counted with the session it works for.
- The output contract and field names were read in Antigravity's hook documentation
  (`https://antigravity.google/docs/hooks`) on 2026-12-21 and verified live on 2026-12-28 with `agy 1.6.4`
  (`agy --no-server --print-timeout 60s --print=...`) against the installed Align hooks in an isolated `ALIGN_HOME`:
  `SessionStart` and `PreInvocation` injected goal context (title, version, and limit quoted back by the model;
  `context-cost` recorded both model and person bytes), `PreToolUse` denied `run_command` fail-closed under a goal hold
  before a canary file could be created, and `PreInvocation` terminated `::align status` before calling the model (exit
  3 with local status printed on stderr). Subagent `rootConversationId` hold propagation remains covered by unit tests
  and has not yet been run live in a multi-subagent `agy` session.
- Local metering: `exact_tokens` from `~/.gemini/antigravity/brain/<conv>/.system_generated/logs/transcript.jsonl`
  (`PLANNER_RESPONSE` and `CHECKPOINT` rows keyed by `antigravity:<conv>:step:<step_index>`). Note: `input_tokens` is
  treated as excluding `cache_read_tokens`; verify against future builds if Antigravity changes to inclusive counts.

## Cursor hooks and metering honesty (verified 2026-12-07)

- New name, announced 2026-11-30 (https://forum.cursor.com/t/cursor-is-now-grok-build/179623): "Cursor becomes the Grok
  Build desktop app", and Grok Build's terminal app takes the place of Cursor's command line. The desktop app keeps
  `~/.cursor/hooks.json` and the contract below (https://docs.grok.com/build/agents-window/hooks, read 2026-12-22). Not
  run here, like the terminal app.
- The terminal app has a contract of its own (https://docs.grok.com/build/features/hooks), also for hooks from a
  `.cursor/hooks.json`: camelCase input (`hookEventName`, `sessionId`, `toolName`, `toolInput`) and no
  `conversation_id`; exit 2 or `{"decision":"deny","reason":...}` blocks a tool call; a blocked prompt is
  `{"decision":"block","reason":...}`; "For passive events, stdout is ignored". Nothing a hook prints reaches the model.
  So Align answers a refusal in both spellings with exit 2, prints no other text there and never records a plan version or
  a notice as told: both stay on the computer. UNKNOWN: whether it reads the file in the home folder (its page names only
  `.cursor/`), and what a hook gets as `toolName`. Its settings page (https://docs.grok.com/build/settings/reference, read
  2026-12-23) names the tools `write` and `web_fetch`, and `bash`, `edit`, `read` and `grep` in permission rules. Align's
  rules read all six.
- Of the earlier command line, staff wrote on 2026-11-11 that it reads `~/.cursor/hooks.json`, answering a person whose
  hooks there never ran, and that with `-p` it runs no `stop`, `beforeSubmitPrompt` or `afterAgentResponse`
  (https://forum.cursor.com/t/177989).
- On Windows the command line put a byte order mark before the JSON (staff, 2026-08-14,
  https://forum.cursor.com/t/168407). The hook drops one leading mark for every app.
- The app can also run the hooks it finds in Claude Code's settings and gives them its own payload
  (https://docs.grok.com/build/agents-window/reference/third-party-hooks). So the Claude Code route ignores a payload
  with `conversation_id`, `cursor_version` or `hookEventName`: Cursor's own hooks answer for that conversation.
- Cloud agents do not run hooks from the home folder ("User-level hooks (`~/.cursor/hooks.json`) are not available in
  cloud agents"), only those in the repository.
- Config target: `~/.cursor/hooks.json` (`"version": 1`) and `~/.cursor/mcp.json`.
- Detection: `~/.cursor/`, `~/Library/Application Support/Cursor` (macOS), `~/.config/Cursor` (Linux), or `cursor` on
  `PATH`.
- Hook schema: flat array of command objects per camelCase event (`sessionStart`, `beforeSubmitPrompt`, `preToolUse`,
  `beforeShellExecution`, `postToolUse`, `stop`), timeout `5` seconds. Both `preToolUse` and `beforeShellExecution` set
  native `"failClosed": true` so process crashes or timeouts block execution instead of failing open.
- Payload shape: `conversation_id`, `generation_id` (`rootTurnId`), `cwd` / `workspace_roots[0]`. `beforeShellExecution`
  sends `{ command, cwd }` without `tool_name` and is normalized into `tool: { name: "Shell", input: { command, cwd } }`.
- Output contract:
  - `preToolUse` / `beforeShellExecution` allow: `{"permission":"allow"}` (exit 0).
  - `preToolUse` / `beforeShellExecution` deny: `{"permission":"deny","user_message":...,"agent_message":...}` (exit 0;
    fallback crash/timeout deny exits with code `2` plus stderr and deny JSON).
  - `beforeSubmitPrompt` block: `{"continue":false,"user_message":...}` (exit 0).
  - `sessionStart` / `postToolUse` context injection: `{"additional_context":...}` (capped at 8,000 characters).
    `beforeSubmitPrompt` documents only `continue` and `user_message` (shown when the prompt is blocked), so a prompt
    hook that allows the prompt prints `{}`. Goal changes, sibling notes and budget notes reach the model after the main
    agent's next tool call, and `applied` is recorded then. Notices to the person and requests are not shown in Cursor.
  - `stop` continue: `{"followup_message":...}` (exit 0).
- `postToolUse` carries the result as JSON text in `tool_output`; a shell call's has `exitCode`.
  - Read in Cursor's hook documentation (`https://cursor.com/docs/agent/hooks`) on 2026-12-21 and covered by tests of the
    bytes Align writes. Not tried in a running Cursor.
- Local metering boundary: `partial_unmetered`. Local transcripts under
  `~/.cursor/projects/<hash>/agent-transcripts/<id>/<id>.jsonl` provide session discovery, but Cursor bills token usage
  cloud-side and local token counters are unreliable or empty. Align never fabricates `$0.00` or synthetic token usage
  rows for Cursor and reports Cursor spend explicitly as `"Spend not metered locally"`.

## Gemini CLI hooks, MCP, and metering (verified 2026-12-07)

- Who still has it (https://github.com/google-gemini/gemini-cli, read 2026-12-22): "Enterprise Code Assist only", plus
  paid API and Vertex keys. Free and Google AI Pro and Ultra accounts moved to Antigravity's command line on 2026-06-18.
  Not run here.
- A hook that exits with a code other than 0 or 2 is a warning and "the CLI continues", so a crashed hook lets the call go
  on (`docs/hooks/reference.md`). `hooksConfig.enabled: false` runs no hook, and `hooksConfig.disabled` lists hooks by
  name (`docs/reference/configuration.md`); doctor reads both.
- Config target: `~/.gemini/settings.json` (top-level `"hooks"` and optional `"mcpServers.align"`).
- Disambiguation from Antigravity: detection probes `~/.gemini/settings.json`, `~/.gemini/tmp/`, or `gemini` on `PATH`,
  and never triggers from `~/.gemini/antigravity/` or `~/.gemini/config/` alone. Install never touches `~/.gemini/config/`.
- Critical wire details:
  - `timeout` is in **milliseconds** (`5000`, not `5`).
  - `BeforeTool` and `AfterTool` use RegExp matchers (`".*"`), whereas `SessionStart`, `BeforeAgent`, and `AfterAgent`
    use `"*"`.
  - Strict JSON-only stdout: any non-JSON stdout causes Gemini CLI to ignore the hook and fail open.
- Output contract:
  - `BeforeTool` / `BeforeAgent` deny: `{"decision":"deny","reason":...}` (exit 0; fallback crash/timeout deny exits
    with code `2` plus stderr and deny JSON).
  - `SessionStart` / `BeforeAgent` context injection:
    `{"hookSpecificOutput":{"hookEventName":<event>,"additionalContext":...}}` (capped at 9,000 characters).
  - Default allow: `{}` (exit 0).
- `AfterTool` carries the result as `tool_response.llmContent`, the text its model reads. For `run_shell_command` that is
  `Output: <text>`, then lines such as `Exit Code: 1` or `Signal: 9`; an exit code of 0 can be left out. No call id.
  Covered by tests of these texts, not tried in a running Gemini CLI.
- MCP registration: `mcpServers.align = { "httpUrl": "<origin>/api/mcp", "oauth": { "enabled": true }, "timeout": 10000 }`.
  Requires a one-time `/mcp auth align` inside Gemini CLI.
- Local metering: `exact_tokens` from `~/.gemini/tmp/<hash>/chats/*.jsonl` and legacy whole-session `*.json` snapshots
  (supporting `GEMINI_DATA_DIR` and `GEMINI_CLI_HOME` overrides). A subagent's log is `chats/<session id>/<its id>.jsonl`
  and names its session nowhere else (`chatRecordingService.ts`), so its requests count to the session of the folder. Thought tokens are folded into `output_tokens`
  (consistent with Codex `reasoning_output_tokens`), keyed deterministically by `gemini-cli:<session_id>:<message_id>`.

## OpenCode plugin adapter (verified 2026-12-07)

- Local only: its sessions cannot be shared, so a team's plan, hold or stop does not reach them.
- One file serves both versions, as https://opencode.ai/docs/build/plugins/migrate-v1/ describes (read 2026-12-22): the
  default export has `id`, `server` (OpenCode 1, from 1.18.29) and `setup` (OpenCode 2). "V1 plugin implementations do not
  run in V2." Version 2 gives `ctx.session.hook("context")`, `ctx.tool.hook("execute.before" | "execute.after")`,
  `ctx.session.context`, `ctx.session.prompt` and `ctx.event.subscribe`; a turn's end is `session.execution.succeeded`,
  `.failed` or `.interrupted` (source of 2.6.7). Neither version was run here.
- Config target: `${XDG_CONFIG_HOME:-~/.config}/opencode/plugins/align.ts` (managed shim re-exporting Align's compiled
  `opencode-plugin.js`) and optional `${XDG_CONFIG_HOME:-~/.config}/opencode/opencode.json` remote MCP registration.
- Enforcement and metering: `hard_fail_closed` via `tool.execute.before` throws and `plugin_reported` metering via
  `client.session.messages()` on `session.idle`.

