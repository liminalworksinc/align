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
import { landingPath, withLandingPaths } from "./landing-path.ts";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { mcpCall, type ToolItem } from "./normalize.ts";
import { normalizeToolName, READ_VERBS, shellSteps } from "./outbound.ts";
import { ALIGN_SCRIPT, lockOwnCommand, MODE_OPTIONS, PACKAGE_RUNNERS, packageRunnerAt, runnerScriptAt } from "./own-args.ts";
export { MODE_OPTIONS } from "./own-args.ts";
import { braceExpandInfo, dollarQuoteEnd, nestedCommands, nestedCommandsInfo, shellJoin, tooTangled } from "./shell-unwrap.ts";
import { PATH_MAX, redirectWords, scanHeredocs, shellLeadEnd } from "./commands.ts";
import { cpioExtracts } from "./tree-writers.ts";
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
export const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const DURATION = /^\d+(\.\d+)?[smhd]?$/;

function baseName(word: string): string {
  const b = word.slice(Math.max(word.lastIndexOf("/"), word.lastIndexOf("\\")) + 1);
  return b.replace(/@.*$/, "").replace(/\.(exe|cmd|bat|ps1)$/i, "").toLowerCase();
}

/** What programOf reads from one simple command. */
export interface ProgramRead {
  readonly program: string;
  readonly args: string[];
  /** The script word when a script runner's script was read as the align CLI (`node <dir>/cli.js`), else null. */
  readonly script: string | null;
  /** The index in the words of the program word (the runner, for a script runner). */
  readonly at: number;
  /** The index in the words of the first argument (`args[0]`): after the program word, or after the runner's script. */
  readonly argsAt: number;
  /**
   * True when the runner's script was found only by reading a word after an option Align does not know as that
   * option's value (`node --no-warnings /tmp/x.mjs cli.js`: node may run x.mjs, own-args.ts runnerScriptAt `strict`).
   */
  readonly loose: boolean;
}

/**
 * The program one simple command runs and its arguments, after assignments, redirections and wrapper words; null when
 * none (ProgramRead).
 */
export function programOf(words: readonly string[]): ProgramRead | null {
  let i = 0;
  for (let guard = 0; guard < 16; guard++) {
    // Assignments and redirections, in any order (`2>/dev/null align mode off`, `> out.txt FOO=1 align ...`, R3-48;
    // commands.ts redirectWords, as programSplit reads them).
    for (let lead = 0; lead < 64 && i < words.length; lead++) {
      const r = ASSIGNMENT.test(words[i]) ? 1 : redirectWords(words[i]);
      if (r === 0) break;
      i += r;
    }
    // Shell syntax in front of a command (commands.ts shellLeadEnd, as the mode and outbound readers read it): reserved
    // words, a `function NAME` header and `coproc [NAME]`, so `function f { align mode off; }` and `coproc align mode
    // off` name align.
    i = shellLeadEnd(words, i);
    if (i >= words.length) return null;
    const name = baseName(words[i]);
    // A package runner runs the program it names (`npm exec -- align`, `pnpm dlx align`, `yarn align`; own-args.ts
    // packageRunnerAt, R3-67).
    if (PACKAGE_RUNNERS.has(name)) {
      const at = packageRunnerAt(name, words.slice(i + 1));
      if (at < 0) break;
      i += 1 + at;
      continue;
    }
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
  let argsAt = i + 1;
  let loose = false;
  if (program === "align-agent") program = "align";
  // `node <somewhere>/dist/cli.js mode off` is `align mode off` (an own command, wherever the script is), after the
  // runner's options and subcommand too (`node --no-warnings dist/cli.js`, `deno run -A src/cli.ts`; own-args.ts
  // runnerScriptAt, R3-67).
  const at = runnerScriptAt(program, args);
  if (at >= 0) {
    loose = runnerScriptAt(program, args, true) !== at;
    program = "align";
    script = args[at];
    args = args.slice(at + 1);
    argsAt = i + 2 + at;
  }
  return { program, args, script, at: i, argsAt, loose };
}

/** The command line and every text nested inside it (bash -c, script, python -c, ...). */
export function textsOf(cmd: string): string[] {
  if (typeof cmd !== "string" || !cmd.trim()) return [];
  try {
    return [cmd, ...nestedCommands(cmd)];
  } catch {
    return [cmd];
  }
}

/**
 * The simple commands of one text (v3 simpleCommands). Heredoc bodies are taken out first (scanHeredocs), so a quote
 * in a body line (`don't`, in a `git commit -F - <<'EOF'` message) cannot open a quote over the commands after the
 * body (R2-24); a body a shell or an interpreter reads is a nestedCommands text of its own. When Align could not read
 * every heredoc the way bash does, each line is also read on its own, so a quote in one line cannot cover another.
 * `bodies` (the tamper check): the text as written is read too, bodies and all, because a program fed its commands on
 * stdin (`sqlite3 <<EOF`) names its files there (fail closed).
 */
function commandsOf(text: string, bodies = false): string[][] {
  const read = (t: string): string[][] => simpleCommands(t).map((w) => w.filter((x) => x !== "\u0000"));
  try {
    const scan = scanHeredocs(text, true);
    const out = bodies && scan.text !== text ? [...read(text), ...read(scan.text)] : read(scan.text);
    if (scan.open && scan.text.includes("\n")) for (const line of scan.text.split("\n")) out.push(...read(line));
    return out;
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
 * `mission pass <id> <n>h`, `mission enable`, `mission check <id> "<command>"`, `mission failover --auto on`, `fleet call off`, `fleet resume-all`,
 * `fleet quiet-hours <range>`, `remote slack setup`, `watch add --auto-heal`, `lane land --unverified`, `lane drop
 * --force`), `align supervise uninstall|rollback-legacy|install`, and service control: `kill`/`pkill`/`killall`
 * naming align-d, `supervise up` or
 * align-supervise (or `kill` of align-d's own pid), `launchctl bootout|unload|remove|disable|stop|kill|kickstart -k`
 * and `systemctl stop|disable|mask|kill|restart` naming align-supervise or align-d, `schtasks /End|/Delete|/Change` and
 * PowerShell's `Stop-|Disable-|Unregister-|Set-ScheduledTask` naming align-supervise, and `taskkill` or
 * `Stop-Process` (spps) naming align-d or align-supervise or given align-d's own pid. The command and every
 * nestedCommands text are read. `opts.signed` (align-d's guard, R2-43) is asked about every other `align` command, with
 * the words after `align`: its label when the ledger shows the command would open the person's approval window now
 * (own-args.ts stateOwnCommand). Its `moved` is true when the call may run that command in a folder other than the
 * call's own (movesFolder: a `cd` anywhere in it, `env -C`), so a reading that depends on the folder fails closed
 * (F1-40). Pure apart from what `signed` reads; best effort.
 */
export function missionOwnCommand(
  cmd: string, opts: { pid?: number | null; signed?: (args: readonly string[], moved: boolean) => string | null } = {},
): string | null {
  const pid = typeof opts.pid === "number" && Number.isSafeInteger(opts.pid) && opts.pid > 1 ? String(opts.pid) : null;
  // Past the unwrap's depth or text cap nothing was read, so an own command may hide there (shell-unwrap.ts: a caller
  // that blocks must fail closed on `truncated`). This runs only while a lock, a call or a pause-all holds.
  const unwrapped = unwrapOf(cmd);
  if (unwrapped.truncated) return unwrapped.crowded ? TOO_MANY_OWN : TOO_NESTED_OWN;
  let moved: boolean | undefined;
  for (const text of unwrapped.texts) {
    const namesDaemon = DAEMON_NAME.test(text);
    // A redirection attached to a word is split off (`align mode off>/dev/null` is `off` and `>/dev/null`), and every
    // redirection is taken out of the arguments wherever it stands (`align 2>&1 mode off`, `align&>/dev/null mode off`),
    // as the CLI never sees them (F1-30).
    for (const words of commandsOf(text).map(splitAttached)) {
      const p = programOf(words);
      if (!p) continue;
      const { program } = p;
      const args = withoutRedirects(p.args);
      if (program === "align") {
        const own = alignOwn(args) ?? (opts.signed ? opts.signed(args, (moved ??= movesFolder(unwrapped.texts))) : null);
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

/**
 * The arguments of every `align` command a command line runs, as the CLI receives them (F1-14): the line and every
 * nested text (bash -c, eval, a substitution, a shell fed on stdin), read into shell words with quotes, backslashes and
 * line continuations removed (commandsOf, so a heredoc body Align placed is data), through wrappers, package runners
 * and script runners (programOf: npx, `npm exec`, versioned package specs, `node <dir>/cli.ts`, align.cmd, align.exe),
 * with redirections taken out. A program whose base name is the CLI's script run directly (`./dist/cli.js`, own-args.ts
 * ALIGN_SCRIPT) counts too. Words given to another program (`grep "align supervise steer"`, a commit message) are not
 * an align command. Pure; best effort (Known limits 7). Past the nested reader's caps the guard's own-command step has
 * already refused the call (missionOwnCommand), so a cut reading is not reported here.
 */
export function alignCommandArgs(cmd: string): string[][] {
  const out: string[][] = [];
  if (typeof cmd !== "string" || !cmd.trim()) return out;
  for (const text of unwrapOf(cmd).texts) {
    for (const words of commandsOf(text).map(splitAttached)) {
      const p = programOf(words);
      if (p && (p.program === "align" || ALIGN_SCRIPT.test(p.program))) out.push(withoutRedirects(p.args));
    }
  }
  return out;
}

/** Programs that change the shell's folder (POSIX shells and PowerShell). */
const FOLDER_PROGRAMS: ReadonlySet<string> = new Set(["cd", "pushd", "popd", "chdir", "set-location", "sl", "push-location", "pop-location"]);
/** Wrapper and runner options that run the command in another folder (`env -C`, `sudo -D`, `pnpm -C`, `yarn --cwd`, `bun --cwd`). */
const FOLDER_OPTIONS = /^(?:-C|-D|--chdir|--cwd|--dir|--prefix|--directory)(?:=|$)/;

/**
 * Whether any command of these texts (a command line and its nested texts) may move what runs after it, or the command
 * itself, to another folder: a cd, pushd, popd or Set-Location anywhere, or a wrapper or runner option that changes the
 * folder (FOLDER_OPTIONS). Fail closed: a `cd` that cannot run before the command still counts (F1-40).
 */
function movesFolder(texts: readonly string[]): boolean {
  for (const text of texts) {
    for (const words of commandsOf(text).map(splitAttached)) {
      const p = programOf(words);
      if (!p) continue;
      if (FOLDER_PROGRAMS.has(p.program)) return true;
      if (words.slice(0, p.at).some((w) => FOLDER_OPTIONS.test(w))) return true;
      if (p.script !== null && words.slice(p.at + 1, p.argsAt - 1).some((w) => FOLDER_OPTIONS.test(w))) return true;
    }
  }
  return false;
}

/** The words of an align command's arguments that are not options (`align --json supervise steer x`: supervise, steer, x). */
export function alignPositionals(args: readonly string[]): string[] {
  return args.filter((a) => !a.startsWith("-"));
}

/** The deny text for an own command. */
export function ownCommandText(label: string): string {
  if (label === TOO_NESTED_OWN) return TOO_NESTED_OWN_TEXT;
  if (label === TOO_MANY_OWN) return TOO_MANY_OWN_TEXT;
  return `Align: \`${label}\` can only be run by a person in their own terminal while a lock is set. Ask the person to run it if it is needed; do not try another way.`;
}

/** missionOwnCommand's label for a command wrapped deeper than Align reads (nestedCommandsInfo `truncated`). */
export const TOO_NESTED_OWN = "a command nested too deeply to read";
/** What the agent is told for it: Align cannot see whether it loosens a lock or stops Align, so it does not run. */
export const TOO_NESTED_OWN_TEXT =
  "Align: this command is wrapped in more shells than Align reads, so Align cannot tell whether it loosens a lock or stops Align, and it was not run while a lock is set. Run the inner command directly.";
/**
 * missionOwnCommand's label for a command with more inline scripts and nested commands than Align reads in one call
 * (nestedCommandsInfo `crowded`: a script of hundreds of `node -e` or `python3 -c` lines, however shallow; F1-77).
 */
export const TOO_MANY_OWN = "a command with too many nested commands to read";
/** What the agent is told for it: the cause is the count, so the way on is smaller calls. */
export const TOO_MANY_OWN_TEXT =
  "Align: this command runs more inline scripts and nested commands than Align reads in one call, so Align cannot tell whether it loosens a lock or stops Align, and it was not run while a lock is set. Split it into smaller calls.";

/**
 * textsOf plus whether nestedCommandsInfo stopped before reading every nested text, and whether a text was dropped for
 * the count (`crowded`); a line it cannot read at all is read as itself, as textsOf does.
 */
function unwrapOf(cmd: string): { texts: string[]; truncated: boolean; crowded: boolean } {
  if (typeof cmd !== "string" || !cmd.trim()) return { texts: [], truncated: false, crowded: false };
  try {
    const info = nestedCommandsInfo(cmd);
    return { texts: [cmd, ...info.texts], truncated: info.truncated, crowded: info.crowded };
  } catch {
    return { texts: [cmd], truncated: false, crowded: false };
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
  /**
   * Whether a glob may match a name that starts with a dot (dotsMatch). Set by the shell readers here; a caller leaves
   * it out, and then a glob is read as matching one (fail closed).
   */
  readonly dotglob?: boolean;
}

/**
 * Programs that only describe files (dir is the Windows listing), and the align CLI itself: their arguments may name
 * the home. The CLI counts as `align` or `align-agent`, or a script runner given this installed package's own entry
 * point (ownScript); any other script named cli.js or align.js (another package's, one an agent wrote) is checked.
 */
const TAMPER_EXEMPT: ReadonlySet<string> = new Set(["ls", "dir", "stat", "du", "wc", "file", "align"]);
/** Word readings tamperReasonIn remembers per call as naming nothing guarded (a bound on its memory). */
const TAMPER_MEMO_MAX = 20_000;
/** An assignment in front of a command that only tells the align CLI where its homes are (not read by the tamper readers). */
const OWN_HOME_ASSIGNMENT = /^(?:ALIGN_SUPERVISION_HOME|ALIGN_HOME)=/;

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

export type PathRules = typeof path.posix;

export interface HomeForms {
  readonly forms: readonly string[];
  readonly fold: boolean;
  readonly win: boolean;
}
const FORMS = new Map<string, HomeForms>();

/** The path rules of a platform: Windows rules for win32 (on any host, so tests can read Windows paths), else POSIX. */
export function pathsOf(platform: NodeJS.Platform | null | undefined): PathRules {
  return platform === "win32" ? path.win32 : path.posix;
}

/**
 * Windows text as the home forms are written: lower case, every slash a backslash, and the Git Bash, WSL and Cygwin
 * drive forms (`/c/...`, `/mnt/c/...`, `/cygdrive/c/...`) written as `c:\...`.
 */
export function winText(text: string): string {
  return text
    .toLowerCase()
    .replace(/\//g, "\\")
    .replace(/(^|[^a-z0-9_.:\\-])\\(?:mnt\\|cygdrive\\)?([a-z])(?=\\|$)/g, "$1$2:");
}

export function homeForms(home: string, platform: NodeJS.Platform | null | undefined): HomeForms {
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

/**
 * The word with `~` and the home variables (USER_HOME_VARS, SUPERVISION_HOME_VARS) written out. `~name` is read as the
 * user's own home too (R2-20): the name may be the user's own, and Align does not look accounts up (fail closed). `~+`
 * is the folder the word is read from (PWD, R3-30); `~-` and `~N` stay as written (UNKNOWN_TILDE).
 */
export function expandWord(word: string, ctx: TamperContext): string {
  let w = word;
  if (ctx.cwd && /^~\+(?=$|[\\/])/.test(w)) w = ctx.cwd + w.slice(2);
  const userHome = ctx.userHome ?? null;
  const vars = /[$%]/.test(w);
  if (userHome && w.includes("~")) {
    w = w.replace(/^~(?:[A-Za-z0-9._][A-Za-z0-9._-]*)?(?=$|[\\/])/, userHome).replace(/(^|[=:,\s'"])~(?:[A-Za-z0-9._][A-Za-z0-9._-]*)?(?=[\\/])/g, `$1${userHome}`);
  }
  if (userHome && vars) w = w.replace(USER_HOME_VARS, () => userHome);
  if (vars) w = w.replace(SUPERVISION_HOME_VARS, () => ctx.home);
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
      // A redirection or an operator right after the path ends it too (`<home>>/dev/null`, `<home>|x`, R3-1).
      if (after === undefined || after === "/" || after === "\\" || after === "'" || after === "\"" || after === " " || after === ";" || after === ")" || after === "," || after === ">" || after === "<" || after === "|" || after === "&") return true;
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

/** Preserve dot steps until after the kernel has followed links. */
export function rawPath(base: string | null | undefined, word: string, P: PathRules): string {
  return !base || P.isAbsolute(word) ? word : base + P.sep + word;
}

function physical(raw: string, P: PathRules): string | null {
  return P.sep === path.sep && P.isAbsolute(raw) ? landingPath(raw) : null;
}

/** The longest path a system call takes: 32,767 on Windows, at most 4,096 elsewhere. */
const longest = (P: PathRules): number => (P.sep === "\\" ? 32_767 : PATH_MAX);

export function matchesFolder(raw: string, forms: HomeForms, P: PathRules, match: (name: string) => boolean): boolean {
  const key = (p: string) => forms.win ? winText(p) : forms.fold ? p.toLowerCase() : p;
  // No system opens a path this long (a script read as one word); namesHome still looks for the folder in its text.
  if (raw.length > longest(P)) return false;
  const plain = P.resolve(raw);
  if (match(key(plain))) return true;
  const real = physical(raw, P);
  return real !== null && real !== plain && match(key(real));
}

function insideHome(p: string, forms: HomeForms, P: PathRules): boolean {
  const sep = forms.win ? "\\" : P.sep;
  return matchesFolder(p, forms, P, a => forms.forms.some(f => a === f || a.startsWith(f.endsWith(sep) ? f : f + sep)));
}

/** A bare word can name a symlink. Avoid resolving every nonexistent argument as a path. */
export function linkAt(raw: string, P: PathRules): boolean {
  if (P.sep !== path.sep || raw.length > longest(P) || raw.includes("\0")) return false;
  try {
    return fs.lstatSync(raw, { throwIfNoEntry: false })?.isSymbolicLink() === true;
  } catch {
    return false;
  }
}

/** Read only source operands. A relative symlink points from the directory holding the new link. */
function linksHome(p: ProgramRead, dirs: Set<string | null>, ctx: TamperContext, P: PathRules): boolean {
  const { program, args } = p;
  const windows = program === "mklink";
  const copy = program === "cp" || program === "gcp";
  const symbolic = args.some(a => /^-[a-zA-Z]*s[a-zA-Z]*$/.test(a) || a === "--symbolic" || a === "--symbolic-link");
  if (copy && !symbolic && !args.some(a => /^-[a-zA-Z]*l[a-zA-Z]*$/.test(a) || a === "--link")) return false;
  if (!windows && !copy && program !== "ln" && program !== "gln") return false;

  const words: string[] = [];
  let options = true;
  let into: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (options && a === "--") { options = false; continue; }
    if (options && windows && /^\/[dhj]$/i.test(a)) continue;
    if (options && a.startsWith("-")) {
      if (a === "--target-directory" || /^-[a-zA-Z]*t$/.test(a)) into = args[++i];
      else if (a.startsWith("--target-directory=")) into = a.slice(a.indexOf("=") + 1);
      else if (/^-[a-zA-Z]*t./.test(a)) into = a.slice(a.indexOf("t") + 1);
      continue;
    }
    const n = redirectWords(a);
    if (n) { i += n - 1; continue; }
    words.push(expandWord(a, ctx));
  }
  const dest = windows ? words.shift() : !into && words.length > 1 ? words.pop() : undefined;
  const home = homeForms(ctx.home, ctx.platform ?? process.platform);
  const user = ctx.userHome ? homeForms(ctx.userHome, ctx.platform ?? process.platform) : null;
  const protectedPath = (raw: string) => matchesFolder(raw, home, P, name =>
    user?.forms.includes(name) || home.forms.some(f => f === name || f.startsWith(name.endsWith(P.sep) ? name : name + P.sep)));
  for (const dir of dirs) {
    const bases = new Set([dir]);
    if ((symbolic || windows) && (into || dest)) {
      const out = rawPath(dir, expandWord(into ?? dest!, ctx), P);
      bases.add(into ? out : P.dirname(out));
      if (!into) bases.add(out);
    }
    for (const word of words) {
      for (const base of bases) {
        if ((base || P.isAbsolute(word)) && protectedPath(rawPath(base, word, P))) return true;
      }
    }
  }
  return false;
}

/** Whether a word names exactly the folder of `forms` (not a path under it), however its steps are spelled. */
function isFolder(word: string, ctx: TamperContext, forms: HomeForms, P: PathRules): boolean {
  const w = expandWord(word, ctx).replace(/^["']|["']$/g, "");
  if (!w || w.startsWith("-") || /^[a-z][a-z0-9+.-]*:(?![\\/])/i.test(w)) return false;
  if (!P.isAbsolute(w) && !ctx.cwd) return false;
  const raw = rawPath(ctx.cwd, w, P);
  // A single component that is not itself a link retains its basename even
  // when its parent directory is reached through a symlink.
  if (w !== "." && w !== ".." && !/[\\/]/.test(w) &&
    !forms.forms.some(f => P.basename(f) === (forms.fold ? w.toLowerCase() : w)) && !linkAt(raw, P)) return false;
  return matchesFolder(raw, forms, P, a => forms.forms.includes(a));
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
  const raw = rawPath(ctx.cwd, w, P);
  if ((cwdInside || /[\\/]/.test(w) || w.startsWith(".") || linkAt(raw, P)) && insideHome(raw, forms, P)) return "the supervision folder";
  return null;
}

function tamperText(what: string): string {
  if (what === BRACE_UNREAD) return TAMPER_BRACE_TEXT;
  return `Align blocked this call because it names ${what === "the supervision folder" ? "a file in Align's supervision folder" : `Align's service file ${what}`}, which only Align changes. Locks change only through align commands, and loosening one needs the person.`;
}

/**
 * What a tamper reader reports for a brace list with more words than Align expands, one of whose spliced forms may
 * name the guarded folder only as a glob (wordForms `truncated`, F1-3): the words it did not read are not known.
 */
const BRACE_UNREAD = "a brace list too long to read";
/** Told when a brace list too long to read may name a file in the supervision folder (lockTamperReason). */
export const TAMPER_BRACE_TEXT =
  "Align blocked this call because a brace list in it makes more words than Align reads, and a word it did not read may name a file in Align's supervision folder, which only Align changes. Split the list into shorter lists.";
/** Told when a brace list too long to read may name a file in the approval key folder (approvalsTamperReason). */
export const APPROVALS_BRACE_TEXT =
  "Align blocked this call because a brace list in it makes more words than Align reads, and a word it did not read may name a file in Align's approval key folder, which only Align changes. Split the list into shorter lists.";

/**
 * The deny text when a tool item touches Align's own state, or null: a shell or git command (and every nested text)
 * any of whose programs, except ls, dir, stat, du, wc, file and the align CLI, names a path in the supervision home
 * (absolute, `~`, `$HOME`, `${HOME}`, `%USERPROFILE%`, `$ALIGN_SUPERVISION_HOME`, or relative while cwd is inside it; on
 * Windows with either slash, in any case, and in the Git Bash, WSL and Cygwin drive forms) or a service file
 * (align-supervise.plist, align-d.plist, align-supervise.service, align-d.service); an exempt program's redirection
 * into those paths counts too. A file edit of those paths counts; reads are allowed. MCP calls are read by
 * mcpTamperReason. Reads existing links without running a command.
 */
export function lockTamperReason(item: Pick<ToolItem, "kind" | "target">, ctx: TamperContext): string | null {
  if (typeof ctx?.home !== "string" || !ctx.home) return null;
  return withLandingPaths(() => tamperReasonIn(item, ctx, ctx.home, true, tamperText));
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
 * Told when a call writes into, moves, links or removes the supervision folder itself, where the approval key folder
 * lives (approvalsTamperReason's home rule, R3-57): it does not name the approval key folder, but it can make one.
 */
export const APPROVALS_HOME_TEXT =
  "Align blocked this call because it writes into, moves or removes Align's supervision folder itself, which holds Align's approval key folder. Only the person sets up or changes the approval key that loosening a lock needs.";

/** What tamperReasonIn reports for a call that writes the guarded root's parent folder itself (the home rule). */
const HOME_ITSELF = "the supervision folder itself";

const approvalsText = (what: string): string => (what === HOME_ITSELF ? APPROVALS_HOME_TEXT : what === BRACE_UNREAD ? APPROVALS_BRACE_TEXT : APPROVALS_TAMPER_TEXT);

/**
 * The deny text when a tool item names a file in the approval key folder (<home>/approvals: the enrolled key, its
 * blobs and pin.json), read as lockTamperReason reads the whole home, or null. The mission guard runs it on every call,
 * also while nothing is locked: a key an agent sets up while nothing is locked would sign its own approvals once the
 * person sets a lock (align-d pins the first key it sees, D33). Every shell and git command is read, not only one that
 * names the folder: a glob, a brace list or a `cd` can name it without the word (`~/.align-local/appr*`,
 * `appr{ovals,x}`, `cd ~/.align-local && cp k appr?vals/`, and after a `cd` into the supervision home a bare
 * `approvals`, R3-55), and so can a write into the supervision home itself (`cp -R stage/. ~/.align-local/`, `tar -C
 * ~/.align-local -xf k.tar`, `mv ~/.align-local x`, an extraction or clone run in it; R2-37). That home rule counts a
 * copy program's destination only, and not the paths given to programs that only read (homeRule, R3-57), so `grep -r
 * error ~/.align-local` and `cp -R ~/.align-local /tmp/backup` still run; it is refused with APPROVALS_HOME_TEXT.
 */
export function approvalsTamperReason(item: Pick<ToolItem, "kind" | "target">, ctx: TamperContext): string | null {
  if (!item || typeof item.target !== "string" || typeof ctx?.home !== "string" || !ctx.home) return null;
  // The supervision home itself counts too: `cp -r <somewhere>/approvals ~/.align-local` creates the folder there.
  return withLandingPaths(() => tamperReasonIn(item, ctx, approvalsFolder(ctx.home), false, approvalsText, ctx.home));
}

/**
 * approvalsTamperReason for an MCP call's arguments (mcpTamperReason's reading), or null. Every call whose tool does
 * not read is read, not only one whose arguments hold the word: a move of the supervision home itself, or of another
 * folder to its name, makes a new approval key folder too (R3-56).
 */
export function mcpApprovalsTamperReason(toolName: string | null | undefined, toolInput: unknown, ctx: TamperContext): string | null {
  if (typeof ctx?.home !== "string" || !ctx.home) return null;
  const what = mcpTamperReasonIn(toolName, toolInput, ctx, approvalsFolder(ctx.home), false, ctx.home);
  return what ? approvalsText(what) : null;
}

/** lockTamperReason with the folder `root` guarded; `services` adds the service files; `text` words the refusal. */
function tamperReasonIn(
  item: Pick<ToolItem, "kind" | "target">, ctx: TamperContext, root: string, services: boolean, text: (what: string) => string, parent: string | null = null,
): string | null {
  const tamperText = text;
  if (!item || typeof item.target !== "string" || !item.target || typeof ctx?.home !== "string" || !ctx.home) return null;
  // Whether a glob in this call may match a name that starts with a dot, as the supervision home's name does (F1-3).
  ctx = { ...ctx, dotglob: dotsMatch(item.target) };
  // Whether the call holds a quoted pattern (QUOTED_GLOB), read once (ownPatterns).
  let quoted: boolean | undefined;
  const quotedGlob = (): boolean => (quoted ??= QUOTED_GLOB.test(item.target as string));
  const platform = ctx.platform ?? process.platform;
  const forms = homeForms(root, platform);
  const P = pathsOf(platform);
  const parentForms = parent ? homeForms(parent, platform) : null;
  if (item.kind === "file_edit") {
    const service = services ? serviceFileIn(item.target) : null;
    if (service) return tamperText(service);
    const target = expandWord(item.target, ctx);
    if (namesHome(target, forms)) return tamperText("the supervision folder");
    return insideHome(rawPath(ctx.cwd, target, P), forms, P) ? tamperText("the supervision folder") : null;
  }
  if (item.kind !== "shell" && item.kind !== "git") return null;
  // A command no reader can follow is refused when it so much as names the folder.
  const unread = (): string | null => {
    const plain = (item.target as string).replace(/["'\\]/g, "");
    return [root, ctx.home].some((dir) => plain.includes(P.basename(P.resolve(dir)))) ? text("the supervision folder") : null;
  };
  if (tooTangled(item.target)) return unread();
  // The folders the command may run in: the call's own, and every folder a `cd`, `pushd` or `Set-Location` may move it
  // to (`cd ~ && mv .align-local x` names the home from there). A `cd` may fail, so the folders before it stay too. The
  // folders are collected from every text first (the line and each nested text), and every word is then checked from
  // each of them: `eval cd ~`, `source /dev/stdin <<< 'cd ~'` and `. ./x` run in the same shell, so a `cd` in their text
  // moves the commands after them (R2-20). `lost`: a `cd` Align cannot follow (a variable, a substitution, a relative
  // one while CDPATH is set), or more folders than are followed; a relative word then counts when one of its parts is
  // the supervision home's own folder name (`cd "$X" && rm -rf .align-local`).
  const dirs = new Set<string | null>([ctx.cwd ?? null]);
  let lost = false;
  const homeName = P.basename(P.resolve(ctx.home));
  // Windows shells (cmd, PowerShell) read a backslash as a path separator, not an escape: read the command that way too.
  const lines = forms.win && item.target.includes("\\") ? [item.target, item.target.replace(/\\/g, "/")] : [item.target];
  // `$"..."` is bash's locale string: the text it holds (`mv ~/$".align-local" x` names the home). Each text is read as
  // written and with `$"` read as `"` (R2-5).
  const texts = [...new Set(lines.flatMap(textsOf).flatMap((t) => {
    const plain = localeQuotes(t);
    return plain === t ? [t] : [t, plain, ...textsOf(plain)];
  }))];
  if (texts.some((t) => t !== item.target && tooTangled(t))) return unread();
  // A redirection attached to a word is a word of its own (`cd ~/.align-local>/dev/null`, `rm -rf <home>>/dev/null`):
  // the path before it is read as a path, and its target as a redirection target (splitAttached, R3-1).
  const parsed = texts.map((t) => commandsOf(t, true).map(splitAttached));
  // CDPATH set or exported in the call: a relative `cd` may go to any folder it lists (R2-20).
  const cdpath = texts.some((t) => /CDPATH/.test(t));
  // `cd -` and `~-` go to OLDPWD, `~+` is PWD (R3-30): an assignment of either in the call (`OLDPWD=~; cd -`) sets them.
  const cdState: CdFollow = {
    seen: false,
    pwdNamed: texts.some((t) => /(?<![A-Za-z0-9_])PWD(?![A-Za-z0-9_])/.test(t)),
    oldpwd: parsed.flatMap((commands) => commands.flatMap((words) => words.filter((w) => /^OLDPWD=/.test(w)).map((w) => w.slice("OLDPWD=".length)))),
  };
  for (const commands of parsed) {
    for (const words of commands) {
      const p = programOf(words);
      if (p !== null && CD_PROGRAMS.has(p.program)) {
        lost = followCd(p.args, dirs, ctx, forms, P, cdpath, cdState, p.program) || lost;
        cdState.seen = true;
      }
    }
  }
  const homeOf = (dir: string | null): boolean => dir !== null && parentForms !== null && isFolder(dir, ctx, parentForms, P);
  // In the guarded folder, its parent folder (a bare `.align-local` from `~`) or the supervision home (a bare `approvals`
  // there, R3-55), every relative word is read as a path: once per folder (F1-47).
  const insideMemo = new Map<string | null, boolean>();
  const insideAt = (dir: string | null): boolean => {
    let v = insideMemo.get(dir);
    if (v === undefined) insideMemo.set(dir, (v = dir !== null && (insideHome(dir, forms, P) || parentOf(dir, forms, P))));
    return v;
  };
  // The word, folder and readings already found to name nothing guarded in this call: a long script repeats the same
  // words (`cd packages/web`, `npm test`) from the same folders, and each is read once (F1-47). Everything else the
  // reading depends on is fixed for the call.
  const clean = new Set<string>();
  // The last part of every name the guarded folder and the supervision home go by.
  let names: string[] | undefined;
  const guardedNames = (): string[] => (names ??= [...new Set([homeName, ...[...forms.forms, ...(parentForms?.forms ?? [])].map((f) => P.basename(f))])].filter(Boolean));
  for (const commands of parsed) {
    for (const words of commands) {
      const p = programOf(words);
      if (p && linksHome(p, dirs, ctx, P)) return tamperText(parent ? HOME_ITSELF : "the supervision folder");
      // A runner's script found only past a word Align read as an unknown option's value is not the CLI for certain
      // (`node --no-warnings /tmp/x.mjs <cli> <home file>` runs x.mjs, F1-70).
      const exempt = p !== null && TAMPER_EXEMPT.has(p.program) && !p.loose && (p.script === null || ownScript(p.script, ctx, platform));
      // A `cd` into the supervision home writes nothing there (followCd moves the later words there instead).
      const moves = p !== null && CD_PROGRAMS.has(p.program);
      // Which words the home rule reads (the supervision home itself named, for the approval key folder): a copy
      // program's destination, a reading program's redirections only, every word of any other program (homeRule, R3-57).
      const rule = parentForms !== null && !moves ? homeRule(p, words) : null;
      // A program run in the guarded folder (or in the supervision home, for the approval key folder) that writes into the
      // folder it runs in without naming it: an extraction, a clone, a one-operand link (R3-55).
      if (p !== null && !exempt && !moves && writesHere(p.program, p.args)) {
        for (const dir of dirs) if (dir !== null && (insideHome(dir, forms, P) || homeOf(dir))) return tamperText(homeOf(dir) ? HOME_ITSELF : "the supervision folder");
      }
      // A program that matches the quoted patterns it is given itself reads them with dots matched (F1-3).
      const wctx: TamperContext = ctx.dotglob || !ownPatterns(p, quotedGlob) ? ctx : { ...ctx, dotglob: true };
      for (let i = 0; i < words.length; i++) {
        let word = words[i];
        // A redirection target: `>x` read as x, `> x` as the next word (the home rule reads it for every program).
        let target = rule !== null && rule.redirects.has(i);
        // The exemption covers the program's own arguments only. The words before them (assignments, wrapper words
        // and their options, a runner's options) are read as any program's: `node --cpu-prof-dir=<home>
        // --cpu-prof-name=align.db <cli> ...`, `node --redirect-warnings=<home>/align.db <cli>`, `time -o
        // <home>/align.db ls` and `NODE_OPTIONS=--redirect-warnings=<home>/align.db align ...` have node or the wrapper
        // write there (F1-70). The program word and the runner's script are not read (the runtime align-d runs is in
        // the supervision home), nor is an assignment that only tells the CLI where its home is.
        const own = exempt && i >= p.argsAt;
        if (exempt && !own && (i === p.at || i === p.argsAt - 1 || OWN_HOME_ASSIGNMENT.test(word))) continue;
        if (own) {
          const r = REDIRECT.exec(word);
          if (!r) continue;
          word = r[1] ? (attachedTarget(word) ?? r[1]) : words[++i] || "";
          target = true;
        }
        const checks: { text: string; home: boolean }[] = [{ text: word, home: rule !== null && (target || rule.reads(i)) }];
        if (!own) {
          // An attached redirection's target on its own (`>~/.align-local`, `2>&1>~/.align-local/align.db` after
          // splitAttached), so a `~` at its start is the user's home (R3-1, F1-4); the home rule counts an output one.
          const t = attachedTarget(word);
          if (t !== null) checks.push({ text: t, home: rule !== null && REDIRECT.test(word) });
          // An option's attached value (`--target-directory=~/.align-local`, `-t~/.align-local`), which isFolder does
          // not read inside the word.
          const v = rule !== null ? OPTION_VALUE.exec(word) : null;
          if (v) checks.push({ text: v[1] ?? v[2], home: rule!.values });
          // A copy's -t folder attached to a group of short options (`cp -Rt$HOME/.align-local`, F1-23).
          const tv = rule?.targets.get(i);
          if (tv !== undefined) checks.push({ text: tv, home: true });
        }
        for (const check of checks) {
          // A brace list is expanded as bash and zsh expand it (`mv ~/.align-local{,-old}` names the home, R2-5); the
          // quotes are already removed here, so a quoted list is expanded too (fail closed). A list with more words than
          // braceExpand gives is also read one alternative at a time, every other list read as `*` (R3-31).
          const { forms: shapes, truncated, starred } = wordForms(check.text);
          // A list too long to read counts only when one of its words could spell a guarded folder's name at all: an
          // ordinary `mkdir -p {2020..2026}/{01..12}/{raw,clean}` runs.
          const near = truncated && guardedNames().some((name) => braceSpells(check.text, name, wctx, forms));
          for (const form of shapes) {
            if (!near && starred.has(form)) continue;
            for (const dir of dirs) {
              const key = `${wctx.dotglob ? 1 : 0}${check.home ? 1 : 0}${dir === null ? "\u0001" : dir}\u0000${form}`;
              if (clean.has(key)) continue;
              const at: TamperContext = { ...wctx, cwd: dir };
              const what = tamperedWord(form, at, forms, insideAt(dir), services)
                ?? (check.home && parentForms && isFolder(form, at, parentForms, P) ? HOME_ITSELF : null)
                ?? (globNamesHome(form, at, forms, P) ? "the supervision folder" : null);
              if (what) return tamperText(what);
              if (clean.size < TAMPER_MEMO_MAX) clean.add(key);
            }
            // After a `cd` Align cannot follow, in a list it could not expand in full, or from a folder named by `~-` or
            // `~N` (OLDPWD, the folder stack; R3-30): a relative word with a part that is the home's folder name.
            if ((lost || near || UNKNOWN_TILDE.test(form)) && namesHomeFolder(form, homeName, wctx, forms, P, near)) {
              return tamperText(lost || UNKNOWN_TILDE.test(form) ? "the supervision folder" : BRACE_UNREAD);
            }
          }
        }
      }
    }
  }
  return parentForms !== null && homeFed(texts, dirs, ctx, parentForms, P, homeName) ? tamperText(HOME_ITSELF) : null;
}

/**
 * The scope of the command a step's output goes into when the step runs in a substitution (`$(...)`, backticks, `<(...)`;
 * outbound.ts shellSteps scopes `$N`, `bN`, `pN`): the scope before the innermost substitution part. Null for a step in
 * no substitution.
 */
function substitutionParent(scope: string): string | null {
  const parts = scope.split("/");
  for (let i = parts.length - 1; i >= 0; i--) if (/^[$bp]\d/.test(parts[i])) return parts.slice(0, i).join("/");
  return null;
}

/**
 * The home rule for what a reading program hands on (F1-23), read with the pipes and substitutions the simple commands
 * above do not show (outbound.ts shellSteps): in a text with a pipe into a program that may act on paths (pipeSafe), a
 * reader's words count (`echo ~/.align-local | xargs -I{} cp -R k {}`); so do they in a substitution whose output goes,
 * through any readers it is substituted into, to a program that is not a reader (`cp -R k $(realpath ~/.align-local)`,
 * `cp -R k $(echo $(realpath ~/.align-local))`, an assignment), but not one that only reads (`du -sh $(realpath
 * ~/.align-local)`); and a copy with a lone `$(echo ...)` or `$(printf ...)` substitution put in place counts its
 * destination (`cp -R k $(echo ~/.align-local)`). Read only for a text that names the home's folder or holds a brace
 * list, with a pipe or a substitution.
 */
function homeFed(
  texts: readonly string[], dirs: ReadonlySet<string | null>, ctx: TamperContext, parentForms: HomeForms, P: PathRules, homeName: string,
): boolean {
  // Words already read and found not to be the folder: a script repeats most of its words.
  const read = new Set<string>();
  for (const t of texts) {
    if (!/[|`]|\$\(|[<>]\(/.test(t) || (!t.includes(homeName) && !/\{[^{}]*(?:,|\.\.)[^{}]*\}/.test(t))) continue;
    const steps = stepsOf(t).map((s) => ({ ...s, words: splitAttached(s.words) }));
    const fedText = steps.some((s, k) => s.after === "|" && !pipeSafe(steps[k + 1]));
    // Whether step k's output, as a substitution, reaches a program that is not a reader: the command it is substituted
    // into is the next step in the scope around the substitution (shellSteps lists a substitution before its command).
    const subFed = (k: number, depth: number): boolean => {
      const parent = substitutionParent(steps[k].scope);
      if (parent === null) return false;
      const j = steps.findIndex((x, m) => m > k && x.scope === parent);
      if (j < 0 || depth > 32) return true;
      return !homeReader(programOf(steps[j].words)) || subFed(j, depth + 1);
    };
    for (let k = 0; k < steps.length; k++) {
      const s = steps[k];
      const p = programOf(s.words);
      if (p === null || CD_PROGRAMS.has(p.program)) continue;
      const fed = homeReader(p) && (fedText || subFed(k, 0));
      const rule = homeRule(p, s.words);
      for (let i = 0; i < s.words.length; i++) {
        const words = fed || rule.reads(i) ? [s.words[i]] : [];
        const tv = rule.targets.get(i);
        if (tv !== undefined) words.push(tv);
        for (const w of words) {
          if (read.has(w)) continue;
          for (const form of wordForms(w).forms) {
            for (const dir of dirs) if (isFolder(form, { ...ctx, cwd: dir }, parentForms, P)) return true;
          }
          read.add(w);
        }
      }
    }
  }
  return false;
}

/** `~-`, `~+N`, `~-N` and `~N` at the start of a word: OLDPWD and the folder stack, folders Align does not know. */
const UNKNOWN_TILDE = /^~(?:-\d*|\+\d+|\d+)(?=$|[\\/])/;
/** An option's attached value: `--name=value`, or a short option glued to a path (`-t/x`, `-C~/x`, `-t.`). */
const OPTION_VALUE = /^--[A-Za-z][A-Za-z0-9-]*=(.+)$|^-[A-Za-z]([~/$.].*)$/;

/** Whether `dir` is the parent folder of the guarded folder (a bare `.align-local` from `~` names it). */
function parentOf(dir: string, forms: HomeForms, P: PathRules): boolean {
  const r = P.resolve(dir);
  const a = forms.win ? winText(r) : forms.fold ? r.toLowerCase() : r;
  return forms.forms.some((f) => P.dirname(f) === a);
}

/**
 * Programs that read the paths they are given and write nothing there (the home rule reads only their redirections):
 * find without an action that writes or runs a program, grep and rg without a preprocessor, and the plain readers.
 */
const HOME_READERS: ReadonlySet<string> = new Set([
  "cat", "head", "tail", "less", "more", "grep", "egrep", "fgrep", "rg", "ag", "tree", "open", "echo", "printf", "realpath", "readlink", "basename",
  "dirname", "test", "[", "hexdump", "od", "strings", "diff", "cmp", "md5", "md5sum", "shasum", "sha1sum", "sha256sum", "sha512sum", "b2sum", "cksum", "find",
]);
/** find actions that write or run a program. */
const FIND_WRITES = /^-(?:delete|exec|execdir|ok|okdir|fprint0?|fprintf|fls)$/;
/** Copy programs: the home rule reads their destination only (a copy out of the supervision home reads it). */
const HOME_COPIERS: ReadonlySet<string> = new Set(["cp", "gcp", "rsync", "ditto", "install", "ginstall", "scp"]);
/**
 * Copy programs whose -t names the destination folder, read as GNU getopt reads it: `t` anywhere in a group of short
 * options (`-Rt DIR`, `-Rt/dir`) and any prefix of --target-directory from `--t` (F1-23). scp's `-t` is its receiving end,
 * which writes into the folder named; rsync's `-t` keeps times and ditto has none.
 */
const TARGET_COPIERS: ReadonlySet<string> = new Set(["cp", "gcp", "install", "ginstall"]);
/**
 * Programs that, fed a reading program's output through a pipe, do not act on the paths in it: the readers themselves and
 * text filters (F1-23). Any other program after a pipe (xargs with a writer, a shell, `while read`) may.
 */
const PIPE_FILTERS: ReadonlySet<string> = new Set([
  "wc", "sort", "uniq", "cut", "tr", "column", "nl", "fold", "fmt", "rev", "tac", "paste", "comm", "jq", "tee", "true", ":",
]);

/** Whether a program only reads the paths it is given (HOME_READERS, find with no action that writes, rg with no --pre). */
function homeReader(p: { program: string; args: string[] } | null): boolean {
  if (p === null) return false;
  const { program, args } = p;
  return TAMPER_EXEMPT.has(program) || (HOME_READERS.has(program)
    && !(program === "find" && args.some((a) => FIND_WRITES.test(a)))
    && !(program === "rg" && args.some((a) => a === "--pre" || a.startsWith("--pre="))));
}

/**
 * Which words of one simple command the home rule reads (R3-57). `redirects`: the words a redirection writes to.
 * `reads(i)`: whether word i counts; `values`: whether an option's attached value counts; `targets`: a -t value
 * attached to a group of short options (`-Rt$HOME/x`), by word. A reading program (homeReader) counts only its
 * redirections. A copy program (HOME_COPIERS) counts the -t or --target-directory folder (TARGET_COPIERS) and every
 * operand but a first one followed by another, so `cp -R ~/.align-local /tmp/backup` runs and `cp -R stage
 * ~/.align-local -S x` does not; with a link option (`cp -l`, `cp -s`) it makes another name for what it copies, and
 * every word counts. Any other program (mv, ln, rm, tar, a script) counts every word: moving, linking or removing the
 * folder, or a program Align does not read, may make a new approval key folder.
 */
function homeRule(
  p: { program: string; args: string[] } | null, words: readonly string[],
): { redirects: Set<number>; reads: (i: number) => boolean; values: boolean; targets: ReadonlyMap<number, string> } {
  const redirects = new Set<number>();
  for (let j = 0; j < words.length; j++) {
    const r = REDIRECT.exec(words[j]);
    if (r && !r[1]) redirects.add(j + 1);
  }
  const none: ReadonlyMap<number, string> = new Map();
  const every = { redirects, reads: () => true, values: true, targets: none };
  if (p === null) return every;
  const { program, args } = p;
  if (homeReader(p)) return { redirects, reads: () => false, values: false, targets: none };
  if (!HOME_COPIERS.has(program)) return every;
  if (args.some((a) => a === "--link" || a === "--symbolic-link" || (/^-[A-Za-z]+$/.test(a) && /[ls]/.test(a) && program !== "rsync" && program !== "scp"))) return every;
  const start = words.length - args.length;
  const operands: number[] = [];
  let options = true;
  for (let j = 0; j < args.length; j++) {
    const a = args[j];
    if (options && a === "--") {
      options = false;
      continue;
    }
    if (options && a.startsWith("-") && a.length > 1) continue;
    if (redirects.has(start + j) || REDIRECT.test(a)) continue;
    operands.push(start + j);
  }
  // The first of two or more operands is a source; every other operand may be the destination (an option's value
  // read as an operand moves the destination off the end: fail closed).
  const sources = new Set(operands.length >= 2 ? [operands[0]] : []);
  const targetAt = new Set<number>();
  const targets = new Map<number, string>();
  for (let j = 0; j < args.length; j++) {
    const a = args[j];
    if (a === "--") break;
    if (a === "-t" && (TARGET_COPIERS.has(program) || program === "scp")) targetAt.add(start + j + 1);
    if (!TARGET_COPIERS.has(program)) continue;
    // `--target-directory`, `--target-dir`, `--targ`: the folder is the next word (`--targ=DIR` is an attached value).
    if (a.length >= 3 && !a.includes("=") && "--target-directory".startsWith(a)) targetAt.add(start + j + 1);
    // `-Rt DIR` and `-Rt/dir`: a `t` after option letters takes the rest of the group, else the next word.
    const group = /^-([A-Za-z]*?)t(.*)$/s.exec(a);
    if (group && !a.startsWith("--")) {
      if (group[2]) targets.set(start + j, group[2]);
      else targetAt.add(start + j + 1);
    }
  }
  return { redirects, reads: (i) => targetAt.has(i) || (i >= start && !sources.has(i) && operands.includes(i)), values: true, targets };
}

/**
 * Whether a program after a pipe leaves the paths it is fed alone (PIPE_FILTERS, a reader, xargs running a reader).
 * An empty step or one Align cannot read may act on them.
 */
function pipeSafe(step: { words: string[] } | undefined): boolean {
  if (!step) return true;
  const p = programOf(step.words);
  return p !== null && (homeReader(p) || PIPE_FILTERS.has(p.program));
}

/**
 * Whether a program writes into the folder it runs in without naming it (R3-55): an extraction with no destination
 * (`unzip k.zip`, `tar -xf k.tar`, `bsdtar -xf`, `cpio -i`, `7z x`, `pax -r`, `ar x`, `jar x`), a clone with no folder
 * named (`git clone <url>` makes a folder named after it), and a link with one operand (`ln -s /x/approvals`).
 * Listing and testing an archive write nothing (`unzip -l`, `tar -tf`). Best effort, fail closed where unsure.
 */
function writesHere(program: string, args: readonly string[]): boolean {
  const flags = args.filter((a) => a.startsWith("-"));
  const plain = args.filter((a) => !a.startsWith("-"));
  switch (program) {
    case "unzip":
      return !flags.some((a) => /^-[A-Za-z]*[dltvZpc]/.test(a));
    case "tar":
    case "gtar":
    case "bsdtar": {
      const first = args[0] ?? "";
      const extract = (!first.startsWith("-") && /x/.test(first)) || flags.some((a) => (/^-[A-Za-z]+$/.test(a) && a.includes("x")) || a === "--extract" || a === "--get");
      return extract && !args.some((a) => a === "-C" || a === "--directory" || a.startsWith("--directory=") || /^-C./.test(a) || (/^-[A-Za-z]+$/.test(a) && a.endsWith("C")));
    }
    case "cpio":
      // `cpio -it` lists (tree-writers.ts cpioExtracts, F1-55).
      return cpioExtracts(args);
    case "7z":
    case "7za":
    case "7zz":
      return (plain[0] === "x" || plain[0] === "e") && !flags.some((a) => a.startsWith("-o"));
    case "pax":
      return flags.some((a) => /^-[A-Za-z]*r/.test(a));
    case "ar":
    case "jar":
      return /x/.test(args[0] ?? "");
    case "git":
    case "hub":
      return plain.includes("clone");
    case "gh":
      return plain[0] === "repo" && plain[1] === "clone";
    case "ln":
    case "gln":
      return plain.length === 1;
    default:
      return false;
  }
}

/** A redirection at the start of a word: its descriptor (`2`, `&`, `{fd}`) and its operator, longest first. */
const REDIRECT_LEAD = /^(?:\d+|&|\{[A-Za-z_][A-Za-z0-9_]*\})?(?:&>>?|>>|>\||>&|<&|<<<|<<-?|<>|>|<)/;

/**
 * The words with every redirection attached to a word split off as a word of its own, as the shell reads it:
 * `~/.align-local>/dev/null` is the path `~/.align-local` and the redirection `>/dev/null`, `<dir></dev/null` likewise,
 * and `x&>y` is `x` and `&>y` (R3-1). A word that starts with a redirection keeps its descriptor (`2>/dev/null`), and a
 * redirection chained after another is split too (`2>&1>~/x` is `2>&1` and `>~/x`, `>/dev/null>~/x` is `>/dev/null`
 * and `>~/x`; F1-4). A process substitution (`<(`, `>(`) is not split. The words have their quotes removed already, so
 * a quoted `<` or `>` is split too: a path named before it is then checked on its own (fail closed).
 */
export function splitAttached(words: string[]): string[] {
  const out: string[] = [];
  for (const word of words) {
    let w = word;
    for (let guard = 0; guard < 32 && w; guard++) {
      const at = w.search(/[<>]/);
      if (at < 0 || w[at + 1] === "(") break;
      const lead = REDIRECT_LEAD.exec(w);
      if (!lead) {
        // A word before the redirection (`x>y`, `x&>y`): it ends where the operator starts.
        const cut = w[at] === ">" && w[at - 1] === "&" && at > 1 ? at - 1 : at;
        out.push(w.slice(0, cut));
        w = w.slice(cut);
        continue;
      }
      // The word starts with a redirection: its target runs to the next `<` or `>`, where another one starts (bash ends
      // a word at either; `2>&1>x` is `2>&1` then `>x`).
      const next = w.slice(lead[0].length).search(/[<>]/);
      if (next <= 0) break;
      out.push(w.slice(0, lead[0].length + next));
      w = w.slice(lead[0].length + next);
    }
    out.push(w);
  }
  return out;
}

/** The words with every redirection taken out, with its target when that is the next word (commands.ts redirectWords). */
export function withoutRedirects(words: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const r = redirectWords(words[i]);
    if (r > 0) i += r - 1;
    else out.push(words[i]);
  }
  return out;
}

/**
 * The target of a redirection word whose target is attached (`>x`, `2>>x`, `&>x`, `>&x`, `<>x`, `<x`, `<<<x`), or null:
 * no redirection, a target in the next word, a heredoc's delimiter, or a descriptor copy or close (`>&2`, `<&0`, `>&-`).
 */
function attachedTarget(word: string): string | null {
  const lead = REDIRECT_LEAD.exec(word);
  if (!lead) return null;
  const rest = word.slice(lead[0].length);
  if (!rest || /(?<!<)<<-?$/.test(lead[0])) return null;
  if (/[<>]&$/.test(lead[0]) && /^(?:\d+-?|-)$/.test(rest)) return null;
  return rest;
}

/**
 * A word and every word its brace lists expand to (braceExpand, at most BRACE_WORDS_MAX). Past that cap bash still
 * makes the rest (R3-31): the word is then also read one alternative at a time, each alternative of each list spliced
 * into the word with every other list read as `*` (braceSplices), and `truncated` says so, so the caller also reads
 * those forms for the home's folder name (an alternative may hold a separator). `starred`: the forms that hold such a
 * `*`, which stand for words that may not exist (braceSpells). Linear in the alternatives.
 */
function wordForms(word: string): { forms: string[]; truncated: boolean; starred: ReadonlySet<string> } {
  if (!word.includes("{")) return { forms: [word], truncated: false, starred: NO_FORMS };
  // braceExpandInfo says when it stopped early: a list of exactly BRACE_WORDS_MAX words is complete (F1-3).
  const info = braceExpandInfo(word);
  if (!info || !info.words.length) return { forms: [word], truncated: false, starred: NO_FORMS };
  if (!info.truncated) return { forms: [word, ...info.words], truncated: false, starred: NO_FORMS };
  const read = [word, ...info.words];
  const spliced = braceSplices(word);
  const starred = new Set(spliced.filter((s) => s.includes(ANY_SEQUENCE) || s.includes(ANY_LIST)));
  for (const s of read) starred.delete(s);
  return { forms: [...new Set([...read, ...spliced])], truncated: true, starred };
}
const NO_FORMS: ReadonlySet<string> = new Set();

/** The longest folder name braceSpells follows: one bit for each letter matched, in one 32-bit number. */
const SPELLED_MAX = 28;

/**
 * Whether one of the words a brace list makes, however many, may have a path part that is `name`. The word is walked
 * once and nothing is written out: at each letter it holds every length of `name` the current part may have matched so
 * far (one bit each), a list goes on with what any of its alternatives reached, and a sequence stands for each of its
 * letters or any number. Says yes where it cannot follow: a character class, a parenthesis, Windows paths, a long name.
 */
function braceSpells(word: string, name: string, ctx: TamperContext, forms: HomeForms): boolean {
  if (forms.win || name.length > SPELLED_MAX || /[[(]/.test(word) || /(?:^|[{,])~[+\-\d]/.test(word)) return true;
  const fold = (t: string): string => (forms.fold ? t.toLowerCase() : t);
  const w = fold(expandWord(word, ctx));
  const n = fold(name);
  // Where each list closes, by where it opens; `${...}` is no list.
  const lists = new Map<number, { end: number; commas: boolean }>();
  const commaOf = new Map<number, number>();
  const open: { at: number; commas: boolean; plain: boolean }[] = [];
  for (let i = 0; i < w.length; i++) {
    if (w[i] === "{") open.push({ at: i, commas: false, plain: w[i - 1] === "$" });
    else if (w[i] === "," && open.length) {
      open[open.length - 1].commas = true;
      commaOf.set(i, open[open.length - 1].at);
    }
    else if (w[i] === "}" && open.length) {
      const o = open.pop()!;
      if (!o.plain) lists.set(o.at, { end: i, commas: o.commas });
    }
  }
  const FULL = 1 << n.length; // the whole name matched, and the part not over yet
  const LOST = 1 << (n.length + 1); // this part is no longer the name
  const step = (state: number, takes: (c: string) => boolean): number => {
    let next = LOST;
    for (let k = 0; k < n.length; k++) if (state & (1 << k) && takes(n[k])) next |= 1 << (k + 1);
    return next;
  };
  const dots = dotsIn(ctx, forms);
  const inside: { at: number; end: number; from: number; out: number }[] = [];
  let state = 1;
  for (let i = 0; i < w.length; i++) {
    const c = w[i];
    const list = c === "{" ? lists.get(i) : undefined;
    const top = inside[inside.length - 1];
    if (list?.commas) inside.push({ at: i, end: list.end, from: state, out: 0 });
    else if (top && i === top.end) {
      state |= top.out;
      inside.pop();
    } else if (top && c === "," && commaOf.get(i) === top.at) {
      top.out |= state;
      state = top.from;
    } else if (list && w.slice(i + 1, list.end).includes("..")) {
      const [low, high] = w.slice(i + 1, list.end).split("..");
      if (low.length === 1 && high.length === 1 && !/\d/.test(low + high)) {
        const [a, b] = low < high ? [low, high] : [high, low];
        // `{A..z}` holds the signs between the capitals and the small letters too.
        state = step(state, (x) => (x >= a && x <= b) || !/[a-z\d]/i.test(x));
      } else {
        let reached = 0;
        for (let s = step(state, (x) => /[-+\d]/.test(x)), k = 0; k <= n.length; k++, s = step(s, (x) => /[-+\d]/.test(x))) reached |= s;
        state = reached;
      }
      i = list.end;
    } else if (c === "/") {
      if (state & FULL) return true;
      state = 1;
    } else if (c === "*" || c === "?") {
      for (let k = 0; k < n.length; k++) if (state & (1 << k) && (k > 0 || dots || n[0] !== ".")) state |= 1 << (k + 1);
      state |= LOST;
    } else if (c === "\\") state |= LOST;
    else state = step(state, (x) => x === c);
  }
  return (state & FULL) !== 0;
}

/** At most this many spliced forms braceSplices makes for one word; past it every list is read as `*` only. */
const BRACE_SPLICES_MAX = 512;

/** The brace expressions of a word at its top level, as braceExpand finds them: where each opens and closes, its alternatives. */
function braceGroups(w: string): { start: number; end: number; alts: string[] | null }[] {
  const out: { start: number; end: number; alts: string[] | null }[] = [];
  for (let i = 0; i < w.length; i++) {
    if (w[i] !== "{" || (i > 0 && w[i - 1] === "$")) continue;
    let depth = 1;
    const commas: number[] = [];
    let end = -1;
    for (let j = i + 1; j < w.length; j++) {
      const c = w[j];
      if (c === "$" && w[j + 1] === "{") {
        let d = 1;
        let k = j + 2;
        for (; k < w.length && d > 0; k++) {
          if (w[k] === "{") d++;
          else if (w[k] === "}") d--;
        }
        j = k - 1;
        continue;
      }
      if (c === "{") depth++;
      else if (c === "}" && --depth === 0) {
        end = j;
        break;
      } else if (c === "," && depth === 1) commas.push(j);
    }
    if (end < 0) continue;
    const inner = w.slice(i + 1, end);
    if (commas.length) {
      const alts: string[] = [];
      let from = i + 1;
      for (const k of [...commas, end]) {
        alts.push(w.slice(from, k));
        from = k + 1;
      }
      out.push({ start: i, end, alts });
      i = end;
    } else if (/^(?:[-+]?\d+\.\.[-+]?\d+|[A-Za-z]\.\.[A-Za-z])(?:\.\.[-+]?\d+)?$/.test(inner)) {
      // A sequence makes letters or numbers only: read as `*`.
      out.push({ start: i, end, alts: null });
      i = end;
    }
  }
  return out;
}

/** A word with every brace expression in it (nested too) read as `*`. */
function starBraces(w: string): string {
  let out = w;
  for (let guard = 0; guard < 32; guard++) {
    const g = braceGroups(out);
    if (!g.length) break;
    let next = "";
    let from = 0;
    for (const x of g) {
      next += `${out.slice(from, x.start)}${x.alts === null ? ANY_SEQUENCE : ANY_LIST}`;
      from = x.end + 1;
    }
    out = next + out.slice(from);
  }
  return out;
}

/**
 * The word once per alternative of each top-level list, with the other lists read as `*`; and once with every list read
 * as `*` when that does not cover every alternative (a sequence, more than BRACE_SPLICES_MAX alternatives, no list
 * braceGroups can name).
 */
function braceSplices(word: string): string[] {
  const groups = braceGroups(word);
  const out: string[] = [];
  let whole = !groups.length || groups.some((g) => g.alts === null);
  for (let gi = 0; gi < groups.length && !whole; gi++) {
    for (const alt of groups[gi].alts ?? []) {
      if (out.length >= BRACE_SPLICES_MAX) {
        whole = true;
        break;
      }
      let w = "";
      let from = 0;
      groups.forEach((g, k) => {
        w += word.slice(from, g.start) + (k === gi ? starBraces(alt) : g.alts === null ? ANY_SEQUENCE : ANY_LIST);
        from = g.end + 1;
      });
      out.push(w + word.slice(from));
    }
  }
  return whole ? [starBraces(word), ...out] : out;
}

/**
 * The text with each `$"` outside quotes read as `"`: bash's locale string `$"..."` is the text it holds. A `$"` inside
 * single or double quotes is left as written (there `$` is a plain character).
 */
function localeQuotes(text: string): string {
  if (!text.includes('$"')) return text;
  let out = "";
  let quote: null | "'" | '"' = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote === "'") {
      if (c === "'") quote = null;
      out += c;
      continue;
    }
    if (c === "\\" && i + 1 < text.length) {
      out += c + text[++i];
      continue;
    }
    if (quote === '"') {
      if (c === '"') quote = null;
      out += c;
      continue;
    }
    if (c === "$" && text[i + 1] === '"') continue;
    if (c === "$" && text[i + 1] === "'") {
      // `$'...'` holds its own escaped quotes (`$'\''`).
      const end = dollarQuoteEnd(text, i + 2);
      out += text.slice(i, end + 1);
      i = end;
      continue;
    }
    if (c === "'" || c === '"') quote = c;
    out += c;
  }
  return out;
}

/** Programs that change the folder later commands run in (POSIX shells, cmd and PowerShell). */
export const CD_PROGRAMS: ReadonlySet<string> = new Set(["cd", "pushd", "chdir", "set-location", "sl", "push-location"]);
/** How many folders tamperReasonIn follows a command into; past it the rest are lost. */
const CD_DIRS_MAX = 16;

/** What followCd knows of OLDPWD and PWD in one call (R3-30). */
export interface CdFollow {
  /**
   * A `cd` was read earlier in the call, so OLDPWD may be a folder already in `dirs`. It may also be the folder the
   * shell had before the call: that `cd` may have failed, been skipped (`false && cd x`), or run in a subshell, a
   * command substitution, a pipeline or a function body, none of which changes this shell's OLDPWD (F1-69).
   */
  seen: boolean;
  /** PWD is named in the call: assigned, exported or read in a way Align may not follow. */
  pwdNamed: boolean;
  /** The values `OLDPWD=<value>` assigns in the call, as written. */
  oldpwd: string[];
}

/**
 * Add to `dirs` every folder `cd <args>` may move to from each folder in it: the user's home for a bare `cd`, the
 * target (with `~` and the home variables written out) resolved from each folder, and for a glob the supervision home
 * when the glob can name it (`cd ~/.al*`). True when the folder cannot be followed (a variable, a substitution, a
 * relative target from an unknown folder, too many folders). A redirection word and its target are not the folder (`cd
 * 2>/dev/null ~`), and a brace list moves to any folder it expands to (R2-20); one with more words than braceExpand gives
 * is lost (R3-31). `cdpath`: CDPATH is set in the call, so a relative target that does not start with `.` or `..` as a
 * whole part may be found under any folder it lists: lost, and the supervision home itself when the target names the
 * home's folder (`export CDPATH=~; cd .align-local`). `cd -` and `~-` go to OLDPWD (R3-30): always lost, as OLDPWD may
 * be the folder the shell had before the call even after a `cd` of it (F1-69); the folders already in `dirs` after an
 * earlier `cd`, and with OLDPWD assigned in the call each value it is given, are followed too; `~+` is
 * the current folder unless PWD is named in the call; a folder stack entry (`pushd +1`, `~2`) is lost; and two operands
 * (zsh's `cd OLD NEW`, which puts NEW for OLD in the folder's path) move to each folder with OLD replaced, and are lost.
 */
export function followCd(
  args: readonly string[], dirs: Set<string | null>, ctx: TamperContext, forms: HomeForms, P: PathRules, cdpath = false,
  st: CdFollow = { seen: false, pwdNamed: false, oldpwd: [] }, program = "cd",
): boolean {
  const operands: string[] = [];
  let options = true;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const r = CD_REDIRECT.exec(a);
    if (r) {
      if (r[3] === "") i++;
      continue;
    }
    if (/^-(?:path|literalpath)$/i.test(a)) {
      if (args[i + 1] !== undefined) operands.push(args[++i]);
      continue;
    }
    if (options && a === "--") {
      options = false;
      continue;
    }
    if (a === "-" || /^[+-]\d+$/.test(a) || !options || (!a.startsWith("-") && !/^\/d$/i.test(a))) operands.push(a);
  }
  const add = (d: string): boolean => {
    if (dirs.has(d)) return false;
    if (dirs.size >= CD_DIRS_MAX) return true;
    dirs.add(d);
    return false;
  };
  const target = operands[0];
  if (operands.length > 1) {
    // zsh: `cd OLD NEW` moves to the current folder with its first OLD replaced by NEW (bash refuses two operands).
    const [from, to] = operands;
    if (/[$`~*?[{]/.test(from + to)) return true;
    for (const dir of [...dirs]) if (dir !== null && dir.includes(from)) add(P.resolve(dir.replace(from, to)));
    return true;
  }
  // A folder stack entry (`pushd +1`, `cd -2`, `~3`): folders Align does not follow.
  if (target !== undefined && (/^[+-]\d+$/.test(target) || /^~[+-]?\d+(?=$|[\\/])/.test(target))) return true;
  if (target === "-" || (target !== undefined && /^~-(?=$|[\\/])/.test(target))) {
    const rest = target === "-" ? "" : target.slice(2);
    // After a cd of this call OLDPWD may be one of the folders already followed, and with OLDPWD assigned in the call
    // each value it is given: those are followed. The folder is lost all the same: OLDPWD may still be the one the shell
    // had before the call (CdFollow.seen, F1-69: `(cd /tmp); cd -`, `cd /tmp | true; cd -`, `cd /missing; cd -`).
    if (st.seen) for (const dir of [...dirs]) if (dir !== null && rest) add(P.resolve(dir, `.${rest}`));
    for (const v of st.oldpwd) {
      const w = expandWord(v, ctx).replace(/^["']|["']$/g, "");
      if (!w || /[$`%]/.test(w)) continue;
      for (const dir of [...dirs]) {
        const base = P.isAbsolute(w) ? P.resolve(w) : dir !== null ? P.resolve(dir, w) : null;
        if (base !== null) add(rest ? P.resolve(base, `.${rest}`) : base);
      }
    }
    return true;
  }
  if (target !== undefined && /^~\+(?=$|[\\/])/.test(target)) {
    if (st.pwdNamed) return true;
    const rest = target.slice(2);
    let lost = false;
    for (const dir of [...dirs]) if (dir !== null && rest) lost = add(P.resolve(dir, `.${rest}`)) || lost;
    return lost;
  }
  if (target === undefined) return program === "pushd" || !ctx.userHome ? true : add(P.resolve(ctx.userHome));
  if (target === "~") return ctx.userHome ? add(P.resolve(ctx.userHome)) : true;
  let lost = false;
  const homeName = P.basename(P.resolve(ctx.home));
  const info = target.includes("{") ? braceExpandInfo(target) : null;
  const expanded = info ? info.words : null;
  if (info?.truncated) lost = true;
  for (const t of expanded && expanded.length ? expanded : [target]) {
    const w = expandWord(t, ctx).replace(/^["']|["']$/g, "");
    if (!w || /[$`%]/.test(w)) {
      lost = true;
      continue;
    }
    if (cdpath && !P.isAbsolute(w) && !/^\.\.?(?:[\\/]|$)/.test(w)) {
      lost = true;
      if (namesHomeFolder(w, homeName, ctx, forms, P)) lost = add(P.resolve(ctx.home)) || lost;
    }
    for (const dir of [...dirs]) {
      if (/[*?[]/.test(w)) {
        // A glob moves to whatever it matches: the supervision home when it can name it, else a folder not known.
        if (globNamesHome(w, { ...ctx, cwd: dir }, forms, P)) lost = add(P.resolve(ctx.home)) || lost;
        else lost = true;
        continue;
      }
      if (dir === null && !P.isAbsolute(w)) { lost = true; continue; }
      const raw = rawPath(dir, w, P);
      // Longer than any folder can be (`cd a` a few thousand times): not one Align follows.
      if (raw.length > PATH_MAX) { lost = true; continue; }
      lost = add(P.resolve(raw)) || lost;
      const real = physical(raw, P);
      if (real) lost = add(real) || lost;
    }
  }
  return lost;
}

/** A redirection word in a `cd` command: an optional descriptor, the operator, then its target when attached. */
const CD_REDIRECT = /^(\d*|&)?(<<<|<<-?|<>|<&|>&|&>>?|>>|>\||<|>)([\s\S]*)$/;

/**
 * What braceSplices puts for a brace expression it reads as a glob: a list (any text, also an empty one or one that
 * starts with a dot) and a sequence (letters, digits and signs, never a dot).
 */
const ANY_LIST = "\u0001";
const ANY_SEQUENCE = "\u0002";
/** A glob character (`*`, `?`, `[`) or one of the two above. */
export const GLOB_CHAR = /[*?[\u0001\u0002]/;

/**
 * Whether the shell may make a glob in a call match a name that starts with a dot (F1-3): bash's dotglob or a
 * GLOBIGNORE, zsh's GLOB_DOTS (any case, underscores ignored) or a zsh glob qualifier with `D` (`*(D)`, `*(#qD/)`), or
 * PowerShell, whose globs have no such rule.
 */
function dotsMatch(text: string): boolean {
  return /dotglob|globdots|globignore|pwsh|powershell/i.test(text.replace(/_/g, "")) || /\S\((?:#q)?[^()\s]*D[^()\s]*\)/.test(text);
}

/** A `*` or `?` in quotes or after a backslash: a pattern the shell leaves for the program to match. */
const QUOTED_GLOB = /'[^'\n]*(?<!\$)[*?][^'\n]*'|"[^"\n]*(?<!\$)[*?][^"\n]*"|\\[*?]/;
/** Programs that match a pattern they are given themselves, a leading dot included, and remove or copy what it matches. */
const OWN_PATTERN_PROGRAMS: ReadonlySet<string> = new Set(["find", "gfind", "bfs", "fd", "fdfind", "rsync"]);

/**
 * Whether a program matches the quoted patterns it is given by its own rules, under which `*` matches a leading dot
 * (`find . -name '*lign*' -delete`, `rsync --include '*lign*'`, git's clean with a pathspec): its words are then read
 * with dots matched (F1-3).
 */
function ownPatterns(p: { program: string; args: string[] } | null, quotedGlob: () => boolean): boolean {
  if (p === null) return false;
  // The program first: the text test reads the whole call, so it runs once a call and only for these programs (F1-47).
  return (OWN_PATTERN_PROGRAMS.has(p.program) || ((p.program === "git" || p.program === "hub") && p.args.includes("clean"))) && quotedGlob();
}

/**
 * Whether one path part of a glob matches `name`: `*` and ANY_LIST any text, `?` one character, `[...]` a class, ANY_SEQUENCE
 * text with no dot. As the shell expands a glob (bash and zsh without dotglob or GLOB_DOTS, POSIX), `*`, `?` and a
 * class never match a dot at the start of a name (F1-3): `dots` false reads it so. A part that starts with a dot or
 * ANY_LIST, holds a `(` (a zsh qualifier such as `(D)`, an extended glob) or starts with a class that lists `.` (POSIX
 * leaves that one unspecified) may match one all the same (fail closed).
 */
export function globPart(part: string, name: string, dots = true): boolean {
  const lead = dots || part.startsWith(".") || part.startsWith(ANY_LIST) || part.includes("(") || /^\[(?![!^])[^\]]*\./.test(part);
  if (!lead && name.startsWith(".")) return false;
  // Every place in the name the pattern read so far can end at. No regular expression: a script of 64 KB read as one
  // word made one too large to build, and the error let the call past every lock.
  let at = [0];
  let noClose = false;
  const step = (one: (c: string) => boolean): void => { at = at.filter((k) => k < name.length && one(name[k])).map((k) => k + 1); };
  for (let i = 0; i < part.length && at.length; i++) {
    const c = part[i];
    if (c === "*" || c === ANY_LIST) {
      const from = at[0];
      at = Array.from({ length: name.length - from + 1 }, (_, k) => from + k);
    } else if (c === ANY_SEQUENCE) {
      const all = new Set<number>();
      for (const k of at) for (let n = k; !all.has(n); n++) {
        all.add(n);
        if (n >= name.length || "./\\".includes(name[n])) break;
      }
      at = [...all].sort((a, b) => a - b);
    } else if (c === "?") step(() => true);
    else if (c === "[" && !noClose) {
      const close = classEnd(part, i);
      if (close < 0) {
        noClose = true;
        step((x) => x === "[");
      } else {
        const body = part.slice(i + 1, close);
        step((x) => inClass(body, x));
        i = close;
      }
    } else step((x) => x === c);
  }
  return at.includes(name.length);
}

/** Where the `]` that ends the class opened at `open` is (`[[:alpha:]x]` ends at the last one), or -1. */
function classEnd(part: string, open: number): number {
  const named = /^\[[!^]?\[([:.=])/.exec(part.slice(open, open + 4));
  const end = named ? part.indexOf(`${named[1]}]`, open + 3) : -1;
  const from = end >= 0 ? end + 2 : open + 2;
  return part.indexOf("]", from);
}

/** Whether a class (`a-z`, `!x`, `^x`) holds `c`. A named class (`[:alpha:]`) or a range written backwards may hold any. */
function inClass(body: string, c: string): boolean {
  if (/\[[:.=]/.test(body)) return true;
  const not = body[0] === "!" || body[0] === "^";
  for (let k = not ? 1 : 0; k < body.length; k++) {
    const low = body[k];
    const high = body[k + 1] === "-" && k + 2 < body.length ? body[(k += 2)] : low;
    if (low > high) return true;
    if (c >= low && c <= high) return !not;
  }
  return not;
}

/** Whether a glob may match a leading dot where `ctx` reads it: dotsMatch said so, a caller did not say, or Windows. */
const dotsIn = (ctx: TamperContext, forms: HomeForms): boolean => ctx.dotglob !== false || forms.win;

/**
 * Whether a word with a glob (`*`, `?`, `[...]`) can name the folder of `forms` or a path under it: its parts, with
 * `~` and the home variables written out and taken from the word's folder when relative, match the folder's parts one
 * by one (`~/.al*`, `~/.align-*` + `/mission-locks.json`, `/u/*` + `/.align-local`).
 */
function globNamesHome(word: string, ctx: TamperContext, forms: HomeForms, P: PathRules): boolean {
  if (typeof word !== "string" || !GLOB_CHAR.test(word)) return false;
  let w = expandWord(word, ctx).replace(/^["']|["']$/g, "");
  if (!w || !GLOB_CHAR.test(w) || w.startsWith("-") || /[$`]/.test(w)) return false;
  if (!P.isAbsolute(w)) {
    if (!ctx.cwd) return false;
    w = P.join(ctx.cwd, w);
  }
  const sep = forms.win ? "\\" : "/";
  const a = (forms.win ? winText(w) : forms.fold ? w.toLowerCase() : w).split(sep).filter((x) => x !== "" && x !== ".");
  const dots = dotsIn(ctx, forms);
  for (const f of forms.forms) {
    const parts = f.split(sep).filter((x) => x !== "");
    if (a.length < parts.length) continue;
    if (parts.every((part, k) => (GLOB_CHAR.test(a[k]) ? globPart(a[k], part, dots) : a[k] === part))) return true;
  }
  return false;
}

/**
 * For a command after a `cd` Align cannot follow: whether a relative word has a part that is (or as a glob can be) the
 * supervision home's own folder name (`.align-local/mission-locks.json`, `.al*`). `absolute`: an absolute word counts
 * too (a brace list Align could not expand in full, R3-31).
 */
function namesHomeFolder(word: string, name: string, ctx: TamperContext, forms: HomeForms, P: PathRules, absolute = false): boolean {
  const w = expandWord(word, ctx).replace(/^["']|["']$/g, "");
  if (!w || w.startsWith("-") || (P.isAbsolute(w) && !absolute) || !name) return false;
  const n = forms.fold || forms.win ? name.toLowerCase() : name;
  const dots = dotsIn(ctx, forms);
  return w.split(/[\\/]/).some((part) => {
    const x = forms.fold || forms.win ? part.toLowerCase() : part;
    return x === n || (GLOB_CHAR.test(x) && globPart(x, n, dots));
  });
}

/**
 * The string values of MCP arguments with the argument name each is under (an array's items under the array's name),
 * path-like names first, at most MCP_STRINGS_MAX of at most MCP_STRING_CHARS each.
 */
export function argStrings(args: unknown): { key: string; value: string }[] {
  const first: { key: string; value: string }[] = [];
  const rest: { key: string; value: string }[] = [];
  let seen = 0;
  const walk = (v: unknown, key: string, depth: number): void => {
    if (seen >= MCP_STRINGS_MAX * 4 || depth > MCP_DEPTH_MAX || v === null || v === undefined) return;
    if (typeof v === "string") {
      seen++;
      if (v) (PATH_KEY.test(key) ? first : rest).push({ key, value: v.length > MCP_STRING_CHARS ? v.slice(0, MCP_STRING_CHARS) : v });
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

/**
 * Tools that only look at the folder they are given, by the verb their name starts with: a tree, its size, a file's
 * details, a hash, a diff (F1-66). Given the supervision home itself they write nothing there, as `tree` and `du` in a
 * shell do not. READ_VERBS tools are exempt from every check already.
 */
const MCP_HOME_READS = /^(?:directory_tree|tree|stat|info|file_info|exists|count|size|du|disk_usage|ls|cat|head|tail|view|show|inspect|diff|compare|hash|checksum|grep|glob|walk|scan|preview)(?:_|$)/;
/** Tools that copy, by verb: what they are given as the source is only read (homeRule reads a shell copy the same way). */
const MCP_COPIES = /^(?:copy|cp|duplicate|backup)(?:_|$)/;
/** Argument names (lower case, `_` and `-` dropped) that name what a copy reads from. */
const MCP_SOURCE_KEYS: ReadonlySet<string> = new Set([
  "source", "src", "from", "sources", "sourcepath", "sourcepaths", "sourcedir", "sourcedirectory", "sourcefile", "frompath", "input", "inputpath", "origin",
]);

/**
 * What an MCP call's arguments name under `root` (with the service files when `services`), or null. `parent`: an
 * argument that names exactly that folder (the supervision home, for the approval key folder) counts too, as
 * HOME_ITSELF: a tool that does not read and is given the folder itself may move, replace or fill it (R3-56). That
 * rule leaves out a tool that only looks at the folder (MCP_HOME_READS) and the source of a copy (MCP_COPIES,
 * MCP_SOURCE_KEYS), as the shell home rule does (F1-66); any other argument of a copy still counts.
 */
function mcpTamperReasonIn(
  toolName: string | null | undefined, toolInput: unknown, ctx: TamperContext, root: string, services: boolean, parent: string | null = null,
): string | null {
  const call = mcpCall(toolName, toolInput);
  if (!call) return null;
  const tool = normalizeToolName(call.tool.slice(Math.max(call.tool.lastIndexOf("/"), call.tool.lastIndexOf(".")) + 1));
  if (READ_VERBS.test(tool)) return null;
  const platform = ctx.platform ?? process.platform;
  const forms = homeForms(root, platform);
  const parentForms = parent && !MCP_HOME_READS.test(tool) ? homeForms(parent, platform) : null;
  const copies = MCP_COPIES.test(tool);
  const P = pathsOf(platform);
  const cwdInside = !!ctx.cwd && insideHome(ctx.cwd, forms, P);
  for (const { key, value: s } of argStrings(call.args)) {
    let what = tamperedWord(s, ctx, forms, cwdInside, services);
    if (!what) {
      // An absolute path with `..` steps or doubled separators that only resolves into the home.
      const w = expandWord(s, ctx);
      if (P.isAbsolute(w) && insideHome(w, forms, P)) what = "the supervision folder";
    }
    const source = copies && MCP_SOURCE_KEYS.has(key.toLowerCase().replace(/[_-]/g, ""));
    if (!what && parentForms && !source && isFolder(s, ctx, parentForms, P)) what = HOME_ITSELF;
    if (what) return what;
  }
  return null;
}
