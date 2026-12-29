// Shared CLI helpers, argument parsing, session/workspace lookup, and help text.
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { parseArgs, type ParseArgsOptionsConfig } from "node:util";
import { bindDevice, loadCredentials, rawRequest, signedIn } from "../api.ts";
import type { Ctx } from "../context.ts";
import { findGoal, loadFeed, loadMe, refreshFeed, refreshMe, resolveWorkspace } from "../goals.ts";
import { agentMayRead } from "../hooks/siblings.ts";
import { claudeHookState, hookEvents, pluginHooksFile, POST_FLAG, sha256File, type InstallRecord } from "../install.ts";
import { willUpload, type PendingRow } from "../ledger.ts";
import { gitInfo } from "../shared/anchors.ts";
import { clean, whoCanShareOn } from "../shared/envelope.ts";
import { feedHold } from "../shared/feedhold.ts";
import { readJson } from "../shared/fsx.ts";
import { layout } from "../shared/layout.ts";
import type { Goal } from "../shared/types.ts";
import { allowTerminalCodes, terminalText } from "../supervision/terminal-text.ts";
import { flushOutbox, ingestSpool, uploadUsage } from "../sync.ts";
import { tailAll } from "../tailer.ts";
import { VERSION } from "../version.ts";
import { ASK_MS, unreadWords, whichGoal, whichWorkspace } from "./choices.ts";

export const out = (s = ""): void => {
  process.stdout.write(s + "\n");
};

export const err = (s: string): void => {
  process.stderr.write(s + "\n");
};

export class UsageError extends Error {}

/** Whether a person, not an agent, is at the keyboard: both ends are a terminal and no agent shell is detected. */
export function personPresent(): boolean {
  return !agentMayRead(!!process.stdout.isTTY && !!process.stdin.isTTY);
}

/** Turning a consent on needs a person (spec #117, "A person turns consent on"). An agent's request is refused before
 *  any state changes or request is made. Turning something off is always allowed. */
export function needPerson(what: string): void {
  if (!personPresent()) {
    throw new UsageError(`${what} can only be turned on by a person. Run this command yourself in a terminal; an agent can't turn it on.`);
  }
}

export const HELP = `align ${VERSION}: Align local agent

  align start                  start the local Align web app and open your browser
  align login [--server <url> | --dev] [--name <device name>]
  align install [--claude] [--codex] [--antigravity] [--cursor] [--gemini] [--opencode] [--dry-run]
                               add Align's hooks to the coding apps found on this computer, or only to the ones named
  align status [--json]        pairing, hooks, local coordination (v3), inbox, and service status
  align doctor [--online] [--fix] [--json]
                               check Node, all 3 local state stores, hooks, v3 readiness, and service
  align share --dir [folder] --goal <goal> [--workspace <name>] [--yes]
                               share a folder's new sessions toward a goal; until then your agent gets nothing
  align on [--provider openai|anthropic|openai-compatible] [--base-url <url>] [--model <id>] [--key-file <path>]
           [--allow-software-key] [--skip-image] [--no-requests]
                               turn on model reviews, sandbox edits and teammate requests from your coding app
                               (provider: openai unless you say; on Linux add --allow-software-key)
  align off [--forget-keys]    turn Align off, end saved permissions and stop containers
  align inbox [<id>] [--json]  requests from teammates, requests you sent, and saved teammate permissions;
                               with an id, print that request's text (a person only)
  align approve [<id>]         answer a teammate's request (ho_...), or sign the approval a coding app is waiting for on
                               Linux or over SSH (ap_...); with no id, list the ones waiting for this terminal
  align withdraw <request id>  take back a request or a link you sent
  align drafts <name or email> on [--repo <folder>] | off
                               draft change requests from a teammate on a new branch without touching your working files
  align sent [--since <hours>h|<days>d] [--conversation <id>] [--json]
                               list the reviews, edits and teammate requests sent off this machine
                               (alias: align receipt; for shared sessions, align sessions)
  align sent --show <sha256>   print the exact bytes of one transfer
  align sent --external | --mission <mission id> | --window 24h|7d|30d | --pending [--json]
                               sends, pushes and drafts your agents made or had held, newest first, with receipts;
                               --pending shows what waits for your approval and the command that approves it
  align undo [--cwd <dir>]     reverse the newest change Align applied in a repository; again, the one before it
  align limit <dollars>        set the daily spending limit
  align permissions [--json]   list saved permissions for repositories and people, also those given in the browser
  align permissions remove <folder|person> | --person <name or email> | --all
                               end a saved permission (alias: align revoke)
  align audit --spend [--window 7d] [--cold] [--json] [--mission <mission id>]
                               what your agents spent, where, on which models, and what to change; reads local files only
  align audit [--days <n> | --last <n>] [--show-text] [--json]
                               read your own coding sessions of the last 30 days on this machine and print what your
                               agents used, what you keep repeating and where you may have corrected them, with one
                               thing to try (nothing is sent or written)
  align audit --since <YYYY-MM-DD> [--days <n>] [--rule "<instruction>"] [--json]
                               compare equal periods before and after the day you changed something, to see
                               whether you repeat an instruction less
  align mission enable|disable|status|list|show|archive|pass
                               turn mission mode on or off (enable is for a person only), or show it; list, show and
                               archive missions; pass lets agents on a gated mission work without asking for a while
  align handoff [<mission id>|<folder>] [--branch <name>] [--format md|json] [--refresh] [--copy]
                               print the handoff of this folder's mission (or the one named), to paste into another coding app
  align go <fix|ui|review|remote|<recipe>> [pr|task] [--list] [--harness claude|codex] [--goal <ref>] [--mission <id>]
                               start a governed Claude Code or Codex session from a built-in or repo recipe;
                               --list prints available built-in and repo recipes (--dry-run and --json supported)
  align launch --harness claude|codex [--recipe <name>] [--list-recipes] [--trust-recipe <name>]
           [--mode design-only|draft-only|gated] [--tier fast|standard|frontier] [--effort low|medium|high|xhigh|max]
           [--budget-usd <n>] [--exec-mode interactive|bg|tmux|remote|headless] [--lane <name> | --no-lane]
           [--with chrome-devtools] [--from-pr <n>] [--verify "<cmd>"] [--dry-run] [--json]
                               start a coding app with Align mode, model tier, budget and isolation flags;
                               --list-recipes lists available recipes; --trust-recipe pins a repo recipe digest
  align attach [<launch-or-mission-id>] [--harness claude|codex] [--dry-run] [--json]
                               attach your terminal to a running background session launched by Align
  align relay [<mission-id>] --to claude|codex [--mode design_only|draft_only|gated] [--exec-mode bg|interactive|remote] [--dry-run] [--json]
                               hand a mission and its align lane worktree from one coding app to another with a verified handoff
  align afk [--arm-remote <mission-id>] [--until <duration>] [--dry-run] [--json]
                               turn on AFK autopilot (tighten unlocked missions to draft_only, hold alerts, optionally arm Remote Control)
  align back [--dry-run] [--json]
                               clear AFK autopilot and print a short executive summary since you went AFK
  align lane create|list|land|drop
                               a folder, branch, ports and files of its own for each agent working side by side
  align brief [--window 2h|24h|7d|30d] [--group-by project|workstream|repo|harness] [--json]
                               what your agents did, what needs you and what it cost, one block for each project
  align top [--once] [--json] [--interval <n>s] [--ascii] [--no-color] [--offline]
                               Mission Control in this terminal: what needs your call, your missions, today's
                               external receipts and resources (served by the background service)
  align open [--print] [--stop]
                               open Mission Control in your browser: your agents on this computer and what they need
                               from you; starts the background service if it is not running
  align update <mission> --for cofounder|team|pr|jira [--window 24h|7d|30d] [--post-pr <n>] [--json] [--redact-blocked]
                               write a status update for a mission from what Align recorded, for a cofounder, a team,
                               a pull request or a Jira review; it does not update Align. --post-pr posts the pull
                               request receipt as one comment (a person only, with their approval key; on Linux with
                               no key yet, --allow-software-key sets one up)
                               Approve only what you started. An agent can run this command too.

  align advanced               workspace sharing, goals, budgets, data-sharing, excerpts, and supervision commands`;

export const ADVANCED_HELP = `align ${VERSION}: advanced, workspace, and supervision commands

  align logout
  align uninstall [--purge]
  align sync                   (hooks also run this in the background, one pass each)
  align pause                  stop new requests, running work and containers at once
  align resume                 allow new requests again (asks you in a window or in your terminal)
  align decline <request id>   decline a request you received
  align sandbox [status|setup]
                               where sandbox edits run on this computer; setup gets the sealed container ready
  align sessions [--all] [--json]
  align goals [--workspace <name|id>] [--refresh] [--json]
  align share --dir [<folder>] --workspace <name|id> --goal <ref|none> [--signals] [--yes]   share every new session started in a folder
  align share --dir <folder> --past <days> --workspace <name|id> --goal <ref|none> [--signals] [--yes]
                               also share that folder's sessions of the last 1 to 14 days, each from its start
  align share <session|--latest> [--cwd [dir]] --workspace <name|id> --goal <ref|none> [--alias <name>] [--from start|now] [--yes]
  align unshare --dir [<folder>]
  align stop-sharing <session>
  align delete-history <session> [--yes]
  align bind <session> --goal <ref|none>
  align rules
  align team [--cwd <dir>]      work in flight toward this folder's goal and related ones (alias: align pod)
  align measure device                               show this paired machine's ID
  align measure allow <workspace-id> <goal-id> <measure-id> -- <executable> [args...]
  align measure run <workspace-id> <goal-id> <measure-id>
  align measure revoke <workspace-id> <goal-id> <measure-id>
  align asks [--workspace <name|id>] [--all] [--json]   what other teams asked of your teams, and your own asks (offline)
  align config [drift on|off]  local settings; drift: a user-only note when a reply may conflict with a goal's limit
  align config questions on|off   ask a goal's owner once when work may conflict with a limit (off until you turn it on)
  align questions [--json]     questions this machine sent to goal owners (offline)
  align questions withdraw <id>   take a waiting question back
  align data-sharing           show what this machine can share and how to change it
  align data-sharing signals <session> [on|off]
  align data-sharing commits [on|off] [--workspace <name>]
  align data-sharing results on|off
  align data-sharing session-question on|off
  align data-sharing decision-model on [typesafe|openai|google|workspace] [--workspace <name>]
  align data-sharing decision-model off [--workspace <name>]
  align analysis show <session> [--json]
  align analysis delete <session>
  align data-sharing model preview|off [--workspace <name>]
  align data-sharing model on <preview code> [--workspace <name>]
  align data-sharing excerpts on|off
  align excerpt readers <session>
  align excerpt preview|share <session> --turn <id> --file <path> --reader <id> --purpose <text> --hours <n>
                               share also needs --confirm <preview code>; repeat --reader to add a reader
  align requests [--all] [--json] [--session <session>]   requests from people who can approve your sessions' goals
  align requests accept|decline <id> [--session <session>]
  align latch status           stop latches and goal holds
  align allocation [--workspace <name|id>] [--week YYYY-MM-DD] [--refresh] [--json]   agent time per goal against its target
  align stamp <commit>          which goal version an agent had when it made a commit, from this computer's record
  align stamp pr [--base <branch>] [--title]   one line about this branch's commits to paste into a pull request
  align steering status [--workspace <name|id>]
  align budget [--team <name>] [--workspace <name|id>]   this folder's monthly team budget and estimates
  align budget request --amount <USD> --reason <text> [--team <name>] [--goal <ref>] [--session <ref> ...] [--workspace <name|id>]
  align supervise --help       local session briefs, spend and execution logs
  align clean --preview        build cache folders your tools can rebuild, with their sizes; deletes nothing
  align clean --caches | --archive-to <folder> [--allow-software-key]
                               --caches deletes the cache folders git ignores and tracks no file in; --archive-to packs
                               each finished lane folder and each archived mission's folder (a checkout with its .git)
                               into <folder>, checks the archive, then removes the folder (a person only, with their
                               approval key; the list is printed first; refused on Windows for now)
                               Approve only what you started. An agent can run this command too.
  align focus list | set <focus key> <percent> | clear <focus key>
                               the share of agent spend you aim for per focus key; align audit --spend shows the drift
  align audit --pr-receipt | --rubric [--window 7d] [--mission <mission id>] [--redact-blocked]
             [--post-pr <n> [--allow-software-key]]
                               the audit of this repository (or one mission) for other people: a pull request receipt
                               or a review with three sections, with other projects and machine paths left out;
                               --post-pr posts it as one comment on pull request <n> (a person only, with their
                               approval key)
                               Approve only what you started. An agent can run this command too.
  align mission list [--all] [--json]
                               missions with activity in the last 7 days, newest first; --all adds older and archived ones
  align mission show <mission id> [--json]
                               one mission: sessions per coding app, the last check, open items, delegated tasks, model mismatches
  align mission archive <mission id>
                               hide a mission from align mission list until new work starts on it; its sessions keep their records
  align mission pass <mission id> <1h..24h|off> [--allow-software-key]
                               under a gated lock, let agents on that mission do local reversible work without asking until
                               the time ends (a person only, with their approval key); off ends the pass now
                               Approve only what you started. An agent can run this command too.
  align guard status | watch | stop | off
                               the step guard judges each step of your coding agents before it runs: watch only counts,
                               stop refuses a step that looks harmful until you allow it (off at the start; watch and
                               off are a person's)
  align guard allow <id>       let one stopped step through, once, within 10 minutes (a person only)
  align guard look [status] | on [--limit <dollars>] | off
                               ask a small model of your provider about suspicious steps (off at the start; on and off
                               are a person's). It sends text of yours and costs money; it says what before you agree
  align guard replay [--days <n>] [--show]
                               what the guard would have said about your last 30 days; reads the logs on this computer
                               and prints only counts, and with --show also the commands
  align mode [design-only|draft-only|gated|unrestricted|off|status] [--scope session|mission|repo] [--target <id>]
             [--ttl 2h] [--allow-docs] [--no-protect-main] [--reason <text>] [--allow-software-key]
                               lock what agents may do in this repository (every worktree), a mission or a session;
                               anyone may tighten (an agent's lock ends within 24 hours); off, unrestricted or a looser
                               mode needs a person and their approval key; status shows the locks here
                               On Windows a lock needs --ttl (1h to 30d) and ends then; loosening one is refused there,
                               and a send or push a gated lock holds for approval cannot be approved there yet
                               Approve only what you started. An agent can run this command too.
  align boundary list
                               the boundaries every agent call is checked against; an agent sees how many terms, never the terms
  align boundary add <kind> [--terms "a, b"] [--enforcement block|approve|observe] [--channels email,slack]
             [--repos <folder>] [--missions <mission id>] [--surfaces external_send,commit,pr,docs] [--ttl 8h]
             [--protected-branches release,prod] [--rm-allow node_modules,dist] [--soft-secrets block|approve|observe]
                               hold sends or pushes for approval, or block listed terms, em dashes, secrets and local paths,
                               or destructive commands; anyone may add one. For destructive commands, --protected-branches
                               adds branches to the protected ones and --rm-allow names the only folders rm -rf may clear;
                               for secrets, --soft-secrets sets how a random-looking string is handled
                               CLI guard kinds: cli_hook_bypass, cli_permission_escalation, cli_cloud_escape,
                               cli_capability_escalation (block nested harness bypass, permission, cloud, or plugin flags)
                               On Windows a boundary needs --ttl (1h to 30d) and ends then; removing one is refused there,
                               and a send it holds for approval cannot be approved there yet
  align boundary remove <boundary id> [--allow-software-key]
                               a person only, with their approval key
                               Approve only what you started. An agent can run this command too.
  align fleet call on|status
  align fleet call off [--allow-software-key]
                               On a Call: pause the sessions doing network-heavy work while you are on a call; off ends the
                               call and resumes them (a person only, with their approval key)
                               Approve only what you started. An agent can run this command too.
  align fleet pause-all|status
  align fleet resume-all [--allow-software-key]
                               pause-all pauses coding sessions; align pause pauses Align's own review requests;
                               resume-all needs a person and their approval key
                               On Windows call on and pause-all are refused, because nothing could end them there yet
                               Approve only what you started. An agent can run this command too.
  align fleet quiet-hours <HH:MM>-<HH:MM>|off
                               local hours (a range may cross midnight) when Align shows no desktop notice of medium or
                               low importance; high ones always show; only a person can set them or turn them off
  align approve-action <held send id> [--allow-software-key]
                               approve one held send (ea_...) so the agent can make the same call again, once (a person
                               only, with their approval key)
                               Approve only what you started. An agent can run this command too.
  align deny-action <held send id>
                               deny a held send; it does not run
  align mission enable [--allow-spawn] [--allow-software-key]
                               turn Mission Control on: watches, notices, cloud lease checks, the Slack remote and the
                               mission tools for agents, all off until then;
                               --allow-spawn also lets Align start a worker session in a new lane for a task no open
                               session can take, while Align's background service runs with --wake (a person only,
                               with their approval key)
                               Approve only what you started. An agent can run this command too.
  align mission check <mission id> ["<command>"] [--allow-software-key]
                               show, set or change the one command that decides whether a mission's checks pass and
                               its lanes may land, for example "npm test" (setting it: a person only, with their
                               approval key)
                               Approve only what you started. An agent can run this command too.
  align lane create <name> [--leases "<glob>,<glob>"] [--base <branch>] [--mission <mission id>] [--ports <a-b>]
             [--verify "<command>"] [--allow-software-key]
                               a worktree of this repository on branch lane/<name> with its own ports and the only
                               right to edit the leased files; --verify sets the mission's check command (with your
                               approval key when you run it yourself), else .align/verify.json on the base branch does;
                               refused when your session or its workstream is under a design-only or draft-only lock,
                               and for another mission's lane while this folder's mission is; names starting with dl-
                               are kept for the lanes Align makes for delegated tasks
                               Approve only what you started. An agent can run this command too.
  align lane list [--all] [--json]
                               live lanes, oldest first; --all adds landed and dropped ones
  align lane land [<name>] [--all] [--unverified] [--allow-software-key]
                               move the lane's base branch forward to its work once its check passed there, then remove
                               the lane (with no name, the lane this folder is in); --all lands every verified lane of
                               this repository; --unverified, or a lock that holds the base branch or a session that
                               may be running the command, needs a person and their approval key
                               Approve only what you started. An agent can run this command too.
  align lane drop <name> [--force] [--allow-software-key]
                               remove the lane's folder and keep its branch; --force (a folder with changes) needs a
                               person and their approval key; under a lock that holds local git commands (design-only,
                               or gated with no passing check) even a plain drop needs a person
                               Approve only what you started. An agent can run this command too.
  align watch add --pid <n> | --pr <n> [--auto-heal] [--heal-session <id>] | --ci <run> | --session <id> [--idle]
             | --file <path> [--regex <r> | --contains <text>]
             [--repo <owner/name>] [--label <text>] [--ttl 2h] [--notify desktop,terminal,slack] [--mission <mission id>]
                               tell you when a process exits, a pull request or CI run changes, a file changes or
                               shows a text, or a session finishes; Align's background service checks it with no
                               model call; --auto-heal sends a failed check's log to a session so it can fix it (a
                               person only, with their approval key; refused on Windows for now)
                               Approve only what you started. An agent can run this command too.
  align watch list [--all] [--json] | cancel <watch id> [--allow-software-key]
                               the watches and when each was last checked; a watch a person set, and one Align keeps
                               on a cloud VM or a notebook, can only be cancelled by a person, with their approval key
                               Approve only what you started. An agent can run this command too.
  align remote slack setup --channel <id> --allow <user-id>[,<user-id>] [--allow-software-key] | status | test | off [--forget]
  align remote allow-escalate on|off|status [--allow-software-key] [--dry-run] [--json]
                               get alerts, deny held sends and pause sessions from Slack, using a Slack app you
                               create, approve a held command its card shows in full, or opt in to Slack
                               escalate-to-Remote-Control cards (allow-escalate, off by default; setup and
                               allow-escalate on: a
                               person only, with their approval key; it is refused on Windows for now)
                               Approve only what you started. An agent can run this command too.
  align mission failover <mission id> [--to <harness>] | --auto on|off [--allow-software-key]
                               hand a mission whose coding app stopped on a usage limit or on repeated provider
                               errors to another coding app now, or let Align make that switch without asking
                               (--auto on: a person only, with their approval key; refused on Windows for now)
                               Approve only what you started. An agent can run this command too.

<session> is a local id, a native session id prefix, or "latest".`;

const SESSION_FOOTNOTE = '<session> is a local id, a native session id prefix, or "latest".';

/** The help lines of one command (its usage lines and their continuations), or the whole help for an unknown one. */
export function commandHelp(cmd: string): string {
  if (cmd === "advanced") return ADVANCED_HELP;
  const lines = `${HELP}\n${ADVANCED_HELP}`.split("\n");
  const linesOut: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith(`  align ${cmd} `) && lines[i] !== `  align ${cmd}`) continue;
    linesOut.push(lines[i]);
    while (i + 1 < lines.length && /^ {10,}\S/.test(lines[i + 1])) linesOut.push(lines[++i]);
  }
  if (!linesOut.length) return HELP;
  return [...linesOut, ...(linesOut.some((l) => l.includes("<session")) ? ["", SESSION_FOOTNOTE] : [])].join("\n");
}

export { stableNodePath } from "../shared/node-path.ts";

export function prepare(ctx: Ctx): void {
  ingestSpool(ctx);
  tailAll(ctx, Number(ctx.env.ALIGN_CLI_TAIL_BUDGET_MS || 20_000));
}

export interface SessionListRow {
  local_id: string;
  harness: string;
  native_id: string;
  cwd: string | null;
  started_at: string | null;
  last_active: string | null;
}

/** A session whose local or native id starts with `:ref`, compared exactly: LIKE would ignore case, which base64url
 *  ids need, and read their `_` as any character. */
const PREFIX_MATCH = "substr(local_id, 1, length(:ref)) = :ref OR substr(native_id, 1, length(:ref)) = :ref";

export function resolveSession(ctx: Ctx, ref: string | undefined, opts: { latest?: boolean; cwd?: string | null } = {}): SessionListRow {
  if (opts.latest || ref === "latest") {
    let rows = ctx.db.prepare("SELECT * FROM sessions ORDER BY last_active DESC LIMIT 200").all() as unknown as SessionListRow[];
    if (opts.cwd) {
      const want = realpath(opts.cwd);
      rows = rows.filter((r) => r.cwd && (realpath(r.cwd) === want || realpath(r.cwd).startsWith(want + path.sep)));
    }
    if (!rows.length) throw new UsageError("no local sessions found yet");
    return rows[0];
  }
  if (!ref) throw new UsageError("missing <session>; use a session id, a prefix, or --latest");
  const rows = ctx.db
    .prepare(`SELECT * FROM sessions WHERE ${PREFIX_MATCH} ORDER BY last_active DESC`)
    .all({ ref }) as unknown as SessionListRow[];
  const exact = rows.filter((r) => r.local_id === ref || r.native_id === ref);
  if (exact.length === 1) return exact[0];
  if (rows.length === 1) return rows[0];
  if (!rows.length) throw new UsageError(`no session matches "${ref}"`);
  throw new UsageError(`"${ref}" matches ${rows.length} sessions; use more characters`);
}

/** Is `arg` an id or id prefix of a session this machine metered (one the hooks only spooled so far included)? */
export function isSessionRef(ctx: Ctx, arg: string): boolean {
  const known = () => !!ctx.db.prepare(`SELECT 1 FROM sessions WHERE ${PREFIX_MATCH} LIMIT 1`).get({ ref: arg });
  if (known()) return true;
  ingestSpool(ctx);
  return known();
}

/**
 * parseArgs for a command that takes a session. Local ids are base64url, so one session in 64 has an id, and so the
 * 8-character prefix every hint prints (`align stop-sharing <id>`), that starts with "-": an argument that is not one
 * of the command's options but names a session here is that session, not an unknown option, and so is the value of a
 * string option (`--session -AbC1234`). Anything else that starts with "-" is still refused as an unknown option.
 */
export function parseSessionArgs<T extends ParseArgsOptionsConfig>(ctx: Ctx, cmd: string, argv: string[], options: T) {
  const optionName = (a: string): string | null => {
    if (a.startsWith("--")) {
      const name = a.slice(2).split("=")[0];
      return Object.hasOwn(options, name) ? name : null;
    }
    return Object.keys(options).find((k) => options[k].short && a === `-${options[k].short}`) ?? null;
  };
  const opts: string[] = [];
  const positionals: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    const name = a.length > 1 && a.startsWith("-") ? optionName(a) : null;
    // A value-taking option with nothing after it, or another option right after it: said in words, not as Node's
    // "argument is ambiguous" (cycle 11, section 5).
    // An option-parsing error, as Node's would be (exit 1), in words (`--cwd=` is the current folder).
    if (name && options[name].type === "string" && !a.includes("=") && (i + 1 >= argv.length || optionName(argv[i + 1]))) throw new Error(`--${name} needs a value (\`align ${cmd} ... --${name} <value>\`)`);
    if (name && options[name].type === "string" && !a.includes("=") && i + 1 < argv.length && !optionName(argv[i + 1])) opts.push(`--${name}=${argv[++i]}`);
    else if (name) opts.push(a);
    else if (a.length > 1 && a.startsWith("-") && !isSessionRef(ctx, a)) {
      // Most likely a mistyped session prefix (ids are base64url, so one in 64 starts with "-"): say that no session
      // matches, and how to pass one that starts with "-", rather than Node's bare "Unknown option".
      throw new UsageError(`no session matches "${a}", and it is not an option of \`align ${cmd}\`. A session id that starts with "-" can also follow \`--\`, as in \`align ${cmd} -- ${a}\`.`);
    } else positionals.push(a);
  }
  return parseArgs({ args: [...opts, "--", ...positionals], options, allowPositionals: true });
}

export function realpath(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

export async function confirm(question: string, yes: boolean): Promise<boolean> {
  if (yes) return true;
  if (!process.stdin.isTTY) return false;
  // Node's line editor moves the cursor with terminal codes while the person types.
  const codesOff = allowTerminalCodes();
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const a = await rl.question(terminalText(`${question} [y/N] `));
    return /^y(es)?$/i.test(a.trim());
  } finally {
    rl.close();
    codesOff();
  }
}

export function fmtTokens(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k`;
  return String(n);
}

export function fmtUsd(micros: number): string {
  return `$${(micros / 1e6).toFixed(2)}`;
}

export function shortTime(iso: string | null): string {
  if (!iso) return "-";
  const d = new Date(iso);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

export function repoLabel(ctx: Ctx, s: SessionListRow, wsId: string | null): string {
  if (!s.cwd) return "-";
  if (wsId) {
    const alias = ctx.db.prepare("SELECT alias FROM repo_aliases WHERE workspace_id=? ORDER BY rowid DESC").all(wsId) as { alias: string }[];
    const info = gitInfo(s.cwd);
    const root = info ? realpath(info.toplevel) : realpath(s.cwd);
    const hit = ctx.db.prepare("SELECT alias FROM repo_aliases WHERE workspace_id=? AND repo_root=?").get(wsId, root) as { alias: string } | undefined;
    if (hit) return hit.alias;
    void alias;
  }
  const info = gitInfo(s.cwd);
  return info ? info.name : path.basename(s.cwd);
}

export function pad(s: string, n: number): string {
  return s.length >= n ? s.slice(0, n) : s + " ".repeat(n - s.length);
}

export async function needLogin(ctx: Ctx): Promise<void> {
  if (!signedIn(ctx.home)) throw new UsageError("not signed in; run `align login` (local metering keeps working without it)");
}

/** The database version each of these needs on the server (lib/v2/migrations). */
const NEEDS_SCHEMA = { commits: 41, questions: 43 };

/** The address of the Align server this machine is signed in to, when it is too old for `feature`; null when it has it, or
 *  does not say. A server gives its database version at /api/v2/health. */
export async function serverWithout(ctx: Ctx, feature: keyof typeof NEEDS_SCHEMA): Promise<string | null> {
  if (!signedIn(ctx.home)) return null;
  const server = (loadCredentials(ctx.home)?.server_url || ctx.config.server_url).replace(/\/$/, "");
  const schema: unknown = (await rawRequest(server, "GET", "/api/v2/health", { timeoutMs: 1500 }).catch(() => null))?.json?.schemaVersion;
  return typeof schema === "number" && schema < NEEDS_SCHEMA[feature] ? server : null;
}

export async function tryFlush(ctx: Ctx): Promise<void> {
  // One device's flush, like a sync pass: a login committing meanwhile stops it rather than sending as the new device.
  const unbind = bindDevice(ctx);
  try {
    await flushOutbox(ctx);
    await uploadUsage(ctx);
    await flushOutbox(ctx);
  } catch (e) {
    ctx.log(`flush failed: ${(e as Error).message}`);
  } finally {
    unbind();
  }
}

export function distDir(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
}

/** No workspace in this device's reach (its person was removed from the only one, say): not an error (N6). */
export const NO_WORKSPACES = "No workspaces on this device: this device can't reach any Align workspace (you may have been removed from it). Local metering continues. When you accept an invite to a workspace, tick this device there to give it that workspace; `align login` pairs this machine again with the workspaces you choose.";

/**
 * The workspace `--workspace` names, from the cached `/me`, read again when it is not there and this machine is signed
 * in. One this device can't reach is explained: when its person is a member but the device was never given it
 * (`other_workspaces`), say so and where to give it, the Devices page (cycle 6); otherwise "unknown workspace".
 */
export async function workspaceOrExplain(ctx: Ctx, ref: string): Promise<{ id: string; name: string }> {
  let ws = resolveWorkspace(ctx.home, ref);
  if (!ws && signedIn(ctx.home)) {
    await refreshMe(ctx).catch(() => undefined);
    ws = resolveWorkspace(ctx.home, ref);
  }
  if (ws) return ws;
  throw unknownWorkspace(ctx, ref);
}

export function unknownWorkspace(ctx: Ctx, ref: string): UsageError {
  const q = ref.toLowerCase();
  const other = (loadMe(ctx.home)?.other_workspaces || []).find((w) => w.id === ref || w.name.toLowerCase() === q);
  if (!other) return new UsageError(whichWorkspace(ctx, ref));
  const server = (loadCredentials(ctx.home)?.server_url || ctx.config.server_url).replace(/\/$/, "");
  return new UsageError(
    `this device has not been given the workspace ${clean(other.name, 80)}: you are a member, but this device was not ticked when you joined it. Give it this workspace on your Devices page (${server}/app/devices, "Give this device the workspace"), then run \`align goals --refresh\`.`,
  );
}

/** Sessions of the last week held only by the cached feed (`allocation.held`, a hold not delivered yet), which their
 *  PreToolUse hook denies as held (`shared/feedhold.ts`, cycle 6). */
export function feedHolds(ctx: Ctx): { local_id: string; harness: string; goal_title: string }[] {
  const since = new Date(Date.now() - 7 * 86_400_000).toISOString();
  const rows = ctx.db
    .prepare("SELECT local_id, harness, cwd FROM sessions WHERE COALESCE(last_active, created_at) >= ? AND local_id NOT IN (SELECT local_id FROM holds WHERE held=1)")
    .all(since) as { local_id: string; harness: string; cwd: string | null }[];
  return rows.flatMap((r) => {
    const f = feedHold(ctx.home, r.local_id, r.cwd);
    return f ? [{ local_id: r.local_id, harness: r.harness, goal_title: f.goal_title }] : [];
  });
}

/** The goal `ref` names in `ws`, as the server has it now, else as saved on this computer. When the server did not answer
 *  and the goal is not saved here, it is asked once more. A goal left out or not found is refused with the ones there
 *  are; `command` is the command to run again, with that goal in it. */
export async function goalFor(ctx: Ctx, ws: { id: string; name: string }, ref: string | undefined, command?: (goalWord: string) => string): Promise<Goal | null> {
  if (ref === "none") return null;
  let unread: string | null = null;
  const look = async (deadline?: number) => {
    unread = await refreshFeed(ctx, ws.id, deadline).then(() => null, unreadWords);
    return ref ? findGoal(loadFeed(ctx.home, ws.id), ref) : null;
  };
  const goal = (await look()) ?? (unread === null ? null : await look(Date.now() + ASK_MS));
  if (!goal) throw new UsageError(`${whichGoal(ctx, ws, ref, command)}${unread === null ? "" : `\nThese are the goals saved on this computer: ${unread}.`}`);
  // Bindable means the person's own goal or their team's. An approved alignment moves the sessions it lists by itself
  // (binding_changed); it never makes the goal one this person binds.
  if (!goal.bindable) throw new UsageError(`you can't share sessions on "${goal.title}": ${whoCanShareOn(goal, loadMe(ctx.home), ws.id)}`);
  return goal;
}

/** Finalized usage rows of shared sessions (or ones whose share waits for the server, cycle 7) that will upload and have
 *  not yet: never one made while the session was not shared, which stays on this machine (C5-1). */
export function unuploadedRows(ctx: Ctx): number {
  const rows = ctx.db
    .prepare(
      `SELECT r.local_id, r.root_turn, r.ts, r.created_at, r.epoch_id, r.uploaded FROM requests r JOIN shares s ON s.local_id=r.local_id
       WHERE s.state IN ('shared','pending') AND r.uploaded=0 AND r.finalized=1`,
    )
    .all() as unknown as PendingRow[];
  return rows.filter((r) => willUpload(ctx.db, r)).length;
}

export function installState(ctx: Ctx): { claude: string; codex: string; hash: string } {
  const rec = readJson<InstallRecord>(layout.install(ctx.home));
  const marker = path.join(ctx.home, "bin", "current", "hook.js");
  const present = (file: string, harness: "claude" | "codex", key: (j: any) => any): string[] => {
    try {
      const j = JSON.parse(fs.readFileSync(file, "utf8"));
      const hooks = key(j) || {};
      return hookEvents(harness).filter((e) => JSON.stringify(hooks[e] || []).includes(marker));
    } catch {
      return [];
    }
  };
  const claudeEvents = present(pluginHooksFile(ctx.paths), "claude", (j) => j.hooks);
  // A plugin an older Align wrote: no PostToolUse (5 events), or one whose PreToolUse does not say it has it. Its
  // sessions' edits are then confirmed from the files' content instead of by Claude Code (E2E acycle2 A2-local-1).
  let older = false;
  try {
    older = claudeEvents.length > 0 && !JSON.stringify(JSON.parse(fs.readFileSync(pluginHooksFile(ctx.paths), "utf8")).hooks?.PreToolUse || []).includes(POST_FLAG);
  } catch {
    /* counted as not installed above */
  }
  const x = present(path.join(ctx.paths.codexHome, "hooks.json"), "codex", (j) => j.hooks).length;
  const installed = sha256File(marker);
  const hash = !rec ? "not installed" : !installed ? "missing" : installed === rec.hook_sha256 ? "ok" : "modified since install";
  const m = hookEvents("codex").length;
  return { claude: claudeHookState(claudeEvents, older), codex: x === m ? "installed (trust them in Codex /hooks)" : x ? `partial (${x}/${m})` : "not installed", hash };
}
