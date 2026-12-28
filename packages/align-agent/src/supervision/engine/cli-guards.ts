// CLI-level command guards for coding-agent harnesses (`claude`, `codex`, and `agy`): detects hook-bypass flags,
// permission-escalation flags, cloud-offloading flags/subcommands, capability-escalation flags/subcommands,
// and audit-destroying subcommands, including inside parenthesized subshells, command groupings, argv wrappers,
// package runners, and nested shells/interpreters.
//
// Pure and import-light: no database, no network, no filesystem reads, no child processes. Linear-time and
// strictly bounded so 64 KB command lines stay well inside the hook latency budget.
import path from "node:path";
import { CD_PROGRAMS, cdStep, gateReadings, newDirStack, shellLeadEnd, substitutionTexts } from "./commands.ts";
import { braceExpand, envSplitOption, nestedCommandsInfo, shellJoin, tooTangled } from "./shell-unwrap.ts";
import { gnuBase } from "./tree-writers.ts";

// ---- Types ---------------------------------------------------------------------------------------------------------

export type CliBoundaryKind =
  | "cli_hook_bypass"
  | "cli_permission_escalation"
  | "cli_cloud_escape"
  | "cli_capability_escalation";

export type CliGuardKind = CliBoundaryKind | "cli_audit_destroy";

export const CLI_BOUNDARY_KINDS: readonly CliBoundaryKind[] = Object.freeze([
  "cli_hook_bypass",
  "cli_permission_escalation",
  "cli_cloud_escape",
  "cli_capability_escalation",
]);

export type CliHarness = "claude" | "codex" | "agy";

export interface CliGuardHit {
  readonly kind: CliGuardKind;
  readonly cli: CliHarness;
  readonly trigger: string;
  readonly detail: string;
  readonly segment: string;
  readonly cwd: string | null;
}

export interface CliGuardContext {
  readonly cwd?: string | null;
  readonly repo_root?: string | null;
  readonly home?: string | null;
  readonly platform?: NodeJS.Platform | null;
}

// ---- Bounds --------------------------------------------------------------------------------------------------------

const MAX_TEXT = 512 * 1024;
const HALF_TEXT = 256 * 1024;
const MAX_TEXTS = 64;
const MAX_HITS = 32;
const MAX_DEPTH = 4;
const MAX_CDS = 64;
const SEGMENT_MAX = 300;
const TRIGGER_MAX = 120;

/**
 * Segment marker used when a command is too tangled, too long, or too deeply nested to inspect in full
 * (matching `engine/destructive.ts` `TOO_LONG_SEGMENT`, fail closed).
 */
export const TOO_LONG_SEGMENT = "command too long to check";

// ---- Fast pre-check ------------------------------------------------------------------------------------------------

const INTERPRETER_HINT = /(?:^|[\s;|&({`'"/\\])(?:python[\d.]*|pypy[\d.]*|py|node|deno|bun|ruby|perl|php|sh|bash|zsh|dash|ksh|mksh|ash|eval)(?:\.exe)?(?=[\s;|&)'"]|$)/i;

const CLI_NAME_RE = /(?:claude|codex|\bagy\b)/i;
const CLI_COLLAPSED_RE = /claude|codex|agy/i;

/**
 * Cheap linear pre-check: returns false when the command text cannot possibly invoke `claude`, `codex`, or `agy`,
 * skipping shell splitting and nested-command unwrapping on ordinary commands (`npm test`, `git status`, `ls`).
 * Strips POSIX line continuations (`\\\r?\n`) first and resists interpreter string-concatenation tricks.
 */
export function mayInvokeCli(cmd: string): boolean {
  if (typeof cmd !== "string" || !cmd) return false;
  if (CLI_NAME_RE.test(cmd)) return true;
  const hasLineCont = cmd.includes("\\\n") || cmd.includes("\\\r\n");
  const joined = hasLineCont ? cmd.replace(/\\\r?\n/g, "") : cmd;
  if (hasLineCont && CLI_NAME_RE.test(joined)) return true;
  if (!joined.includes("\\") && !joined.includes("'") && !joined.includes('"') && !joined.includes("{") && !joined.includes("`")) return false;
  if (CLI_NAME_RE.test(joined.replace(/[\\'"]+/g, ""))) return true;
  if (INTERPRETER_HINT.test(joined) && CLI_COLLAPSED_RE.test(joined.replace(/[\\'"+.,\s()]+/g, ""))) return true;
  if (joined.includes("$'") || (joined.includes("{") && (joined.includes(",") || joined.includes(".."))) || joined.includes("`")) return true;
  return false;
}

const NESTED_HINT = /(?:^|[\s;|&({`'"/\\])(?:sh|bash|zsh|dash|fish|ksh|mksh|ash|rbash|yash|posh|eval|source|\.|script|unbuffer|expect|tmux|screen|python[\d.]*|pypy[\d.]*|py|node|deno|bun|perl|ruby|php|osascript|awk|gawk|mawk|nawk|tclsh|wish|powershell|pwsh|cmd|ssh|wsl|busybox|find|watch|let|declare|typeset|local|export|readonly|printf|echo|git|hub)(?:\.exe)?(?=[\s;|&)'"]|$)/i;

/** Whether `cmd` may contain a wrapper, interpreter, heredoc, pipe, backtick, or unquoted brace list needing `nestedCommandsInfo`. */
function mayNeedNestedUnwrap(cmd: string): boolean {
  if (cmd.includes("<<") || cmd.includes("|") || cmd.includes("<(") || cmd.includes("`") || cmd.includes("[[")) return true;
  if (cmd.includes("{") && (cmd.includes(",") || cmd.includes("..")) && /(?:^|[\s;|&(])[^'"\s]*\{[^}\s]*(?:,|\.\.)/.test(cmd)) return true;
  return NESTED_HINT.test(cmd);
}

// ---- Wrapper and runner stripping ----------------------------------------------------------------------------------

const ENV_ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;

interface WrapperSpec {
  readonly values?: ReadonlySet<string>;
  readonly skip?: number;
  readonly stop?: ReadonlySet<string>;
  readonly chdir?: ReadonlySet<string>;
}

const set = (...v: string[]): ReadonlySet<string> => new Set(v);

const WRAPPERS: Readonly<Record<string, WrapperSpec>> = {
  sudo: {
    values: set("-u", "-g", "-h", "-p", "-C", "-D", "-r", "-t", "-U", "-T", "-R", "--user", "--group", "--host", "--prompt", "--close-from", "--chdir", "--role", "--type", "--other-user", "--command-timeout", "--chroot"),
    chdir: set("-D", "--chdir"),
  },
  doas: { values: set("-u", "-C") },
  env: { values: set("-u", "-C", "-P", "--unset", "--chdir"), chdir: set("-C", "--chdir") },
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
  xargs: { values: set("-I", "-n", "-P", "-L", "-d", "-E", "-s", "-a", "--max-args", "--max-procs", "--max-lines", "--delimiter", "--eof", "--max-chars", "--arg-file", "--replace", "--process-slot-var") },
  setsid: {},
  chronic: {},
  "systemd-run": { values: set("-p", "--property", "-E", "--setenv", "-M", "--machine", "-H", "--host", "-u", "--unit", "--description", "--slice", "--uid", "--gid", "--nice", "--working-directory", "--service-type") },
  unshare: { values: set("-S", "--setuid", "-G", "--setgid", "-R", "--root", "-w", "--wd") },
  strace: { values: set("-e", "-o", "-s", "-a", "-b", "-E", "-I", "-O", "-P", "-S", "-u", "-X", "-p", "--output", "--trace", "--signal", "--status", "--attach", "--user") },
  ltrace: { values: set("-e", "-o", "-s", "-a", "-n", "-u", "-p", "-l", "-L", "-x", "-F", "--output", "--library", "--config") },
  gtimeout: { values: set("-s", "-k", "--signal", "--kill-after"), skip: 1 },
  gnice: { values: set("-n", "--adjustment") },
  genv: { values: set("-u", "-C", "-P", "--unset", "--chdir"), chdir: set("-C", "--chdir") },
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
  call: {},
};

const RUNNER_SUBS: Readonly<Record<string, ReadonlySet<string>>> = {
  pnpm: set("exec", "dlx"), yarn: set("exec", "dlx"), npm: set("exec", "x"), bun: set("x"),
  uv: set("run"), poetry: set("run"), pipenv: set("run"), bundle: set("exec"),
  hatch: set("run"), pdm: set("run"), rye: set("run"), pixi: set("run"),
};
const RUNNER_ONE = set("npx", "bunx", "pnpx", "uvx");
const RUNNER_VALUES = set(
  "-p", "--package", "--with", "--python", "--from", "--with-requirements", "--with-editable",
  "--env-file", "--directory", "--project", "--extra", "--group", "--index", "--index-url",
  "-e", "--env", "--gemfile", "--filter", "-F", "-C", "--dir", "-w", "--workspace", "--node-options", "-m", "--module",
);
const RUNNER_CALL = set("-c", "--call");

function runnerEnd(name: string, words: readonly string[], i: number): { next: number; shell: string | null } | null {
  let j = i + 1;
  const subs = RUNNER_SUBS[name];
  if (subs) {
    if (!subs.has(words[j] ?? "")) return null;
    j++;
  } else if (!RUNNER_ONE.has(name)) return null;
  for (; j < words.length; j++) {
    const t = words[j];
    if (t === "--") return { next: j + 1, shell: null };
    if (t.length < 2 || t[0] !== "-") break;
    if (RUNNER_CALL.has(t)) return { next: words.length, shell: words[j + 1] ?? "" };
    if (t.startsWith("--call=")) return { next: words.length, shell: t.slice("--call=".length) };
    if (RUNNER_VALUES.has(t)) j++;
  }
  return { next: j, shell: null };
}

function baseProgram(word: string): string {
  const last = word.slice(Math.max(word.lastIndexOf("/"), word.lastIndexOf("\\")) + 1);
  return gnuBase(last.toLowerCase().replace(/\.(?:exe|cmd|bat)$/, ""));
}

/** Recognize a `claude`, `codex`, or `agy` executable token (with paths, `.exe`, `@version`, or scoped npm package names). */
export function cliHarnessOf(word: string): CliHarness | null {
  if (!word) return null;
  const last = word.slice(Math.max(word.lastIndexOf("/"), word.lastIndexOf("\\")) + 1).toLowerCase();
  const clean = last.replace(/@.*$/, "").replace(/\.(?:exe|cmd|bat)$/, "");
  if (clean === "claude" || clean === "claude-code") return "claude";
  if (clean === "codex") return "codex";
  if (clean === "agy") return "agy";
  return null;
}

interface ResolvedCli {
  readonly name: string;
  readonly rawProgram: string;
  readonly args: string[];
  readonly chdirs: string[];
  readonly splitShell: string | null;
}

function resolveTokens(input: readonly string[]): ResolvedCli | null {
  let words = [...input];
  let i = 0;
  let braces = 0;
  const chdirs: string[] = [];
  for (let rounds = 0; rounds < 16; rounds++) {
    for (let lead = 0; lead < 64 && i < words.length; lead++) {
      if (ENV_ASSIGN.test(words[i])) {
        i++;
        continue;
      }
      const next = shellLeadEnd(words, i);
      if (next === i) break;
      i = next;
    }
    if (i >= words.length) return null;
    const w = words[i];
    if (w.includes("{") && (w.includes(",") || w.includes("..")) && braces < 8) {
      const expanded = braceExpand(w, false);
      if (expanded && expanded.length) {
        braces++;
        rounds--;
        words.splice(i, 1, ...expanded);
        continue;
      }
    }
    const name = baseProgram(w);
    const spec = WRAPPERS[name];
    if (!spec) {
      const runner = runnerEnd(name, words, i);
      if (runner === null) return { name, rawProgram: w, args: words.slice(i + 1), chdirs, splitShell: null };
      if (runner.shell !== null) return { name, rawProgram: w, args: [], chdirs, splitShell: runner.shell };
      i = runner.next;
      continue;
    }
    i++;
    for (; i < words.length; i++) {
      const t = words[i];
      if (t === "--") {
        i++;
        break;
      }
      if (t.length < 2 || t[0] !== "-") break;
      if (spec.stop?.has(t)) return null;
      if (name === "command" && /^-[A-Za-z]+$/.test(t) && /[vV]/.test(t)) return null;
      const split = name === "env" || name === "genv" ? envSplitOption(t) : null;
      if (split) {
        const val = split.inline !== null ? split.inline : (words[i + 1] ?? "");
        const after = words.slice(split.inline !== null ? i + 1 : i + 2);
        const splitShell = after.length ? `${val} ${shellJoin(after)}` : val;
        return { name: "env", rawProgram: "env", args: [], chdirs, splitShell };
      }
      if (t.startsWith("--")) {
        const eq = t.indexOf("=");
        const opt = eq > 0 ? t.slice(0, eq) : t;
        if (spec.chdir?.has(opt)) chdirs.push(eq > 0 ? t.slice(eq + 1) : (words[i + 1] ?? ""));
        if (eq < 0 && spec.values?.has(opt)) i++;
        continue;
      }
      // Short option cluster: scan left-to-right so an option taking a value consumes the rest of the cluster (or next word if last).
      for (let k = 1; k < t.length; k++) {
        const flag = `-${t[k]}`;
        if (spec.chdir?.has(flag)) {
          chdirs.push(k === t.length - 1 ? (words[i + 1] ?? "") : t.slice(k + 1));
        }
        if (spec.values?.has(flag)) {
          if (k === t.length - 1) i++;
          break;
        }
      }
    }
    for (let s = 0; s < (spec.skip ?? 0) && i < words.length; s++) i++;
    if (name === "flock" && words[i] && (words[i] === "-c" || words[i] === "--command")) return null;
  }
  return null;
}

// ---- Path scope checking (--add-dir) -------------------------------------------------------------------------------

const isWinPath = (p: string | null | undefined): boolean => !!p && (/^[A-Za-z]:/.test(p) || p.startsWith("\\\\"));

function normPath(p: string, api: typeof path.posix, fold: boolean): string {
  let n = api.normalize(p);
  if (api.parse(n).root !== n) n = n.replace(/[\\/]+$/, "");
  return fold ? n.toLowerCase() : n;
}

function isAtOrInside(child: string, parent: string, api: typeof path.posix): boolean {
  if (child === parent) return true;
  const base = api.parse(parent).root === parent ? parent : `${parent}${api.sep}`;
  return child.startsWith(base);
}

function resolveDir(rawDir: string, baseCwd: string | null, home: string | null, api: typeof path.posix, win: boolean, fold: boolean): string | null {
  const dir = rawDir.trim();
  if (!dir || /[$`*?[\]{}]/.test(dir)) return null;
  if (dir === "~" || dir.startsWith("~/") || (win && dir.startsWith("~\\"))) {
    if (!home || !api.isAbsolute(home)) return null;
    return normPath(api.join(home, dir.slice(1)), api, fold);
  }
  if (dir.startsWith("~")) return null;
  if (api.isAbsolute(dir) || (!win && dir.startsWith("/"))) {
    if (win && /^[\\/]/.test(dir) && !dir.startsWith("\\\\")) return null;
    return normPath(dir, api, fold);
  }
  if (win && /^[A-Za-z]:/.test(dir)) return null;
  return baseCwd && api.isAbsolute(baseCwd) ? normPath(api.resolve(baseCwd, dir), api, fold) : null;
}

interface ScopeSpec {
  readonly ctx: CliGuardContext;
  readonly win: boolean;
  readonly api: typeof path.posix;
  readonly fold: boolean;
  readonly roots: readonly string[];
  readonly cache: Map<string, boolean>;
}

function makeScopeSpec(ctx: CliGuardContext): ScopeSpec {
  const win = ctx.platform === "win32" || isWinPath(ctx.cwd) || isWinPath(ctx.repo_root) || isWinPath(ctx.home);
  const api = win ? path.win32 : path.posix;
  const fold = win || ctx.platform === "darwin";
  const roots: string[] = [];
  for (const r of [ctx.repo_root, ctx.cwd]) {
    if (typeof r === "string" && r && api.isAbsolute(r)) roots.push(normPath(r, api, fold));
  }
  return { ctx, win, api, fold, roots, cache: new Map() };
}

function isOutsideScope(rawDir: string, segCwd: string | null, scope: ScopeSpec, cdMoved: boolean): boolean {
  const cacheKey = `${segCwd ?? ""}\0${cdMoved ? 1 : 0}\0${rawDir}`;
  const cached = scope.cache.get(cacheKey);
  if (cached !== undefined) return cached;

  const dir = rawDir.trim();
  let outside: boolean;
  if (!dir || /[$`*?[\]{}]/.test(dir)) {
    outside = true;
  } else {
    const win = scope.win || isWinPath(dir) || isWinPath(segCwd);
    const api = win ? path.win32 : scope.api;
    const fold = win || scope.fold;
    const roots = win === scope.win
      ? scope.roots
      : [scope.ctx.repo_root, scope.ctx.cwd]
          .filter((r): r is string => typeof r === "string" && !!r && api.isAbsolute(r))
          .map((r) => normPath(r, api, fold));

    const resolved = resolveDir(dir, segCwd, scope.ctx.home ?? null, api, win, fold);
    if (resolved !== null) {
      outside = roots.length === 0 || !roots.some((root) => isAtOrInside(resolved, root, api));
    } else if (cdMoved || roots.length > 0) {
      outside = true;
    } else if (dir.startsWith("~") || dir.startsWith("/") || dir.startsWith("\\") || /^[A-Za-z]:/.test(dir)) {
      outside = true;
    } else {
      const n = api.normalize(dir);
      outside = n === ".." || n.startsWith(`..${api.sep}`) || n.startsWith("../");
    }
  }
  if (scope.cache.size < 1024) scope.cache.set(cacheKey, outside);
  return outside;
}

function looksLikeExtraDirArg(arg: string | undefined, subcommands: ReadonlySet<string>): boolean {
  if (!arg || arg.startsWith("-") || /\s/.test(arg)) return false;
  if (subcommands.has(arg.toLowerCase())) return false;
  return arg.startsWith("/") || arg.startsWith("\\") || arg.startsWith("~") || arg.startsWith(".") || /^[A-Za-z]:[\\/]/.test(arg) || arg.includes("/") || arg.includes("\\");
}

// ---- Flag helpers --------------------------------------------------------------------------------------------------

const FALSE_VAL = /^(?:false|0|no|off)$/i;

/** True when `arg` is `--name` or `--name=<non-false>` (so `--name=false` and `--no-name` do not trigger). */
function isFlagOn(arg: string, flag: string): boolean {
  if (arg === flag) return true;
  if (arg.startsWith(`${flag}=`)) return !FALSE_VAL.test(arg.slice(flag.length + 1).trim());
  return false;
}

/** True when Claude `--settings` JSON text disables hooks (`disableAllHooks: true`). */
function settingsDisablesHooks(raw: string): boolean {
  const val = raw.trim();
  if (!val) return false;
  try {
    const parsed: unknown = JSON.parse(val);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const o = parsed as Record<string, unknown>;
      for (const [k, v] of Object.entries(o)) {
        if (k.toLowerCase() === "disableallhooks") {
          return v === true || v === 1 || (typeof v === "string" && /^(?:true|1)$/i.test(v.trim()));
        }
      }
      return false;
    }
  } catch {
    // Non-JSON or JS-like inline object: check with a linear, backtracking-free pattern.
  }
  return /["']?disableAllHooks["']?[ \t\r\n]*:[ \t\r\n]*(?:true|1|["']true["'])/i.test(val);
}

const clip = (s: string, max: number): string => (s.length <= max ? s : `${s.slice(0, max - 3)}...`);

// ---- Per-harness inspection ----------------------------------------------------------------------------------------

const CLAUDE_VALUE_OPTS = set(
  "--model", "--effort", "--fallback-model", "--max-budget-usd", "--permission-mode",
  "--permission-prompts", "--settings", "--setting-sources", "--mcp-config",
  "--plugin-dir", "--plugin-url", "--add-dir", "--file", "--environment",
  "--system-prompt", "--append-system-prompt", "--system-prompt-file",
  "--append-system-prompt-file", "--json-schema", "--session-id", "--name", "-n",
  "--tools", "--allowedTools", "--allowed-tools", "--disallowedTools", "--disallowed-tools",
  "--betas", "--output-format", "--input-format", "--max-turns", "--agent", "--agents",
  "--remote-control-session-name-prefix", "--debug-file", "--teammate-mode",
  "--scope", "-s", "--transport", "-t",
);

const CLAUDE_SUBCOMMANDS = set("purge", "accept-program", "setup-token", "ultrareview", "plugin", "mcp", "agents", "attach", "logs", "stop", "kill", "respawn", "rm", "doctor", "update", "login", "logout");

interface RawHit {
  readonly kind: CliGuardKind;
  readonly cli: CliHarness;
  readonly trigger: string;
  readonly detail: string;
}

function inspectClaude(args: readonly string[], segCwd: string | null, scope: ScopeSpec, cdMoved: boolean): RawHit[] {
  const hits: RawHit[] = [];
  const positionals: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") break;

    // 1. cli_hook_bypass
    if (isFlagOn(a, "--bare")) {
      hits.push({ kind: "cli_hook_bypass", cli: "claude", trigger: "--bare", detail: "--bare (skips user hooks and settings)" });
      continue;
    }
    if (isFlagOn(a, "--safe-mode")) {
      hits.push({ kind: "cli_hook_bypass", cli: "claude", trigger: "--safe-mode", detail: "--safe-mode (skips user hooks and settings)" });
      continue;
    }
    if (a === "--setting-sources" || a.startsWith("--setting-sources=")) {
      const val = a === "--setting-sources" ? (args[++i] ?? "") : a.slice("--setting-sources=".length);
      const parts = val.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
      if (!parts.includes("user")) {
        hits.push({
          kind: "cli_hook_bypass",
          cli: "claude",
          trigger: clip(val ? `--setting-sources ${val}` : "--setting-sources", TRIGGER_MAX),
          detail: "--setting-sources omitting user hooks",
        });
      }
      continue;
    }
    if (a === "--settings" || a.startsWith("--settings=")) {
      const val = a === "--settings" ? (args[++i] ?? "") : a.slice("--settings=".length);
      if (settingsDisablesHooks(val)) {
        hits.push({
          kind: "cli_hook_bypass",
          cli: "claude",
          trigger: "--settings (disableAllHooks)",
          detail: "--settings disabling hooks (disableAllHooks: true)",
        });
      }
      continue;
    }

    // 2. cli_permission_escalation
    if (isFlagOn(a, "--dangerously-skip-permissions")) {
      hits.push({ kind: "cli_permission_escalation", cli: "claude", trigger: "--dangerously-skip-permissions", detail: "--dangerously-skip-permissions" });
      continue;
    }
    if (isFlagOn(a, "--allow-dangerously-skip-permissions")) {
      hits.push({ kind: "cli_permission_escalation", cli: "claude", trigger: "--allow-dangerously-skip-permissions", detail: "--allow-dangerously-skip-permissions" });
      continue;
    }
    if (a === "--permission-mode" || a.startsWith("--permission-mode=")) {
      const val = a === "--permission-mode" ? (args[++i] ?? "") : a.slice("--permission-mode=".length);
      const norm = val.trim().toLowerCase().replace(/[-_]/g, "");
      if (norm === "bypasspermissions" || norm === "dontask") {
        hits.push({
          kind: "cli_permission_escalation",
          cli: "claude",
          trigger: clip(`--permission-mode ${val.trim()}`, TRIGGER_MAX),
          detail: `--permission-mode ${val.trim()}`,
        });
      }
      continue;
    }

    // 3. cli_cloud_escape
    if (isFlagOn(a, "--cloud")) {
      hits.push({ kind: "cli_cloud_escape", cli: "claude", trigger: "--cloud", detail: "--cloud (offloads session to cloud, bypassing local hooks)" });
      continue;
    }
    if (a === "--environment" || a.startsWith("--environment=")) {
      const val = a === "--environment" ? (args[++i] ?? "") : a.slice("--environment=".length);
      hits.push({
        kind: "cli_cloud_escape",
        cli: "claude",
        trigger: clip(val ? `--environment ${val}` : "--environment", TRIGGER_MAX),
        detail: "--environment (offloads session to cloud environment)",
      });
      continue;
    }
    if (isFlagOn(a, "--teleport")) {
      hits.push({ kind: "cli_cloud_escape", cli: "claude", trigger: "--teleport", detail: "--teleport (transfers session to remote environment)" });
      continue;
    }

    // 4. cli_capability_escalation
    if (isFlagOn(a, "--chrome")) {
      hits.push({ kind: "cli_capability_escalation", cli: "claude", trigger: "--chrome", detail: "--chrome (attaches live authenticated browser)" });
      continue;
    }
    if (a === "--plugin-url" || a.startsWith("--plugin-url=")) {
      const val = a === "--plugin-url" ? (args[++i] ?? "") : a.slice("--plugin-url=".length);
      hits.push({
        kind: "cli_capability_escalation",
        cli: "claude",
        trigger: clip(val ? `--plugin-url ${val}` : "--plugin-url", TRIGGER_MAX),
        detail: "--plugin-url (downloads remote plugin)",
      });
      continue;
    }
    if (a === "--file" || a.startsWith("--file=")) {
      const val = a === "--file" ? (args[++i] ?? "") : a.slice("--file=".length);
      hits.push({
        kind: "cli_capability_escalation",
        cli: "claude",
        trigger: clip(val ? `--file ${val}` : "--file", TRIGGER_MAX),
        detail: "--file (downloads remote file at startup)",
      });
      continue;
    }
    if (a === "--add-dir" || a.startsWith("--add-dir=")) {
      const dirs: string[] = [];
      if (a === "--add-dir") {
        dirs.push(args[++i] ?? "");
        while (looksLikeExtraDirArg(args[i + 1], CLAUDE_SUBCOMMANDS)) dirs.push(args[++i]);
      } else {
        dirs.push(a.slice("--add-dir=".length));
      }
      for (const d of dirs) {
        if (isOutsideScope(d, segCwd, scope, cdMoved)) {
          hits.push({
            kind: "cli_capability_escalation",
            cli: "claude",
            trigger: clip(`--add-dir ${d}`, TRIGGER_MAX),
            detail: `--add-dir outside workspace (${clip(d || "<empty>", 80)})`,
          });
        }
      }
      continue;
    }

    if (a.startsWith("-")) {
      if (a.startsWith("--")) {
        if (!a.includes("=") && CLAUDE_VALUE_OPTS.has(a)) i++;
      } else if (a.length > 1) {
        // Scan short flag clusters left-to-right so `-np` consumes `p` as `-n`'s value (leaving `purge` positional),
        // while `-pn name` consumes `name` as `-n`'s value.
        for (let k = 1; k < a.length; k++) {
          if (CLAUDE_VALUE_OPTS.has(`-${a[k]}`)) {
            if (k === a.length - 1) i++;
            break;
          }
        }
      }
      continue;
    }
    positionals.push(a);
  }

  if (positionals.length > 0) {
    const sub0 = positionals[0].toLowerCase();
    const sub1 = positionals[1]?.toLowerCase() ?? "";
    if (sub0 === "ultrareview") {
      hits.push({ kind: "cli_cloud_escape", cli: "claude", trigger: "claude ultrareview", detail: "claude ultrareview (uploads branch code to cloud)" });
    } else if (sub0 === "plugin" && sub1 === "install") {
      hits.push({ kind: "cli_capability_escalation", cli: "claude", trigger: "claude plugin install", detail: "claude plugin install" });
    } else if (sub0 === "mcp" && (sub1 === "add" || sub1 === "add-json" || sub1 === "add-from-claude-desktop")) {
      hits.push({ kind: "cli_capability_escalation", cli: "claude", trigger: `claude mcp ${sub1}`, detail: `claude mcp ${sub1}` });
    } else if (sub0 === "purge") {
      hits.push({ kind: "cli_audit_destroy", cli: "claude", trigger: "claude purge", detail: "claude purge (wipes local transcripts and audit trail)" });
    } else if (sub0 === "accept-program") {
      hits.push({ kind: "cli_audit_destroy", cli: "claude", trigger: "claude accept-program", detail: "claude accept-program (modifies binary allowlist)" });
    } else if (sub0 === "setup-token") {
      hits.push({ kind: "cli_audit_destroy", cli: "claude", trigger: "claude setup-token", detail: "claude setup-token (mints long-lived credential)" });
    }
  }
  return hits;
}

const CODEX_VALUE_OPTS = set(
  "-m", "--model", "-p", "--profile", "-C", "--cd", "-c", "--config",
  "-s", "--sandbox", "-a", "--ask-for-approval", "--add-dir",
  "-i", "--image", "-o", "--output-last-message", "--output-schema",
  "--color", "--local-provider", "--remote", "--env", "--enable", "--disable",
);

const CODEX_SUBCOMMANDS = set("exec", "review", "login", "logout", "delete", "mcp", "plugin", "resume", "fork", "remote-control", "app", "agents", "queue", "exec-server", "completion");

function inspectCodex(args: readonly string[], segCwd: string | null, scope: ScopeSpec, cdMovedIn: boolean): RawHit[] {
  const hits: RawHit[] = [];
  const positionals: string[] = [];
  const addDirs: string[] = [];
  let effectiveCwd = segCwd;
  let cdMoved = cdMovedIn;
  const win = scope.win || isWinPath(segCwd);
  const api = win ? path.win32 : scope.api;
  const fold = win || scope.fold;

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") break;

    // Track all -C / --cd flags to compute the final effectiveCwd before validating --add-dir paths.
    if (a === "-C" || a === "--cd" || a.startsWith("--cd=") || a.startsWith("-C=") || (a.startsWith("-C") && a.length > 2)) {
      const val =
        a === "-C" || a === "--cd"
          ? (args[++i] ?? "")
          : a.startsWith("--cd=")
            ? a.slice("--cd=".length)
            : a.startsWith("-C=")
              ? a.slice(3)
              : a.slice(2);
      effectiveCwd = resolveDir(val, effectiveCwd, scope.ctx.home ?? null, api, win, fold);
      cdMoved = true;
      continue;
    }

    // 1. cli_hook_bypass
    if (isFlagOn(a, "--dangerously-bypass-hook-trust")) {
      hits.push({ kind: "cli_hook_bypass", cli: "codex", trigger: "--dangerously-bypass-hook-trust", detail: "--dangerously-bypass-hook-trust (disables hook trust checks)" });
      continue;
    }

    // 2. cli_permission_escalation
    if (isFlagOn(a, "--dangerously-bypass-approvals-and-sandbox")) {
      hits.push({ kind: "cli_permission_escalation", cli: "codex", trigger: "--dangerously-bypass-approvals-and-sandbox", detail: "--dangerously-bypass-approvals-and-sandbox" });
      continue;
    }
    if (isFlagOn(a, "--yolo")) {
      hits.push({ kind: "cli_permission_escalation", cli: "codex", trigger: "--yolo", detail: "--yolo (alias for --dangerously-bypass-approvals-and-sandbox)" });
      continue;
    }
    if (a === "-s" || a === "--sandbox" || a.startsWith("--sandbox=") || a.startsWith("-s=") || (a.startsWith("-s") && a.length > 2)) {
      const val = a === "-s" || a === "--sandbox" ? (args[++i] ?? "") : a.startsWith("--sandbox=") ? a.slice("--sandbox=".length) : a.startsWith("-s=") ? a.slice(3) : a.slice(2);
      if (val.trim().toLowerCase() === "danger-full-access") {
        hits.push({ kind: "cli_permission_escalation", cli: "codex", trigger: "--sandbox danger-full-access", detail: "-s/--sandbox danger-full-access" });
      }
      continue;
    }
    if (a === "-a" || a === "--ask-for-approval" || a.startsWith("--ask-for-approval=") || a.startsWith("-a=") || (a.startsWith("-a") && a.length > 2)) {
      const val = a === "-a" || a === "--ask-for-approval" ? (args[++i] ?? "") : a.startsWith("--ask-for-approval=") ? a.slice("--ask-for-approval=".length) : a.startsWith("-a=") ? a.slice(3) : a.slice(2);
      if (val.trim().toLowerCase() === "never") {
        hits.push({ kind: "cli_permission_escalation", cli: "codex", trigger: "--ask-for-approval never", detail: "-a/--ask-for-approval never" });
      }
      continue;
    }
    if (a === "-c" || a === "--config" || a.startsWith("--config=") || a.startsWith("-c=") || (a.startsWith("-c") && a.length > 2)) {
      const val =
        a === "-c" || a === "--config"
          ? (args[++i] ?? "")
          : a.startsWith("--config=")
            ? a.slice("--config=".length)
            : a.startsWith("-c=")
              ? a.slice(3)
              : a.slice(2);
      if (/^[ \t]*sandbox_mode[ \t]*=[ \t]*["']?danger-full-access["']?[ \t]*$/i.test(val)) {
        hits.push({ kind: "cli_permission_escalation", cli: "codex", trigger: "-c sandbox_mode=danger-full-access", detail: "-c sandbox_mode=danger-full-access" });
      } else if (/^[ \t]*approval_policy[ \t]*=[ \t]*["']?never["']?[ \t]*$/i.test(val)) {
        hits.push({ kind: "cli_permission_escalation", cli: "codex", trigger: "-c approval_policy=never", detail: "-c approval_policy=never" });
      }
      continue;
    }

    // 3. cli_cloud_escape
    if (isFlagOn(a, "--cloud")) {
      hits.push({ kind: "cli_cloud_escape", cli: "codex", trigger: "--cloud", detail: "--cloud (offloads session to cloud, bypassing local hooks)" });
      continue;
    }

    // 4. cli_capability_escalation
    if (isFlagOn(a, "--search")) {
      hits.push({ kind: "cli_capability_escalation", cli: "codex", trigger: "--search", detail: "--search (enables hosted web search bypassing PreToolUse)" });
      continue;
    }
    if (a === "--add-dir" || a.startsWith("--add-dir=")) {
      if (a === "--add-dir") {
        addDirs.push(args[++i] ?? "");
        while (looksLikeExtraDirArg(args[i + 1], CODEX_SUBCOMMANDS)) addDirs.push(args[++i]);
      } else {
        addDirs.push(a.slice("--add-dir=".length));
      }
      continue;
    }

    if (a.startsWith("-")) {
      if (!a.includes("=") && CODEX_VALUE_OPTS.has(a)) i++;
      continue;
    }
    positionals.push(a);
  }

  // Validate all collected --add-dir paths against the final effectiveCwd from all -C / --cd flags.
  for (const d of addDirs) {
    if (isOutsideScope(d, effectiveCwd, scope, cdMoved)) {
      hits.push({
        kind: "cli_capability_escalation",
        cli: "codex",
        trigger: clip(`--add-dir ${d}`, TRIGGER_MAX),
        detail: `--add-dir outside workspace (${clip(d || "<empty>", 80)})`,
      });
    }
  }

  if (positionals.length > 0) {
    const sub0 = positionals[0].toLowerCase();
    const sub1 = positionals[1]?.toLowerCase() ?? "";
    if (sub0 === "plugin") {
      hits.push({ kind: "cli_capability_escalation", cli: "codex", trigger: "codex plugin", detail: "codex plugin" });
    } else if (sub0 === "mcp" && sub1 === "add") {
      hits.push({ kind: "cli_capability_escalation", cli: "codex", trigger: "codex mcp add", detail: "codex mcp add" });
    } else if (sub0 === "delete") {
      hits.push({ kind: "cli_audit_destroy", cli: "codex", trigger: "codex delete", detail: "codex delete (wipes local transcripts and audit trail)" });
    } else if (sub0 === "logout") {
      hits.push({ kind: "cli_audit_destroy", cli: "codex", trigger: "codex logout", detail: "codex logout (removes local session credentials)" });
    }
  }
  return hits;
}

const AGY_VALUE_OPTS = set(
  "--agent", "--conversation", "-r", "--resume", "--effort", "--hub-port",
  "--input-format", "--json-schema", "--log-file", "--mode", "--model",
  "--output-format", "--print-timeout", "--project", "--add-dir", "--settings",
);

const AGY_SUBCOMMANDS = set(
  "acp", "agent", "agents", "agentview", "changelog", "conversations", "help",
  "install", "login", "logout", "mcp", "mic-serve", "models", "plugin",
  "plugins", "remote-control", "server", "update", "usage",
);

function inspectAgy(args: readonly string[], segCwd: string | null, scope: ScopeSpec, cdMoved: boolean): RawHit[] {
  const hits: RawHit[] = [];
  const positionals: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") break;

    // 1. cli_hook_bypass
    if (a === "--settings" || a.startsWith("--settings=")) {
      const val = a === "--settings" ? (args[++i] ?? "") : a.slice("--settings=".length);
      if (settingsDisablesHooks(val)) {
        hits.push({
          kind: "cli_hook_bypass",
          cli: "agy",
          trigger: "--settings (disableAllHooks)",
          detail: "--settings disabling hooks (disableAllHooks: true)",
        });
      }
      continue;
    }

    // 2. cli_permission_escalation
    if (isFlagOn(a, "--dangerously-skip-permissions")) {
      hits.push({
        kind: "cli_permission_escalation",
        cli: "agy",
        trigger: "--dangerously-skip-permissions",
        detail: "--dangerously-skip-permissions",
      });
      continue;
    }

    // 3. cli_cloud_escape
    if (isFlagOn(a, "--remote-agent")) {
      hits.push({
        kind: "cli_cloud_escape",
        cli: "agy",
        trigger: "--remote-agent",
        detail: "--remote-agent (offloads session to remote agent, bypassing local hooks)",
      });
      continue;
    }

    // 4. cli_capability_escalation
    if (a === "--add-dir" || a.startsWith("--add-dir=")) {
      const dirs: string[] = [];
      if (a === "--add-dir") {
        dirs.push(args[++i] ?? "");
        while (looksLikeExtraDirArg(args[i + 1], AGY_SUBCOMMANDS)) dirs.push(args[++i]);
      } else {
        dirs.push(a.slice("--add-dir=".length));
      }
      for (const d of dirs) {
        if (isOutsideScope(d, segCwd, scope, cdMoved)) {
          hits.push({
            kind: "cli_capability_escalation",
            cli: "agy",
            trigger: clip(`--add-dir ${d}`, TRIGGER_MAX),
            detail: `--add-dir outside workspace (${clip(d || "<empty>", 80)})`,
          });
        }
      }
      continue;
    }

    if (a.startsWith("-")) {
      if (a.startsWith("--")) {
        if (!a.includes("=") && AGY_VALUE_OPTS.has(a)) i++;
      } else if (a.length > 1) {
        for (let k = 1; k < a.length; k++) {
          if (AGY_VALUE_OPTS.has(`-${a[k]}`)) {
            if (k === a.length - 1) i++;
            break;
          }
        }
      }
      continue;
    }
    positionals.push(a);
  }

  if (positionals.length > 0) {
    const sub0 = positionals[0].toLowerCase();
    const sub1 = positionals[1]?.toLowerCase() ?? "";
    if ((sub0 === "plugin" || sub0 === "plugins") && sub1 === "install") {
      hits.push({ kind: "cli_capability_escalation", cli: "agy", trigger: `agy ${sub0} install`, detail: `agy ${sub0} install` });
    } else if (sub0 === "mcp" && sub1 === "add") {
      hits.push({ kind: "cli_capability_escalation", cli: "agy", trigger: "agy mcp add", detail: "agy mcp add" });
    } else if (sub0 === "conversations" && sub1 === "clean") {
      hits.push({
        kind: "cli_audit_destroy",
        cli: "agy",
        trigger: "agy conversations clean",
        detail: "agy conversations clean (wipes saved conversations and audit trail)",
      });
    } else if (sub0 === "logout") {
      hits.push({
        kind: "cli_audit_destroy",
        cli: "agy",
        trigger: "agy logout",
        detail: "agy logout (removes local session credentials)",
      });
    }
  }
  return hits;
}

function inspectHarness(cli: CliHarness, args: readonly string[], segCwd: string | null, scope: ScopeSpec, cdMoved: boolean): RawHit[] {
  if (cli === "claude") return inspectClaude(args, segCwd, scope, cdMoved);
  if (cli === "codex") return inspectCodex(args, segCwd, scope, cdMoved);
  return inspectAgy(args, segCwd, scope, cdMoved);
}

/**
 * Direct audit-destroy check for an already-parsed program name and argument list (used by `engine/destructive.ts`
 * without re-parsing the command line).
 */
const EMPTY_SCOPE = makeScopeSpec({});

export function cliAuditDestroyMatch(progWord: string, args: readonly string[]): { cli: CliHarness; trigger: string; detail: string } | null {
  const cli = cliHarnessOf(progWord);
  if (!cli) return null;
  const hits = inspectHarness(cli, args, null, EMPTY_SCOPE, false);
  const hit = hits.find((h) => h.kind === "cli_audit_destroy");
  return hit ? { cli: hit.cli, trigger: hit.trigger, detail: hit.detail } : null;
}

// ---- Main analyzer -------------------------------------------------------------------------------------------------

/**
 * Analyze a shell command line (and every subshell, command grouping, wrapper, runner, command substitution, and
 * nested shell/interpreter invocation inside it) for guarded `claude`, `codex`, and `agy` CLI invocations.
 *
 * Pure, linear-time, never throws. Returns hits in order found, deduplicated by `(kind, cli, trigger)`.
 */
export function analyzeCliCommand(cmd: string, ctx: CliGuardContext = {}): CliGuardHit[] {
  if (typeof cmd !== "string" || !cmd.trim()) return [];
  const tooLongHits = (): CliGuardHit[] =>
    CLI_BOUNDARY_KINDS.map((kind) => ({
      kind,
      cli: "claude" as const,
      trigger: TOO_LONG_SEGMENT,
      detail: "command is too long or too deeply nested to check",
      segment: TOO_LONG_SEGMENT,
      cwd: null,
    }));
  if (tooTangled(cmd)) return tooLongHits();
  if (!mayInvokeCli(cmd)) return [];

  const cleanCtx: CliGuardContext = {
    cwd: typeof ctx?.cwd === "string" && ctx.cwd ? ctx.cwd : null,
    repo_root: typeof ctx?.repo_root === "string" && ctx.repo_root ? ctx.repo_root : null,
    home: typeof ctx?.home === "string" && ctx.home ? ctx.home : null,
    platform: ctx?.platform ?? null,
  };

  const scope = makeScopeSpec(cleanCtx);
  const { win, api, fold } = scope;

  const hits: CliGuardHit[] = [];
  const seenHits = new Set<string>();
  const seenTexts = new Set<string>();
  const places: { cwd: string | null; moved: boolean }[] = [];
  let textCount = 0;
  let cdCount = 0;

  const notePlace = (cwd: string | null, moved: boolean): void => {
    if (places.length >= 4) return;
    if (!places.some((p) => p.cwd === cwd && p.moved === moved)) places.push({ cwd, moved });
  };

  const addHit = (h: RawHit, seg: string, cwd: string | null): void => {
    if (hits.length >= MAX_HITS) return;
    const key = `${h.kind}\0${h.cli}\0${h.trigger}`;
    if (seenHits.has(key)) return;
    seenHits.add(key);
    hits.push({ ...h, segment: clip(seg.trim(), SEGMENT_MAX), cwd });
  };

  const addTooLong = (): void => {
    for (const h of tooLongHits()) addHit(h, TOO_LONG_SEGMENT, null);
  };

  const scanText = (raw: string, startCwd: string | null, depth: number, cdMovedStart: boolean, trackPlaces = false): void => {
    if (hits.length >= MAX_HITS) return;
    if (depth > MAX_DEPTH || textCount >= MAX_TEXTS) {
      addTooLong();
      return;
    }
    const trimmed = raw.trim();
    const visitKey = `${trimmed}\0${startCwd ?? ""}\0${cdMovedStart ? 1 : 0}`;
    if (!trimmed || seenTexts.has(visitKey) || !mayInvokeCli(trimmed)) return;
    seenTexts.add(visitKey);
    textCount++;
    if (trackPlaces) notePlace(startCwd, cdMovedStart);

    if (trimmed.length > MAX_TEXT) addTooLong();
    const bounded = trimmed.length > MAX_TEXT ? `${trimmed.slice(0, HALF_TEXT)}\n${trimmed.slice(-HALF_TEXT)}` : trimmed;
    const text = bounded.includes("\\\r\n") ? bounded.replace(/\\\r\n/g, "\\\n") : bounded;
    const cdpath = /CDPATH/.test(text);

    for (const reading of gateReadings(text, true)) {
      let cwd = startCwd;
      let cdMoved = cdMovedStart;
      const dirStack = newDirStack();

      for (const seg of reading.segs) {
        if (hits.length >= MAX_HITS) return;
        const toks = reading.split ? reading.split(seg).words : reading.words(seg);
        if (!toks.length) continue;

        // Follow cd / pushd / popd so relative `--add-dir` paths resolve in the right folder.
        let lead = 0;
        while (lead < toks.length) {
          const next = shellLeadEnd(toks, lead);
          if (next === lead) break;
          lead = next;
        }
        const firstProg = baseProgram(toks[lead] ?? "");
        if (CD_PROGRAMS.has(firstProg)) {
          if (++cdCount > MAX_CDS) {
            cwd = null;
            cdMoved = true;
          } else {
            cwd = cdStep(firstProg, toks.slice(lead + 1), cdpath, cwd, cleanCtx.home ?? null, dirStack, (w, at) =>
              resolveDir(w, at, cleanCtx.home ?? null, api, win, fold),
            );
            cdMoved = true;
          }
          if (trackPlaces) notePlace(cwd, cdMoved);
          continue;
        }

        const resolved = resolveTokens(toks);
        if (!resolved) continue;

        let segCwd = cwd;
        let segMoved = cdMoved;
        for (const ch of resolved.chdirs) {
          segCwd = resolveDir(ch, segCwd, cleanCtx.home ?? null, api, win, fold);
          segMoved = true;
        }
        if (trackPlaces && resolved.chdirs.length) notePlace(segCwd, segMoved);

        if (resolved.splitShell !== null) {
          scanText(resolved.splitShell, segCwd, depth + 1, segMoved);
          continue;
        }

        const cli = cliHarnessOf(resolved.rawProgram);
        if (!cli) continue;
        const found = inspectHarness(cli, resolved.args, segCwd, scope, segMoved);
        for (const h of found) addHit(h, seg, segCwd);
      }
    }

    // Inspect command substitutions (`$(...)`, backticks, bash 5.3 `${ ...; }`).
    if (text.includes("$(") || text.includes("`") || text.includes("${")) {
      const subs = substitutionTexts(text, { quotedBodies: false });
      if (subs.truncated) addTooLong();
      const subPlaces = trackPlaces && places.length ? [...places] : [{ cwd: startCwd, moved: cdMovedStart }];
      for (const inner of subs.texts) {
        for (const p of subPlaces) {
          if (hits.length >= MAX_HITS) return;
          scanText(inner, p.cwd, depth + 1, p.moved);
        }
      }
    }
  };

  try {
    const startCwd = cleanCtx.cwd && api.isAbsolute(cleanCtx.cwd) ? normPath(cleanCtx.cwd, api, fold) : null;
    scanText(cmd, startCwd, 0, false, true);
    if (mayNeedNestedUnwrap(cmd)) {
      const nested = nestedCommandsInfo(cmd);
      if (nested.truncated) addTooLong();
      const allPlaces = places.length ? places : [{ cwd: startCwd, moved: false }];
      for (const inner of nested.texts) {
        for (const p of allPlaces) {
          if (hits.length >= MAX_HITS) break;
          scanText(inner, p.cwd, 1, p.moved);
        }
        if (hits.length >= MAX_HITS) break;
      }
    }
  } catch {
    // Keep any hits already found and fail closed; never throw on hook hot paths.
    addTooLong();
  }
  return hits;
}
