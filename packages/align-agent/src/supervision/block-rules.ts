// Where this computer's block rules could apply, in a form a hook can read without the Align service. The service keeps
// the record while guardrails are on, and removes it when they are off (engine/block-record.ts). A hook uses it for one
// thing: when the service gives no usable answer about a tool call, a call that a block rule could cover is not run.
// Node built-ins only, and with no record a hook takes one look at one path.
import fs from "node:fs";
import path from "node:path";
import { resolveRepo, workstreamId } from "./workstream.ts";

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

/** Every folder a harness's hook input names for the call. */
export function inputFolders(input: unknown): string[] {
  if (!input || typeof input !== "object") return [];
  return FOLDER_KEYS.flatMap((k) => (input as Record<string, unknown>)[k]).filter((v): v is string => typeof v === "string" && v.length > 0);
}

/** Could a block rule cover a tool call of this session in any of these folders? What is not known counts as yes. */
export function blockRuleMayApply(home: string, sessionId: string | null | undefined, folders: readonly string[]): boolean {
  const record = readRecord(home);
  if (!record) return false;
  if (record === "unknown") return true;
  const scoped = record.workstreams.length + record.repos.length > 0;
  if (!scoped && !record.sessions.length) return false;
  if (!sessionId || record.sessions.includes(sessionId)) return true;
  if (!scoped) return false;
  if (!folders.length) return true;
  return folders.some((folder) => folderNamed(record, folder));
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
