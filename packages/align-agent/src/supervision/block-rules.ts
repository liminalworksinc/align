// Where this computer's block rules could apply, in a form a hook can read without the Align service. The service keeps
// the record while guardrails are on, and removes it when they are off (engine/block-record.ts). A hook uses it for one
// thing: when the service gives no usable answer about a tool call, a call that a block rule could cover is not run.
// Node built-ins only, and with no record a hook takes one look at one path.
import fs from "node:fs";
import path from "node:path";
import { readableCommand } from "../adapters/shared/hook-wire.ts";
import { commandText, normalizeTool } from "./engine/normalize.ts";
import { shellPlaces } from "./engine/shell-actions.ts";
import { gitDirFor, resolveRepo, workstreamId } from "./workstream.ts";

export interface BlockRecord {
  schema: 1;
  /** Sessions named by a rule, and recent sessions in a workstream or repository named by one. */
  sessions: string[];
  workstreams: string[];
  repos: string[];
}

const MAX_RECORD = 4 * 1024 * 1024;
/** Left over inside a hook's deadline for writing its answer. */
const MARGIN_MS = 60;

export const blockRecordFile = (home: string): string => path.join(home, "block-rules.json");

/** How long a hook may wait for the service when a block rule could apply, `elapsed` ms into a `deadline` ms run. */
export const blockRuleWaitMs = (deadline: number, elapsed: number): number => Math.max(1, Math.floor(deadline - MARGIN_MS - elapsed));

const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");

/** The record; null when guardrails are off here; "unknown" when there is one that cannot be read. */
function readRecord(home: string): BlockRecord | "unknown" | null {
  try {
    const file = blockRecordFile(home);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return null;
    if (!stat.isFile() || stat.size > MAX_RECORD) return "unknown";
    const r = JSON.parse(fs.readFileSync(file, "utf8")) as BlockRecord | null;
    return r?.schema === 1 && strings(r.sessions) && strings(r.workstreams) && strings(r.repos) ? r : "unknown";
  } catch {
    return "unknown";
  }
}

const FOLDER_KEYS = ["cwd", "workspace_root", "workspaceRoot", "directory", "workspace", "workspace_paths", "workspacePaths", "workspace_roots", "workspaceRoots"];

const TOOL_NAME_KEYS = ["tool_name", "toolName", "tool", "name"];
const TOOL_INPUT_KEYS = ["tool_input", "toolInput", "args", "input", "tool_args", "toolArgs", "arguments"];
/** Marks a place the call acts on, as opposed to a folder its session is in. Only repository rules follow a call there. */
const ACTS_ON = "\0";
const MAX_PLACES = 500;
/** A longer command is not read in a hook, which has 300 ms for everything. It may act anywhere. */
const MAX_COMMAND = 128 * 1024;

/** Every folder a harness's hook input names for the call, and the places the call itself acts on. */
export function inputFolders(input: unknown): string[] {
  if (!input || typeof input !== "object") return [];
  const body = input as Record<string, unknown>;
  const folders = FOLDER_KEYS.flatMap((k) => body[k]).filter((v): v is string => typeof v === "string" && v.length > 0);
  const nested = body.toolCall ?? body.tool_call;
  const call = nested && typeof nested === "object" ? (nested as Record<string, unknown>) : body;
  const name = TOOL_NAME_KEYS.map((k) => call[k]).find((v) => typeof v === "string") as string | undefined;
  // Cursor's shell event carries the command itself and no tool name.
  if (!name && typeof body.command === "string") return [...folders, ...callPlaces("Shell", { command: body.command }, folders[0])];
  return [...folders, ...callPlaces(name, TOOL_INPUT_KEYS.map((k) => call[k]).find((v) => v != null), folders[0])];
}

/** The folder a tool call runs in: the one its own input names (`workdir`, `cwd`), else the session's. */
export function callFolder(input: unknown, cwd: string | null | undefined): string | null {
  const own = input && typeof input === "object" ? ((input as Record<string, unknown>).workdir ?? (input as Record<string, unknown>).cwd) : null;
  return typeof own === "string" && own ? path.resolve(cwd ?? "/", own) : (cwd ?? null);
}

/** The places a tool call acts on, for blockRuleMayApply: a file it names, `cd <dir>`, `git -C <dir>`, a path in a command. */
export function callPlaces(tool: string | null | undefined, input: unknown, cwd: string | null | undefined): string[] {
  if (!tool || input == null) return [];
  try {
    const text = typeof input === "string" ? input : commandText(input as Record<string, unknown>);
    if (text && text.length > MAX_COMMAND) return [ACTS_ON];
    const items = normalizeTool(tool, input, cwd, { expandCodeMode: true }).items;
    const dir = callFolder(input, cwd);
    return [...new Set(items.flatMap((it) => itemPlaces(it.kind, it.target && readableCommand(tool, it.target), dir) ?? [""]))].map((p) => ACTS_ON + p);
  } catch {
    return [ACTS_ON]; // somewhere
  }
}

/** The files and folders one action of a tool call touches, as absolute paths. Null when they cannot all be told. */
function itemPlaces(kind: string, target: string | null | undefined, cwd: string | null): string[] | null {
  if (!target) return [];
  if (kind === "file_edit" || kind === "file_read") return path.isAbsolute(target) ? [target] : [];
  if (kind !== "shell" && kind !== "git") return [];
  const { places, complete } = shellPlaces(target, cwd);
  return complete && places.length <= MAX_PLACES ? places : null;
}

/** The git checkout a folder or file is in, read from disk without running git. */
export interface GitPlace {
  root: string;
  gitDir: string;
  /** The folder all worktrees of one repository share. */
  common: string;
  /** A linked worktree (`git worktree add`), not the main checkout. */
  linked: boolean;
}

export function gitPlace(at: string): GitPlace | null {
  for (let dir = path.resolve(at); ; dir = path.dirname(dir)) {
    const gitDir = gitDirFor(dir);
    if (gitDir) return gitPlaceOf(dir, gitDir);
    if (dir === path.dirname(dir)) return null;
  }
}

/** The same for a git directory named outright (`git --git-dir`). */
export function gitPlaceOf(root: string, gitDir: string): GitPlace {
  let common = gitDir;
  try {
    common = path.resolve(gitDir, fs.readFileSync(path.join(gitDir, "commondir"), "utf8").trim());
  } catch {
    /* not a linked worktree */
  }
  return { root: realPath(root), gitDir, common: realPath(common), linked: common !== gitDir };
}

/** The path with symbolic links followed, as far as it exists. */
export function realPath(p: string): string {
  try {
    return fs.realpathSync.native(p);
  } catch {
    const up = path.dirname(p);
    return up === p ? p : path.join(realPath(up), path.basename(p));
  }
}

/** The repository a rule names: every worktree of it is covered. A rule on a linked worktree covers that one alone. */
export interface RuledRepo {
  root: string;
  common: string | null;
}
export function ruledRepo(target: string): RuledRepo {
  const root = realPath(target);
  try {
    const gitDir = gitDirFor(target);
    if (gitDir) {
      const place = gitPlaceOf(target, gitDir);
      return { root, common: place.linked ? null : place.common };
    }
  } catch {
    /* a .git file that cannot be read: the folder itself is still covered */
  }
  return { root, common: root }; // a bare repository, or a folder that is gone
}
export const ruledRepoCovers = (rule: RuledRepo, place: GitPlace | null): boolean => !!place && (place.root === rule.root || place.common === rule.common);

/**
 * Could a block rule cover a tool call of this session in any of these folders? What is not known counts as yes. Finding
 * the folders reads the command, and the scripts it runs, so a function is asked for them only when a rule needs them.
 */
export function blockRuleMayApply(home: string, sessionId: string | null | undefined, given: readonly string[] | (() => readonly string[])): boolean {
  const record = readRecord(home);
  if (!record) return false;
  if (record === "unknown") return true;
  const scoped = record.workstreams.length + record.repos.length > 0;
  if (!scoped && !record.sessions.length) return false;
  if (!sessionId || record.sessions.includes(sessionId)) return true;
  if (!scoped) return false;
  const folders = typeof given === "function" ? given() : given;
  if (!folders.some((f) => !f.startsWith(ACTS_ON))) return true;
  if (folders.some((f) => !f.startsWith(ACTS_ON) && folderNamed(record, f))) return true;
  return record.repos.length > 0 && placeNamed(record, folders);
}

/** Is any folder or place in a repository a rule names, or in a linked worktree of one? */
function placeNamed(record: BlockRecord, folders: readonly string[]): boolean {
  try {
    if (folders.includes(ACTS_ON)) return true;
    const rules = record.repos.map(ruledRepo);
    return folders.some((f) => {
      const place = gitPlace(f.replace(ACTS_ON, ""));
      return !!place && rules.some((rule) => ruledRepoCovers(rule, place));
    });
  } catch {
    return true;
  }
}

function folderNamed(record: BlockRecord, cwd: string): boolean {
  try {
    const repo = resolveRepo(cwd);
    if (repo.repo_root) return record.repos.includes(repo.repo_root) || record.workstreams.includes(repo.workstream_id);
    // Outside git the service keeps a session in the folder it started in, which may be any folder above this one.
    for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
      if (record.workstreams.includes(workstreamId(null, null, dir))) return true;
      if (dir === path.dirname(dir)) return false;
    }
  } catch {
    return true;
  }
}

/** What the agent reads when a call was not run because its block rules could not be checked. */
export const UNCHECKED_BLOCK_RULE =
  "Align: a block rule may cover this action, and Align could not check it because its local service gave no usable answer. " +
  "This action was not run. That does not mean a rule was broken. Try again in a moment; if it keeps happening, ask the person " +
  "at this computer to run `align supervise doctor`. If the service cannot be repaired, they can stop it and run " +
  "`align supervise uninstall`, which turns block rules off here and keeps Align's history.";

/** The same on a Node too old for Align to check anything; `why` names the version and `fix` what to do. */
export const uncheckedOnOldNode = (why: string, fix: string): string =>
  `Align: a block rule may cover this action, and Align could not check it. ${why}. This action was not run. ` +
  `That does not mean a rule was broken. Ask the person at this computer to fix it: ${fix}`;
