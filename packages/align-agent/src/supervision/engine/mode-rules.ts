// The pure core of scope modes (engine/modes.ts): what a tool call needs (capabilitiesOf), what a mode allows
// (modeVerdict, effectiveRows) and the strict-mode escapes (escapeCommand, escapeContextFor; D35). It opens no
// database and runs no program; escapeContextFor reads a repository's git files, and capabilitiesOf reads the
// checked-out branch of a folder a commit moves into. engine/modes.ts re-exports all of it,
// and the hook clients' offline lock check (S/mission-lock.ts) loads this module alone, so the check never pulls in
// the ledger (node:sqlite) or the approval store.
import fs from "node:fs";
import { unreadPart, unreadReason } from "./strict-read.ts";
import path from "node:path";
import { landingPath, withLandingPaths } from "./landing-path.ts";
export { landingPath } from "./landing-path.ts";
import { foundInText, inlineCodeText, inlineCodeUnread, type StrictFinding } from "./strict-writes.ts";
export { strictFindings, unheldSend } from "./strict-writes.ts";
import { gitCommonDirFor, gitDirFor, resolveRepo } from "../workstream.ts";
import { BRACKET_GLOB, bracketKeptAsWritten, CD_PROGRAMS, cdStep, pipeFilter, copyDirStack, type DirStack, gateReadings, newDirStack, PATH_MAX, gateText, looksWindowsLine, LOOP_WORDS_MAX, loopWords, programSplit, programWords, shellWriteInfo, substitutionTexts, type GateReading, type ShellRedirect } from "./commands.ts";
import type { ModeName, RemoteKind, ScopeLevel } from "./confirm.ts";
import { DEFAULT_PROTECTED_BRANCHES, DEFAULT_RM_ALLOW, TOO_LONG_SEGMENT, destructiveShell, rmLong, type DestructiveHit } from "./destructive.ts";
import { analyzeCliCommand, type CliGuardContext, type CliGuardHit } from "./cli-guards.ts";
import type { ToolItem } from "./normalize.ts";
import { GIT_DIFFS } from "./shell-actions.ts";
import { gitHelp, normalizeToolName, READ_VERBS, type OutboundCall } from "./outbound.ts";
import { braceExpand, braceExpandInfo, nestedCommandsInfo, shellJoin, sourcedTexts, tooTangled } from "./shell-unwrap.ts";
import {
  archiveExtracts, extractDir, findDeletes, findRoots, fixerPaths, fixerWrites, gnuBase, INFLATERS, optionWrites, PS_COPIERS, PS_DELETERS, PS_MOVERS, psWriterName, psWrittenPaths,
  unwrapRunner,
} from "./tree-writers.ts";
import { executorLaunched } from "../v3/gate.ts";
import { alignCommandArgs, alignPositionals } from "./guard-text.ts";

export type { ModeDraft, ModeName, ScopeLevel } from "./confirm.ts";

export type Capability = "read" | "run_local" | "edit_docs" | "edit_code" | "git_local" | "git_main" | "push" | "send" | "draft" | "destructive";
export type ModeSetBy = "human_cli" | "human_ui" | "human_remote" | "agent_mcp" | "agent_cli" | "auto_policy";

export interface ModeRow {
  remote_keys_json?: string | null;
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
   * the locks of the repository each folder is in (writesElsewhere), besides the session's own. `tree`: the path is
   * removed or replaced as a whole, with everything under it (a deletion's or a move's own path, a folder a find -delete
   * or an extraction starts from), so a repository at or under it is written too. `carry`: the path is moved or linked
   * to a new name in this call (a move's source, a link's source folder), so what the call does afterwards at the new
   * name, which no repository holds yet when Align reads the call, it does to a repository at or under this path
   * (writesElsewhere `callCaps`, R2-19).
   */
  readonly onWrite?: ((folder: string, cap: Capability, tree?: boolean, carry?: boolean) => void) | null;
  /**
   * Told when a push, a commit that may land on a protected branch, or a destructive command runs somewhere Align cannot
   * place (a `cd` to a variable, `--git-dir`, `GIT_DIR=`, a destructive target it cannot resolve). It may be any
   * repository, so the mode layer refuses it while a lock on a repository would refuse that capability there
   * (UNPLACED_WRITE_TEXT). Edits are not reported here (Known limits 7), except a write to an existing file that has
   * another name (a hard link) and is in no repository itself (a temp folder), as edit_code: that name may be in any
   * repository (R2-22).
   */
  readonly onUnread?: (part: string) => void;
  readonly onUnplaced?: ((cap: Capability) => void) | null;
  /**
   * Told each file or folder a shell or git command writes, deletes or moves (R1-27): its absolute path as written and,
   * when its links lead elsewhere, where they lead. `tree`: the path goes or changes as a whole, with everything under
   * it (`rm -r`, a move's source, `git rm`, `git checkout -- <path>`, a folder an archive or formatter writes into). A
   * shell glob is reported as written (`src/relay/*.ts`). File leases read this (mission-guard.ts leaseLayer). Paths
   * Align cannot name (a variable, a substitution, the files a diff names) are not reported.
   */
  readonly onPath?: ((abs: string, tree: boolean) => void) | null;
  /**
   * Read a commit or branch move whose branch Align cannot tell (after a `cd`, source or eval it cannot follow, a
   * checkout earlier in the line, --git-dir or GIT_DIR, a branch named by a variable) as one on an unprotected branch.
   * The mode layer reads a call it refuses for git_main again with this set: when git_main is gone, the refusal says
   * that Align could not tell the branch (branchUnsureText, F1-57). Never set for a decision.
   */
  readonly unsureBranchFree?: boolean;
}

/** Told when a push, commit or destructive command runs in a folder Align cannot place while a repository is locked. */
export const UNPLACED_WRITE_TEXT =
  "Align: this call pushes, commits, runs a destructive command or writes a file with another name (a hard link) in a place Align cannot tell (a variable, a folder it cannot follow, or the file's other names), and a lock is set on a repository, so it was not run. Write the folder out plainly, run the command from that folder, or write the file by its own name.";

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

/** A program word by name: its last path part, lower case, `.exe` and a GNU `g` prefix dropped (`grm` is `rm`: gnuBase). */
const progName = (t: string): string => gnuBase(t.slice(Math.max(t.lastIndexOf("/"), t.lastIndexOf("\\")) + 1).toLowerCase().replace(/\.exe$/, ""));

/** git global options that take the next word as their value. */
const GIT_OPTS_WITH_ARG: ReadonlySet<string> = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--config-env", "--super-prefix"]);
/** Subcommands that only read the repository. `fetch` reads too, unless a refspec names a local branch (gitReadOnly). */
const GIT_READ: ReadonlySet<string> = new Set([
  "status", "log", "diff", "show", "blame", "grep", "rev-parse", "ls-files", "describe", "shortlog", "ls-remote", "ls-tree",
  "cat-file", "show-ref", "for-each-ref", "merge-base", "rev-list", "name-rev", "cherry", "count-objects", "verify-commit", "verify-tag",
  "whatchanged", "version", "help", "check-ignore", "check-attr", "diff-tree", "diff-files", "diff-index", "var", "annotate",
  "show-branch", "range-diff", "verify-pack",
]);
/** `git config` options that only choose what is read or how it prints (any other option may write: fail closed, F1-49). */
const GIT_CONFIG_READ_OPTIONS: ReadonlySet<string> = new Set([
  "--global", "--system", "--local", "--worktree", "--file", "-f", "--blob", "--show-origin", "--show-scope", "--null", "-z", "--name-only",
  "--includes", "--no-includes", "--type", "--bool", "--int", "--bool-or-int", "--path", "--expiry-date", "--no-type", "--default",
]);
/** `git config` options that take the next word as their value (when not written `--name=value`). */
const GIT_CONFIG_VALUES: ReadonlySet<string> = new Set(["--file", "-f", "--blob", "--type", "--default", "--comment", "--value"]);
/** Subcommands of `git reflog` that change the reflog; any other first word is `show` (F1-49). */
const GIT_REFLOG_WRITES: ReadonlySet<string> = new Set(["expire", "delete", "drop"]);

/** The words of `rest` that are not options, without the values of the options in `valued` (`--ref x`, `-f x.cfg`). */
function gitPositionals(rest: readonly string[], valued: ReadonlySet<string>): string[] {
  const out: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--") {
      out.push(...rest.slice(i + 1));
      break;
    }
    if (a.startsWith("-") && a !== "-") {
      if (!a.includes("=") && valued.has(a)) i++;
      continue;
    }
    out.push(a);
  }
  return out;
}

/**
 * Whether a `git config` command only reads (F1-49): a --get or --list form, the get or list subcommand, or one key with
 * no value (`git config user.email`, `git config --global user.email`) and no option outside GIT_CONFIG_READ_OPTIONS.
 */
function gitConfigReads(rest: readonly string[]): boolean {
  if (rest.some((a) => /^(--get|--get-all|--get-regexp|--get-urlmatch|--list|-l|--get-color|--get-colorbool)(=.*)?$/.test(a))) return true;
  const pos = gitPositionals(rest, GIT_CONFIG_VALUES);
  if (pos[0] === "get" || pos[0] === "list") return true;
  if (rest.some((a) => a.startsWith("-") && a !== "--" && !GIT_CONFIG_READ_OPTIONS.has(a.includes("=") ? a.slice(0, a.indexOf("=")) : a))) return false;
  return pos.length === 1 && !["set", "unset", "rename-section", "remove-section", "edit"].includes(pos[0]);
}
/** Subcommands that write a commit onto the checked-out branch. */
const GIT_COMMIT_LIKE: ReadonlySet<string> = new Set(["commit", "merge", "rebase", "cherry-pick", "revert", "am", "pull"]);
const GIT_BRANCH_WRITES = /^(-d|-D|-m|-M|-c|-C|-f|-u|--delete|--move|--copy|--force|--set-upstream-to(=.*)?|--unset-upstream|--edit-description)$/;
/** `git branch`'s long options: git takes any unique prefix of one (`--mov` is --move, R3-40). */
const GIT_BRANCH_LONG: readonly string[] = [
  "--delete", "--move", "--copy", "--force", "--set-upstream-to", "--unset-upstream", "--edit-description", "--list", "--all", "--remotes",
  "--verbose", "--quiet", "--abbrev", "--no-abbrev", "--column", "--no-column", "--sort", "--merged", "--no-merged", "--contains",
  "--no-contains", "--points-at", "--format", "--color", "--no-color", "--track", "--no-track", "--create-reflog", "--recurse-submodules",
  "--show-current", "--ignore-case", "--omit-empty",
];

/** A `git branch` word with a unique prefix of a long option written out in full (`--mov` is --move); others as given. */
function branchLong(a: string): string {
  if (!a.startsWith("--") || a === "--") return a;
  const eq = a.indexOf("=");
  const name = eq < 0 ? a : a.slice(0, eq);
  if (GIT_BRANCH_LONG.includes(name)) return a;
  const hits = GIT_BRANCH_LONG.filter((o) => o.startsWith(name));
  return hits.length === 1 ? hits[0] + (eq < 0 ? "" : a.slice(eq)) : a;
}

/** `git branch` options that make it list branches, so a word after them is a pattern or a commit, never a new branch. */
const GIT_BRANCH_LISTS = /^(--list|--all|--remotes|--verbose|--show-current|--contains|--no-contains|--merged|--no-merged|--points-at)(=.*)?$/;
/** `git branch` options that take the next word as their value. */
const GIT_BRANCH_VALUES: ReadonlySet<string> = new Set(["--sort", "--format", "--contains", "--no-contains", "--merged", "--no-merged", "--points-at", "-u"]);

/**
 * Whether `git branch` (with no option that deletes, moves, copies or forces) creates a branch (F1-61): it names one
 * (`git branch topic`, `git branch --track topic main`) and no option makes it list instead (--list, -l, -a, -r, -v,
 * --show-current, --contains, --merged, --points-at and their kin).
 */
function branchCreates(rest: readonly string[]): boolean {
  let named = false;
  for (let i = 0; i < rest.length; i++) {
    const a = branchLong(rest[i]);
    if (a === "--") {
      named ||= i + 1 < rest.length;
      break;
    }
    if (GIT_BRANCH_LISTS.test(a) || (/^-[a-zA-Z]+$/.test(a) && /[lavr]/.test(a))) return false;
    if (GIT_BRANCH_VALUES.has(a)) {
      i++;
      continue;
    }
    if (!a.startsWith("-")) named = true;
  }
  return named;
}

/** A global `-c key=value` (value null for `--config-env key=VAR`, whose value Align does not read). */
interface GitConfigOption {
  readonly key: string;
  readonly value: string | null;
}

/** The file `--output` names among git's diff options, or null. */
function diffOutput(rest: readonly string[]): string | null {
  for (let i = 0; i < rest.length && rest[i] !== "--"; i++) {
    if (rest[i] === "--output") return rest[i + 1] ?? null;
    if (rest[i].startsWith("--output=")) return rest[i].slice("--output=".length);
  }
  return null;
}

function gitReadOnly(sub: string, rest: readonly string[], configs: readonly GitConfigOption[] = []): boolean {
  if (GIT_READ.has(sub)) return true;
  const first = rest.find((a) => !a.startsWith("-"));
  switch (sub) {
    case "branch":
      return !rest.map(branchLong).some((a) => GIT_BRANCH_WRITES.test(a) || /^-[a-zA-Z]*[dDmMcCf]/.test(a) && !a.startsWith("--")) && !branchCreates(rest);
    case "remote":
      return first === undefined || first === "show" || first === "get-url";
    case "worktree":
      return first === "list";
    case "config":
      return gitConfigReads(rest);
    case "stash":
      return first === "list" || first === "show";
    case "reflog":
      // `git reflog -n 20` and `git reflog main` are `show`: options and their values are not a subcommand (F1-49).
      return !gitPositionals(rest, new Set()).some((a) => GIT_REFLOG_WRITES.has(a));
    case "submodule": {
      const sub = gitPositionals(rest, new Set())[0];
      return sub === undefined || sub === "status" || sub === "summary";
    }
    case "notes": {
      const sub = gitPositionals(rest, new Set(["--ref"]))[0];
      return sub === undefined || sub === "list" || sub === "show" || sub === "get-ref";
    }
    case "bisect": {
      const sub = gitPositionals(rest, new Set())[0];
      return sub === "log" || sub === "view" || sub === "visualize" || sub === "terms";
    }
    case "fsck":
      // --lost-found (or a prefix git reads as it) writes the dangling objects into .git/lost-found.
      return !rest.some((a) => a.length >= 3 && "--lost-found".startsWith(a));
    case "tag":
      return rest.length === 0 || rest.some((a) => /^(-l|--list|-v|--verify|--contains|--points-at)$/.test(a));
    case "fetch":
      // `git fetch . feature:main` moves the local branch main (R1-21); a fetch into remote-tracking refs only reads.
      return localRefspecDestinations(rest, configs).length === 0;
    default:
      return false;
  }
}

/** git filter-branch's options that take the next word as their value. */
const FILTER_BRANCH_VALUES: ReadonlySet<string> = new Set([
  "--setup", "--env-filter", "--tree-filter", "--index-filter", "--parent-filter", "--msg-filter", "--commit-filter", "--tag-name-filter",
  "--subdirectory-filter", "--original", "-d", "--state-branch",
]);

/**
 * The branches `git filter-branch` rewrites (R3-40): the rev-list words after its options (`-- main`, `main`, `x..main`
 * is main; `^x` excludes); every branch for --all, --branches or --glob (a name Align cannot read); the checked-out
 * branch when none is named.
 */
function filterBranchRefs(rest: readonly string[]): { head: boolean; names: string[] } {
  const names: string[] = [];
  let revs = false;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--") {
      revs = true;
      continue;
    }
    if (!revs && FILTER_BRANCH_VALUES.has(a)) {
      i++;
      continue;
    }
    if (a === "--all" || a === "--branches" || a.startsWith("--branches=") || a.startsWith("--glob")) {
      names.push("");
      continue;
    }
    if (a.startsWith("-") || a.startsWith("^")) continue;
    const ref = a.includes("..") ? a.slice(a.lastIndexOf("..") + 2) : a;
    if (ref) names.push(ref.replace(/^refs\/heads\//, ""));
  }
  return names.length ? { head: false, names } : { head: true, names: [] };
}

/** git options of fetch and pull that take the next word as their value. */
const FETCH_VALUES: ReadonlySet<string> = new Set(["--depth", "--deepen", "--shallow-since", "--shallow-exclude", "--negotiation-tip", "--refmap", "-o", "--server-option",
  "--upload-pack", "-j", "--jobs", "--recurse-submodules-default", "-s", "--strategy", "-X", "--strategy-option", "--rebase", "--gpg-sign", "-S"]);

/**
 * The local branches a fetch or pull refspec writes (`feature:main`, `+x:refs/heads/main`, `refs/heads/a:b`): every
 * destination that is not a remote-tracking ref, a tag, FETCH_HEAD or empty. The words after the remote are refspecs;
 * so is a `--refmap` value (both forms) and a global `-c remote.<r>.fetch=<spec>` (R2-28). A refspec Align cannot read
 * is the empty name (a protected branch, as gitCaps reads it): `--stdin` (the refspecs come on stdin), a global
 * `--config-env remote.<r>.fetch=VAR`, and a global remote.<r>.url or remote.<r>.mirror (a remote set up in the call,
 * whose configured refspecs Align does not read).
 */
function localRefspecDestinations(rest: readonly string[], configs: readonly GitConfigOption[] = []): string[] {
  const words: string[] = [];
  const specs: string[] = [];
  const out: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--") continue;
    if (a.startsWith("-")) {
      if (a === "--refmap") specs.push(rest[i + 1] ?? "");
      else if (a.startsWith("--refmap=")) specs.push(a.slice("--refmap=".length));
      else if (a === "--stdin") out.push("");
      if (FETCH_VALUES.has(a)) i++;
      continue;
    }
    words.push(a);
  }
  for (const c of configs) {
    const m = /^remote\.(.+)\.(fetch|url|pushurl|mirror)$/i.exec(c.key);
    if (!m) continue;
    if (m[2].toLowerCase() === "fetch" && c.value !== null) specs.push(c.value);
    else if (m[2].toLowerCase() !== "pushurl") out.push("");
  }
  for (const spec of [...words.slice(1), ...specs]) {
    if (/[$`]/.test(spec)) {
      out.push("");
      continue;
    }
    const colon = spec.indexOf(":");
    if (colon < 0) continue;
    const dst = spec.slice(colon + 1);
    if (!dst || /^refs\/(remotes|tags)\//.test(dst) || dst === "FETCH_HEAD") continue;
    out.push(dst.replace(/^refs\/heads\//, ""));
  }
  return out;
}

/** How large a packed-refs file namesRevision reads. */
const PACKED_REFS_MAX_BYTES = 4 * 1024 * 1024;
/** Remotes namesRevision looks in for a branch `git checkout <name>` would make from a remote branch of that name. */
const REMOTES_READ_MAX = 32;

/**
 * Whether a single `git checkout` word names a revision git switches to, read from files only (R3-61): `-`, `@`, an
 * `@{...}` form, HEAD and its kin, a hex object name, or a name (before any `~`, `^` or `@{`) that the repository at
 * `dir` holds as a branch, a tag, a remote branch (`origin/main`) or a branch of a remote (`git checkout feature` makes
 * one from `origin/feature`), loose or in packed-refs. A word that is none of these is read as a path (fail closed);
 * with no repository found from `dir`, git restores nothing, so it is not.
 */
function namesRevision(word: string, dir: string): boolean {
  if (word === "-" || word === "@" || /^@\{/.test(word) || /^-\d+$/.test(word)) return true;
  const name = word.replace(/@\{.*$/, "").replace(/[~^].*$/, "");
  if (!name) return true;
  if (/^(?:HEAD|FETCH_HEAD|ORIG_HEAD|MERGE_HEAD|CHERRY_PICK_HEAD|REVERT_HEAD)$/.test(name) || /^[0-9a-fA-F]{7,64}$/.test(name)) return true;
  // No repository found from the folder (none on disk): git restores nothing there, so the word writes no path.
  const common = gitCommonDirFor(dir);
  if (!common) return true;
  const refs = name.startsWith("refs/") ? [name] : [`refs/heads/${name}`, `refs/tags/${name}`, `refs/remotes/${name}`];
  try {
    for (const r of refs) if (fs.existsSync(path.join(common, r))) return true;
    const remotes = fs.readdirSync(path.join(common, "refs", "remotes"), { withFileTypes: true }).filter((e) => e.isDirectory()).slice(0, REMOTES_READ_MAX);
    for (const e of remotes) if (fs.existsSync(path.join(common, "refs", "remotes", e.name, name))) return true;
  } catch {
    /* no refs/remotes folder */
  }
  try {
    const file = path.join(common, "packed-refs");
    const st = fs.statSync(file, { throwIfNoEntry: false });
    if (!st || !st.isFile() || st.size > PACKED_REFS_MAX_BYTES) return false;
    for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
      const ref = /^[0-9a-fA-F]+ (\S+)$/.exec(line)?.[1];
      if (ref && (refs.includes(ref) || (ref.startsWith("refs/remotes/") && ref.slice("refs/remotes/".length).split("/").slice(1).join("/") === name))) return true;
    }
  } catch {
    return false;
  }
  return false;
}

/**
 * The paths a git command writes, deletes or moves in the work tree of the folder `dir` it runs in (R1-27): `git rm`,
 * `git mv`, `git restore`, `git checkout` of paths (the words after `--`, the words after a tree-ish, or a single word
 * that names an existing path there), and `git clean` (its paths, or the folder itself). Each may be a folder. Left out
 * (R2-21): what touches only the index (`git rm --cached`, `git restore --staged` without --worktree), a dry run (`git
 * clean -n`, `git rm -n`, `git mv -n`), a single `git checkout` word that names no path here but a revision the
 * repository holds (namesRevision: `git checkout main`, `git checkout -`; any other word is a path, R3-61), and a word
 * Align cannot read (a variable).
 */
function gitPaths(sub: string, rest: readonly string[], dir: string | null = null): string[] {
  const after = rest.indexOf("--");
  const tail = after < 0 ? [] : rest.slice(after + 1);
  const opts = after < 0 ? rest : rest.slice(0, after);
  const short = (letter: string): boolean => opts.some((a) => /^-[a-zA-Z]+$/.test(a) && a.includes(letter));
  let words: string[];
  switch (sub) {
    case "rm":
    case "mv":
      if ((sub === "rm" && opts.includes("--cached")) || opts.includes("--dry-run") || short("n")) return [];
      words = [...positionals(rest, new Set(["--pathspec-from-file"])).words, ...tail];
      break;
    case "restore": {
      const staged = opts.includes("--staged") || short("S");
      const worktree = opts.includes("--worktree") || short("W");
      if (staged && !worktree) return [];
      words = [...positionals(rest, new Set(["-s", "--source"])).words, ...tail];
      break;
    }
    case "checkout": {
      if (rest.some((a) => /^(-b|-B|--orphan)$/.test(a))) return [];
      const head = positionals(rest, new Set(["--conflict"])).words;
      if (after >= 0) words = tail;
      else if (head.length >= 2) words = head.slice(1);
      else {
        // One word: a path when it names one in the work tree, else a branch or commit to switch to when it names a
        // revision (namesRevision), else a path: git also restores a file the index tracks that was deleted from the work
        // tree (`git checkout package.json`, R3-61).
        const w = head[0];
        let isPath = false;
        if (w !== undefined && w !== "-" && dir !== null && !/[$`]/.test(w)) {
          try {
            isPath = /[*?[]/.test(w) || fs.lstatSync(path.resolve(dir, w), { throwIfNoEntry: false }) !== undefined || !namesRevision(w, dir);
          } catch {
            isPath = true;
          }
        }
        words = isPath ? [w as string] : [];
      }
      break;
    }
    case "clean": {
      if (opts.includes("--dry-run") || short("n")) return [];
      const head = positionals(rest, new Set(["-e", "--exclude"])).words;
      words = [...head, ...tail];
      if (!words.length) words = ["."];
      break;
    }
    default:
      return [];
  }
  return words.filter((w) => w !== "" && !/[$`]/.test(w));
}

/** Options of rebase that take the next word as their value. */
const REBASE_VALUES: ReadonlySet<string> = new Set(["--onto", "-s", "--strategy", "-X", "--strategy-option", "-x", "--exec", "-C", "--whitespace", "-S", "--gpg-sign"]);

/** Non-option words of a subcommand's arguments, before any `--`, skipping the values of the options in `values`. */
function positionals(rest: readonly string[], values: ReadonlySet<string>): { words: string[]; dashdash: boolean } {
  const words: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--") return { words, dashdash: true };
    if (a.startsWith("-") && a !== "-") {
      if (values.has(a)) i++;
      continue;
    }
    words.push(a);
  }
  return { words, dashdash: false };
}

/**
 * The branch refs a git command moves other than by writing a commit on the checked-out branch (GIT_COMMIT_LIKE; R1-21):
 * `head` when it moves the checked-out branch itself (`git reset [--soft|--mixed|--keep|--merge] <commit>`; a single
 * word that names an existing path is an unstage, not a move), and `names` for branches it names (`git checkout -B
 * main x`, `git switch -C main x`, `git branch -f|-M|-C|-d|-D main ...`, `git fetch|pull . x:main`, `git rebase x
 * main`, `git update-ref refs/heads/main ...`). `dir`: the folder it runs in, to tell a path from a commit.
 */
function branchMoves(sub: string, rest: readonly string[], dir: string | null, configs: readonly GitConfigOption[] = []): { head: boolean; names: string[] } {
  const none = { head: false, names: [] as string[] };
  switch (sub) {
    case "reset": {
      if (rest.some((a) => a === "-p" || a === "--patch" || a.startsWith("--pathspec-from-file"))) return none;
      const { words, dashdash } = positionals(rest, new Set());
      // `git reset <tree-ish> <paths>` and `git reset <tree-ish> -- <paths>` only change the index; `git reset <commit>
      // --` with nothing after the `--` resets the branch (R2-28), and so does a word before it that is a path name.
      const tail = dashdash ? rest.slice(rest.indexOf("--") + 1) : [];
      if (dashdash && tail.length) return none;
      if (words.length !== 1 || words[0] === "HEAD" || words[0] === "@") return none;
      const w = words[0];
      if (!dashdash && dir && !/[$`*?{}[]/.test(w)) {
        try {
          if (fs.existsSync(path.resolve(dir, w))) return none;
        } catch {
          /* read as a commit */
        }
      }
      return { head: true, names: [] };
    }
    case "checkout":
    case "switch": {
      // The option that resets a branch to a start point: checkout -B, switch -C / --force-create. git takes it inside a
      // short cluster (`-qB main`, `-fCmain`) and as any unique prefix of the long name (`--force-c`, `--force-cr=main`).
      const letter = sub === "checkout" ? "B" : "C";
      const names: string[] = [];
      for (let i = 0; i < rest.length; i++) {
        const a = rest[i];
        if (a === "--") break;
        // Any prefix longer than --force itself is unique (`--force-` already is, R3-40).
        if (sub === "switch" && a.startsWith("--force-")) {
          const eq = a.indexOf("=");
          const name = eq < 0 ? a : a.slice(0, eq);
          if ("--force-create".startsWith(name)) names.push(eq < 0 ? rest[i + 1] ?? "" : a.slice(eq + 1));
          continue;
        }
        if (a.startsWith("--") || !a.startsWith("-") || a.length < 2) continue;
        // A short cluster: the letter takes the rest of the cluster, or the next word when it is last. A value option
        // before it (checkout's -b, switch's -c) takes the rest itself.
        for (let k = 1; k < a.length; k++) {
          if (a[k] === letter) {
            names.push(k === a.length - 1 ? rest[i + 1] ?? "" : a.slice(k + 1));
            break;
          }
          if (a[k] === (sub === "checkout" ? "b" : "c")) break;
        }
      }
      return { head: false, names };
    }
    case "branch": {
      const long = rest.map(branchLong);
      const force = long.some((a) => /^(-f|--force|-M|-C|-m|-c|--move|--copy|-d|-D|--delete)$/.test(a) || (/^-[a-zA-Z]+$/.test(a) && /[fMCmcdD]/.test(a)));
      if (!force) return none;
      const { words } = positionals(long, new Set(["-u", "--set-upstream-to", "-t", "--track"]));
      return { head: false, names: words };
    }
    case "worktree": {
      // `git worktree add -b|-B <branch> <path> [<commit>]` makes, or with -B resets, that branch (R3-40).
      if (rest.find((a) => !a.startsWith("-")) !== "add") return none;
      const names: string[] = [];
      for (let i = 0; i < rest.length; i++) {
        const a = rest[i];
        if (a === "--") break;
        if (a === "-b" || a === "-B") names.push(rest[++i] ?? "");
        else if (/^-[bB]./.test(a)) names.push(a.slice(2));
      }
      return { head: false, names };
    }
    case "filter-branch":
      return filterBranchRefs(rest);
    case "filter-repo": {
      // --refs names the refs it rewrites; with none it rewrites every branch (R3-40).
      const names: string[] = [];
      for (let i = 0; i < rest.length; i++) {
        if (rest[i] === "--refs") {
          while (i + 1 < rest.length && !rest[i + 1].startsWith("-")) names.push(rest[++i].replace(/^refs\/heads\//, ""));
        } else if (rest[i].startsWith("--refs=")) names.push(rest[i].slice("--refs=".length).replace(/^refs\/heads\//, ""));
      }
      return { head: false, names: names.length ? names : [""] };
    }
    case "fetch":
    case "pull":
      return { head: false, names: localRefspecDestinations(rest, configs) };
    case "rebase": {
      const { words } = positionals(rest, REBASE_VALUES);
      // `git rebase <upstream> <branch>`; with --root the single word is the branch (`git rebase --root --onto x main`).
      if (words.length >= 2) return { head: false, names: [words[words.length - 1]] };
      return words.length === 1 && rest.includes("--root") ? { head: false, names: [words[0]] } : none;
    }
    case "update-ref": {
      // --stdin reads its updates from stdin (`echo update refs/heads/main <sha> | git update-ref --stdin`): any branch.
      if (rest.some((a) => a === "--stdin" || a === "-z")) return { head: false, names: [""] };
      const { words } = positionals(rest, new Set(["-m"]));
      if (!words.length) return none;
      // `git update-ref HEAD <commit>` moves the checked-out branch (unless --no-deref, which detaches HEAD).
      if (words[0] === "HEAD") return rest.includes("--no-deref") ? none : { head: true, names: [] };
      return words[0].startsWith("refs/heads/") ? { head: false, names: [words[0].slice("refs/heads/".length)] } : /[$`]/.test(words[0]) ? { head: false, names: [""] } : none;
    }
    default:
      return none;
  }
}

function branchProtected(branch: string, protectedBranches: readonly string[]): boolean {
  // Where file names ignore case, a loose ref written as `MAIN` is main's file (R3-39): names are compared that way.
  const fold = foldsCase();
  return protectedBranches.some((p) => {
    if (typeof p !== "string" || !p) return false;
    if (!p.includes("*")) return fold ? p.toLowerCase() === branch.toLowerCase() : p === branch;
    const re = new RegExp(`^${p.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`, fold ? "i" : "");
    return re.test(branch);
  });
}

/** rsync options, each with a space after it, that change no file on this computer when it copies to another one. */
const RSYNC_UPLOAD_OPTIONS = /^(?:(?:-[avzthqnrlpgoDcuP]+|--(?:archive|verbose|compress|times|quiet|progress|stats|recursive|delete|dry-run)) )*$|^ $/;

/** File writers whose last path is the one written: the paths before it are read (copied or linked from). */
export const COPY_WRITERS: ReadonlySet<string> = new Set(["cp", "install", "rsync", "ditto", "ln", "link"]);
/**
 * Programs that change files given as arguments (the Proof Gate reads the same list: verify-gate.ts shellWritesTree).
 * `link a b` makes a hard link as `ln a b` does (R2-22).
 */
export const FILE_WRITERS: ReadonlySet<string> = new Set(["cp", "mv", "rm", "rmdir", "touch", "mkdir", "ln", "link", "install", "truncate", "dd", "patch", "rsync", "chmod", "chown", "chgrp", "unlink", "shred", "unzip", "ditto", "mkfifo", "trash", "trash-put"]);
/** Shells and interpreters a find -exec or xargs may hand file names to: what they do with them is not read. */
const NAME_TAKING_SHELLS: ReadonlySet<string> = new Set(["sh", "bash", "zsh", "dash", "ksh", "mksh", "fish", "busybox"]);

/**
 * The option letters of perl and ruby that take a value. `next`: the rest of their cluster, or the next word when last
 * (perl -I, -M, -m, -x; ruby -I, -r, -C, -E, -F, -x: `-Mstrict`, `-M strict`, `-rtime`). `attached`: only the rest of
 * their cluster, which may be empty (perl -F, -C, -D, -d, -V; ruby -K, -T, -W: `-Fi`, `-Ci`, `-d:NYTProf`, `-Ku`).
 */
const INPLACE_VALUES: Readonly<Record<string, { readonly next: string; readonly attached: string }>> = {
  perl: { next: "IMmx", attached: "FCDdV" },
  ruby: { next: "IrCEFx", attached: "KTW" },
};
const NO_VALUES = { next: "", attached: "" };

/**
 * Whether `perl` or `ruby` edits the files it names in place: an `-i` among the letters of an option cluster, read as
 * inPlaceOperands reads clusters, so an `i` inside a value (`-Mstrict`, `-MList::Util`, `-Mlib=.`, `-rtime`) or inside
 * -e code is not one (F1-58).
 */
export function inPlaceEdits(prog: string, args: readonly string[]): boolean {
  const code = prog === "perl" ? "eE" : "e";
  const values = INPLACE_VALUES[prog] ?? NO_VALUES;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") return false;
    if (!a.startsWith("-") || a.length < 2 || a.startsWith("--")) continue;
    for (let k = 1; k < a.length; k++) {
      const c = a[k];
      if (c === "i") return true;
      if (code.includes(c) || values.next.includes(c)) {
        if (k === a.length - 1) i++;
        break;
      }
      if (values.attached.includes(c)) break;
    }
  }
  return false;
}

/**
 * The files `perl -i` or `ruby -i` edits in place (R3-36): its operands after its options, less the script when no
 * -e names the code. A cluster's -e/-E (perl) or -e (ruby) takes the rest of the cluster or the next word as code;
 * -i takes the rest as the backup suffix; the letters of INPLACE_VALUES take a value the same way.
 */
function inPlaceOperands(prog: string, args: readonly string[]): string[] {
  const code = prog === "perl" ? "eE" : "e";
  const values = INPLACE_VALUES[prog] ?? NO_VALUES;
  const operands: string[] = [];
  let sawCode = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") {
      operands.push(...args.slice(i + 1));
      break;
    }
    if (!a.startsWith("-") || a.length < 2 || a.startsWith("--")) {
      if (!a.startsWith("--")) operands.push(a);
      continue;
    }
    for (let k = 1; k < a.length; k++) {
      const c = a[k];
      const last = k === a.length - 1;
      if (code.includes(c)) {
        sawCode = true;
        if (last) i++;
        break;
      }
      if (c === "i") break;
      if (values.next.includes(c)) {
        if (last) i++;
        break;
      }
      if (values.attached.includes(c)) break;
    }
  }
  return sawCode ? operands : operands.slice(1);
}

/**
 * Whether a command handed file names by find -exec, xargs or parallel writes them (R3-36): a file writer, sed, perl
 * or ruby -i, tee, a formatter or fixer, or a shell that may do anything with them.
 */
function writesGivenFiles(words: readonly string[], slot = "{}"): boolean {
  const toks = unwrapCommand(words).words;
  if (!toks.length) return false;
  const prog = progName(toks[0]);
  const args = toks.slice(1);
  if (FILE_WRITERS.has(prog) || prog === "tee" || NAME_TAKING_SHELLS.has(prog)) return true;
  if (prog === "sed" && args.some((a) => /^-[a-zA-Z]*i/.test(a) || a.startsWith("--in-place"))) return true;
  if ((prog === "perl" || prog === "ruby") && inPlaceEdits(prog, args)) return true;
  // A program that edits the files it names in place, or writes a file an operand names (awk -i inplace, sponge, yq -i,
  // sd, gzip, vim -es: optionWrites), writes a given name when the name lands where it writes (F1-59). The names go
  // where `slot` is written, or after the words when it is not.
  const given = args.some((a) => a.includes(slot)) ? args : [...args, slot];
  const named = optionWrites(prog, given);
  if (named && (named.unknown || named.paths.some((p) => p.includes(slot)))) return true;
  const run = unwrapRunner(toks);
  return !!run && fixerWrites(run.prog, run.args);
}

/** Whether a find run hands what it matches to a command that writes it (`-exec sed -i ... {} +`, R3-36). */
function findExecWrites(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    if (!/^-(?:exec|execdir|ok|okdir)$/.test(args[i])) continue;
    let j = i + 1;
    while (j < args.length && args[j] !== ";" && args[j] !== "\;" && args[j] !== "+") j++;
    const words = args.slice(i + 1, j);
    if (words.some((w) => w.includes("{}")) && writesGivenFiles(words)) return true;
    i = j;
  }
  return false;
}

/** fd's options that run a command on what it finds (`fd x.ts -x sed -i ...`), up to a `;` or the end. */
const FD_EXEC = /^(?:-x|-X|--exec|--exec-batch)$/;
/** fd's options that take the next word as their value. */
const FD_VALUES: ReadonlySet<string> = new Set([
  "-e", "--extension", "-t", "--type", "-d", "--max-depth", "--maxdepth", "--min-depth", "--exact-depth", "-E", "--exclude", "-j", "--threads", "-S", "--size",
  "--changed-within", "--change-newer-than", "--newer", "--changed-before", "--change-older-than", "--older", "-o", "--owner", "--base-directory",
  "--path-separator", "--search-path", "-c", "--color", "--max-results", "--ignore-file", "--format", "--batch-size", "--max-buffer-time", "--and",
]);
/** fd's placeholders: where it puts each path it found (`{}`, `{/}`, `{//}`, `{.}`, `{/.}`); with none it appends the path. */
const FD_SLOT = /\{(?:\/|\/\/|\.|\/\.)?\}/;

/**
 * fd's command line read (F1-59): the commands its -x/--exec and -X/--exec-batch options run, and the folders it
 * searches (its operands after the pattern, and --search-path values; the folder it runs in when none is named), each
 * joined to --base-directory when that is given.
 */
function fdRead(args: readonly string[]): { execs: string[][]; roots: string[] } {
  const execs: string[][] = [];
  const operands: string[] = [];
  const search: string[] = [];
  let base: string | null = null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (FD_EXEC.test(a)) {
      let j = i + 1;
      while (j < args.length && args[j] !== ";" && args[j] !== "\\;") j++;
      execs.push(args.slice(i + 1, j));
      i = j;
      continue;
    }
    const eq = /^(--[a-z-]+)=([\s\S]*)$/.exec(a);
    const name = eq ? eq[1] : a;
    if (FD_VALUES.has(name)) {
      const v = eq ? eq[2] : args[++i];
      if (v !== undefined && name === "--search-path") search.push(v);
      if (v !== undefined && name === "--base-directory") base = v;
      continue;
    }
    if (a === "--") {
      operands.push(...args.slice(i + 1));
      break;
    }
    if (!a.startsWith("-")) operands.push(a);
  }
  const named = [...operands.slice(1), ...search];
  const roots = named.length ? named : ["."];
  return { execs, roots: base === null ? roots : roots.map((r) => (path.isAbsolute(r) || r.startsWith("~") ? r : path.join(base!, r))) };
}

/** Whether an fd run hands what it finds to a command that writes it (`fd x.ts -x sed -i s/a/b/`, F1-59). */
function fdExecWrites(args: readonly string[]): boolean {
  return fdRead(args).execs.some((words) => words.length > 0 && writesGivenFiles(words.some((w) => FD_SLOT.test(w)) ? words.map((w) => w.replace(FD_SLOT, "{}")) : words));
}

/**
 * Where the names a producer prints may be (R3-36), for a writer fed them through xargs or parallel: `tree` folders
 * anything under which may be named (find and fd roots, grep -r and rg paths, git's folder, ls operands), `files` the
 * names themselves (echo, printf). Null when Align cannot tell (cat of a list, a variable, anything else).
 */
function producerRoots(words: readonly string[]): { tree: string[]; files: string[] } | null {
  const toks = unwrapCommand(words).words;
  if (!toks.length) return null;
  const prog = progName(toks[0]);
  const args = toks.slice(1);
  const plain = args.filter((a) => !a.startsWith("-"));
  switch (prog) {
    case "find":
      return { tree: findRoots(args), files: [] };
    case "fd":
    case "fdfind":
      // Its option values and an -x/-X command are not folders it searches (fdRead, F1-59).
      return { tree: fdRead(args).roots, files: [] };
    case "grep":
    case "egrep":
    case "fgrep":
    case "rg":
    case "ag": {
      // The pattern is the first plain word unless -e or -f gave it; option values (-e x, -f f, -m 3) are skipped.
      const named = args.some((a) => /^-[a-zA-Z]*[ef]$/.test(a) || /^--(?:regexp|file)(?:=|$)/.test(a));
      const words: string[] = [];
      for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (/^-[a-zA-Z]*[efmABCdD]$/.test(a) || /^--(?:regexp|file|max-count|context|after-context|before-context|glob|type)$/.test(a) || a === "-g" || a === "-t") {
          i++;
          continue;
        }
        if (!a.startsWith("-")) words.push(a);
      }
      const paths = named ? words : words.slice(1);
      return { tree: paths.length ? paths : ["."], files: [] };
    }
    case "git": {
      let dir = ".";
      for (let i = 0; i < args.length && args[i].startsWith("-"); i++) if (args[i] === "-C") dir = args[++i] ?? "";
      return { tree: [dir], files: [] };
    }
    case "ls":
      return { tree: plain.length ? plain : ["."], files: [] };
    case "echo":
      return { tree: [], files: plain };
    case "printf":
      return { tree: [], files: plain.slice(1) };
    default:
      return null;
  }
}

/**
 * Where the names fed to an xargs or parallel may be (R3-36, F1-34): the command before it, read back through line
 * filters that print some of their input lines as they came (`find <repo> | grep -v test | sort | xargs sed -i ...`:
 * pipeFilter's "pass") to the command that printed them, with the folder it ran in. A filter that changes the lines
 * (`grep -n`, `uniq -c`, `cut`, `awk`) gives names Align cannot place (null). A filter with nothing before it is read
 * as the producer itself (a grep with no path searches the folder, as producerRoots reads it).
 */
function fedNames(chain: readonly { words: string[]; cwd: string | null; piped?: boolean }[]): { from: { tree: string[]; files: string[] } | null; base: string | null } {
  for (let i = chain.length - 1; i >= 0; i--) {
    const toks = unwrapCommand(chain[i].words).words;
    const kind = toks.length ? pipeFilter(progName(toks[0]), toks.slice(1)) : null;
    if (kind === "transform") return { from: null, base: null };
    // A filter reads the command before it only through a pipe (`find <repo> | grep x | xargs ...`, F1-56).
    if (kind === "pass" && i > 0 && chain[i].piped !== false) continue;
    return { from: producerRoots(chain[i].words), base: chain[i].cwd };
  }
  return { from: null, base: null };
}

/** How many of a reading's segments run `source` or `.` (the program after unwrapCommand), as shellTextCaps reads them. */
function sourceSegments(reading: GateReading): number {
  let n = 0;
  for (const seg of reading.segs) {
    const toks = unwrapCommand(reading.split ? reading.split(seg).words : reading.words(seg)).words;
    const prog = toks.length ? progName(toks[0]) : "";
    if (prog === "source" || prog === ".") n++;
  }
  return n;
}

/** GNU xargs' long options that require a value (getopt takes the next word for them). */
const XARGS_VALUE_LONGS: ReadonlySet<string> = new Set(["--arg-file", "--delimiter", "--max-args", "--max-procs", "--max-chars", "--process-slot-var"]);

/**
 * The options of the xargs among `lead` (the words before the program it runs, unwrapCommand) that change where its
 * names come from and where they go (F1-56): `argFile` (-a, --arg-file: read from a file), `slot` (the replace string of
 * -I, -i, --replace or BSD -J; `{}` when none, the names then go after the words), `split` (false for -0, --null, -d or
 * --delimiter: names are not split at blanks).
 */
function xargsOpts(lead: readonly string[]): { argFile: boolean; slot: string; split: boolean } {
  const res = { argFile: false, slot: "{}", split: true };
  let at = -1;
  for (let k = lead.length - 1; k >= 0 && at < 0; k--) if (progName(lead[k]) === "xargs") at = k;
  if (at < 0) return res;
  const words = lead.slice(at + 1);
  for (let k = 0; k < words.length; k++) {
    const a = longPrefix(words[k], XARGS_LONGS);
    if (a === "--") break;
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const name = eq < 0 ? a : a.slice(0, eq);
      const val = eq < 0 ? undefined : a.slice(eq + 1);
      if (name === "--arg-file") res.argFile = true;
      else if (name === "--replace") res.slot = val || "{}";
      else if (name === "--null" || name === "--delimiter") res.split = false;
      if (val === undefined && XARGS_VALUE_LONGS.has(name)) k++;
      continue;
    }
    if (!/^-./.test(a)) continue;
    for (let j = 1; j < a.length; j++) {
      const c = a[j];
      const rest = a.slice(j + 1);
      if (c === "0") {
        res.split = false;
        continue;
      }
      if (c === "i" || c === "e" || c === "l") {
        if (c === "i") res.slot = rest || "{}";
        break;
      }
      if (c === "a" || c === "d") {
        if (c === "a") res.argFile = true;
        else res.split = false;
      } else if (c === "I" || c === "J") res.slot = rest || words[k + 1] || "{}";
      else if (!"LnPsERS".includes(c)) continue;
      if (!rest) k++;
      break;
    }
  }
  return res;
}

/**
 * Where the names an xargs or parallel reads come from when it is given none as words (F1-56): `file` when they come
 * from a file or input Align does not read (xargs -a/--arg-file, parallel -a/--arg-file or `::::`, an input
 * redirection from a file, a heredoc, a descriptor, a here-string holding a variable or a substitution), the words of a
 * here-string (`xargs sed -i ... <<< <repo>/src/x.ts`, split at blanks, which may make more names than xargs -I does
 * but never fewer folders; the last input redirection wins, as in the shell), or null when it reads its standard input
 * as given (the command before it through a pipe, or the shell's own input). `redirects`: the command's redirections,
 * null for a reading that keeps them in `words`.
 */
function feedInput(fedBy: "xargs" | "parallel", lead: readonly string[], args: readonly string[], redirects: readonly ShellRedirect[] | null, words: readonly string[]): string[] | "file" | null {
  const opts = fedBy === "xargs" ? xargsOpts(lead) : null;
  if (opts ? opts.argFile : args.some((a) => a === "::::" || a === "-a" || /^--arg-file(?:=|$)/.test(a) || a === "--arg-file-sep")) return "file";
  if (redirects === null) return words.some((w) => /^0?<(?!\()/.test(w)) ? "file" : null;
  let last: ShellRedirect | null = null;
  for (const r of redirects) if (/^0?(?:<<<|<<-|<<|<>|<&|<)$/.test(r.op)) last = r;
  if (last === null) return null;
  if (!last.op.endsWith("<<<") || last.target === null || /[$`'"\\]/.test(last.target) || (opts !== null && !opts.split)) return "file";
  return last.target.split(fedBy === "xargs" ? /\s+/ : /\n/).filter((w) => w !== "");
}

/** GNU parallel's options that take the next word as their value (`parallel -j 4 sed -i ... ::: f`). */
const PARALLEL_VALUES: ReadonlySet<string> = new Set([
  "-j", "--jobs", "-P", "--max-procs", "-N", "-n", "--max-args", "-L", "--max-lines", "-l", "-S", "--sshlogin", "--joblog", "-a", "--arg-file",
  "--delay", "--timeout", "-I", "--colsep", "-C", "-d", "--delimiter", "--env", "--results", "--tmpdir", "--workdir", "--wd", "-E", "--eof",
  "--memfree", "--load", "--retries", "-s", "--max-chars", "--halt", "--tagstring", "--sshloginfile", "--slf", "--basefile", "--bf",
]);

/** Package managers and runners whose own option names the project folder they act in, and those options. */
const PM_FOLDER_OPTIONS: Readonly<Record<string, readonly string[]>> = {
  npm: ["--prefix", "-C"],
  npx: ["--prefix", "-C"],
  pnpm: ["--dir", "-C"],
  pnpx: ["--dir", "-C"],
  yarn: ["--cwd"],
  bun: ["--cwd"],
  bunx: ["--cwd"],
  go: ["-C"],
  uv: ["--directory", "--project"],
  poetry: ["--directory", "-C"],
  cargo: ["--manifest-path"],
};

/**
 * A package manager's or runner's command with the option that names its project folder taken out (`npm --prefix
 * <repo> run format`, `pnpm -C <repo> add x`, `yarn --cwd <repo> format`, `npx --prefix <repo> prettier`), and that
 * folder as written (cargo's --manifest-path: the manifest's folder); undefined when none is named (R3-36).
 */
function pmFolder(toks: readonly string[]): { toks: string[]; dir: string | undefined } {
  const names = PM_FOLDER_OPTIONS[progName(toks[0] ?? "")];
  if (!names) return { toks: [...toks], dir: undefined };
  const kept: string[] = [toks[0]];
  let dir: string | undefined;
  for (let i = 1; i < toks.length; i++) {
    const t = toks[i];
    const eq = t.indexOf("=");
    const name = t.startsWith("--") && eq > 0 ? t.slice(0, eq) : t;
    if (names.includes(name)) {
      dir = name !== t ? t.slice(eq + 1) : toks[++i] ?? "";
      if (name === "--manifest-path") dir = path.dirname(dir);
      continue;
    }
    kept.push(t);
  }
  return { toks: kept, dir };
}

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
const TMP_PATH = /^(\/tmp(\/|$)|\/private\/tmp(\/|$)|\/dev\/|\/var\/folders(\/|$))/;
/** Device files: never followed (/dev/stdout and /dev/fd/* name the writing program's own descriptors, not a file here). */
const DEV_PATH = /^\/dev\//;
/** The temp folders of TMP_PATH (less /dev) and the folder each is on the file system (/tmp is /private/tmp on macOS). */
const TEMP_ROOTS: readonly string[] = ["/tmp", "/private/tmp", "/var/folders"];
const tempReal = new Map<string, string>();
/**
 * Whether a write named in a temp folder (`abs`, as written) lands in that same temp folder once its links are followed
 * (`real`): a link in /tmp that leads into a repository, or into another temp folder's repository, is not a temp write.
 * The temp folder itself counts (`cp a.log /tmp`, `tar -xf a.tar -C /tmp`, `touch /tmp`: R2-38) unless `tree`, where
 * the path goes or is replaced as a whole (`rm -r /tmp`, `mv /tmp x`): that takes every repository under it along.
 */
function staysInTemp(abs: string, real: string, tree = false): boolean {
  const root = TEMP_ROOTS.find((r) => abs === r || abs.startsWith(`${r}/`));
  if (!root) return false;
  let rr = tempReal.get(root);
  if (rr === undefined) {
    try {
      rr = fs.realpathSync.native(root);
    } catch {
      rr = root;
    }
    tempReal.set(root, rr);
  }
  if (!((real === rr && !tree) || real.startsWith(`${rr}/`))) return false;
  // A repository kept in a temp folder is a repository: its locks hold there (R3-42).
  return gitCommonDirFor(real) === null;
}

/**
 * A write that may reach anything under the temp folder `real` (`find /tmp -delete`, `tar -xf a.tar -C /tmp`, `rm -r
 * /tmp/work`): it needs no capability of its own (R2-38), but it is reported as a tree write there so a locked repository
 * kept under it is found (writesElsewhere), and it needs edit_code when the caller's own repository is under it (R3-42).
 */
function tempTreeWrite(real: string, root: string | null, out: Set<Capability>, onWrite: CapabilityContext["onWrite"] | undefined, carry: boolean): void {
  if (root && path.isAbsolute(root)) {
    const own = landingPath(root) ?? root;
    const prefix = real.endsWith(path.sep) ? real : `${real}${path.sep}`;
    const fold = process.platform === "darwin" || process.platform === "win32";
    if ((fold ? own.toLowerCase() : own).startsWith(fold ? prefix.toLowerCase() : prefix) || own === real) out.add("edit_code");
  }
  onWrite?.(real, "edit_code", true, carry);
}

/** The path `arg` names, made absolute but not normalized (`..` after a link is the shell's to read), or null. */
function rawAbsolute(arg: string, cwd: string | null, home: string | null): string | null {
  if (arg === "~" || arg.startsWith("~/")) return home ? `${home}${arg.slice(1)}` : null;
  if (path.isAbsolute(arg)) return arg;
  if (arg.startsWith("~")) return null;
  return cwd && path.isAbsolute(cwd) ? `${cwd}${path.sep}${arg}` : null;
}

/** Whether `real` is a regular file with another name somewhere (a hard link): writing it writes that name too. */
function hardLinked(real: string): boolean {
  try {
    const st = fs.statSync(real, { throwIfNoEntry: false });
    return !!st && st.isFile() && st.nlink > 1;
  } catch {
    return true;
  }
}

/**
 * Whether a write to `real` (links followed) changes a file Align cannot place (R2-22): an existing regular file with
 * another name (a hard link, `link <repo>/src/x.ts /tmp/h`) that is in no repository itself (a temp folder, a loose
 * folder). Its other names may be in any repository, and Align does not search for them, so the write is reported
 * unplaced (refused while a lock on a repository would refuse editing code there). A file whose own path is in a
 * repository is placed there as written (a lock on that repository refuses it with its own text); a hard link made
 * inside a repository before the lock is not followed.
 */
function hardLinkedElsewhere(real: string, root: string | null): boolean {
  if (!hardLinked(real)) return false;
  if (root && path.isAbsolute(root)) {
    const r = landingPath(root) ?? root;
    if (real === r || real.startsWith(r.endsWith(path.sep) ? r : `${r}${path.sep}`)) return false;
  }
  return resolveRepo(path.dirname(real)).repo_root === null;
}

/** How pathCaps places one path besides its tree flag. */
interface PathPlace {
  /**
   * Written into as a folder, the write may reach anything under it (a recursive copy, rsync, ditto, a formatter given a
   * folder): it is then a tree write at that folder, so a repository at or under it is found (R2-6).
   */
  readonly intoTree?: boolean;
  /**
   * The path is moved or linked to a new name in this call (a move's source, a link's source folder): what the call does
   * afterwards at the new name it does to a repository at or under this path (CapabilityContext.onWrite `carry`, R2-19).
   */
  readonly carry?: boolean;
  /** Follow the last part of a tree path too (a link's source: the link leads where its own links lead). */
  readonly followLast?: boolean;
  /** Branch names protect_main keeps (gitFileCap); default DEFAULT_PROTECTED_BRANCHES. */
  readonly branches?: readonly string[] | null;
  /**
   * Told when the path is written in place and is a file with another name that is in no repository itself
   * (hardLinkedElsewhere, R2-22): CapabilityContext.onUnplaced. Left out for a path that is only read or linked from.
   */
  readonly unplaced?: CapabilityContext["onUnplaced"];
  /**
   * For a glob, brace list or variable path (placePattern): whether what it may name is taken or written as a whole (a
   * recursive deletion, a move's source, a copy's destination that may be a folder). Default: `tree` or `intoTree`.
   */
  readonly patternTree?: boolean;
  /** The path is one form of a brace list pathCaps expanded already: it is not expanded again. */
  readonly braced?: boolean;
}

/**
 * The characters that make a path argument something the shell fills in: a variable, a substitution, a glob (`[ab]` too,
 * F1-38) or a brace list.
 */
const UNNAMED_PATH = /[$`*?{}[]/;

/**
 * The capabilities one argument path of a file-writing program needs (none for /tmp and /dev). `home` places a `~/`
 * path; `onWrite` is told the folder an absolute write lands in, or with `tree` (a path deleted or moved away as a
 * whole) the path itself, so a repository at or under it is found. A write whose path is an existing folder, or ends in
 * a separator, goes inside that folder (`cp x.ts <repo>/`, `cd <repo> && cp x.ts .`, `cp -t <repo> x.ts`): it is placed
 * at the folder itself, not at its parent (R2-6). A glob, a brace list or a variable after a literal folder (`<repo>/src/
 * *.ts`, `<repo>/src/{a,b}.ts`, `<repo>/src/$f`) is placed at the literal folder before it, as a tree write when the
 * pattern reaches into subfolders (R2-18); one that starts with a variable is not placed (Known limits 7). Links are
 * followed (landingPath): a write through a link in /tmp or in another folder lands where the link leads (R1-20), and a
 * temp file with another name (a hard link) is not a temp file. For `tree` the last part is not followed unless the path
 * ends in a separator (`rm` removes a link, not what it leads to) or `place.followLast` says so. A file in a git
 * directory is a git write (gitFileCap: `.git/refs/heads/main` is git_main, R2-28).
 */
function pathCaps(
  arg: string, cwd: string | null, root: string | null, out: Set<Capability>, home: string | null = null, onWrite?: CapabilityContext["onWrite"], tree = false,
  onPath?: CapabilityContext["onPath"], pathTree = tree, place: PathPlace = {},
): void {
  // A brace list is expanded first, as the shell does, and each path it makes is placed (`tee {<repo>/src/x.ts,
  // /dev/null}` writes <repo>/src/x.ts, R3-35); one too long to expand in full is also told unplaced.
  if (!place.braced && arg.includes("{")) {
    // A list of exactly BRACE_WORDS_MAX words is read in full (braceExpandInfo, F1-3).
    const info = braceExpandInfo(arg);
    if (info !== null) {
      for (const f of info.words) pathCaps(f, cwd, root, out, home, onWrite, tree, onPath, pathTree, { ...place, braced: true });
      if (info.truncated) {
        out.add("edit_code");
        place.unplaced?.("edit_code");
      }
      return;
    }
  }
  if (UNNAMED_PATH.test(arg)) {
    out.add("edit_code");
    // A glob is reported as written, wildcards and all (a lease glob is matched against it); a variable is not.
    if (onPath && !/[$`]/.test(arg)) {
      const lex = rawAbsolute(arg, cwd, home);
      if (lex !== null) onPath(path.resolve(lex), pathTree);
    }
    if (onWrite) placePattern(arg, cwd, home, onWrite, place.patternTree ?? (tree || place.intoTree === true), place.carry === true);
    // In a git directory (`cp /tmp/m .git/refs/heads/mai?`, `cp /tmp/m .git/refs/head?/main`): the files it may name
    // under the literal folder before the pattern, main's ref among them, rated as folderWriteCaps rates them (F1-39).
    const git = patternGitFolder(arg, cwd, home, place.branches);
    if (git !== null) {
      out.add(git.cap);
      onWrite?.(git.at, git.cap, true);
    }
    return;
  }
  const tilde = arg === "~" || arg.startsWith("~/");
  const given = tilde ? (home ? path.join(home, arg.slice(1)) : arg) : cwd && !path.isAbsolute(arg) && !arg.startsWith("~") ? path.resolve(cwd, arg) : arg;
  // `..` steps and doubled separators are resolved before the temp test: `/tmp/../<repo>/src/x.ts` is not a temp file.
  const abs = path.isAbsolute(given) ? path.resolve(given) : given;
  if (DEV_PATH.test(abs)) return;
  const raw = rawAbsolute(arg, cwd, home);
  const real = raw === null ? null : landingPath(raw, !tree || /[\\/]$/.test(arg) || place.followLast === true);
  // A temp path needs nothing, but one written as a whole or into as a folder may reach a repository kept under it: it
  // is still checked against those, the caller's own included (R3-42).
  const whole = tree || place.intoTree === true;
  if (TMP_PATH.test(abs) && real !== null && staysInTemp(abs, real, tree) && (tree || !hardLinked(real))) {
    if (whole) tempTreeWrite(real, root, out, onWrite, place.carry === true);
    return;
  }
  // A folder written as a whole or into in a git directory may hold main's ref (`rsync -a x/ .git/refs/`, R3-39).
  const intoFolder = whole && (/[\\/]$/.test(arg) || isFolder(real ?? abs));
  const cap = (intoFolder ? gitFolderCap(real ?? abs, place.branches) : gitFileCap(real ?? abs, place.branches)) ?? writeCap(abs, real, root ?? cwd);
  out.add(cap);
  // A file written in place that has another name, and is in no repository itself, may be any repository's file (R2-22).
  if (!tree && real !== null && place.unplaced && hardLinkedElsewhere(real, root)) place.unplaced("edit_code");
  const at = real ?? abs;
  if (onPath && path.isAbsolute(abs)) {
    onPath(abs, pathTree);
    if (real !== null && real !== abs) onPath(real, pathTree);
  }
  if (onWrite && path.isAbsolute(at)) {
    if (tree) onWrite(at, cap, true, place.carry === true);
    else if (/[\\/]$/.test(arg) || isFolder(at)) onWrite(at, cap, place.intoTree === true);
    else onWrite(path.dirname(at), cap);
  }
}

/**
 * Report where a path the shell fills in lands (pathCaps, R2-18): the literal folder before its first wildcard, brace
 * list or variable, with its links followed, as a tree write when the pattern reaches into subfolders or `tree` says so.
 * Not placed when the path starts with a variable or a substitution, or names a temp folder that stays one.
 */
function placePattern(arg: string, cwd: string | null, home: string | null, onWrite: NonNullable<CapabilityContext["onWrite"]>, tree: boolean, carry: boolean): void {
  const k = arg.search(UNNAMED_PATH);
  if (k < 0) return;
  const head = arg.slice(0, k);
  if (k === 0 && (arg[0] === "$" || arg[0] === "`")) return;
  const cut = head.lastIndexOf("/");
  if (cut < 0 && head.startsWith("~")) return;
  const folder = cut < 0 ? "." : head.slice(0, cut + 1);
  const raw = rawAbsolute(folder, cwd, home);
  if (raw === null) return;
  const abs = path.resolve(raw);
  if (DEV_PATH.test(abs)) return;
  const real = landingPath(raw);
  const deep = arg.slice(k).includes("/");
  // As pathCaps: a pattern reaching under a temp folder is still checked against repositories kept there (R3-42).
  if (TMP_PATH.test(abs) && real !== null && staysInTemp(abs, real)) {
    if (tree || deep) onWrite(real, "edit_code", true, carry);
    return;
  }
  onWrite(real ?? abs, "edit_code", tree || deep, carry);
}

/**
 * For a path the shell fills in (a glob, a bracket expression, a brace list or a variable after a literal folder): the
 * capability gitFolderCap gives the literal folder before the pattern when that folder is in a git directory, and the
 * folder (links followed), or null outside one or for a path that starts with a variable (F1-39).
 */
function patternGitFolder(arg: string, cwd: string | null, home: string | null, branches: readonly string[] | null | undefined): { cap: Capability; at: string } | null {
  const k = arg.search(UNNAMED_PATH);
  if (k < 0 || (k === 0 && (arg[0] === "$" || arg[0] === "`"))) return null;
  const head = arg.slice(0, k);
  const cut = head.lastIndexOf("/");
  if (cut < 0 && head.startsWith("~")) return null;
  const raw = rawAbsolute(cut < 0 ? "." : head.slice(0, cut + 1), cwd, home);
  if (raw === null) return null;
  const at = landingPath(raw) ?? path.resolve(raw);
  const cap = gitFolderCap(at, branches);
  return cap === null ? null : { cap, at };
}

/**
 * The capability a write into a git directory needs (R2-28), or null for a path outside one: a path with a `.git` part
 * (a repository's own git directory, a linked worktree's `.git/worktrees/<id>/`, or the `.git` file or folder itself).
 * HEAD, packed-refs and the `.git` entry itself may move or switch any branch: git_main. A branch ref (`refs/heads/<b>`)
 * is git_main when protect_main keeps `<b>`, else git_local; any other file there (the index, config, hooks, other refs)
 * is git_local. Written directly, these files move a protected branch the way `git update-ref` does.
 */
function gitFileCap(p: string, branches: readonly string[] | null | undefined): Capability | null {
  const rest = gitDirRest(p);
  if (rest === null) return null;
  if (!rest.length) return "git_main";
  const fold = foldsCase();
  const is = (x: string | undefined, name: string) => x !== undefined && (fold ? x.toLowerCase() === name.toLowerCase() : x === name);
  if (rest.length === 1 && (is(rest[0], "HEAD") || is(rest[0], "packed-refs"))) return "git_main";
  if (is(rest[0], "refs") && is(rest[1], "heads")) {
    const branch = rest.slice(2).join("/");
    return !branch || branchProtected(branch, branches ?? DEFAULT_PROTECTED_BRANCHES) ? "git_main" : "git_local";
  }
  return "git_local";
}

/**
 * The capability a write of files Align cannot name into the folder `p` needs when it is in a git directory (R3-39):
 * the git directory itself, its refs folder, refs/heads or a folder under it may hold main's ref (git_main); any other
 * folder there is gitFileCap's. Null outside one.
 */
function gitFolderCap(p: string, branches: readonly string[] | null | undefined): Capability | null {
  const rest = gitDirRest(p);
  if (rest === null) return null;
  const fold = foldsCase();
  const is = (x: string | undefined, name: string) => x !== undefined && (fold ? x.toLowerCase() === name : x === name);
  if (!rest.length || (rest.length === 1 && is(rest[0], "refs")) || (is(rest[0], "refs") && is(rest[1], "heads"))) return "git_main";
  return gitFileCap(p, branches);
}

/**
 * The parts of `p` after its last `.git` part (a linked worktree's `worktrees/<id>` dropped), or null when it has none.
 * On macOS and Windows, where file names ignore case, `.GIT` is `.git` too (R3-39).
 */
function gitDirRest(p: string): string[] | null {
  if (typeof p !== "string") return null;
  const fold = foldsCase();
  if (!(fold ? p.toLowerCase() : p).includes(".git")) return null;
  const parts = p.split(/[\\/]+/);
  const at = fold ? parts.map((x) => x.toLowerCase()).lastIndexOf(".git") : parts.lastIndexOf(".git");
  if (at < 0) return null;
  let rest = parts.slice(at + 1).filter((x) => x !== "" && x !== ".");
  if ((fold ? rest[0]?.toLowerCase() : rest[0]) === "worktrees" && rest.length >= 2) rest = rest.slice(2);
  return rest;
}

/** Whether file names on this machine ignore case (macOS and Windows by default): git refs and branch names then do too. */
function foldsCase(): boolean {
  return process.platform === "darwin" || process.platform === "win32";
}

/**
 * edit_docs when the path is a document both as written and where its links lead (a docs folder that links into
 * another repository's code is code there), edit_code otherwise.
 */
function writeCap(abs: string, real: string | null, root: string | null, docs = isDocsPath(abs, root)): Capability {
  if (!docs) return "edit_code";
  if (real === null || real === abs) return "edit_docs";
  const realRoot = root && path.isAbsolute(root) ? landingPath(root) ?? root : root;
  return isDocsPath(real, realRoot) ? "edit_docs" : "edit_code";
}

/** Programs that delete the paths they name; with mv's sources, a path at or above a repository takes it along. */
const DELETERS: ReadonlySet<string> = new Set(["rm", "rmdir", "unlink", "shred", "trash", "trash-put"]);
/** Programs whose -t / --target-directory names the destination folder (rsync's -t keeps times; touch's -t is a time). */
const TARGET_DIR_WRITERS: ReadonlySet<string> = new Set(["cp", "mv", "ln", "install"]);

/**
 * Whether `name` (an option word before any `=`) is --target-directory as GNU getopt reads it: the option or any prefix
 * of it from `--t`, which is unambiguous for cp, mv, ln and install (F1-23).
 */
function targetDirOption(name: string): boolean {
  return name.length >= 3 && "--target-directory".startsWith(name);
}

/**
 * The destination folder named by -t / --target-directory (also `-tDIR`, `--target-directory=DIR`, a prefix of the
 * long option such as `--target-dir DIR`, and a short group ending in t, `-Rt DIR`), or null. `attached`: the value is
 * inside the option word, so it is not among the plain words.
 */
function targetDirectory(args: readonly string[]): { dir: string; attached: boolean } | null {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") return null;
    if (a === "-t" || targetDirOption(a) || /^-[a-zA-Z]+t$/.test(a)) return args[i + 1] !== undefined ? { dir: args[i + 1], attached: false } : null;
    const eq = a.indexOf("=");
    if (eq > 0 && targetDirOption(a.slice(0, eq))) return { dir: a.slice(eq + 1), attached: true };
    if (/^-t./.test(a)) return { dir: a.slice(2), attached: true };
  }
  return null;
}

/**
 * Whether an `ln` run makes symbolic links whose relative targets it writes as given (-s or --symbolic, any unique
 * prefix, without -r or --relative, which work the target out from the shell's folder). The values of -S and -t are not
 * options.
 */
function lnSymbolicAsGiven(args: readonly string[]): boolean {
  let symbolic = false;
  let relative = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") break;
    if (a === "-S" || a === "-t") {
      i++;
      continue;
    }
    if (a.startsWith("--sy") && "--symbolic".startsWith(a)) symbolic = true;
    else if (a.startsWith("--r") && "--relative".startsWith(a)) relative = true;
    else if (/^-[a-zA-Z]+$/.test(a)) {
      // A cluster ends at a value letter (-S, -t): what follows it is the value.
      const letters = a.slice(1).split(/[St]/)[0];
      if (letters.includes("s")) symbolic = true;
      if (letters.includes("r")) relative = true;
    }
  }
  return symbolic && !relative;
}

/**
 * The folder an `ln` run makes its links in, where a relative symbolic target is read from (R2-23): the -t folder;
 * else the destination when it is a folder (links followed, but with -n, BSD's -h or --no-dereference not a link to
 * one) or ends in a separator, unless -T (or BSD's -F, which removes a folder there so the link takes its name, R3-58)
 * says the destination is the link itself; else the destination's folder; with one path, the shell's folder. Null when
 * Align cannot tell (a variable, a relative path from a folder it cannot follow). `platform`: GNU ln (linux) reads -F as
 * --directory, which does not move the link.
 */
function lnLinkFolder(
  paths: readonly string[], destAt: number, targetDir: { dir: string } | null, cwd: string | null, home: string | null, args: readonly string[],
  platform: NodeJS.Platform | null = process.platform,
): string | null {
  const absOf = (w: string): string | null => (UNNAMED_PATH.test(w) ? null : rawAbsolute(w, cwd, home));
  if (targetDir !== null) return absOf(targetDir.dir);
  if (paths.length < 2) return cwd;
  const word = paths[destAt];
  if (word === undefined) return null;
  const raw = absOf(word);
  if (raw === null) return null;
  const opts = args.filter((a) => /^-[a-zA-Z]+$/.test(a)).map((a) => a.slice(1)).join("");
  // GNU ln reads any unambiguous prefix of a long option: `--no-t` already names --no-target-directory (F1-67).
  const noTarget = opts.includes("T") || args.some((a) => a.length >= 6 && "--no-target-directory".startsWith(a)) || (platform !== "linux" && opts.includes("F"));
  const noDeref = opts.includes("n") || opts.includes("h") || args.some((a) => a.startsWith("--no-d") && "--no-dereference".startsWith(a));
  if (!noTarget) {
    if (/[\\/]$/.test(word)) return raw.replace(/[\\/]+$/, "") || raw;
    const real = landingPath(raw, !noDeref);
    let folder = false;
    try {
      folder = real !== null && (noDeref ? fs.lstatSync(real, { throwIfNoEntry: false })?.isDirectory() === true : isFolder(real));
    } catch {
      folder = false;
    }
    if (folder) return raw;
  }
  return path.dirname(raw);
}

/**
 * The folders rsync hard-links unchanged files from (`--link-dest=DIR`, `--link-dest DIR`, or a prefix of the option
 * from `--link-`), and the indexes of the args that are such a value given apart (not paths copied from). Null when
 * the run names none.
 */
function rsyncLinkDests(args: readonly string[]): { dirs: string[]; values: Set<number> } | null {
  const dirs: string[] = [];
  const values = new Set<number>();
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") break;
    const eq = a.indexOf("=");
    const name = eq >= 0 ? a.slice(0, eq) : a;
    if (name.length < 7 || !"--link-dest".startsWith(name)) continue;
    if (eq >= 0) dirs.push(a.slice(eq + 1));
    else if (i + 1 < args.length) {
      values.add(i + 1);
      dirs.push(args[++i]);
    }
  }
  return dirs.length ? { dirs, values } : null;
}

/** Whether a link's source word names an existing folder (links followed): linking it carries the repository there. */
function linkSourceFolder(word: string, cwd: string | null, home: string | null): boolean {
  if (UNNAMED_PATH.test(word)) return false;
  const raw = rawAbsolute(word, cwd, home);
  const real = raw === null ? null : landingPath(raw);
  return real !== null && isFolder(real);
}

/**
 * Where a `cd`, `git -C`, `--git-dir` or `--work-tree` word leads from `from`, or null when Align cannot follow it (a
 * variable, `-`, no base). `~+` is the shell's folder; `~-` (OLDPWD), `~N`, `~+N` and `~-N` (the folder stack) and
 * `~name` (another user's home) are folders Align does not know, never a folder of that name here (F1-22).
 */
function followDir(word: string | undefined, from: string | null, home: string | null): string | null {
  if (word === undefined) return home;
  if (word === "-" || /[$`*?{}]/.test(word)) return null;
  // The folder as written, joined but not yet normalized (a bracket glob is read before a `..` after it).
  let joined: string | null;
  if (word === "~" || word.startsWith("~/")) joined = home ? `${home}${word.slice(1)}` : null;
  else if (word === "~+" || word.startsWith("~+/")) joined = from ? `${from}${word.slice(2)}` : null;
  else if (word.startsWith("~")) joined = null;
  else if (path.isAbsolute(word)) joined = word;
  else joined = from ? `${from}${path.sep}${word}` : null;
  if (joined === null || joined.length > PATH_MAX) return null;
  // A bracket glob (`cd app/[slug]`, `git -C /work/[ab]`) is followed only when it matches nothing on disk, so the
  // shell keeps it as written whether or not it was quoted (bracketKeptAsWritten, F1-38).
  if (BRACKET_GLOB.test(word) && !bracketKeptAsWritten(joined)) return null;
  return path.resolve(joined);
}

interface ShellState {
  /** A `git checkout`/`git switch` or a `git -C` earlier in the command: later commits are on a branch Align does not know. */
  branchUnknown: boolean;
  /** CDPATH is named in the command or an earlier text of the call: a bare relative cd may go anywhere (cdOperand). */
  cdpath?: boolean;
  /**
   * GIT_DIR, GIT_WORK_TREE and GIT_COMMON_DIR as set or exported earlier in the command (`export GIT_DIR=...`, `declare
   * -x GIT_DIR=...`, `GIT_DIR=...; export GIT_DIR`, `set -a; GIT_DIR=...`): later git commands run on that repository and
   * work tree (gitCaps, R3-34). A value Align cannot read (a variable, a name exported with no value set in the call) is
   * null: git then runs on a repository Align cannot place.
   */
  gitVars?: Map<string, string | null>;
  /**
   * Folders a link or a move made in this call names (the link or the new name, as written, made absolute) and what
   * they lead to (the source's real path): a `cd` or `git -C` into the new name goes there (R3-38).
   */
  links?: Map<string, string>;
  /**
   * Set by capabilitiesOf for a command with nested texts or substitutions: the folder each command holding one runs
   * in is added (null for a folder Align cannot follow), in the text itself and in the texts eval and source run in
   * this shell, so capabilitiesOf reads every nested text from each of them (F1-31). At most PLACES_MAX folders; past
   * that, null.
   */
  places?: Set<string | null>;
}

/** How many folders ShellState.places holds before it adds null instead (a folder Align no longer tells apart). */
const PLACES_MAX = 8;

/** Add `folder` to a places set, or null once it holds PLACES_MAX folders. */
function notePlace(places: Set<string | null>, folder: string | null): void {
  if (places.has(folder)) return;
  places.add(places.size >= PLACES_MAX ? null : folder);
}

/** An assignment that moves git to another repository or work tree. */
const GIT_ENV = /^GIT_(DIR|WORK_TREE|COMMON_DIR)=/;
/** The same variables named by a builtin that exports or declares them, with or without a value. */
const GIT_ENV_NAME = /^GIT_(DIR|WORK_TREE|COMMON_DIR)(=|$)/;
/** Builtins that export a variable or declare one (`declare -x`, `typeset -x`, `local -x`). */
const EXPORTERS: ReadonlySet<string> = new Set(["export", "declare", "typeset", "local", "readonly"]);

/**
 * Note the GIT_DIR, GIT_WORK_TREE and GIT_COMMON_DIR words of `words` in `vars`: `NAME=value` sets the value as written
 * (null when it holds a variable or a substitution, or is empty); a bare NAME (`export GIT_DIR`) keeps a value set
 * earlier in the call, else is null (a value from outside the call).
 */
function noteGitVars(words: readonly string[], vars: Map<string, string | null>, bare: boolean): void {
  for (const a of words) {
    const m = /^(GIT_(?:DIR|WORK_TREE|COMMON_DIR))(?:=([\s\S]*))?$/.exec(a);
    if (!m) continue;
    if (m[2] !== undefined) vars.set(m[1], m[2] === "" || /[$`]/.test(m[2]) ? null : m[2]);
    else if (bare && !vars.has(m[1])) vars.set(m[1], null);
  }
}

/** `p` with a link or new name made earlier in the call (ShellState.links) replaced by where it leads (R3-38). */
function throughLinks(p: string | null, st: ShellState): string | null {
  if (p === null || !st.links?.size) return p;
  for (const [name, to] of st.links) {
    if (p === name) return to;
    if (p.startsWith(name.endsWith(path.sep) ? name : `${name}${path.sep}`)) return path.join(to, p.slice(name.length));
  }
  return p;
}

/** At most this many link and move names a call's ShellState keeps. */
const LINKS_MAX = 16;

/**
 * Note in `st.links` the link a link writer makes to the folder `src` (read from `srcFrom`): named `dest` (read from
 * the shell's folder `destFrom`), or the source's last part inside the -t folder or inside a destination that is a
 * folder (R3-38). Nothing when Align cannot name it.
 */
function noteLink(st: ShellState, src: string, srcFrom: string | null, dest: string | undefined, targetDir: { dir: string } | null, destFrom: string | null, home: string | null): void {
  const srcRaw = rawAbsolute(src, srcFrom, home);
  const to = srcRaw === null ? null : landingPath(srcRaw);
  if (to === null) return;
  const named = (w: string | undefined): string | null => (w === undefined || UNNAMED_PATH.test(w) ? null : rawAbsolute(w, destFrom, home));
  let link: string | null;
  const name = path.basename(src.replace(/[\\/]+$/, ""));
  if (targetDir !== null) {
    const dir = named(targetDir.dir);
    link = dir === null ? null : path.join(path.resolve(dir), name);
  } else {
    const d = named(dest);
    if (d === null) return;
    const dReal = landingPath(d);
    link = /[\\/]$/.test(dest ?? "") || (dReal !== null && isFolder(dReal)) ? path.join(path.resolve(d), name) : path.resolve(d);
  }
  if (link === null) return;
  const links = (st.links ??= new Map());
  if (links.size < LINKS_MAX) links.set(link, to);
}

/** Options of `git subtree` and `git lfs` that take a value (so `git subtree -P docs push` reads push). */
const SUBTREE_VALUES: ReadonlySet<string> = new Set(["-P", "--prefix", "-m", "--message", "--onto", "-b", "--branch", "--annotate"]);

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

/** GNU xargs' long options, for the unique prefixes getopt accepts (`--max-a` is --max-args). */
const XARGS_LONGS: readonly string[] = [
  "--null", "--arg-file", "--delimiter", "--eof", "--replace", "--max-lines", "--max-args", "--open-tty", "--interactive", "--no-run-if-empty",
  "--max-chars", "--verbose", "--show-limits", "--exit", "--max-procs", "--process-slot-var", "--version", "--help",
];

/** A long option `a` written out in full when it is a unique prefix of one of `longs` (`=value` kept); as given otherwise. */
function longPrefix(a: string, longs: readonly string[] | undefined): string {
  if (!longs || !a.startsWith("--") || a === "--") return a;
  const eq = a.indexOf("=");
  const name = eq < 0 ? a : a.slice(0, eq);
  if (longs.includes(name)) return a;
  const hits = longs.filter((o) => o.startsWith(name));
  return hits.length === 1 ? hits[0] + (eq < 0 ? "" : a.slice(eq)) : a;
}

/**
 * Wrappers whose options come before the program they run: the options that take a value, the ones that move the
 * program to another folder (`env -C dir`, `sudo -D dir`, as the outbound reader's CHDIR_OPTIONS), and how many leading
 * durations they take (`timeout 60`). programSplit drops only the wrapper word of env, sudo, doas, nice, time, exec,
 * command, nohup and xargs; timeout, stdbuf, ionice, caffeinate, chronic and genv it does not know.
 */
const OPTION_WRAPPERS: Readonly<Record<string, { readonly values: ReadonlySet<string>; readonly chdir?: ReadonlySet<string>; readonly durations?: number; readonly longs?: readonly string[] }>> = {
  env: { values: new Set(["-u", "--unset", "-C", "--chdir", "-S", "--split-string"]), chdir: new Set(["-C", "--chdir"]) },
  genv: { values: new Set(["-u", "--unset", "-C", "--chdir", "-S", "--split-string"]), chdir: new Set(["-C", "--chdir"]) },
  sudo: {
    values: new Set(["-u", "--user", "-g", "--group", "-C", "--close-from", "-D", "--chdir", "-h", "--host", "-p", "--prompt", "-r", "--role", "-t", "--type", "-T", "--command-timeout", "-U", "--other-user", "-R", "--chroot"]),
    chdir: new Set(["-D", "--chdir"]),
  },
  doas: { values: new Set(["-u", "-C"]) },
  nice: { values: new Set(["-n", "--adjustment"]) },
  time: { values: new Set(["-f", "--format", "-o", "--output"]) },
  exec: { values: new Set(["-a"]) },
  command: { values: new Set() },
  nohup: { values: new Set() },
  // GNU xargs' long options that require a value take the next word (`xargs --max-args 1 sed -i ...`, F1-59); --eof,
  // --replace and --max-lines take one only after `=`. A unique prefix names its option (`--max-a 1`). BSD xargs (macOS)
  // also takes a value after -J, -R and -S.
  xargs: {
    values: new Set(["-I", "-L", "-n", "-P", "-s", "-d", "-E", "-a", "-J", "-R", "-S", "--arg-file", "--delimiter", "--max-args", "--max-procs", "--max-chars", "--process-slot-var"]),
    longs: XARGS_LONGS,
  },
  timeout: { values: new Set(["-s", "--signal", "-k", "--kill-after"]), durations: 1 },
  gtimeout: { values: new Set(["-s", "--signal", "-k", "--kill-after"]), durations: 1 },
  stdbuf: { values: new Set(["-i", "-o", "-e"]) },
  ionice: { values: new Set(["-c", "-n", "-p"]) },
  caffeinate: { values: new Set(["-t", "-w"]) },
  chronic: { values: new Set() },
};
/** Wrappers programSplit does not drop: unwrapCommand reads them from the program's place. */
const PLACE_WRAPPERS: ReadonlySet<string> = new Set(["timeout", "gtimeout", "stdbuf", "ionice", "caffeinate", "chronic", "genv"]);
const WRAPPER_DURATION = /^\d+(\.\d+)?[smhd]?$/;
/** Wrapper layers unwrapCommand reads per command. */
const UNWRAP_MAX = 8;

/**
 * programSplit with each wrapper's own options read (R2-13): `env -C dir git commit` runs git, in `dir`; `sudo -u root
 * -D dir make`, `timeout 60 git commit` and `env -u X FOO=1 git` likewise name the program. `lead` holds every word in
 * front of the program (assignments after env included); `chdir` the folders the wrappers move it to, in order (an
 * empty value is a folder Align cannot follow).
 */
function unwrapCommand(all: readonly string[]): { lead: string[]; words: string[]; chdir: string[] } {
  const first = programSplit(all);
  const lead = [...first.lead];
  let words = first.words;
  const chdir: string[] = [];
  for (let guard = 0; guard < UNWRAP_MAX && words.length; guard++) {
    const before = progName(lead.at(-1) ?? "");
    const here = progName(words[0]);
    let name: string;
    let i: number;
    if (OPTION_WRAPPERS[before] && !PLACE_WRAPPERS.has(before) && words[0].startsWith("-") && words[0].length > 1) {
      name = before;
      i = 0;
    } else if (PLACE_WRAPPERS.has(here)) {
      name = here;
      i = 1;
    } else break;
    const spec = OPTION_WRAPPERS[name];
    let durations = spec.durations ?? 0;
    while (i < words.length) {
      const t = words[i];
      if (t === "--") {
        i++;
        break;
      }
      const long = /^(--[a-z-]+)=([\s\S]*)$/.exec(t);
      if (long) {
        if (spec.chdir?.has(long[1])) chdir.push(long[2]);
        i++;
        continue;
      }
      if (t.startsWith("-") && t.length > 1) {
        if (spec.chdir?.has(t)) {
          chdir.push(words[i + 1] ?? "");
          i += 2;
          continue;
        }
        if (t.startsWith("--")) {
          i += spec.values.has(longPrefix(t, spec.longs)) ? 2 : 1;
          continue;
        }
        // A short cluster (`-iC dir`, `-Cdir`, `-Eu root`): a value letter takes the rest of the cluster, or the next
        // word when it is last.
        let step = 1;
        for (let k = 1; k < t.length; k++) {
          const letter = `-${t[k]}`;
          if (!spec.values.has(letter)) continue;
          const last = k === t.length - 1;
          if (spec.chdir?.has(letter)) chdir.push(last ? words[i + 1] ?? "" : t.slice(k + 1));
          if (last) step = 2;
          break;
        }
        i += step;
        continue;
      }
      if (durations > 0 && WRAPPER_DURATION.test(t)) {
        durations--;
        i++;
        continue;
      }
      break;
    }
    const next = programSplit(words.slice(i));
    lead.push(...words.slice(0, i), ...next.lead);
    words = next.words;
  }
  return { lead, words, chdir };
}

/** Report where `cap` lands: the folder, or (for a command moved somewhere Align cannot place) that it is unplaced. */
function placeCap(ctx: CapabilityContext, at: string | null, moved: boolean, cap: Capability): void {
  if (at) ctx.onWrite?.(at, cap);
  else if (moved) ctx.onUnplaced?.(cap);
}

/**
 * `dir`: the folder the git command runs in (the call's cwd moved by any `cd` before it), or null when unknown.
 * `env`: the GIT_DIR, GIT_WORK_TREE and GIT_COMMON_DIR the command runs with (set in front of it or exported earlier;
 * ShellState.gitVars), a null value one Align cannot read.
 *
 * --git-dir, --work-tree and those variables are read as places (R3-34): the repository git writes (refs, index,
 * commits, pushes) is the git dir's (a `<repo>/.git` is `<repo>`), else the one found from where it runs; the work
 * tree its file changes land in (`git clean`, `git checkout -- src`, `git stash`) is the one named, else where it runs.
 * A local write in either is reported there, or unplaced when its value cannot be read (GIT_COMMON_DIR always). A
 * commit there is on a branch Align does not know.
 */
function gitCaps(args: readonly string[], ctx: CapabilityContext, st: ShellState, out: Set<Capability>, dir: string | null = ctx.cwd ?? null, env: ReadonlyMap<string, string | null> = new Map()): void {
  const home = ctx.home ?? null;
  let i = 0;
  let elsewhere = false;
  let at: string | null = dir;
  let gitDirOpt: string | null | undefined;
  let workTreeOpt: string | null | undefined;
  // Global `-c key=value` and `--config-env key=VAR` (a remote.<r>.fetch refspec may move a local branch, R2-28).
  const configs: GitConfigOption[] = [];
  const noteConfig = (kv: string, cfgEnv: boolean) => {
    const eq = kv.indexOf("=");
    const key = (eq < 0 ? kv : kv.slice(0, eq)).toLowerCase();
    configs.push({ key, value: cfgEnv || eq < 0 ? null : kv.slice(eq + 1) });
  };
  while (i < args.length && args[i].startsWith("-")) {
    const a = args[i];
    if (a === "-C") {
      elsewhere = true;
      at = throughLinks(followDir(args[i + 1] ?? "", at, home), st);
    }
    const loc = /^--(git-dir|work-tree)(?:=([\s\S]*))?$/.exec(a);
    if (loc) {
      elsewhere = true;
      const v = loc[2] ?? args[i + 1] ?? "";
      const value = v === "" || /[$`]/.test(v) ? null : v;
      if (loc[1] === "git-dir") gitDirOpt = value;
      else workTreeOpt = value;
    }
    if (a === "-c") noteConfig(args[i + 1] ?? "", false);
    else if (a === "--config-env") noteConfig(args[i + 1] ?? "", true);
    else if (a.startsWith("--config-env=")) noteConfig(a.slice("--config-env=".length), true);
    i += GIT_OPTS_WITH_ARG.has(a) ? 2 : 1;
  }
  // Relative values are read from the folder git runs in, after every -C.
  const placeOf = (w: string | null | undefined): string | null | undefined => (w === undefined ? undefined : w === null ? null : throughLinks(followDir(w, at, home), st));
  const gitDir = placeOf(gitDirOpt !== undefined ? gitDirOpt : env.get("GIT_DIR"));
  const workTree = placeOf(workTreeOpt !== undefined ? workTreeOpt : env.get("GIT_WORK_TREE"));
  // GIT_COMMON_DIR holds the refs a commit or branch change writes.
  const common = placeOf(env.get("GIT_COMMON_DIR"));
  // Moved by its own options or variables to a repository or work tree other than the folder it runs in.
  const envMoved = gitDir !== undefined || workTree !== undefined || common !== undefined;
  if (envMoved) elsewhere = true;
  // The repository git writes, and the work tree its file changes land in.
  // A `<repo>/.git` names <repo>; any other git dir (a bare repository, a worktree's git dir, a path that is no
  // repository) is not placed: the write is unplaced, as when its value cannot be read.
  const repoOf = (d: string | null): string | null => {
    if (d === null || path.basename(d).toLowerCase() !== ".git") return null;
    const r = path.dirname(d);
    return gitCommonDirFor(r) !== null ? r : null;
  };
  const refsDir = common !== undefined ? common : gitDir;
  const repoAt: string | null = refsDir === undefined ? at : repoOf(refsDir);
  const treeAt: string | null = workTree === undefined ? at : workTree;
  // Where the command runs is not where the call started (a `cd`, `pushd`, `-C`, --git-dir or GIT_DIR).
  const moved = elsewhere || at !== (ctx.cwd ?? null);
  const sub = args[i];
  if (sub === undefined) {
    out.add("read");
    return;
  }
  const rest = args.slice(i + 1);
  // `git diff --output=FILE` and its relatives write FILE.
  const output = GIT_DIFFS.has(sub) ? diffOutput(rest) : null;
  if (output !== null) {
    const placed = treeAt !== null || path.isAbsolute(output);
    pathCaps(output, treeAt ?? ctx.cwd ?? null, ctx.repo_root ?? null, out, home, placed ? ctx.onWrite : null, false, placed ? ctx.onPath : null, false, { branches: ctx.protectedBranches, unplaced: placed ? ctx.onUnplaced : null });
  }
  if (gitReadOnly(sub, rest, configs) || ((sub === "push" || sub === "send-pack") && gitHelp(rest))) {
    out.add("read");
    return;
  }
  // A push is a push whether or not the outbound reader named it (fail closed). It writes nothing in the work tree, but
  // a lock on the repository it runs in holds it, so its folder is reported like a write. `git subtree push` and `git lfs
  // push` push to a remote too.
  if (sub === "push" || ((sub === "subtree" || sub === "lfs") && positionals(rest, SUBTREE_VALUES).words[0] === "push")) {
    out.add("push");
    placeCap(ctx, repoAt, moved, "push");
    return;
  }
  out.add("git_local");
  // A folder Align cannot follow (`cd "$d" && git stash`) is not reported, as an edit there is not; one named by
  // --git-dir, --work-tree or GIT_DIR that Align cannot read is (R3-34).
  const local = (p: string | null): void => {
    if (p) ctx.onWrite?.(p, "git_local");
    else if (envMoved) ctx.onUnplaced?.("git_local");
  };
  if (sub === "config") {
    // A file-scoped configuration write belongs to the repository containing that file.
    for (let j = 0; j < rest.length && rest[j] !== "--"; j++) {
      const option = rest[j];
      const file = option === "-f" || option === "--file" ? rest[++j] :
        option.startsWith("--file=") ? option.slice(7) : option.startsWith("-f") ? option.slice(2) : null;
      if (file == null || file === "-") continue;
      const raw = rawAbsolute(file, at, home);
      const target = raw && !/[$`]/.test(raw) ? landingPath(raw) : null;
      if (target) local(path.dirname(target));
      else ctx.onUnplaced?.("git_local");
    }
  }
  local(repoAt);
  if (treeAt !== repoAt) local(treeAt);
  if (treeAt && ctx.onPath) for (const p of gitPaths(sub, rest, treeAt)) ctx.onPath(path.resolve(treeAt, p), true);
  const list = ctx.protectedBranches ?? DEFAULT_PROTECTED_BRANCHES;
  const refs = branchMoves(sub, rest, treeAt ?? at ?? dir, configs);
  // A branch the command names and moves (`git checkout -B main x`, `git fetch . x:main`): git_main when it is a
  // protected branch, or one Align cannot read (a variable), in the repository where the command runs.
  const free = ctx.unsureBranchFree === true;
  if (refs.names.some((n) => (!n || /[$`*?{}[]/.test(n) ? !free : branchProtected(n, list)))) {
    out.add("git_main");
    placeCap(ctx, repoAt, moved, "git_main");
  }
  if (GIT_COMMIT_LIKE.has(sub) || refs.head) {
    // A commit on a protected branch, or on one Align does not know, needs git_main. Where the call started, that is
    // the session's own branch: a `cd` that fails (`cd x; git commit`, `(cd x); git commit`) leaves the commit there.
    // Where a `cd`, `pushd` or `-C` moved it, it is also the branch checked out in that folder (read from its git
    // files): `cd ../<main checkout> && git commit` from a feature worktree commits on main. Unknown after
    // --git-dir/--work-tree or GIT_DIR (placed in that repository), after a checkout or switch earlier in the line, and
    // in a folder Align cannot place or read.
    // `free` (unsureBranchFree): only a branch Align knows is protected counts.
    const onProtected = (b: string | null): boolean => (!b ? !free : branchProtected(b, list));
    const unknown = !free && st.branchUnknown;
    const here = unknown || (!(free && st.branchUnknown) && onProtected(ctx.git_branch || null));
    const there = moved && (unknown || (!free && envMoved) || (!(free && (st.branchUnknown || envMoved)) && onProtected(branchIn(repoAt))));
    if (here || there) out.add("git_main");
    if (there) placeCap(ctx, repoAt, moved, "git_main");
    else if (here && !moved && repoAt) ctx.onWrite?.(repoAt, "git_main");
  }
  if (sub === "checkout" || sub === "switch") st.branchUnknown = true;
  // `git symbolic-ref HEAD refs/heads/main` checks out another branch without touching the files, as checkout does: a
  // commit after it lands on that branch (R2-28).
  if (sub === "symbolic-ref" && positionals(rest, new Set(["-m"])).words.length >= 2) st.branchUnknown = true;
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

/** How deep shellTextCaps reads `eval` texts and the nested texts of a moved or GIT_DIR-prefixed wrapper inside one another. */
const INLINE_DEPTH_MAX = 4;

/**
 * The capabilities of one shell command line read on its own: its programs, git subcommands and written files. Returns
 * the folder the line leaves later commands in (after its `cd`s), as its first reading follows them; null when Align
 * cannot follow one. `depth`: how many `eval` or wrapper texts this one is read inside.
 */
function shellTextCaps(
  text: string, ctx: CapabilityContext, st: ShellState, out: Set<Capability>, start: string | null = ctx.cwd ?? null, depth = 0, stack: DirStack | null = null,
): string | null {
  const root = ctx.repo_root ?? null;
  const home = ctx.home ?? null;
  // A Windows machine, or a line that looks like Windows text: cmd.exe's and PowerShell's short writer names count.
  const windowsLine = ctx.platform === "win32" || looksWindowsLine(text);
  let endFolder: string | null | undefined;
  if (/CDPATH/.test(text)) st.cdpath = true;
  // gateReadings: the shell's reading (comments, line continuations, `$'...'` and a background `&` read as the shell
  // reads them, quotes removed from words: `c''p` is cp, `\sed` is sed), and for a line that looks like Windows also the
  // literal one; every reading is judged (fail closed). keepOpen: the lines after a heredoc opener Align could not place
  // are read as commands. programWords skips reserved words (`if`, `then`, `do`, `{`, `!`, `function f`, ...), wrappers
  // and `builtin`, so `if true; then git commit; fi` reads `git commit`.
  // What each `source` or `.` command of the line runs in this shell, in order (a reading splits `. <(...)` at `<(`).
  const sourced = sourcedTexts(text);
  // The pushd stack (cdStep, F1-28): an eval or sourced text moves its caller's (the first reading's folder is the one
  // returned, so that reading changes it); every other reading starts from a copy.
  const stackAtStart = stack ? copyDirStack(stack) : null;
  let readingNo = 0;
  for (const reading of gateReadings(text)) {
    // The folder each segment runs in: the call's cwd, moved by each `cd` Align can follow (null after one it cannot).
    let folder = start;
    const dirStack = readingNo++ === 0 && stack ? stack : stackAtStart ? copyDirStack(stackAtStart) : newDirStack();
    let sourcedNext = 0;
    // A reading that sees a different number of source commands than sourcedTexts lists cannot tell which text each
    // runs: it reads none of them, so each leaves the folder unknown (F1-33).
    const readingSourced = sourced.length && sourceSegments(reading) !== sourced.length ? [] : sourced;
    // `for NAME in WORDS`: a later `$NAME` path is each of the words (R2-18).
    const loops = new Map<string, string[]>();
    // The command before this one and its folder: what an xargs or parallel after it may be fed (R3-36). `chain` holds
    // every command before this one, in order, for a feed read back through line filters (fedNames, F1-34).
    // `piped`: the command reads the one before it through a pipe (GateReading.piped, F1-56).
    let prev: { words: string[]; cwd: string | null; piped: boolean } | null = null;
    let current: { words: string[]; cwd: string | null; piped: boolean } | null = null;
    const chain: { words: string[]; cwd: string | null; piped: boolean }[] = [];
    for (let segNo = 0; segNo < reading.segs.length; segNo++) {
      const seg = reading.segs[segNo];
      prev = current;
      if (current !== null) chain.push(current);
      current = null;
      // A command holding a nested text or a substitution runs it from this folder (capabilitiesOf, F1-31).
      if (st.places && (nestedCommandsInfo(seg).texts.length || substitutionTexts(seg).texts.length)) notePlace(st.places, folder);
      // The words without their redirections (`cd <dir>>/dev/null`, `cd 2>/dev/null <dir>`, `touch src/a.ts>/dev/null`):
      // a redirection is neither the folder nor a path the program writes (R3-32). shellWriteInfo reads its target.
      const splitSeg = reading.split ? reading.split(seg) : null;
      const all = splitSeg ? splitSeg.words : reading.words(seg);
      current = { words: all, cwd: folder, piped: reading.piped?.[segNo] === true };
      // unwrapCommand: the program after assignments, wrappers (with their options) and reserved words, with a brace
      // word in its place expanded (`{git,push,origin,main}`); `lead` holds what came before it (`GIT_DIR=x git ...`),
      // `chdir` the folders `env -C` and `sudo -D` move the program to (R2-13).
      const { lead, words: toks, chdir } = unwrapCommand(all);
      if (!toks.length) {
        // An assignment on its own (`GIT_DIR=x; export GIT_DIR`, or after `set -a`) may point later git commands at
        // another repository.
        if (all.some((a) => GIT_ENV.test(a))) noteGitVars(all, (st.gitVars ??= new Map()), false);
        continue;
      }
      // The folder this command runs in: a wrapper's -C or -D moves only the command it runs, not later ones.
      let cwd = folder;
      for (const d of chdir) cwd = d ? throughLinks(followDir(d, cwd, home), st) : null;
      const prog = progName(toks[0]);
      let args = toks.slice(1);
      if (CD_PROGRAMS.has(prog)) {
        // `env -C dir cd x` runs cd in a child: the shell's folder stays. A cd Align cannot follow (popd, `cd ~-`,
        // `pushd +1`, zsh's two-operand cd, a CDPATH name) leaves the folder unknown, so later writes and commits are
        // reported unplaced instead of placed in the starting repository (R3-13, R3-32).
        if (!chdir.length) {
          // On a Windows line cmd's `/d` drive switch is no operand. A popd goes back to the folder a pushd of the line
          // saved (cdStep, F1-28). Into a link made earlier in the call (`ln -s ../<repo> x && cd x`): where the link
          // leads (R3-38).
          const cdArgs = windowsLine ? args.filter((a) => !/^\/d$/i.test(a)) : args;
          folder = cdStep(prog, cdArgs, st.cdpath === true, cwd, home, dirStack, (w, at) => throughLinks(followDir(w, at, home), st));
        }
        out.add("run_local");
        continue;
      }
      if (prog === "for" && args[1] === "in" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(args[0] ?? "")) {
        loops.set(args[0], args.slice(2, 2 + LOOP_WORDS_MAX));
        out.add("run_local");
        continue;
      }
      if (loops.size) args = args.flatMap((a) => loopWords(a, loops) ?? [a]);
      // eval runs its text in this shell: a `cd` or an `export GIT_DIR=...` in it moves the commands after it (`eval cd
      // <repo> && git commit`), so the text is read here, in order, from this folder (R2-13).
      if (prog === "eval") {
        out.add("run_local");
        if (depth < INLINE_DEPTH_MAX && args.length) folder = shellTextCaps(args.join(" "), ctx, st, out, cwd, depth + 1, dirStack);
        else {
          folder = null;
          dirStack.lost = true;
        }
        continue;
      }
      // source and `.` of stdin (a here-string, heredoc or static pipe) or of a static `<(...)` run that text in this
      // shell too, as eval does (`source /dev/stdin <<< 'cd <repo>'; touch src/n.ts`, R3-33); one whose text Align
      // cannot read leaves the folder unknown. A script file on disk is not read (Known limits 7).
      if (prog === "source" || prog === ".") {
        out.add("run_local");
        const body = sourcedNext < readingSourced.length ? readingSourced[sourcedNext++] : null;
        if (body === null) {
          folder = null;
          dirStack.lost = true;
        } else if (body !== undefined && body.trim()) folder = depth < INLINE_DEPTH_MAX ? shellTextCaps(body, ctx, st, out, cwd, depth + 1, dirStack) : null;
        continue;
      }
      const gitLead = lead.some((a) => GIT_ENV.test(a));
      // The git variables this command runs with: those set or exported earlier, and those in front of it.
      const gitEnv = new Map(st.gitVars ?? []);
      if (gitLead) noteGitVars(lead, gitEnv, false);
      // A program moved by `env -C`/`sudo -D`, or run with GIT_DIR/GIT_WORK_TREE in front of it (`GIT_DIR=x bash -c '...'`,
      // `env -C <repo> sh -c '...'`), passes both on to the shell or interpreter it starts: its nested texts are read
      // here from that folder, with those variables (R2-13). capabilitiesOf reads them from the call's folder too.
      if ((chdir.length || gitLead) && prog !== "git" && prog !== "hub" && depth < INLINE_DEPTH_MAX) {
        let nested: string[] = [];
        try {
          nested = nestedCommandsInfo(shellJoin(toks)).texts;
        } catch {
          ctx.onUnread?.("nested command limit");
          for (const cap of ["edit_code", "git_local"] as const) out.add(cap);
        }
        for (const t of nested) {
          const inner: ShellState = { branchUnknown: st.branchUnknown, gitVars: new Map(gitEnv), links: st.links };
          shellTextCaps(t, ctx, inner, out, cwd, depth + 1);
          if (inner.branchUnknown) st.branchUnknown = true;
        }
      }
      // `export GIT_DIR=...` (or declare -x, typeset -x, `export GIT_DIR` after an assignment) points every later git
      // command of the line at a repository Align does not place.
      if (EXPORTERS.has(prog) && args.some((a) => GIT_ENV_NAME.test(a))) noteGitVars(args, (st.gitVars ??= new Map()), true);
      if (prog === "git" || prog === "hub") {
        gitCaps(args, ctx, st, out, cwd, gitEnv);
        continue;
      }
      // An archive extracted (unzip, tar -x, bsdtar -x, 7z x, unar, pax -r, cpio -i: archiveExtracts, R3-51) writes files
      // Align cannot name into the folder given (-d, -C, -o) or the one it runs in, not at the archive it reads. find
      // -delete deletes under each folder it starts from.
      if (prog === "unzip" || archiveExtracts(prog, args)) {
        // unzip -l, -t, -v, -Z, -z only list or test, and -p, -c write to stdout.
        if (prog === "unzip" && args.some((a) => /^-[a-zA-Z]*[ltvZzpc]/.test(a))) out.add("run_local");
        // The archive may hold any path under the folder (`locked/src/x.ts`): a tree write there (R2-6).
        else folderWriteCaps(extractDir(prog, args), cwd, ctx, out, true);
        continue;
      }
      if ((prog === "find" || prog === "gfind") && findDeletes(args)) {
        for (const r of findRoots(args)) folderWriteCaps(r, cwd, ctx, out, true);
        continue;
      }
      // find -exec handing what it matches to a writer (`find <repo> -name x.ts -exec sed -i ... {} +`) may write
      // anything under each folder it starts from (R3-36).
      if ((prog === "find" || prog === "gfind") && findExecWrites(args)) for (const r of findRoots(args)) folderWriteCaps(r, cwd, ctx, out, true);
      // fd -x/-X handing what it finds to a writer (`fd x.ts <repo> -x sed -i ...`), likewise (F1-59).
      if ((prog === "fd" || prog === "fdfind") && fdExecWrites(args)) for (const r of fdRead(args).roots) folderWriteCaps(r, cwd, ctx, out, true);
      // A writer fed names by xargs or parallel (`grep -rl x <repo>/src | xargs sed -i ...`) writes what the command
      // before it printed: under its roots when Align can read them, else somewhere it cannot place (R3-36).
      const fedBy = lead.some((w) => progName(w) === "xargs") ? "xargs" : prog === "parallel" ? "parallel" : null;
      if (fedBy !== null) {
        // parallel's command follows its own options; the words after `:::` are the names it is given.
        const cut = args.indexOf(":::");
        let first = 0;
        if (fedBy === "parallel") while (first < args.length && args[first].startsWith("-")) first += PARALLEL_VALUES.has(args[first]) ? 2 : 1;
        const cmd = fedBy === "parallel" ? args.slice(first, cut < 0 ? args.length : cut) : toks;
        const given = fedBy === "parallel" && cut >= 0 ? args.slice(cut + 1).filter((a) => a !== ":::") : null;
        if (writesGivenFiles(cmd, fedBy === "xargs" ? xargsOpts(lead).slot : "{}")) {
          // Its names (F1-56): parallel's `:::` words; else a here-string's words, or a file or input Align does not
          // read (feedInput); else what the command before it printed, only when it reads that one through a pipe (`echo
          // hi; xargs ...` reads the shell's own input, which Align cannot place).
          const input = given !== null ? given : feedInput(fedBy, lead, args.includes("::::") ? [...args.slice(0, first), "::::"] : args.slice(0, first), splitSeg ? splitSeg.redirects : null, all);
          const fed = Array.isArray(input)
            ? { from: { tree: [], files: input }, base: cwd }
            : input === null && prev !== null && current.piped ? fedNames(chain) : { from: null, base: null };
          const { from, base } = fed;
          if (from === null) {
            out.add("edit_code");
            ctx.onUnplaced?.("edit_code");
          } else {
            for (const r of from.tree) folderWriteCaps(r, base, ctx, out, true);
            for (const f of from.files) {
              const placed = base !== null || path.isAbsolute(f) || f.startsWith("~/");
              pathCaps(f, base ?? ctx.cwd ?? null, root, out, home, placed ? ctx.onWrite : null, false, placed ? ctx.onPath : null, false, { branches: ctx.protectedBranches, unplaced: placed ? ctx.onUnplaced : null });
            }
          }
        }
      }
      // gunzip a.ts.gz writes a.ts beside it (unless it writes to stdout or only tests or lists).
      if (INFLATERS.has(prog)) {
        if (!args.some((a) => /^(-[a-zA-Z]*[ctl][a-zA-Z]*|--stdout|--to-stdout|--test|--list)$/.test(a))) {
          for (const p of args.filter((a) => !a.startsWith("-"))) {
            const placed = cwd !== null || path.isAbsolute(p) || p === "~" || p.startsWith("~/");
            pathCaps(p.replace(/\.(gz|z|bz2|xz|lzma|zst)$/i, "").replace(/\.(tgz|tbz2?|txz)$/i, ".tar"), cwd ?? ctx.cwd ?? null, root, out, home, placed ? ctx.onWrite : null, false,
              placed ? ctx.onPath : null, false, { branches: ctx.protectedBranches, unplaced: placed ? ctx.onUnplaced : null });
          }
        }
        out.add("run_local");
        continue;
      }
      // A file named by an option or a fixed operand (curl -o, wget, sort -o, iconv -o, uniq's and xxd's second operand),
      // or edited in place (awk -i inplace, yq -i, sd, sponge, vim -es, ex, ed, gzip): placed like a file writer's paths
      // (R2-27). A folder it writes unnamed files into is a folder write; files it may write that Align cannot name need
      // edit_code.
      const named = optionWrites(prog, args);
      if (named) {
        for (const p of named.paths) {
          const placed = cwd !== null || path.isAbsolute(p) || p === "~" || p.startsWith("~/");
          pathCaps(p, cwd ?? ctx.cwd ?? null, root, out, home, placed ? ctx.onWrite : null, false, placed ? ctx.onPath : null, false, { branches: ctx.protectedBranches, unplaced: placed ? ctx.onUnplaced : null });
        }
        for (const d of named.folders) folderWriteCaps(d === "" ? undefined : d, cwd, ctx, out, false);
        if (named.unknown) out.add("edit_code");
        out.add("run_local");
        continue;
      }
      // A PowerShell cmdlet or cmd.exe built-in that writes, copies, moves or deletes the files it names (Remove-Item,
      // Set-Content, Copy-Item, Out-File, del, copy, ren; tree-writers.ts PS_WRITERS, as the Proof Gate reads them):
      // placed like a file writer's paths (R2-15). A short alias (`del`, `ri`) counts on Windows or in a Windows line.
      if (psWriterName(prog, windowsLine, args)) {
        const paths = psWrittenPaths(prog, args);
        if (!paths.length) out.add("edit_code");
        paths.forEach((p, i) => {
          const placed = cwd !== null || path.isAbsolute(p) || p === "~" || p.startsWith("~/");
          // A deletion takes the path with all under it, and so does a move or rename of each source.
          const tree = PS_DELETERS.has(prog) || (PS_MOVERS.has(prog) && i < paths.length - 1);
          pathCaps(p, cwd ?? ctx.cwd ?? null, root, out, home, placed ? ctx.onWrite : null, tree, placed ? ctx.onPath : null, tree, {
            branches: ctx.protectedBranches,
            intoTree: PS_COPIERS.has(prog) && args.some((a) => /^-r(?:e(?:c(?:u(?:r(?:se?)?)?)?)?)?$/i.test(a) || /^\/[es]$/i.test(a)),
            carry: PS_MOVERS.has(prog) && i < paths.length - 1,
            unplaced: placed && !tree ? ctx.onUnplaced : null,
          });
        });
        continue;
      }
      // rsync to another computer with options that write nothing here: a send (outbound.ts), not an edit.
      if (prog === "rsync" && RSYNC_UPLOAD_OPTIONS.test(`${args.filter((w) => w.startsWith("-")).join(" ")} `) && /^(?:rsync:\/\/|[^/:]+:)/.test(args.at(-1) ?? "")) continue;
      if (FILE_WRITERS.has(prog)) {
        // The shell's reading has taken its redirections out (R3-32), so a quoted `>` in a name is part of the path; the
        // cmd.exe and PowerShell readings keep them in the words.
        // rsync's --link-dest folders (rsyncLinkDests): links, not paths copied from (R3-59).
        const linkDests = prog === "rsync" ? rsyncLinkDests(args) : null;
        let paths = args.filter((a, i) => !a.startsWith("-") && !linkDests?.values.has(i) && (reading.split !== undefined || (!a.includes(">") && !a.startsWith("<"))));
        if (prog === "chmod" || prog === "chown" || prog === "chgrp") paths = paths.slice(1);
        if (prog === "dd") paths = args.filter((a) => a.startsWith("of=")).map((a) => a.slice(3));
        if (!paths.length) out.add("edit_code");
        // A copy writes only its last path (unless the target folder is given as an option): its sources are only
        // read, so they are not reported as written there. Every path still counts toward the capability, as before.
        // A link (ln, cp -l, cp -s) is placed at its source too: a hard link made in /tmp or another folder is a second
        // name for a file of that repository, so making one is a write there (R1-20).
        // `link a b` makes a hard link as `ln a b` does (R2-22).
        const links = prog === "ln" || prog === "link" || (prog === "cp" && args.some((a) => a === "--link" || a === "--symbolic-link" || /^-[a-zA-Z]*[ls]/.test(a)));
        // The folder named by -t / --target-directory (cp, mv, ln, install): the destination, whatever its position.
        const targetDir = TARGET_DIR_WRITERS.has(prog) ? targetDirectory(args) : null;
        const copy = COPY_WRITERS.has(prog) && !links && targetDir === null;
        // A deletion, and a move's sources, take the path away with all under it (a repository there included).
        const moveTarget = targetDir !== null;
        // An attached -t value (`-tDIR`, `--target-directory=DIR`) is not among the plain words: it is placed too.
        if (targetDir !== null && targetDir.attached) paths.push(targetDir.dir);
        // `ln -s <src>` with no destination makes the link in the shell's folder, named as the source's last part: it is
        // read as `ln -s <src> <name>` (R3-38), so the source is a source, not the path written.
        if (prog === "ln" && targetDir === null && paths.length === 1 && !UNNAMED_PATH.test(paths[0])) {
          const name = path.basename(paths[0].replace(/[\\/]+$/, ""));
          if (name && name !== "." && name !== "..") paths.push(name);
        }
        // GNU rm takes a unique prefix of a long option (`rm --rec src` is --recursive: rmLong, as destructive.ts reads it).
        const recursive = args.some((a) => (prog === "rm" ? rmLong(a) : a) === "--recursive" || a === "--archive" || /^-[a-zA-Z]*[rRa]/.test(a));
        const destAt = targetDir !== null ? paths.lastIndexOf(targetDir.dir) : paths.length - 1;
        // A copy that merges a folder's contents into the destination folder may write anything under it (R2-6): ditto
        // always, and a recursive cp or rsync whose source ends in a separator (`rsync -a sub/ <repo>/`) or that deletes
        // what the source lacks (`rsync -a --delete`). A recursive copy of a folder by name writes <dest>/<name>, placed
        // below.
        const sources = paths.filter((_, i) => i !== destAt);
        // A source the shell fills in (`cp -R sub/* <base>/`) may name any folder, one with a repository's name among
        // them: the copy may write anything under the destination (R3-37).
        const copiesTree = prog === "ditto"
          || (COPY_WRITERS.has(prog) && !links && recursive && (sources.some((s) => /[\\/]$/.test(s) || UNNAMED_PATH.test(s)) || args.some((a) => a.startsWith("--delete"))));
        // A symbolic link's relative target is read from the folder the link is made in, not from the shell's: `ln -s
        // ../../B/src sub/lnk` run in C leads to B/src (R2-23). Its sources are read from there (lnLinkFolder).
        const linkBase = prog === "ln" && lnSymbolicAsGiven(args) ? lnLinkFolder(paths, destAt, targetDir, cwd, home, args, ctx.platform ?? process.platform) : null;
        // rsync --link-dest=DIR hard-links each unchanged file from DIR into the destination: a second name for DIR's
        // files, so DIR is placed as a write, as a cp -l source is (R3-59). A relative DIR is read from the destination.
        if (linkDests !== null) {
          const destWord = paths[destAt];
          const destAbs = destWord === undefined || UNNAMED_PATH.test(destWord) ? null : rawAbsolute(destWord, cwd, home);
          for (const d of linkDests.dirs) {
            const abs = path.isAbsolute(d) || d === "~" || d.startsWith("~/") ? d : destAbs !== null ? path.join(destAbs, d) : null;
            if (abs === null) {
              out.add("edit_code");
              ctx.onUnplaced?.("edit_code");
              continue;
            }
            pathCaps(abs, cwd ?? ctx.cwd ?? null, root, out, home, ctx.onWrite, true, null, false, { branches: ctx.protectedBranches, followLast: true });
          }
        }
        paths.forEach((p, i) => {
          const dest = i === destAt;
          const from = linkBase !== null && !dest ? linkBase : cwd;
          // A relative path after a `cd` Align cannot follow: the capability counts (read from the call's cwd), the place
          // is not known.
          const placed = (from !== null || path.isAbsolute(p) || p === "~" || p.startsWith("~/")) && (!copy || dest);
          // A link's source folder is carried to the link's name: what the call then does through the link it does there.
          const linkedFolder = links && !dest && paths.length >= 2 && linkSourceFolder(p, from ?? ctx.cwd ?? null, home);
          // The link's name leads to the source folder for the rest of the call: a `cd` or `git -C` into it goes there.
          if (linkedFolder) noteLink(st, p, from ?? ctx.cwd ?? null, paths[destAt], targetDir, linkBase ?? cwd, home);
          const tree = DELETERS.has(prog) || (prog === "mv" && (moveTarget ? !dest : i < paths.length - 1)) || linkedFolder;
          // What a lease reads as written: every path but a copy's or a link's sources; recursively deleted or moved
          // paths as a whole.
          const written = placed && (!links || dest) && (!COPY_WRITERS.has(prog) || moveTarget || dest);
          const leaseTree = (DELETERS.has(prog) && (prog === "rmdir" || prog.startsWith("trash") || recursive)) || (prog === "mv" && (moveTarget ? !dest : i < paths.length - 1));
          pathCaps(p, from ?? ctx.cwd ?? null, root, out, home, placed ? ctx.onWrite : null, tree, written ? ctx.onPath : null, leaseTree, {
            branches: ctx.protectedBranches,
            unplaced: written ? ctx.onUnplaced : null,
            intoTree: dest && copiesTree,
            // A moved folder, or a linked one, keeps its repository under the new name for the rest of the call (R2-19).
            carry: (prog === "mv" && !dest && paths.length >= 2) || linkedFolder,
            followLast: linkedFolder,
            // A pattern is a tree write where the program takes what it names as a whole, or where a copy, move or link
            // destination it names may be a folder (`cp x.ts <base>/lock?`); a plain `rm <dir>/*.log` is not.
            patternTree: leaseTree || (copiesTree && dest) || (dest && paths.length >= 2 && (COPY_WRITERS.has(prog) || prog === "mv" || links || prog === "install")),
          });
        });
        // A recursive copy of a folder by name into a folder writes <dest>/<name>: when that is an existing folder (a
        // repository of the same name), the copy writes anything under it (R2-6). One in a git directory may hold main's
        // ref (`cp -R /tmp/heads .git/refs/` merges into refs/heads): rated as gitFolderCap rates it, with or without
        // anyone told where writes land (F1-39).
        if (recursive && !links && COPY_WRITERS.has(prog) && paths.length >= 2 && destAt >= 0) {
          const destWord = paths[destAt];
          const base = cwd ?? null;
          const unplaceable = UNNAMED_PATH.test(destWord) || (base === null && !path.isAbsolute(destWord) && !destWord.startsWith("~/"));
          const destRaw = unplaceable ? null : rawAbsolute(destWord, base, home);
          const destReal = destRaw === null ? null : landingPath(destRaw);
          if (destReal !== null && isFolder(destReal)) {
            for (const src of sources) {
              if (UNNAMED_PATH.test(src) || /[\\/]$/.test(src)) continue;
              const inside = path.join(destReal, path.basename(src));
              if (!isFolder(inside)) continue;
              const git = gitFolderCap(inside, ctx.protectedBranches);
              if (git !== null) out.add(git);
              ctx.onWrite?.(inside, git ?? "edit_code", true);
            }
          }
        }
        // A copy or move into a folder (`cp x.ts src/relay/`, `mv a.ts src/relay` when src/relay is a folder) writes
        // the file of the same name there.
        if (ctx.onPath && paths.length >= 2 && !moveTarget && (prog === "mv" || COPY_WRITERS.has(prog))) {
          const dest = paths[paths.length - 1];
          const base = cwd ?? ctx.cwd ?? null;
          const destAbs = /[$`*?{}[]/.test(dest) ? null : rawAbsolute(dest, base, home);
          if (destAbs !== null && (/[\\/]$/.test(dest) || isFolder(destAbs))) {
            for (const src of paths.slice(0, -1)) {
              if (!/[$`]/.test(src)) ctx.onPath(path.join(path.resolve(destAbs), path.basename(src)), prog === "mv" || recursive);
            }
          }
        }
        continue;
      }
      // perl -i and ruby -i edit the files they name in place: each is placed, a git file rated as one (R3-36, R3-39).
      if ((prog === "perl" || prog === "ruby") && inPlaceEdits(prog, args)) {
        out.add("edit_code");
        for (const p of inPlaceOperands(prog, args)) {
          const placed = cwd !== null || path.isAbsolute(p) || p === "~" || p.startsWith("~/");
          pathCaps(p, cwd ?? ctx.cwd ?? null, root, out, home, placed ? ctx.onWrite : null, false, placed ? ctx.onPath : null, false, { branches: ctx.protectedBranches, unplaced: placed ? ctx.onUnplaced : null });
        }
        continue;
      }
      // A package manager or runner acts on the project folder its own option names (`npm --prefix <repo>`, `pnpm -C
      // <repo>`, `yarn --cwd <repo>`), else on the folder it runs in: its writes are placed there (R3-36).
      const pmAt = pmFolder(toks);
      const pmArgs = pmAt.toks.slice(1);
      const pm = PACKAGE_WRITES[prog];
      if (pm) {
        const sub = pmArgs.find((a) => !a.startsWith("-"));
        if ((prog === "yarn" && sub === undefined) || (sub !== undefined && pm.test(sub))) {
          folderWriteCaps(pmAt.dir, cwd, ctx, out, false, false);
          continue;
        }
      }
      // A formatter, fixer or generator run rewrites files (prettier --write, eslint --fix, gofmt -w, cargo fmt, black,
      // `npm run format`; tree-writers.ts fixerWrites, as the Proof Gate reads them): edit_docs when every file it names
      // is a document, edit_code otherwise, at the folder it runs in when it names none.
      const run = unwrapRunner(pmAt.toks);
      if (run && fixerWrites(run.prog, run.args)) {
        const files = fixerPaths(run.prog, run.args);
        // Run on its folder, or given a folder (`.`, a repository's root), it rewrites files anywhere under it: a tree
        // write at that folder, not at its parent (R2-6). A project folder the runner names is written too (R3-36).
        if (pmAt.dir !== undefined) folderWriteCaps(pmAt.dir, cwd, ctx, out, true);
        if (!files.length && pmAt.dir === undefined) folderWriteCaps(undefined, cwd, ctx, out, true);
        for (const p of files) {
          const placed = cwd !== null || path.isAbsolute(p) || p === "~" || p.startsWith("~/");
          pathCaps(p, cwd ?? ctx.cwd ?? null, root, out, home, placed ? ctx.onWrite : null, false, placed ? ctx.onPath : null, true, { intoTree: true, branches: ctx.protectedBranches, unplaced: placed ? ctx.onUnplaced : null });
        }
        continue;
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
    if (endFolder === undefined) endFolder = folder;
  }
  // shellWriteInfo follows the `cd`s itself: a target it returns relative was written before any, from `start`. Its
  // /tmp targets are kept: pathCaps follows their links (R1-20).
  const writes = shellWriteInfo(text, start, true, true);
  for (const f of writes.targets) {
    const placed = start !== null || path.isAbsolute(f) || f.startsWith("~/");
    pathCaps(f, start ?? ctx.cwd ?? null, root, out, home, placed ? ctx.onWrite : null, false, placed ? ctx.onPath : null, false, { branches: ctx.protectedBranches, unplaced: placed ? ctx.onUnplaced : null });
  }
  // A redirection, tee or sed -i target that is a glob, a brace list or a variable after a literal folder (`> <repo>/src/
  // *.ts`, `tee <repo>/src/x.t?`, `sed -i s/a/b/ <repo>/src/{x,y}.ts`): placed at that folder (pathCaps, R2-18).
  // A brace list is expanded and each path it makes placed, as a file writer's are (`tee {<repo>/src/x.ts,y}`, R3-35).
  for (const g of writes.patterns ?? []) {
    const placed = start !== null || path.isAbsolute(g) || g.startsWith("~/");
    if (placed && ctx.onWrite) pathCaps(g, start ?? ctx.cwd ?? null, root, out, home, ctx.onWrite, false, null, false, { branches: ctx.protectedBranches, unplaced: ctx.onUnplaced });
  }
  // A redirection, tee or sed -i into a file Align cannot name (`> "$OUT"`, `tee src/*.ts`, `sed -i s/a/b/ "$f"`) may
  // write any file: it needs edit_code, as a file writer given such a path does (pathCaps).
  if (writes.unknown > 0) {
    ctx.onUnread?.("unresolved file destination");
    out.add("edit_code");
  }
  return endFolder === undefined ? start : endFolder;
}

/**
 * The capabilities of a write of files Align cannot name into the folder `dir` (as written; undefined: the folder the
 * command runs in, `cwd`): an extracted archive, a formatter run, a find -delete. They need edit_code (none in a temp
 * folder), reported at the folder itself (`tree`: the write may reach anything under it, a repository inside it
 * included); not placed when Align cannot follow the folder (edits are not reported unplaced, as for pathCaps).
 */
function folderWriteCaps(dir: string | undefined, cwd: string | null, ctx: CapabilityContext, out: Set<Capability>, tree: boolean, lease = true, braced = false): void {
  const home = ctx.home ?? null;
  // A folder the shell fills in (F1-35): a brace list is expanded and each folder it makes is written, as pathCaps
  // does; a glob, a bracket expression or a variable after a literal folder (`find src/*/ -delete`, `tar -xf a.tar -C
  // src/[ab]`, `prettier --write "src/$d"`) is placed at the literal folder before it, as a write of everything under
  // it (placePattern). One that starts with a variable is not placed (Known limits 7).
  if (dir !== undefined && dir !== "" && UNNAMED_PATH.test(dir)) {
    if (!braced && dir.includes("{")) {
      const info = braceExpandInfo(dir);
      if (info !== null) {
        for (const d of info.words) folderWriteCaps(d, cwd, ctx, out, tree, lease, true);
        if (info.truncated) out.add("edit_code");
        return;
      }
    }
    out.add("edit_code");
    if (/^[$`]/.test(dir)) return;
    if (ctx.onWrite) placePattern(dir, cwd, home, ctx.onWrite, true, false);
    // Into a git directory (`find .git/refs/* -delete`): the refs under the literal folder, main's among them (R3-39).
    const head = dir.slice(0, dir.search(UNNAMED_PATH));
    const cut = head.lastIndexOf("/");
    const lit = cut < 0 ? (head.startsWith("~") ? null : rawAbsolute(".", cwd, home)) : rawAbsolute(head.slice(0, cut + 1), cwd, home);
    const litReal = lit === null ? null : (landingPath(lit) ?? path.resolve(lit));
    const git = litReal === null ? null : gitFolderCap(litReal, ctx.protectedBranches);
    if (git !== null) {
      out.add(git);
      ctx.onWrite?.(litReal!, git, true);
    }
    // A glob is reported to the lease reader as written, wildcards and all (pathCaps).
    if (lease && !/[$`]/.test(dir)) {
      const lex = rawAbsolute(dir, cwd, home);
      if (lex !== null) ctx.onPath?.(path.resolve(lex), true);
    }
    return;
  }
  const lexical = dir === undefined ? cwd : dir === "" ? null : followDir(dir, cwd, home);
  // The folder its links lead to (a temp folder that links into a repository is that repository: R1-20).
  const raw = lexical === null ? null : dir === undefined || dir === "" ? lexical : rawAbsolute(dir, cwd, home) ?? lexical;
  const real = raw === null ? null : landingPath(raw);
  if (lexical !== null && DEV_PATH.test(lexical)) return;
  // A temp folder needs nothing, but a write that may reach anything under it is still checked against the
  // repositories there (`find /tmp -delete`, `tar -C /tmp`: R3-42); the temp folder itself is a tree write.
  if (lexical !== null && TMP_PATH.test(lexical) && real !== null && staysInTemp(lexical, real)) {
    if (tree) tempTreeWrite(real, ctx.repo_root ?? null, out, ctx.onWrite, false);
    return;
  }
  const at = real ?? lexical;
  out.add("edit_code");
  if (at !== null) ctx.onWrite?.(at, "edit_code", tree);
  // Into a git directory (`tar -xf refs.tar -C .git`, `unzip -d .git/refs`): the refs there, main's among them (R3-39).
  const git = at === null ? null : gitFolderCap(at, ctx.protectedBranches);
  if (git !== null) {
    out.add(git);
    ctx.onWrite?.(at!, git, tree);
  }
  if (!lease) return;
  // Files Align cannot name, anywhere under the folder.
  if (lexical !== null) ctx.onPath?.(lexical, true);
  if (real !== null && real !== lexical) ctx.onPath?.(real, true);
}

/** Whether `p` is a folder (links followed). */
function isFolder(p: string): boolean {
  try {
    return fs.statSync(p, { throwIfNoEntry: false })?.isDirectory() === true;
  } catch {
    return false;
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
 *   first), or moves a protected branch another way (branchMoves: `git reset <commit>` on it, `git checkout -B main`,
 *   `git switch -C main`, `git fetch . x:main`, `git rebase x main`, `git branch -f main`; a fetch whose refspec writes
 *   a local branch is not a read). A commit moved by `cd`, `pushd` or `-C` is judged on both the session's branch and the branch checked out
 *   where it runs (read from that folder's git files), and one moved by --git-dir, --work-tree or GIT_DIR, or to a
 *   folder Align cannot place, on an unknown branch;
 * - other shell commands need `run_local`, except programs that change the files they name (cp, mv, rm, touch, mkdir,
 *   ln, ...), in-place `perl -i`/`ruby -i`, package-manager installs, archives extracted (tar -x, unzip, gunzip),
 *   find -delete, formatter, fixer and generator runs, and programs that write a file named by an option or edit the
 *   files they name in place (curl -o, wget, sort -o, awk -i inplace, yq -i, vim -es, ex, sponge: tree-writers.ts
 *   optionWrites; all of these as the Proof Gate reads them), which need
 *   `edit_code` (`edit_docs` when every file named is a document); redirections, tee and sed -i need what the written
 *   file needs, and `edit_code` when Align cannot name it (a variable, a glob, a substitution);
 * - outbound calls need `draft`, `send` or `push` by class, and destructiveShell hits need `destructive`; an MCP tool
 *   call that is itself one of them needs only that (and `run_local`), whatever its verb (create_draft, create_issue);
 * Shell text is read with every nestedCommands text (bash -c, python -c, script, ...) and every command substitution
 * (`$(...)`, backticks; substitutionTexts); a command too nested to read in full needs `edit_code` and `git_local`
 * (fail closed). destructiveShell reads nested commands itself. Shell syntax is followed as gateSegments, shellWords
 * and programWords read it: comments, line continuations, `$'...'`, a background `&`, quotes inside a word, and
 * reserved words before a command (`if`, `then`, `do`, `{`, `!`, `function f`). A program named by a variable
 * (`$x commit`) is not known (Known limits 7).
 * Where each write, push, commit and destructive command lands is reported to ctx.onWrite (ctx.onUnplaced when Align
 * cannot place it), so a lock on another repository holds it there. Reads a folder's git files (.git/HEAD) only for a
 * commit a `cd` or `-C` moved; otherwise pure.
 */
export function capabilitiesOf(items: readonly ToolItem[], outbound: readonly OutboundCall[], ctx: CapabilityContext): ReadonlySet<Capability> {
  return withLandingPaths(() => capabilitiesRun(items, outbound, ctx));
}

function capabilitiesRun(items: readonly ToolItem[], outbound: readonly OutboundCall[], ctx: CapabilityContext): ReadonlySet<Capability> {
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
          const abs = path.isAbsolute(it.target) ? path.resolve(it.target) : ctx.cwd && path.isAbsolute(ctx.cwd) ? path.resolve(ctx.cwd, it.target) : null;
          // The file its links lead to: an edit through a link in /tmp or in another repository lands there (R1-20).
          const raw = path.isAbsolute(it.target) ? it.target : ctx.cwd && path.isAbsolute(ctx.cwd) ? `${ctx.cwd}${path.sep}${it.target}` : null;
          const real = raw === null ? null : landingPath(raw);
          const docs = isDocsPath(it.target, ctx.repo_root ?? ctx.cwd ?? null);
          // A file in a git directory (`.git/refs/heads/main`, `.git/HEAD`) is a git write (gitFileCap, R2-28).
          const gitCap = gitFileCap(real ?? abs ?? it.target, ctx.protectedBranches);
          const cap: Capability = gitCap ?? (abs === null ? (docs ? "edit_docs" : "edit_code") : writeCap(abs, real, ctx.repo_root ?? ctx.cwd ?? null, docs));
          out.add(cap);
          const at = real ?? abs;
          if (ctx.onWrite && at) ctx.onWrite(path.dirname(at), cap);
          // A file with another name that is in no repository itself may be any repository's file (R2-22).
          if (ctx.onUnplaced && real !== null && hardLinkedElsewhere(real, ctx.repo_root ?? null)) ctx.onUnplaced("edit_code");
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
        if (tooTangled(text)) {
          ctx.onUnread?.("nested command limit");
          for (const cap of ["run_local", "edit_code", "git_local", "destructive"] as const) out.add(cap);
          break;
        }
        // A nested command (bash -c '...') and a command substitution (`echo "$(git commit -am x)"`, backticks, which
        // runs before the command that holds it) run in the folder of the command holding them. The text is read with
        // ShellState.places set, so the folder each such command runs in is noted as the shell itself follows it (a
        // quoted, escaped, eval'd or sourced cd included), and each nested text is then read from every one of those
        // folders and from the call's own (F1-31). Nested texts come outermost first, so one inside another is read
        // from the folders the outer one moved to as well. A folder Align cannot follow is read as null: relative
        // writes there are not placed (edits are not reported unplaced, Known limits 7), a commit or push is.
        const nested = nestedCommandsInfo(text);
        let subsTruncated = false;
        const subs = new Set<string>();
        // A heredoc body whose delimiter is quoted is data bash never expands: when every heredoc of a text was placed,
        // its code spans and template literals are no command (quotedBodies: false, as the Proof Gate reads it; F1-43).
        for (const t of [text, ...nested.texts]) {
          const s = substitutionTexts(t, { quotedBodies: false });
          if (s.truncated) subsTruncated = true;
          for (const inner of s.texts) subs.add(inner);
        }
        const start = ctx.cwd ?? null;
        const places = new Set<string | null>([start]);
        if (nested.texts.length || subs.size) st.places = places;
        try {
          shellTextCaps(text, ctx, st, out);
          for (const t of nested.texts) for (const p of [...places]) shellTextCaps(t, ctx, st, out, p);
          for (const t of subs) for (const p of [...places]) shellTextCaps(t, ctx, st, out, p);
        } finally {
          st.places = undefined;
        }
        if (nested.truncated || nested.crowded || subsTruncated) ctx.onUnread?.("nested command limit");
        if (nested.truncated || subsTruncated) {
          out.add("edit_code");
          out.add("git_local");
        }
        const hits = destructiveShell(text, dctx);
        if (hits.length) {
          out.add("destructive");
          for (const h of hits) placeDestructive(h, ctx);
        }
        if (cliLockHit(text, dctx)) out.add("destructive");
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
 * The files and folders the shell and git items of a tool call write, delete or move (CapabilityContext.onPath), each
 * once with `tree` when any report of it was a whole tree: what file leases check besides the edit items (R1-27).
 * Reads the file system as capabilitiesOf does (links, whether a copy's target is a folder).
 */
export function writtenPaths(items: readonly ToolItem[], ctx: CapabilityContext): { path: string; tree: boolean }[] {
  const seen = new Map<string, boolean>();
  const shell = (items ?? []).filter((it) => (it?.kind === "shell" || it?.kind === "git") && typeof it.target === "string" && it.target.trim() !== "");
  if (!shell.length) return [];
  capabilitiesOf(shell, [], { ...ctx, onWrite: null, onUnplaced: null, onPath: (p, tree) => seen.set(p, seen.get(p) === true || tree) });
  return [...seen].map(([p, tree]) => ({ path: p, tree }));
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
    // The deletion takes the folder with all under it: a repository at or under it is written too.
    ctx.onWrite?.(base, "destructive", true);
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
 * modeDenyText for a git_main refusal of a commit whose folder or branch Align could not tell (capabilitiesOf with
 * unsureBranchFree, F1-57): a sentence saying so follows its first, so the agent is not told it commits to a protected
 * branch when Align only could not see the branch. Pure.
 */
export function branchUnsureText(text: string): string {
  const cut = text.indexOf(" is not allowed. ");
  if (cut < 0) return text;
  const at = cut + " is not allowed.".length;
  return `${text.slice(0, at)} Align cannot tell which folder or branch a commit in this command runs in (after a cd, source or eval it cannot follow, a checkout earlier in the line, or --git-dir), so it reads it as a protected branch; run the commit as a command of its own.${text.slice(at)}`;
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
 * need. Writes outside any repository are left out: a repo or mission lock names a repository. A tree write (a path
 * deleted or moved away with everything under it) also lands in every repository of `lockedKeys` (the common dirs of
 * the repositories a lock is set on, asked for only when a tree write is there) whose main folder, linked worktree or
 * common dir is at or under its path (`rm -rf ~/work` holds for a locked ~/work/repo), placed at that worktree.
 * `truncated`: the call writes in more than WRITE_FOLDERS_MAX folders, so some were not placed (the caller fails closed
 * while a repository or mission lock is set). `callCaps`: every capability of the call; a repository at or under a
 * `carry` write (moved or linked to a new name in the call) is checked against all of them (R2-19).
 */
export function writesElsewhere(
  writes: readonly { readonly folder: string; readonly cap: Capability; readonly tree?: boolean; readonly carry?: boolean }[], ownKey: string | null, now: number,
  lockedKeys?: (() => readonly string[]) | null, callCaps?: ReadonlySet<Capability> | null,
): { places: WritePlace[]; truncated: boolean } {
  const folders = new Map<string, { caps: Set<Capability>; tree: boolean; carry: boolean }>();
  for (const w of writes) {
    let f = folders.get(w.folder);
    if (!f) folders.set(w.folder, (f = { caps: new Set(), tree: false, carry: false }));
    f.caps.add(w.cap);
    if (w.tree === true) f.tree = true;
    if (w.carry === true) f.carry = true;
  }
  const by = new Map<string, { key: string; folder: string; caps: Set<Capability> }>();
  const place = (key: string, folder: string, caps: ReadonlySet<Capability>): void => {
    let e = by.get(key);
    if (!e) by.set(key, (e = { key, folder, caps: new Set() }));
    for (const c of caps) e.caps.add(c);
  };
  let locked: readonly string[] | null = null;
  let n = 0;
  for (const [folder, { caps, tree, carry }] of folders) {
    if (++n > WRITE_FOLDERS_MAX) return { places: [...by.values()], truncated: true };
    let key: string | null;
    try {
      key = gitCommonDirFor(folder, now);
    } catch {
      key = null;
    }
    // A repository moved or linked to a new name (a carry write at or above it) takes every capability of the call:
    // what the call does at the new name (a push, a commit, a write) no repository holds when Align reads it (R2-19).
    const carried = carry && callCaps ? new Set<Capability>([...caps, ...callCaps]) : caps;
    if (key && key !== ownKey) place(key, folder, carry && worktreeUnder(key, folder) !== null ? carried : caps);
    if (!tree || !lockedKeys) continue;
    try {
      locked ??= lockedKeys();
    } catch {
      return { places: [...by.values()], truncated: true }; // which repositories are locked is not known
    }
    for (const k of locked) {
      if (typeof k !== "string" || !k || k === ownKey || k === key) continue;
      const at = worktreeUnder(k, folder);
      if (at !== null) place(k, at, carried);
    }
  }
  return { places: [...by.values()], truncated: false };
}

/** How many linked worktrees of one repository worktreeUnder reads. */
const WORKTREES_READ_MAX = 256;

/** A path in the form compared for "at or under": resolved, its realpath when it exists, case folded where names ignore case. */
function comparable(p: string): string {
  let r = path.resolve(p);
  try {
    r = fs.realpathSync.native(r);
  } catch {
    // A path that does not exist (yet) is compared as written.
  }
  return process.platform === "darwin" || process.platform === "win32" ? r.toLowerCase() : r;
}

/** Whether `child` is `parent` or inside it (both comparable). */
function atOrUnder(child: string, parent: string): boolean {
  if (child === parent) return true;
  const base = parent.endsWith(path.sep) ? parent : parent + path.sep;
  return child.startsWith(base);
}

/**
 * The worktree of the repository whose common dir is `key` that lies at or under `tree` (its main folder, a linked
 * worktree named in `<key>/worktrees/<name>/gitdir`, or the common dir itself, read as its main folder), or null.
 * boundaries.ts reads it too, for a deletion above a listed repository's worktree. A worktree list or entry that is
 * there and cannot be read counts as one under `tree`: where it lies is not known.
 */
export function worktreeUnder(key: string, tree: string): string | null {
  const t = comparable(tree);
  const main = path.basename(key) === ".git" ? path.dirname(key) : key;
  if (atOrUnder(comparable(main), t) || atOrUnder(comparable(key), t)) return main;
  let names: string[] = [];
  try {
    names = fs.readdirSync(path.join(key, "worktrees")).slice(0, WORKTREES_READ_MAX);
  } catch (err) {
    return isGone(err) ? null : main;
  }
  for (const name of names) {
    try {
      const gitdir = fs.readFileSync(path.join(key, "worktrees", name, "gitdir"), "utf8").trim();
      if (!gitdir) continue;
      const root = path.dirname(path.resolve(path.join(key, "worktrees", name), gitdir));
      if (atOrUnder(comparable(root), t)) return root;
    } catch (err) {
      if (!isGone(err)) return main; // a half-removed entry is skipped
    }
  }
  return null;
}

/** Whether a read failed because there is no such file or folder. */
const isGone = (err: unknown): boolean => ["ENOENT", "ENOTDIR"].includes(String((err as NodeJS.ErrnoException)?.code));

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
  return typeof text === "string" && text ? executorLaunched(text) : null;
}

/**
 * First CLI hook-bypass or permission-escalation hit in a shell command line (`cli_hook_bypass` or
 * `cli_permission_escalation`), or null. Blocked under any active non-unrestricted scope mode even without a separate
 * permanent boundary row.
 */
export function cliLockHit(text: string, ctx: CliGuardContext = {}): CliGuardHit | null {
  if (typeof text !== "string" || !text) return null;
  for (const h of analyzeCliCommand(text, ctx)) {
    if (h.kind === "cli_hook_bypass" || h.kind === "cli_permission_escalation") return h;
  }
  return null;
}

/** The deny text when an active scope mode blocks a CLI hook-bypass or permission-escalation invocation. */
export function cliLockDenyText(row: Pick<ModeRow, "scope" | "mode">, hit: CliGuardHit): string {
  const what = hit.kind === "cli_hook_bypass" ? "bypassing Align hooks" : "escalating CLI permissions";
  return `Align: ${SCOPE_WORDS[row.scope]} is set to ${MODE_WORDS[row.mode]}, so ${what} via ${hit.cli} (${hit.detail}) is not allowed under an active lock. Ask the person to run it themselves or loosen the lock.`;
}

/** The deny text for a shell command that starts another coding agent from a session under strictLocalRow. */
export function strictLaunchText(mode: ModeName, program: string): string {
  return `${strictHandoffText(mode)} Starting ${program} from the shell hands the work to a new session, so the command was not run. Do the work in this session within the lock, or ask the person.`;
}

/**
 * Whether a shell command line runs `align supervise steer` or `align supervise wake`, and which (D50): read from its
 * shell words as the CLI receives them (guard-text.ts alignCommandArgs: quotes and backslashes removed, the align
 * binary, align.cmd or align.exe, npx and versioned package specs, the package runners, a path to the align script, a
 * node runner of cli.ts, and nested texts), as modes.ts laneCreateCommand reads `align lane create`. A mention in
 * another program's words (`grep -rn "align supervise steer" docs`, a commit message) is not one (F1-14). Null when it
 * runs neither. Best effort (Known limits 7): the mission guard refuses such a command from a session under
 * strictLocalRow, as it refuses `align lane create`.
 */
export function supervisorSteerCommand(text: string): "steer" | "wake" | null {
  for (const args of alignCommandArgs(text)) {
    const [a0, a1] = alignPositionals(args);
    if (a0 === "supervise" && (a1 === "steer" || a1 === "wake")) return a1;
  }
  return null;
}

/** The deny text for `align supervise steer` or `align supervise wake` from a session under strictLocalRow (D50). */
export function strictSteerText(mode: ModeName, sub: "steer" | "wake"): string {
  return `${strictHandoffText(mode)} align supervise ${sub} hands work to another session, so the command was not run. Do the work in this session within the lock, or ask the person.`;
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
 * caller builds the escape context (which reads the repository's worktrees) only then. `$'...'` is decoded and
 * backslashes and quotes are dropped first, so a word written as cl\one, "clone", g''it or $'git' still counts.
 */
export function mayEscape(text: string): boolean {
  if (typeof text !== "string") return false;
  const plain = gateText(text).replace(/[\\'"]/g, "");
  return /\b(?:git|hub)\b/.test(plain) && /\b(?:clone|worktree)\b/.test(plain);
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
  // Command substitutions run too (`echo "$(git worktree add ../x)"`); a quoted heredoc body's code spans do not (F1-43).
  for (const t of [...texts]) for (const s of substitutionTexts(t, { quotedBodies: false }).texts) if (!texts.includes(s)) texts.push(s);
  // Each text is read as shellTextCaps reads a line (gateReadings): comments, continuations, `$'...'`, a background
  // `&`, quotes removed, and reserved words, wrappers and `builtin` skipped (`if true; then git worktree add ../x; fi`,
  // `builtin cd ..`); a line that looks like Windows is read the literal way too.
  // A cd follows as in shellTextCaps (cdStep): `cd ~-`, `pushd +1`, two operands, a CDPATH name and a popd past the
  // line's own pushd are not followed, and redirections are not the folder (R3-13, R3-32, F1-28).
  const cdpath = texts.some((t) => /CDPATH/.test(t));
  for (const reading of texts.flatMap((t) => gateReadings(t))) {
    let cwd: string | null = ctx.cwd ?? null;
    // A popd goes back to the folder a pushd of the line saved (cdStep, F1-28); a bare cd is not placed here.
    const dirStack = newDirStack();
    for (const seg of reading.segs) {
      const toks = programWords(reading.split ? reading.split(seg).words : reading.words(seg));
      if (!toks.length) continue;
      const prog = progName(toks[0]);
      if (CD_PROGRAMS.has(prog)) {
        cwd = cdStep(prog, toks.slice(1), cdpath, cwd, null, dirStack, (w, at) => placePath(w, at, P));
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

type ReadLock = Pick<ModeRow, "scope" | "mode" | "target_id">;

/** The same scope test for the daemon and the offline lock mirror. Resolve other
 * repositories only if a command actually needs the strict grammar. */
export function unreadCommandDenial(
  items: readonly ToolItem[], local: readonly ReadLock[], other: () => readonly ReadLock[],
  cwd: string | null, home: string | null, now: number, missed: string | null,
): string | null {
  const strict = (row: ReadLock) => row.mode === "design_only" || row.mode === "draft_only";
  const direct = local.find(r => r.mode === "design_only") ?? local.find(strict);
  let repos: readonly ReadLock[] | undefined;
  for (const item of items) {
    if ((item.kind !== "shell" && item.kind !== "git") || !item.target) continue;
    const bad = unreadPart(item.target) ?? missed;
    const code = bad ? null : inlineCodeUnread(item.target, cwd);
    if (!bad && !code) continue;
    const refusal = (mode: ModeName) => (bad ? unreadReason(mode, bad) : inlineCodeText(MODE_WORDS[mode], code!));
    if (direct) return refusal(direct.mode);
    repos ??= other().filter(r => r.scope === "repo" && strict(r));
    if (!repos.length) break;
    const text = home ? item.target.replace(/(^|[\s"'=:])(?:~|\$HOME|\$\{HOME\})(?=\/)/g, (_, prefix) => prefix + home) : item.target;
    const fold = process.platform === "darwin" || process.platform === "win32";
    const normalize = (s: string) => fold ? s.toLowerCase() : s;
    const line = normalize(text);
    for (const repo of repos) {
      const common = repo.target_id;
      const main = path.basename(common) === ".git" ? path.dirname(common) : common;
      const roots = rootsFor(common, main, now);
      // macOS reports /var and /tmp through their /private realpaths in git.
      const aliases = process.platform === "darwin" ? roots.filter(r => /^\/private\/(?:var|tmp|etc)\//.test(r)).map(r => r.slice(8)) : [];
      for (const root of [...roots, ...aliases]) {
        if (cwd && insidePath(cwd, root, fold)) return refusal(repo.mode);
        const name = normalize(root);
        for (let i = line.indexOf(name); i >= 0; i = line.indexOf(name, i + name.length)) {
          const end = i + name.length;
          if ((i === 0 || /[\s"'=:;(]/.test(line[i - 1])) && (end === line.length || /[\s"'\\/;|&)<>]/.test(line[end]))) {
            return refusal(repo.mode);
          }
        }
      }
    }
  }
  return null;
}

/** The refusal for what followed scripts and the second reader found, under the strict rows that cover the call; null when none refuses it. */
export function strictWorkDenial(rows: readonly ModeRow[], findings: readonly StrictFinding[], windows = false): string | null {
  for (const row of rows) {
    if (row.mode !== "design_only" && row.mode !== "draft_only") continue;
    for (const f of findings) {
      const v = modeVerdict(row, f.caps, false);
      if (v.decision !== "allow" && v.capability) return modeDenyText(row, v.capability, false, windows) + foundInText(f.via);
    }
  }
  return null;
}

/** The EscapeContext of the repository at repo_root, read from files: its common dir, worktrees and origin URL. */
export function escapeContextFor(mode: ModeName, cwd: string | null, repo_root: string | null, now: number, platform: NodeJS.Platform | null = process.platform): EscapeContext {
  const common = repo_root ? gitCommonDirFor(repo_root, now) : null;
  const roots = [...rootsFor(common, repo_root, now)];
  return { mode, cwd, repo_root, common_dir: common, worktree_roots: roots, origin_url: originUrlOf(common), platform, realpath: realpathOf };
}

// ---- Where a push or a pull request reaches (D49) -------------------------------------------------------------------

/** How large a git config file the remote reader reads; a larger one is not read, and what git reads is unknown. */
const GIT_CONFIG_MAX_BYTES = 1024 * 1024;
/** At most this many comparable remote forms are kept per locked repository (the mirror carries them). */
export const REMOTE_KEYS_MAX = 64;
/** At most this many url and pushurl values are kept per remote: a remote with more is unknown, never cut (F1-17). */
const REMOTE_URLS_MAX = 64;
/** At most this many remotes, URL rewrites and branch settings are kept; past any of them the config is unknown. */
const GIT_CONFIG_ITEMS_MAX = 256;
/** git's own limit on nested include files (config.c MAX_INCLUDE_DEPTH): past it git refuses to run. */
const GIT_INCLUDE_DEPTH_MAX = 10;
/** At most this many config files, include files counted, are read for one folder; past it the config is unknown. */
const GIT_CONFIG_FILES_MAX = 64;
/** At most this many settings are kept in order (GitRemoteConfig.entries); past it the config is unknown. */
const GIT_CONFIG_ENTRIES_MAX = 20_000;

/**
 * The system config files git builds read (`$(prefix)/etc/gitconfig` of the usual prefixes, and the one Apple's git
 * reads first). Every one that exists is read, whichever build runs: reading one too many only adds remotes and rewrites
 * (fail closed).
 */
const SYSTEM_GIT_CONFIGS: readonly string[] = process.platform === "win32"
  ? [path.join(process.env.ProgramFiles ?? "C:\\Program Files", "Git", "etc", "gitconfig"), path.join(process.env.ProgramData ?? "C:\\ProgramData", "Git", "config")]
  : [
    "/etc/gitconfig", "/usr/local/etc/gitconfig", "/opt/homebrew/etc/gitconfig",
    ...(process.platform === "darwin"
      ? ["/Library/Developer/CommandLineTools/usr/share/git-core/gitconfig", "/Applications/Xcode.app/Contents/Developer/usr/share/git-core/gitconfig"]
      : []),
  ];

/**
 * The remote settings git push and gh read for a folder, from every config file git reads there (gitRemoteConfig):
 * system, global, the repository's own and its worktree config, with their include files (F1-17).
 */
interface GitRemoteConfig {
  /** Remote name to its url and pushurl values, as written, from every file. */
  readonly remotes: ReadonlyMap<string, readonly string[]>;
  /** `url.<base>.insteadOf` and `pushInsteadOf` values: a URL starting with `prefix` is read with `base` in its place. */
  readonly rewrites: readonly { readonly base: string; readonly prefix: string }[];
  /** `branch.<name>.pushRemote` and `branch.<name>.remote` values per branch: where a push with no remote goes (F1-63). */
  readonly branches: ReadonlyMap<string, { readonly pushRemote: readonly string[]; readonly remote: readonly string[] }>;
  /** `remote.pushDefault` values. */
  readonly pushDefault: readonly string[];
  /**
   * True when part of what git reads was not read: a file Align may not read or one too large, an include path it
   * cannot place, includes nested past git's limit, a line git refuses, a remote setting with no value, more values than
   * are kept. A push or pull request from such a folder may reach any remote.
   */
  readonly unknown: boolean;
  /** Every setting in the order git reads it; `maybe`: read through an includeIf, whose condition is not judged. */
  readonly entries: readonly (GitConfigEntry & { readonly maybe: boolean })[];
}

/** One setting of a git config file: section and key in lower case, the subsection as written, the value (null: none). */
export interface GitConfigEntry {
  readonly section: string;
  readonly sub: string | null;
  readonly key: string;
  readonly value: string | null;
}

/**
 * The settings of a git config file's text, read as git's own parser reads it (config.c): `[section]`, `[section
 * "subsection"]` and the old `[section.subsection]`, a key alone or `key = value` with quotes, the escapes git knows,
 * whitespace inside a value kept and around it dropped, a comment after `#` or `;`, and a value continued on the next
 * line after a backslash (F1-17). `bad` when git would refuse the file at a line: the settings after it are not read.
 */
function parseGitConfig(text: string): { entries: GitConfigEntry[]; bad: boolean } {
  const s = text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const n = s.length;
  const entries: GitConfigEntry[] = [];
  const bad = { entries, bad: true };
  const space = (c: string | undefined): boolean => c === " " || c === "\t" || c === "\v" || c === "\f" || c === "\r";
  const keyChar = (c: string | undefined): boolean => c !== undefined && /[A-Za-z0-9-]/.test(c);
  // The variable stem of the last section header (`remote.origin`, `url.<base>`), as git keeps it.
  let stem: string | null = null;
  let i = 0;
  while (i < n) {
    const c = s[i];
    if (c === "\n" || space(c)) {
      i++;
      continue;
    }
    if (c === "#" || c === ";") {
      while (i < n && s[i] !== "\n") i++;
      continue;
    }
    if (c === "[") {
      i++;
      let name = "";
      for (;;) {
        const h = s[i++];
        if (h === undefined || h === "\n") return bad;
        if (h === "]") break;
        if (space(h)) {
          // `[section "subsection"]`: the subsection as written, `\x` read as x.
          while (space(s[i])) i++;
          if (s[i++] !== '"') return bad;
          let sub = "";
          for (;;) {
            let x = s[i++];
            if (x === undefined || x === "\n") return bad;
            if (x === '"') break;
            if (x === "\\") {
              x = s[i++];
              if (x === undefined || x === "\n") return bad;
            }
            sub += x;
          }
          if (s[i++] !== "]") return bad;
          name = `${name}.${sub}`;
          break;
        }
        if (!keyChar(h) && h !== ".") return bad;
        name += h.toLowerCase();
      }
      if (!name) return bad;
      stem = name;
      continue;
    }
    if (!/[A-Za-z]/.test(c)) return bad;
    let key = "";
    while (i < n && keyChar(s[i])) key += s[i++].toLowerCase();
    while (s[i] === " " || s[i] === "\t") i++;
    let value: string | null = null;
    if (i < n && s[i] !== "\n") {
      if (s[i] !== "=") return bad;
      i++;
      let out = "";
      let quote = false;
      let comment = false;
      let spaces = 0;
      for (;;) {
        const v = s[i++];
        if (v === undefined || v === "\n") {
          if (quote) return bad;
          break;
        }
        if (comment) continue;
        if (space(v) && !quote) {
          if (out) spaces++;
          continue;
        }
        if (!quote && (v === "#" || v === ";")) {
          comment = true;
          continue;
        }
        out += " ".repeat(spaces);
        spaces = 0;
        if (v === "\\") {
          const e = s[i++];
          // A backslash at the end of a line continues the value on the next one.
          if (e === "\n" || e === undefined) continue;
          if (e === "t") out += "\t";
          else if (e === "b") out += "\b";
          else if (e === "n") out += "\n";
          else if (e === "\\" || e === '"') out += e;
          else return bad;
          continue;
        }
        if (v === '"') {
          quote = !quote;
          continue;
        }
        out += v;
      }
      value = out;
    }
    if (stem === null) continue;
    // git's parse_config_key: the section up to the first dot, the key after the last, the subsection between.
    const full = `${stem}.${key}`;
    const first = full.indexOf(".");
    const last = full.lastIndexOf(".");
    entries.push({ section: full.slice(0, first), sub: first === last ? null : full.slice(first + 1, last), key: full.slice(last + 1), value });
  }
  return { entries, bad: false };
}

/** What gitRemoteConfig gathers while it reads files. */
interface GitConfigAcc {
  remotes: Map<string, string[]>;
  rewrites: { base: string; prefix: string }[];
  branches: Map<string, { pushRemote: string[]; remote: string[] }>;
  pushDefault: string[];
  unknown: boolean;
  files: number;
  entries: (GitConfigEntry & { maybe: boolean })[];
}

/**
 * Read one git config file into `acc`, and the files it includes (`include.path`, and `includeIf.<condition>.path`
 * with every condition read as true: fail closed), as git reads them: a relative include path from the including
 * file's folder, `~/` from the user's home. A file that does not exist is skipped, as git skips it.
 */
function readGitConfigFile(file: string, userHome: string | null, depth: number, acc: GitConfigAcc, maybe = false): void {
  if (depth > GIT_INCLUDE_DEPTH_MAX || acc.files >= GIT_CONFIG_FILES_MAX) {
    acc.unknown = true;
    return;
  }
  acc.files++;
  let text: string;
  try {
    const st = fs.statSync(file, { throwIfNoEntry: false });
    if (!st) return;
    if (!st.isFile() || st.size > GIT_CONFIG_MAX_BYTES) {
      acc.unknown = true;
      return;
    }
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code;
    if (code !== "ENOENT" && code !== "ENOTDIR") acc.unknown = true;
    return;
  }
  const { entries, bad } = parseGitConfig(text);
  if (bad) acc.unknown = true;
  const add = (list: string[], v: string | null, max: number): void => {
    if (v === null) acc.unknown = true;
    else if (list.length >= max) acc.unknown = true;
    else list.push(v);
  };
  for (const e of entries) {
    if (acc.entries.length < GIT_CONFIG_ENTRIES_MAX) acc.entries.push({ ...e, maybe });
    else acc.unknown = true;
    if (e.key === "path" && (e.section === "include" || (e.section === "includeif" && e.sub !== null))) {
      const p = e.value;
      let to: string | null = null;
      if (p && (p === "~" || p.startsWith("~/"))) to = userHome ? path.join(userHome, p.slice(1)) : null;
      else if (p && !p.startsWith("~") && !p.startsWith("%(")) to = path.isAbsolute(p) ? p : path.resolve(path.dirname(file), p);
      if (to === null) acc.unknown = true;
      else readGitConfigFile(to, userHome, depth + 1, acc, maybe || e.section === "includeif");
    } else if (e.section === "remote" && e.sub !== null && (e.key === "url" || e.key === "pushurl")) {
      if (!acc.remotes.has(e.sub) && acc.remotes.size >= GIT_CONFIG_ITEMS_MAX) acc.unknown = true;
      else {
        const list = acc.remotes.get(e.sub) ?? [];
        acc.remotes.set(e.sub, list);
        add(list, e.value, REMOTE_URLS_MAX);
      }
    } else if (e.section === "remote" && e.sub === null && e.key === "pushdefault") {
      add(acc.pushDefault, e.value, GIT_CONFIG_ITEMS_MAX);
    } else if (e.section === "branch" && e.sub !== null && (e.key === "pushremote" || e.key === "remote")) {
      if (!acc.branches.has(e.sub) && acc.branches.size >= GIT_CONFIG_ITEMS_MAX) acc.unknown = true;
      else {
        const b = acc.branches.get(e.sub) ?? { pushRemote: [], remote: [] };
        acc.branches.set(e.sub, b);
        add(e.key === "pushremote" ? b.pushRemote : b.remote, e.value, GIT_CONFIG_ITEMS_MAX);
      }
    } else if (e.section === "url" && e.sub !== null && (e.key === "insteadof" || e.key === "pushinsteadof")) {
      if (e.value === null || acc.rewrites.length >= GIT_CONFIG_ITEMS_MAX) acc.unknown = true;
      else acc.rewrites.push({ base: e.sub, prefix: e.value });
    }
  }
}

/**
 * The remote settings of every config file git reads for a repository (`git`: its common dir and git dir; null for a
 * folder in none, where only the system and global files apply): the system files (SYSTEM_GIT_CONFIGS), the user's
 * ~/.gitconfig, $XDG_CONFIG_HOME/git/config and ~/.config/git/config, the repository's config and config.worktree, each
 * with its include files (F1-17). Files only, no subprocess.
 */
export function gitRemoteConfig(git: { readonly common: string; readonly gitDir: string } | null, userHome: string | null): GitRemoteConfig {
  const acc: GitConfigAcc = { remotes: new Map(), rewrites: [], branches: new Map(), pushDefault: [], unknown: false, files: 0, entries: [] };
  const files: string[] = [...SYSTEM_GIT_CONFIGS];
  const xdg = process.env.XDG_CONFIG_HOME;
  // In git's order: a later file wins where only one value counts (branch.<b>.remote).
  if (userHome) files.push(path.join(userHome, ".config", "git", "config"));
  if (xdg && path.isAbsolute(xdg)) files.push(path.join(xdg, "git", "config"));
  if (userHome) files.push(path.join(userHome, ".gitconfig"));
  if (git) files.push(path.join(git.common, "config"), path.join(git.gitDir, "config.worktree"), path.join(git.common, "config.worktree"));
  for (const f of [...new Set(files)]) readGitConfigFile(f, userHome, 0, acc);
  return acc;
}

/**
 * The comparable forms of a remote URL (D49): normalizeRemoteUrl in lower case (ssh, https and scp-like spellings of one
 * host and path, with or without `.git` or a trailing slash, are one form), as written and after each insteadOf rewrite
 * whose prefix it starts with (all of them, not only the longest: fail closed). A local path or file URL that is
 * absolute is the form `path:<folder>`. Empty when the word is none of these.
 */
function remoteForms(url: string, rewrites: GitRemoteConfig["rewrites"]): string[] {
  const out = new Set<string>();
  const add = (u: string): void => {
    const n = normalizeRemoteUrl(u);
    if (n) out.add(n.toLowerCase());
    else {
      const p = u.replace(/^file:\/\//i, "");
      if (path.isAbsolute(p) && !/[$`]/.test(p)) out.add(`path:${path.resolve(p)}`);
    }
  };
  add(url);
  for (const r of rewrites) if (r.prefix && url.startsWith(r.prefix)) add(r.base + url.slice(r.prefix.length));
  return [...out];
}

/**
 * The comparable forms (remoteForms) of all remotes of the repository whose git common dir is `commonDir`: its
 * url and pushurl values with the URL rewrites, from every config file git reads for it (gitRemoteConfig, F1-17). No
 * subprocess.
 */
export function lockedRemoteKeys(commonDir: string | null, userHome: string | null): string[] {
  if (!commonDir) return [];
  const cfg = gitRemoteConfig({ common: commonDir, gitDir: commonDir }, userHome);
  const urls = [...cfg.remotes.values()].flat();
  if (!urls.length) return [];
  const keys = new Set<string>();
  for (const url of urls) {
    for (const form of remoteForms(url.split(/[?#]/, 1)[0], cfg.rewrites)) {
      keys.add(form);
      // An oversized set cannot be represented safely by silently dropping destinations.
      if (keys.size > REMOTE_KEYS_MAX) return [ALL_REMOTES];
    }
  }
  return [...keys];
}

const ALL_REMOTES = "*";

/** Keep the lock's original destinations even when a remote is renamed, removed or repointed. */
export function protectedRemoteKeys(row: Pick<ModeRow, "target_id" | "remote_keys_json">, home: string | null): string[] {
  const current = lockedRemoteKeys(row.target_id, home);
  if (row.remote_keys_json == null) return current;
  try {
    const recorded: unknown = JSON.parse(row.remote_keys_json);
    if (Array.isArray(recorded) && recorded.every(k => typeof k === "string")) return [...new Set([...recorded, ...current])];
  } catch {
    // An unreadable snapshot cannot establish that a destination is unrelated.
  }
  return [ALL_REMOTES];
}

/** Where a push or a pull request call may reach (remoteReach). */
export interface RemoteReach {
  /** Comparable remote forms (remoteForms) it may push to or open a pull request against. */
  readonly keys: readonly string[];
  /** `owner/repo` names a gh call gives without a host, in lower case: matched against the end of a form. */
  readonly names: readonly string[];
  /** Local folders it may push to (a path remote), absolute. */
  readonly paths: readonly string[];
  /** True when Align cannot tell where it reaches: a variable, a git setting made in the call, a folder it cannot follow. */
  readonly unknown: boolean;
}

/**
 * Whether `dir` is itself a git directory, as git tests a folder while it looks for its repository: a HEAD file, an
 * objects folder and a refs folder (a bare repository, or a `cp -R repo/.git x.git` copy, F1-7), or a linked worktree's
 * git directory with a commondir file.
 */
function isGitDirectory(dir: string): boolean {
  try {
    if (!fs.statSync(path.join(dir, "HEAD")).isFile()) return false;
    if (fs.existsSync(path.join(dir, "commondir"))) return true;
    return fs.statSync(path.join(dir, "objects")).isDirectory() && fs.statSync(path.join(dir, "refs")).isDirectory();
  } catch {
    return false;
  }
}

/**
 * The git common dir (canonical) and git dir a git command run in `folder` uses (remoteReach): walking up from the
 * folder, at each level a `.git` in it (gitCommonDirFor), else the folder itself when it is a git directory
 * (isGitDirectory, F1-7), as git looks. Null when neither is found. Reads files only.
 */
export function remoteGitDir(folder: string): { common: string; gitDir: string } | null {
  try {
    for (let dir = path.resolve(folder), n = 0; n < 256; n++) {
      if (fs.existsSync(path.join(dir, ".git"))) {
        const common = gitCommonDirFor(dir);
        return common === null ? null : { common, gitDir: gitDirFor(dir) ?? common };
      }
      if (isGitDirectory(dir)) {
        let common = dir;
        try {
          const rel = fs.readFileSync(path.join(dir, "commondir"), "utf8").trim();
          if (rel) common = path.resolve(dir, rel);
        } catch {
          /* not a linked worktree's git directory */
        }
        return { common: fs.realpathSync.native(common), gitDir: dir };
      }
      const parent = path.dirname(dir);
      if (parent === dir) return null;
      dir = parent;
    }
  } catch {
    return null;
  }
  return null;
}

/** gh operations that name no repository's remote: a gist, a new repository, a call to the web API (D49 Known limits). */
const GH_NOT_REMOTE = /^(?:gist_create|repo_create|api_.*)$/;
/** gh repo subcommands whose first operand is the repository they change (`gh repo delete OWNER/REPO`, F1-65). */
const GH_REPO_OPERAND: ReadonlySet<string> = new Set(["edit", "delete", "archive", "unarchive", "sync"]);
/**
 * Options of those subcommands (and of gh pr and gh issue writes) that take the next word as their value, so the value
 * is not read as the repository operand: gh repo edit's text and branch options, gh repo sync's --branch and --source,
 * and the common text options of gh pr and gh issue.
 */
const GH_OPERAND_VALUES: ReadonlySet<string> = new Set(("-d --description -h --homepage --default-branch --add-topic --remove-topic --visibility " +
  "-b --branch -s --source -t --title --body -F --body-file -c --comment -m --message -l --label -a --assignee -B --base -H --head " +
  "--subject --match-head-commit --author-email --milestone -p --project -r --reviewer").split(" "));
/** Environment a git or gh call may set to read another config, repository or account: its remotes are not read. */
const REMOTE_ENV_MOVES = /^(?:GIT_DIR|GIT_COMMON_DIR|GIT_CONFIG\w*|HOME|XDG_CONFIG_HOME)=/;
/**
 * git's global options that take the next word as their value (GIT_OPTS_WITH_ARG and the newer ones): skipped when
 * remoteReach finds the subcommand, so a `-c` after `--work-tree .` is still read as before it (F1-18).
 */
const GIT_REACH_VALUES: ReadonlySet<string> = new Set([...GIT_OPTS_WITH_ARG, "--attr-source", "--list-cmds"]);

/**
 * Where an outbound call reaches when it pushes to or opens a pull request against a git remote (D49), or null when it
 * is no such call. A git push (`git push`, `git send-pack`, `git subtree push`, `git lfs push`, a git alias or program
 * Align does not read) reaches the remote it names: a remote of the folder it runs in (its url and pushurl values from
 * every config file git reads there, gitRemoteConfig, F1-17), else a URL or a local path. With none named, git push
 * reaches the remote any branch of the folder pushes to (branch.<b>.pushRemote, remote.pushDefault, branch.<b>.remote,
 * else origin, F1-63): every branch, not only the one checked out now, since the call may switch branches first; an
 * alias or program reaches every remote of the folder. A gh call (gh pr create and the other repository commands)
 * reaches the repository -R, --repo or GH_REPO names, else every remote of its folder (gh picks one of them). The
 * environment read is the call's own and what the line exported before it (OutboundCall.reach_env, F1-18). The
 * folder is the call's (args.cwd, after `cd` and `git -C`); its repository is found as git finds it, a folder that is
 * itself a git directory included (remoteGitDir, F1-7). What Align cannot place is unknown (F1-7): a remote whose URL
 * is no URL, scp form or absolute path Align reads, a remote word that is none of these, no remote of the folder and no
 * folder that exists, a folder that does not exist yet, and a config it could not read in full. Files only, no
 * subprocess.
 */
export function remoteReach(c: OutboundCall, userHome: string | null): RemoteReach | null {
  if (!c || typeof c !== "object") return null;
  const gh = c.tool === "gh" && c.source === "shell";
  const push = c.class === "public_push" && (c.source === "shell" || c.source === "git")
    && (c.operation === "git_push" || c.operation === "git_subtree_push" || c.operation === "git_lfs_push" || c.operation === "git_alias_or_program");
  if (!gh && !push) return null;
  if (gh && GH_NOT_REMOTE.test(c.operation)) return null;
  const a = c.args && typeof c.args === "object" && !Array.isArray(c.args) ? (c.args as Record<string, unknown>) : {};
  const argv = Array.isArray(a.argv) ? a.argv.filter((w): w is string => typeof w === "string") : [];
  // What the line exported, then the command's own assignments (which win when read last, as GH_REPO is).
  const env = [...(Array.isArray(c.reach_env) ? c.reach_env : []), ...(Array.isArray(a.env) ? a.env : [])].filter((w): w is string => typeof w === "string");
  const folder = typeof a.cwd === "string" && path.isAbsolute(a.cwd) ? a.cwd : null;
  const unknown: RemoteReach = { keys: [], names: [], paths: [], unknown: true };
  // A git -c or --config-env before the subcommand, or a moved config, repository or home: remotes are not read.
  let sub = -1;
  for (let i = 1; i < argv.length; i++) {
    if (!argv[i].startsWith("-")) {
      sub = i;
      break;
    }
    if (GIT_REACH_VALUES.has(argv[i])) i++;
  }
  const lead = sub < 0 ? argv : argv.slice(0, sub);
  if (env.some((e) => REMOTE_ENV_MOVES.test(e)) || (!gh && lead.some((w) => w === "-c" || w.startsWith("--config-env") || /^-c./.test(w)))) return unknown;
  const git = folder ? remoteGitDir(folder) : null;
  const cfg = gitRemoteConfig(git, userHome);
  if (cfg.unknown) return unknown;
  const rewrites = cfg.rewrites;
  // The forms of a remote's URLs, or null when one of them is no URL, scp form or absolute path Align reads (`zz:`): the
  // call may reach anywhere (F1-7).
  const formsOf = (urls: readonly string[]): string[] | null => {
    const out: string[] = [];
    for (const u of urls) {
      const f = remoteForms(u, rewrites);
      if (!f.length) return null;
      out.push(...f);
    }
    return [...new Set(out)];
  };
  // A folder that does not exist yet (made earlier in the call: `git clone URL y && cd y && git push`): its remotes are
  // not on disk to read.
  const unborn = (): boolean => folder === null || (git === null && !fs.existsSync(folder));
  const allRemotes = (): RemoteReach => {
    if (unborn()) return unknown;
    const keys = formsOf([...cfg.remotes.values()].flat());
    return keys === null ? unknown : { keys, names: [], paths: [], unknown: false };
  };
  if (gh) {
    let repo: string | null = null;
    // The words that are not options, in order (group, subcommand, operands); a word after `--` is one.
    const words: string[] = [];
    for (let i = 1; i < argv.length; i++) {
      const w = argv[i];
      if (w === "--") {
        words.push(...argv.slice(i + 1));
        break;
      }
      if ((w === "-R" || w === "--repo") && i + 1 < argv.length) repo = argv[++i];
      else if (w.startsWith("--repo=")) repo = w.slice("--repo=".length);
      else if (/^-R./.test(w)) repo = w.slice(2);
      else if (GH_OPERAND_VALUES.has(w)) i++;
      else if (!w.startsWith("-") || w === "-") words.push(w);
    }
    repo ??= /^GH_REPO=(.*)$/s.exec([...env].reverse().find((e) => e.startsWith("GH_REPO=")) ?? "")?.[1] || null;
    // The repository a command names as its operand (F1-65): `gh repo edit|delete|archive|unarchive|sync OWNER/REPO`
    // (or HOST/OWNER/REPO, or its URL), and the repository of a pull request or issue URL (`gh pr merge
    // https://HOST/OWNER/REPO/pull/7`). It acts there, not on the folder's remotes.
    const [group, sub, operand] = words;
    const named: string[] = [];
    if (group === "repo" && GH_REPO_OPERAND.has(sub ?? "") && operand !== undefined) named.push(operand);
    if (group === "pr" || group === "issue") {
      for (const w of words.slice(2)) {
        const m = /^(https?:\/\/[^/\s]+\/[^/\s]+\/[^/\s]+)\/(?:pull|pulls|issues)\/\d+/i.exec(w);
        if (m) named.push(m[1]);
      }
    }
    if (repo !== null) named.push(repo);
    if (!named.length) return allRemotes();
    const out = { keys: new Set<string>(), names: new Set<string>() };
    for (const r of named) {
      if (/[$`]/.test(r)) return unknown;
      if (r.includes("://") || r.includes("@")) {
        for (const k of remoteForms(r, rewrites)) out.keys.add(k);
        continue;
      }
      const parts = r.replace(/\.git$/i, "").split("/").filter(Boolean);
      if (parts.length === 2) out.names.add(parts.join("/").toLowerCase());
      else out.keys.add(parts.join("/").toLowerCase());
    }
    return { keys: [...out.keys], names: [...out.names], paths: [], unknown: false };
  }
  // Where one remote word reaches: a remote of the folder, else a URL or an absolute path, else a relative path from the
  // folder the push runs in. A word that is none of these (`zz:`, `origin` where no such remote is set) is not placed
  // (F1-7). `implicit`: git's own default `origin` for a push with no remote set anywhere, which git refuses to push to
  // when no such remote exists (it reaches nothing).
  const reachOf = (word: string, implicit: boolean): RemoteReach => {
    if (/[$`]/.test(word)) return unknown;
    const named = cfg.remotes.get(word);
    if (named) {
      const keys = formsOf(named);
      return keys === null ? unknown : { keys, names: [], paths: [], unknown: false };
    }
    if (implicit) return { keys: [], names: [], paths: [], unknown: false };
    const keys = remoteForms(word, rewrites);
    if (keys.length) return { keys, names: [], paths: [], unknown: false };
    if (folder === null) return unknown;
    const local = path.resolve(folder, word.replace(/^file:\/\//i, ""));
    if (!fs.existsSync(local)) return unknown;
    return { keys: [], names: [], paths: [local], unknown: false };
  };
  if (c.operation === "git_alias_or_program") return allRemotes();
  if (c.remote) return reachOf(c.remote, false);
  // No remote named (F1-63): the remote each branch pushes to, in git's order (branch.<b>.pushRemote, then
  // remote.pushDefault, then branch.<b>.remote, then origin), over every branch the config names and a branch it does
  // not (one made in the call): the call may switch branches before it pushes.
  if (unborn()) return unknown;
  const targets = new Map<string, boolean>();
  if (cfg.pushDefault.length) for (const d of cfg.pushDefault) targets.set(d, false);
  else targets.set("origin", true);
  for (const b of cfg.branches.values()) for (const r of b.pushRemote.length ? b.pushRemote : cfg.pushDefault.length ? [] : b.remote) if (r) targets.set(r, false);
  const out = { keys: new Set<string>(), paths: new Set<string>() };
  for (const [name, implicit] of targets) {
    const r = reachOf(name, implicit);
    if (r.unknown) return unknown;
    for (const k of r.keys) out.keys.add(k);
    for (const p of r.paths) out.paths.add(p);
  }
  return { keys: [...out.keys], names: [], paths: [...out.paths], unknown: false };
}

/**
 * The git common dir of the repository a push to the local path `p` writes, as git's receive side looks for it (the
 * folder, else `<p>.git`), or null.
 */
function pushedRepoCommon(p: string): string | null {
  const at = fs.existsSync(p) ? p : fs.existsSync(`${p}.git`) ? `${p}.git` : null;
  return at === null ? null : (remoteGitDir(at)?.common ?? null);
}

/**
 * Whether a reach (remoteReach) meets the origin of a locked repository: one of its forms (lockedRemoteKeys), an
 * `owner/repo` name at the end of one, or a local path (a relative one, or an absolute path or file URL read as
 * `path:<folder>`, F1-20) in that repository (its git common dir) or named as its origin.
 */
export function reachesRemote(reach: RemoteReach, locked: { readonly keys: readonly string[]; readonly common_dir: string | null }): boolean {
  if (locked.keys.includes(ALL_REMOTES)) return true;
  if (reach.keys.some((k) => locked.keys.includes(k))) return true;
  if (reach.names.some((n) => locked.keys.some((k) => !k.startsWith("path:") && k.endsWith(`/${n}`)))) return true;
  for (const p of [...reach.paths, ...reach.keys.filter((k) => k.startsWith("path:")).map((k) => k.slice("path:".length))]) {
    if (locked.keys.includes(`path:${path.resolve(p)}`)) return true;
    const c = pushedRepoCommon(p);
    if (c !== null && locked.common_dir !== null && c === locked.common_dir) return true;
  }
  return false;
}

/** The capability an outbound call needs by its class (capabilitiesOf). */
export function outboundCapability(c: OutboundCall): Capability {
  return c.class === "public_push" ? "push" : c.class === "draft" ? "draft" : "send";
}

/** Told when a call pushes or opens a pull request where Align cannot read, while a design or drafting lock is set on a repository (D49). */
export const REMOTE_UNKNOWN_TEXT =
  "Align: a design or drafting lock is set on a repository, and Align cannot tell which remote this call pushes to or opens a pull request against (a variable, a git setting made in the call, or a folder Align cannot follow), so it was not run. Name the remote or repository plainly.";
