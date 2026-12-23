// `align watch add | list | cancel` (PLAN PR 5 task 10, spec 6.1): watches that Align's background service checks
// without any model call. A watch tells the person when a process exits, a pull request or a CI run changes, a file
// changes, or a session finishes or goes idle. `align watch --pr 12 --auto-heal` (no `add`) is the same as `add`.
//
// This module only reads the command line and writes rows through engine/watches.ts, the one writer of the `watches`
// table (D13): prepareWatch makes every check (kinds, paths, limits, who may ask for what), storeWatch stores the row,
// and cancelWatch decides who may cancel. Who is asking comes from the person check of mc-person.ts (D28), never from an argument: a person at a
// terminal adds a `human_cli` watch, anything else an `agent_cli` one.
//
// An agent's shell cannot say which session runs it (a variable naming one could be set to any value), so an
// `agent_cli` watch has no creating session. addWatch then refuses the forms that would send text to a session
// (--auto-heal, --heal-session); a session asks for those through the align_watch tool, which takes an automatic fix
// only from the session whose own hook recorded the call. The folder the command runs in and its repository are
// passed to addWatch, so its path and git-remote rules for agents apply to the command line too.
//
// A terminal alone is not proof of a person (mc-person.ts). A person's --auto-heal makes Align send its own forced
// message to a session and wake it, so `add --auto-heal` also asks for the person's signed approval (D34, kind
// cli_override, command watch_auto_heal), asked for before the watch is stored and bound to it in the transaction
// that stores it; the watchdog sends a person's fix request only while that approval covers the row
// (engine/watches.ts watchHealConfirmed). Cancelling a watch a person set, or one Align keeps on a cloud VM or a
// notebook, removes a protection the person relies on, so `cancel` asks for the same approval for such a row (D46,
// command watch_cancel, bound to the row in the transaction that cancels it). The other things a `human_cli` watch may
// do that an agent's may not (any file path, a regular expression, any GitHub repository, 7 days, Slack) only tell
// the person something, and take no approval.
//
// env is the supervision environment (supervisionEnv: ALIGN_HOME is the supervision home). `add` creates the ledger
// there when it does not exist; `list` and `cancel` never create anything. The workspace home is never touched.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openDb, openDbReadOnly, tx, type Db } from "./db/open.ts";
import { AUTO_HEAL_MAX_PER_SHA, AUTO_HEAL_MAX_TOTAL } from "./engine/mc-thresholds.ts";
import { getMission, MISSION_ID, missionForFolder } from "./engine/missions.ts";
import { redactSecrets, stripUnsafeText } from "./engine/text-checks.ts";
import { bindConfirmation, confirmCli, confirmPreflight, relaxWhat, v3ApprovalPort, v3ProofVerifier, type ApprovalPort, type ProofVerifier } from "./engine/confirm.ts";
import {
  CANCEL_LEASE_PERSON_ONLY, cancelNeedsKey, cancelWatch, isGithubRepo, listWatches, prepareWatch, storeWatch, WATCH_HEAL_COMMAND, WatchError, watchCancelBinding,
  watchCancelRequest, watchCancelSha256, watchHealBinding, watchHealRequest,
  type AddWatchInput, type WatchCreator, type WatchKind, type WatchRow, type WatchTarget,
} from "./engine/watches.ts";
import { parseOptions, type ParsedOptions } from "./mc-cli.ts";
import { McStop, personPresentIn, requirePersonFor } from "./mc-person.ts";
import { layout } from "./paths.ts";
import type { GithubPort } from "./platform/gh.ts";
import { DAY, HOUR, MIN } from "./time.ts";
import { resolveRepo } from "./workstream.ts";

export interface WatchCliDeps {
  /** Where output goes, whole chunks with newlines (default process.stdout and process.stderr). */
  readonly out?: (t: string) => void;
  readonly err?: (t: string) => void;
  readonly now?: () => number;
  /** The folder the command runs in (default process.cwd()). */
  readonly cwd?: string;
  /** Whether a person runs this command (default: the terminal and agent marker check in mc-person.ts). */
  readonly personPresent?: boolean;
  /** Asks which GitHub repository the folder belongs to when --repo is not given (default: the person's own gh). */
  readonly github?: Pick<GithubPort, "whoRepo">;
  /** Default process.platform; tests pass win32. */
  readonly platform?: NodeJS.Platform;
  /** Asks the service at this socket for its /health (default: remote-cli.ts daemonHealth, asked only when the socket file exists). */
  readonly health?: (socket: string) => Promise<Record<string, unknown> | null>;
  /** The approval window and the check of its answer, for a person's --auto-heal (default: the person's approval key). */
  readonly approvalPort?: ApprovalPort;
  readonly verifier?: ProofVerifier;
  /** The wall clock that measures how long the approval window was open (default Date.now). */
  readonly clock?: () => number;
  /** The device a path is on (default fs.statSync(path).dev), or null when it cannot be read. For the other-disk note. */
  readonly deviceOf?: (p: string) => number | null;
}

export const WATCH_USAGE = `usage: align watch add --pid <n> | --pr <n> [--auto-heal] [--heal-session <id>] | --ci <run> | --file <path> [--regex <r> | --contains <text>] | --session <id> [--idle]
       align watch list [--all] [--json]
       align watch cancel <watch-id> [--allow-software-key]

  add       tell you when something changes; Align's background service checks it with no model call
    --pid <n>               a process exits
    --pr <n>                a pull request's checks fail or pass, or it is merged or closed
    --ci <run>              a GitHub Actions run finishes
        --auto-heal         with --pr or --ci: when a check fails, send its log to a session so it can fix it
                            (at most ${AUTO_HEAL_MAX_PER_SHA} times per commit and ${AUTO_HEAL_MAX_TOTAL} times per watch)
        --heal-session <id> the session that gets the log (default: the newest session of the mission)
                            --auto-heal asks you to confirm with your approval key (--allow-software-key sets up
                            a software key on Linux; refused on Windows for now); an agent's shell cannot use
                            either option
        --repo <owner/name> the GitHub repository (default: this folder's, asked from the GitHub CLI)
    --file <path>           a file changes
        --regex <r>         instead: a line of the file matches this regular expression
        --contains <text>   instead: a line of the file contains this text
    --session <id>          a session finishes
        --idle              instead: the session has been idle for 10 minutes
    --label <text>          a name for the watch
    --ttl <time>            how long it lasts, from 1m to 7d (default 24h)
    --notify <list>         where it tells you: desktop, terminal, slack (default desktop,terminal); an agent's
                            watch cannot name slack
    --mission <mission id>  the mission it belongs to (default: this folder's)
  list      the active watches; --all adds the ones that ended; --json prints them as JSON
  cancel    stop a watch (wt_ and 16 more characters). A watch a person set, and one Align keeps on a cloud VM or a
            notebook, can only be cancelled by a person, who confirms it with their approval key (--allow-software-key
            sets up a software key on Linux; refused on Windows, where such a watch ends at its own end time).

align watch --pr 12 --auto-heal (no add) is the same as align watch add --pr 12 --auto-heal.
Approve only what you started. An agent can run this command too.
`;

/** Printed (exit 1) when a pull request or CI watch names no repository and the GitHub CLI is not installed. */
export const GH_MISSING_TEXT = "Install the GitHub CLI (gh) or pass --repo.";
/** Added after a watch when nothing answers at the service's socket (its named pipe on Windows). */
export const SERVICE_NOT_RUNNING_NOTE = "The Align background service is not running, so nothing checks this watch yet. Start it with `align supervise up`.";
/** Added after a watch when a service answers but checks no watches. */
export const SERVICE_NO_WATCHES_NOTE =
  "The Align background service that is running does not check watches, so nothing checks this watch yet. Mission Control is off until a person turns it on with `align mission enable`. If it is on, the service is an earlier version or was started with --no-mission-control or ALIGN_MISSION_CONTROL=0: stop it and start it again with `align supervise up`.";
/** The subject of the person-only text when an agent's shell cancels a watch a person set. */
export const CANCEL_PERSON_WATCH = "align watch cancel for a watch a person set";
/** The same for a watch Align keeps on a cloud VM or a notebook (created by Align itself). */
export const CANCEL_LEASE_WATCH = "align watch cancel for a watch Align keeps on a cloud VM or a notebook";
/** What an agent's shell is told when it asks for a form that needs to know its session. */
export const AGENT_SESSION_HINT = "From an agent's shell Align cannot tell which session is asking. Ask through the align_watch tool, or have the person run this command.";

const WATCH_ID = /^wt_[a-f0-9]{16}$/;
const TTL_MAX_MS = 7 * DAY;
const PID_MAX = 4_194_304;
const PR_MAX = 10_000_000;
const LIST_LIMIT = 200;
const ADD_ONE = ["pid", "pr", "ci", "file", "regex", "contains", "session", "heal-session", "repo", "label", "ttl", "notify", "mission"] as const;
const ADD_FLAGS = ["auto-heal", "idle", "allow-software-key"] as const;
/** The options that pick what is watched: exactly one per watch. */
const SUBJECTS = ["pid", "pr", "ci", "file", "session"] as const;
const CHANNELS = ["desktop", "terminal", "slack"] as const;

/** Text from the ledger or the command line as one plain line: control characters removed, secrets redacted, clipped. */
function plain(s: unknown, n = 120): string {
  const t = stripUnsafeText(redactSecrets(stripUnsafeText(String(s ?? ""), false)), false).trim();
  return t.length > n ? `${t.slice(0, n - 3)}...` : t;
}

/** A usage error: exit 2, the message, then the usage text. */
function usage(message: string): never {
  throw new McStop(message, 2);
}

const when = (ms: number): string => `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;

/** "45 seconds", "3 minutes", "2 hours" or "5 days": a length of time in the largest unit that keeps it a whole number of at least 1. */
function span(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  const say = (n: number, unit: string): string => `${n} ${unit}${n === 1 ? "" : "s"}`;
  if (s < 90) return say(s, "second");
  if (s < 90 * 60) return say(Math.round(s / 60), "minute");
  if (s < 36 * 3600) return say(Math.round(s / 3600), "hour");
  return say(Math.round(s / 86_400), "day");
}

/** "30m", "2h" or "7d" in milliseconds; null when it is not such a time. */
function parseTtl(text: string): number | null {
  const m = /^([1-9]\d{0,4})([mhd])$/.exec(text.trim());
  if (!m) return null;
  return Number(m[1]) * (m[2] === "m" ? MIN : m[2] === "h" ? HOUR : DAY);
}

/** A whole number from 1 to `max` written in plain digits, or null. */
function wholeNumber(text: string, max: number): number | null {
  if (!/^[1-9]\d{0,15}$/.test(text)) return null;
  const n = Number(text);
  return Number.isSafeInteger(n) && n <= max ? n : null;
}

class Run {
  readonly env: NodeJS.ProcessEnv;
  readonly deps: WatchCliDeps;
  readonly home: string;
  readonly now: number;
  readonly cwd: string;
  readonly platform: NodeJS.Platform;
  private db: Db | null = null;

  constructor(env: NodeJS.ProcessEnv, deps: WatchCliDeps) {
    this.env = env;
    this.deps = deps;
    this.home = layout(env.ALIGN_HOME ? path.resolve(env.ALIGN_HOME) : undefined).home;
    this.now = (deps.now ?? Date.now)();
    this.cwd = path.resolve(deps.cwd ?? process.cwd());
    this.platform = deps.platform ?? process.platform;
  }

  out(line: string): void {
    (this.deps.out ?? ((t: string) => void process.stdout.write(t)))(`${line}\n`);
  }

  err(text: string): void {
    (this.deps.err ?? ((t: string) => void process.stderr.write(t)))(text);
  }

  /** Who is asking: a person at a terminal, else an agent's shell. Never taken from an argument. */
  creator(): WatchCreator {
    return personPresentIn(this.env, this.deps.personPresent) ? "human_cli" : "agent_cli";
  }

  /** The ledger; null when it does not exist and `create` is false (nothing is created then). */
  ledger(create: boolean): Db | null {
    if (this.db) return this.db;
    const file = layout(this.home).db;
    if (!create && !fs.existsSync(file)) return null;
    fs.mkdirSync(this.home, { recursive: true, mode: 0o700 });
    this.db = openDb(file);
    return this.db;
  }

  /** The ledger opened read-only, for a command that only reads: never created and never upgraded. Null when there is none. */
  readLedger(): Db | null {
    if (this.db) return this.db;
    const file = layout(this.home).db;
    if (!fs.existsSync(file)) return null;
    this.db = openDbReadOnly(file);
    return this.db;
  }

  close(): void {
    try {
      this.db?.close();
    } catch {
      /* already closed */
    }
    this.db = null;
  }
}

// ---- add --------------------------------------------------------------------------------------------------------------

interface Wanted {
  kind: WatchKind;
  target: WatchTarget;
  /** True for a pull request or CI watch that named no repository: asked from the GitHub CLI before anything is written. */
  needsRepo: boolean;
}

/** What the options ask to watch, checked as far as the command line can be (addWatch checks the rest). */
function wanted(p: ParsedOptions): Wanted {
  if (p.pos.length) usage(`align watch add takes only options (got ${plain(p.pos[0], 40)}).`);
  const subjects = SUBJECTS.filter((s) => p.one.has(s));
  if (subjects.length === 0) usage("Say what to watch: --pid, --pr, --ci, --file or --session.");
  if (subjects.length > 1) usage(`A watch watches one thing: give only one of --${subjects.join(", --")}.`);
  const subject = subjects[0];
  const github = subject === "pr" || subject === "ci";
  const only = (name: string, fits: boolean, needs: string): void => {
    if ((p.one.has(name) || p.flags.has(name)) && !fits) usage(`--${name} goes with ${needs}.`);
  };
  only("auto-heal", github, "--pr or --ci");
  only("heal-session", github, "--pr or --ci");
  only("repo", github, "--pr or --ci");
  only("regex", subject === "file", "--file");
  only("contains", subject === "file", "--file");
  only("idle", subject === "session", "--session");
  if (p.one.has("heal-session") && !p.flags.has("auto-heal")) usage("--heal-session needs --auto-heal.");
  if (p.one.has("regex") && p.one.has("contains")) usage("Give --regex or --contains, not both.");
  const value = p.one.get(subject)!;
  switch (subject) {
    case "pid": {
      const pid = wholeNumber(value, PID_MAX);
      if (pid === null) usage(`--pid takes a process id from 1 to ${PID_MAX} (got ${plain(value, 20)}).`);
      return { kind: "pid", target: { pid }, needsRepo: false };
    }
    case "pr":
    case "ci": {
      const n = wholeNumber(value, subject === "pr" ? PR_MAX : Number.MAX_SAFE_INTEGER);
      if (n === null) usage(subject === "pr" ? `--pr takes a pull request number (got ${plain(value, 20)}).` : `--ci takes the number of a GitHub Actions run (got ${plain(value, 20)}).`);
      const repo = p.one.get("repo");
      if (repo !== undefined && !isGithubRepo(repo)) usage(`--repo takes a GitHub repository as owner/name (got ${plain(repo, 60)}).`);
      const target: WatchTarget = subject === "pr" ? { pr: n } : { run_id: n };
      if (repo !== undefined) target.repo = repo;
      return { kind: subject === "pr" ? "github_pr" : "github_ci", target, needsRepo: repo === undefined };
    }
    case "file": {
      if (!value) usage("--file takes the path of a file.");
      const regex = p.one.get("regex");
      const contains = p.one.get("contains");
      if (regex !== undefined && !regex) usage("--regex takes a regular expression.");
      if (contains !== undefined && !contains) usage("--contains takes the text to look for.");
      if (regex !== undefined) return { kind: "file_regex", target: { path: value, regex }, needsRepo: false };
      if (contains !== undefined) return { kind: "file_regex", target: { path: value, contains }, needsRepo: false };
      return { kind: "file_mtime", target: { path: value }, needsRepo: false };
    }
    default: {
      if (!value) usage("--session takes a session id.");
      return { kind: p.flags.has("idle") ? "session_idle" : "session_done", target: { session_id: value }, needsRepo: false };
    }
  }
}

/**
 * Whether anything checks watches for this home: the service is asked (GET /health on its private socket). A socket
 * file alone says nothing: a service that was killed leaves its file behind. "down": nothing answers. "without": a
 * service answers but runs no Mission Control worker (an earlier version, or one started with it off).
 */
async function watchesChecked(r: Run): Promise<"yes" | "down" | "without"> {
  const socket = layout(r.home, r.platform).socket;
  let health: unknown = null;
  try {
    // No socket file, nothing to ask (and nothing more to load). A Windows named pipe is no file to look for: it is
    // asked, and nothing answering there is "down" as well.
    if (r.deps.health) health = await r.deps.health(socket);
    else if (r.platform === "win32" || fs.existsSync(socket)) health = await (await import("./remote-cli.ts")).daemonHealth(socket);
  } catch {
    health = null;
  }
  if (health === null || typeof health !== "object") return "down";
  const mc = (health as { mission_control?: unknown }).mission_control;
  return mc !== null && typeof mc === "object" ? "yes" : "without";
}

/** The repository of the folder the command runs in, asked from the person's own GitHub CLI. Stops with exit 1 when it cannot be told. */
async function folderRepo(r: Run): Promise<string> {
  const gh = await import("./platform/gh.ts");
  const github = r.deps.github ?? gh.ghPort({ env: r.env });
  let answer: Awaited<ReturnType<GithubPort["whoRepo"]>>;
  try {
    answer = await github.whoRepo(r.cwd);
  } catch {
    throw new McStop("Align could not ask the GitHub CLI which repository this folder belongs to.", 1, "Pass --repo <owner/name>.");
  }
  if (answer.ok) return answer.value;
  if (answer.reason === "not_installed") throw new McStop(GH_MISSING_TEXT, 1);
  // A repository on another GitHub host: --repo would not help, it names a repository on github.com.
  if (answer.note === gh.GH_OTHER_HOST_NOTE) throw new McStop(gh.GH_OTHER_HOST_NOTE, 1);
  throw new McStop(`Align could not tell which GitHub repository this folder belongs to. ${plain(answer.note, 200)}`, 1, "Or pass --repo <owner/name>.");
}

/** The exit code and sentence for a refusal from engine/watches.ts. */
function refusal(err: WatchError, by: WatchCreator): never {
  // Bad input is a usage error; everything else is a refusal the caller cannot fix by retyping.
  if (err.code === "invalid" || err.code === "unsafe_regex") usage(plain(err.message, 300));
  const agentOnly = by === "agent_cli" && err.code === "not_allowed" && /own session|own mission/.test(err.message);
  throw new McStop(plain(err.message, 300), 1, agentOnly ? AGENT_SESSION_HINT : "");
}

/**
 * The note for a watched file that is not on the disk of the home folder (an external disk, a network or FUSE mount).
 * Align's background service reads watched files with blocking calls on the one thread that also answers hooks, so
 * a folder that stops answering holds hooks up for as long as it hangs. A known limit (README), said at add time.
 */
export const OTHER_DEVICE_NOTE =
  "Note: this file is on a different file system than your home folder (another volume, a mounted drive or a network folder). If it is a network folder that stops answering, Align's background service waits for it and answers hooks late until it is back.";

/** Whether the watched path (or, when nothing is there yet, the nearest folder above it) is on another device than the home folder. */
function onAnotherDevice(r: Run, row: WatchRow): boolean {
  const deviceOf = r.deps.deviceOf ?? ((p: string): number | null => {
    try {
      return fs.statSync(p).dev;
    } catch {
      return null;
    }
  });
  let target: string;
  try {
    target = String((JSON.parse(row.target_json) as WatchTarget).path ?? "");
  } catch {
    return false;
  }
  if (!target || !path.isAbsolute(target)) return false;
  const home = deviceOf(r.env.HOME || os.homedir());
  if (home === null) return false;
  for (let p = target, i = 0; i < 64; i++) {
    const d = deviceOf(p);
    if (d !== null) return d !== home;
    const up = path.dirname(p);
    if (up === p) break;
    p = up;
  }
  return false;
}

async function addCommand(r: Run, args: readonly string[]): Promise<number> {
  const p = parseOptions(args, { one: ADD_ONE, flags: ADD_FLAGS }, usage);
  const want = wanted(p);
  const input: AddWatchInput = { kind: want.kind, target: want.target, created_by: r.creator(), cwd: r.cwd };
  const label = p.one.get("label");
  if (label !== undefined) {
    if (!plain(label, 200)) usage("--label takes a short name.");
    input.label = label;
  }
  const ttl = p.one.get("ttl");
  if (ttl !== undefined) {
    const ms = parseTtl(ttl);
    if (ms === null || ms > TTL_MAX_MS) usage(`--ttl takes a time from 1m to 7d, such as 2h or 3d (got ${plain(ttl, 20)}).`);
    input.ttl_ms = ms;
  }
  const notify = p.one.get("notify");
  if (notify !== undefined) {
    const list = notify.split(",").map((c) => c.trim()).filter(Boolean);
    const bad = list.find((c) => !(CHANNELS as readonly string[]).includes(c));
    if (!list.length || bad !== undefined) usage(`--notify takes one or more of desktop, terminal, slack, separated by commas (got ${plain(bad ?? notify, 30)}).`);
    input.notify = [...new Set(list)] as AddWatchInput["notify"];
  }
  const mission = p.one.get("mission");
  if (mission !== undefined && !MISSION_ID.test(mission)) usage("--mission takes a mission id (ms_ and 16 more characters); align mission list shows them.");
  if (p.flags.has("auto-heal")) input.auto_heal = true;
  const softwareKey = p.flags.has("allow-software-key");
  if (softwareKey && !p.flags.has("auto-heal")) usage("--allow-software-key goes with --auto-heal.");
  // A person's automatic fix sends Align's own message to a session and may wake it (paid work), so it takes the
  // person's signed approval (D34), not only a terminal. The first check (confirmPreflight, below, before anything is
  // written) stops an agent's shell and Windows, where Align has no approval key.
  const healPort = input.created_by === "human_cli" && input.auto_heal === true
    ? r.deps.approvalPort ?? v3ApprovalPort(r.env, { allowSoftwareKey: softwareKey, platform: r.platform, ...(r.deps.now ? { now: r.deps.now } : {}) })
    : null;
  const heal = p.one.get("heal-session");
  if (heal !== undefined) {
    if (!heal) usage("--heal-session takes a session id.");
    input.wake_session_id = heal;
  }
  const repoRoot = resolveRepo(r.cwd, r.now).repo_root;
  if (repoRoot) input.repo_root = repoRoot;
  // Asked before anything is written, so a folder with no repository leaves no ledger behind.
  if (want.needsRepo) input.target = { ...input.target, repo: await folderRepo(r) };
  if (healPort) {
    confirmPreflight(r.env, healPort, { kind: "cli_override", what: relaxWhat("cli_override", { command: WATCH_HEAL_COMMAND, target: "-", sha256: "-" }), statement: "-" });
  }

  const db = r.ledger(true)!;
  if (mission !== undefined) {
    if (!getMission(db, mission)) throw new McStop("No mission with that id. Run align mission list.", 1);
    input.mission_id = mission;
  } else {
    // The mission this folder works on, so a notice names it and a person's automatic fix finds its newest session.
    try {
      const here = missionForFolder(db, r.cwd, r.now);
      if (here) input.mission_id = here.mission_id;
    } catch {
      /* no mission for this folder: the watch belongs to none */
    }
  }
  // Every check first, with nothing written (prepareWatch). A watch that needs the person's approval is stored only
  // after they gave it, in the transaction that binds the approval to the row: the watchdog checks watches every
  // second, and must never find this one without its approval (it would report "not approved" on a failure and never
  // ask again for that commit). The approval is for the row as it will be stored (its repository, its number, its
  // session or mission). Refused: nothing is stored.
  let row: WatchRow;
  try {
    const ready = prepareWatch(db, input, r.now);
    if (healPort && (ready.row.wake_target_session_id || ready.row.mission_id)) {
      const ownVerifier = r.deps.verifier ? null : v3ProofVerifier(r.home, r.deps.now ? { now: r.deps.now } : {});
      try {
        const proof = await confirmCli(r.env, healPort, db, r.deps.verifier ?? ownVerifier!, watchHealRequest(ready.row), r.now, r.deps.clock ?? Date.now);
        row = tx(db, () => {
          const stored = storeWatch(db, ready);
          if (!bindConfirmation(db, proof, watchHealBinding(stored.watch_id), r.now)) throw new McStop("That approval was already used. Run the command again.", 1);
          return stored;
        });
      } finally {
        ownVerifier?.close();
      }
    } else row = storeWatch(db, ready);
  } catch (err) {
    if (err instanceof WatchError) refusal(err, input.created_by);
    throw err;
  }
  r.out(`Watching: ${plain(row.label)} (${row.watch_id}), checked every ${span(row.poll_interval_ms)} until ${when(row.expires_at)}.`);
  if (Number(row.auto_heal) === 1) {
    const to = row.wake_target_session_id ? `session ${plain(row.wake_target_session_id, 80)}` : row.mission_id ? "the newest session of this mission" : null;
    r.out(to
      ? `When a check fails, Align sends its log to ${to} so it can fix it, at most ${AUTO_HEAL_MAX_PER_SHA} times per commit and ${AUTO_HEAL_MAX_TOTAL} times in all.`
      : "This folder has no mission and no session was named, so a failing check is reported to you and no fix is asked for. Add --heal-session <id> to name the session.");
  }
  if ((row.kind === "file_mtime" || row.kind === "file_regex") && onAnotherDevice(r, row)) r.out(OTHER_DEVICE_NOTE);
  const checked = await watchesChecked(r);
  if (checked === "down") r.out(SERVICE_NOT_RUNNING_NOTE);
  else if (checked === "without") r.out(SERVICE_NO_WATCHES_NOTE);
  return 0;
}

// ---- list -------------------------------------------------------------------------------------------------------------

const CREATOR_WORDS: Readonly<Record<string, string>> = {
  human_cli: "you", human_ui: "you", human_remote: "you (phone)", agent_cli: "agent", agent_mcp: "agent", auto_watcher: "Align",
};

/** The status as the person reads it: an active row past its end time has ended, whether or not the service marked it yet. */
function statusOf(row: WatchRow, now: number): string {
  return row.status === "active" && Number(row.expires_at) <= now ? "expired" : row.status;
}

function parsedJson(text: unknown): unknown {
  try {
    return typeof text === "string" ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

const iso = (ms: number | null | undefined): string | null => (ms == null || !Number.isFinite(Number(ms)) ? null : new Date(Number(ms)).toISOString());

/** One row for --json: the stored target and notify list parsed, times as ISO text, labels and summaries as plain text. */
function jsonRow(row: WatchRow, now: number): Record<string, unknown> {
  const status = statusOf(row, now);
  return {
    watch_id: row.watch_id,
    kind: row.kind,
    label: plain(row.label),
    status,
    created_by: row.created_by,
    mission_id: row.mission_id,
    target: parsedJson(row.target_json),
    auto_heal: Number(row.auto_heal) === 1,
    heal_session_id: row.wake_target_session_id,
    notify: parsedJson(row.notify_channels_json) ?? [],
    poll_interval_ms: Number(row.poll_interval_ms),
    created_at: iso(row.created_at),
    expires_at: iso(row.expires_at),
    last_checked_at: iso(row.last_checked_at),
    next_check_at: status === "active" ? iso(row.last_checked_at == null ? now : Number(row.last_checked_at) + Number(row.poll_interval_ms)) : null,
    last_state_summary: row.last_state_summary == null ? null : plain(row.last_state_summary, 200),
    trigger_reason: row.trigger_reason == null ? null : plain(row.trigger_reason, 300),
    triggered_at: iso(row.triggered_at),
  };
}

function table(rows: string[][]): string[] {
  const widths = rows[0].map((_, i) => Math.max(...rows.map((row) => row[i].length)));
  return rows.map((row) => row.map((cell, i) => (i === row.length - 1 ? cell : cell.padEnd(widths[i]))).join("  ").trimEnd());
}

function listCommand(r: Run, args: readonly string[]): number {
  const p = parseOptions(args, { flags: ["all", "json"] }, usage);
  if (p.pos.length) usage(`align watch list takes only --all and --json (got ${plain(p.pos[0], 40)}).`);
  const all = p.flags.has("all");
  const db = r.readLedger();
  let rows: WatchRow[] = [];
  if (db) {
    try {
      rows = listWatches(db, all ? { limit: LIST_LIMIT } : { status: ["active"], limit: LIST_LIMIT });
    } catch (err) {
      // A ledger from before watches has none.
      if (!/no such table/i.test(String((err as Error)?.message))) throw err;
    }
  }
  if (!all) rows = rows.filter((row) => statusOf(row, r.now) === "active");
  if (p.flags.has("json")) {
    r.out(JSON.stringify(rows.map((row) => jsonRow(row, r.now)), null, 2));
    return 0;
  }
  if (!rows.length) {
    r.out(all ? "No watches." : "No active watches. align watch list --all shows the ones that ended.");
    return 0;
  }
  const cells = rows.map((row) => {
    const status = statusOf(row, r.now);
    const last = row.last_checked_at == null ? "never" : `${span(r.now - Number(row.last_checked_at))} ago`;
    const due = row.last_checked_at == null ? 0 : Number(row.last_checked_at) + Number(row.poll_interval_ms) - r.now;
    const next = status !== "active" ? "-" : due <= 0 ? "now" : `in ${span(due)}`;
    return [row.watch_id, row.kind, plain(row.label, 60), status, last, next, CREATOR_WORDS[row.created_by] ?? plain(row.created_by, 20)];
  });
  for (const line of table([["ID", "KIND", "LABEL", "STATUS", "LAST CHECK", "NEXT CHECK", "SET BY"], ...cells])) r.out(line);
  return 0;
}

// ---- cancel -----------------------------------------------------------------------------------------------------------

/** Printed (exit 1) when the watch changed while the person was asked: the approval named the row as it was. */
export const CANCEL_CHANGED_TEXT = "That watch changed while you were asked, so nothing was cancelled. Run the command again.";

/** The row as it is now, or null; a ledger from before watches reads as no row. */
function readWatch(db: Db, id: string): WatchRow | null {
  try {
    return (db.prepare("SELECT * FROM watches WHERE watch_id = ?").get(id) as unknown as WatchRow | undefined) ?? null;
  } catch (err) {
    if (/no such table/i.test(String((err as Error)?.message))) return null;
    throw err;
  }
}

/**
 * A person cancels a watch a person set, or one Align keeps on a cloud VM or a notebook (D46): the terminal check is
 * not enough, so the person's signed approval is asked for (confirmCli, which refuses a shell that is not a terminal
 * and Windows first), for this row as it is. The approval is bound and the row cancelled in one transaction, and only
 * while the row is still the one the person was shown. Refused: nothing changes.
 */
async function cancelWithKey(r: Run, db: Db, row: WatchRow, softwareKey: boolean): Promise<{ row: WatchRow; before: string }> {
  const port = r.deps.approvalPort ?? v3ApprovalPort(r.env, { allowSoftwareKey: softwareKey, platform: r.platform, ...(r.deps.now ? { now: r.deps.now } : {}) });
  const asked = watchCancelSha256(row);
  const ownVerifier = r.deps.verifier ? null : v3ProofVerifier(r.home, r.deps.now ? { now: r.deps.now } : {});
  try {
    const proof = await confirmCli(r.env, port, db, r.deps.verifier ?? ownVerifier!, watchCancelRequest(row), r.now, r.deps.clock ?? Date.now);
    return tx(db, () => {
      const now = readWatch(db, row.watch_id);
      if (!now || watchCancelSha256(now) !== asked) throw new McStop(CANCEL_CHANGED_TEXT, 1);
      // It ended meanwhile (it fired, or reached its end time): nothing is loosened, and the approval is not spent.
      if (now.status !== "active") return { row: now, before: now.status };
      if (!bindConfirmation(db, proof, watchCancelBinding(row.watch_id), r.now)) throw new McStop("That approval was already used. Run the command again.", 1);
      return { row: cancelWatch(db, row.watch_id, "human_cli", r.now), before: "active" };
    });
  } finally {
    ownVerifier?.close();
  }
}

async function cancelCommand(r: Run, args: readonly string[]): Promise<number> {
  const p = parseOptions(args, { flags: ["allow-software-key"] }, usage);
  if (p.pos.length !== 1 || !WATCH_ID.test(p.pos[0])) usage("align watch cancel takes one watch id (wt_ and 16 more characters); align watch list shows them.");
  const id = p.pos[0];
  const by = r.creator();
  const db = r.ledger(false);
  if (!db) throw new McStop(`No watch ${id}.`, 1);
  let before: string | null = null;
  let row: WatchRow;
  try {
    const current = readWatch(db, id);
    if (!current) throw new McStop(`No watch ${id}.`, 1);
    if (by === "human_cli" && cancelNeedsKey(current, r.now)) {
      ({ row, before } = await cancelWithKey(r, db, current, p.flags.has("allow-software-key")));
    } else {
      before = current.status;
      row = cancelWatch(db, id, by, r.now);
    }
  } catch (err) {
    if (err instanceof WatchError) {
      // Cancelling a watch a person set removes their oversight, so it takes a person: the person-only text.
      // The same holds for a watch Align keeps on a paid machine.
      if (err.code === "not_allowed" && by === "agent_cli") requirePersonFor(err.message === CANCEL_LEASE_PERSON_ONLY ? CANCEL_LEASE_WATCH : CANCEL_PERSON_WATCH, r.env, false);
      throw new McStop(plain(err.message, 300), 1);
    }
    if (/no such table/i.test(String((err as Error)?.message))) throw new McStop(`No watch ${id}.`, 1);
    throw err;
  }
  if (before !== "active") r.out(`That watch already ended (${plain(row.status, 20)}): ${plain(row.label)} (${row.watch_id}).`);
  else r.out(`Cancelled: ${plain(row.label)} (${row.watch_id}).`);
  return 0;
}

/**
 * Run `align watch <argv>`. Returns 0 on success, 1 for a refusal (a limit, a path an agent may not watch, an unknown
 * session or watch, no GitHub CLI and no --repo, a person's watch cancelled from an agent's shell), 2 for a usage
 * error, which also prints the usage text.
 */
export async function watchCommand(argv: readonly string[], env: NodeJS.ProcessEnv, deps: WatchCliDeps = {}): Promise<number> {
  const r = new Run(env, deps);
  try {
    const [sub, ...rest] = argv;
    if (sub === "help" || argv.some((a) => a === "--help" || a === "-h")) {
      (deps.out ?? ((t: string) => void process.stdout.write(t)))(WATCH_USAGE);
      return 0;
    }
    if (sub === undefined) usage("Name a watch command: add, list or cancel.");
    if (sub === "add") return await addCommand(r, rest);
    if (sub === "list") return listCommand(r, rest);
    if (sub === "cancel") return await cancelCommand(r, rest);
    // align watch --pr 12 --auto-heal: the options alone are an add.
    if (sub.startsWith("-") && sub !== "-") return await addCommand(r, argv);
    usage(`Unknown watch command: ${plain(sub, 40)}.`);
  } catch (err) {
    if (!(err instanceof McStop)) throw err;
    r.err(`align: ${err.message}${err.hint ? ` ${err.hint}` : ""}\n${err.code === 2 ? `\n${WATCH_USAGE}` : ""}`);
    return err.code;
  } finally {
    r.close();
  }
}
