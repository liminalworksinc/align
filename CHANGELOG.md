# Changelog

## 2026-12-18: The teammate relay is on again on the sandbox

- `fly.toml` turns the Teammate Inbox relay back on (`ALIGN_V3_RELAY = "1"`) at schema 40. It was off from 2026-12-15. Handoff invites by email need the sender's approval, and only owners invite people from outside unless an owner allows members.

## 2026-12-18: align CLI 0.5.0 is the published release

- `agent-v0.5.0` is published, built from `main` at `907fac39` with attested provenance. The Apps tab's install line, `scripts/install.sh`, the Homebrew formula and the public page now name 0.5.0 and its checksums. To move the Align background service to it, run `align supervise uninstall`, then `align supervise install --start`; the ledger is kept.

## Unreleased

- Only a person signed in to the browser can turn on sharing of file names, findings or excerpts. Choices made earlier are reset to off (schema 44).
- Align stores only metadata unless the operator of a local server releases more with `ALIGN_TRANSFER_CAPABILITIES`. Hosted Align releases nothing and refuses to start with it set.
- Blocks and device revocations take effect at once. Session titles are no longer stored, and connected apps see how many files were touched, never their paths.
- File names stay off when a session is shared again, and leaving a workspace turns every sharing choice off. Findings and excerpts are chosen per computer, so they go off for that computer's other workspaces too.
- Session titles and file names stored before this are hidden and cleared, on every schema. A deleted finding leaves no copy.
- Nothing is sent to a model until the person whose work it is can decide in the browser. That decision page is not built yet, so model checks and suggestions stay off.
- Agents can ask a goal's owner one question when their work may cross a limit, and the answer reaches the agent's next turn. It is off by default and sends no session text, file names or paths. New: `align config questions on|off`, `align questions [withdraw <id>]` and `::align question withdraw` (LIM-2505, schema 43).
- An ask tool that finishes without a call id no longer closes a question that is waiting on a goal's owner.
- Added Mission Control: locks, held sends and pushes, lanes, watches, handoffs, `align top`, `align open` and `align audit --spend`. The part that runs in the background stays off until a person runs `align mission enable`.
- Align holds a send for approval only when it can read all of it: a known form, with its text, files and destination spelled out. The approval covers exactly those, once, and the screen lists every part. Any other send is refused, with how to write it. Sends are approved on the computer; a phone can deny them or pause a session.
- Design only and draft only modes also read scripts and inline code. Gated mode refuses scripts that send. A lock that cannot be checked refuses the call.
- Questions for a goal's owner show as waiting on the owner. Ordinary commands with long brace lists and `git push --help` are no longer refused.
- Block rules also cover pushes and protected files reached through scripts, aliases, variables, `make`, package scripts, git hooks and inline code, and say where the action was found. They still guide an agent and are not a sandbox.
- Path rules cover `unzip`, `wget`, `git archive`, `git grep`, `curl` key and header files, common in-place editors, and packing a folder that holds a protected file.
- Writing a file inside a virtual machine or over ssh with a heredoc is no longer blocked as a local edit, and `find -name '*.log' -delete` is no longer blocked by unrelated path rules.
- A git command that runs out of time is reported as such, not as a missing repository or commit.
- Very long commands no longer stall the background service.
- Home, Requests, goal and Asks pages show other people's changes as they happen and mark what is new. A half-written "Came up again" note stays, with the reason, when someone else closes the ask.
- Every page has its own browser title, and unknown addresses get a "Page not found" page. Preview and install tabs work with the arrow keys, Home and End. Text on tinted rows and status labels is easier to read in both themes.
- Costs: Carbon, Argon and GPT-5.6 are priced by the date they ran, and Gemini 4 and Helium cache writes change on January 12, 2027. `gemini-helium-<level>` has a price. `align status`, the brief and `align_spend` name the models that have none.
- The README and its translations are shorter and start with `align audit`.
- Saying no to recording commits also drops commits not sent yet when you say yes again before the next sync. A notice about commits can be accepted only if its text reached you.
- Align does not keep commit records made after someone became a viewer or left the workspace.
- Product events now keep who did them and which workspace they belong to. The database refuses any change to either, except the two Align makes itself: clearing the person when someone is forgotten, and moving a deleted workspace's events to a fresh anonymous id when it is purged (schema 42).
- Added stamps: for each commit a shared session makes, the `align` agent records which goal version it had in context. `align stamp <commit>` answers from this computer, and `align stamp pr` prints one line about the branch to paste into a pull request. A workspace member can look a commit up on the server if they can read the goal (schema 41).
- Stamps are off until you accept a new notice, for each workspace on each computer. Confirming a share never accepts it. Once a share of yours goes through, Align asks about commits separately, in the terminal or in chat, once for each workspace on each computer. Saying no, or not answering, leaves the share as it is, and `--yes` never answers it. You can also type `::align commits` in a session to read the notice and then `::align commits yes`, or run `align data-sharing commits on` in your terminal. The command refuses an agent, and so does the typed form when a program runs the coding agent (`claude -p`). In Codex, accept in your terminal: Align cannot tell there whether a person is typing. This includes sessions and folders you already share: before you accept, no record of which session made a commit is kept, not even on your computer, and earlier commits are never added. (As before, the CLI keeps the current commit of each shared repository on your computer, to notice changed files. It never sends that.) If you say no, you are not asked again and everything else stays shared as before.
- Once you accept, sharing a session also sends, for each commit it makes, the commit's ID (SHA), a fingerprint of the change (git patch id, stored only in a keyed form), the goal version the agent had in context, the model and the time. A commit ID can show who wrote the commit to anyone with access to the code. Commit messages, paths, branches and titles are never part of it.
- Costs: agents that a Claude Code workflow starts are counted, under the session that started them. Antigravity's command line and editor logs are read as well as the app's.
- Costs: a log folder that does not answer no longer stops the reading of every other log. When reading has stopped, a folder is stuck, a file can't be read or older history is still loading, `align supervise doctor`, `align brief` and the spend answers for agents say that costs are missing.
- Costs: the local price table covers the newer models, fast mode, dated model names, price changes by date and OpenAI's higher prices for long requests. Requests stored without a price are priced again; ones already priced keep their price, and earlier fast mode requests get the normal price, because their speed was not recorded. A Claude Code request seen by both the local proxy and the session log is counted once.
- Align no longer removes git's record of your own worktrees when their folder is missing.
- Block rules on `git push` recognize pushes inside wrappers, compound commands, substitutions and `bash -c`, and no longer trigger on quoted text or heredoc bodies. Push rules that name branches or remotes check every ref, and block a push whose target can't be read. Path rules cover dot files, case-insensitive volumes, and files read or changed by shell commands. Repository rules cover linked worktrees and commands run from other folders.
- Setting a block rule while guardrails are off says that nothing enforces it.
- Approve on Linux or over SSH with `align approve <id>` in your own terminal. Closing an approval window leaves the request waiting; `align decline <id>` declines it.
- More secret forms are redacted and more credential files are never sent. Changes to coding-app settings that run commands are left out of shared changes. A request without a summary no longer reveals its first line.
- Software-key enrollment no longer describes a Touch ID key.
- Repositories with the same folder name no longer share cost, status, rules or steering. Existing rows and rules keep their name.
- Text written by agents is always marked as data in local MCP results. Agents can no longer change projects through the installed service; `align supervise project` still can.
- Questions from sessions silent for 72 hours no longer count as waiting. Claude Code permission prompts now appear as questions: run `align install` once after upgrading.
- Added `align supervise stop`. The service survives a Node upgrade when `node` is on `PATH`.
- Invites and CI reading credentials stop working when the owner who made them leaves, is removed, is demoted or deletes their account. The People and Apps pages show who made each one.
- Signing out everywhere also ends device pairings and app connections that were approved but not finished. Only the sign-in routes Align uses are served.
- Display names from sign-in providers are kept to one line of 80 characters; stored names are cleaned when the server starts. Directives no longer include ids of goals the reader can't see. OAuth rate limits follow `ALIGN_TRUSTED_IP_HEADER`.
- A write in a workspace with thousands of shared sessions no longer stalls the server while live pages update.
- Impossible token counts are refused, and usage dated in the future counts when it arrives; existing bad rows no longer break spend pages or retention. A member made a viewer can no longer add usage or spending periods from a paired device.
- An alignment can't be approved toward a goal dropped while the request was being saved.
- Retention no longer deletes up to 3 days early at month ends. Sample workspaces stay out of the operator report.
- The session list takes `?limit` and returns totals; the Sessions page shows the newest 200 with Show more.
- Block rules on `git push` also read commands given to `trap`, `watch` and `parallel`. Path rules also cover `tar`, `zip`, `curl` uploads, `--env-file`, links, and file contents shown by git.
- Goal changes count as applied only when the coding app receives them. Updates to running sessions include measure targets. Cursor and Antigravity hooks follow their documented formats: in Cursor, goal changes and steering messages arrive after the next tool call.
- Uninstall takes out only Align's own entries and keeps your settings, symbolic links and file modes. Edit hooks stay fast with thousands of old sessions. A stuck sync lock is taken over and shown by `align doctor`. `align-connect` keeps your sign-in through network and server errors.
- The installer installs the released version, verified by commit id; `--branch main` follows main, and `--app-only` adds the web app to a Homebrew CLI. An install whose web app had run can be updated again.
- `/api/v2/health` reports the build's commit and fails when the database can't be written. The routing check, `?for=routing`, keeps the site serving reads in that case. Hosted error logs say where an error was thrown, without its message. The image runs Node 24, and Next.js usage reports are off.
- Quick start includes sharing a folder toward a goal. A release requires passing app tests on its commit.
- Home now offers a read-only decision brief. Review due outcomes, your next three priorities and held launches with links to the original records. The inbox flags conflicting records and incomplete reads.
- Added a read-only goal registry snapshot, `GET /api/v2/workspaces/:ws/goal-registry`, off unless `ALIGN_GOAL_REGISTRY=1`. It lists the goals the caller may read, each with a digest of exactly what that caller sees, so another tool can keep a copy and tell when it is out of date. See `docs/v2/GOAL-REGISTRY.md`.

## 2026-12-18: align CLI 0.5.0

- The version is `0.5.0`. It is not published until release `agent-v0.5.0` exists; until then the Apps tab, `scripts/install.sh` and the Homebrew formula keep naming 0.4.0.
- The supervise brief shows what is waiting on you. Every two minutes the Align background service asks `claude agents` which Claude Code sessions are blocked, and `align supervise brief` and `align_brief` list each one with what it says it needs. A session held by a usage or rate limit is listed as that, not as a question. Before, a background job that ended its turn asking for a decision was counted as idle, so the brief reported nobody waiting. It only reads, and nothing leaves your computer; `ALIGN_BLOCKED_PROBE=0` turns it off. Restart the Align background service after upgrading: remove it with `align supervise uninstall`, then run `align supervise install --start` (the ledger is kept).
- Added `align audit --since <YYYY-MM-DD>`: compares equal periods before and after the day you changed something and says whether you repeated an instruction in a smaller or larger share of sessions, or that it is too close to call. It gives no result when old logs are missing or either period has fewer than 5 sessions, and never says the change caused a difference. It reads only logs on your machine, sends nothing and writes nothing.

## 2026-12-17: align CLI 0.4.0 is the published release

- `agent-v0.4.0` is published, built from `main` at `50d12f69` with attested provenance, and the Homebrew formula installs it. The Apps tab's install line, `scripts/install.sh` and the public page now name 0.4.0 and its checksums. Update the CLI: `align ask` from 0.3.0 does not work with an updated server.

## 2026-12-17: A late deny is remembered

- When a stopped or held session's tool call is denied because the hook ran out of time, Align records that the agent was told, as it does for any other deny. The agent is then told when the stop or hold is lifted.

## 2026-12-17: Work signals in chat need a person

- Work signals in chat need a person, like the terminal command. `::align share --signals` and `::align share --dir --signals` turn them on only where Align can tell that a person is typing. Elsewhere, including in Codex, they change nothing and name the terminal command. Sharing without work signals, existing shares and folder rules, and turning work signals off are unchanged.

## 2026-12-16: Block rules when the service does not answer

- Where an `align supervise` block rule could cover an action, the action runs only after Align has checked it. The hook waits for the local service inside its 300 ms deadline; with no usable answer the action is not run, and the agent is told that Align could not check it and what to do. Rules that only warn, and sessions no block rule names, are not held up.
- Block rules cover Claude Code, Codex, Cursor, Gemini CLI, Antigravity, OpenCode and custom adapters. Restart the Align background service after upgrading.

## 2026-12-16: Owners invite people from outside

- Only workspace owners can invite people who are not in the workspace. An owner can let members do it too, on the People page (**Members may invite people from outside**). It is off until an owner turns it on, which needs a sign-in from the last 15 minutes. Turning it off does not.
- A waiting invite follows the same rule: it can be accepted, and can open a new account, only while its sender may invite people from outside.
- Members can use `align ask` with people already in the workspace.
- The setting needs schema 40 (`ALIGN_SCHEMA_MAX`).

## 2026-12-15: Invites by email need the sender's approval

- `align ask` now shows the sender an approval window before it makes an invite link. The window names the recipient's address, the workspace and the kind of request. **View exact content** adds the size and the file names. The approval is good for that one request. Nothing is stored or sent if the person cancels.
- `align ask` refuses a file whose name or folder has a line break or another hidden character, so the window shows every name as it is.
- The server accepts an invite only from a paired computer, with that signed approval, and checks it again when the recipient accepts and when the files arrive. Waiting invites with no approval on record stop working. Replacing a computer's approval key ends the invites the old key approved.
- `align ask` in `agent-v0.3.0` and earlier needs an update to work with an updated server. Update the server before the CLI.
- `align ask` now needs requests between people to be set up on the computer (`align on`).

## 2026-12-14: align CLI 0.4.0

- Bumped the `align` CLI to `0.4.0`. It adds `align audit` (below). The published release, the Homebrew formula, the pinned installer version and the site's release links still point at `agent-v0.3.0` until `agent-v0.4.0` is published with its checksums.
- Fixed building and running the CLI from a folder whose path has spaces.

## 2026-12-11: Local audit

- Added `align audit`: reads your own recent Claude Code and Codex sessions on your machine and prints the instructions you keep repeating, the turns where you may have corrected the agent, whether wording like the instruction it points at is already in your instruction files, and one change to try from a fixed table. It reads your turns, not what the agent did, so it never reports that a rule was broken. Recent sessions are chosen by your recorded turns, not file times, and copies of one session count once. No network connection, no model, no child process, and nothing written. Output is counts and code-written labels on stdout by default; `--show-text` adds your own repeated instructions, and `--json` never contains your words. Logs it cannot read are counted, not fatal.

## 2026-12-06: Human-first CLI, Teammate inbox, and codebase cleanup

- Promoted local coordination commands to top-level `align` verbs (`align on`, `align off`, `align status`, `align pause`, `align resume`, `align sent`, `align undo`, `align inbox`, `align approve`, `align decline`, `align withdraw`, `align drafts`, `align permissions`, and `align limit`), while keeping `align v3 <subcommand>` as a compatibility alias.
- Unified web, CLI, and documentation terminology around local mode, hosted mode, coding apps, Goal proposals (`/w/<ws>/requests`), Teammate inbox (`/app/inbox`), saved permissions, isolated sandboxes, and the Align background service.
- Pruned unused pre-launch rehearsal scripts, preview UI, and superseded coordination shims, and archived completed 2026 Q4 roadmap docs.

## 2026-12-03 to 2026-12-04: Isolated code reviews, sandbox edits, and teammate relay

- Added opt-in isolated code reviews, undoable sandbox edits with macOS Touch ID approval, exact outbound transfer receipts, daily spend limits, and teammate request relay (off by default until turned on with `align on`).
- Hardened repository snapshot isolation, draft-branch landing, authority verification, MCP origin checks, and relay reconciliation when answers arrive late or are lost in transit.
- Cancelled undelivered relay requests when either participant becomes a Viewer, required exact target session and epoch checks on claim, acknowledgement, and handback, and ensured MCP tools receive verified identity and scopes rather than bearer credentials.

## 2026-11-21: Session privacy, local analysis, goal suggestions, and deliberate excerpts

- Added local post-sync session analysis to surface potential limit crossings from recorded activity or reply wording, letting developers inspect and delete findings or record false alarms and missed checks. Metadata remains the sharing default, and derived findings stay off by default and local-only when hosted (schema 32).
- Added goal suggestions after a session's first turn using local rules and prior bindings, with explicit sharing previews, weekly import eligibility checks, workspace policy controls, and confirmed-suggestion tracking on Sessions and Spend (schema 33).
- Added two default-off opt-in capabilities controllable by workspace owners: model checks against a goal's limits after sync, and deliberate excerpt sharing with named workspace readers, stated purpose, expiry, invisible-character previews, and revocation (schemas 34 and 35).
- Hardened session privacy boundaries: workspace blocks immediately stop new decision calls and discard late answers; buffered activity keeps the goal it belonged to when recorded; turning off work signals still allows eligible file hashes; derived results respect new consent periods after offline opt-outs; queued deletions keep their original cutoff; and incomplete transcripts report unknown or lower-bound counts.
- Kept the launch confirmation button reachable when expectation forms and forecasts fill a short review drawer, and displayed old and proposed limit anchors and examples in approval views.

## 2026-11-20: Goal outcomes, measure sources, earlier decisions, and goal-list review

- Added a monthly goal-list review for workspace owners from Goals or Home (with defer and snooze controls, a five-person threshold before showing unbound usage, and unknown labels when reviewed usage changes), plus expandable earlier bindings on Sessions (schema 31).
- Added opt-in CI and local-command measure readings with revocable CI credentials, exact operator allowlists, exact decimal preservation, duplicate-safe retries, and launch-to-report spend summaries (schema 30).
- Added an Earlier decisions drawer when proposing or reviewing a goal change (up to five past decisions on the same items, also exposed on MCP decision records) (schema 29).
- Added measure expectations at launch, outcome reporting from Home or Goal proposals, self-reported measure readings and history on goal pages and MCP reads, and binding-source spend splits (schema 28).
- Fixed cent rounding so approving a full-amount budget request in the browser matches server validation for amounts such as `$4.03`.

## 2026-11-19: Team budgets and session context accounting

- Added monthly team budgets in list-price estimates, budget requests (terminal requests always wait for a person), Home Needs integration, monthly CSV exports matching on-screen rows and totals, and informational 80% and 100% threshold notes without stopping work.
- Delivered budget changes promptly through private change stamps on sync responses, preserved local snapshots across temporary refusals using server clock offsets, enforced per-requester and workspace request rate limits, and added Home notices for team leads and workspace owners.
- Added per-session append-only context-character counters (`align status` and `align sessions`), separating model context from person-only notices, reading at most 1 MiB per log with lower-bound labels, and expiring inactive logs after 30 days during sync.
- Serialized concurrent writes and approval previews on the shared database transaction lock to prevent nested transaction errors, and avoided write locks on routine budget reads unless recording a new monthly crossing.

## 2026-11-10 to 2026-11-16: Framework security, database recovery, and invite migration

- Updated the web framework to 16.4.6 to resolve the known cache disclosure advisory.
- Released database state cleanly after failed transactions or preview setups, and stabilized test server readiness checks across phases.
- Added single-use invite code imports (`align-admin codes import`) and redirected hosted `/new` to `/app`.
- Updated folder-rule previews to recognize filesystem aliases while preserving existing goals unless another is chosen, and used fresh HTTP connections in live-agent tests after synchronous CLI calls.

## 2026-11-01 to 2026-11-04: Core Align platform, approvals, launches, and hosted controls

- Launched the multi-user Align platform with personal sign-in (Google, GitHub, passkeys, or one-time email codes), 30-day absolute session caps, fresh 15-minute sign-in for sensitive actions, encrypted provider tokens, and local mode and hosted mode operation.
- Added versioned company and team goals with limits (must, must not, out of scope), meeting-note limit suggestions, cross-team asks, goal alignments, target shares of agent time with optional steering (`align allocation`, `align steering status`), and decision value cards.
- Separated proposal approval from launch ("Approved, not yet launched" until launched to connected sessions), with optional "Accept if..." conditions on counter-proposals and side-by-side proposal diffs with typed evidence links.
- Added typed agent requests (replan, checkpoint, switch goal) and fail-closed goal holds, plus an "Agents on this goal" card, a workspace Home showing what needs your decision, a 390px phone-ready layout, and read-only OAuth MCP (`/api/mcp`) with the opt-in `changes:evidence` scope and quoted setup lines.
- Added re-invited member computer grants on invite acceptance and the Devices page, plus per-app goal version delivery tracking and declined-proposal visibility on Home.
- Built hosted controls and trust infrastructure: workspace creation gates (`ALIGN_CREATION`), Cloudflare Turnstile abuse protection, disposable-domain blocking, workspace and member caps, 30-day workspace soft delete, daily retention enforcement (`docs/RETENTION.md`), content-free funnel metrics (`align-admin`), security pack drafts, `SECURITY.md`, and public `/privacy` and `/trust` pages.
- Completed 14 end-to-end verification cycles covering browsers, hosted edge, OAuth MCP clients, and live CLI hooks, fixing cursor-based directives, server-clock alignment, revocation consistency, serialized sync locks, dependency-loop guards, and sharing-period boundaries.
- Adopted Literate AI specification-led verification and extracted MCP setup paste lines into a standalone specified component verified on 49 test cases.
