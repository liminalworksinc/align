// Whether wording like the target rule is already in the instruction files that apply to the sessions it was stated
// in. Read in place; only the counts are used. Checked: the global Claude Code CLAUDE.md and the global Codex
// AGENTS.md; then, for each folder one of those sessions ran in, CLAUDE.md and AGENTS.md in that folder and in every
// folder above it up to one level above the project root, plus CLAUDE.local.md and .claude/CLAUDE.md at the project
// root. Instruction files in folders below the one a session ran in are not checked. The project root is found by
// walking up to a `.git` entry: no git process is started.
//
// Limits, each counted and reported rather than hidden:
// - only the session's own working folder is used, never a folder named inside the agent's commands;
// - a working folder whose real location is on a mounted volume is not looked in. Finding the real location reads
//   link targets along the path, so this keeps instruction files on a mount from being read; it is not a promise
//   that a mount is never touched;
// - a project's instruction file that is a link is read only when it leads to a regular file inside the folder it
//   was found in (AGENTS.md pointing at CLAUDE.md beside it); a link that leads anywhere else is left unread. The two
//   global files are the person's own configuration and are often links into a dotfiles folder, so they may lead to
//   any regular file that is not on a mounted volume;
// - a session run in a worktree under `.claude/worktrees/` or `.worktrees/` also checks the repository it belongs to;
// - anything that is not a regular file, or is over MAX_FILE_BYTES, is left unread.

import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { standingMentions, type Standing, type Target } from "./target.ts";
import type { Session } from "./read.ts";

const MOUNTED = /^\/(?:Volumes|net|Network|mnt|media|run\/user|run\/media)\//;
export const MAX_FOLDERS = 50;
export const MAX_FILE_BYTES = 1024 * 1024;

const mounted = (p: string) => MOUNTED.test(p + "/");
const absent = (e: unknown) => ["ENOENT", "ENOTDIR"].includes((e as NodeJS.ErrnoException)?.code ?? "");
/** The real location of a path. When it does not exist (a deleted project), the real location of the nearest folder
 *  above it that does, with the rest appended, so files in the folders above are still found where they really are. */
function real(p: string): string {
  let dir = p;
  const rest: string[] = [];
  for (let i = 0; i < 64; i++) {
    try { return join(realpathSync(dir), ...rest); } catch { /* try the folder above */ }
    const up = dirname(dir);
    if (up === dir) break;
    rest.unshift(dir.slice(up.length).replace(/^[\\/]+/, ""));
    dir = up;
  }
  return p;
}
/** The repository a worktree folder belongs to, or null when the folder is not inside a worktree. */
const worktreeOwner = (p: string) => { const m = p.match(/^(.*?)\/\.(?:claude\/)?worktrees\/[^/]+/); return m ? m[1] : null; };

/** The session working folders the check may look in, and how many were left out: not absolute, on a mounted volume
 *  (which may be a network share), or beyond the limit. Pure: it touches no file. */
export function localFolders(sessions: Pick<Session, "cwd">[]): { folders: string[]; skipped: number } {
  const folders = new Set<string>();
  const left = new Set<string>();
  for (const s of sessions) {
    if (!s.cwd) continue;
    const cwd = isAbsolute(s.cwd) ? resolve(s.cwd) : null;
    if (!cwd || mounted(cwd)) left.add(s.cwd);
    else if (folders.has(cwd)) continue;
    else if (folders.size >= MAX_FOLDERS) left.add(cwd);
    else folders.add(cwd);
  }
  return { folders: [...folders], skipped: left.size };
}

/** A candidate instruction file, and the folder a link from it is allowed to stay inside (null: anywhere local). */
interface Candidate { path: string; within: string | null }

/** The instruction files that apply to a session run in `cwd` (a real, local path). */
function filesFor(cwd: string): Candidate[] {
  const chain: string[] = [];
  let dir = cwd, root: string | null = null;
  for (let i = 0; i < 16; i++) {
    chain.push(dir);
    if (existsSync(join(dir, ".git"))) { root = dir; break; }
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  // No `.git` above: keep to the working folder itself. With one: everything from the working folder up to the root,
  // and the folder above the root, where a workspace-level file lives.
  const dirs = root ? [...chain, dirname(root)] : [cwd];
  const out: Candidate[] = dirs.flatMap((d) => [{ path: join(d, "CLAUDE.md"), within: d }, { path: join(d, "AGENTS.md"), within: d }]);
  const top = root ?? cwd;
  out.push({ path: join(top, "CLAUDE.local.md"), within: top }, { path: join(top, ".claude", "CLAUDE.md"), within: top });
  return out;
}

type Read = { text: string } | "absent" | "unreadable" | "not_read";

/** Read one candidate under the limits above. */
function readInstructionFile(c: Candidate): Read {
  try {
    const link = lstatSync(c.path);
    let target = c.path;
    if (link.isSymbolicLink()) {
      target = realpathSync(c.path);
      if (mounted(target) || (c.within !== null && !target.startsWith(c.within.endsWith(sep) ? c.within : c.within + sep))) return "not_read";
    } else if (realpathSync(c.path) !== c.path) {
      return "not_read"; // reached through a linked folder (for example a linked .claude)
    }
    const st = link.isSymbolicLink() ? statSync(target) : link;
    if (st.isDirectory()) return "unreadable"; // a folder with an instruction file's name: said, as before
    if (!st.isFile() || st.size > MAX_FILE_BYTES) return "not_read";
    return { text: readFileSync(target, "utf8") };
  } catch (e) {
    // Absent is the normal case; anything else (permission denied, a broken link) is said, not hidden.
    return absent(e) ? "absent" : "unreadable";
  }
}

export function standingFor(target: Target, sessions: Session[], dirs: { claudeDir: string; codexHome: string }): Standing {
  // Only the sessions the rule was stated in: wording in an unrelated project's files says nothing about these.
  const stated = new Set(target.sessionIds);
  const { folders, skipped } = localFolders(sessions.filter((s) => stated.has(s.id)));
  let foldersSkipped = skipped;
  const files = new Map<string, Candidate>();
  for (const base of [dirs.claudeDir, dirs.codexHome]) {
    const dir = real(base);
    const name = base === dirs.claudeDir ? "CLAUDE.md" : "AGENTS.md";
    files.set(join(dir, name), { path: join(dir, name), within: null });
  }
  for (const f of folders) {
    const dir = real(f);
    if (mounted(dir)) { foldersSkipped++; continue; }
    for (const c of filesFor(dir)) files.set(c.path, c);
    const owner = worktreeOwner(dir);
    if (owner) for (const c of filesFor(owner)) files.set(c.path, c);
  }

  const out: Standing = { files: 0, mentions: 0, checked: 0, unreadable: 0, notRead: 0, foldersSkipped };
  for (const c of files.values()) {
    const r = readInstructionFile(c);
    if (r === "absent") continue;
    if (r === "unreadable") { out.unreadable++; continue; }
    if (r === "not_read") { out.notRead++; continue; }
    out.checked++;
    const n = standingMentions(target, r.text);
    if (n) { out.files++; out.mentions += n; }
  }
  return out;
}
