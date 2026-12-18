// The pure core of scope modes (engine/modes.ts): what a tool call needs (capabilitiesOf), what a mode allows
// (modeVerdict, effectiveRows) and the strict-mode escapes (escapeCommand, escapeContextFor; D35). It opens no
// database and runs no program; escapeContextFor reads a repository's git files, and capabilitiesOf reads the
// checked-out branch of a folder a commit moves into. engine/modes.ts re-exports all of it,
// and the hook clients' offline lock check (S/mission-lock.ts) loads this module alone, so the check never pulls in
// the ledger (node:sqlite) or the approval store.
import fs from "node:fs";
import path from "node:path";
import { gitCommonDirFor, resolveRepo } from "../workstream.ts";
import { segments, shellWriteTargets, stripHeredocs, stripWrappers, tokens } from "./commands.ts";
import type { ModeName, RemoteKind, ScopeLevel } from "./confirm.ts";
import { DEFAULT_PROTECTED_BRANCHES, DEFAULT_RM_ALLOW, TOO_LONG_SEGMENT, destructiveShell, type DestructiveHit } from "./destructive.ts";
import type { ToolItem } from "./normalize.ts";
import { normalizeToolName, READ_VERBS, type OutboundCall } from "./outbound.ts";
import { nestedCommandsInfo } from "./shell-unwrap.ts";
import { executorLaunched } from "../v3/gate.ts";

export type { ModeDraft, ModeName, ScopeLevel } from "./confirm.ts";

export type Capability = "read" | "run_local" | "edit_docs" | "edit_code" | "git_local" | "git_main" | "push" | "send" | "draft" | "destructive";
export type ModeSetBy = "human_cli" | "human_ui" | "human_remote" | "agent_mcp" | "agent_cli" | "auto_policy";

export interface ModeRow {
  mode_id: string;
  scope: ScopeLevel;
  target_id: string;
  mode: ModeName;
  allow_docs: number;
  protect_main: number;
  set_by: ModeSetBy;
  set_via: RemoteKind | null;
  reason: string | null;
  active: number;
  created_at: number;
  expires_at: number | null;
  proof_id: string | null;
  ended_at: number | null;
  ended_by: string | null;
  ended_proof_id: string | null;
}

/**
 * Where a tool call runs, as the mode rows are keyed: the session, its mission, its workstream and its repository.
 * `repo_key` is the repository's realpath git common dir (D35); when it is left out it is read from `repo_root` with
 * gitCommonDirFor. A null field matches no row of that level.
 */
export interface Targets {
  readonly session_id: string | null;
  readonly mission_id: string | null;
  readonly workstream_id: string | null;
  readonly repo_root: string | null;
  readonly repo_key?: string | null;
}

/** What capabilitiesOf knows about where the call runs. Only git_branch is required. */
export interface CapabilityContext {
  /** The branch checked out where the call runs; null when unknown (a commit then counts as touching a protected one). */
  readonly git_branch: string | null;
  /** Branch names a commit must not touch under protect_main; `*` matches any characters. Default main and master. */
  readonly protectedBranches?: readonly string[];
  readonly cwd?: string | null;
  readonly repo_root?: string | null;
  readonly home?: string | null;
  /** Folder names `rm -rf` may delete inside cwd (destructiveShell). Default DEFAULT_RM_ALLOW. */
  readonly rmAllow?: readonly string[];
  readonly platform?: NodeJS.Platform | null;
  /** The harness's tool name, when known: Claude Code's TodoWrite reads as an edit with no file, and edits nothing. */
  readonly tool_name?: string | null;
  /**
   * Told where each local write lands: the absolute folder a written file is in, the folder a git command that changes
   * the repository (a push included) runs in (after a `cd` or `git -C`), the target or folder of a destructive command,
   * and the folder a shell push or publish runs from, with the capability it needs there. Edits Align cannot place (a
   * variable, a relative path after a `cd` it cannot follow, an MCP write tool) are not reported. The mode layer checks
   * the locks of the repository each folder is in (writesElsewhere), besides the session's own.
   */
  readonly onWrite?: ((folder: string, cap: Capability) => void) | null;
  /**
   * Told when a push, a commit that may land on a protected branch, or a destructive command runs somewhere Align cannot
   * place (a `cd` to a variable, `--git-dir`, `GIT_DIR=`, a destructive target it cannot resolve). It may be any
   * repository, so the mode layer refuses it while a lock on a repository would refuse that capability there
   * (UNPLACED_WRITE_TEXT). Edits are not reported here (Known limits 7).
   */
  readonly onUnplaced?: ((cap: Capability) => void) | null;
}

/** Told when a push, commit or destructive command runs in a folder Align cannot place while a repository is locked. */
export const UNPLACED_WRITE_TEXT =
  "Align: this call pushes, commits or runs a destructive command in a folder Align cannot tell (a variable, or a folder it cannot follow), and a lock is set on a repository, so it was not run. Write the folder out plainly, or run the command from that folder.";

export const SCOPE_LEVELS: readonly ScopeLevel[] = Object.freeze(["session", "mission", "workstream", "repo"]);
export const MODE_NAMES: readonly ModeName[] = Object.freeze(["design_only", "draft_only", "gated", "unrestricted"]);
/** Narrowest first (spec 5.3: session > mission > workstream > repo). */
const LEVEL: Readonly<Record<ScopeLevel, number>> = { session: 0, mission: 1, workstream: 2, repo: 3 };

/** Longest scope_modes.target_id and reason a writer accepts. */
export const MODE_TARGET_MAX = 512;
export const MODE_REASON_MAX = 500;

// ---- Pure core -----------------------------------------------------------------------------------------------------

const DOC_EXTENSIONS = [".md", ".mdx", ".markdown", ".txt", ".rst", ".adoc"];
const DOC_FOLDERS: ReadonlySet<string> = new Set(["docs", "doc", "specs", "plans", "design"]);
/** Build files with a docs extension: they run, so editing them is editing code. */
const CODE_DOC_NAMES: ReadonlySet<string> = new Set(["cmakelists.txt"]);

/**
 * True for a documentation file: a .md, .mdx, .markdown, .txt, .rst or .adoc file, or a file under a folder named
 * docs, doc, specs, plans or design. Folder names count only inside `root` (the repository) when an absolute path is
 * given with a root it is inside, or along a relative path that stays inside its folder; an absolute path outside a
 * known root is judged by its extension only, so a repository kept under a folder named `design` does not turn every
 * file in it into a document. `..` steps are resolved first.
 */
export function isDocsPath(p: string, root: string | null = null): boolean {
  if (typeof p !== "string" || !p) return false;
  const posix = path.posix.normalize(p.replace(/\\/g, "/"));
  const name = posix.slice(posix.lastIndexOf("/") + 1).toLowerCase();
  if (!name || CODE_DOC_NAMES.has(name)) return false;
  if (DOC_EXTENSIONS.some((e) => name.endsWith(e) && name.length > e.length)) return true;
  let rel: string | null = null;
  if (path.posix.isAbsolute(posix) || /^[A-Za-z]:\//.test(posix)) {
    if (root) {
      const r = path.posix.normalize(root.replace(/\\/g, "/")).replace(/\/+$/, "");
      if (posix.toLowerCase().startsWith(`${r.toLowerCase()}/`)) rel = posix.slice(r.length + 1);
    }
  } else if (posix !== ".." && !posix.startsWith("../")) rel = posix;
  if (!rel) return false;
  const dirs = rel.split("/").slice(0, -1);
  return dirs.some((d) => DOC_FOLDERS.has(d.toLowerCase()));
}

const progName = (t: string): string => t.slice(Math.max(t.lastIndexOf("/"), t.lastIndexOf("\\")) + 1).toLowerCase().replace(/\.exe$/, "");

/** git global options that take the next word as their value. */
const GIT_OPTS_WITH_ARG: ReadonlySet<string> = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--config-env", "--super-prefix"]);
/** Subcommands that only read the repository (or fetch into it). */
const GIT_READ: ReadonlySet<string> = new Set([
  "status", "log", "diff", "show", "blame", "grep", "rev-parse", "ls-files", "describe", "fetch", "shortlog", "ls-remote", "ls-tree",
  "cat-file", "show-ref", "for-each-ref", "merge-base", "rev-list", "name-rev", "cherry", "count-objects", "verify-commit", "verify-tag",
  "whatchanged", "version", "help", "check-ignore", "check-attr", "diff-tree", "diff-files", "diff-index", "var", "annotate",
]);
/** Subcommands that write a commit onto the checked-out branch. */
const GIT_COMMIT_LIKE: ReadonlySet<string> = new Set(["commit", "merge", "rebase", "cherry-pick", "revert", "am", "pull"]);
const GIT_BRANCH_WRITES = /^(-d|-D|-m|-M|-c|-C|-f|-u|--delete|--move|--copy|--force|--set-upstream-to(=.*)?|--unset-upstream|--edit-description)$/;

function gitReadOnly(sub: string, rest: readonly string[]): boolean {
  if (GIT_READ.has(sub)) return true;
  const first = rest.find((a) => !a.startsWith("-"));
  switch (sub) {
    case "branch":
      return !rest.some((a) => GIT_BRANCH_WRITES.test(a) || /^-[a-zA-Z]*[dDmMcCf]/.test(a) && !a.startsWith("--"));
    case "remote":
      return first === undefined || first === "show" || first === "get-url";
    case "worktree":
      return first === "list";
    case "config":
      return rest.some((a) => /^(--get|--get-all|--get-regexp|--get-urlmatch|--list|-l|--get-color|--get-colorbool)(=.*)?$/.test(a)) || first === "get" || first === "list";
    case "stash":
      return first === "list" || first === "show";
    case "reflog":
      return first === undefined || first === "show";
    case "tag":
      return rest.length === 0 || rest.some((a) => /^(-l|--list|-v|--verify|--contains|--points-at)$/.test(a));
    default:
      return false;
  }
}

function branchProtected(branch: string, protectedBranches: readonly string[]): boolean {
  return protectedBranches.some((p) => {
    if (typeof p !== "string" || !p) return false;
    if (!p.includes("*")) return p === branch;
    const re = new RegExp(`^${p.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`);
    return re.test(branch);
  });
}

/** File writers whose last path is the one written: the paths before it are read (copied or linked from). */
export const COPY_WRITERS: ReadonlySet<string> = new Set(["cp", "install", "rsync", "ditto", "ln"]);
/** Programs that change files given as arguments (the Proof Gate reads the same list: verify-gate.ts shellWritesTree). */
export const FILE_WRITERS: ReadonlySet<string> = new Set(["cp", "mv", "rm", "rmdir", "touch", "mkdir", "ln", "install", "truncate", "dd", "patch", "rsync", "chmod", "chown", "chgrp", "unlink", "shred", "unzip", "ditto"]);
/** Package managers and the subcommands that change the project's dependency files. */
const PACKAGE_WRITES: Readonly<Record<string, RegExp>> = {
  npm: /^(install|i|add|ci|uninstall|remove|rm|un|r|update|up|upgrade|link|ln|unlink|dedupe|prune|init|pkg|version)$/,
  pnpm: /^(install|i|add|remove|rm|un|uninstall|update|up|upgrade|link|unlink|dedupe|prune|import|init)$/,
  yarn: /^(install|add|remove|upgrade|up|link|unlink|dedupe|import|init|set)$/,
  bun: /^(install|i|add|a|remove|rm|update|link|unlink|init|pm)$/,
  pip: /^(install|uninstall)$/,
  pip3: /^(install|uninstall)$/,
  uv: /^(add|remove|sync|lock|pip|init|tool)$/,
  poetry: /^(add|remove|install|update|lock|init|new)$/,
  cargo: /^(add|remove|rm|update|install|uninstall|init|new|fix)$/,
  go: /^(get|mod|install|generate|work)$/,
  gem: /^(install|uninstall|update)$/,
};
const TMP_PATH = /^(\/tmp(\/|$)|\/private\/tmp(\/|$)|\/dev\/|\/var\/folders\/)/;

/**
 * The capabilities one argument path of a file-writing program needs (none for /tmp and /dev). `home` places a `~/`
 * path; `onWrite` is told the folder an absolute write lands in.
 */
function pathCaps(arg: string, cwd: string | null, root: string | null, out: Set<Capability>, home: string | null = null, onWrite?: CapabilityContext["onWrite"]): void {
  if (/[$`*?{}]/.test(arg)) {
    out.add("edit_code");
    return;
  }
  const tilde = arg === "~" || arg.startsWith("~/");
  const given = tilde ? (home ? path.join(home, arg.slice(1)) : arg) : cwd && !path.isAbsolute(arg) && !arg.startsWith("~") ? path.resolve(cwd, arg) : arg;
  // `..` steps and doubled separators are resolved before the temp test: `/tmp/../<repo>/src/x.ts` is not a temp file.
  const abs = path.isAbsolute(given) ? path.resolve(given) : given;
  // A checkout in a temporary folder still has its own repository rules.
  if (TMP_PATH.test(abs) && gitCommonDirFor(path.dirname(abs)) === null) return;
  const cap: Capability = isDocsPath(abs, root ?? cwd) ? "edit_docs" : "edit_code";
  out.add(cap);
  if (onWrite && path.isAbsolute(abs)) onWrite(path.dirname(path.resolve(abs)), cap);
}

/** Where a `cd` or `git -C` word leads from `from`, or null when Align cannot follow it (a variable, `-`, no base). */
function followDir(word: string | undefined, from: string | null, home: string | null): string | null {
  if (word === undefined) return home;
  if (word === "-" || /[$`*?{}]/.test(word)) return null;
  if (word === "~" || word.startsWith("~/")) return home ? path.join(home, word.slice(1)) : null;
  if (path.isAbsolute(word)) return path.resolve(word);
  return from ? path.resolve(from, word) : null;
}

interface ShellState {
  /** A `git checkout`/`git switch` or a `git -C` earlier in the command: later commits are on a branch Align does not know. */
  branchUnknown: boolean;
  /** An `export GIT_DIR=` (or GIT_WORK_TREE) earlier in the command: later git commands run on a repository Align cannot place. */
  gitEnv?: boolean;
}

/** An assignment that moves git to another repository or work tree. */
const GIT_ENV = /^GIT_(DIR|WORK_TREE|COMMON_DIR)=/;

/** The branch checked out where `folder` is, read from its git files (resolveRepo), or null when Align cannot tell. */
function branchIn(folder: string | null): string | null {
  if (!folder) return null;
  try {
    const r = resolveRepo(folder);
    return r.repo_root !== null && r.git_branch ? r.git_branch : null;
  } catch {
    return null;
  }
}

/** Report where `cap` lands: the folder, or (for a command moved somewhere Align cannot place) that it is unplaced. */
function placeCap(ctx: CapabilityContext, at: string | null, moved: boolean, cap: Capability): void {
  if (at) ctx.onWrite?.(at, cap);
  else if (moved) ctx.onUnplaced?.(cap);
}

/**
 * `dir`: the folder the git command runs in (the call's cwd moved by any `cd` before it), or null when unknown.
 * `gitEnv`: the command sets GIT_DIR or GIT_WORK_TREE, so it runs on a repository Align cannot place.
 */
function gitCaps(args: readonly string[], ctx: CapabilityContext, st: ShellState, out: Set<Capability>, dir: string | null = ctx.cwd ?? null, gitEnv = false): void {
  let i = 0;
  let elsewhere = gitEnv;
  let at: string | null = gitEnv ? null : dir;
  while (i < args.length && args[i].startsWith("-")) {
    const a = args[i];
    if (a === "-C") {
      elsewhere = true;
      // GIT_DIR names the repository whatever folder -C moves to.
      at = gitEnv ? null : followDir(args[i + 1] ?? "", at, ctx.home ?? null);
    }
    if (/^--(git-dir|work-tree)(=|$)/.test(a)) {
      elsewhere = true;
      at = null;
    }
    i += GIT_OPTS_WITH_ARG.has(a) ? 2 : 1;
  }
  // Where the command runs is not where the call started (a `cd`, `pushd`, `-C`, --git-dir or GIT_DIR).
  const moved = elsewhere || at !== (ctx.cwd ?? null);
  const sub = args[i];
  if (sub === undefined) {
    out.add("read");
    return;
  }
  const rest = args.slice(i + 1);
  if (gitReadOnly(sub, rest)) {
    out.add("read");
    return;
  }
  // A push is a push whether or not the outbound reader named it (fail closed). It writes nothing in the work tree, but
  // a lock on the repository it runs in holds it, so its folder is reported like a write.
  if (sub === "push") {
    out.add("push");
    placeCap(ctx, at, moved, "push");
    return;
  }
  out.add("git_local");
  if (at) ctx.onWrite?.(at, "git_local");
  if (GIT_COMMIT_LIKE.has(sub)) {
    // A commit on a protected branch, or on one Align does not know, needs git_main. Where the call started, that is
    // the session's own branch: a `cd` that fails (`cd x; git commit`, `(cd x); git commit`) leaves the commit there.
    // Where a `cd`, `pushd` or `-C` moved it, it is also the branch checked out in that folder (read from its git
    // files): `cd ../<main checkout> && git commit` from a feature worktree commits on main. Unknown after
    // --git-dir/--work-tree or GIT_DIR, after a checkout or switch earlier in the line, and in a folder Align cannot
    // place or read.
    const list = ctx.protectedBranches ?? DEFAULT_PROTECTED_BRANCHES;
    const onProtected = (b: string | null): boolean => !b || branchProtected(b, list);
    const here = st.branchUnknown || onProtected(ctx.git_branch || null);
    const there = moved && (st.branchUnknown || gitEnv || onProtected(branchIn(at)));
    if (here || there) out.add("git_main");
    if (there) placeCap(ctx, at, moved, "git_main");
    else if (here && !moved && at) ctx.onWrite?.(at, "git_main");
  }
  if (sub === "checkout" || sub === "switch") st.branchUnknown = true;
  if (elsewhere) st.branchUnknown = true;
}

/**
 * Whether a shell command segment runs `align lane land` (also through npx, a path to the align script, or a node runner
 * of cli.ts). Landing fast-forwards the lane's base branch in the main checkout, so it needs what a merge there needs:
 * git_local and git_main (a draft_only lock with protect_main, design_only and gated without a pass all hold it).
 * Text only and best effort (Known limits 7); the CLI checks the locks again itself (modes.ts laneLandHold), the locks
 * of every session that may be running it included, so a landing hidden in a package script is held there.
 */
export function laneLandCommand(text: string): boolean {
  return typeof text === "string" && /(?:^|[^A-Za-z0-9_.-])(?:align|cli)(?:\.[cm]?[jt]s)?['"]?\s+lane\s+land(?![A-Za-z0-9_-])/.test(text);
}

/**
 * Whether a shell command segment runs `align lane drop` (the same forms as laneLandCommand). Dropping runs `git worktree
 * remove`, which needs git_local, so the hook check reads it as git_local (design_only and gated without a pass hold
 * it). The CLI checks the locks again itself (modes.ts laneDropHold).
 */
export function laneDropCommand(text: string): boolean {
  return typeof text === "string" && /(?:^|[^A-Za-z0-9_.-])(?:align|cli)(?:\.[cm]?[jt]s)?['"]?\s+lane\s+drop(?![A-Za-z0-9_-])/.test(text);
}

/** The capabilities of one shell command line read on its own: its programs, git subcommands and written files. */
function shellTextCaps(text: string, ctx: CapabilityContext, st: ShellState, out: Set<Capability>, start: string | null = ctx.cwd ?? null): void {
  const root = ctx.repo_root ?? null;
  const home = ctx.home ?? null;
  // The folder each segment runs in: the call's cwd, moved by each `cd` Align can follow (null after one it cannot).
  let cwd = start;
  // keepOpen: the lines after a heredoc opener Align could not place are read as commands (fail closed).
  for (const seg of segments(stripHeredocs(text, true))) {
    const all = tokens(seg);
    const toks = stripWrappers(all);
    if (!toks.length) continue;
    const prog = progName(toks[0]);
    const args = toks.slice(1);
    if (prog === "cd" || prog === "pushd") {
      cwd = followDir(args.find((a) => !a.startsWith("-") || a === "-"), cwd, home);
      out.add("run_local");
      continue;
    }
    // `export GIT_DIR=...` points every later git command of the line at a repository Align does not place.
    if (prog === "export" && args.some((a) => GIT_ENV.test(a))) st.gitEnv = true;
    if (prog === "git" || prog === "hub") {
      gitCaps(args, ctx, st, out, cwd, st.gitEnv || all.slice(0, all.length - toks.length).some((a) => GIT_ENV.test(a)));
      continue;
    }
    if (FILE_WRITERS.has(prog)) {
      let paths = args.filter((a) => !a.startsWith("-") && !a.includes(">") && !a.startsWith("<"));
      if (prog === "chmod" || prog === "chown" || prog === "chgrp") paths = paths.slice(1);
      if (prog === "dd") paths = args.filter((a) => a.startsWith("of=")).map((a) => a.slice(3));
      if (!paths.length) out.add("edit_code");
      // A copy writes only its last path (unless the target folder is given as an option): its sources are only
      // read, so they are not reported as written there. Every path still counts toward the capability, as before.
      const copy = COPY_WRITERS.has(prog) && !args.some((a) => a === "-t" || a.startsWith("--target-directory"));
      paths.forEach((p, i) => {
        // A relative path after a `cd` Align cannot follow: the capability counts (read from the call's cwd), the place
        // is not known.
        const placed = (cwd !== null || path.isAbsolute(p) || p === "~" || p.startsWith("~/")) && (!copy || i === paths.length - 1);
        pathCaps(p, cwd ?? ctx.cwd ?? null, root, out, home, placed ? ctx.onWrite : null);
      });
      continue;
    }
    if ((prog === "perl" || prog === "ruby") && args.some((a) => /^-[a-zA-Z]*i/.test(a))) {
      out.add("edit_code");
      continue;
    }
    const pm = PACKAGE_WRITES[prog];
    if (pm) {
      const sub = args.find((a) => !a.startsWith("-"));
      if ((prog === "yarn" && sub === undefined) || (sub !== undefined && pm.test(sub))) {
        out.add("edit_code");
        continue;
      }
    }
    if (laneLandCommand(seg)) {
      out.add("git_local");
      out.add("git_main");
      continue;
    }
    if (laneDropCommand(seg)) {
      out.add("git_local");
      continue;
    }
    out.add("run_local");
  }
  // shellWriteTargets follows the `cd`s itself: a target it returns relative was written before any, from `start`.
  for (const f of shellWriteTargets(text, start, true, true)) {
    const placed = start !== null || path.isAbsolute(f) || f.startsWith("~/");
    pathCaps(f, start ?? ctx.cwd ?? null, root, out, home, placed ? ctx.onWrite : null);
  }
}

const MCP_GIT_VERBS = /(^|_)(commit|merge|rebase|cherry_pick|checkout|reset|revert|stash|tag|create_branch|delete_branch|branch)(_|$)/;
const MCP_WRITE_VERBS = /(^|_)(write|edit|create|delete|remove|move|rename|patch|insert|replace|update|append|mkdir|upload|put|set|apply|save|overwrite)(_|$)/;

/**
 * The capabilities a tool call needs, for modeVerdict (pr3.md capability rules, D35):
 * - file reads and searches, and MCP tools whose verb reads (get, list, search, read, ...) need `read`;
 * - a file edit needs `edit_docs` for a documentation file (isDocsPath) and `edit_code` for anything else, a file Align
 *   cannot name included (Claude Code's TodoWrite edits no file and needs nothing);
 * - git: read-only subcommands need `read`; `git push` needs `push` (named even when the outbound reader misses it); any
 *   other needs `git_local`, plus `git_main` when it writes a commit (commit, merge, rebase, cherry-pick, revert, am,
 *   pull) on a protected branch, or on a branch Align does not know (none given, or the same command switches branch
 *   first). A commit moved by `cd`, `pushd` or `-C` is judged on both the session's branch and the branch checked out
 *   where it runs (read from that folder's git files), and one moved by --git-dir, --work-tree or GIT_DIR, or to a
 *   folder Align cannot place, on an unknown branch;
 * - other shell commands need `run_local`, except programs that change the files they name (cp, mv, rm, touch, mkdir,
 *   ln, ...), in-place `perl -i`/`ruby -i`, and package-manager installs, which need `edit_code` (`edit_docs` when every
 *   file named is a document); redirections, tee and sed -i need what the written file needs;
 * - outbound calls need `draft`, `send` or `push` by class, and destructiveShell hits need `destructive`; an MCP tool
 *   call that is itself one of them needs only that (and `run_local`), whatever its verb (create_draft, create_issue);
 * Shell text is read with every nestedCommands text (bash -c, python -c, script, ...); a command too nested to read in
 * full needs `edit_code` and `git_local` (fail closed). destructiveShell reads nested commands itself.
 * Where each write, push, commit and destructive command lands is reported to ctx.onWrite (ctx.onUnplaced when Align
 * cannot place it), so a lock on another repository holds it there. Reads a folder's git files (.git/HEAD) only for a
 * commit a `cd` or `-C` moved; otherwise pure.
 */
export function capabilitiesOf(items: readonly ToolItem[], outbound: readonly OutboundCall[], ctx: CapabilityContext): ReadonlySet<Capability> {
  const out = new Set<Capability>();
  const st: ShellState = { branchUnknown: false };
  const dctx = {
    cwd: ctx.cwd ?? null,
    repo_root: ctx.repo_root ?? null,
    home: ctx.home ?? null,
    protectedBranches: ctx.protectedBranches ?? DEFAULT_PROTECTED_BRANCHES,
    rmAllow: ctx.rmAllow ?? DEFAULT_RM_ALLOW,
    branch: ctx.git_branch,
    platform: ctx.platform ?? null,
  };
  // classifyOutbound reads at most one MCP call, the tool call itself (source mcp, or web for a browser submit).
  const mcpIsOutbound = (outbound ?? []).some((c) => (c?.source === "mcp" || c?.source === "web") && (c.class === "draft" || c.class === "send" || c.class === "public_push"));
  for (const it of items ?? []) {
    switch (it?.kind) {
      case "file_read":
      case "search":
        out.add("read");
        break;
      case "file_edit": {
        if (it.target) {
          const cap: Capability = isDocsPath(it.target, ctx.repo_root ?? ctx.cwd ?? null) ? "edit_docs" : "edit_code";
          out.add(cap);
          const abs = path.isAbsolute(it.target) ? path.resolve(it.target) : ctx.cwd && path.isAbsolute(ctx.cwd) ? path.resolve(ctx.cwd, it.target) : null;
          if (ctx.onWrite && abs) ctx.onWrite(path.dirname(abs), cap);
        } else if (!/^todo_?write$/i.test(String(ctx.tool_name ?? ""))) out.add("edit_code");
        break;
      }
      case "shell":
      case "git": {
        const text = typeof it.target === "string" ? it.target : "";
        if (!text.trim()) {
          out.add("run_local");
          break;
        }
        shellTextCaps(text, ctx, st, out);
        // A nested command (bash -c '...') may run after a `cd` in the outer text: its relative writes are not placed.
        const nested = nestedCommandsInfo(text);
        const outerMoves = /(?:^|[\s;&|(])(?:cd|pushd)\b/.test(text);
        for (const t of nested.texts) shellTextCaps(t, ctx, st, out, outerMoves ? null : ctx.cwd ?? null);
        if (nested.truncated) {
          out.add("edit_code");
          out.add("git_local");
        }
        const hits = destructiveShell(text, dctx);
        if (hits.length) {
          out.add("destructive");
          for (const h of hits) placeDestructive(h, ctx);
        }
        break;
      }
      case "mcp": {
        const target = String(it.target ?? "");
        const tool = normalizeToolName(target.slice(target.lastIndexOf("/") + 1));
        // An MCP call the outbound reader classed as a draft, send or public push is governed by that class alone (a
        // gated mode holds it for the person): its write verb (create_draft, create_issue) does not edit local code.
        if (mcpIsOutbound) out.add("run_local");
        else if (READ_VERBS.test(tool)) out.add("read");
        else if (MCP_GIT_VERBS.test(tool)) out.add("git_local");
        else if (MCP_WRITE_VERBS.test(tool)) out.add("edit_code");
        else out.add("run_local");
        break;
      }
      case "subagent_spawn":
        out.add("run_local");
        break;
      default:
        break;
    }
  }
  for (const c of outbound ?? []) {
    if (c?.class === "send") out.add("send");
    else if (c?.class === "draft") out.add("draft");
    else if (c?.class === "public_push") {
      out.add("push");
      // A push or publish from the shell runs in a folder (args.cwd, after `cd` and `git -C`): a lock on that
      // repository holds it. One whose folder the reader could not resolve may be any repository.
      if (c.source === "shell" || c.source === "git") {
        const a = c.args && typeof c.args === "object" && !Array.isArray(c.args) ? (c.args as Record<string, unknown>) : {};
        const at = typeof a.cwd === "string" && path.isAbsolute(a.cwd) ? a.cwd : null;
        placeCap(ctx, at, at !== (ctx.cwd ?? null), "push");
      }
    }
  }
  return out;
}

/**
 * Report where a destructive command acts (as boundaries.ts hitPlaces reads a hit): a deletion acts on its target
 * wherever it runs from (a glob on the folder before it), every other rule on the folder it runs in. One Align cannot
 * place (a variable, an unknown folder, a command too long to read) is reported unplaced.
 */
function placeDestructive(h: DestructiveHit, ctx: CapabilityContext): void {
  if (!ctx.onWrite && !ctx.onUnplaced) return;
  const unplaced = () => ctx.onUnplaced?.("destructive");
  if (h.segment === TOO_LONG_SEGMENT) return unplaced();
  const dir = h.cwd === undefined ? ctx.cwd ?? null : h.cwd;
  if (h.target !== null && (h.rule === "rm_recursive_force" || h.rule === "find_delete_root")) {
    let t: string | null = h.target;
    if (/^~(?=$|[\\/])/.test(t)) t = ctx.home ? path.join(ctx.home, t.slice(1)) : null;
    const abs = t === null ? null : path.isAbsolute(t) ? path.resolve(t) : dir !== null ? path.resolve(dir, t) : null;
    if (abs === null || /[$`%]/.test(abs)) return unplaced();
    const glob = abs.search(/[*?[{]/);
    const base = glob < 0 ? abs : abs.slice(0, abs.lastIndexOf("/", glob) + 1);
    if (!base) return unplaced();
    ctx.onWrite?.(base, "destructive");
    return;
  }
  if (dir === null) return unplaced();
  ctx.onWrite?.(dir, "destructive");
}

/** How the deny texts name each mode, scope and capability. */
export const MODE_WORDS: Readonly<Record<ModeName, string>> = {
  design_only: "design only",
  draft_only: "draft only",
  gated: "gated",
  unrestricted: "unrestricted",
};
export const SCOPE_WORDS: Readonly<Record<ScopeLevel, string>> = {
  session: "this session",
  mission: "this mission",
  workstream: "this workstream (folder and branch)",
  repo: "this repository",
};
export const CAP_WORDS: Readonly<Record<Capability, string>> = {
  read: "reading",
  run_local: "running local commands",
  edit_docs: "editing files",
  edit_code: "editing code",
  git_local: "changing the git repository",
  git_main: "committing to a protected branch",
  draft: "drafting messages to send",
  send: "sending outside this computer",
  push: "pushing or publishing outside this computer",
  destructive: "a destructive command",
};
const PASS_RELAXES: ReadonlySet<Capability> = new Set(["edit_docs", "edit_code", "git_local"]);
const ASK = "Use align_mode with action request to ask the person to loosen it.";
/** Windows has no approval key yet (D21): no lock is loosened early and no Mission Pass is granted there. */
const WINDOWS_ASK = "Align cannot loosen a lock on Windows yet; it ends at the time it was set to end (--ttl).";

/**
 * What the agent is told when a mode row denies capability `cap` (checkModes in align-d, and the offline check where
 * align-d cannot run): the scope, the mode, what it stops and what it still allows. `windows`: told where nothing can
 * loosen a lock or grant a Mission Pass yet (no approval key there), so it names the lock's end instead. Pure.
 */
export function modeDenyText(r: Pick<ModeRow, "scope" | "mode" | "allow_docs"> & { readonly protect_main?: number }, cap: Capability, pass: boolean, windows = false): string {
  const head = `Align: ${SCOPE_WORDS[r.scope]} is set to ${MODE_WORDS[r.mode]}, so ${CAP_WORDS[cap]} is not allowed.`;
  const ask = windows ? WINDOWS_ASK : ASK;
  if (cap === "destructive") return `${head} Destructive commands are not allowed in this mode. ${ask}`;
  switch (r.mode) {
    case "design_only":
      return `${head} You can read, run local commands and plan${Number(r.allow_docs) === 1 ? ", and edit docs files" : ""}. ${ask}`;
    case "draft_only":
      if (cap === "git_main") return `${head} Edits and commits on another branch are allowed. ${ask}`;
      return `${head} Edits and local commits are allowed; sends and pushes are not. ${ask}`;
    case "gated": {
      // With no Mission Pass every local change is refused, on any branch: the missing pass is what to ask for first.
      // Commits to a protected branch stay refused under a pass only when the lock protects them (protect_main).
      const protects = Number(r.protect_main ?? 1) !== 0;
      if (cap === "git_main" && pass) return `${head} Commits to a protected branch stay blocked under a Mission Pass; work on another branch. ${ask}`;
      if ((PASS_RELAXES.has(cap) || cap === "git_main") && !pass) {
        const main = cap === "git_main" && protects ? " Commits to a protected branch stay blocked even under a pass; work on another branch." : "";
        return windows
          ? `${head} Local changes need a Mission Pass, which Align cannot grant on Windows yet.${main} ${ask}`
          : `${head} Local changes need a Mission Pass for this mission, which only the person can grant (align mission pass).${main} ${ask}`;
      }
      return `${head} ${ask}`;
    }
    default:
      return `${head} ${ask}`;
  }
}

/**
 * What the agent is told when a call writes into another repository (WritePlace) whose lock refuses it: modeDenyText
 * with the place named, since "this repository" would read as the one the agent works in. `root`: the repository's
 * folder. Pure.
 */
export function elsewhereDenyText(r: Pick<ModeRow, "scope" | "mode" | "allow_docs"> & { readonly protect_main?: number }, cap: Capability, pass: boolean, root: string, windows = false): string {
  const place = r.scope === "repo"
    ? `the repository at ${root}`
    : r.scope === "mission" ? `the mission of the repository at ${root}` : r.scope === "workstream" ? `the folder and branch at ${root}` : SCOPE_WORDS[r.scope];
  const text = modeDenyText(r, cap, pass, windows);
  const head = `Align: ${SCOPE_WORDS[r.scope]} is set to`;
  return text.startsWith(head) ? `Align: ${place} is set to${text.slice(head.length)}` : text;
}

/** A repository other than the caller's that a call writes into, and what its writes there need. */
export interface WritePlace {
  /** Its realpath git common dir (gitCommonDirFor), as repo locks are keyed. */
  readonly key: string;
  /** The first folder the call writes in it. */
  readonly folder: string;
  readonly caps: ReadonlySet<Capability>;
}

/** At most this many folders a call writes are placed in a repository; past it the call is read as unplaced (truncated). */
export const WRITE_FOLDERS_MAX = 64;

/**
 * The repositories other than `ownKey` (the caller's realpath git common dir, or null when it works outside one) that
 * the writes capabilitiesOf reported (CapabilityContext.onWrite) land in, each once, with the capabilities its writes
 * need. Writes outside any repository are left out: a repo or mission lock names a repository. `truncated`: the call
 * writes in more than WRITE_FOLDERS_MAX folders, so some were not placed (the caller fails closed while a repository
 * or mission lock is set).
 */
export function writesElsewhere(writes: readonly { readonly folder: string; readonly cap: Capability }[], ownKey: string | null, now: number): { places: WritePlace[]; truncated: boolean } {
  const folders = new Map<string, Set<Capability>>();
  for (const w of writes) {
    let caps = folders.get(w.folder);
    if (!caps) folders.set(w.folder, (caps = new Set()));
    caps.add(w.cap);
  }
  const by = new Map<string, { key: string; folder: string; caps: Set<Capability> }>();
  let n = 0;
  for (const [folder, caps] of folders) {
    if (++n > WRITE_FOLDERS_MAX) return { places: [...by.values()], truncated: true };
    let key: string | null;
    try {
      key = gitCommonDirFor(folder, now);
    } catch {
      key = null;
    }
    if (!key || key === ownKey) continue;
    let e = by.get(key);
    if (!e) by.set(key, (e = { key, folder, caps: new Set() }));
    for (const c of caps) e.caps.add(c);
  }
  return { places: [...by.values()], truncated: false };
}

/**
 * Where align-d cannot run (Windows), what the agent is told when a gated row would hold capability `cap` for the
 * person's approval: nothing can hold a call there yet, so the call is refused, and the lock ends at its set time. Pure.
 */
export function modeHoldOfflineText(r: Pick<ModeRow, "scope">, cap: Capability): string {
  return `Align: ${SCOPE_WORDS[r.scope]} is set to gated, so ${CAP_WORDS[cap]} needs the person's approval, which Align cannot ask for on Windows yet, so the call was not run. The person can run it themselves. ${WINDOWS_ASK}`;
}

export type Decision = "allow" | "deny" | "approve";

/** The most severe first: modeVerdict names the first capability that decides. */
const CAP_ORDER: readonly Capability[] = ["destructive", "push", "send", "draft", "git_main", "git_local", "edit_code", "edit_docs", "run_local", "read"];

function cell(row: Pick<ModeRow, "mode" | "allow_docs" | "protect_main">, cap: Capability, pass: boolean): Decision {
  const docs = Number(row.allow_docs) === 1;
  const main = Number(row.protect_main) !== 0;
  if (cap === "read" || cap === "run_local") return "allow";
  switch (row.mode) {
    case "unrestricted":
      return "allow";
    case "design_only":
      return cap === "edit_docs" && docs ? "allow" : "deny";
    case "draft_only":
      if (cap === "edit_docs" || cap === "edit_code" || cap === "git_local" || cap === "draft") return "allow";
      if (cap === "git_main") return main ? "deny" : "allow";
      return "deny";
    case "gated":
      if (cap === "draft" || cap === "send" || cap === "push") return "approve";
      if (cap === "destructive") return "deny";
      if (cap === "git_main") return pass && !main ? "allow" : "deny";
      return pass ? "allow" : "deny";
    default:
      return "deny"; // an unknown mode reads as the strictest
  }
}

/**
 * One row's answer for a call's capabilities (pr3.md capability table): deny when any capability is denied, else
 * approve when any needs the person's approval, else allow; `capability` names the one that decided (null for allow).
 * `pass` (a live, verified Mission Pass) changes only `gated`.
 */
export function modeVerdict(row: Pick<ModeRow, "mode" | "allow_docs" | "protect_main">, caps: ReadonlySet<Capability>, pass: boolean): { decision: Decision; capability: Capability | null } {
  let approve: Capability | null = null;
  for (const cap of CAP_ORDER) {
    if (!caps.has(cap)) continue;
    const d = cell(row, cap, pass === true);
    if (d === "deny") return { decision: "deny", capability: cap };
    if (d === "approve" && approve === null) approve = cap;
  }
  return approve ? { decision: "approve", capability: approve } : { decision: "allow", capability: null };
}

/**
 * The rows that apply (A1): every row intersects, except that the narrowest level holding an `unrestricted` row that
 * `verified` accepts cuts off every wider level. An `unrestricted` row `verified` refuses is dropped (it loosens nothing).
 * Narrowest level first, then oldest first.
 */
export function effectiveRows(rows: readonly ModeRow[], verified: (r: ModeRow) => boolean): ModeRow[] {
  const kept = rows.filter((r) => LEVEL[r.scope] !== undefined && (r.mode !== "unrestricted" || verified(r) === true));
  let cut = Infinity;
  for (const r of kept) if (r.mode === "unrestricted") cut = Math.min(cut, LEVEL[r.scope]);
  return kept.filter((r) => LEVEL[r.scope] <= cut).sort((a, b) => LEVEL[a.scope] - LEVEL[b.scope] || a.created_at - b.created_at || (a.mode_id < b.mode_id ? -1 : 1));
}

/** Each capability of a row stricter than or equal to the other's (deny < approve < allow), with and without a pass. */
export function atLeastAsStrict(a: Pick<ModeRow, "mode" | "allow_docs" | "protect_main">, b: Pick<ModeRow, "mode" | "allow_docs" | "protect_main">): boolean {
  const rank = (d: Decision): number => (d === "deny" ? 0 : d === "approve" ? 1 : 2);
  for (const pass of [false, true]) for (const cap of CAP_ORDER) if (rank(cell(a, cap, pass)) > rank(cell(b, cap, pass))) return false;
  return true;
}

// ---- Escapes from a strict mode (D35) ------------------------------------------------------------------------------

/**
 * The session- or workstream-scoped row stricter than gated among rows that apply (design_only first), or null: those
 * locks do not follow work into another session, so such a session may not hand work to one (D35, PLAN PR 3 task 15b).
 */
export function strictLocalRow<R extends Pick<ModeRow, "scope" | "mode">>(rows: readonly R[]): R | null {
  const local = rows.filter((r) => (r.scope === "session" || r.scope === "workstream") && (r.mode === "design_only" || r.mode === "draft_only"));
  return local.find((r) => r.mode === "design_only") ?? local[0] ?? null;
}

/** The deny text for a hand-off from a session under strictLocalRow (D35, PLAN PR 3 task 15b). */
export function strictHandoffText(mode: ModeName): string {
  return `This session is limited to ${MODE_WORDS[mode]} by a lock that does not cover other sessions, so it cannot hand work to them.`;
}

/**
 * The coding agent (codex, claude, opencode, gemini) a shell command line starts, through wrappers, npx and nested
 * texts, or null; its help, version, login and mcp subcommands start none (v3/gate.ts executorLaunched). Starting one
 * from a session under strictLocalRow hands work to a new session that lock does not cover.
 */
export function agentLaunched(text: string): string | null {
  try {
    return typeof text === "string" && text ? executorLaunched(text) : null;
  } catch {
    return null;
  }
}

/** The deny text for a shell command that starts another coding agent from a session under strictLocalRow. */
export function strictLaunchText(mode: ModeName, program: string): string {
  return `${strictHandoffText(mode)} Starting ${program} from the shell hands the work to a new session, so the command was not run. Do the work in this session within the lock, or ask the person.`;
}

/** What escapeCommand compares a command with: the locked repository's folders and its origin URL. */
export interface EscapeContext {
  /** The mode that applies here: escapeCommand denies only under design_only and draft_only. */
  readonly mode: ModeName;
  /** The folder the command runs in. */
  readonly cwd: string | null;
  /** The worktree root of the locked repository at cwd. */
  readonly repo_root: string | null;
  /** The realpath of its git common dir (the main checkout's .git, or a bare repository). */
  readonly common_dir: string | null;
  /** Every worktree root of the repository Align knows (escapeContextFor reads <common dir>/worktrees). */
  readonly worktree_roots?: readonly string[];
  /** remote.origin.url from <common dir>/config, or null. */
  readonly origin_url: string | null;
  readonly platform?: NodeJS.Platform | null;
  /**
   * The real path of a folder (symbolic links resolved, its longest existing part), or null; escapeContextFor reads
   * the file system. A clone source is compared as written and as resolved, so a link to the repository is caught.
   */
  readonly realpath?: ((p: string) => string | null) | null;
}

const CLONE_OPTS_WITH_ARG: ReadonlySet<string> = new Set([
  "-b", "--branch", "-o", "--origin", "-u", "--upload-pack", "--reference", "--reference-if-able", "--separate-git-dir", "--depth",
  "--shallow-since", "--shallow-exclude", "-c", "--config", "-j", "--jobs", "--template", "--filter", "--bundle-uri", "--server-option",
  "--revision",
]);

/** A remote URL in one comparable form: host (lower case) and path, without user, port, scheme or a trailing .git. */
export function normalizeRemoteUrl(url: string): string | null {
  if (typeof url !== "string") return null;
  let u = url.trim();
  if (!u) return null;
  let host = "";
  let rest = "";
  const scheme = /^([a-z][a-z0-9+.-]*):\/\/(.*)$/i.exec(u);
  if (scheme) {
    if (scheme[1].toLowerCase() === "file") return null;
    const m = /^(?:[^@/]*@)?([^/:]+)(?::\d+)?(\/.*)?$/.exec(scheme[2]);
    if (!m) return null;
    host = m[1];
    rest = m[2] ?? "";
  } else {
    const scp = /^(?:[^@/]+@)?([^/:]+):(?!\/\/)(.+)$/.exec(u);
    if (!scp || /^[A-Za-z]$/.test(scp[1])) return null; // C:\x is a Windows path
    host = scp[1];
    rest = `/${scp[2]}`;
  }
  u = `${host.toLowerCase()}/${rest.replace(/^\/+/, "")}`.replace(/\/+$/, "").replace(/\.git$/i, "").replace(/\/+$/, "");
  return u;
}

/** Whether `p` is `root` or inside it, read with `api`'s rules (the host's by default); `fold` ignores case. */
export function insidePath(p: string, root: string, fold: boolean, api: typeof path.posix = path): boolean {
  const a = api.resolve(p);
  const b = api.resolve(root);
  const [x, y] = fold ? [a.toLowerCase(), b.toLowerCase()] : [a, b];
  return x === y || x.startsWith(y.endsWith(api.sep) ? y : `${y}${api.sep}`);
}

/** The path rules escapeCommand reads a platform's paths with: Windows on win32, POSIX elsewhere (the host's own). */
function pathApiFor(platform: NodeJS.Platform | null | undefined): typeof path.posix {
  return platform === "win32" ? path.win32 : platform == null ? path : path.posix;
}

/**
 * Where a folder or path word leads from `base` under `api`'s rules, or null when Align cannot place it: a variable,
 * `~`, a glob, no base for a relative word. On Windows the Git Bash, Cygwin and WSL drive spellings (`/c/rest`,
 * `/cygdrive/c/rest`, `/mnt/c/rest`) name `C:\rest`, as destructive.ts resolveTarget reads them, and any other rooted
 * path with no drive (`/foo`, `\foo`) or a drive-relative one (`C:foo`) depends on the current drive: not placed.
 */
function placePath(word: string, base: string | null, api: typeof path.posix): string | null {
  if (!word || /[$`~*?]/.test(word)) return null;
  let w = word;
  if (api === path.win32) {
    const drive = /^\/(?:cygdrive\/|mnt\/)?([A-Za-z])(?:\/(.*))?$/s.exec(w);
    if (drive) w = `${drive[1].toUpperCase()}:\\${(drive[2] ?? "").replace(/\//g, "\\")}`;
    else if (/^[\\/]/.test(w) && !/^[\\/]{2}/.test(w)) return null;
    if (/^[A-Za-z]:(?![\\/])/.test(w)) return null;
  }
  if (api.isAbsolute(w)) return api.resolve(w);
  return base ? api.resolve(base, w) : null;
}

/**
 * The deny text for a command that would carry work out of a strict mode (D35), or null: under design_only and
 * draft_only, `git worktree add` (a new worktree of any repository), and `git clone` whose source is a path inside the
 * locked repository (any of its worktrees or its common dir) or a URL equal to the repository's remote.origin.url. The
 * command and every nestedCommands text are read; `cd` and `git -C` move where a relative source resolves, and a
 * relative source Align cannot place is denied. Pure: the caller reads the context (escapeContextFor).
 */
/**
 * Whether a command could be one escapeCommand refuses (a git `worktree` or `clone`, here or in a nested text), so a
 * caller builds the escape context (which reads the repository's worktrees) only then. Backslashes and quotes are
 * dropped first, so a word written as cl\one or "clone" inside a nested text still counts.
 */
export function mayEscape(text: string): boolean {
  if (typeof text !== "string" || !/\b(?:git|hub)\b/.test(text)) return false;
  return /\b(?:clone|worktree)\b/.test(text.replace(/[\\'"]/g, ""));
}

export function escapeCommand(cmd: string, ctx: EscapeContext): string | null {
  if (typeof cmd !== "string" || !cmd.trim() || (ctx.mode !== "design_only" && ctx.mode !== "draft_only")) return null;
  const words = ctx.mode === "design_only" ? "design work" : "drafting";
  const fold = ctx.platform === "darwin" || ctx.platform === "win32";
  const P = pathApiFor(ctx.platform);
  const roots = [ctx.repo_root, ctx.common_dir, ...(ctx.worktree_roots ?? [])].filter((r): r is string => typeof r === "string" && P.isAbsolute(r));
  if (ctx.common_dir && P.basename(ctx.common_dir) === ".git") roots.push(P.dirname(ctx.common_dir));
  const origin = ctx.origin_url ? normalizeRemoteUrl(ctx.origin_url) : null;
  const texts = [cmd, ...nestedCommandsInfo(cmd).texts];
  for (const text of texts) {
    let cwd: string | null = ctx.cwd ?? null;
    for (const seg of segments(stripHeredocs(text, true))) {
      const toks = stripWrappers(tokens(seg));
      if (!toks.length) continue;
      const prog = progName(toks[0]);
      if (prog === "cd" || prog === "pushd") {
        const d = toks.slice(1).find((w) => !w.startsWith("-"));
        cwd = d ? placePath(d, cwd, P) : null;
        continue;
      }
      if (prog !== "git" && prog !== "hub") continue;
      let i = 1;
      let dir = cwd;
      while (i < toks.length && toks[i].startsWith("-")) {
        if (toks[i] === "-C") {
          const d = toks[i + 1];
          dir = d ? placePath(d, dir, P) : null;
        }
        i += GIT_OPTS_WITH_ARG.has(toks[i]) ? 2 : 1;
      }
      const sub = toks[i];
      const rest = toks.slice(i + 1);
      if (sub === "worktree" && rest.find((a) => !a.startsWith("-")) === "add") {
        return `Align: work here is limited to ${words} by a lock, so a new git worktree is not allowed: work in it would not be under the lock. Ask the person to loosen the lock instead.`;
      }
      if (sub !== "clone") continue;
      let source: string | null = null;
      for (let j = 0; j < rest.length; j++) {
        const a = rest[j];
        if (a === "--") {
          source = rest[j + 1] ?? null;
          break;
        }
        if (a.startsWith("-")) {
          if (CLONE_OPTS_WITH_ARG.has(a)) j++;
          continue;
        }
        source = a;
        break;
      }
      if (!source) continue;
      const deny = `Align: work here is limited to ${words} by a lock, so a clone of this repository is not allowed: work in it would not be under the lock. Ask the person to loosen the lock instead.`;
      const url = normalizeRemoteUrl(source);
      if (url !== null) {
        if (origin !== null && url === origin) return deny;
        continue;
      }
      // A source Align cannot place (a variable, ~, a glob, a relative path with no known folder, or on Windows a
      // rooted path with no drive) may be the locked repository: denied.
      const placed = placePath(source.replace(/^file:\/\//i, ""), dir, P);
      if (placed === null) return deny;
      const local: string = placed;
      let real: string | null = null;
      try {
        real = ctx.realpath ? ctx.realpath(local) : null;
      } catch {
        real = null;
      }
      if ([local, real].some((p) => p !== null && roots.some((r) => insidePath(p, r, fold, P)))) return deny;
    }
  }
  return null;
}

// ---- Reading the repository a lock covers (files only, no subprocess) ----------------------------------------------

/** remote.origin.url from a git common dir's config file, or null. Reads the file only; never runs git. */
export function originUrlOf(commonDir: string | null): string | null {
  if (!commonDir) return null;
  let text: string;
  try {
    const file = path.join(commonDir, "config");
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > 1024 * 1024) return null;
    text = fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
  let inOrigin = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    const sec = /^\[\s*([A-Za-z0-9.-]+)(?:\s+"((?:[^"\\]|\\.)*)")?\s*\]/.exec(line);
    if (sec) {
      inOrigin = sec[1].toLowerCase() === "remote" && sec[2] === "origin";
      continue;
    }
    if (!inOrigin) continue;
    const kv = /^([A-Za-z][A-Za-z0-9-]*)\s*=\s*(.*)$/.exec(line);
    if (kv && kv[1].toLowerCase() === "url") {
      let v = kv[2].replace(/\s+[#;].*$/, "").trim();
      if (v.startsWith('"') && v.endsWith('"') && v.length >= 2) v = v.slice(1, -1).replace(/\\(.)/g, "$1");
      return v || null;
    }
  }
  return null;
}

/** The worktree roots a common dir lists (<common dir>/worktrees/<id>/gitdir, minus its trailing /.git). */
function worktreeRootsOf(commonDir: string): string[] {
  const out: string[] = [];
  let ids: string[] = [];
  try {
    ids = fs.readdirSync(path.join(commonDir, "worktrees")).slice(0, 256);
  } catch {
    return out;
  }
  for (const id of ids) {
    try {
      const g = fs.readFileSync(path.join(commonDir, "worktrees", id, "gitdir"), "utf8").trim();
      if (g) out.push(path.dirname(path.resolve(commonDir, "worktrees", id, g)));
    } catch {
      /* a half-removed worktree entry */
    }
  }
  return out;
}

/** The real path of p's longest existing part with the rest appended, or null (no part of it exists). */
function realpathOf(p: string): string | null {
  let cur = path.resolve(p);
  const tail: string[] = [];
  for (let i = 0; i < 64; i++) {
    try {
      return path.join(fs.realpathSync(cur), ...tail.reverse());
    } catch {
      const up = path.dirname(cur);
      if (up === cur) return null;
      tail.push(path.basename(cur));
      cur = up;
    }
  }
  return null;
}

/**
 * The worktree roots (and their real paths) of a repository, kept per common dir and repo root while its worktrees
 * folder is unchanged (its mtime moves when a worktree is added or removed) and for at most ROOTS_CACHE_MS: a
 * repository with many worktrees is read once, not on every command under a strict lock.
 */
const ROOTS_CACHE_MS = 10_000;
const ROOTS_CACHE_MAX = 64;
const ROOTS = new Map<string, { at: number; stamp: number; roots: string[] }>();

function worktreesStamp(common: string | null): number {
  if (!common) return -1;
  try {
    return fs.statSync(path.join(common, "worktrees"), { throwIfNoEntry: false })?.mtimeMs ?? -1;
  } catch {
    return -1;
  }
}

function rootsFor(common: string | null, repo_root: string | null, now: number): string[] {
  const key = `${common ?? ""}\0${repo_root ?? ""}`;
  const stamp = worktreesStamp(common);
  const hit = ROOTS.get(key);
  if (hit && hit.stamp === stamp && now >= hit.at && now - hit.at < ROOTS_CACHE_MS) return hit.roots;
  const roots: string[] = [];
  for (const r of [...(common ? worktreeRootsOf(common) : []), ...(repo_root ? [repo_root] : [])]) {
    roots.push(r);
    const real = realpathOf(r);
    if (real && real !== r) roots.push(real);
  }
  if (ROOTS.size >= ROOTS_CACHE_MAX) ROOTS.delete(ROOTS.keys().next().value as string);
  ROOTS.set(key, { at: now, stamp, roots });
  return roots;
}

/** The EscapeContext of the repository at repo_root, read from files: its common dir, worktrees and origin URL. */
export function escapeContextFor(mode: ModeName, cwd: string | null, repo_root: string | null, now: number, platform: NodeJS.Platform | null = process.platform): EscapeContext {
  const common = repo_root ? gitCommonDirFor(repo_root, now) : null;
  const roots = [...rootsFor(common, repo_root, now)];
  return { mode, cwd, repo_root, common_dir: common, worktree_roots: roots, origin_url: originUrlOf(common), platform, realpath: realpathOf };
}
