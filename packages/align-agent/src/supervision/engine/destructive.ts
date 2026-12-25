// Destructive shell commands (PLAN PR 3 task 3, B1 `engine/destructive.ts`): the commands a `deny_destructive_shell`
// boundary refuses, and that the mode table counts as the `destructive` capability. They are a recursive `rm` (`-r`
// alone is enough: an agent shell has no terminal, so rm does not ask) outside the folders anyone can regenerate
// (DEFAULT_RM_ALLOW), `git reset --hard`, `git clean -f` (or with clean.requireForce off), discarding every change with
// `git checkout .`, a force push or a branch delete on a protected branch (DEFAULT_PROTECTED_BRANCHES), `find ...
// -delete` from a root folder, and `DROP TABLE` through sqlite3.
//
// Pure: no I/O, nothing run, no clock. The command line is read with the shell's own quoting rules, then every command
// hidden inside another one is read too: pseudo-terminal, keystroke and interpreter wrappers (`bash -c '...'`,
// `script -q /dev/null ...`, `tmux send-keys`, through engine/shell-unwrap.ts nestedCommands), argv wrappers (`sudo`,
// `env`, `timeout`, `nice`, `xargs`, ...), command substitutions, `env -S` strings and the remote command of `ssh`.
// PowerShell `Remove-Item -Recurse` and cmd `rd /s /q` count as `rm -rf`.
//
// Best effort, as the plan's known limits say: a variable or an alias can hide a program, and a script file is not
// read. Where a target cannot be known (a variable, a glob at the top of a path, `~` with no home, a path that cannot
// be placed relative to the working folder, file names read from stdin by `xargs`), the command counts as destructive.
// A command too long or too deeply nested to read in full counts too: it gives one rm_recursive_force hit with no
// target and the segment TOO_LONG_SEGMENT.
import path from "node:path";
import { braceExpand, CD_PROGRAMS, cdOperand, cdStep, type DirStack, gateText, newDirStack, lineParts, type OpPart, pipeFilter, scanHeredocs, shellLeadEnd, splitOps, splitOpsWindows, sshHost } from "./commands.ts";
import { cliAuditDestroyMatch, cliHarnessOf } from "./cli-guards.ts";
import { backtickText, closedBacktick, commandSubAt, decodeShellEscapes, dollarQuoteEnd, expansionEnd, funsubAt, funsubText, heredocSubstitutions, nestedCommandsInfo, sourcedTexts, tooTangled, wslCommandText } from "./shell-unwrap.ts";
import { gnuBase } from "./tree-writers.ts";

// ---- Types and defaults (plans/pr3.md section 3, destructive.ts) ---------------------------------------------------

export type DestructiveRule =
  | "rm_recursive_force"
  | "git_reset_hard"
  | "git_clean_force"
  | "git_force_push_protected"
  | "git_push_delete_protected"
  | "git_branch_delete_protected"
  | "git_checkout_discard_all"
  | "find_delete_root"
  | "sqlite_drop_table"
  | "cli_audit_destroy";

/** One destructive command: the rule it broke, the command text (at most 300 characters) and what it would destroy. */
export interface DestructiveHit {
  readonly rule: DestructiveRule;
  readonly segment: string;
  readonly target: string | null;
  /**
   * The folder the command ran in (after `cd`, and `git -C` for git), null when it is not known. A boundary limited to
   * some repositories applies when this folder or the target is inside one of them, and fails closed on null.
   */
  readonly cwd?: string | null;
}

export interface DestructiveContext {
  /** The folder the command runs in (absolute), or null when unknown. */
  readonly cwd: string | null;
  /** The working tree root of the repository at cwd, or null. Deleting it or a folder above it always counts. */
  readonly repo_root: string | null;
  /** The person's home folder, or null. `~` with no home counts as unknown. */
  readonly home: string | null;
  /** Branch names a force push or a branch delete must not touch. `*` matches any characters. */
  readonly protectedBranches: readonly string[];
  /** Folder names `rm -rf` may delete inside cwd (a target inside one of them is allowed too). */
  readonly rmAllow: readonly string[];
  /**
   * The branch checked out where the command runs, when the caller knows it. A force push that names no branch pushes
   * this one; when it is not given (or the command switches branch or folder first), such a push counts as touching a
   * protected branch.
   */
  readonly branch?: string | null;
  /**
   * The operating system the command runs on, when the caller knows it. On darwin and win32 folder names are compared
   * without case, as the default file systems there ignore it (platformAdapter pathKey in platform/os.ts does the same).
   */
  readonly platform?: NodeJS.Platform | null;
}

export const DEFAULT_PROTECTED_BRANCHES: readonly string[] = Object.freeze(["main", "master"]);
export const DEFAULT_RM_ALLOW: readonly string[] = Object.freeze(["node_modules", "dist", "build", ".next", "target", "__pycache__", "coverage", ".cache"]);

// ---- Limits --------------------------------------------------------------------------------------------------------

/** Texts longer than this are read as their first and last HALF_TEXT characters. */
const MAX_TEXT = 512 * 1024;
const HALF_TEXT = 256 * 1024;
/** How deep substitutions, `env -S`, `ssh` and the like are followed (nestedCommands does its own depth). */
const MAX_DEPTH = 4;
/** Texts read per call, so a pathological command line cannot slow a hook down. */
const MAX_TEXTS = 64;
const MAX_HITS = 32;
/** Substitutions read per text. */
const MAX_SUBSTITUTIONS = 16;
const SEGMENT_MAX = 300;
const TARGET_MAX = 300;
/**
 * Heredoc operators (`<<`) read per text: matching heredocs costs time that grows with their count times the text's
 * length, so a text with more fails closed and is read without its heredocs.
 */
const MAX_HEREDOCS = 32;
/** `cd` steps followed per call; after that the folder is unknown (each step resolves a longer path). */
const MAX_CDS = 64;
/** Distinct folder and branch states the nested commands of a call are read in. */
const MAX_PLACES = 4;

/**
 * The segment of the hit given for a command that could not be read in full: longer than the read limit, more inner
 * commands than are read per call, or nested deeper than followed. Its rule is rm_recursive_force and its target null.
 */
export const TOO_LONG_SEGMENT = "command too long to check";

/**
 * Every destructive command in a command line, in the order found, without duplicates. Commands inside wrappers,
 * substitutions and `ssh` count. Never throws: a reader fault keeps the hits found so far. A command that cannot be
 * read in full fails closed with a TOO_LONG_SEGMENT hit. A missing or malformed context reads as unknown folders and
 * the default branch and folder lists.
 */
export function destructiveShell(cmd: string, ctx: DestructiveContext): DestructiveHit[] {
  if (typeof cmd !== "string" || !cmd.trim()) return [];
  const c = cleanContext(ctx);
  const run = new Run(c);
  if (tooTangled(cmd)) {
    run.tooLong();
    return run.hits;
  }
  try {
    run.text(cmd, c, 0);
    const nested = nestedCommandsInfo(cmd);
    if (nested.truncated) run.tooLong();
    // A nested command may run after a `cd`, `git checkout` or `git switch` in the outer line: read it in every
    // folder and branch the outer line passed through (an unknown branch when there were too many). The nested texts
    // of a command `env -C` or `sudo -D` moved were read in its folder already (Run.piece, R3-33): when that command is
    // written once in the line, its texts are left out here, so they are not also read from the line's folders.
    const places = run.placesFor(c);
    const rest = run.withoutMovedPieces(cmd);
    const texts = rest === cmd ? nested.texts : nestedCommandsInfo(rest).texts;
    for (const inner of texts) for (const pc of places) run.text(inner, pc, 1);
  } catch {
    // What was found stays found, and a command the reader could not finish fails closed: it may hide a deletion.
    run.tooLong();
  }
  return run.hits;
}

/**
 * The context with every field of the right type: a missing or malformed folder reads as unknown, and a missing or
 * malformed list as the default list (DEFAULT_PROTECTED_BRANCHES, DEFAULT_RM_ALLOW), so a bad context fails closed.
 */
function cleanContext(given: DestructiveContext | null | undefined): DestructiveContext {
  const ctx = (given && typeof given === "object" ? given : {}) as Partial<Record<keyof DestructiveContext, unknown>>;
  const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
  const names = (v: unknown, fallback: readonly string[]): readonly string[] =>
    Array.isArray(v) ? v.filter((n): n is string => typeof n === "string" && n.length > 0) : fallback;
  return {
    cwd: str(ctx.cwd),
    repo_root: str(ctx.repo_root),
    home: str(ctx.home),
    protectedBranches: names(ctx.protectedBranches, DEFAULT_PROTECTED_BRANCHES),
    rmAllow: names(ctx.rmAllow, DEFAULT_RM_ALLOW),
    branch: str(ctx.branch),
    platform: str(ctx.platform) as NodeJS.Platform | null,
  };
}

/** True when folder names are compared without case: Windows paths always, and darwin when the context says so. */
const foldOf = (ctx: DestructiveContext): boolean => ctx.platform === "darwin" || ctx.platform === "win32";

// ---- Reading words -------------------------------------------------------------------------------------------------

interface Word {
  /** The word as the program receives it: quotes removed, escapes applied. */
  readonly text: string;
  /** The word as written. */
  readonly raw: string;
  /** Holds something the shell fills in: `$VAR`, `${...}`, `$(...)`, backticks, `%VAR%`. */
  readonly expand: boolean;
  /** Holds an unquoted `*`, `?`, `[...]` or a brace list `{a,b}` / `{1..3}`. */
  readonly glob: boolean;
  /** Holds an unquoted brace list `{a,b}` or sequence `{1..3}`, which the shell always expands (also inside a path). */
  readonly brace: boolean;
  /** Starts with an unquoted `~`. */
  readonly tilde: boolean;
  /** Starts with an unquoted redirection operator (`>`, `2>`, `<<<`, `&>`, ...). */
  readonly redirect: boolean;
}

const EXPANDS_AFTER_DOLLAR = /[A-Za-z_{(@*#?!$0-9-]/;

/**
 * The words of one simple command. `literalBackslash` reads a backslash as an ordinary character, as cmd.exe and
 * PowerShell do with `C:\path`; otherwise it escapes the next character, as in a POSIX shell.
 */
function readWords(seg: string, literalBackslash: boolean): Word[] {
  const out: Word[] = [];
  let text = "";
  let start = -1;
  let started = false;
  let expand = false;
  let glob = false;
  let brace = false;
  let tilde = false;
  let redirect = false;
  let quote: "'" | '"' | null = null;
  const begin = (i: number) => {
    if (!started) {
      started = true;
      start = i;
    }
  };
  const end = (i: number) => {
    if (started) out.push({ text, raw: seg.slice(start, i), expand, glob, brace, tilde, redirect });
    text = "";
    started = false;
    expand = glob = brace = tilde = redirect = false;
  };
  for (let i = 0; i < seg.length; i++) {
    const c = seg[i];
    if (quote === "'") {
      if (c === "'") quote = null;
      else text += c;
      continue;
    }
    if (quote === '"') {
      if (c === '"') quote = null;
      else if (c === "\\" && !literalBackslash && i + 1 < seg.length && '$`"\\\n'.includes(seg[i + 1])) text += seg[++i];
      else if (!literalBackslash && ((c === "$" && (seg[i + 1] === "(" || seg[i + 1] === "{")) || c === "`")) {
        // A substitution inside double quotes has quotes of its own (`"$(echo "it's")"`): it stays in the word whole.
        const close = expansionEnd(seg, i);
        text += seg.slice(i, close + 1);
        expand = true;
        i = close;
      } else {
        if ((c === "$" && EXPANDS_AFTER_DOLLAR.test(seg[i + 1] ?? "")) || c === "`") expand = true;
        // cmd.exe fills in %VAR% inside double quotes too.
        else if (c === "%" && literalBackslash && /^%[A-Za-z_][A-Za-z0-9_]*%/.test(seg.slice(i))) expand = true;
        text += c;
      }
      continue;
    }
    if (c === " " || c === "\t" || c === "\n" || c === "\r") {
      end(i);
      continue;
    }
    if (c === "\\" && !literalBackslash) {
      begin(i);
      if (i + 1 < seg.length) text += seg[++i];
      continue;
    }
    if (c === "'" || c === '"') {
      begin(i);
      quote = c;
      continue;
    }
    if (c === "&" && seg[i + 1] === ">" && !(redirect && /^(?:\d*|&)?[<>]+$/.test(text))) {
      // `&>` and `&>>` are a redirection after a word too: bash and zsh read `rm&>/dev/null -rf ~` as `rm -rf ~
      // &>/dev/null` (F1-6). The word before ends; the `&` starts the redirection word (a `>&` keeps its `&`).
      if (started) end(i);
      begin(i);
      redirect = true;
      text += c;
      continue;
    }
    if (c === "<" || c === ">") {
      // A redirection starts a word of its own unless what came before is its file descriptor (`2>`, `&>`) or the
      // start of the same operator (`<<`, `<<<`, `>>`).
      if (started && !/^(\d+|&)$/.test(text) && !(redirect && /^(\d*|&)?[<>&]*$/.test(text))) end(i);
      begin(i);
      redirect = true;
      text += c;
      continue;
    }
    if (c === "$" && seg[i + 1] === "'" && !literalBackslash) {
      // $'...': ANSI-C quoting, decoded (\x, octal, \u and \U included), never an expansion.
      begin(i);
      const j = dollarQuoteEnd(seg, i + 2);
      text += decodeShellEscapes(seg.slice(i + 2, j), "dollar");
      i = j;
      continue;
    }
    if (c === "$" && seg[i + 1] === '"' && !literalBackslash) {
      // $"...": a locale-translated string, read as the double-quoted text it holds (`$"rm" -rf ~` runs rm).
      begin(i);
      continue;
    }
    if (!literalBackslash && closedBacktick(seg, i)) {
      // A backtick substitution is one string up to its closing backtick: its quotes open nothing here (R3-9).
      begin(i);
      const close = expansionEnd(seg, i);
      text += seg.slice(i, close + 1);
      expand = true;
      i = close;
      continue;
    }
    if (!started && c === "~") tilde = true;
    begin(i);
    if (c === "$" && (i + 1 >= seg.length || EXPANDS_AFTER_DOLLAR.test(seg[i + 1]))) expand = true;
    else if (c === "`") expand = true;
    else if (c === "%" && literalBackslash && /^%[A-Za-z_][A-Za-z0-9_]*%/.test(seg.slice(i))) expand = true;
    else if (c === "*" || c === "?") glob = true;
    else if (c === "[" && seg.indexOf("]", i + 2) > i) glob = true;
    else if (c === "{") {
      const close = seg.indexOf("}", i + 1);
      const inner = close > i ? seg.slice(i + 1, close) : "";
      if (inner.includes(",") || inner.includes("..")) glob = brace = true;
    }
    text += c;
  }
  end(seg.length);
  return out;
}

/** A plain word, as written, for words made up here. */
const word = (text: string): Word => ({ text, raw: text, expand: false, glob: false, brace: false, tilde: false, redirect: false });

const REDIRECT = /^(\d*|&)?(<<<|<<-?|<>|<&|>&|&>>?|>>|>\||<|>)([\s\S]*)$/;

interface Simple {
  /** Words with redirections removed. */
  readonly words: Word[];
  /** Text given on stdin by a here-string (`<<< text`). */
  readonly hereString: string | null;
  /** Whether stdin comes from a heredoc. */
  readonly heredoc: boolean;
  /** Whether stdin is read from a file or another descriptor (`< answers.txt`, `0<&3`); `< /dev/null` is not. */
  readonly stdinFile: boolean;
}

function simpleCommand(seg: string, literalBackslash: boolean): Simple {
  const all = readWords(seg, literalBackslash);
  const words: Word[] = [];
  let hereString: string | null = null;
  let heredoc = false;
  let stdinFile = false;
  for (let i = 0; i < all.length; i++) {
    const w = all[i];
    const m = w.redirect ? REDIRECT.exec(w.text) : null;
    if (!m) {
      words.push(w);
      continue;
    }
    let rest = m[3];
    if (rest === "" && i + 1 < all.length && m[2] !== ">&" && m[2] !== "<&") rest = all[++i].text;
    if (m[2] === "<<<") hereString = rest;
    else if (m[2].startsWith("<<")) heredoc = true;
    else if ((m[2] === "<" || m[2] === "<>" || m[2] === "<&") && (m[1] === undefined || m[1] === "" || m[1] === "0") && rest !== "/dev/null" && rest !== "-") stdinFile = true;
  }
  return { words, hereString, heredoc, stdinFile };
}

/** Split a segment on a background `&` outside quotes; `&>`, `>&2` and `<&3` are redirections, not splits. */
function splitBackground(seg: string, literalBackslash = false): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: string | null = null;
  for (let i = 0; i < seg.length; i++) {
    const c = seg[i];
    if (c === "\\" && !literalBackslash && quote !== "'" && i + 1 < seg.length) {
      cur += c + seg[++i];
      continue;
    }
    // A substitution inside double quotes keeps its own quotes, and a backtick substitution is read whole (commands.ts
    // splitOps, R3-9).
    if (!literalBackslash && ((quote === '"' && ((c === "$" && (seg[i + 1] === "(" || seg[i + 1] === "{")) || c === "`")) || (quote === null && closedBacktick(seg, i)))) {
      const close = expansionEnd(seg, i);
      cur += seg.slice(i, close + 1);
      i = close;
      continue;
    }
    if (quote) {
      if (c === quote) quote = null;
      cur += c;
      continue;
    }
    if (c === "'" || c === '"') quote = c;
    else if (c === "&" && seg[i - 1] !== ">" && seg[i - 1] !== "<" && seg[i + 1] !== ">") {
      out.push(cur);
      cur = "";
      continue;
    }
    cur += c;
  }
  out.push(cur);
  return out.filter((s) => s.trim());
}

/**
 * The inner texts of `$(...)` and backtick substitutions outside single quotes (`$((...))` arithmetic excluded), inside
 * double quotes and `${...}` too. Each substitution and `${...}` is read with its own quoting (expansionEnd), so a
 * double quote inside one (`"$(echo "it's")"`, `"${x:-"it's"}"`) hides nothing after it.
 */
function substitutions(text: string, depth = 0): { list: string[]; truncated: boolean } {
  const out: string[] = [];
  let truncated = false;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "\\" && quote !== "'") {
      i++;
      continue;
    }
    if (quote === "'") {
      if (c === "'") quote = null;
      continue;
    }
    if (c === '"') {
      quote = quote ? null : '"';
      continue;
    }
    if (c === "'" && !quote) {
      quote = "'";
      continue;
    }
    if (funsubAt(text, i)) {
      // bash 5.3's `${ cmd; }` and `${| cmd; }` run their text as a `$(...)` does (R3-8).
      const close = expansionEnd(text, i);
      if (out.length >= MAX_SUBSTITUTIONS) {
        truncated = true;
        break;
      }
      out.push(funsubText(text, i, close));
      i = close;
      continue;
    }
    if (c === "$" && text[i + 1] === "{") {
      // A `${...}` has quotes of its own; the substitutions inside it run (`${x:-$(rm -rf ~)}`). One that holds no
      // substitution runs nothing, so its nesting does not count toward MAX_DEPTH (`${A:-${B:-${C:-${D:-${E:-x}}}}}`,
      // R3-47).
      const close = expansionEnd(text, i);
      const body = text.slice(i + 2, close);
      if (!/\$\(|`|\$\{[\s|]/.test(body)) {
        i = close;
        continue;
      }
      if (depth >= MAX_DEPTH) truncated = true;
      else {
        const inner = substitutions(body, depth + 1);
        out.push(...inner.list);
        if (inner.truncated) truncated = true;
      }
      i = close;
      continue;
    }
    const sub = commandSubAt(text, i) || c === "`";
    if (out.length >= MAX_SUBSTITUTIONS && sub) {
      truncated = true; // more substitutions than are read per text: the caller fails closed
      break;
    }
    if (sub) {
      const close = expansionEnd(text, i);
      const body = text.slice(i + (c === "`" ? 1 : 2), close);
      out.push(body);
      // A backtick substitution runs its text after bash's unescaping (shell-unwrap backtickText, R3-9).
      if (c === "`") {
        const run = backtickText(body, quote === '"');
        if (run !== body) out.push(run);
      }
      i = close;
    }
  }
  if (out.length > MAX_SUBSTITUTIONS) truncated = true;
  return { list: out.filter((s) => s.trim()), truncated };
}

// ---- Options -------------------------------------------------------------------------------------------------------

interface Opt {
  readonly name: string;
  readonly value: string | null;
}
interface Parsed {
  readonly opts: Opt[];
  readonly pos: Word[];
  /** Words after `--`. */
  readonly tail: Word[];
}

/**
 * Options anywhere in the arguments (as git and GNU tools read them) and the positional words. `values` names the
 * options that take the next word (or the rest of a short cluster) as their value; `--name=value` always does.
 */
function parseOpts(args: readonly Word[], values: ReadonlySet<string>, longs: readonly string[] = []): Parsed {
  const opts: Opt[] = [];
  const pos: Word[] = [];
  const tail: Word[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i].text;
    if (a === "--") {
      tail.push(...args.slice(i + 1));
      break;
    }
    if (a.length < 2 || a[0] !== "-") {
      pos.push(args[i]);
      continue;
    }
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const name = expandLong(eq > 0 ? a.slice(0, eq) : a, longs);
      if (eq > 0) opts.push({ name, value: a.slice(eq + 1) });
      else if (values.has(name)) opts.push({ name, value: args[++i]?.text ?? "" });
      else opts.push({ name, value: null });
      continue;
    }
    if (values.has(a)) {
      opts.push({ name: a, value: args[++i]?.text ?? "" });
      continue;
    }
    for (let k = 1; k < a.length; k++) {
      const flag = `-${a[k]}`;
      if (values.has(flag)) {
        opts.push({ name: flag, value: a.slice(k + 1) || (args[++i]?.text ?? "") });
        break;
      }
      opts.push({ name: flag, value: null });
    }
  }
  return { opts, pos, tail };
}

/**
 * A long option as git reads it: git accepts any unique prefix of a long option (`--ha` is `--hard`, `--forc` is
 * ambiguous and refused), also after `--no-`. `longs` are the subcommand's long options; a name that is not a unique
 * prefix of one of them is returned as written.
 */
function expandLong(name: string, longs: readonly string[]): string {
  if (!longs.length || longs.includes(name)) return name;
  const direct = longs.filter((l) => l.startsWith(name));
  if (direct.length === 1) return direct[0];
  if (direct.length === 0 && name.startsWith("--no-") && name.length > 5) {
    const base = `--${name.slice(5)}`;
    const negated = longs.filter((l) => l.startsWith(base));
    if (negated.length === 1) return `--no-${negated[0].slice(2)}`;
  }
  return name;
}

/** Whether a flag is on: the last of its `on` and `off` spellings wins (`--dry-run --no-dry-run` is not a dry run). */
function flagOn(p: Parsed, on: readonly string[], off: readonly string[]): boolean {
  let state = false;
  for (const o of p.opts) {
    if (on.includes(o.name)) state = true;
    else if (off.includes(o.name)) state = false;
  }
  return state;
}

const has = (p: Parsed, ...names: string[]): boolean => p.opts.some((o) => names.includes(o.name));
const valueOf = (p: Parsed, ...names: string[]): string | null => p.opts.find((o) => names.includes(o.name) && o.value !== null)?.value ?? null;

// ---- Programs and wrappers -----------------------------------------------------------------------------------------

const ENV_ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;

interface WrapperSpec {
  /** Options that take a value. */
  readonly values?: ReadonlySet<string>;
  /** Positional words before the command (timeout's duration, flock's lock file). */
  readonly skip?: number;
  /** Options after which no command runs (`command -v x` only looks x up). */
  readonly stop?: ReadonlySet<string>;
}

const set = (...v: string[]): ReadonlySet<string> => new Set(v);
/** Wrappers that run the rest of their arguments as a command. Wrappers that take a command string are nestedCommands'. */
const WRAPPERS: Readonly<Record<string, WrapperSpec>> = {
  sudo: { values: set("-u", "-g", "-h", "-p", "-C", "-D", "-r", "-t", "-U", "-T", "-R", "--user", "--group", "--host", "--prompt", "--close-from", "--chdir", "--role", "--type", "--other-user", "--command-timeout", "--chroot") },
  doas: { values: set("-u", "-C") },
  env: { values: set("-u", "-C", "-P", "--unset", "--chdir") },
  command: { stop: set("-v", "-V") },
  exec: { values: set("-a") },
  builtin: {},
  nohup: {},
  noglob: {},
  nocorrect: {},
  busybox: {},
  unbuffer: {},
  caffeinate: { values: set("-t", "-w") },
  stdbuf: { values: set("-i", "-o", "-e", "--input", "--output", "--error") },
  nice: { values: set("-n", "--adjustment") },
  ionice: { values: set("-c", "-n", "-p", "-P", "-u", "--class", "--classdata", "--pid", "--pgid", "--uid") },
  time: { values: set("-f", "-o", "--format", "--output") },
  timeout: { values: set("-s", "-k", "--signal", "--kill-after"), skip: 1 },
  chrt: { skip: 1 },
  taskset: { skip: 1 },
  flock: { values: set("-w", "-E", "--timeout", "--wait", "--conflict-exit-code"), skip: 1, stop: set("-c", "--command") },
  xargs: { values: set("-I", "-n", "-P", "-L", "-d", "-E", "-s", "-a", "--max-args", "--max-procs", "--max-lines", "--delimiter", "--eof", "--max-chars", "--arg-file", "--replace") },
  setsid: {},
  chronic: {},
  "systemd-run": { values: set("-p", "--property", "-E", "--setenv", "-M", "--machine", "-H", "--host", "-u", "--unit", "--description", "--slice", "--uid", "--gid", "--nice", "--working-directory", "--service-type", "--on-active", "--on-boot", "--on-startup", "--on-unit-active", "--on-unit-inactive", "--on-calendar", "--timer-property", "--path-property", "--socket-property") },
  unshare: { values: set("-S", "--setuid", "-G", "--setgid", "-R", "--root", "-w", "--wd", "--map-user", "--map-group", "--map-users", "--map-groups", "--propagation", "--setgroups") },
  strace: { values: set("-e", "-o", "-s", "-a", "-b", "-E", "-I", "-O", "-P", "-S", "-u", "-X", "-p", "--output", "--trace", "--signal", "--status", "--attach", "--user") },
  ltrace: { values: set("-e", "-o", "-s", "-a", "-n", "-u", "-p", "-l", "-L", "-x", "-F", "--output", "--library", "--config") },
  // GNU coreutils under Homebrew's g prefix, macOS arch, and other launchers that run the rest of their arguments.
  gtimeout: { values: set("-s", "-k", "--signal", "--kill-after"), skip: 1 },
  gnice: { values: set("-n", "--adjustment") },
  genv: { values: set("-u", "-C", "-P", "--unset", "--chdir") },
  gstdbuf: { values: set("-i", "-o", "-e", "--input", "--output", "--error") },
  arch: { values: set("-arch", "-e", "-d") },
  chroot: { values: set("--userspec", "--groups"), skip: 1 },
  nsenter: { values: set("-t", "--target", "-S", "--setuid", "-G", "--setgid", "-w", "--wd") },
  fakeroot: { values: set("-l", "--lib", "--faked", "-s", "-i") },
  "sandbox-exec": { values: set("-f", "-n", "-p", "-D") },
  proxychains: { values: set("-f") },
  proxychains4: { values: set("-f") },
  tsocks: {},
  torsocks: { values: set("-u", "-p", "-a", "-P", "--user", "--pass", "--address", "--port") },
  cpulimit: { values: set("-l", "--limit", "-c", "--cpu"), stop: set("-p", "--pid", "-e", "--exe", "-P", "--path") },
  runuser: { values: set("-u", "--user", "-g", "--group", "-G", "--supp-group", "-s", "--shell", "-w", "--whitelist-environment"), stop: set("-c", "--command") },
  parallel: { values: set("-j", "--jobs", "-a", "--arg-file", "-S", "--sshlogin", "--joblog", "-N", "-n", "--max-args", "-d", "--delimiter", "-E", "-I", "--replace", "--colsep", "--tmpdir", "--results") },
  // cmd's `call` runs a batch file or command line.
  call: {},
};

/**
 * Package runners that run the command after them (`uv run rm -rf src`, `pnpm exec`, `bundle exec`, `npx`): by program,
 * the subcommand words that run (none for the npx family). engine/commands.ts RUNNERS lists the same runners.
 */
const RUNNER_SUBS: Readonly<Record<string, ReadonlySet<string>>> = {
  pnpm: set("exec", "dlx"), yarn: set("exec", "dlx"), npm: set("exec", "x"), bun: set("x"), uv: set("run"), poetry: set("run"),
  pipenv: set("run"), bundle: set("exec"), hatch: set("run"), pdm: set("run"), rye: set("run"), pixi: set("run"),
};
const RUNNER_ONE = set("npx", "bunx", "pnpx", "uvx");
/** Runner options that take a value. */
const RUNNER_VALUES = set("-p", "--package", "--with", "--python", "--from", "--with-requirements", "--with-editable", "--env-file", "--directory", "--project",
  "--extra", "--group", "--index", "--index-url", "-e", "--env", "--gemfile", "--filter", "-F", "-C", "--dir", "-w", "--workspace", "--node-options", "-m", "--module");
/** Runner options whose value is a command line of its own (`npx -c 'rm -rf src'`, `npm exec --call=...`). */
const RUNNER_CALL = set("-c", "--call");

/**
 * Where the command after a package runner starts: the index of its program word, or the command line given with
 * `-c`/`--call`. Null when `words[i]` is not a runner.
 */
function runnerEnd(name: string, words: readonly Word[], i: number): { next: number; shell: string | null } | null {
  let j = i + 1;
  const subs = RUNNER_SUBS[name];
  if (subs) {
    if (!subs.has(words[j]?.text ?? "")) return null;
    j++;
  } else if (!RUNNER_ONE.has(name)) return null;
  for (; j < words.length; j++) {
    const t = words[j].text;
    if (t === "--") return { next: j + 1, shell: null };
    if (t.length < 2 || t[0] !== "-") break;
    if (RUNNER_CALL.has(t)) return { next: words.length, shell: words[j + 1]?.text ?? "" };
    if (t.startsWith("--call=")) return { next: words.length, shell: t.slice("--call=".length) };
    if (RUNNER_VALUES.has(t)) j++;
  }
  return { next: j, shell: null };
}

interface Program {
  /** Lower-cased program name without folder or `.exe`. */
  readonly name: string;
  readonly args: Word[];
  /** Reached through `xargs`: more arguments arrive on stdin. */
  readonly viaXargs: boolean;
  /** The command string of `env -S`, read as a command line of its own. */
  readonly envSplit: string | null;
  /** `NAME=value` assignments in front of the program (and after `env`). */
  readonly assigns: readonly Word[];
  /**
   * The folders `env -C` / `env --chdir` and `sudo -D` / `sudo --chdir` move the program to, in order (null for one Align
   * cannot read: a variable, or no value). The command runs there, so its hits are placed there (R2-13).
   */
  readonly chdir?: readonly (Word | null)[];
}

/** The wrapper options that run the program in another folder (as outbound.ts CHDIR_OPTIONS). */
const CHDIR_WRAPPER_OPTIONS: Readonly<Record<string, ReadonlySet<string>>> = {
  env: new Set(["-C", "--chdir"]),
  genv: new Set(["-C", "--chdir"]),
  sudo: new Set(["-D", "--chdir"]),
};

/** A Word for a value attached to an option word (`--chdir=dir`, `-Cdir`): unquoted text as written there. */
function attachedWord(w: Word, value: string): Word {
  return { ...w, text: value, raw: value, tilde: value.startsWith("~"), expand: w.expand || /[$`%]/.test(value) };
}

/** A program word by name: its last path part, lower case, `.exe` and a GNU `g` prefix dropped (`grm` is `rm`: gnuBase). */
const programName = (t: string): string => gnuBase(t.slice(Math.max(t.lastIndexOf("/"), t.lastIndexOf("\\")) + 1).toLowerCase().replace(/\.exe$/, ""));

/** How many brace words in the program's place resolveProgram expands per command. */
const PROGRAM_BRACES_MAX = 8;

/**
 * The program a simple command runs, after env assignments, block keywords and argv wrappers. Null when none. A brace
 * list or sequence in the program's place is expanded first, as bash does (`{rm,-rf,~}` runs `rm -rf ~`); `literal`
 * (cmd.exe and PowerShell, which do not expand braces) leaves it as written.
 */
function resolveProgram(input: readonly Word[], literal = false): Program | null {
  let words = input;
  let i = 0;
  let viaXargs = false;
  let braces = 0;
  const assigns: Word[] = [];
  const chdir: (Word | null)[] = [];
  let texts = words.map((w) => w.text);
  for (let rounds = 0; rounds < 16; rounds++) {
    i = leadEnd(texts, i, assigns, words);
    if (i >= words.length) return null;
    const w = words[i];
    if (w.brace && !literal && braces < PROGRAM_BRACES_MAX) {
      const parts = braceExpand(w.raw, true);
      if (parts) {
        braces++;
        rounds--;
        words = [...words.slice(0, i), ...parts.flatMap((p) => readWords(p, false)), ...words.slice(i + 1)];
        texts = words.map((x) => x.text);
        continue;
      }
    }
    if (w.expand) return null; // `$RM -rf /`: the program is not known (known limit)
    const name = programName(w.text);
    const spec = WRAPPERS[name];
    if (!spec) {
      const runner = runnerEnd(name, words, i);
      if (runner === null) return { name, args: words.slice(i + 1), viaXargs, envSplit: null, assigns, chdir };
      if (runner.shell !== null) return { name, args: [], viaXargs, envSplit: runner.shell, assigns, chdir };
      i = runner.next;
      continue;
    }
    if (name === "xargs" || name === "parallel") viaXargs = true;
    i++;
    for (; i < words.length; i++) {
      const t = words[i].text;
      if (t === "--") {
        i++;
        break;
      }
      if (t.length < 2 || t[0] !== "-") break;
      if (spec.stop?.has(t)) return null;
      if (name === "command" && /^-[A-Za-z]+$/.test(t) && /[vV]/.test(t)) return null;
      const moves = CHDIR_WRAPPER_OPTIONS[name];
      if (moves) {
        const eq = t.indexOf("=");
        if (moves.has(t)) chdir.push(words[i + 1] ?? null);
        else if (t.startsWith("--") && eq > 0 && moves.has(t.slice(0, eq))) chdir.push(attachedWord(words[i], t.slice(eq + 1)));
        else if (!t.startsWith("--")) {
          // A short cluster (`-iC dir`, `-Cdir`): the chdir letter takes the rest of the cluster, or the next word.
          for (let k = 1; k < t.length; k++) {
            if (moves.has(`-${t[k]}`)) {
              chdir.push(k === t.length - 1 ? words[i + 1] ?? null : attachedWord(words[i], t.slice(k + 1)));
              break;
            }
            // Another value option takes the rest of the cluster (`sudo -uD` is user "D").
            if (spec.values?.has(`-${t[k]}`)) break;
          }
        }
      }
      if (name === "env" && (t === "-S" || t.startsWith("-S") || t === "--split-string" || t.startsWith("--split-string="))) {
        const value = t === "-S" || t === "--split-string" ? (words[i + 1]?.text ?? "") : t.startsWith("-S") ? t.slice(2) : t.slice(t.indexOf("=") + 1);
        const after = words.slice(t === "-S" || t === "--split-string" ? i + 2 : i + 1).map((x) => x.raw);
        return { name: "env", args: [], viaXargs, envSplit: [value, ...after].join(" "), assigns };
      }
      if (spec.values?.has(t)) {
        i++;
        continue;
      }
      if (t.startsWith("--")) continue;
      // A short cluster: a value option inside it takes the rest of the cluster, or the next word when it is last.
      for (let k = 1; k < t.length; k++) {
        if (spec.values?.has(`-${t[k]}`)) {
          if (k === t.length - 1) i++;
          break;
        }
      }
    }
    for (let s = 0; s < (spec.skip ?? 0) && i < words.length; s++) i++;
    if (name === "flock" && words[i] && (words[i].text === "-c" || words[i].text === "--command")) return null;
  }
  // More wrapper layers than are read: the program is not known, and that is not "nothing runs".
  return { name: WRAPPED, args: [], viaXargs, envSplit: null, assigns, chdir };
}

/** The program name resolveProgram gives a command whose wrappers were not all read (the caller fails closed). */
const WRAPPED = "\0wrapped";

/**
 * The index of the first word at or after `from` that is neither an env assignment nor shell syntax in front of a
 * command (commands.ts shellLeadEnd: `if`, `then`, `elif`, `else`, `do`, `while`, `until`, `!`, `{`, `}`, a
 * `function NAME` header, and `coproc` with the NAME of `coproc NAME { ... }`), so `function f { rm -rf ~; }` reads
 * `rm`. Assignments passed are added to `assigns`.
 */
function leadEnd(texts: readonly string[], from: number, assigns?: Word[], words?: readonly Word[]): number {
  let i = from;
  for (let guard = 0; guard < 256 && i < texts.length; guard++) {
    if (ENV_ASSIGN.test(texts[i])) {
      if (assigns && words) assigns.push(words[i]);
      i++;
      continue;
    }
    const j = shellLeadEnd(texts, i);
    if (j === i) break;
    i = j;
  }
  return i;
}

// ---- Paths ---------------------------------------------------------------------------------------------------------

const isWinPath = (p: string | null | undefined): boolean => !!p && (/^[A-Za-z]:/.test(p) || p.startsWith("\\\\"));

interface Paths {
  readonly api: typeof path.posix;
  readonly win: boolean;
  /** Names are compared without case (Windows paths, and darwin when the context says so). */
  readonly fold: boolean;
}

function pathsFor(...ps: (string | null | undefined)[]): Paths {
  const win = ps.some(isWinPath);
  return { api: win ? path.win32 : path.posix, win, fold: win };
}

const withFold = (k: Paths, fold: boolean): Paths => (fold && !k.fold ? { ...k, fold: true } : k);

const isRoot = (p: string, k: Paths): boolean => k.api.parse(p).root === p;

/** A comparable form: normalized, no trailing separator (except a root), lower case where names ignore case. */
function norm(p: string, k: Paths): string {
  let n = k.api.normalize(p);
  if (!isRoot(n, k)) n = n.replace(/[\\/]+$/, "");
  return k.fold ? n.toLowerCase() : n;
}

/** The allowed folder names, as given (POSIX) and lower-cased (Windows, where names ignore case). */
interface Allow {
  readonly exact: ReadonlySet<string>;
  readonly lower: ReadonlySet<string>;
}

/** Whether a folder name is one of the allowed ones (without case where names ignore it). */
const allowedName = (name: string, allow: Allow, fold: boolean): boolean => (fold ? allow.lower.has(name.toLowerCase()) : allow.exact.has(name));

/** True when `child` is strictly inside `parent`. */
function inside(child: string, parent: string, k: Paths): boolean {
  const c = norm(child, k);
  const p = norm(parent, k);
  if (c === p) return false;
  return c.startsWith(isRoot(k.api.normalize(parent), k) ? p : `${p}${k.api.sep}`);
}

/** True when `a` is `b` or a folder above it. */
function ancestorOrEqual(a: string, b: string, k: Paths): boolean {
  return norm(a, k) === norm(b, k) || inside(b, a, k);
}

const segmentsOf = (p: string): string[] => p.split(/[\\/]+/).filter((s) => s && s !== ".");

/** Where a command runs: the working folder after any `cd` earlier in the line (null when unknown), and the branch. */
interface Place {
  cwd: string | null;
  branch: string | null;
  /** The pushd stack of the text this place walks (cdStep, F1-28). */
  stack?: DirStack;
}

/** An absolute folder for the context's cwd, or null. */
function absCwd(cwd: string | null): string | null {
  if (!cwd) return null;
  const k = pathsFor(cwd);
  return k.api.isAbsolute(cwd) && !(k.win && /^[\\/]/.test(cwd) && !cwd.startsWith("\\\\")) ? k.api.normalize(cwd) : null;
}

type Resolved = { kind: "abs"; path: string; k: Paths } | { kind: "rel"; rel: string; k: Paths } | { kind: "unknown" };

/**
 * The absolute path a target names from `cwd`, its normalized relative form when cwd is unknown, or unknown. When the
 * working folder or home is a Windows path, the Git Bash and Cygwin spellings `/c/rest` and `/cygdrive/c/rest` name
 * `C:\rest`.
 */
function resolveTarget(text: string, tilde: boolean, cwd: string | null, home: string | null, fold = false): Resolved {
  const k = withFold(pathsFor(text, cwd, home), fold);
  if (k.win && !tilde) {
    const msys = /^\/(?:cygdrive\/)?([A-Za-z])(?:\/(.*))?$/s.exec(text);
    if (msys) text = `${msys[1].toUpperCase()}:\\${(msys[2] ?? "").replace(/\//g, "\\")}`;
  }
  if (tilde) {
    if (!home || !(text === "~" || text.startsWith("~/") || text.startsWith("~\\"))) return { kind: "unknown" };
    return { kind: "abs", path: k.api.join(home, text.slice(1)), k };
  }
  if (k.api.isAbsolute(text)) {
    // A rooted path with no drive on Windows depends on the current drive: not known here.
    if (k.win && /^[\\/]/.test(text) && !text.startsWith("\\\\")) return { kind: "unknown" };
    return { kind: "abs", path: k.api.normalize(text), k };
  }
  if (k.win && /^[A-Za-z]:/.test(text)) return { kind: "unknown" }; // C:x is relative to that drive's own folder
  if (cwd) return { kind: "abs", path: k.api.resolve(cwd, text), k };
  return { kind: "rel", rel: k.api.normalize(text), k };
}

// Whether a glob sits in the first folder of the written path: `*`, `/*`, `~/*`, `*/x` (a line comment, because
// those examples would end a block comment).
function topLevelGlob(w: Word): boolean {
  if (!w.glob) return false;
  const first = w.text.replace(/^~/, "").replace(/^[A-Za-z]:/, "").replace(/^[\\/]+/, "").split(/[\\/]/)[0] ?? "";
  return /[*?[{]/.test(first);
}

/**
 * A glob that may name something other than what its literal text resolves to: one at the top of the path, a brace
 * list anywhere (the shell always expands it, so `node_modules/{../src,}` names `node_modules/../src`), or a segment
 * that can match `..` (`.*`, `.?`, `[.]*`).
 */
function globEscapes(w: Word): boolean {
  if (!w.glob) return false;
  if (w.brace || topLevelGlob(w)) return true;
  return w.text.split(/[\\/]/).some((seg) => /[*?[]/.test(seg) && /^(?:\.[*?[.]|\[[^\]]*\.)/.test(seg));
}

/**
 * True when deleting `w` recursively could destroy something no build regenerates: anything but a folder inside the
 * working folder that is, or lies inside, an allowed folder (`node_modules`, `dist`, ...). `/`, the home folder, the
 * repository root, the working folder and any folder above them, `.git`, an expansion and a top-level glob always
 * count.
 */
function rmTargetDangerous(w: Word, place: Place, ctx: DestructiveContext, allow: Allow): boolean {
  if (w.expand || globEscapes(w)) return true;
  const r = resolveTarget(w.text, w.tilde, place.cwd, ctx.home, foldOf(ctx));
  if (r.kind === "unknown") return true;
  const allowed = (segs: string[], k: Paths) => segs.some((s) => (k.fold ? allow.lower.has(s.toLowerCase()) : allow.exact.has(s)));
  const isGit = (segs: string[], k: Paths) => segs.some((s) => (k.fold ? s.toLowerCase() : s) === ".git");
  if (r.kind === "rel") {
    const segs = segmentsOf(r.rel);
    if (!segs.length || segs[0] === ".." || isGit(segs, r.k)) return true;
    return !allowed(segs, r.k);
  }
  const { path: abs, k } = r;
  if (isRoot(abs, k)) return true;
  for (const guard of [ctx.home, ctx.repo_root, absCwd(ctx.cwd), place.cwd]) {
    if (guard && pathsFor(guard).win === k.win && ancestorOrEqual(abs, guard, k)) return true;
  }
  if (isGit(segmentsOf(abs), k)) return true;
  if (!place.cwd || !inside(abs, place.cwd, k)) return true;
  return !allowed(segmentsOf(k.api.relative(place.cwd, abs)), k);
}

/** True when a folder is `/`, the home folder or above it, or strictly above the working folder or repository root. */
function rootLike(w: Word, place: Place, ctx: DestructiveContext): boolean {
  if (w.expand || globEscapes(w)) return true;
  const r = resolveTarget(w.text, w.tilde, place.cwd, ctx.home, foldOf(ctx));
  if (r.kind === "unknown") return true;
  if (r.kind === "rel") {
    const segs = segmentsOf(r.rel);
    return (segs[0] === ".." || segs.includes(".git"));
  }
  const { path: abs, k } = r;
  if (isRoot(abs, k) || segmentsOf(abs).some((s) => (k.fold ? s.toLowerCase() : s) === ".git")) return true;
  if (ctx.home && ancestorOrEqual(abs, ctx.home, k)) return true;
  for (const guard of [ctx.repo_root, absCwd(ctx.cwd), place.cwd]) if (guard && inside(guard, abs, k)) return true;
  return false;
}

// ---- Branches ------------------------------------------------------------------------------------------------------

function branchPattern(p: string): RegExp {
  return new RegExp(`^${p.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`, "i");
}

/** A branch name without `refs/heads/` or `heads/` in front (git resolves `heads/main` to refs/heads/main too). */
const shortBranch = (b: string): string => b.replace(/^(?:refs\/)?heads\//, "");

/**
 * Whether a branch word names a protected branch. A wildcard refspec covers every branch, and a name the shell expands
 * (a brace list `{main,x}`, `ma?n`, `ma[i]n`) may be one, so both count as protected.
 */
function isProtected(branch: string, ctx: DestructiveContext): boolean {
  const b = shortBranch(branch);
  if (/[*?[{]/.test(b)) return ctx.protectedBranches.length > 0;
  return ctx.protectedBranches.some((p) => typeof p === "string" && p && branchPattern(p).test(b));
}

// ---- Rules ---------------------------------------------------------------------------------------------------------

/** Report a hit; `where` is the folder it ran in when that is not the command's own (git -C), null when unknown. */
type Report = (rule: DestructiveRule, target: string | null, where?: string | null) => void;

const PS_REMOVE = new Set(["remove-item", "ri"]);
const CMD_REMOVE = new Set(["rd", "rmdir", "del", "erase"]);
const PS_PATH_PARAMS = ["-path", "-literalpath", "-pspath", "-lp"];
// Parameters whose value is not a path: Remove-Item's own, and PowerShell's common parameters (with their aliases).
const PS_VALUE_PARAMS = ["-filter", "-include", "-exclude", "-credential", "-stream", "-erroraction", "-warningaction", "-informationaction",
  "-errorvariable", "-warningvariable", "-informationvariable", "-outvariable", "-outbuffer", "-pipelinevariable"];
/** The two- and four-letter aliases of the common parameters: matched exactly, never as prefixes. */
const PS_VALUE_ALIASES = new Set(["-ea", "-wa", "-infa", "-ev", "-wv", "-iv", "-ov", "-ob", "-pv"]);
const psParam = (t: string, full: string, min: number): boolean => t.length >= min && full.startsWith(t);

/**
 * What a command's stdin carries: `piped` from the command before `|`; `any` also counts here-strings, heredocs and
 * files. `producer` is the command before `|` as written, and `literal` says it was read the Windows way.
 */
interface Fed {
  readonly any: boolean;
  readonly piped: boolean;
  readonly producer?: string | null;
  readonly literal?: boolean;
  /** The commands before the pipe as written, nearest first, back to the first one not joined on by `|` (F1-36). */
  readonly upstream?: readonly string[];
}
const NOT_FED: Fed = { any: false, piped: false };

/** PowerShell's recursive listings and their aliases. */
const PS_LISTERS = new Set(["get-childitem", "gci", "ls", "dir"]);

/**
 * A delete whose names come from a recursive listing on the pipe: `Get-ChildItem <dir> -Recurse | Remove-Item` (no
 * path of its own), and `find <dir> ... | xargs rm`. The listing's folder is judged: by findRule's root and narrowing
 * tests for find, and as the target of a recursive delete for Get-ChildItem. True when it was judged.
 */
function pipedListing(fed: Fed, place: Place, ctx: DestructiveContext, allow: Allow, report: Report, xargs: boolean): boolean {
  if (!fed.producer) return false;
  let prog = resolveProgram(readWords(fed.producer, fed.literal ?? false));
  if (!prog) return false;
  if (xargs) {
    if (prog.name !== "find" && prog.name !== "gfind") return false;
    findRule([...prog.args, word("-delete")], place, ctx, allow, report);
    return true;
  }
  if (!PS_LISTERS.has(prog.name)) return false;
  // A PowerShell listing is read the Windows way: a backslash in its path is a separator.
  if (!fed.literal) prog = resolveProgram(readWords(fed.producer, true)) ?? prog;
  let recurse = false;
  let narrowed = false;
  const paths: Word[] = [];
  const args = prog.args;
  for (let i = 0; i < args.length; i++) {
    const t = args[i].text.toLowerCase().replace(/:.*$/, "");
    const inline = /^-[a-z]+:/i.test(args[i].text) ? args[i].text.slice(args[i].text.indexOf(":") + 1) : null;
    if (!t.startsWith("-") || t.length < 2) {
      for (const part of args[i].text.split(",")) if (part) paths.push({ ...args[i], text: part });
    } else if (psParam(t, "-recurse", 2) || t === "-r" || psParam(t, "-depth", 3)) {
      recurse = true;
      if (psParam(t, "-depth", 3) && inline === null) i++;
    } else if (PS_PATH_PARAMS.some((p) => psParam(t, p, 2))) {
      const v = inline ?? args[++i]?.text;
      if (v) for (const part of v.split(",")) if (part) paths.push({ ...args[i], text: part });
    } else if (PS_VALUE_ALIASES.has(t) || [...PS_VALUE_PARAMS, "-attributes"].some((p) => psParam(t, p, 3))) {
      // -Filter and -Include narrow what is listed, as find's -name does, unless their value matches every file.
      const v = inline ?? args[i + 1]?.text ?? "";
      if ((psParam(t, "-filter", 3) || psParam(t, "-include", 3)) && !/^\*(?:\.\*)?$/.test(v)) narrowed = true;
      if (inline === null) i++;
    }
  }
  if (!recurse) return false;
  // Unnarrowed, the listing reaches every file under its folder: a recursive delete of that folder. Narrowed, only a
  // root (`/`, the home folder, a drive) counts, as for find.
  for (const w of paths.length ? paths : [word(".")]) {
    if (rootLike(w, place, ctx) || (!narrowed && rmTargetDangerous(w, place, ctx, allow))) {
      report("rm_recursive_force", w.text);
      return true;
    }
  }
  return true;
}

/**
 * The names an xargs is fed, as delete targets (F1-36): the command before the pipe, read back through line filters
 * that print some of their input lines as they came (pipeFilter "pass": `find <repo> -name src | grep -v keep | xargs
 * rm -rf`), to the one that printed them: everything under each folder find or fd starts from (`<root>/**`), and the
 * words echo or printf print. Null when Align cannot tell (another producer, a filter that changes the lines, a
 * variable or substitution in a name).
 */
function fedTargets(fed: Fed): string[] | null {
  for (const seg of fed.upstream ?? []) {
    const prog = resolveProgram(readWords(seg, fed.literal ?? false), fed.literal ?? false);
    if (!prog || prog.name === WRAPPED) return null;
    const args = prog.args;
    const kind = pipeFilter(prog.name, args.map((w) => w.text));
    if (kind === "transform") return null;
    if (kind === "pass") continue;
    if (args.some((w) => w.expand)) return null;
    const under = (w: Word): string => `${w.text.replace(/[\\/]+$/, "")}/**`;
    switch (prog.name) {
      case "find": {
        let i = 0;
        while (i < args.length && /^-(H|L|P|O\d*|D)$/.test(args[i].text)) i += args[i].text === "-D" ? 2 : 1;
        const roots: Word[] = [];
        while (i < args.length && !/^[-(!),]/.test(args[i].text)) roots.push(args[i++]);
        return (roots.length ? roots : [word(".")]).map(under);
      }
      case "fd":
      case "fdfind": {
        const plain = args.filter((w) => !w.text.startsWith("-"));
        return (plain.length > 1 ? plain.slice(1) : [word(".")]).map(under);
      }
      case "echo":
        return args.filter((w) => !/^-[neE]+$/.test(w.text)).map((w) => w.text).filter(Boolean);
      case "printf":
        return args.slice(1).map((w) => w.text).filter(Boolean);
      default:
        return null;
    }
  }
  return null;
}

/** cmd switches, joined or not: `/s /q`, `/s/q` and `/S/Q` give ["s", "q"]; null when the word is not switches. */
function cmdSwitches(t: string): string[] | null {
  if (!/^(?:\/[a-z])+(?::\S*)?$/i.test(t)) return null;
  return t.split("/").slice(1).map((x) => x.toLowerCase().replace(/:.*$/, ""));
}

/**
 * A recursive `rm` (`-r` alone counts: with no terminal on stdin rm does not ask, unless `-i` or `-I` is the last of
 * the asking options and nothing feeds stdin), PowerShell `Remove-Item -Recurse` and cmd `rd /s /q` (or `rd /s` with
 * an answer on stdin): one hit for the first target that is not safe. `windows` says the command was read the Windows
 * way (a Windows path in it): then `rm`, `del`, `rd` and `rmdir` are PowerShell's Remove-Item aliases, where `-r`
 * alone is recursive and nothing asks. `rimraf` deletes recursively and never asks. `fed` says what stdin carries: a
 * prompt answered from a pipe, here-string, heredoc or file may be answered yes, and a Remove-Item with no path takes
 * its paths from the pipe.
 */
function removeRule(prog: Program, place: Place, ctx: DestructiveContext, allow: Allow, report: Report, windows = false, fed: Fed = NOT_FED): void {
  const { name, args } = prog;
  if (name === "rimraf") {
    const targets = args.filter((w) => !(w.text.length > 1 && w.text.startsWith("-")));
    const bad = targets.find((w) => w.text !== "" && rmTargetDangerous(w, place, ctx, allow));
    if (bad) report("rm_recursive_force", bad.text);
    return;
  }
  if (name !== "rm" && !PS_REMOVE.has(name) && !CMD_REMOVE.has(name)) return;
  const lower = (w: Word) => w.text.toLowerCase();
  const cmdStyle = CMD_REMOVE.has(name) && args.some((w) => cmdSwitches(w.text) !== null);
  const psStyle = !cmdStyle && (PS_REMOVE.has(name) || windows || args.some((w) => /^-(rec(u(r(se?)?)?)?|force|fo|for|forc|literalpath|path)(:.*)?$/i.test(w.text)));
  if (!cmdStyle && !psStyle && name !== "rm") return; // POSIX rmdir only removes empty folders; del without /s one file
  const targets: Word[] = [];
  let recursive = false;
  let force = false;
  if (cmdStyle) {
    for (const w of args) {
      const switches = cmdSwitches(w.text);
      if (switches) {
        if (switches.includes("s")) recursive = true;
        if (switches.includes("q")) force = true;
      } else targets.push(w);
    }
    // Without /q cmd asks "Are you sure (Y/N)?"; an answer on stdin (`echo y | rd /s C:\x`) says yes.
    if (fed.any) force = true;
  } else if (psStyle) {
    force = true; // Remove-Item -Recurse does not ask, with or without -Force
    for (let i = 0; i < args.length; i++) {
      const t = lower(args[i]).replace(/:.*$/, "");
      const inline = /^-[a-z]+:/.test(lower(args[i])) ? args[i].text.slice(args[i].text.indexOf(":") + 1) : null;
      if (!t.startsWith("-") || t.length < 2) {
        // PowerShell lists: a,b
        for (const part of args[i].text.split(",")) if (part) targets.push({ ...args[i], text: part });
        continue;
      }
      if (psParam(t, "-recurse", 2) || t === "-r") recursive = true;
      else if (t === "-whatif" || psParam(t, "-whatif", 3)) {
        // A dry run deletes nothing; `-WhatIf:$false` turns the dry run off.
        if (inline !== null && /^\$?(?:false|0)$/i.test(inline.trim())) continue;
        return;
      }
      else if (PS_PATH_PARAMS.some((p) => psParam(t, p, 2))) {
        const v = inline ?? args[++i]?.text;
        if (v) for (const part of v.split(",")) if (part) targets.push({ ...args[i], text: part });
      } else if ((PS_VALUE_ALIASES.has(t) || PS_VALUE_PARAMS.some((p) => psParam(t, p, 3))) && inline === null) i++;
      // A POSIX-style cluster in PowerShell (`rm -rf x`) is an error there; read it the POSIX way below.
      else if (/^-[a-z]+$/.test(t) && name === "rm" && t.includes("r") && t.includes("f")) recursive = true;
    }
  } else {
    // POSIX rm. Without a terminal rm never asks, so -r alone deletes as much as -rf; only -i or -I (or
    // --interactive other than never) after the last -f makes it ask, and an agent's empty stdin answers no.
    let asks = false;
    let options = true;
    for (const w of args) {
      const t = w.text;
      if (options && t === "--") {
        options = false;
        continue;
      }
      if (options && t.length > 1 && t[0] === "-") {
        if (t.startsWith("--")) {
          // GNU rm reads any unique prefix of a long option as it (`--rec` is --recursive, `--forc` is --force).
          const long = rmLong(t);
          if (long === "--recursive") recursive = true;
          else if (long === "--force" || long === "--interactive=never") asks = false;
          else if (long === "--interactive" || /^--interactive=(?:always|once)$/.test(long)) asks = true;
        } else {
          for (const ch of t.slice(1)) {
            if (ch === "r" || ch === "R") recursive = true;
            else if (ch === "f") asks = false;
            else if (ch === "i" || ch === "I") asks = true;
          }
        }
        continue;
      }
      targets.push(w);
    }
    // An agent's empty stdin answers the prompt no; stdin that carries text (`yes | rm -ri ~`) may answer yes.
    force = !asks || fed.any;
  }
  // A delete that is not recursive itself, fed the names of a recursive listing, still empties the whole tree file by
  // file. (A recursive one fed from a pipe is reported below with an unknown target.)
  if (!recursive && (prog.viaXargs || (psStyle && targets.length === 0)) && fed.piped && force && pipedListing(fed, place, ctx, allow, report, prog.viaXargs)) return;
  if (!recursive || !force) return;
  if (prog.viaXargs) {
    // The names arrive through xargs: each one the command before the pipe printed, read back through line filters
    // (fedTargets), is the target, so the hit is placed where those names are; names Align cannot follow are a hit
    // placed nowhere (where null), never at the folder the command runs in (F1-36).
    const fedAt = fedTargets(fed);
    if (fedAt === null || !fedAt.length) report("rm_recursive_force", null, null);
    else for (const t of fedAt) report("rm_recursive_force", t);
    return;
  }
  if (psStyle && fed.piped && targets.length === 0) {
    // The names arrive on stdin (`Get-ChildItem C:\ | Remove-Item -Recurse`): unknown.
    report("rm_recursive_force", null);
    return;
  }
  for (const w of targets) {
    if (w.text === "{}" || w.text === "") continue; // find -exec / xargs -I placeholder: the outer command is judged
    if (rmTargetDangerous(w, place, ctx, allow)) {
      report("rm_recursive_force", w.text);
      return;
    }
  }
}

/** GNU rm's long options (coreutils), for its unique-prefix rule. */
const RM_LONGS: readonly string[] = ["--recursive", "--force", "--interactive", "--dir", "--one-file-system", "--no-preserve-root", "--preserve-root", "--verbose", "--help", "--version"];

/**
 * A long rm option as GNU rm reads it (getopt_long): a unique prefix of one of RM_LONGS is that option (`--rec`,
 * `--r` and `--recursiv` are --recursive; `--forc` is --force), with an `=value` kept (`--inter=never`). An ambiguous or
 * unknown one is returned as written. BSD rm (macOS /bin/rm) takes no long options; reading them the GNU way there only
 * fails closed. The mode reader uses it too, so a lease sees `rm --rec src` as a whole tree (mode-rules.ts).
 */
export function rmLong(t: string): string {
  if (!t.startsWith("--") || t.length < 3) return t;
  const eq = t.indexOf("=");
  const name = eq > 0 ? t.slice(0, eq) : t;
  return expandLong(name, RM_LONGS) + (eq > 0 ? t.slice(eq) : "");
}

/** Tests that narrow what `find` matches; without one, `find <dir> -delete` empties the folder. */
const FIND_NARROW = new Set(["-name", "-iname", "-path", "-ipath", "-wholename", "-iwholename", "-regex", "-iregex", "-newer", "-mtime", "-mmin", "-atime", "-amin", "-ctime", "-cmin", "-size", "-perm", "-user", "-group", "-uid", "-gid", "-links", "-inum", "-samefile", "-lname", "-ilname", "-newermt", "-anewer", "-cnewer"]);
/** Narrowing tests that take no value. */
const FIND_NARROW_FLAGS = new Set(["-empty"]);
/** Name and path tests whose value matches every file (`-name '*'`, `-path './*'`), and regex tests matching all. */
const FIND_GLOB_TESTS = new Set(["-name", "-iname", "-path", "-ipath", "-wholename", "-iwholename", "-lname", "-ilname"]);
/**
 * A name or path glob that matches (nearly) every file: only `*`, `?`, `/` and negated bracket classes (`[!.]`), with
 * at least one `*` (`*`, `?*`, `./*`, `[!.]*`).
 */
const MATCHES_ALL_GLOB = /^(?:\.\/)?(?:[*?/]|\[[!^][^\]]*\])*$/;
/** Operators that join tests as alternatives: with one of them, a narrowing test may not narrow what is deleted. */
const FIND_BRANCHES = new Set(["-o", "-or", ","]);
/**
 * Operators that negate the next test or `( ... )` group: a test under one does not narrow, and the tests around it
 * still do, as find ANDs them (`-name '*.pyc' -not -path './.venv/*'` deletes only .pyc files, F1-46).
 */
const FIND_NEGATIONS = new Set(["!", "-not"]);
const MATCHES_ALL_REGEX = /^\^?(?:\.\*|\.\+|\(\.\*\)|\[\^\]\*)\$?$/;
const FIND_EXEC = new Set(["-exec", "-execdir", "-ok", "-okdir"]);
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "mksh", "ash", "fish"]);

/**
 * `find ... -delete` or `find ... -exec rm ...` from a root folder, or from any folder with no narrowing test. A test
 * under `!`/`-not` (the next test, or every test of the `( ... )` group after it) does not narrow, and the tests outside
 * it still do (F1-46); any test beside an `-o`/`-or`/`,` branch does not narrow. `-exec rm -r` of what a literal
 * `-name` finds deletes every folder of that name, so the name must be one of the allowed folders.
 */
function findRule(args: Word[], place: Place, ctx: DestructiveContext, allow: Allow, report: Report): void {
  let i = 0;
  while (i < args.length && /^-(H|L|P|O\d*|D)$/.test(args[i].text)) i += args[i].text === "-D" ? 2 : 1;
  const starts: Word[] = [];
  while (i < args.length && !/^[-(!),]/.test(args[i].text)) starts.push(args[i++]);
  let deletes = false;
  let narrowed = false;
  let operators = false;
  let recursiveRm = false;
  const names: Word[] = [];
  // A `!` or `-not` waiting for the test or group it negates (`! !` stays negated: fail closed), and for each open
  // `( ... )` group whether it is negated or inside a negated one.
  let negateNext = false;
  const groups: boolean[] = [];
  for (; i < args.length; i++) {
    const t = args[i].text;
    if (FIND_NEGATIONS.has(t)) {
      negateNext = true;
      continue;
    }
    const negated = negateNext || groups.at(-1) === true;
    negateNext = false;
    if (t === "(") groups.push(negated);
    else if (t === ")") groups.pop();
    else if (t === "-delete") deletes = true;
    // An -o inside a negated group (`-not \( -path a -o -path b \)`) is one negated test to the expression around it.
    else if (FIND_BRANCHES.has(t)) operators ||= groups.at(-1) !== true;
    else if (FIND_NARROW_FLAGS.has(t)) narrowed ||= !negated;
    else if (FIND_NARROW.has(t)) {
      const value = args[i + 1]?.text ?? "";
      const all = (FIND_GLOB_TESTS.has(t) && MATCHES_ALL_GLOB.test(value) && value.includes("*")) || ((t === "-regex" || t === "-iregex") && MATCHES_ALL_REGEX.test(value));
      if (!all && !negated) narrowed = true;
      // A negated name (`-not -name keep`) is every other name, not a folder of that name.
      if ((t === "-name" || t === "-iname") && args[i + 1] && !negated) names.push(args[i + 1]);
      i++;
    } else if (FIND_EXEC.has(t)) {
      const cmd: string[] = [];
      for (i++; i < args.length && args[i].text !== ";" && args[i].text !== "+"; i++) cmd.push(args[i].text);
      const prog = programName(cmd[0] ?? "");
      if (prog === "rm" || prog === "unlink" || prog === "rmdir") {
        deletes = true;
        if (prog === "rm" && cmd.some((c, k) => k > 0 && (rmLong(c) === "--recursive" || /^-[a-zA-Z]*[rR]/.test(c)))) recursiveRm = true;
      } else if (SHELLS.has(prog) && cmd.some((c, k) => k > 0 && /(^|[\s;&|(])rm\s/.test(c))) {
        deletes = true;
        if (cmd.some((c, k) => k > 0 && /(^|[\s;&|(])rm\s+(?:-\S*\s+)*(?:-[a-zA-Z]*[rR]|--r(?:e(?:c(?:u(?:r(?:s(?:i(?:v(?:e)?)?)?)?)?)?)?)?(?=\s|$))/.test(c))) recursiveRm = true;
      }
    }
  }
  if (!deletes) return;
  if (operators) narrowed = false;
  // `find . -name src -exec rm -rf {} +` deletes every folder named src: only the allowed names pass.
  const roots = starts.length ? starts : [word(".")];
  if (recursiveRm) {
    const bad = names.find((w) => !w.glob && !w.expand && !allowedName(w.text, allow, foldOf(ctx)));
    if (bad) {
      // Every folder with that name under each folder find starts from: the target is the name under each root
      // (`<root>/**/src`), so the hit is placed at the root as a delete that may reach anything under it, not at a
      // folder of that name where the command runs (F1-36).
      for (const w of roots) report("rm_recursive_force", `${w.text.replace(/[\\/]+$/, "")}/**/${bad.text}`);
      return;
    }
  }
  for (const w of roots) {
    if (rootLike(w, place, ctx) || (!narrowed && rmTargetDangerous(w, place, ctx, allow))) {
      report("find_delete_root", w.text);
      return;
    }
  }
}

const GIT_GLOBAL_VALUES = set("-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--config-env", "--super-prefix", "--list-cmds");
const PUSH_VALUES = set("-o", "--push-option", "--repo", "--receive-pack", "--exec");
const CLEAN_VALUES = set("-e", "--exclude");
const BRANCH_VALUES = set("-u", "--set-upstream-to", "--format", "--sort", "--points-at");
const CHECKOUT_VALUES = set("-b", "-B", "--orphan", "--conflict", "--pathspec-from-file");
const RESTORE_VALUES = set("-s", "--source", "--pathspec-from-file", "--conflict");
const SWITCH_VALUES = set("-c", "-C", "--create", "--force-create", "--orphan", "--conflict");
const UPDATE_REF_VALUES = set("-m");

// Each subcommand's long options, for git's unique-prefix rule (`--ha` after reset is `--hard`).
const RESET_LONGS = ["--hard", "--soft", "--mixed", "--merge", "--keep", "--quiet", "--patch", "--refresh", "--intent-to-add", "--pathspec-from-file", "--pathspec-file-nul", "--recurse-submodules"];
const CLEAN_LONGS = ["--force", "--dry-run", "--interactive", "--quiet", "--exclude"];
const PUSH_LONGS = ["--all", "--branches", "--mirror", "--delete", "--tags", "--follow-tags", "--dry-run", "--porcelain", "--force", "--force-with-lease", "--force-if-includes", "--repo", "--set-upstream", "--thin", "--receive-pack", "--exec", "--prune", "--no-verify", "--verify", "--atomic", "--push-option", "--ipv4", "--ipv6", "--quiet", "--verbose", "--progress", "--signed", "--recurse-submodules"];
const BRANCH_LONGS = ["--delete", "--force", "--remotes", "--all", "--list", "--move", "--copy", "--set-upstream-to", "--unset-upstream", "--format", "--sort", "--points-at", "--contains", "--merged", "--track", "--edit-description", "--show-current", "--verbose", "--quiet", "--abbrev", "--column", "--create-reflog", "--ignore-case", "--recurse-submodules", "--omit-empty"];
const CHECKOUT_LONGS = ["--force", "--orphan", "--detach", "--track", "--ours", "--theirs", "--merge", "--conflict", "--patch", "--quiet", "--progress", "--ignore-skip-worktree-bits", "--ignore-other-worktrees", "--overwrite-ignore", "--guess", "--recurse-submodules", "--pathspec-from-file", "--pathspec-file-nul", "--overlay"];
const RESTORE_LONGS = ["--source", "--staged", "--worktree", "--patch", "--ours", "--theirs", "--merge", "--conflict", "--ignore-unmerged", "--overlay", "--quiet", "--progress", "--recurse-submodules", "--pathspec-from-file", "--pathspec-file-nul", "--ignore-skip-worktree-bits"];
const SWITCH_LONGS = ["--create", "--force-create", "--force", "--discard-changes", "--orphan", "--detach", "--guess", "--track", "--merge", "--conflict", "--quiet", "--progress", "--ignore-other-worktrees", "--recurse-submodules"];
const UPDATE_REF_LONGS = ["--no-deref", "--create-reflog", "--stdin", "--batch-updates"];
/** Subcommands git runs itself: an alias of the same name is ignored. */
const GIT_BUILTINS = set("reset", "clean", "push", "branch", "checkout", "restore", "switch", "update-ref");
/** How many git aliases are followed into each other. */
const MAX_ALIASES = 4;

/** A pathspec that covers the whole working tree or the working folder. */
function coversAll(w: Word, place: Place, ctx: DestructiveContext): boolean {
  const t = w.text;
  if (w.expand) return false;
  if (/^(\.\/?|(\.\.\/?)+|\*|\*\*|:\/\*?|:\(top\)\.?|:\/\/?)$/.test(t)) return true;
  const r = resolveTarget(t, w.tilde, place.cwd, ctx.home, foldOf(ctx));
  if (r.kind !== "abs") return false;
  return [ctx.repo_root, place.cwd].some((g) => !!g && ancestorOrEqual(r.path, g, r.k));
}

interface GitGlobal {
  readonly name: string;
  readonly value: string;
  /** The value holds something the shell fills in (`$DIR`): the folder is not known. */
  readonly expand: boolean;
}

/** An assignment that points git at another repository or work tree. */
const GIT_ENV_ASSIGN = /^GIT_(?:DIR|WORK_TREE|COMMON_DIR)=/;
/** The same variables named by a builtin that exports or declares them, with or without a value. */
const GIT_ENV_NAME = /^GIT_(?:DIR|WORK_TREE|COMMON_DIR)(?:=|$)/;
/** Builtins that export a variable or declare one (`declare -x`, `typeset -x`, `local -x`). */
const EXPORTERS: ReadonlySet<string> = new Set(["export", "declare", "typeset", "local", "readonly"]);
/** What a git command gets when GIT_DIR or GIT_WORK_TREE was exported earlier in the call: values Align does not know. */
const GIT_ENV_UNKNOWN: readonly Word[] = ["GIT_DIR=", "GIT_WORK_TREE="].map((text) => ({ text, raw: `${text}$?`, expand: true, glob: false, brace: false, tilde: false, redirect: false }));

/** Where a moved git command acts: `cwd` its work tree (or folder), `repo` the repository its refs are in. */
interface GitPlace extends Place {
  readonly repo: string | null;
}

/**
 * Where git works when -C, --git-dir, --work-tree or a GIT_DIR / GIT_WORK_TREE / GIT_COMMON_DIR assignment points it
 * elsewhere (R3-34): `cwd` is the work tree the file rules act on (clean, checkout, restore: the one named, else the
 * folder it runs in after -C), `repo` the repository the ref rules act on (push, branch, update-ref: the git dir's,
 * else the one found from the folder it runs in). A value Align cannot read is null (unplaced). The branch is kept
 * only when every named folder lies in the context's repository (as a `cd` keeps it); any other repository, or one
 * that cannot be placed, has an unknown branch. Null when nothing moves git.
 */
function gitPlace(globals: readonly GitGlobal[], assigns: readonly Word[], place: Place, ctx: DestructiveContext): GitPlace | null {
  const fold = foldOf(ctx);
  let cwd = place.cwd;
  const named: (string | null)[] = [];
  let gitDir: string | null | undefined;
  let workTree: string | null | undefined;
  const resolve = (value: string, expand: boolean): string | null => {
    if (expand || value === "") return null;
    const r = resolveTarget(value, value.startsWith("~"), cwd, ctx.home, fold);
    return r.kind === "abs" ? r.path : null;
  };
  // Every -C first: git moves at each -C as it reads it, and reads a relative --git-dir, --work-tree, GIT_DIR or
  // GIT_WORK_TREE from the folder it ends up in, wherever the option stands (`git --work-tree=. -C <repo> checkout --
  // .` discards the changes of <repo>, F1-37).
  for (const g of globals) {
    if (g.name === "-C") {
      cwd = resolve(g.value, g.expand);
      named.push(cwd);
    }
  }
  for (const g of globals) {
    if (g.name === "--git-dir" || g.name === "--work-tree") {
      const v = resolve(g.value, g.expand);
      named.push(v);
      if (g.name === "--git-dir") gitDir = v;
      else workTree = v;
    }
  }
  for (const a of assigns) {
    const m = /^(GIT_DIR|GIT_WORK_TREE|GIT_COMMON_DIR)=(.*)$/s.exec(a.text);
    if (!m) continue;
    const v = m[1] === "GIT_COMMON_DIR" ? null : resolve(m[2], a.expand);
    named.push(v);
    // An option on the command line wins over the variable.
    if (m[1] === "GIT_DIR") gitDir = gitDir === undefined ? v : gitDir;
    else if (m[1] === "GIT_WORK_TREE") workTree = workTree === undefined ? v : workTree;
    else gitDir = null;
  }
  if (!named.length) return null;
  const repo = absCwd(ctx.repo_root);
  const inRepo = (p: string | null) => !!p && !!repo && ancestorOrEqual(repo, p, withFold(pathsFor(repo, p), fold));
  const tree = workTree === undefined ? cwd : workTree;
  const refs = gitDir === undefined ? cwd : gitDir === null ? null : repoOfGitDir(gitDir);
  return { cwd: tree, repo: refs, branch: named.every(inRepo) ? place.branch : null };
}

/**
 * The folder of the repository a git dir belongs to: the folder holding a `.git`. Any other git dir (a bare repository,
 * a linked worktree's git dir) is not placed here (null: unplaced, fail closed).
 */
function repoOfGitDir(gitDir: string): string | null {
  const k = pathsFor(gitDir);
  return k.api.basename(gitDir).toLowerCase() === ".git" ? k.api.dirname(gitDir) : null;
}

/** The rules that act on a repository's refs, not on its work tree. */
const REF_RULES: ReadonlySet<DestructiveRule> = new Set(["git_force_push_protected", "git_push_delete_protected", "git_branch_delete_protected"]);

/**
 * Where a moved git command's hit is placed: a ref rule in the repository, a file rule in the work tree, and `git reset
 * --hard`, which does both, in the one folder when they are the same, else nowhere Align can name (null, fail closed).
 */
function gitHitPlace(rule: DestructiveRule, at: GitPlace): string | null {
  if (REF_RULES.has(rule)) return at.repo;
  if (rule === "git_reset_hard" && at.repo !== at.cwd) return null;
  return at.cwd;
}

const FALSE_CONFIG = /^(?:false|no|off|0)$/i;
const TRUE_CONFIG = /^(?:true|yes|on|1)$/i;

/** One configuration value given on the command line. `value` null: set, but its value is not known here. */
interface ConfigPair { readonly key: string; readonly value: string | null }

/**
 * The configuration a git command line sets for itself: `-c key=value` (a bare `-c key` is true), `--config-env
 * key=ENVVAR` (value not known), and the GIT_CONFIG_COUNT / GIT_CONFIG_KEY_<n> / GIT_CONFIG_VALUE_<n> and
 * GIT_CONFIG_PARAMETERS environment variables in front of git. Keys are lower-cased.
 */
function gitConfig(globals: readonly GitGlobal[], assigns: readonly Word[]): ConfigPair[] {
  const out: ConfigPair[] = [];
  for (const g of globals) {
    if (g.name === "-c") {
      const eq = g.value.indexOf("=");
      out.push(eq < 0 ? { key: g.value.toLowerCase(), value: "true" } : { key: g.value.slice(0, eq).toLowerCase(), value: g.expand ? null : g.value.slice(eq + 1) });
    } else if (g.name === "--config-env") {
      const eq = g.value.indexOf("=");
      out.push({ key: (eq < 0 ? g.value : g.value.slice(0, eq)).toLowerCase(), value: null });
    }
  }
  const keys = new Map<string, string>();
  const values = new Map<string, Word>();
  for (const a of assigns) {
    const m = /^GIT_CONFIG_(KEY|VALUE)_(\d+)=(.*)$/s.exec(a.text);
    if (m) {
      if (m[1] === "KEY") keys.set(m[2], m[3]);
      else values.set(m[2], a);
      continue;
    }
    const params = /^GIT_CONFIG_PARAMETERS=(.*)$/s.exec(a.text);
    if (!params) continue;
    // 'key'='value' pairs (older git wrote 'key=value'); anything the shell fills in is not known.
    for (const p of params[1].matchAll(/'([^']*)'(?:='([^']*)')?/g)) {
      const eq = p[2] === undefined ? p[1].indexOf("=") : -1;
      const key = eq >= 0 ? p[1].slice(0, eq) : p[1];
      const value = p[2] ?? (eq >= 0 ? p[1].slice(eq + 1) : "true");
      out.push({ key: key.toLowerCase(), value: a.expand ? null : value });
    }
    if (a.expand && !/'/.test(params[1])) out.push({ key: "*", value: null });
  }
  for (const [n, key] of keys) {
    const v = values.get(n);
    out.push({ key: key.toLowerCase(), value: v && !v.expand ? v.text.slice(v.text.indexOf("=") + 1) : null });
  }
  return out;
}

/** The values set for a configuration key (`*` in a pattern matches any text); null entries are not known. */
function configValues(config: readonly ConfigPair[], pattern: RegExp): (string | null)[] {
  return config.filter((c) => c.key === "*" || pattern.test(c.key)).map((c) => (c.key === "*" ? null : c.value));
}

/** The branch a switch or checkout leaves checked out: null for `-`, `@{-N}` and anything the shell fills in. */
function switchedTo(w: Word | undefined): string | null {
  if (!w || w.expand || w.text === "-" || w.text.includes("@{")) return null;
  return w.text;
}

/**
 * The git rules. `fed` says stdin carries text (a pipe, a here-string, a heredoc or a file), so a prompt such as
 * `git clean -i` may be answered yes. `shell` reads a command line of its own (a `!` alias).
 */
function gitRule(args: Word[], place: Place, ctx: DestructiveContext, report: Report, assigns: readonly Word[] = [], fed = false, shell: ((text: string) => void) | null = null, aliases = 0): void {
  let i = 0;
  const globals: GitGlobal[] = [];
  for (; i < args.length; i++) {
    const t = args[i].text;
    if (!t.startsWith("-")) break;
    const eq = /^(--[a-z-]+)=(.*)$/s.exec(t);
    if (eq && GIT_GLOBAL_VALUES.has(eq[1])) globals.push({ name: eq[1], value: eq[2], expand: args[i].expand });
    else if (GIT_GLOBAL_VALUES.has(t)) {
      globals.push({ name: t, value: args[i + 1]?.text ?? "", expand: args[i + 1]?.expand ?? false });
      i++;
    }
  }
  if (i >= args.length) return;
  // Another repository (git -C, --git-dir, GIT_DIR=...) is judged from its own folder, and its branch is unknown.
  const moved = gitPlace(globals, assigns, place, ctx);
  if (moved) {
    const before = place.branch;
    const kept = globals.filter((g) => g.name === "-c" || g.name === "--config-env").flatMap((g) => [word(g.name), { ...word(g.value), expand: g.expand }]);
    const env = assigns.filter((a) => !GIT_ENV_ASSIGN.test(a.text));
    const there: Report = (rule, target, where) => report(rule, target, where === undefined ? gitHitPlace(rule, moved) : where);
    gitRule([...kept, ...args.slice(i)], moved, ctx, there, env, fed, shell, aliases);
    place.branch = before;
    return;
  }
  const config = gitConfig(globals, assigns);
  const sub = args[i].text;
  const rest = args.slice(i + 1);
  // `git -c alias.wipe='...' wipe`: an alias runs what it names (a `!` alias runs a shell command line).
  if (!GIT_BUILTINS.has(sub) && aliases < MAX_ALIASES) {
    const alias = configValues(config, new RegExp(`^alias\\.${sub.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`)).at(-1);
    if (typeof alias === "string" && alias.trim()) {
      const kept = globals.filter((g) => g.name === "-c" || g.name === "--config-env").flatMap((g) => [word(g.name), { ...word(g.value), expand: g.expand }]);
      if (alias.trim().startsWith("!")) shell?.([alias.trim().slice(1), ...rest.map((w) => w.raw)].join(" "));
      else gitRule([...kept, ...readWords(alias, false), ...rest], place, ctx, report, assigns, fed, shell, aliases + 1);
      return;
    }
  }
  switch (sub) {
    case "reset": {
      const p = parseOpts(rest, set(), RESET_LONGS);
      if (has(p, "--hard")) report("git_reset_hard", p.pos[0]?.text ?? null);
      return;
    }
    case "clean": {
      const p = parseOpts(rest, CLEAN_VALUES, CLEAN_LONGS);
      // With clean.requireForce off (or set from somewhere Align cannot read), git clean deletes without -f.
      const noForceNeeded = configValues(config, /^clean\.requireforce$/).some((v) => v === null || FALSE_CONFIG.test(v.trim()));
      if (flagOn(p, ["-n", "--dry-run"], ["--no-dry-run"])) return;
      // -i asks first and an agent's empty stdin answers no; stdin that carries text may answer yes.
      const interactive = flagOn(p, ["-i", "--interactive"], ["--no-interactive"]);
      if (interactive && !fed) return;
      if (flagOn(p, ["-f", "--force"], ["--no-force"]) || noForceNeeded || interactive) report("git_clean_force", p.pos[0]?.text ?? p.tail[0]?.text ?? null);
      return;
    }
    case "push":
      gitPush(rest, place, ctx, report, config);
      return;
    case "branch": {
      const p = parseOpts(rest, BRANCH_VALUES, BRANCH_LONGS);
      if (has(p, "-r", "--remotes")) return; // remote-tracking refs only
      const names = [...p.pos, ...p.tail];
      const del = has(p, "-D") || (flagOn(p, ["-d", "--delete"], []) && flagOn(p, ["-f", "--force"], ["--no-force"]));
      if (del) {
        for (const w of names) {
          if (w.expand || isProtected(w.text, ctx)) {
            report("git_branch_delete_protected", w.text);
            return;
          }
        }
        return;
      }
      // Forced onto an existing branch, the branch's own commits are dropped: `git branch -f main <commit>`, and a
      // forced move or copy (`-M`, `-C`, `-m -f`) onto a protected name. Without force git refuses an existing name.
      const force = has(p, "-M", "-C") || flagOn(p, ["-f", "--force"], ["--no-force"]);
      if (!force || has(p, "-l", "--list", "--edit-description", "--unset-upstream", "--show-current")) return;
      const moving = has(p, "-m", "-M", "--move", "-c", "-C", "--copy");
      const onto = moving ? names[names.length - 1] : names[0];
      if (onto && (onto.expand || isProtected(onto.text, ctx))) report("git_branch_delete_protected", onto.text);
      return;
    }
    case "update-ref": {
      // `git update-ref -d refs/heads/main` deletes the branch; `git update-ref refs/heads/main <commit>` moves it.
      const p = parseOpts(rest, UPDATE_REF_VALUES, UPDATE_REF_LONGS);
      const ref = p.pos[0] ?? p.tail[0];
      if (!ref || has(p, "--stdin")) return;
      if (ref.expand || (/^refs\/heads\//.test(ref.text) && isProtected(ref.text, ctx))) report("git_branch_delete_protected", shortBranch(ref.text));
      return;
    }
    case "checkout": {
      const p = parseOpts(rest, CHECKOUT_VALUES, CHECKOUT_LONGS);
      const created = valueOf(p, "-b", "-B", "--orphan");
      if (has(p, "-f", "--force")) report("git_checkout_discard_all", p.pos[0]?.text ?? null);
      else {
        const specs = p.tail.length ? p.tail : p.pos;
        const all = specs.find((w) => coversAll(w, place, ctx));
        if (all) report("git_checkout_discard_all", all.text);
      }
      // A later push that names no branch now pushes whatever this switched to.
      const onto = p.tail.length === 0 && p.pos.length === 1 ? switchedTo(p.pos[0]) : null;
      place.branch = created ?? (onto !== null && isProtected(onto, ctx) ? onto : null);
      return;
    }
    case "restore": {
      const p = parseOpts(rest, RESTORE_VALUES, RESTORE_LONGS);
      const worktree = has(p, "-W", "--worktree") || !has(p, "-S", "--staged");
      const all = [...p.pos, ...p.tail].find((w) => coversAll(w, place, ctx));
      if (worktree && all) report("git_checkout_discard_all", all.text);
      return;
    }
    case "switch": {
      const p = parseOpts(rest, SWITCH_VALUES, SWITCH_LONGS);
      if (has(p, "-f", "--force", "--discard-changes")) report("git_checkout_discard_all", p.pos[0]?.text ?? null);
      const created = valueOf(p, "-c", "-C", "--create", "--force-create", "--orphan");
      // `git switch -` and `git switch @{-1}` go back to a branch Align does not know.
      place.branch = created ?? (has(p, "--detach", "-d") ? null : switchedTo(p.pos[0]));
      return;
    }
    default:
      return;
  }
}

function gitPush(rest: Word[], place: Place, ctx: DestructiveContext, report: Report, config: readonly ConfigPair[] = []): void {
  const p = parseOpts(rest, PUSH_VALUES, PUSH_LONGS);
  if (flagOn(p, ["-n", "--dry-run"], ["--no-dry-run"])) return;
  // A mirror push (the flag, or remote.<name>.mirror) force-updates and deletes every ref on the remote.
  const mirrorConfig = configValues(config, /^remote\..+\.mirror$/).some((v) => v === null || TRUE_CONFIG.test(v.trim()));
  const mirror = flagOn(p, ["--mirror"], ["--no-mirror"]) || mirrorConfig;
  const forceFlag = flagOn(p, ["-f", "--force"], ["--no-force"]) || flagOn(p, ["--force-with-lease"], ["--no-force-with-lease"]) || mirror;
  const positional = [...p.pos, ...p.tail];
  const specs = (valueOf(p, "--repo") !== null ? positional : positional.slice(1)).filter((w) => w.text !== "");
  if (mirror || flagOn(p, ["--all", "--branches"], ["--no-all", "--no-branches"])) {
    if (forceFlag) report("git_force_push_protected", "all branches");
    return;
  }
  if (flagOn(p, ["-d", "--delete"], ["--no-delete"])) {
    for (const w of specs) {
      const name = w.text.replace(/^\+/, "");
      if (w.expand || isProtected(name, ctx)) {
        report("git_push_delete_protected", shortBranch(name));
        return;
      }
    }
    return;
  }
  const current = place.branch;
  if (!specs.length) {
    // With no refspec, git pushes remote.<name>.push when it is set, or by push.default (`matching` pushes every
    // branch the remote also has, main included).
    const configured = configValues(config, /^remote\..+\.push$/);
    if (configured.length) {
      if (configured.some((v) => v === null)) {
        if (forceFlag) report("git_force_push_protected", null);
        return;
      }
      checkSpecs(configured.map((v) => word(v as string)), forceFlag, current, ctx, report);
      return;
    }
    const pushDefault = configValues(config, /^push\.default$/).at(-1);
    if (forceFlag && pushDefault !== undefined && (pushDefault === null || /^matching$/i.test(pushDefault.trim()))) {
      report("git_force_push_protected", "all branches");
      return;
    }
    if (forceFlag && (current === null || isProtected(current, ctx))) report("git_force_push_protected", current);
    return;
  }
  checkSpecs(specs, forceFlag, current, ctx, report);
}

/** Force pushes and deletes in a list of refspecs (`+src:dst`, `:dst`, `HEAD`, a branch name). */
function checkSpecs(specs: readonly Word[], forceFlag: boolean, current: string | null, ctx: DestructiveContext, report: Report): void {
  for (const w of specs) {
    let r = w.text;
    let force = forceFlag;
    if (r.startsWith("+")) {
      force = true;
      r = r.slice(1);
    }
    const colon = r.indexOf(":");
    if (colon >= 0 && r.slice(0, colon) === "") {
      const name = r.slice(colon + 1);
      if (w.expand || isProtected(name, ctx)) {
        report("git_push_delete_protected", shortBranch(name));
        return;
      }
      continue;
    }
    let branch: string | null = colon >= 0 ? r.slice(colon + 1) || r.slice(0, colon) : r;
    if (branch === "HEAD" || branch === "@") branch = current;
    if (w.expand) branch = null;
    if (!force) continue;
    if (branch === null || isProtected(branch, ctx)) {
      report("git_force_push_protected", branch === null ? null : shortBranch(branch));
      return;
    }
  }
}

const SQLITE_VALUES = set("-cmd", "-init", "-separator", "-newline", "-nullvalue", "-mmap", "-maxsize", "-vfs", "-heap", "--cmd", "--init", "--separator", "--newline", "--nullvalue", "--mmap", "--maxsize", "--vfs", "--heap");
/**
 * DROP TABLE, with whitespace or SQL comments (block or line) between the two words. Read by position, each one once, so
 * that no text takes long: as one expression this took twice as long for every comment more.
 */
export function dropsTable(text: string): boolean {
  const drop = /\bdrop(?=\s|\/\*|--)/gi;
  const table = /table\b/iy;
  const seen = new Set<number>();
  const last = new Map<string, { from: number; found: number }>();
  /** Where `mark` next stands at or after `from`; -1 when it does not. The last search is reused where it still holds. */
  const next = (mark: string, from: number): number => {
    const known = last.get(mark);
    if (known && known.from <= from && (known.found === -1 || known.found >= from)) return known.found;
    const found = text.indexOf(mark, from);
    last.set(mark, { from, found });
    return found;
  };
  while (drop.exec(text)) {
    let at = drop.lastIndex;
    while (at < text.length && !seen.has(at)) {
      seen.add(at);
      const block = text.startsWith("/*", at);
      if (block || text.startsWith("--", at)) {
        const end = block ? next("*/", at + 2) : next("\n", at + 2);
        if (end < 0) break;
        at = end + (block ? 2 : 1);
      } else if (/\s/.test(text[at])) {
        at++;
      } else {
        table.lastIndex = at;
        if (table.test(text)) return true;
        break;
      }
    }
  }
  return false;
}

/** `DROP TABLE` given to sqlite3 as an argument, through `-cmd`, a here-string, a heredoc or a pipe. */
function sqliteRule(args: Word[], simple: Simple, stdin: readonly string[], report: Report): void {
  const texts: string[] = [];
  const positional: Word[] = [];
  for (let i = 0; i < args.length; i++) {
    const t = args[i].text;
    if (t.startsWith("-") && t.length > 1) {
      if (t === "-lookaside" || t === "-pagecache" || t === "--lookaside" || t === "--pagecache") i += 2;
      else if (SQLITE_VALUES.has(t)) {
        if (t === "-cmd" || t === "--cmd") texts.push(args[i + 1]?.text ?? "");
        i++;
      }
      continue;
    }
    positional.push(args[i]);
  }
  texts.push(...positional.slice(1).map((w) => w.text));
  if (simple.hereString !== null) texts.push(simple.hereString);
  texts.push(...stdin);
  if (texts.some(dropsTable)) report("sqlite_drop_table", positional[0]?.text ?? null);
}

/**
 * What an `echo` or `printf` command writes, its words read as the shell reads them (quotes removed, `$'...'` decoded),
 * with echo -e and printf escapes applied and printf's `%s`-style conversions filled from its arguments (the format is
 * used again for arguments left over). Empty for any other program. Best effort: what the shell fills in stays as
 * written. A plain echo (no -e) gives two readings: as written (bash) and with its escapes decoded (zsh, the default
 * shell on macOS, and macOS /bin/sh decode them: R2-36).
 */
function echoedTexts(seg: string): string[] {
  const prog = resolveProgram(simpleCommand(seg, false).words);
  if (!prog) return [];
  const args = prog.args.map((w) => w.text);
  if (prog.name === "echo") {
    let i = 0;
    let escapes = false;
    while (/^-[neE]+$/.test(args[i] ?? "")) {
      if (args[i].includes("e")) escapes = true;
      i++;
    }
    const text = args.slice(i).join(" ");
    const decoded = decodeShellEscapes(text, "echo");
    return escapes || decoded === text ? [decoded] : [text, decoded];
  }
  if (prog.name === "printf") {
    let i = 0;
    if (args[i] === "-v") i += 2;
    if (args[i] === "--") i++;
    const fmt = args[i] ?? "";
    const rest = args.slice(i + 1);
    const conv = /%%|%[-+ #0]*\d*(?:\.\d+)?([sbdqc])/g;
    const parts: string[] = [];
    let k = 0;
    // At most a few rounds of the format, as printf repeats it for arguments left over.
    for (let round = 0; round < 8 && (round === 0 || k < rest.length); round++) {
      const before = k;
      parts.push(fmt.replace(conv, (m, c: string | undefined) => (m === "%%" ? "%" : c ? String(rest[k++] ?? "") : m)));
      if (k === before) break;
    }
    return [decodeShellEscapes(parts.join(""), "printf")];
  }
  return [];
}

/** Segments of one `{ ...; }` group the destructive reader reads as a pipe's producers. */
const GROUP_PRODUCERS_MAX = 32;
/** The words that open a group, an if, a loop or a case whose output is that of its commands (R3-53). */
const GROUP_OPENERS = new Set(["{", "if", "while", "until", "for", "select", "case"]);
/** The words that close one. */
const GROUP_CLOSERS = new Set(["}", "fi", "done", "esac"]);
/** Reserved words that may lead a command inside one; the command after them is what runs. */
const GROUP_LEADS = new Set(["then", "else", "elif", "do", "!"]);
/** Openers whose segment is a header, not a command (`for x in a b`, `case $x in`). */
const GROUP_HEADERS = new Set(["for", "select", "case"]);

/** The reserved words at the start of a segment (`then if`, `do`, `{`, `done`). */
function leadWords(seg: string): string[] {
  const out: string[] = [];
  for (const w of seg.trim().split(/\s+/)) {
    if (!GROUP_OPENERS.has(w) && !GROUP_CLOSERS.has(w) && !GROUP_LEADS.has(w)) break;
    out.push(w);
  }
  return out;
}

/** A segment of a group read as a producer: its leading reserved words taken off, a loop or case header dropped. */
function producerText(seg: string): string {
  const lead = leadWords(seg);
  if (lead.some((w) => GROUP_HEADERS.has(w))) return "";
  let t = seg.trim();
  for (const w of lead) t = t.slice(w.length).trimStart();
  return t;
}

/**
 * The commands whose output a pipe reads when the segment at `end` closes a compound command (R2-36, R3-53): a `{ ...; }`
 * group ended by a lone `}`, a `( ... )` subshell (splitOps `open` and `close`), or an if, loop or case ended by `fi`,
 * `done` or `esac` (`{ echo 'DROP TABLE t;'; } | sqlite3 app.db`, `if true; then echo ...; fi | sqlite3 app.db`). Their
 * leading reserved words are taken off. Null when `parts[end]` closes none of them or its opener is not found.
 */
function groupProducers(parts: readonly OpPart[], end: number): string[] | null {
  const last = parts[end];
  if (!last) return null;
  if (last.close) {
    let need = 0;
    for (let k = end; k >= 0 && end - k <= GROUP_PRODUCERS_MAX; k--) {
      need += (parts[k].close ?? 0) - (parts[k].open ?? 0);
      if (need <= 0) return parts.slice(k, end + 1).map((p) => producerText(p.seg)).filter((t) => t.trim());
    }
    return null;
  }
  if (!GROUP_CLOSERS.has(leadWords(last.seg)[0] ?? "")) return null;
  let depth = 0;
  for (let k = end - 1; k >= 0 && end - k <= GROUP_PRODUCERS_MAX; k--) {
    for (const w of leadWords(parts[k].seg).reverse()) {
      if (GROUP_CLOSERS.has(w)) depth++;
      else if (GROUP_OPENERS.has(w)) {
        if (depth === 0) return parts.slice(k, end).map((p) => producerText(p.seg)).filter((t) => t.trim());
        depth--;
      }
    }
  }
  return null;
}

/**
 * What several echo or printf producers write together, as the command after the pipe reads it (R3-53): an echo
 * ends its text with a line break (not with -n), printf does not (`{ printf 'DR'; printf 'OP TABLE t;'; }` writes `DROP
 * TABLE t;`). Up to two readings (a plain echo's escapes as written, and decoded: echoedTexts); none for one producer.
 */
function joinedOutput(producers: readonly string[]): string[] {
  if (producers.length < 2) return [];
  const first: string[] = [];
  const last: string[] = [];
  for (const seg of producers) {
    const texts = echoedTexts(seg);
    if (!texts.length) continue;
    const prog = resolveProgram(simpleCommand(seg, false).words);
    let nl = "";
    if (prog?.name === "echo") {
      const flags = prog.args.map((w) => w.text);
      let n = false;
      for (let i = 0; /^-[neE]+$/.test(flags[i] ?? ""); i++) if (flags[i].includes("n")) n = true;
      nl = n ? "" : "\n";
    }
    first.push(texts[0] + nl);
    last.push(texts[texts.length - 1] + nl);
  }
  if (first.length < 2) return [];
  const a = first.join("");
  const b = last.join("");
  return a === b ? [a] : [a, b];
}

// ---- Driver --------------------------------------------------------------------------------------------------------

const WIN_PATH_IN_TEXT = /(^|[\s"'=,])[A-Za-z]:\\/;
/** A Windows program name in a command line: its text is also split the Windows way. */
const WINDOWS_PROGRAM = /(?:^|[\s;&|("'])(?:powershell|pwsh|cmd|remove-item|ri|rd|del|erase|set-location|push-location)(?:\.exe)?(?=[\s"']|$)/i;
/** The words that change the folder later commands run in. */
const CD_NAMES = new Set(["cd", "pushd", "popd", "chdir", "set-location", "sl", "push-location", "pop-location"]);
/** ssh options that take a value (engine/commands.ts SSH_ARG_OPTS, and -B). */
const SSH_VALUE_OPTS = new Set(["-B", "-b", "-c", "-D", "-E", "-e", "-F", "-I", "-i", "-J", "-L", "-l", "-m", "-O", "-o", "-p", "-Q", "-R", "-S", "-W", "-w"]);

/** How many heredoc operators (`<<`, not `<<<`) a text holds, counted in one pass. */
function countHeredocs(text: string): number {
  let n = 0;
  for (let i = text.indexOf("<<"); i >= 0; i = text.indexOf("<<", i + 2)) {
    if (text[i + 2] === "<") {
      i++;
      continue;
    }
    n++;
  }
  return n;
}

const clip = (s: string, max: number): string => (s.length <= max ? s : `${s.slice(0, max - 3)}...`);

/** What the `source` and `.` commands of one text run in this shell (sourcedTexts), and how many a split has passed. */
interface Sourced {
  readonly list: readonly (string | null | undefined)[];
  next: number;
}

/**
 * The simple command and program of one piece as Run.piece reads them: read again the Windows way when the program is
 * a Windows remover or the piece holds a drive path.
 */
function pieceProgram(piece: string, literal: boolean): { simple: Simple; prog: Program | null } {
  let simple = simpleCommand(piece, literal);
  let prog = resolveProgram(simple.words, literal);
  const windows = literal || WIN_PATH_IN_TEXT.test(piece);
  if (!literal && prog && (PS_REMOVE.has(prog.name) || CMD_REMOVE.has(prog.name) || windows)) {
    simple = simpleCommand(piece, true);
    prog = resolveProgram(simple.words, true);
  }
  return { simple, prog };
}

/** How many of a split's pieces run `source` or `.` (pieceProgram), as Run.piece counts them against sourcedTexts. */
function sourcePieces(parts: readonly OpPart[], literal: boolean): number {
  let n = 0;
  for (const part of parts) {
    for (const piece of splitBackground(part.seg, literal)) {
      const name = pieceProgram(piece, literal).prog?.name;
      if (name === "source" || name === ".") n++;
    }
  }
  return n;
}

class Run {
  readonly hits: DestructiveHit[] = [];
  private readonly seen = new Set<string>();
  private texts = 0;
  private cds = 0;
  /** CDPATH is named in a text read so far: a bare relative cd may go to any folder it lists (cdOperand, R3-13). */
  private cdpath = false;
  /** The folder and branch states the top-level line passed through, the first one where it started. */
  private readonly places: Place[] = [];
  private placesOverflow = false;
  private readonly allow: Allow;
  /** Commands `env -C` or `sudo -D` moved whose nested texts were read in that folder (piece, R3-33). */
  private readonly movedPieces = new Set<string>();
  /**
   * GIT_DIR, GIT_WORK_TREE or GIT_COMMON_DIR was exported or assigned on its own in a text read so far (`export
   * GIT_WORK_TREE=<repo>; git clean -fdx`): a later git command's work tree and repository are not known (R3-34).
   */
  private gitEnv = false;
  /**
   * GIT_DIR, GIT_WORK_TREE and GIT_COMMON_DIR assigned in front of a shell or interpreter whose nested texts are being
   * read (`GIT_WORK_TREE=<repo> bash -c '...'`): the git commands in them run with those variables (piece, F1-37).
   */
  private inheritGit: readonly Word[] = [];

  constructor(ctx: DestructiveContext) {
    const names = Array.isArray(ctx.rmAllow) ? ctx.rmAllow.filter((n): n is string => typeof n === "string" && !!n && !/[\\/]/.test(n) && n !== "." && n !== "..") : [];
    this.allow = { exact: new Set(names), lower: new Set(names.map((n) => n.toLowerCase())) };
  }

  /** Report, once, a command that cannot be read in full (fail closed). */
  tooLong(): void {
    if (this.seen.has("\0too-long")) return;
    this.seen.add("\0too-long");
    if (this.hits.length < MAX_HITS) this.hits.push({ rule: "rm_recursive_force", segment: TOO_LONG_SEGMENT, target: null, cwd: null });
  }

  /**
   * Read one command line (and its substitutions, `env -S` strings and `ssh` remote commands). `shared`: the text runs
   * in the current shell (an `eval` text, a sourced stdin or `<(...)`), so its `cd`s move this place, which the commands
   * after it use (R3-33).
   */
  text(input: string, ctx: DestructiveContext, depth: number, shared: Place | null = null): void {
    if (this.hits.length >= MAX_HITS) return;
    if (typeof input !== "string" || !input.trim()) return;
    if (depth > MAX_DEPTH || this.texts >= MAX_TEXTS) {
      this.tooLong();
      return;
    }
    this.texts++;
    if (/CDPATH/.test(input)) this.cdpath = true;
    // The middle of a very long text is not read: say so, and still read both ends for named hits.
    if (input.length > MAX_TEXT) this.tooLong();
    const text = input.length > MAX_TEXT ? `${input.slice(0, HALF_TEXT)}\n${input.slice(-HALF_TEXT)}` : input;
    // Counted in one linear pass before any heredoc pattern runs: too many heredocs fail closed.
    const heredocs = countHeredocs(text);
    if (heredocs > MAX_HEREDOCS) this.tooLong();
    // Heredoc bodies are read only as the input of a program that reads them (`bash <<EOF`). The delimiter is the whole
    // word bash reads, and the lines after an opener that never finds its terminator are read as commands as well
    // (keepOpen): an opener Align misjudged must never hide the commands that follow it (fail closed).
    const scan = heredocs > 0 && heredocs <= MAX_HEREDOCS ? scanHeredocs(text, true) : null;
    const bodies = scan ? scan.bodies : [];
    const stripped = scan ? scan.text : text;
    const top = depth === 0 && this.places.length === 0;
    // gateText: a `#` comment, a backslash-newline and a `$'...'` are read as the shell reads them, so a quote inside a
    // comment (`# don't`) or an escaped quote in `$'\''` does not hide the lines after it, and `r\<newline>m` is `rm`.
    const plain = gateText(stripped);
    // What each `source` or `.` command runs in this shell, in order: splitOps reads `. <(...)` as `. <` and the
    // substitution, so piece takes them by count (R3-33). Each split counts from the first.
    const sourced = sourcedTexts(text);
    this.pass(splitOps(plain), ctx, bodies, depth, false, top, shared, { list: sourced, next: 0 });
    // The other readings of a text run in the current shell move a copy of its place: when one ends somewhere else, the
    // folder after the text is not known (fail closed).
    const other = (): Place | null => (shared ? { cwd: absCwd(ctx.cwd), branch: typeof ctx.branch === "string" && ctx.branch ? ctx.branch : null } : null);
    const settle = (p: Place | null): void => {
      if (shared && p && (p.cwd !== shared.cwd || p.branch !== shared.branch)) {
        shared.cwd = null;
        shared.branch = null;
      }
    };
    // A heredoc Align could not read the way bash does (the scan is open): the text is also read one line at a time, so
    // a quote in a body line (`it's`) hides no command on the lines after it (lineParts, R2-29).
    if (scan?.open && stripped.includes("\n")) {
      const p = other();
      this.pass(lineParts(stripped).map((x) => ({ seg: x.seg, op: null })), ctx, bodies, depth, false, false, p, { list: sourced, next: 0 });
      settle(p);
    }
    // cmd.exe and PowerShell do not escape with a backslash (`"C:\x\" && rd /s /q C:\` ends the quote at `\"`), and a
    // PowerShell backtick at the end of a line continues it: a line that looks like Windows is also split that way.
    // On a Windows machine every line is read that way too: `cd ..\other && <a git reset>` holds no drive letter.
    const onWindows = ctx.platform === "win32" || [ctx.cwd, ctx.repo_root, ctx.home].some((p) => typeof p === "string" && /^(?:[A-Za-z]:[\\/]|\\\\)/.test(p));
    if (onWindows || WIN_PATH_IN_TEXT.test(stripped) || WINDOWS_PROGRAM.test(stripped) || /`\r?\n/.test(stripped)) {
      const p = other();
      this.pass(splitOpsWindows(stripped), ctx, bodies, depth, true, false, p, { list: sourced, next: 0 });
      settle(p);
    }
    // Substitutions are found in the text as written (a heredoc body's run too) and in the plain text (a comment's
    // quote or a `$'...'` does not hide the ones after it); both are read (fail closed). The body of a heredoc whose
    // delimiter is not quoted is read the way bash expands it: a quote there is an ordinary character (`don't`, then
    // `$(rm -rf ~)` runs rm). A body bash expands that was past the bodies read fails closed. When every heredoc was
    // placed (the scan is not open), the text is read with its bodies taken out instead of as written: bash never
    // expands the body of a heredoc whose delimiter is quoted, so a code span in a README or a commit message (`` `rm
    // -rf src/legacy` ``) is no command and does not count toward MAX_SUBSTITUTIONS (F1-43, as the Proof Gate reads it,
    // R3-22).
    const written = scan && !scan.open ? stripped : text;
    const subs = substitutions(written);
    const subsPlain = plain === written ? { list: [], truncated: false } : substitutions(plain);
    if (subs.truncated || subsPlain.truncated || scan?.unread) this.tooLong();
    const fromBodies = scan ? scan.bodies.flatMap((b, k) => (scan.expands[k] ? heredocSubstitutions(b) : [])) : [];
    for (const inner of new Set([...subs.list, ...subsPlain.list, ...fromBodies])) this.text(inner, ctx, depth + 1);
  }

  /**
   * The command line with each command `env -C` or `sudo -D` moved (whose nested texts piece read in that folder) put
   * out of reach of nestedCommands, when it is written exactly once in the line as read; a command written more than
   * once, or not as read, stays, so its texts are read from the line's folders as well (fail closed: a hit seen from
   * two folders has no one folder).
   */
  withoutMovedPieces(cmd: string): string {
    let rest = cmd;
    for (const piece of this.movedPieces) {
      const at = rest.indexOf(piece);
      if (piece && at >= 0 && rest.indexOf(piece, at + 1) < 0) rest = `${rest.slice(0, at)}:${rest.slice(at + piece.length)}`;
    }
    return rest;
  }

  /** The contexts nested commands are read in: one per folder and branch the top-level line passed through. */
  placesFor(ctx: DestructiveContext): DestructiveContext[] {
    if (this.places.length <= 1 && !this.placesOverflow) return [ctx];
    const out = this.places.map((p) => ({ ...ctx, cwd: p.cwd, branch: p.branch }));
    if (this.placesOverflow) out.push({ ...ctx, cwd: null, branch: null });
    return out;
  }

  private notePlace(place: Place): void {
    if (this.places.some((p) => p.cwd === place.cwd && p.branch === place.branch)) return;
    if (this.places.length >= MAX_PLACES) this.placesOverflow = true;
    else this.places.push({ ...place });
  }

  /**
   * Read the segments of one split of a text, following `cd` and branch switches from the context's place, or moving
   * `shared` (a text run in the current shell: Run.text).
   */
  private pass(parts: OpPart[], ctx: DestructiveContext, bodies: string[], depth: number, literal: boolean, top: boolean, shared: Place | null = null, sourced: Sourced = { list: [], next: 0 }): void {
    // A split that sees a different number of source commands than sourcedTexts lists cannot tell which text each runs:
    // it reads none of them, so each leaves the place unknown (F1-33).
    if (sourced.list.length && sourced.next === 0 && sourcePieces(parts, literal) !== sourced.list.length) sourced = { list: [], next: 0 };
    const place: Place = shared ?? { cwd: absCwd(ctx.cwd), branch: typeof ctx.branch === "string" && ctx.branch ? ctx.branch : null };
    if (top) this.notePlace(place);
    for (let i = 0; i < parts.length; i++) {
      const piped = i > 0 && parts[i - 1].op === "|" ? parts[i - 1].seg : null;
      // A `{ ...; }` group piped on: its commands are the producers (R2-36).
      const producers = piped === null ? [] : groupProducers(parts, i - 1) ?? [piped];
      const stdin = piped === null ? [] : [...producers, ...(producers.some((t) => t.includes("<<HEREDOC")) ? bodies : [])];
      // The commands before the pipe, nearest first, for names fed to xargs (fedTargets, F1-36).
      const upstream: string[] = [];
      for (let k = i - 1; k >= 0 && parts[k].op === "|"; k--) upstream.push(parts[k].seg);
      for (const piece of splitBackground(parts[i].seg, literal)) {
        this.piece(piece, ctx, place, stdin, bodies, depth, literal, sourced, upstream);
        if (top) this.notePlace(place);
      }
    }
  }

  private piece(piece: string, ctx: DestructiveContext, place: Place, stdin: string[], bodies: string[], depth: number, literal = false, sourced: Sourced = { list: [], next: 0 }, upstream: readonly string[] = []): void {
    const read = pieceProgram(piece, literal);
    const simple = read.simple;
    const prog = read.prog;
    const windows = literal || WIN_PATH_IN_TEXT.test(piece);
    // A source command takes its entry of the list here, before any return below, so the next one takes the next entry
    // (sourcePieces counts every one, F1-33).
    const sourcedBody = prog && (prog.name === "source" || prog.name === ".") ? (sourced.next < sourced.list.length ? sourced.list[sourced.next++] : null) : undefined;
    if (prog?.name === WRAPPED) {
      this.tooLong();
      return;
    }
    // `env -C dir` and `sudo -D dir` run this one command in `dir`: its hits are placed there, and later commands stay
    // where they were (R2-13). GIT_DIR, GIT_WORK_TREE or GIT_COMMON_DIR in front of a program other than git reach
    // every git command a shell or interpreter it starts runs (`GIT_WORK_TREE=<repo> bash -c '...'`, F1-37).
    const gitAssigns = prog && prog.name !== "git" && prog.name !== "hub" ? prog.assigns.filter((a) => GIT_ENV_ASSIGN.test(a.text)) : [];
    if (prog?.chdir?.length || gitAssigns.length) {
      const moved: Place = { cwd: place.cwd, branch: place.branch };
      if (prog?.chdir?.length) {
        for (const w of prog.chdir) {
          if (w === null || w.expand || w.glob) moved.cwd = null;
          else {
            const r = resolveTarget(w.text, w.tilde, moved.cwd, ctx.home, foldOf(ctx));
            moved.cwd = r.kind === "abs" ? r.path : null;
          }
        }
        const repo = absCwd(ctx.repo_root);
        if (!moved.cwd || !repo || !ancestorOrEqual(repo, moved.cwd, withFold(pathsFor(repo, moved.cwd), foldOf(ctx)))) moved.branch = null;
        place = moved;
      }
      // A shell or interpreter it starts runs there too (`env -C <repo> sh -c 'rm -rf src'`), with those variables:
      // its nested texts are read from that folder (R3-33) with them (F1-37), and destructiveShell leaves them out of
      // the line's own nested reading.
      const inner = nestedCommandsInfo(piece);
      if (inner.truncated) this.tooLong();
      if (inner.texts.length) {
        this.movedPieces.add(piece.trim());
        const saved = this.inheritGit;
        const nameOf = (a: Word): string => a.text.slice(0, a.text.indexOf("=") + 1);
        if (gitAssigns.length) this.inheritGit = [...gitAssigns, ...saved.filter((a) => !gitAssigns.some((g) => nameOf(g) === nameOf(a)))];
        try {
          for (const t of inner.texts) this.text(t, { ...ctx, cwd: moved.cwd, branch: moved.branch }, depth + 1);
        } finally {
          this.inheritGit = saved;
        }
      }
    }
    const report: Report = (rule, target, where) => this.add(rule, piece, target, where === undefined ? place.cwd : where);
    // cd, pushd, popd, chdir and PowerShell's Set-Location family, also after `builtin` or `command`.
    let at = leadEnd(simple.words.map((w) => w.text), 0);
    if (at >= simple.words.length) at = -1;
    if (at >= 0 && (simple.words[at].text === "builtin" || simple.words[at].text === "command") && at + 1 < simple.words.length) at++;
    if (at >= 0 && CD_NAMES.has(simple.words[at].text.toLowerCase())) {
      this.cd(simple.words.slice(at), place, ctx);
      return;
    }
    if (!prog) {
      // An assignment on its own may be exported later or under `set -a` (fail closed: R3-34).
      if (simple.words.some((w) => GIT_ENV_ASSIGN.test(w.text))) this.gitEnv = true;
      return;
    }
    if (prog.envSplit !== null) {
      this.text(prog.envSplit, ctx, depth + 1);
      return;
    }
    // eval, and source or `.` of stdin or a static `<(...)`, run their text in this shell: it is read here, from this
    // place, so a `cd` in it moves the commands after it (`eval cd <repo> && rm -rf src`, R3-33). A sourced text Align
    // cannot read leaves the folder unknown. destructiveShell reads it once more as a nested text, from every folder.
    if (prog.name === "eval") {
      const t = prog.args.map((w) => w.text).join(" ");
      if (t.trim()) this.text(t, { ...ctx, cwd: place.cwd, branch: place.branch }, depth + 1, place);
      return;
    }
    if (prog.name === "source" || prog.name === ".") {
      const body = sourcedBody;
      if (body === null) {
        place.cwd = null;
        place.branch = null;
      } else if (body !== undefined && body.trim()) this.text(body, { ...ctx, cwd: place.cwd, branch: place.branch }, depth + 1, place);
      return;
    }
    // `export GIT_WORK_TREE=<repo>` (or declare -x, typeset -x): later git commands act on a work tree and repository
    // Align does not place (R3-34).
    if (EXPORTERS.has(prog.name) && prog.args.some((w) => GIT_ENV_NAME.test(w.text))) this.gitEnv = true;
    const heredocStdin = simple.heredoc ? bodies : [];
    // What stdin carries: a pipe, a here-string, a heredoc or a file may answer a prompt yes.
    const fed: Fed = { piped: stdin.length > 0, any: stdin.length > 0 || simple.hereString !== null || simple.heredoc || simple.stdinFile, producer: stdin[0] ?? null, literal: literal || windows, upstream };
    switch (prog.name) {
      case "git":
      case "hub": {
        // A GIT_DIR or GIT_WORK_TREE exported earlier in the call reaches git unless the command names its own (R3-34),
        // and so does one assigned in front of the shell this text runs in (inheritGit, F1-37); an exported one Align
        // cannot read wins over that (the text may have exported it after the shell started).
        const nameOf = (a: Word): string => a.text.slice(0, a.text.indexOf("=") + 1);
        const unknown = this.gitEnv ? GIT_ENV_UNKNOWN.filter((u) => !prog.assigns.some((a) => a.text.startsWith(u.text))) : [];
        const inherited = this.inheritGit.filter((a) => !prog.assigns.some((o) => nameOf(o) === nameOf(a)) && !unknown.some((u) => u.text === nameOf(a)));
        const assigns = unknown.length || inherited.length ? [...unknown, ...inherited, ...prog.assigns] : prog.assigns;
        gitRule(prog.args, place, ctx, report, assigns, fed.any, (t) => this.text(t, { ...ctx, cwd: place.cwd, branch: place.branch }, depth + 1));
        return;
      }
      case "find":
      case "gfind":
        findRule(prog.args, place, ctx, this.allow, report);
        return;
      case "sqlite3":
      case "sqlite": {
        // What an `echo` or `printf` before the pipe writes, decoded (`echo "DR""OP TABLE t"`, `printf 'DR\x4fP ...'`),
        // besides its text as written.
        // Each producer of a `{ ...; }` group counts (R2-36).
        // What they write together counts too: an SQL statement may be split across them (R3-53).
        const echoed = stdin.flatMap((t) => echoedTexts(t));
        sqliteRule(prog.args, simple, [...stdin, ...echoed, ...joinedOutput(stdin), ...heredocStdin], report);
        return;
      }
      case "ssh": {
        const words = ["ssh", ...prog.args.map((w) => w.text)];
        const h = sshHost(words);
        if (!h) return;
        // ssh reads options after the host too (`ssh host -t rm -rf /`), up to a `--`.
        let j = h.next;
        while (j < words.length && words[j].length > 1 && words[j].startsWith("-")) {
          if (words[j] === "--") {
            j++;
            break;
          }
          j += SSH_VALUE_OPTS.has(words[j]) ? 2 : 1;
        }
        if (j < words.length) {
          // The remote machine's folders are not known here.
          this.text(words.slice(j).join(" "), { ...ctx, cwd: null, home: null, repo_root: null, branch: null }, depth + 1);
        }
        return;
      }
      case "wsl": {
        // The Linux side's folders are not known here, as for ssh.
        const inner = wslCommandText(prog.args.map((w) => w.text));
        if (inner) this.text(inner, { ...ctx, cwd: null, home: null, repo_root: null, branch: null }, depth + 1);
        return;
      }
      default: {
        if (cliHarnessOf(prog.name)) {
          const auditDestroy = cliAuditDestroyMatch(prog.name, prog.args.map((w) => w.text));
          if (auditDestroy) {
            report("cli_audit_destroy", auditDestroy.trigger);
            return;
          }
        }
        removeRule(prog, place, ctx, this.allow, report, windows, fed);
      }
    }
  }

  /**
   * Follow `cd`: later relative targets resolve against the new folder; a folder Align cannot follow is unknown, and
   * so is every folder after MAX_CDS steps.
   */
  private cd(words: Word[], place: Place, ctx: DestructiveContext): void {
    if (++this.cds > MAX_CDS) {
      place.cwd = null;
      place.branch = null;
      return;
    }
    const name = words[0].text.toLowerCase();
    // cd, pushd, popd and chdir as cdOperand reads them: popd, a stack entry (`pushd +1`), `~-`, two operands (zsh's
    // `cd OLD NEW`) and a CDPATH name are not followed, and `pushd -n` stays (R3-13). On Windows cmd's `/d` drive
    // switch is no operand.
    const windows = ctx.platform === "win32" || [ctx.cwd, ctx.repo_root, ctx.home].some((p) => typeof p === "string" && /^(?:[A-Za-z]:[\\/]|\\\\)/.test(p));
    const texts = words.slice(1).map((w) => w.text).filter((t) => !(windows && /^\/d$/i.test(t)));
    const op = CD_PROGRAMS.has(name) ? cdOperand(name, texts, this.cdpath) : undefined;
    if (name === "pushd" || name === "popd") {
      // The pushd stack: a popd goes back to the folder a pushd of the text saved (cdStep, F1-28). A folder word with a
      // variable, a substitution or a glob, or `-`, is not placed.
      const before = place.cwd;
      place.cwd = cdStep(name, texts, this.cdpath, before, absCwd(ctx.home), (place.stack ??= newDirStack()), (text, from) => {
        const w = words.slice(1).find((x) => x.text === text);
        if (!w || w.text === "-" || w.expand || w.glob) return null;
        const r = resolveTarget(w.text, w.tilde, from, ctx.home, foldOf(ctx));
        return r.kind === "abs" ? r.path : null;
      });
      const repoRoot = absCwd(ctx.repo_root);
      if (!place.cwd || !repoRoot || !ancestorOrEqual(repoRoot, place.cwd, withFold(pathsFor(repoRoot, place.cwd), foldOf(ctx)))) place.branch = null;
      return;
    }
    if (op === "stay") return;
    // Options (`-P`, PowerShell's `-Path`), and cmd's `/d` drive switch, are not the folder.
    const dir = op === null || op === "home" ? undefined
      : op !== undefined ? words.slice(1).find((w) => w.text === op.word)
      : words.slice(1).find((w) => (!w.text.startsWith("-") || w.text === "-") && !/^\/d$/i.test(w.text));
    const before = place.cwd;
    if (op === null || name === "pop-location" || (dir && (dir.text === "-" || dir.expand || dir.glob))) place.cwd = null;
    else if (!dir) place.cwd = absCwd(ctx.home);
    else {
      const r = resolveTarget(dir.text, dir.tilde, before, ctx.home, foldOf(ctx));
      place.cwd = r.kind === "abs" ? r.path : null;
    }
    // Another folder may be another repository, on another branch.
    const repo = absCwd(ctx.repo_root);
    if (!place.cwd || !repo || !ancestorOrEqual(repo, place.cwd, withFold(pathsFor(repo, place.cwd), foldOf(ctx)))) place.branch = null;
  }

  private add(rule: DestructiveRule, piece: string, target: string | null, cwd: string | null): void {
    if (this.hits.length >= MAX_HITS) return;
    const segment = clip(piece.trim(), SEGMENT_MAX);
    const t = target === null ? null : clip(target, TARGET_MAX);
    // The same rule on the same target is one hit, however many wrappers showed it (`flock f rm -rf /` is read both as
    // written and through nestedCommands). Seen in two folders, its folder is not one known folder: null.
    const key = `${rule}\0${t ?? "\u0001"}`;
    if (this.seen.has(key)) {
      const k = this.hits.findIndex((h) => h.rule === rule && h.target === t && h.segment !== TOO_LONG_SEGMENT);
      if (k >= 0 && this.hits[k].cwd !== cwd) this.hits[k] = { ...this.hits[k], cwd: null };
      return;
    }
    this.seen.add(key);
    this.hits.push({ rule, segment, target: t, cwd });
  }
}
