# Changelog

## 2026-12-28: align CLI 0.6.0 is the published release

- `agent-v0.6.0` is published, built from `main` at `ef6f462c` with attested provenance. The Apps tab's install line, `scripts/install.sh`, the Homebrew formula and the public page now name 0.6.0 and its checksums. To move the Align background service to it, run `align supervise uninstall`, then `align supervise install --start`; the ledger is kept.

## 2026-12-27: align CLI 0.6.0

- The version is `0.6.0`. It is not published until release `agent-v0.6.0` exists; until then the Apps tab, `scripts/install.sh` and the Homebrew formula keep naming 0.5.0.
- Carries Mission Control (missions, lanes, locks, Proof Gate, spend, watchdog, Slack remote, web popover and `align top`), Governed Launch (`align go`, `align launch`, `align attach`, recipes and CLI policy guards), Remote Control URL bridge, cross-harness Baton handoff (`align relay`), AFK autopilot (`align afk` / `align back`), DevTools passive UI proof cards, and optional workspace launch-policy sync. Restart the Align background service after upgrading: remove it with `align supervise uninstall`, then run `align supervise install --start` (the ledger is kept).

## 2026-12-18: The teammate relay is on again on the sandbox

- `fly.toml` turns the Teammate Inbox relay back on (`ALIGN_V3_RELAY = "1"`) at schema 40. It was off from 2026-12-15. Handoff invites by email need the sender's approval, and only owners invite people from outside unless an owner allows members.

## 2026-12-18: align CLI 0.5.0 is the published release

- `agent-v0.5.0` is published, built from `main` at `907fac39` with attested provenance. The Apps tab's install line, `scripts/install.sh`, the Homebrew formula and the public page now name 0.5.0 and its checksums. To move the Align background service to it, run `align supervise uninstall`, then `align supervise install --start`; the ledger is kept.

## Unreleased

- New: `align guard`, a step guard for coding agents, off until you turn it on. `align guard watch` judges each step before it runs and counts it; `align guard stop` also refuses a step that looks harmful until you let it through once with `align guard allow <id>`. `align guard replay` counts what it would have said about your past sessions, and `align guard status` shows stops, permits and faults per day. It works in the hooks of Claude Code, Codex, Antigravity, Cursor, Grok Build and Gemini CLI and in the OpenCode plugin, and nothing of it leaves your computer. It is a safety net, not a security boundary: most apps let the action run if a hook crashes.
- While it stops steps, the step guard also refuses a command that removes or moves a folder Align's own folder is in (`rm -rf ~`), and one that runs `align guard allow` or `off` through a variable or an alias. With the guard on, a hook starts faster.
- The step guard reads a coding app's own file tools (`Read`, `Write`, `Edit`, `apply_patch`, `delete_file`) as the command that does the same, so it knows which file such a call touches. It does so for tools that run SQL or code or open a URL too, and an unknown tool whose name says that it acts always gets the second look.
- New: `align guard look on`, a second look at suspicious steps by a model, off until a person turns it on. It sends text from your computer (your last request, the step, the last 6 steps, the start of the files it touches and warnings in the folder, without known secret formats) to the provider you set up with `align on`, on your own key, for at most 0.50 USD a day unless you name another limit. The command says all of it before it asks. With no answer within 3.5 seconds the guard decides alone.
- Governed Launch, Live Session Plane, and CLI Policy Gates:
  - Added CLI-level bypass, cloud-escape, capability-escalation, and audit-destroying command guards (`cli_hook_bypass`, `cli_permission_escalation`, `cli_cloud_escape`, `cli_capability_escalation`, and `cli_audit_destroy`) plus subshell and wrapper unwrapping for nested `claude` and `codex` invocations.
  - Added `align launch`, `align go <fix|ui|review|remote|<recipe>>`, and `align attach`, backed by supervision ledger schema 15 (`launches`, `lane_ui_evidence`, and AFK columns on `fleet_state`), built-in and D37-validated `.align/recipes.json` repo recipes, and native Claude Code / Codex startup flag mapping.
  - Added Remote Control URL bridge (`align remote allow-escalate`), cross-harness Baton lane handoff (`align relay`), and AFK autopilot (`align afk` / `align back`) with executive delta summaries.
  - Added scoped per-lane `chrome-devtools-mcp` wiring (`--with chrome-devtools`), passive `PostToolUse` UI evidence verification, Visual Proof Cards in `align open` (`/ui/evidence/<lane_id>`), `t` / `b` hotkeys in `align top`, and honest UI check lines in `align update --pr`.
  - Added optional workspace launch policies (server schema 46, `GET/PUT /api/v2/workspaces/:ws/launch-policy` with owner fresh 15-minute sign-in, People page card, offline `align sync` snapshot, and `align doctor` status check).
- A line with several checks whose exit status is hidden (`npx tsc --noEmit | head; npm test | tail`) no longer counts as passed because one of them printed a pass, and an `error TS...` line counts as a failure.
- The README and the guide name `align supervise install`, which gives your coding apps the review tools. Without it, `align on` left an agent with no way to ask for a review.
- A version launched, a hold or a stop now reaches a shared session at its very next prompt, also after a long pause. The prompt waits up to 1.5 seconds for it, and not at all when Align's server could not be reached. A slow server holds up one prompt or tool call a minute, not each of them. During a long turn it arrives within seconds, and the first tool call after 15 quiet seconds waits for it as a prompt does. A new session in a shared folder opens with the version in force, also when another session heard of it a moment earlier.
- The first prompt after a goal is paused or a session is stopped says so before any tool is refused, and for a paused goal who did it and why.
- When a computer's disk is full, a shared session says at its next prompt that a stop, a hold or a new plan may not reach it. Before, they did not arrive and nothing said so.
- The web app no longer says that an agent has a version of its goal before the agent was told it. A session shared from a terminal shows the version its agent really has, and is told the current one at its next prompt or tool call.
- A finished session no longer counts as at work. After each launch, hold, release or resume its computer confirms the message for it, and the goal page and Home then counted it for 15 minutes among the agents still on the old version.
- The goal page shows within a second or two that an agent at work has a new version. It used to take up to 30 seconds, because the receipt waited for the next background pass. A prompt sent while a tool call of the same turn is telling the agent a new version no longer tells it twice.
- Two people can work on a goal that was made without a team. Before, only its owner's agents could, and nothing said so. Now the goal's owner can give it to a team they are in, once, from its page; the goal form says so to a person who is in no team and offers to join one; and whoever creates a team leads it unless they untick that. New: `POST /api/v2/workspaces/{ws}/goals/{goal}/team`.
- `align audit` says how the last test run ended, whatever command came after it. It used to go by the last command, so a failed `grep` after passing tests read as a failed run, also in the pull request comment. A test run whose end is not in the log is named as one with no result.
- An agent at work hears all of a new version. Two limits launched together both reach it in the middle of a turn, a limit whose kind changed (Must to Out of scope, say) is told, a reworded goal, measure or limit names the words it replaces, long titles, measures and limits arrive whole, and the note says that the rest of the goal is unchanged. Before, the second limit was announced as "listed below" and left out, a changed kind was not mentioned, and small models took a new limit for the only one left.
- When someone can't share sessions on a goal, Align says why and who can change it: the goal has no team yet, the person is not in it or only a viewer, or the goal is finished.
- A computer that missed the answer when its sign-in was renewed, because its lid closed or its connection dropped, renews it later instead of being signed out. A copied sign-in is still refused, and signs that computer out.
- In a workspace with much use, a sync or an open page no longer adds up the whole week's usage each time: the shares in the goals feed are at most 30 seconds old there.
- A server that was killed, or whose machine went down, starts again also when another process has its old number by now.
- `align login` finishes when the connection drops, or the answer is cut off, just as the server answers the approved code. It used to say the code had expired and leave an unused device behind. A sign-out cut off the same way is finished at the next contact, so no device stays paired by mistake.
- A hold, a stop or a new version that has reached a computer stays there: an older answer from the server that arrives late no longer undoes it, and a stop or a resume survives a crash of the background sync.
- On a busy computer a new session still joins its folder's goal, so a hold on the goal reaches it. A tool call is refused for its own session's stop or hold, not for another's. One that Align can't match to a session, because its input came too late or names none, is refused while any session on the computer is stopped or held, and the reason says which it was. A stop or hold that can't be read is told as that, not as someone's stop.
- A connection that drops in the middle of the server's answer no longer empties the saved list of goals. A session opened then still joins its folder's goal.
- Running `align install` again no longer leaves a moment in which the hooks are missing.
- Sharing a folder now covers the git worktrees of its repository, wherever they are, so a hold on the goal reaches the agents there too. A folder shared before this stays as it was, and a session in such a worktree says how to include it.
- When many sessions work toward a goal, a hold or a stop reaches the ones at work first. Cursor, Gemini CLI and Antigravity now sync as soon as Claude Code and Codex do, and setting the computer's clock back no longer delays a sync.
- A stop or a hold of an Antigravity session now blocks its subagents' tool calls too, and a subagent no longer becomes a second shared session. It needs the Antigravity app 2.38.0 or command line 1.5.22. Built from Google's documentation, not yet run with the real app.
- `align doctor` now says when a coding app will not run Align's hooks and how to turn them on: hooks switched off by you, a project or your company, with the file that does it, the plugin disabled, or Codex hooks turned off or not trusted yet. It exits 1 then, also for Codex hooks you installed and never trusted. `align install` gives the same warnings.
- OpenCode 2 loads Align's plugin after `align install --opencode`. OpenCode 1 now needs 1.18.29 or later, and `align doctor` says so for an older one. A command that failed in OpenCode is recorded as failed. Built from OpenCode's documentation, not yet run with the real app.
- The docs and the Apps page no longer say that a team's plan, hold or stop reaches OpenCode: its sessions cannot be shared yet. A table in the CLI's README says what works in each coding app and how it was tested. Agents in a vendor's cloud are not covered.
- During a stop or a hold, Grok Build's terminal app gets the refusal in the form its documentation asks for. A new version is no longer recorded as told there, because its hooks cannot give the agent text. Not yet run with the real app.
- Local rules also read the commands of Claude Code's PowerShell and Monitor tools, with `\` in their paths, and files Cursor deletes count as changed. A stop or a hold also works when Cursor's input starts with a byte order mark, and Cursor running Claude Code's hooks no longer makes a second session.
- A hold on a shared folder's goal blocks a new Codex session's commands also when they run in another folder.
- Costs: Codex requests are priced at the speed they ran at (Fast, Ultrafast or Flex), also when a model gets its price later. Grok, GPT-4.1, GPT-4o and OpenAI's law, healthcare, security and life science models have prices, and `prices.json` accepts `xai`. Codex's automatic approval reviews are counted, without a price. A request that already has a price keeps it.
- Costs: a Gemini CLI subagent counts to the session it works for. Prompts in Codex's newer log format are recorded in the local history again.
- The menu has three items: Home, with the number of things that need you, Agents and Spend. Agents and Spend have one name in the menu, on the page and in the browser tab. Teammate requests are a tab under Agents, Home lists the ones that wait for your answer, and every old address still opens.
- A hold or a stop that needs a new sign-in finishes by itself after it, with its reason, and the page says so. A release, a resume or a request comes back as you left it and waits for your press.
- A page that is open when your sign-in ends stays, with what you typed. It says that you are signed out and offers the sign-in in a new tab.
- When Align can't be reached, a page says so in those words, and the form for a hold, a budget or a declined budget request keeps what you typed.
- Stopping an agent that somebody has stopped, or holding a goal that somebody holds, leaves their name and reason as they are and says so. When the page can't read whether a goal is on hold, it says that too.
- Hold is at the top of a goal's page and on the Agents page. After it the page counts, live, the agents that have the hold and those that get it at their next step. An agent is said to be on hold only once its computer confirmed it.
- The Agents page says who runs each agent, in which app and folder, on which goal, which version of the goal it has and when Align last heard from it, the latest first. Search and filters stay in the address, and agents not heard from in a day are folded.
- Stopping someone else's agent asks for an optional reason. The agent's person sees who stopped it and why, and is asked before resuming it.
- After an action the page says what happened, also to a screen reader, and the keyboard keeps its place. Questions such as "Delete?" are asked in the page, a page that could not be read offers "Try again", and "Skip to the page" passes the menu.
- Goals, Work, Dependencies, History and Agents show other people's changes as they happen. A page that can't says "Updates when you act or reload". Many open tabs no longer keep the next page from loading, or a Hold from being sent.
- A change made while a page was still loading shows by itself as soon as the page is live. It used to wait for the next change or a reload.
- Spend opens on the last 30 days, with the total, the team's budget and agent time against targets first; all time is one press away. Numbers no longer break over two lines, a phone shows one line per number, and forms open from their button.
- Align no longer calls work verified because a check passed: it says the check passed, and what it cannot tell. A check that started after the last change and has no result yet is named beside the last one that passed. A session Align began recording partway through says so in the brief and the log.
- The public page is shorter. It opens with who Align is for and how to try it on your own logs. Its preview shows one plan change and two running agents: nothing is sent before an approval, and only the release ends a hold. It says when a new version reaches each coding app. The old recording is gone, nothing is cut off on a phone, and a shared link shows a picture with the page's headline.
- The README says what happens when Align's hook itself crashes, and its roadmap link opens a [short page](docs/roadmap/README.md) on what works, what is being worked on and what is not planned.
- Many more passwords, tokens and keys are removed before text goes to a model or a teammate, such as passwords in settings files, connection strings, command lines, tables, CSV files, SQL seeds and sentences. One filter now covers every request Align sends to a model. The approval window, README and privacy pages say what is true of it: known secret formats are removed, so check the exact text for others.
- When you answered no to the notice about commits, or have not answered it, nothing about a commit leaves your computer, not even when it was made.
- Deleting your account, a session's history or a workspace also clears the deleted data from the database file's free pages and its write-ahead log.
- Files you change while no turn of the agent is running are never sent as the agent's work. That holds too when you refuse an edit or a commit of the agent and then make it yourself. A file counts as the agent's only when one of its tools changed it, or when it changed during one of its turns.
- The text shown before you share a session or a folder says which files count, and that someone who guesses the name of a repository and a file can check its hash.
- More files with a name that usually holds credentials are left out of a review, a question and a change, such as shell histories, `.s3cfg`, `pip.conf`, `secrets.prod.yaml`, `api_key.txt`, vault password files and cloud key files. A credentials file with a name that Align does not know is still sent, with known secret formats removed.
- For a change, the approval window also says that the model chooses which files to read, in up to how many requests, and that the paths you name limit edits only.
- A path you name for a review or a change that is not sent is named in the answer with the reason, such as a credentials file, a file git ignores or a path outside the repository.
- `align login` shows the name it sends for this computer and how to send another.
- The privacy policy lists what the web app keeps in your browser.
- After an Align server is restored from an older copy, holds and stops reach every computer again, also one that had already received later messages, with the 0.5.0 command line too.
- After `align login` on another Align server, that server's holds and stops reach the computer, whatever the first server had sent it.
- `align-admin backup <file>` copies a running server's database into a new private file, which gets its name only when it is complete. The operations guide says what to back up, how to put it back, and what a restore does to signed-in computers and to holds set or released since.
- A hosted server that starts without any account says in its log that it is a new, empty Align, and who can sign in first. Computers paired with the data that was there keep their sign-in, also when an operator signs in to look. `ALIGN_REQUIRE_DATA=1` makes the server refuse to start without its data.
- When a deploy lowers or leaves out `ALIGN_SCHEMA_MAX`, the error at start names the setting and the number to use.
- `align config questions on` and `align data-sharing commits on` say so when the Align server is too old for them.
- Between releases, `align --version` prints a development version such as `0.5.1-dev`, and the command guide marks what release 0.5.0 does not have.
- `align <command> --help` prints that command's own lines for every command, `align sandbox` among them. `align install --help` no longer lists `--all`, which did nothing.
- The README and the command guide say that a hold blocks reading files too, and that after a stop an agent can still read them, except in Codex. They also say what block rules read in 0.5.0 and after it.
- The security documents name the company and an address to write to. They no longer say that Align gives agents no free text and never wakes an idle one, or that a send can be approved from Slack.
- The local record of a Claude Code or Codex session is complete again after the background service was off, started late or was too busy to answer: what the hooks could not hand over is read from the app's own log, with results, edits, commits, pushes and sends. For other apps, the brief, `align mission show` and the handoff say from when work is missing. While the service is off, commands that print the record say since when, `align lane land` lands nothing without `--unverified`, and `--post-pr` posts nothing.
- A check counts only when it checked something. Version, help, list and collect-only runs do not, and a test run with zero tests is shown as "ran no tests". A narrower or another command that passes no longer clears a failure, and a linter or formatter pass no longer stands for tests after a code edit. A failed test in Gemini CLI, Cursor and OpenCode is on record as failed.
- `align mission check <mission id> "<command>"` sets or changes the check command of a mission, and a lane that cannot land names it. Once a person chose one, only that command makes the mission's checks pass. A landing also reads `.align/verify.json` from the base branch when the mission has no check command.
- A project with several checkouts shows the one that needs the person most, with counts, such as "2 failing, 1 stuck, 3 with checks passed". It used to show the newest pass. A check run with `cd <another checkout> && ...` counts for that checkout.
- Small edits with passing checks in between are no longer called a loop, and get no message and no waste. Align says that it sent a session a message only when it sent one.
- A session stopped by a usage limit stays listed with its reset time until it works again or the limit has reset. The brief, `align mission list` and `align mission show` say what each session is doing now: working, waiting for you, held by a limit, paused or stopped. "Working" ends with the turn.
- After a pause or a call ends, a session that waited for the person waits again.
- Only a person signed in to the browser can turn on sharing of file names, findings or excerpts. Choices made earlier are reset to off (schema 44). `align sync`, `align status` and `align data-sharing` say when file names you allowed on your computer were not sent, and where to turn them on.
- Align stores only metadata unless the operator of a local server releases more with `ALIGN_TRANSFER_CAPABILITIES`. Hosted Align releases nothing and refuses to start with it set.
- Blocks and device revocations take effect at once. Session titles are no longer stored, and connected apps see how many files were touched, never their paths.
- File names stay off when a session is shared again, and leaving a workspace turns every sharing choice off. Findings and excerpts are chosen per computer, so they go off for that computer's other workspaces too.
- Session titles and file names stored before this are hidden and cleared, on every schema. A deleted finding leaves no copy.
- Nothing is sent to a model until the person whose work it is can decide in the browser. That decision page is not built yet, so model checks and suggestions stay off.
- Agents can ask a goal's owner one question when their work may cross a limit, and the answer reaches the agent's next turn. It is off by default and sends no session text, file names or paths. New: `align config questions on|off`, `align questions [withdraw <id>]` and `::align question withdraw` (LIM-2505, schema 43).
- An ask tool that finishes without a call id no longer closes a question that is waiting on a goal's owner.
- Added Mission Control: locks, held sends and pushes, lanes, watches, handoffs, `align top`, `align open` and `align audit --spend`. The part that runs in the background stays off until a person runs `align mission enable`.
- Align holds a send for approval only when it can read all of it: a known form, with its text, files and destination spelled out. The approval covers exactly those, once, and the screen lists every part. Any other send is refused, with how to write it. Sends are approved on the computer; a phone can deny them or pause a session.
- `align open` starts Align's background service when it is not running, with the options it last had, and opens Mission Control. Before the first agent shows, the page says what to do next. It links to your team's plan, and a session shared toward a goal shows the goal and the version Align delivered to it. Mission Control and the brief call your first prompt the task.
- `align supervise up` says how to open Mission Control. It and `align supervise doctor` say when no coding app runs Align's hooks, what does not work without them and how to install them.
- What needs your call has one order on the page and in `align top`: questions and permission prompts, then held sends, then one line for each session with an alert. An alert goes when its session passes a check or ends, and you can dismiss it. The heading says how many rows are left out, and the missions that need you come first.
- A held send's card shows the full target, the branch, the text that would be sent and when it ends. A later attempt of the same push takes the place of the earlier card, and your answer to it ends the earlier ones.
- Mission Control says what is known of each mission: working, stopped and when, waiting for you, at a usage limit until a time, or paused. A paused mission offers Resume, and the record says where it was pressed. Pause says which sessions go on, because Align only reads their logs, and Resume says when an agent waits for you to write to it. A Mission Pass is offered only under a gated lock, the one lock it changes.
- On the Mission Control page, handoff notes open under their card, and a fresh link pasted into the same tab works.
- When Mission Control is turned off from an agent's shell, or by a change to its switch file, you get one last notice, at the next start when the service was stopped then. The page, `align top`, the brief and `align status` say that it is off for as long as it is, and also when the service was started with `--no-mission-control`.
- When the disk is full or Align's ledger file is damaged, the page, `align top`, the brief and `align supervise doctor` say so, name the file and say what to do. `align supervise replace-ledger` moves a damaged ledger aside and starts a new one. It deletes nothing.
- `align brief` is a short form of `align supervise brief`. The brief names the days its window covers, the page, `align top`, doctor and the service show the package's version, and a stopped service is one plain sentence with the command that starts it. `align status` always says whether the service runs.
- On a Mac, Mission Control accepts only a Touch ID key, unless you start its service with `ALIGN_ALLOW_SOFTWARE_KEY=1`, and tells you when it finds another kind. The docs no longer say that an agent cannot turn Mission Control on: a program that runs as you could set up a key of its own.
- Text from an agent, a repository or a coding app can no longer move the cursor, change the window title or hide lines in your terminal: Align removes terminal codes from everything it prints. JSON output keeps them, written as `\u` escapes.
- Design only and draft only modes also read scripts and inline code. Gated mode refuses scripts that send. A lock that cannot be checked refuses the call.
- Questions for a goal's owner show as waiting on the owner. Ordinary commands with long brace lists and `git push --help` are no longer refused.
- Block rules also cover pushes and protected files reached through scripts, aliases, variables, `make`, package scripts, git hooks and inline code, and say where the action was found. They still guide an agent and are not a sandbox.
- Path rules cover `unzip`, `wget`, `git archive`, `git grep`, `curl` key and header files, common in-place editors, and packing a folder that holds a protected file.
- Writing a file inside a virtual machine or over ssh with a heredoc is no longer blocked as a local edit, and `find -name '*.log' -delete` is no longer blocked by unrelated path rules.
- A git command that runs out of time is reported as such, not as a missing repository or commit.
- Very long commands no longer stall the background service.
- After a goal gets a new version, Home and the goal page say how many shared sessions have it and how many still have the old one. People who can approve for the goal see each session's version on the goal page, and everyone sees it for their own sessions.
- Before a person launches a proposal, the confirm step names the agents that will get the new version: whose agent, which app, which folder. After the launch the page stays and says, live, which of them have it, which get it at their next prompt or tool call, which computer has not confirmed it yet, and which agent is stopped.
- A proposal accepted on a condition shows that condition in the confirm step, with a box to tick. Launching while nobody has confirmed it needs its own tick, and the record keeps both.
- The confirm step names each proposal and target change that a launch puts out of date. Its author finds it on Home with who did what. "Propose again" makes the old proposal's changes on the goal as it is now, so what others changed since stays.
- When somebody else launches, declines or withdraws what you are about to confirm, the page says who did and that nothing was sent.
- Home lists target changes that wait on you. "Since you last looked" lists what other people did on every goal you can see: holds and releases, stops, versions, proposals, target changes, asks and budget decisions. Home no longer reads each goal on its own, so a workspace with many goals shows all of it.
- The new goal form asks for the goal, one measure with its target, and who approves. The rest is under More, and one worked example can fill it in. A target typed without what it measures stops the form instead of being left out.
- People starts with members, invites and teams. Owners can rename the workspace and its teams, and archive a team: its goals stay readable, and it takes nothing new until it is brought back (schema 45).
- History says each event in a sentence with names and links, 50 at a time, and its choices of who and what cover the whole record.
- One name for each thing: a change request is a proposal, the decision record is History, a superseded proposal is out of date, a reading is a value, and anchors are repositories and folders.
- The sample workspace now has two sample agents with a few days of use, and a budget request. The agents' folders end in "(sample)" and the request is marked "Sample". No agent runs behind them, and nothing there pretends to stop one.
- Comparing two versions of a goal shows every field that changed, also when only a measure's target did.
- The decision page counts the shared agents on a goal for everyone who can read it. The approval key page says what approves with a key: Touch ID, a passkey or a passphrase.
- Titles in Arabic and other right-to-left scripts read in their own direction, and long names no longer make a page scroll sideways.
- Home, Requests, goal and Asks pages show other people's changes as they happen and mark what is new. A half-written "Came up again" note stays, with the reason, when someone else closes the ask.
- The preview on the home page launches a change only after someone approves it, and only Release the hold ends a hold. It shows which plan version each of its two sample agents has, quotes the words a real agent gets, and words the goal's limit as "Must not". On a phone, each press brings its result onto the screen, and the page's header no longer covers the preview.
- The home page, the sign-in page and the request-access page say in plain words who Align is for and what it does. The sign-in and request-access pages link to the preview and to the source code.
- Links to Align show a title, a description and a picture in chat and notes apps. They never name a goal, a person or a workspace.
- `/trust` opens with five lines: what a shared session sends by default, what stays on the computer, where hosted Align runs, the reports it does not have, and who to write to.
- The hold banner no longer prints two full stops after a reason that already ends with one.
- A budget notice shows only while it is true. When the budget is raised, a notice it no longer fits goes away on Home and in sessions, and is given once more when the work reaches 80% or 100% of the new amount.
- In the first week of a month, Home asks a team's leads and the workspace owners about a team whose budget ended with last month: set the same amount, or choose no budget. Spend and `align budget` also say what last month's budget was.
- Home shows leads and owners how much a team at or over 80% of its budget has used, also on the first visit.
- Budget notes in sessions say the amounts, such as "used $8.00 of $10.00 (80%)". A person sees each one once per computer, and only the higher one when both 80% and 100% are reached.
- Every page has its own browser title, and unknown addresses get a "Page not found" page. Preview and install tabs work with the arrow keys, Home and End. Text on tinted rows and status labels is easier to read in both themes.
- Costs: Carbon, Argon and GPT-5.6 are priced by the date they ran, and Gemini 4 and Helium cache writes change on January 12, 2027. `gemini-helium-<level>` has a price. `align status`, the brief and `align_spend` name the models that have none.
- `align audit` now covers the last 30 days and opens with a few lines you can paste to a colleague: what your agents used at list price, the instruction you repeated most, how many of your turns may be corrections, one thing to try first, and the day and the command to check it with. Those lines name no folder and no person and quote nothing you typed.
- `align audit` finds an instruction you repeat in other words, counts only what you typed yourself, reads curly apostrophes, and no longer takes requests about one thing, such as "check if the job is done" or "verify the signup email works", for an instruction. `--show-text` prints your sentences behind each instruction. Next to the count of possible corrections it says how many such turns were right when checked by hand, and how many were missed. When it finds nothing, it says how much it read and that it can miss some.
- `align audit` calls "don't send, post or push without a go" now "don't send, post or push without my approval". `--rule` takes both names.
- `align audit` no longer counts a line of an instruction file that only holds the same words as an instruction, such as "Run migrations with npm run migrate".
- `align audit --since` answers for a change more than two weeks ago too: when the logs do not go back far enough, both periods are as long as the logs cover, and the report says so.
- `align audit --spend` works without the Align background service. It says what it cannot know there, suggests only commands that work there, and shows no $0.00 when there are no logs.
- A saving in `align audit --spend` stands next to the cost, days and sessions of the model it is for. They could be those of another model before.
- Costs: Claude's fast mode has its price in `align audit --spend` without a ledger too, US-only inference costs 1.1 times the list price, a report made from the logs also counts requests in lines over 512 KiB, and both reports say that fees for web search are not included. With a ledger, `--spend` says why its total can differ from the one of `align audit`.
- The README and its translations are shorter and start with `align audit`.
- `npm run quickstart` and `align start` now run a finished build of the web app, made once after an install or an update. A browser tab left open from before a restart works again instead of reloading without end. After an update, the installer and a second start say to stop an Align that still runs. `--dev` runs the development server, for contributors.
- After a goal is made, Home and the goal's card show one command for your terminal, filled in with this server, workspace and goal. It connects the computer, adds Align to its coding apps and shares the folder. Other AI apps still connect over MCP. Once a session is shared, Home names it, its computer and the version it has.
- The sample workspace and the README's Quick Start now lead through approving a change while a session runs, and show the line the session gets.
- On a local install, the invite card says that this Align runs only on this computer, and what to use to work with others. The README has a part "With your team".
- The device page looks up the code from your terminal's link at once and ticks your only workspace. You still press Approve.
- The prompt to add a passkey waits until you have shared a session or signed in again. The sign-in page's note about passkeys comes after the form, and its link keeps your email and code.
- Pages that say how to pair a computer, and `align login` when its code ran out, name the server's address. A bare `align login` went to the hosted sandbox.
- `align share --dir` says when `align install` has not run yet: until then no new session is shared.
- `align goals` asks the server first, and says when and why it shows a saved list instead. Its ids are no longer cut.
- A goal or workspace that is mistyped or left out is answered with the closest names and a command you can paste.
- `align login` and `align install` end with the next step, up to the folder to share. `align install` and `align status` say when Claude Code or Codex is not on the computer.
- The README's Quick Start commands work when pasted as they stand. On a Mac, the comment after a command was passed on to it, so `npm run quickstart` stopped with "unknown option: #".
- The installer takes the release's prebuilt `align`, checked against its checksum, and compiles nothing; `--from-source` builds it. On a Mac without Apple's developer tools it says how to install git instead of blaming the network.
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
- An approval signed in a terminal names the exact text that was shown, in a form that every released server accepts. `align approve` prints the server's reason when it refuses one, and exits 1.
- Before you approve a message, a request or a link to a person, you see its exact text and files. In a terminal its size and file names are always shown, each row of its text starts with a mark so that no text passes for a line of the approval, and Align says how many characters it does not show.
- `align withdraw <id>` takes back a link nobody has answered. The page **Teammate requests** lists your open links, with a Withdraw button.
- `align withdraw` and `align decline` say so and exit 1 when the request has already arrived. Before, they changed nothing and exited 0.
- You hear when someone declines your link, and when it ran out or was ended in the browser.
- `align permissions` also lists what you allowed in the browser. `align permissions remove` and `align off` end it on the server too, and say so only when the server confirmed it. What the server has not confirmed is remembered, named and asked again until it does.
- `align off` ends every approval that is still open, and says how many open requests ended with it. Align checks that it is on right before every send.
- Drafting a teammate's edit requests needs your approval on your own computer. The pages and the request now say so, and `align drafts <person> on` asks for it, also when you allowed drafts only in the browser.
- A draft for a teammate starts from your last commit. Work you have not committed is never in it, and the note says so.
- With several shared repositories, `align drafts <person> on --repo <folder>` says where to draft. When no draft is made, the request gives the true reason, and `align drafts <person> on` has it made once the reason is gone.
- Edit requests keep their place in line for a draft, however many wait and also when the service stops. Before, a fifth one was dropped, and so was the one being drafted when the service stopped.
- An approval of a request that ended meanwhile says how it ended, and no longer that the request is still waiting.
- `align inbox <id>` prints the text of a request in your own terminal, and `align inbox` shows the summaries. Both say so when the service is stopped or Align is paused, because then nothing new is fetched.
- Someone who accepts a link before Align is on their computer is shown how to install it, turn requests on and start the service.
- `align ask`, its approval and the link's page say what the Align server has from the start: the summary, which is the whole text of a message. Anyone who has the link can read it. Files stay on your computer until the link is accepted, then on the server until the other computer collects them, 72 hours at most. A declined link leaves none of its words on the server.
- `align ask --files a b` is refused, because the second file was left out without a word. Give each file its own `--files`. The same goes for a folder, or a name that is not there.
- `align undo` can be run again to go back one more edit.
- An edit that reaches your daily limit midway keeps what was done so far on a branch.
- Draft branches are named after the request. A branch named `align`, or `Align` on a disk that ignores case, is reported before anything is sent, with the command that renames it.
- `align sent --show` prints the exact bytes with nothing added, so a saved copy has the hash on the receipt.
- A saved permission for a folder that was deleted can be removed by its path.
- Approval, link and error texts name the right thing: the answer you gave, this computer, and the real reason, such as a missing terminal or Align being off.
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
