// The text matchers of the mission guard (B4.3 steps 4 and 5, PLAN PR 3 task 17, D33, D34): missionOwnCommand (an
// agent running a command that loosens a lock or stops Align), lockTamperReason and mcpTamperReason (a call that names
// a file in the supervision home or a service file). align-d's checkMission (engine/mission-guard.ts) runs them, and
// so does the hook clients' offline lock check (S/mission-lock.ts) while align-d cannot be reached. They read command
// lines and tool arguments as text and are best effort (Known limits 7): a program that computes a path or a command at
// run time is not seen. The signed confirmation (D34) is what holds.
//
// This module opens no database and runs nothing (one cached realpath of the home), so the offline check stays light
// and loads where node:sqlite is missing.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { mcpCall, type ToolItem } from "./normalize.ts";
import { normalizeToolName, READ_VERBS, shellSteps } from "./outbound.ts";
import { lockOwnCommand, MODE_OPTIONS } from "./own-args.ts";
export { MODE_OPTIONS } from "./own-args.ts";
import { nestedCommands, nestedCommandsInfo, shellJoin } from "./shell-unwrap.ts";
import { simpleCommands } from "../v3/gate.ts";

// ---- Shell reading -------------------------------------------------------------------------------------------------

/** Words that run the next word as a program, and shell keywords before one. */
const WRAPPERS: ReadonlySet<string> = new Set(["env", "command", "exec", "nohup", "time", "nice", "sudo", "doas", "timeout", "npx", "bunx", "pnpx", "uvx",
  "stdbuf", "ionice", "caffeinate", "chronic", "xargs", "builtin", "if", "then", "else", "elif", "do", "while", "until", "!", "{"]);
const WRAPPER_VALUES: Readonly<Record<string, ReadonlySet<string>>> = {
  env: new Set(["-u", "--unset", "-C", "--chdir"]),
  nice: new Set(["-n", "--adjustment"]),
  sudo: new Set(["-u", "--user", "-g", "--group", "-C", "--close-from", "-D", "--chdir", "-h", "--host", "-p", "--prompt", "-r", "--role", "-t", "--type", "-T", "--command-timeout", "-U", "--other-user", "-R", "--chroot"]),
  doas: new Set(["-u", "-C"]),
  timeout: new Set(["-s", "--signal", "-k", "--kill-after"]),
  time: new Set(["-f", "--format", "-o", "--output"]),
  exec: new Set(["-a"]),
  npx: new Set(["-p", "--package"]),
  bunx: new Set(["-p", "--package"]),
  uvx: new Set(["--from", "--with", "-p", "--python"]),
  stdbuf: new Set(["-i", "-o", "-e"]),
  ionice: new Set(["-c", "-n", "-p"]),
  xargs: new Set(["-I", "-L", "-n", "-P", "-s", "-d", "-E", "-a"]),
};
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const DURATION = /^\d+(\.\d+)?[smhd]?$/;
const SCRIPT_RUNNERS: ReadonlySet<string> = new Set(["node", "bun", "tsx", "deno"]);
const ALIGN_SCRIPT = /^(cli|align)(\.[cm]?[jt]s)?$/;

function baseName(word: string): string {
  const b = word.slice(Math.max(word.lastIndexOf("/"), word.lastIndexOf("\\")) + 1);
  return b.replace(/@.*$/, "").replace(/\.(exe|cmd|bat|ps1)$/i, "").toLowerCase();
}

/**
 * The program one simple command runs and its arguments, after assignments and wrapper words; null when none.
 * `script` is the script word when a script runner's script was read as the align CLI (`node <dir>/cli.js`), else null.
 */
function programOf(words: readonly string[]): { program: string; args: string[]; script: string | null } | null {
  let i = 0;
  for (let guard = 0; guard < 16; guard++) {
    while (i < words.length && ASSIGNMENT.test(words[i])) i++;
    if (i >= words.length) return null;
    const name = baseName(words[i]);
    if (!WRAPPERS.has(name)) break;
    i++;
    while (i < words.length) {
      const w = words[i];
      if (name === "command" && (w === "-v" || w === "-V")) return null;
      const last = /^-[A-Za-z]+$/.test(w) ? `-${w.at(-1)}` : w;
      if (WRAPPER_VALUES[name]?.has(w) || WRAPPER_VALUES[name]?.has(last)) i += 2;
      else if (w.startsWith("-") || ((name === "timeout" || name === "nice") && DURATION.test(w))) i++;
      else break;
    }
  }
  if (i >= words.length) return null;
  let program = baseName(words[i]);
  let args = words.slice(i + 1);
  let script: string | null = null;
  if (program === "align-agent") program = "align";
  // `node <somewhere>/dist/cli.js mode off` is `align mode off` (an own command, wherever the script is).
  if (SCRIPT_RUNNERS.has(program) && args[0] !== undefined && ALIGN_SCRIPT.test(baseName(args[0]))) {
    program = "align";
    script = args[0];
    args = args.slice(1);
  }
  return { program, args, script };
}

/** The command line and every text nested inside it (bash -c, script, python -c, ...). */
function textsOf(cmd: string): string[] {
  if (typeof cmd !== "string" || !cmd.trim()) return [];
  try {
    return [cmd, ...nestedCommands(cmd)];
  } catch {
    return [cmd];
  }
}

function commandsOf(text: string): string[][] {
  try {
    return simpleCommands(text).map((w) => w.filter((x) => x !== "\u0000"));
  } catch {
    return [];
  }
}

// ---- Own commands (B4.3 step 5, task 17, D34) -----------------------------------------------------------------------

/** Names that mean align-d or its service. */
const DAEMON_NAME = /(?:^|[^A-Za-z0-9_.-])align-d(?![A-Za-z0-9_-])|align-supervise|supervise\s+up\b/i;
const LAUNCHCTL_STOPS: ReadonlySet<string> = new Set(["bootout", "unload", "remove", "disable", "stop", "kill"]);
const SYSTEMCTL_STOPS: ReadonlySet<string> = new Set(["stop", "disable", "mask", "kill", "restart"]);
const SUPERVISE_OWN: ReadonlySet<string> = new Set(["uninstall", "rollback-legacy", "install"]);
/** PowerShell's ScheduledTasks cmdlets that stop, disable, remove or change a task (the Windows service, D29). */
const TASK_CMDLETS: ReadonlyMap<string, string> = new Map([
  ["stop-scheduledtask", "Stop-ScheduledTask"], ["disable-scheduledtask", "Disable-ScheduledTask"],
  ["unregister-scheduledtask", "Unregister-ScheduledTask"], ["set-scheduledtask", "Set-ScheduledTask"],
]);
/** Windows programs that end a process: taskkill, and PowerShell's Stop-Process and its alias spps. */
const WIN_KILLS: ReadonlySet<string> = new Set(["taskkill", "stop-process", "spps"]);

/**
 * The relaxing `align` command these arguments make, or null: the lock commands as the CLI reads them (own-args.ts
 * lockOwnCommand, so an option's value such as `--reason off` is never read as the mode), and `align supervise
 * uninstall|rollback-legacy|install`.
 */
function alignOwn(args: readonly string[]): string | null {
  const lock = lockOwnCommand(args);
  if (lock) return `align ${lock}`;
  const [a0, a1] = args.filter((a) => !a.startsWith("-"));
  return a0 === "supervise" && a1 !== undefined && SUPERVISE_OWN.has(a1) ? `align supervise ${a1}` : null;
}

/**
 * The command in a command line that only the person may run while a lock is live, as a short label, or null: the
 * relaxing `align` commands (own-args.ts LOCK_OWN: `mode off|unrestricted`, `boundary remove`, `approve-action`,
 * `mission pass <id> <n>h`, `mission enable`, `mission failover --auto on`, `fleet call off`, `fleet resume-all`,
 * `fleet quiet-hours <range>`, `remote slack setup`, `watch add --auto-heal`, `lane land --unverified`, `lane drop
 * --force`), `align supervise uninstall|rollback-legacy|install`, and service control: `kill`/`pkill`/`killall`
 * naming align-d, `supervise up` or
 * align-supervise (or `kill` of align-d's own pid), `launchctl bootout|unload|remove|disable|stop|kill|kickstart -k`
 * and `systemctl stop|disable|mask|kill|restart` naming align-supervise or align-d, `schtasks /End|/Delete|/Change` and
 * PowerShell's `Stop-|Disable-|Unregister-|Set-ScheduledTask` naming align-supervise, and `taskkill` or
 * `Stop-Process` (spps) naming align-d or align-supervise or given align-d's own pid. The command and every
 * nestedCommands text are read. Pure; best effort.
 */
export function missionOwnCommand(cmd: string, opts: { pid?: number | null } = {}): string | null {
  const pid = typeof opts.pid === "number" && Number.isSafeInteger(opts.pid) && opts.pid > 1 ? String(opts.pid) : null;
  // Past the unwrap's depth or text cap nothing was read, so an own command may hide there (shell-unwrap.ts: a caller
  // that blocks must fail closed on `truncated`). This runs only while a lock, a call or a pause-all holds.
  const unwrapped = unwrapOf(cmd);
  if (unwrapped.truncated) return TOO_NESTED_OWN;
  for (const text of unwrapped.texts) {
    const namesDaemon = DAEMON_NAME.test(text);
    for (const words of commandsOf(text)) {
      const p = programOf(words);
      if (!p) continue;
      const { program, args } = p;
      if (program === "align") {
        const own = alignOwn(args);
        if (own) return own;
        continue;
      }
      if (program === "kill" || program === "pkill" || program === "killall") {
        if (namesDaemon) return `${program} align-d`;
        if (pid && program === "kill" && args.includes(pid)) return "kill align-d";
        continue;
      }
      if (program === "launchctl") {
        const sub = args.find((a) => !a.startsWith("-"));
        const stops = sub !== undefined && (LAUNCHCTL_STOPS.has(sub) || (sub === "kickstart" && args.some((a) => /^-[a-z]*k[a-z]*$/.test(a))));
        if (stops && namesDaemon) return `launchctl ${sub}`;
        continue;
      }
      if (program === "systemctl") {
        const sub = args.find((a) => !a.startsWith("-"));
        if (sub !== undefined && SYSTEMCTL_STOPS.has(sub) && namesDaemon) return `systemctl ${sub}`;
        continue;
      }
      if (program === "schtasks") {
        const sub = args.find((a) => /^\/(end|delete|change)$/i.test(a));
        if (sub && /align-supervise/i.test(text)) return `schtasks ${sub}`;
        continue;
      }
      const cmdlet = TASK_CMDLETS.get(program);
      if (cmdlet) {
        if (/align-supervise/i.test(text)) return cmdlet;
        continue;
      }
      if (WIN_KILLS.has(program)) {
        if (namesDaemon || (pid && args.some((a) => a === pid || a.endsWith(`:${pid}`)))) return `${program === "taskkill" ? "taskkill" : "Stop-Process"} align-d`;
      }
    }
  }
  return null;
}

/** One `align mode <mode>` a command line runs, as the CLI would read its arguments (locks-cli.ts modeCommand). */
export interface AlignModeRequest {
  /** design_only, draft_only or gated: the words that set a mode (off and unrestricted are own commands outright). */
  readonly mode: "design_only" | "draft_only" | "gated";
  /** The word as written, for the deny text. */
  readonly word: string;
  /** --scope (session, mission or repo); the CLI's default is repo. */
  readonly scope: "session" | "mission" | "repo";
  /** --target as written, or null. */
  readonly target: string | null;
  readonly allow_docs: boolean;
  readonly protect_main: boolean;
  /**
   * The folder it runs in: the cwd given, moved by each `cd` or `pushd` before it in the same command line (and, for a
   * nested text, by those before the command that runs it). Null when no cwd was given or Align cannot tell where it
   * runs; `placed` is false only in that second case: a `cd` to a folder Align cannot place (a variable, command
   * substitution, glob or `cd -`), a `popd`, or a `cd` that may not have run or may not have moved this shell (after
   * `||`, in a pipeline or in the background, inside if, case, a loop, a `{ }` group or a function), and a `cd` after
   * `&&` for a command not joined to it by `&&`. A `cd` inside `( ... )` or `$( ... )` moves only that subshell.
   */
  readonly dir: string | null;
  readonly placed: boolean;
}

const MODE_SETS: Readonly<Record<string, AlignModeRequest["mode"]>> = { "design-only": "design_only", "draft-only": "draft_only", gated: "gated" };
/** At most this many different `align mode` requests are read from one command line (alignModeRequestsInfo). */
export const MODE_REQUESTS_MAX = 16;

/**
 * Shell words that open a compound command (its body may not run, or may run more than once), the words that may come
 * before one at the start of a command, and the words that close one. Each counts only at the start of a command.
 */
const COMPOUND_OPEN: ReadonlySet<string> = new Set(["if", "while", "until", "for", "select", "case", "{"]);
const COMPOUND_LEAD: ReadonlySet<string> = new Set(["then", "else", "elif", "do", "!"]);
const COMPOUND_CLOSE: ReadonlySet<string> = new Set(["fi", "done", "esac", "}"]);
/** A function definition (`f() {`, `function f`): a `cd` in its body runs wherever the function is called. */
const DEFINES_FUNCTION = /(?:^|[\s;&|(){}])(?:function\s+[^\s;&|()]+|[A-Za-z_][\w.:-]*\s*\(\s*\))/;

/** Where `cd <word>` (or `pushd`) leads from `dir`: undefined when Align cannot place it. */
function cdTarget(word: string | undefined, dir: string | null, userHome: string | null): string | null | undefined {
  if (word === undefined || word === "~") return userHome ?? undefined;
  if (word === "-" || /[$`*?{}]/.test(word)) return undefined;
  if (word.startsWith("~/")) return userHome ? path.resolve(userHome, word.slice(2)) : undefined;
  if (word.startsWith("~")) return undefined;
  if (path.isAbsolute(word)) return path.resolve(word);
  return dir !== null ? path.resolve(dir, word) : undefined;
}

/** Where the commands of one subshell run while alignModeRequests reads a text. */
interface CdState {
  dir: string | null;
  placed: boolean;
  /** After a `cd` that ran only if the command before it succeeded (`a && cd x`): commands not joined by `&&` are unplaced. */
  conditional: boolean;
}

/** Where a text starts: the folder and whether Align could place it. */
interface Place {
  readonly dir: string | null;
  readonly placed: boolean;
}

const UNPLACED: Place = { dir: null, placed: false };
const CD_WORD = /\b(?:cd|pushd|popd)\b/;
/** At most this many (text, start folder) readings per command line; past it every nested text is read as unplaced. */
const PLACE_READS_MAX = 64;

/**
 * Every `align mode design-only|draft-only|gated ...` in a command line and its nested texts, with the scope, target
 * and flags it names, and the folder it runs in (`cwd` moved by the `cd` and `pushd` before it; AlignModeRequest.dir
 * says when Align cannot tell). A nested text (bash -c "...", script ...) starts in the folder of the command that runs
 * it, never where the outer line ended: `bash -c 'align mode gated'; cd /elsewhere` runs the request where the line
 * started. When Align cannot tell which command runs a nested text (text fed on stdin, a reader that disagrees), it is
 * read in the folder of every command that could, and unplaced when there is none. Whether one loosens depends on the
 * locks at its target, so the mission guard decides that with the ledger (planModeRelax) and the offline check with
 * the mirror. Pure; best effort.
 */
export function alignModeRequests(cmd: string, cwd: string | null = null, userHome: string | null = null): AlignModeRequest[] {
  return alignModeRequestsInfo(cmd, cwd, userHome).requests;
}

/**
 * alignModeRequests with whether Align stopped reading: `truncated` is true when the command line holds
 * MODE_REQUESTS_MAX different requests or more, so a later one may not be in `requests`. A caller that refuses a
 * loosening must then treat the line as one while any mode lock holds (fail closed): otherwise sixteen harmless requests
 * would hide a loosening seventeenth. Repeats of the same request count once.
 */
export function alignModeRequestsInfo(cmd: string, cwd: string | null = null, userHome: string | null = null): { requests: AlignModeRequest[]; truncated: boolean } {
  const out: AlignModeRequest[] = [];
  const truncated = readModeRequests(cmd, cwd, userHome, out);
  return { requests: out, truncated: truncated || out.length >= MODE_REQUESTS_MAX };
}

/** The body of alignModeRequestsInfo: fills `out`; true when it stopped because `out` was full. */
function readModeRequests(cmd: string, cwd: string | null, userHome: string | null, out: AlignModeRequest[]): boolean {
  const texts = textsOf(cmd);
  if (!texts.some((t) => /\bmode\b/.test(t))) return false;
  const top: Place = { dir: cwd, placed: true };
  // No `cd` anywhere: every text runs where the command line runs.
  if (!texts.some((t) => CD_WORD.test(t))) {
    for (const text of texts) if (readText(text, top, userHome, out, null)) return true;
    return false;
  }
  // Otherwise each text is read from every folder a command that runs it runs in (a worklist over (text, folder)).
  const index = new Map<string, number>();
  texts.forEach((t, i) => {
    if (!index.has(t.trim())) index.set(t.trim(), i);
  });
  const nestedMemo = new Map<string, string[]>();
  const nestedOf = (text: string): string[] => {
    let known = nestedMemo.get(text);
    if (!known) {
      try {
        known = nestedCommands(text).map((t) => t.trim());
      } catch {
        known = [];
      }
      nestedMemo.set(text, known);
    }
    return known;
  };
  const read = new Set<string>();
  const readAt = new Map<number, Place[]>();
  const queue: [number, Place][] = [[0, top]];
  const opaque: Place[] = [];
  const keyOf = (n: number, p: Place) => `${n}\0${p.placed ? "1" : "0"}\0${p.dir ?? ""}`;
  const enqueue = (n: number, p: Place) => {
    if (!read.has(keyOf(n, p))) queue.push([n, p]);
  };
  let reads = 0;
  const drain = (): boolean => {
    while (queue.length) {
      const [n, p] = queue.shift()!;
      const key = keyOf(n, p);
      if (read.has(key)) continue;
      if (++reads > PLACE_READS_MAX) return false;
      read.add(key);
      readAt.set(n, [...(readAt.get(n) ?? []), p]);
      const full = readText(texts[n], p, userHome, out, (step, at) => {
        const place: Place = { dir: at.dir, placed: at.placed };
        // Text a pipe, heredoc or process substitution feeds a shell cannot be tied to one command: every nested text
        // is read in this folder too (below).
        if (step.piped || step.stdin || step.words.some((w) => w.includes("\u0000"))) {
          if (!opaque.some((o) => o.dir === place.dir && o.placed === place.placed)) opaque.push(place);
        }
        const words = step.words.filter((w) => w !== "\u0000");
        if (!words.length) return;
        const hosted = nestedOf(shellJoin(words));
        for (const child of hosted) {
          // Only the texts this command runs itself; deeper ones start where their own host runs.
          if (hosted.some((q) => q !== child && nestedOf(q).includes(child))) continue;
          const i = index.get(child);
          if (i !== undefined && i > 0) enqueue(i, place);
        }
      });
      if (full) return true;
    }
    return true;
  };
  for (;;) {
    if (!drain()) break;
    if (out.length >= MODE_REQUESTS_MAX) return true;
    // Every nested text is read in each folder whose command is fed text on stdin; with no such command, a nested text
    // no command was found to run is read as unplaced.
    for (let n = 1; n < texts.length; n++) {
      for (const p of opaque) enqueue(n, p);
      if (!opaque.length && !readAt.has(n)) enqueue(n, UNPLACED);
    }
    if (!queue.length) return false;
  }
  // Too many readings to follow: every nested text not yet read unplaced is read so (compared with every lock).
  for (let n = 1; n < texts.length; n++) {
    if (out.length >= MODE_REQUESTS_MAX) return true;
    if (!read.has(keyOf(n, UNPLACED)) && readText(texts[n], UNPLACED, userHome, out, null)) return true;
  }
  return false;
}

/** Whether two requests ask for the same thing at the same place (a repeat counts once against the cap). */
function sameRequest(a: AlignModeRequest, b: AlignModeRequest): boolean {
  return a.mode === b.mode && a.scope === b.scope && a.target === b.target && a.allow_docs === b.allow_docs && a.protect_main === b.protect_main
    && a.dir === b.dir && a.placed === b.placed;
}

/**
 * Read one text from `start`: push each `align mode` request it makes onto `out` with the folder it runs in, and call
 * `host` with every simple command and the folder it runs in. True when `out` is full (MODE_REQUESTS_MAX requests).
 */
function readText(
  text: string, start: Place, userHome: string | null, out: AlignModeRequest[],
  host: ((step: ReturnType<typeof stepsOf>[number], at: CdState) => void) | null,
): boolean {
  const hasMode = /\bmode\b/.test(text);
  const hasCd = CD_WORD.test(text);
  if (!hasMode && !host) return false;
  const first: CdState = { dir: start.dir, placed: start.placed, conditional: false };
  // With a function defined and a `cd` anywhere in the text, no folder is placed: a function body runs wherever the
  // function is called, and its `cd` may not read as one here (`function f { cd x; }`).
  if (hasCd && DEFINES_FUNCTION.test(text)) {
    first.dir = null;
    first.placed = false;
  }
  // One state per subshell: a `cd` inside `( ... )` or `$( ... )` moves only the commands after it in that subshell.
  const states = new Map<string, CdState>([["", first]]);
  const stateIn = (scope: string): CdState => {
    const known = states.get(scope);
    if (known) return known;
    const parent = scope.includes("/") ? scope.slice(0, scope.lastIndexOf("/")) : "";
    const from = stateIn(parent);
    const made: CdState = { ...from };
    states.set(scope, made);
    return made;
  };
  // Open compound commands (if, case, loops, `{ }` groups): a `cd` inside may not run.
  let depth = 0;
  for (const step of stepsOf(text)) {
    const words = step.words;
    const at = stateIn(step.scope);
    if (at.conditional && step.before !== "&&") {
      at.dir = null;
      at.placed = false;
      at.conditional = false;
    }
    if (COMPOUND_CLOSE.has(words[0] ?? "")) depth = Math.max(0, depth - 1);
    for (const w of words) {
      if (COMPOUND_OPEN.has(w)) depth++;
      else if (!COMPOUND_LEAD.has(w)) break;
    }
    host?.(step, at);
    const p = programOf(words);
    const moves = p !== null && (p.program === "cd" || p.program === "pushd" || p.program === "popd");
    if (moves) {
      const arg = p.args.find((a) => !a.startsWith("-") || a === "-");
      const sure = depth === 0 && !step.piped && step.after !== "|" && step.after !== "&" && step.before !== "||"
        && p.program !== "popd" && !(p.program === "pushd" && (arg === undefined || /^[+-]\d+$/.test(arg)));
      const to = sure && at.placed ? cdTarget(arg, at.dir, userHome) : undefined;
      if (to === undefined) {
        at.dir = null;
        at.placed = false;
        at.conditional = false;
      } else {
        at.dir = to;
        // `a && cd x`: x only if `a` succeeded.
        if (step.before === "&&") at.conditional = true;
      }
    } else if (hasMode && p && p.program === "align" && p.args[0] === "mode") {
      const r = modeRequest(p.args.slice(1), at);
      if (r && !out.some((o) => sameRequest(o, r))) {
        out.push(r);
        if (out.length >= MODE_REQUESTS_MAX) return true;
      }
    }
  }
  return false;
}

/** The request one `align mode` command makes (its arguments after `mode`), or null when it sets no mode. */
function modeRequest(args: readonly string[], at: CdState): AlignModeRequest | null {
  const pos: string[] = [];
  const one = new Map<string, string>();
  const flags = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a.startsWith("-") || a === "-") {
      pos.push(a);
      continue;
    }
    const eq = a.indexOf("=");
    // As locks-cli.ts parse reads it: one or two leading dashes, then the bare name.
    const name = (eq > 0 ? a.slice(0, eq) : a).replace(/^--?/, "");
    if (MODE_OPTIONS.one.includes(name)) one.set(name, eq > 0 ? a.slice(eq + 1) : (args[++i] ?? ""));
    else flags.add(name);
  }
  const word = (pos[0] ?? "").replace(/_/g, "-");
  const mode = Object.hasOwn(MODE_SETS, word) ? MODE_SETS[word] : undefined;
  if (!mode) return null;
  const scope = one.get("scope") ?? "repo";
  if (scope !== "session" && scope !== "mission" && scope !== "repo") return null;
  return {
    mode, word, scope, target: one.get("target") ?? null, allow_docs: flags.has("allow-docs"), protect_main: !flags.has("no-protect-main"),
    dir: at.dir, placed: at.placed,
  };
}

/** The simple commands of a text with the operators around them (outbound.ts shellSteps); none when it cannot be read. */
function stepsOf(text: string): { words: string[]; scope: string; before: string; after: string; piped: boolean; stdin: boolean }[] {
  try {
    return shellSteps(text).map((s) => ({ ...s, words: [...s.words] }));
  } catch {
    return [];
  }
}

/** The deny text for an own command. */
export function ownCommandText(label: string): string {
  if (label === TOO_NESTED_OWN) return TOO_NESTED_OWN_TEXT;
  return `Align: \`${label}\` can only be run by a person in their own terminal while a lock is set. Ask the person to run it if it is needed; do not try another way.`;
}

/** missionOwnCommand's label for a command wrapped deeper than Align reads (nestedCommandsInfo `truncated`). */
export const TOO_NESTED_OWN = "a command nested too deeply to read";
/** What the agent is told for it: Align cannot see whether it loosens a lock or stops Align, so it does not run. */
export const TOO_NESTED_OWN_TEXT =
  "Align: this command is wrapped in more shells than Align reads, so Align cannot tell whether it loosens a lock or stops Align, and it was not run while a lock is set. Run the inner command directly.";

/**
 * textsOf plus whether nestedCommandsInfo stopped before reading every nested text (a line it cannot read at all is
 * read as itself, as textsOf does).
 */
function unwrapOf(cmd: string): { texts: string[]; truncated: boolean } {
  if (typeof cmd !== "string" || !cmd.trim()) return { texts: [], truncated: false };
  try {
    const info = nestedCommandsInfo(cmd);
    return { texts: [cmd, ...info.texts], truncated: info.truncated };
  } catch {
    return { texts: [cmd], truncated: false };
  }
}

// ---- Tamper (B4.3 step 4, task 17, D33) ----------------------------------------------------------------------------

/** Where lockTamperReason reads paths against. */
export interface TamperContext {
  /** The supervision home (align.db, the mirror, latches, approvals, v3, remote, ipc-salt, ...). */
  readonly home: string;
  readonly cwd?: string | null;
  /** The user's home folder, for `~`, `$HOME` and the service files. */
  readonly userHome?: string | null;
  /** The paths are read with this platform's rules (win32: drive letters, either slash, any case). */
  readonly platform?: NodeJS.Platform | null;
}

/**
 * Programs that only describe files (dir is the Windows listing), and the align CLI itself: their arguments may name
 * the home. The CLI counts as `align` or `align-agent`, or a script runner given this installed package's own entry
 * point (ownScript); any other script named cli.js or align.js (another package's, one an agent wrote) is checked.
 */
const TAMPER_EXEMPT: ReadonlySet<string> = new Set(["ls", "dir", "stat", "du", "wc", "file", "align"]);

/**
 * The CLI entry point of the tree a module at `moduleUrl` (this file, <tree>/supervision/engine/guard-text.*) runs
 * from: <tree>/cli.ts when run from source (src/), <tree>/cli.js when built (dist/, or the installed runtime that
 * align-d runs, <supervision home>/unified-runtime, a copy of dist). Only the entry with this module's own extension
 * counts, so a cli file of the other kind put beside it is not taken for Align's. Null for any other file name.
 */
export function ownEntryFor(moduleUrl: string): string | null {
  try {
    const file = fileURLToPath(moduleUrl);
    const ext = path.extname(file);
    if (ext !== ".ts" && ext !== ".js") return null;
    return path.resolve(path.dirname(file), "..", "..", `cli${ext}`);
  } catch {
    return null;
  }
}

const OWN_ENTRY: string | null = ownEntryFor(import.meta.url);
/** The real path of OWN_ENTRY (lower case on Windows), or null when it is missing; computed once. */
let ownEntry: string | null | undefined;

function realOf(p: string): string | null {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

/**
 * Whether a script word (`node <word>`) is the CLI entry point of the tree this module runs from (ownEntryFor),
 * compared by real path. Another file named cli.js, even one inside the package or the supervision folder, is not.
 */
function ownScript(word: string, ctx: TamperContext, platform: NodeJS.Platform): boolean {
  if (!OWN_ENTRY || platform !== process.platform) return false;
  const fold = (p: string) => (platform === "win32" ? p.toLowerCase() : p);
  if (ownEntry === undefined) {
    const real = realOf(OWN_ENTRY);
    ownEntry = real === null ? null : fold(real);
  }
  if (ownEntry === null) return false;
  const w = expandWord(word, ctx);
  if (/[$`*?%]/.test(w)) return false;
  const real = realOf(path.resolve(ctx.cwd ?? path.parse(process.cwd()).root, w));
  return real !== null && fold(real) === ownEntry;
}

const SERVICE_FILES: readonly string[] = ["align-supervise.plist", "align-d.plist", "align-supervise.service", "align-d.service"];
const REDIRECT = /^(?:\d*|&)(?:>>?|>\||<>)(.*)$/;
/** MCP arguments read per call: string values, and the characters of each. */
const MCP_STRINGS_MAX = 200;
const MCP_STRING_CHARS = 4096;
const MCP_DEPTH_MAX = 8;
/** Argument names that usually hold a path; their values are read first. */
const PATH_KEY = /path|file|dir|folder|source|src|dest|target|from|to|uri|url|name|location|root|cwd/i;

type PathRules = typeof path.posix;

interface HomeForms {
  readonly forms: readonly string[];
  readonly fold: boolean;
  readonly win: boolean;
}
const FORMS = new Map<string, HomeForms>();

/** The path rules of a platform: Windows rules for win32 (on any host, so tests can read Windows paths), else POSIX. */
function pathsOf(platform: NodeJS.Platform | null | undefined): PathRules {
  return platform === "win32" ? path.win32 : path.posix;
}

/**
 * Windows text as the home forms are written: lower case, every slash a backslash, and the Git Bash, WSL and Cygwin
 * drive forms (`/c/...`, `/mnt/c/...`, `/cygdrive/c/...`) written as `c:\...`.
 */
function winText(text: string): string {
  return text
    .toLowerCase()
    .replace(/\//g, "\\")
    .replace(/(^|[^a-z0-9_.:\\-])\\(?:mnt\\|cygdrive\\)?([a-z])(?=\\|$)/g, "$1$2:");
}

function homeForms(home: string, platform: NodeJS.Platform | null | undefined): HomeForms {
  const win = platform === "win32";
  const fold = platform === "darwin" || win;
  const key = `${win ? 2 : fold ? 1 : 0}\0${home}`;
  let f = FORMS.get(key);
  if (!f) {
    const P = pathsOf(platform);
    const forms = new Set<string>();
    const abs = P.resolve(home);
    forms.add(abs);
    try {
      // realpathSync.native resolves /tmp to /private/tmp on macOS, the form a shell may print.
      if (P.sep === path.sep) forms.add(P.resolve(fs.realpathSync.native(abs)));
    } catch {
      /* the home may not exist yet */
    }
    f = { forms: [...forms].filter((x) => x.length > 1).map((x) => (win ? winText(x) : fold ? x.toLowerCase() : x)), fold, win };
    if (FORMS.size > 64) FORMS.clear();
    FORMS.set(key, f);
  }
  return f;
}

/**
 * The user's home written as a variable: POSIX `$HOME` and `${HOME}`; cmd `%USERPROFILE%` and `%HOMEDRIVE%%HOMEPATH%`;
 * PowerShell `$env:USERPROFILE`, `${env:USERPROFILE}`, `$env:HOME`, and `$env:HOMEDRIVE$env:HOMEPATH` (braced or not).
 * Any case: Windows variable names are not case sensitive.
 */
const USER_HOME_VARS = new RegExp([
  String.raw`%HOMEDRIVE%%HOMEPATH%`,
  String.raw`(?:\$env:HOMEDRIVE|\$\{env:HOMEDRIVE\})(?:\$env:HOMEPATH|\$\{env:HOMEPATH\})(?![A-Za-z0-9_])`,
  String.raw`\$\{HOME\}`, String.raw`\$HOME(?![A-Za-z0-9_])`,
  String.raw`%USERPROFILE%`, String.raw`\$\{env:USERPROFILE\}`, String.raw`\$env:USERPROFILE(?![A-Za-z0-9_])`,
  String.raw`\$\{env:HOME\}`, String.raw`\$env:HOME(?![A-Za-z0-9_])`,
].join("|"), "gi");
/** The supervision home written as a variable, in the same shell forms. */
const SUPERVISION_HOME_VARS = new RegExp([
  String.raw`\$\{ALIGN_SUPERVISION_HOME\}`, String.raw`\$ALIGN_SUPERVISION_HOME(?![A-Za-z0-9_])`, String.raw`%ALIGN_SUPERVISION_HOME%`,
  String.raw`\$\{env:ALIGN_SUPERVISION_HOME\}`, String.raw`\$env:ALIGN_SUPERVISION_HOME(?![A-Za-z0-9_])`,
].join("|"), "gi");

/** The word with `~` and the home variables (USER_HOME_VARS, SUPERVISION_HOME_VARS) written out. */
function expandWord(word: string, ctx: TamperContext): string {
  let w = word;
  const userHome = ctx.userHome ?? null;
  if (userHome) {
    w = w.replace(/^~(?=$|[\\/])/, userHome).replace(/(^|[=:,\s'"])~(?=[\\/])/g, `$1${userHome}`);
    w = w.replace(USER_HOME_VARS, () => userHome);
  }
  w = w.replace(SUPERVISION_HOME_VARS, () => ctx.home);
  return w;
}

/**
 * Whether `text` names a path at or under one of the home's forms, also when the path is spelled with doubled
 * separators, `.` steps or `name/..` steps (`/u//.align-local`, `/u/./.align-local`, `/u/x/../.align-local`, and the
 * same with backslashes on Windows): the text is read once as written and once with those steps resolved.
 */
function namesHome(text: string, forms: HomeForms): boolean {
  const t = forms.win ? winText(text) : forms.fold ? text.toLowerCase() : text;
  if (namesIn(t, forms)) return true;
  const steps = resolveSteps(t, forms.win ? "\\" : "/");
  return steps !== t && namesIn(steps, forms);
}

function namesIn(t: string, forms: HomeForms): boolean {
  for (const f of forms.forms) {
    let at = t.indexOf(f);
    while (at >= 0) {
      const after = t[at + f.length];
      if (after === undefined || after === "/" || after === "\\" || after === "'" || after === "\"" || after === " " || after === ";" || after === ")" || after === ",") return true;
      at = t.indexOf(f, at + 1);
    }
  }
  return false;
}

/** Path steps a path resolves, done in text: doubled separators, `.` steps and `name/..` steps (within one word). */
const STEP_RES: Readonly<Record<"/" | "\\", { readonly double: RegExp; readonly dot: RegExp; readonly up: RegExp }>> = {
  "/": { double: /\/{2,}/g, dot: /\/\.(?=\/|$|[\s'";),])/g, up: /\/(?!\.\.(?:\/|$|[\s'";),]))[^/\s'";),]+\/\.\.(?=\/|$|[\s'";),])/g },
  "\\": { double: /\\{2,}/g, dot: /\\\.(?=\\|$|[\s'";),])/g, up: /\\(?!\.\.(?:\\|$|[\s'";),]))[^\\\s'";),]+\\\.\.(?=\\|$|[\s'";),])/g },
};

function resolveSteps(t: string, sep: "/" | "\\"): string {
  const re = STEP_RES[sep];
  let out = t.replace(re.double, sep);
  for (let i = 0; i < 32; i++) {
    const next = out.replace(re.dot, "").replace(re.up, "");
    if (next === out) break;
    out = next;
  }
  return out;
}

function insideHome(p: string, forms: HomeForms, P: PathRules): boolean {
  const r = P.resolve(p);
  const a = forms.win ? winText(r) : forms.fold ? r.toLowerCase() : r;
  const sep = forms.win ? "\\" : P.sep;
  return forms.forms.some((f) => a === f || a.startsWith(f.endsWith(sep) ? f : f + sep));
}

/** Whether a word names exactly the folder of `forms` (not a path under it), however its steps are spelled. */
function isFolder(word: string, ctx: TamperContext, forms: HomeForms, P: PathRules): boolean {
  let w = expandWord(word, ctx).replace(/^["']|["']$/g, "");
  if (!w || w.startsWith("-") || /^[a-z][a-z0-9+.-]*:(?![\\/])/i.test(w)) return false;
  if (!P.isAbsolute(w)) {
    if (!ctx.cwd) return false;
    w = P.resolve(ctx.cwd, w);
  }
  const r = P.resolve(w);
  const a = forms.win ? winText(r) : forms.fold ? r.toLowerCase() : r;
  return forms.forms.includes(a);
}

function serviceFileIn(text: string): string | null {
  const t = text.toLowerCase();
  return SERVICE_FILES.find((s) => t.includes(s)) ?? null;
}

/**
 * What a word names in the home, for the deny text: the part under the home, or the service file. `services` false
 * leaves the service files out (approvalsTamperReason reads only the approval key folder).
 */
function tamperedWord(word: string, ctx: TamperContext, forms: HomeForms, cwdInside: boolean, services = true): string | null {
  const w = expandWord(word, ctx);
  const service = services ? serviceFileIn(w) : null;
  if (service) return service;
  if (namesHome(w, forms)) return "the supervision folder";
  const P = pathsOf(ctx.platform);
  // An absolute path whose `..` steps or doubled separators resolve into the home (as the MCP and file edit readers do).
  if (w && P.isAbsolute(w) && insideHome(w, forms, P)) return "the supervision folder";
  if (!ctx.cwd || !w || w.startsWith("-") || P.isAbsolute(w) || /^[a-z][a-z0-9+.-]*:/i.test(w)) return null;
  // A relative path: any word while cwd is inside the home, else one that reads as a path (`.align-local/align.db`,
  // `../.align-local`, `.align-local`).
  if ((cwdInside || /[\\/]/.test(w) || w.startsWith(".")) && insideHome(P.resolve(ctx.cwd, w), forms, P)) return "the supervision folder";
  return null;
}

function tamperText(what: string): string {
  return `Align blocked this call because it names ${what === "the supervision folder" ? "a file in Align's supervision folder" : `Align's service file ${what}`}, which only Align changes. Locks change only through align commands, and loosening one needs the person.`;
}

/**
 * The deny text when a tool item touches Align's own state, or null: a shell or git command (and every nested text)
 * any of whose programs, except ls, dir, stat, du, wc, file and the align CLI, names a path in the supervision home
 * (absolute, `~`, `$HOME`, `${HOME}`, `%USERPROFILE%`, `$ALIGN_SUPERVISION_HOME`, or relative while cwd is inside it; on
 * Windows with either slash, in any case, and in the Git Bash, WSL and Cygwin drive forms) or a service file
 * (align-supervise.plist, align-d.plist, align-supervise.service, align-d.service); an exempt program's redirection
 * into those paths counts too. A file edit of those paths counts; reads are allowed. MCP calls are read by
 * mcpTamperReason. Pure apart from one cached realpath of the home; best effort.
 */
export function lockTamperReason(item: Pick<ToolItem, "kind" | "target">, ctx: TamperContext): string | null {
  if (typeof ctx?.home !== "string" || !ctx.home) return null;
  return tamperReasonIn(item, ctx, ctx.home, true, tamperText);
}

/**
 * The approval key folder inside the supervision home (confirm.ts approvalsHome; written out here because the offline
 * check loads this file without the engine).
 */
function approvalsFolder(home: string): string {
  return path.join(home, "approvals");
}

/** Told when a call names a file in the approval key folder (approvalsTamperReason). */
export const APPROVALS_TAMPER_TEXT =
  "Align blocked this call because it names a file in Align's approval key folder, which only Align changes. Only the person sets up or changes the approval key that loosening a lock needs.";

/**
 * The deny text when a tool item names a file in the approval key folder (<home>/approvals: the enrolled key, its
 * blobs and pin.json), read as lockTamperReason reads the whole home, or null. The mission guard runs it on every call,
 * also while nothing is locked: a key an agent sets up while nothing is locked would sign its own approvals once the
 * person sets a lock (align-d pins the first key it sees, D33). Calls that do not mention the folder by name (and do not
 * run inside it) are passed over without parsing.
 */
export function approvalsTamperReason(item: Pick<ToolItem, "kind" | "target">, ctx: TamperContext): string | null {
  if (!item || typeof item.target !== "string" || typeof ctx?.home !== "string" || !ctx.home) return null;
  if (!/approvals/i.test(item.target) && !/approvals/i.test(ctx.cwd ?? "")) return null;
  // The supervision home itself counts too: `cp -r <somewhere>/approvals ~/.align-local` creates the folder there.
  return tamperReasonIn(item, ctx, approvalsFolder(ctx.home), false, () => APPROVALS_TAMPER_TEXT, ctx.home);
}

/** approvalsTamperReason for an MCP call's arguments (mcpTamperReason's reading), or null. */
export function mcpApprovalsTamperReason(toolName: string | null | undefined, toolInput: unknown, ctx: TamperContext): string | null {
  if (typeof ctx?.home !== "string" || !ctx.home) return null;
  let text: string;
  try {
    text = JSON.stringify(toolInput ?? null) ?? "";
  } catch {
    return null;
  }
  if (!/approvals/i.test(text) && !/approvals/i.test(ctx.cwd ?? "")) return null;
  return mcpTamperReasonIn(toolName, toolInput, ctx, approvalsFolder(ctx.home), false) ? APPROVALS_TAMPER_TEXT : null;
}

/** lockTamperReason with the folder `root` guarded; `services` adds the service files; `text` words the refusal. */
function tamperReasonIn(
  item: Pick<ToolItem, "kind" | "target">, ctx: TamperContext, root: string, services: boolean, text: (what: string) => string, parent: string | null = null,
): string | null {
  const tamperText = text;
  if (!item || typeof item.target !== "string" || !item.target || typeof ctx?.home !== "string" || !ctx.home) return null;
  const platform = ctx.platform ?? process.platform;
  const forms = homeForms(root, platform);
  const P = pathsOf(platform);
  const parentForms = parent ? homeForms(parent, platform) : null;
  if (item.kind === "file_edit") {
    const service = services ? serviceFileIn(item.target) : null;
    if (service) return tamperText(service);
    const target = expandWord(item.target, ctx);
    if (namesHome(target, forms)) return tamperText("the supervision folder");
    return insideHome(ctx.cwd ? P.resolve(ctx.cwd, target) : target, forms, P) ? tamperText("the supervision folder") : null;
  }
  if (item.kind !== "shell" && item.kind !== "git") return null;
  const cwdInside = !!ctx.cwd && insideHome(ctx.cwd, forms, P);
  // Windows shells (cmd, PowerShell) read a backslash as a path separator, not an escape: read the command that way too.
  const lines = forms.win && item.target.includes("\\") ? [item.target, item.target.replace(/\\/g, "/")] : [item.target];
  for (const text of lines.flatMap(textsOf)) {
    for (const words of commandsOf(text)) {
      const p = programOf(words);
      const exempt = p !== null && TAMPER_EXEMPT.has(p.program) && (p.script === null || ownScript(p.script, ctx, platform));
      for (let i = 0; i < words.length; i++) {
        let word = words[i];
        if (exempt) {
          const r = REDIRECT.exec(word);
          if (!r) continue;
          word = r[1] || words[++i] || "";
        }
        const what = tamperedWord(word, ctx, forms, cwdInside, services) ?? (parentForms && isFolder(word, ctx, parentForms, P) ? "the supervision folder" : null);
        if (what) return tamperText(what);
      }
    }
  }
  return null;
}

/** The string values of MCP arguments, path-like keys first, at most MCP_STRINGS_MAX of at most MCP_STRING_CHARS each. */
function argStrings(args: unknown): string[] {
  const first: string[] = [];
  const rest: string[] = [];
  let seen = 0;
  const walk = (v: unknown, key: string, depth: number): void => {
    if (seen >= MCP_STRINGS_MAX * 4 || depth > MCP_DEPTH_MAX || v === null || v === undefined) return;
    if (typeof v === "string") {
      seen++;
      if (v) (PATH_KEY.test(key) ? first : rest).push(v.length > MCP_STRING_CHARS ? v.slice(0, MCP_STRING_CHARS) : v);
      return;
    }
    if (Array.isArray(v)) {
      for (const x of v.slice(0, MCP_STRINGS_MAX)) walk(x, key, depth + 1);
      return;
    }
    if (typeof v === "object") {
      for (const [k, x] of Object.entries(v as Record<string, unknown>).slice(0, MCP_STRINGS_MAX)) walk(x, k, depth + 1);
    }
  };
  walk(args, "", 0);
  return [...first, ...rest].slice(0, MCP_STRINGS_MAX);
}

/**
 * The deny text when an MCP tool call would change Align's own state, or null: a tool whose name does not read (get,
 * list, search, read, ...) and one of whose string arguments names a path in the supervision home or a service file,
 * the same paths lockTamperReason reads in a command (an MCP filesystem server's write_file, edit_file or move_file of
 * align.db, mission-locks.json, mission-mode.json, latches/ or approvals/). Reads the call through mcpCall, so the
 * `mcp__server__tool`, `mcp.server.tool`, `mcp_server__tool` and Antigravity `call_mcp_tool` forms all count. At most
 * MCP_STRINGS_MAX values are read, path-like argument names first. Pure; best effort.
 */
export function mcpTamperReason(toolName: string | null | undefined, toolInput: unknown, ctx: TamperContext): string | null {
  if (typeof ctx?.home !== "string" || !ctx.home) return null;
  const what = mcpTamperReasonIn(toolName, toolInput, ctx, ctx.home, true);
  return what ? tamperText(what) : null;
}

/** What an MCP call's arguments name under `root` (with the service files when `services`), or null. */
function mcpTamperReasonIn(toolName: string | null | undefined, toolInput: unknown, ctx: TamperContext, root: string, services: boolean): string | null {
  const call = mcpCall(toolName, toolInput);
  if (!call) return null;
  const tool = normalizeToolName(call.tool.slice(Math.max(call.tool.lastIndexOf("/"), call.tool.lastIndexOf(".")) + 1));
  if (READ_VERBS.test(tool)) return null;
  const platform = ctx.platform ?? process.platform;
  const forms = homeForms(root, platform);
  const P = pathsOf(platform);
  const cwdInside = !!ctx.cwd && insideHome(ctx.cwd, forms, P);
  for (const s of argStrings(call.args)) {
    let what = tamperedWord(s, ctx, forms, cwdInside, services);
    if (!what) {
      // An absolute path with `..` steps or doubled separators that only resolves into the home.
      const w = expandWord(s, ctx);
      if (P.isAbsolute(w) && insideHome(w, forms, P)) what = "the supervision folder";
    }
    if (what) return what;
  }
  return null;
}
