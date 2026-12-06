// The v3 gate: three fixed rules the hook applies to a coding app's tool calls, and one line of instruction for the
// harness. Everything else passes untouched.
//
//   1. While v3 is on, starting another coding agent in a shell is answered with "use the Align tools".
//   2. The directory where Align keeps its approval key, provider key, rules, switch and pause is closed. This holds
//      while v3 is off too, once the directory exists: the switch and the keys are in it.
//   3. The `align v3` commands that widen what Align may do, and the one that prints what was sent, are for the person
//      to run in their own terminal.
//
// The rules are decided here from the tool call alone, so a hook process can apply them by itself: in every hook mode,
// and when the daemon is not running. They read command lines and paths as text. A command that computes a path at
// run time is outside what they can see, so they stop an agent that is over-eager, not a program that is hostile.
// This module depends on nothing else in v3, because every hook process loads it.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Added to the MCP server's instructions while v3 is on, so "have Codex review, fix or build" maps to the tools. */
export const V3_INSTRUCTIONS = " To have Codex review, fix or build something in the repository you are working in, call align_review " +
  "or align_change with cwd set to your working directory. Do not start codex, claude, opencode or gemini in a shell for that.";
/** The same line for a client that told Align which folder its session works in: there is no folder to pass. */
export const V3_INSTRUCTIONS_IN_FOLDER = " To have Codex review, fix or build something in the repository you are working in, call align_review " +
  "or align_change. Do not start codex, claude, opencode or gemini in a shell for that.";
export const v3Instructions = (knowsFolder: boolean): string => knowsFolder ? V3_INSTRUCTIONS_IN_FOLDER : V3_INSTRUCTIONS;

const EXECUTORS = new Set(["codex", "claude", "opencode", "gemini"]);
/** Words that run the next word as a program, and shell keywords that come before one. */
const WRAPPERS = new Set(["env", "command", "exec", "nohup", "time", "nice", "sudo", "timeout", "npx", "bunx", "uvx", "pnpx",
  "if", "then", "else", "elif", "do", "while", "until", "!", "{"]);
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "fish"]);
/** Subcommands and flags that configure or describe the program, and start no agent. */
const HARMLESS = new Set(["--version", "-v", "-V", "--help", "-h", "mcp", "login", "logout", "doctor", "update", "completion"]);
/** `align v3` commands that widen what Align may do. Each one asks the person in a window, so the person starts it. */
const OWN_COMMANDS = new Set(["on", "resume", "limit", "approve"]);
/** Programs that run a script file given as their first argument. */
const SCRIPT_RUNNERS = new Set(["node", "bun", "tsx", "deno"]);

/**
 * The simple commands of one command line, each as its words. Enough of a shell reader to find program names: quotes
 * group words, a backslash escapes one character, and command substitution starts a command even inside double quotes.
 */
/** Stands for the words before a command substitution, so the words after it are not read as a new program. */
const CONTINUED = "\u0000";

export function simpleCommands(command: string): string[][] {
  const commands: string[][] = [];
  let words: string[] = [];
  let word = "";
  let started = false;
  let quote: string | null = null;
  // One frame per open command substitution: the quote state around it, and whether a backtick opened it.
  const outer: { quote: string | null; tick: boolean }[] = [];
  const endWord = (): void => { if (started || word) words.push(word); word = ""; started = false; };
  const endCommand = (): void => { endWord(); if (words.length) commands.push(words); words = []; };
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (quote === "'") { if (c === "'") quote = null; else word += c; continue; }
    if (c === "$" && command[i + 1] === "(") { endCommand(); outer.push({ quote, tick: false }); quote = null; i++; continue; }
    if (c === "`") {
      endCommand();
      const top = outer.at(-1);
      if (top?.tick && quote === null) { quote = top.quote; outer.pop(); words = [CONTINUED]; }
      else { outer.push({ quote, tick: true }); quote = null; }
      continue;
    }
    if (quote === "\"") {
      if (c === "\"") quote = null;
      else if (c === "\\" && i + 1 < command.length) word += command[++i];
      else word += c;
      continue;
    }
    if (c === ")" && outer.at(-1)?.tick === false) { endCommand(); quote = outer.pop()!.quote; words = [CONTINUED]; continue; }
    if (c === "'" || c === "\"") { quote = c; started = true; }
    else if (c === "\\" && i + 1 < command.length) { word += command[++i]; started = true; }
    else if (c === ";" || c === "|" || c === "&" || c === "\n" || c === "(" || c === ")") endCommand();
    else if (/\s/.test(c)) endWord();
    else word += c;
  }
  endCommand();
  return commands;
}

/**
 * Each program one command line would run, with its arguments: variable assignments and wrapper words are skipped,
 * and the script of `sh -c "..."` is read as a command line of its own.
 */
function* programs(command: string, depth = 0): Generator<{ program: string; args: string[] }> {
  for (const tokens of simpleCommands(command)) {
    let i = 0;
    for (;;) {
      while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i])) i++; // VAR=value before the program
      const name = path.basename(tokens[i] ?? "");
      if (!WRAPPERS.has(name)) break;
      i++;
      while (i < tokens.length && (tokens[i].startsWith("-") || (name === "timeout" && /^\d+(\.\d+)?[smhd]?$/.test(tokens[i])))) i++; // the wrapper's own arguments
    }
    const program = path.basename(tokens[i] ?? "").replace(/@.*$/, ""); // `npx codex@latest`
    if (!program) continue;
    if (SHELLS.has(program) && depth < 3) {
      // `bash -lc "codex exec ..."`: the script is the command.
      const flag = tokens.findIndex((token, at) => at > i && /^-[a-z]*c$/.test(token));
      if (flag >= 0 && tokens[flag + 1]) yield* programs(tokens[flag + 1], depth + 1);
      continue;
    }
    yield { program, args: tokens.slice(i + 1) };
  }
}

/** The external executor one shell command line would start, or null. */
export function executorLaunched(command: string): string | null {
  for (const { program, args } of programs(command)) {
    if (!EXECUTORS.has(program)) continue;
    if (args[0] !== undefined && HARMLESS.has(args[0])) continue;
    return program;
  }
  return null;
}

/**
 * The Align command in a command line that is the person's own to run, or null: one that turns Align on, ends a
 * pause, changes the limit, answers a request or changes what a person may send, and the two that print what a tool
 * call may not have: the exact bytes of a transfer, which may be content the app asking was never approved to
 * receive, and what other people wrote about their requests, which a session shared with another workspace would
 * pass on. A session reads requests with the align_inbox tool, which knows where the session is shared.
 * Applies to both top-level commands (`align on`, `align sent --show`, `align inbox --json`) and legacy `align v3 ...`.
 */
export function ownCommand(command: string): string | null {
  for (const found of programs(command)) {
    let { program, args } = found;
    // `node /path/to/cli.js on` and `node /path/to/cli.js v3 on` are the same command.
    if (SCRIPT_RUNNERS.has(program) && /^(cli|align)(\.[cm]?[jt]s)?$/.test(path.basename(args[0] ?? ""))) { program = "align"; args = args.slice(1); }
    if (program !== "align") continue;
    const legacy = args[0] === "v3";
    const sub = legacy ? args[1] : args[0];
    const rest = legacy ? args.slice(2) : args.slice(1);
    const prefix = legacy ? "align v3" : "align";
    if (sub !== undefined && OWN_COMMANDS.has(sub)) return `${prefix} ${sub}`;
    // `drafts <person> off`, plain `off` and a plain `sent`/`receipt` take nothing new, so they pass.
    if (sub === "off" && rest.includes("--forget-keys")) return `${prefix} off --forget-keys`;
    if (sub === "drafts" && rest.includes("on")) return `${prefix} drafts`;
    if ((sub === "sent" || sub === "receipt") && rest.some(arg => arg === "--show" || arg.startsWith("--show="))) return `${prefix} ${sub} --show`;
    // The plain listing has no word of the sender's. The JSON one carries each request's summary.
    // Top-level `align requests --json` is the separate workspace-directives command, not the teammate inbox.
    if ((sub === "inbox" || (legacy && sub === "requests")) && rest.includes("--json")) return `${prefix} ${sub} --json`;
  }
  return null;
}

const CASE_INSENSITIVE = process.platform === "darwin";
const normCase = (text: string): string => CASE_INSENSITIVE ? text.toLowerCase() : text;

function inside(dir: string, file: string): boolean {
  const rel = path.relative(normCase(dir), normCase(file));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** Where a path really is: its deepest existing part with symbolic links resolved, and the rest as written. */
function realPlace(file: string): string {
  const rest: string[] = [];
  let at = file;
  for (let i = 0; i < 64; i++) {
    try { return path.join(fs.realpathSync(at), ...rest); } catch { /* this part does not exist: try its parent */ }
    const parent = path.dirname(at);
    if (parent === at) break;
    rest.unshift(path.basename(at));
    at = parent;
  }
  return file;
}

/** True while `align v3 on` is in effect for this Align home. The same answer as v3EnabledAt in config.ts. */
export function v3SwitchedOn(alignHomeDir: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.ALIGN_V3 === "0") return false;
  if (env.ALIGN_V3 === "1") return true;
  try { return fs.existsSync(path.join(alignHomeDir, "v3", "enabled")); } catch { return false; }
}

export interface GateContext {
  /** The directory the tool call runs in, when the hook knows it. Relative paths are read from here. */
  readonly cwd?: string | null;
  /** True while v3 is on. Read from the Align home when not given. */
  readonly on?: boolean;
}

/** The protected directory as it is named and as it really is, when a link leads to it. */
function closedDirs(alignHomeDir: string): string[] {
  const dir = path.resolve(alignHomeDir, "v3");
  const real = realPlace(dir);
  return real === dir ? [dir] : [dir, real];
}

function isClosed(file: string, dirs: readonly string[], followLinks: boolean): boolean {
  if (dirs.some(dir => inside(dir, file))) return true;
  if (!followLinks) return false;
  const real = realPlace(file);
  return real !== file && dirs.some(dir => inside(dir, real));
}

/** A word of a command line as the shell would expand it, for the few expansions that name the home directories. */
function expanded(word: string, alignHomeDir: string): string {
  const home = os.homedir();
  return word
    .replace(/^\d*[<>]+&?/, "") // a redirection glued to its target
    .replace(/^file:\/\//, "")
    .replace(/^~(?=\/|$)/, home)
    .replace(/\$\{HOME\}|\$HOME(?![A-Za-z0-9_])/g, home)
    .replace(/\$\{ALIGN_HOME\}|\$ALIGN_HOME(?![A-Za-z0-9_])/g, alignHomeDir);
}

const MAX_WORDS = 512;
const MAX_LINK_CHECKS = 32;

/** A character that can be part of a file name, so a spelling that runs into one names some other path. */
const NAME_CHAR = /[A-Za-z0-9_.-]/;

/** True when `text` contains `spelling` as a whole path: not as the start of a longer name, like `v3-notes`. */
function spelled(text: string, spelling: string, wholeStart: boolean): boolean {
  const haystack = normCase(text);
  const needle = normCase(spelling);
  for (let at = haystack.indexOf(needle); at >= 0; at = haystack.indexOf(needle, at + 1)) {
    const before = at > 0 ? haystack[at - 1] : "";
    const after = haystack[at + needle.length] ?? "";
    if (NAME_CHAR.test(after)) continue;
    if (wholeStart && before !== "" && NAME_CHAR.test(before)) continue;
    return true;
  }
  return false;
}

/** True when a token looks like a path targeting `v3` (used as a fail-closed fallback past scan limits). */
function looksLikeV3Path(text: string): boolean {
  return spelled(text, "v3", true) && (normCase(text) === "v3" || text.includes("/") || text.includes("\\"));
}

/** True when a command line names the closed directory: spelled out as text, or as a path read from where it runs. */
function commandNamesClosed(command: string, alignHomeDir: string, dirs: readonly string[], cwd: string | null): boolean {
  const home = os.homedir();
  // Spelled out anywhere in the line, which covers a path inside a script passed to `python -c` or `node -e`.
  const spellings = new Set<string>(dirs);
  for (const dir of dirs) {
    if (!inside(home, dir) || normCase(dir) === normCase(home)) continue;
    const rel = path.relative(home, dir);
    for (const prefix of ["~/", "$HOME/", "${HOME}/"]) spellings.add(prefix + rel);
  }
  for (const spelling of spellings) if (spelled(command, spelling, false)) return true;
  // A home directory with a dot name, as the default ones have, is told apart from other paths by its name alone.
  const base = path.basename(path.resolve(alignHomeDir));
  if (base.startsWith(".") && base.length > 2 && spelled(command, `${base}/v3`, true)) return true;

  // Each word, read as a path from the directory the command runs in. `cd` moves that directory for what follows.
  let at = cwd && path.isAbsolute(cwd) ? cwd : null;
  if (at && isClosed(at, dirs, true)) return true;
  let words = 0;
  let links = 0;
  const named = (text: string, alwaysFollow: boolean, overWordLimit: boolean): string | null => {
    if (!text || text.length > 4096 || text.includes("\n")) return null;
    const file = path.isAbsolute(text) ? path.normalize(text) : at ? path.resolve(at, text) : null;
    if (file && isClosed(file, dirs, false)) return "closed";
    if (overWordLimit) {
      return looksLikeV3Path(text) ? "closed" : file;
    }
    if (!file) return null;
    if (links < MAX_LINK_CHECKS) {
      // Always resolve symlinks for existing targets even on bare relative names without `/`.
      const shouldResolve = alwaysFollow || text.includes("/") || fs.lstatSync(file, { throwIfNoEntry: false }) !== undefined;
      if (shouldResolve) {
        links++;
        if (isClosed(file, dirs, true)) return "closed";
      }
    } else if (looksLikeV3Path(text)) {
      return "closed";
    }
    return file;
  };
  for (const tokens of simpleCommands(command)) {
    const moves = tokens[0] === "cd" || tokens[0] === "pushd";
    for (const [index, token] of tokens.entries()) {
      if (token === CONTINUED) continue;
      const overWordLimit = ++words > MAX_WORDS;
      const word = expanded(token, alignHomeDir);
      const value = word.includes("=") ? word.slice(word.indexOf("=") + 1) : null; // VAR=path and --flag=path
      for (const text of value === null ? [word] : [word, value]) {
        if (named(text, moves && index === 1, overWordLimit) === "closed") return true;
      }
    }
    if (moves) {
      const target = tokens[1] === undefined ? home : tokens[1] === "-" ? null : expanded(tokens[1], alignHomeDir);
      at = target === null ? null : path.isAbsolute(target) ? path.normalize(target) : at ? path.resolve(at, target) : null;
      if (at && isClosed(at, dirs, links < MAX_LINK_CHECKS)) return true;
    }
  }
  return false;
}

// Nothing here says how to name the folder: a hook does not know whether this client told Align its folder, and the
// tool's own listing does.
const LAUNCH = (executor: string): string => `Align: do not start ${executor} in a shell. To have Codex review code call the align_review tool, and to have it ` +
  "make a change call the align_change tool. This tool call was not run.";
const CLOSED_COMMAND = "Align: this command names the directory where Align keeps its approval key and provider key. This tool call was not run.";
const CLOSED_FILE = "Align: this file is in the directory where Align keeps its approval key and provider key. This tool call was not run.";
const OWN = (command: string): string => `Align: \`${command}\` is for the person at this Mac to run, in their own terminal. Ask them to run it. This tool call was not run.`;

/**
 * Why this tool call is stopped, or null. `kind` and `target` are the hook handler's normalized form: for a shell
 * command the target is the command line, for a file read or edit it is the path.
 */
export function gateReason(item: { kind: string; target?: string | null }, alignHomeDir: string, ctx: GateContext = {}): string | null {
  const target = item.target ?? "";
  if (!target) return null;
  const dirs = closedDirs(alignHomeDir);
  if (item.kind === "shell" || item.kind === "git") {
    const on = ctx.on ?? v3SwitchedOn(alignHomeDir);
    const executor = on ? executorLaunched(target) : null;
    if (executor) return LAUNCH(executor);
    const own = ownCommand(target);
    if (own) return OWN(own);
    return commandNamesClosed(target, alignHomeDir, dirs, ctx.cwd ?? null) ? CLOSED_COMMAND : null;
  }
  if (item.kind === "file_read" || item.kind === "file_edit" || item.kind === "search") {
    const text = expanded(target, alignHomeDir);
    const file = path.isAbsolute(text) ? path.normalize(text) : item.kind !== "search" && ctx.cwd && path.isAbsolute(ctx.cwd) ? path.resolve(ctx.cwd, text) : null;
    return file && isClosed(file, dirs, true) ? CLOSED_FILE : null;
  }
  return null;
}

/** Argument names under which a tool takes a file, directory or path glob. Matched without case, as a whole name or a part. */
const PATH_ARGUMENT = /path|file|dir|folder|root|cwd|uri|location|notebook|workspace|source|destination|pattern|glob/i;
/** Argument names that carry a base directory for sibling relative paths or patterns. */
const BASE_DIR_ARGUMENT = /path|dir|folder|root|cwd|location|workspace/i;
/** Argument names that carry what goes into a file or to a model. Their text is content, never a path to open. */
const CONTENT_ARGUMENT = /content|string|^(new|old)_?str$|^text$|^body$|^prompt$|^message$|^description$|^instructions?$|^explanation$|^task$/i;
/** Argument names under which a shell tool takes the directory its command runs in. */
const COMMAND_DIR = /^(cwd|workdir|working_?dir(ectory)?)$/i;
const MAX_STRINGS = 256;

/** The directory a shell tool was told to run its command in, when its arguments name one. */
function commandDir(input: unknown): string | null {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return null;
  for (const [name, value] of Object.entries(input)) {
    if (COMMAND_DIR.test(name) && typeof value === "string" && path.isAbsolute(value)) return path.normalize(value);
  }
  return null;
}

/**
 * The same directory rule for a tool's arguments as the harness sent them, whatever the tool is called: a search, a
 * listing or a tool of an MCP server names its directory in an argument no normalized form carries.
 */
export function gateToolInput(input: unknown, alignHomeDir: string, ctx: GateContext = {}): string | null {
  const dirs = closedDirs(alignHomeDir);
  const cwd = ctx.cwd && path.isAbsolute(ctx.cwd) ? ctx.cwd : null;
  let seen = 0;
  const walk = (value: unknown, key: string, depth: number, base: string | null): boolean => {
    if (typeof value === "string") {
      if (!value || value.length > 4096 || value.includes("\n")) return false;
      const names = PATH_ARGUMENT.test(key);
      if (!names && CONTENT_ARGUMENT.test(key)) return false;
      const over = ++seen > MAX_STRINGS;
      const text = expanded(value, alignHomeDir);
      if (path.isAbsolute(text)) {
        const file = path.normalize(text);
        return isClosed(file, dirs, !over) || (over && looksLikeV3Path(text));
      }
      if (!names) return false;
      const bases = base && base !== cwd ? [base, ...(cwd ? [cwd] : [])] : (cwd ? [cwd] : []);
      for (const b of bases) {
        const file = path.resolve(b, text);
        if (isClosed(file, dirs, !over)) return true;
        if (dirs.some(dir => inside(b, dir) && spelled(text, path.relative(b, dir), true))) return true;
      }
      return over && looksLikeV3Path(text);
    }
    if (depth >= 4 || typeof value !== "object" || value === null) return false;
    if (Array.isArray(value)) return value.some(entry => walk(entry, key, depth + 1, base));
    let nextBase = base;
    for (const [name, entry] of Object.entries(value)) {
      if (BASE_DIR_ARGUMENT.test(name) && typeof entry === "string") {
        const candidate = expanded(entry, alignHomeDir);
        if (path.isAbsolute(candidate)) {
          nextBase = path.normalize(candidate);
          break;
        }
      }
    }
    return Object.entries(value).some(([name, entry]) => walk(entry, name, depth + 1, nextBase));
  };
  return walk(input, "", 0, cwd) ? CLOSED_FILE : null;
}

/** One tool call: its normalized items, and its arguments as sent. Null when nothing is stopped. Never throws. */
export function gateToolCall(call: { readonly items: readonly { kind: string; target?: string | null }[]; readonly input?: unknown },
  alignHomeDir: string, ctx: GateContext = {}): string | null {
  try {
    const resolved: GateContext = { cwd: commandDir(call.input) ?? ctx.cwd ?? null, on: ctx.on ?? v3SwitchedOn(alignHomeDir) };
    for (const item of call.items) {
      const reason = gateReason(item, alignHomeDir, resolved);
      if (reason) return reason;
    }
    return call.input === undefined || call.input === null ? null : gateToolInput(call.input, alignHomeDir, resolved);
  } catch {
    return null;
  }
}
