// Whether the target rule is already written in the instruction files the person's agents load. Read in place; only
// the counts are used. Checked: the global Claude Code CLAUDE.md and the global Codex AGENTS.md; then, for each folder
// a session ran in, CLAUDE.md and AGENTS.md in that folder and in every folder above it up to one level above the
// project root, plus CLAUDE.local.md and .claude/CLAUDE.md at the project root. Instruction files in folders below
// the one a session ran in are not checked. The project root is found by walking up to a `.git` entry: no git process
// is started. Only the session's own working folder is used, never a folder named inside the agent's commands, and
// folders on mounted volumes are skipped and counted, so a network share is never touched.

import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { standingMentions, type Standing, type Target } from "./target.ts";
import type { Session } from "./read.ts";

const MOUNTED = /^\/(?:Volumes|net|Network|mnt|media|run\/user)\//;
export const MAX_FOLDERS = 50;

/** The session working folders the check may look in, and how many were left out: not absolute, on a mounted volume
 *  (which may be a network share), or beyond the limit. Pure: it touches no file. */
export function localFolders(sessions: Pick<Session, "cwd">[]): { folders: string[]; skipped: number } {
  const folders = new Set<string>();
  const left = new Set<string>();
  for (const s of sessions) {
    if (!s.cwd) continue;
    const cwd = isAbsolute(s.cwd) ? resolve(s.cwd) : null;
    if (!cwd || MOUNTED.test(cwd + "/")) left.add(s.cwd);
    else if (folders.has(cwd)) continue;
    else if (folders.size >= MAX_FOLDERS) left.add(cwd);
    else folders.add(cwd);
  }
  return { folders: [...folders], skipped: left.size };
}

/** The instruction files that apply to a session run in `cwd`. */
function filesFor(cwd: string): string[] {
  const chain: string[] = [];
  let dir = cwd, root = cwd;
  for (let i = 0; i < 16; i++) {
    chain.push(dir);
    if (existsSync(join(dir, ".git"))) { root = dir; break; }
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  // No `.git` above: keep to the working folder itself. With one: everything from the working folder up to the root,
  // and the folder above the root, where a workspace-level file lives.
  const dirs = root === cwd && !existsSync(join(cwd, ".git")) ? [cwd] : [...chain.slice(0, chain.indexOf(root) + 1), dirname(root)];
  const out = dirs.flatMap((d) => [join(d, "CLAUDE.md"), join(d, "AGENTS.md")]);
  out.push(join(root, "CLAUDE.local.md"), join(root, ".claude", "CLAUDE.md"));
  return out;
}

export function standingFor(target: Target, sessions: Session[], dirs: { claudeDir: string; codexHome: string }): Standing {
  const { folders, skipped } = localFolders(sessions);
  const files = new Set<string>([join(dirs.claudeDir, "CLAUDE.md"), join(dirs.codexHome, "AGENTS.md")]);
  for (const f of folders) for (const p of filesFor(f)) files.add(p);

  const out: Standing = { files: 0, mentions: 0, checked: 0, unreadable: 0, foldersSkipped: skipped };
  for (const f of files) {
    let text: string;
    try {
      text = readFileSync(f, "utf8");
    } catch (e) {
      // Absent is the normal case; anything else (permission denied, a folder with that name) is said, not hidden.
      if (!["ENOENT", "ENOTDIR"].includes((e as NodeJS.ErrnoException)?.code ?? "")) out.unreadable++;
      continue;
    }
    out.checked++;
    const n = standingMentions(target, text);
    if (n) { out.files++; out.mentions += n; }
  }
  return out;
}
