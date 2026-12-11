// Whether the target rule is already written in the instruction files the person's agents load. Read in place; only
// the counts are used. The global Claude Code file plus CLAUDE.md and AGENTS.md at the root of each repository the
// sessions worked in. The repository root is found by walking up to a `.git` entry: no git process is started.

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { standingMentions, type Standing, type Target } from "./target.ts";
import type { Session } from "./read.ts";

function repoRoot(start: string): string {
  let dir = start;
  for (let i = 0; i < 16; i++) {
    if (existsSync(join(dir, ".git"))) return dir;
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return start;
}

export function standingFor(target: Target, sessions: Session[], claudeDir: string): Standing {
  const files = new Set<string>([join(claudeDir, "CLAUDE.md")]);
  for (const s of sessions) for (const p of [s.cwd, ...s.touched]) {
    if (!p) continue;
    const root = repoRoot(p);
    for (const f of ["CLAUDE.md", "AGENTS.md"]) files.add(join(root, f));
  }
  const out: Standing = { files: 0, mentions: 0 };
  for (const f of files) {
    let text = "";
    try { text = readFileSync(f, "utf8"); } catch { continue; }
    const n = standingMentions(target, text);
    if (n) { out.files++; out.mentions += n; }
  }
  return out;
}
