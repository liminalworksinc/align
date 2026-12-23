// Which workstream id a repository gets in the ledger. It is `<folder>@<branch>`, but two different repositories whose
// folders share a name must not share cost, status, rules or steering. (Kept out of ../workstream.ts, which the hooks
// load without a database.)
//
// The first repository the ledger sees under a folder name keeps the plain name (`website@main`). A different one gets
// `website~<8 hex digits>@main`, with digits taken from its own path. The choice is stored in the ledger's meta table
// (one row per folder name), so it survives a restart and does not depend on which repository is busy. Linked worktrees
// share one identity, the repository's common git folder. Separate clones are separate repositories.
//
// A name whose repository is gone from this computer (moved, deleted, or on a disk that is not mounted) also covers the
// next repository found under that folder name. A moved repository so keeps its rules, and the old one keeps the name
// too if it comes back: sharing a name is the safe mistake here, losing a rule is not.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { stmt, tx, type Db } from "../db/open.ts";
import { gitDirFor, workstreamId } from "../workstream.ts";
import { addGuardrail, type AddGuardrailInput } from "./guardrails.ts";

const CACHE_MS = 2000;
const identities = new Map<string, { at: number; id: string | null }>();

/** The repository's common git folder, the same for every linked worktree, or null when it cannot be read. */
function repoIdentity(root: string, now = Date.now()): string | null {
  const hit = identities.get(root);
  if (hit && now >= hit.at && now - hit.at < CACHE_MS) return hit.id;
  let id: string | null = null;
  try {
    const gitDir = gitDirFor(root);
    if (gitDir) {
      const pointer = path.join(gitDir, "commondir");
      id = fs.realpathSync.native(fs.existsSync(pointer) ? path.resolve(gitDir, fs.readFileSync(pointer, "utf8").trim()) : gitDir);
    }
  } catch {
    /* unreadable: treated as unknown */
  }
  if (identities.size > 2000) identities.clear();
  identities.set(root, { at: now, id });
  return id;
}

/** The names in use for one folder name, the plain one first, each with the repositories it covers. */
type Names = [name: string, repos: string[]][];
const nameKey = (folder: string) => `workstream_name:${folder}`;
const nameOf = (names: Names | null, id: string) => names?.find(([, repos]) => repos.includes(id))?.[0];

function readNames(db: Db, folder: string): Names | null {
  const row = stmt(db, "SELECT value FROM meta WHERE key = ?").get(nameKey(folder)) as { value: string } | undefined;
  return row ? (JSON.parse(row.value) as Names) : null;
}

/** Repositories the ledger already kept under the plain name, first seen first. */
function knownRepos(db: Db, folder: string): string[] {
  const rows = stmt(db,
    `SELECT repo_root, MIN(started_at) AS first FROM sessions WHERE repo_root IS NOT NULL AND workstream_id >= ? AND workstream_id < ?
     GROUP BY repo_root ORDER BY first, repo_root`,
  ).all(`${folder}@`, `${folder}A`) as { repo_root: string }[]; // "A" is the character after "@".
  return [...new Set(rows.map((r) => repoIdentity(r.repo_root)).filter((id) => id !== null))];
}

function repoName(db: Db, root: string): string {
  const folder = path.basename(root);
  const id = repoIdentity(root);
  if (!id) {
    // A folder that is gone, or is no repository, cannot be told apart from another: it keeps the name it had.
    const had = stmt(db, "SELECT workstream_id FROM sessions WHERE workstream_id >= ? AND workstream_id < ? AND repo_root = ? ORDER BY last_active_at DESC LIMIT 1")
      .get(`${folder}~`, `${folder}\u007f`, root) as { workstream_id: string } | undefined; // DEL is the character after "~".
    return had ? had.workstream_id.slice(0, folder.length + 9) : folder;
  }
  const known = nameOf(readNames(db, folder), id);
  if (known) return known;
  return tx(db, () => {
    const seen = knownRepos(db, folder);
    const names: Names = readNames(db, folder) ?? [[folder, seen.slice(0, 1)]];
    let name = nameOf(names, id);
    if (name === undefined) {
      const free = names.find(([, repos]) => repos.every((r) => !fs.existsSync(r)));
      if (free) {
        name = free[0];
        free[1].push(id);
      } else {
        name = `${folder}~${crypto.createHash("sha256").update(id).digest("hex").slice(0, 8)}`;
        names.push([name, [id]]);
        // Rules set while this repository still used the plain name were in force for it, and stay so. It also stays in
        // the project it was in.
        if (seen.includes(id)) {
          copyRules(db, folder, name);
          stmt(db, `INSERT OR IGNORE INTO workstream_projects (workstream_id, project_id, source, confidence, decided_at)
            SELECT ? || substr(workstream_id, ?), project_id, source, confidence, decided_at FROM workstream_projects
            WHERE workstream_id IN (SELECT workstream_id FROM sessions WHERE repo_root = ? AND workstream_id >= ? AND workstream_id < ?)`)
            .run(name, folder.length + 1, root, `${folder}@`, `${folder}A`);
        }
      }
    }
    stmt(db, "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT DO UPDATE SET value = excluded.value").run(nameKey(folder), JSON.stringify(names));
    return name;
  });
}

function copyRules(db: Db, from: string, to: string): void {
  const rules = stmt(db, "SELECT * FROM guardrails WHERE active = 1 AND scope = 'workstream' AND target_id >= ? AND target_id < ? ORDER BY created_at")
    .all(`${from}@`, `${from}A`) as { target_id: string; enforcement: "observe" | "block"; rule_type: AddGuardrailInput["rule_type"]; rule_spec_json: string; label: string | null }[];
  for (const r of rules) {
    addGuardrail(db, {
      scope: "workstream", target_id: to + r.target_id.slice(from.length), enforcement: r.enforcement, rule_type: r.rule_type,
      rule_spec: JSON.parse(r.rule_spec_json), label: r.label ?? undefined,
    });
  }
}

/** The workstream id the ledger uses: workstreamId, except for a second repository under a folder name already taken. */
export function ledgerWorkstreamId(db: Db, repoRoot: string | null, branch: string | null, cwd?: string | null): string {
  return repoRoot ? `${repoName(db, repoRoot)}@${branch ?? "detached"}` : workstreamId(null, branch, cwd);
}

/** ledgerWorkstreamId for a reader that must not write (a ledger opened read-only): the stored name, else the plain id. */
export function knownWorkstreamId(db: Db, repoRoot: string | null, branch: string | null, cwd?: string | null): string {
  const id = repoRoot ? repoIdentity(repoRoot) : null;
  const name = repoRoot && id ? nameOf(readNames(db, path.basename(repoRoot)), id) : undefined;
  return name === undefined ? workstreamId(repoRoot, branch, cwd) : `${name}@${branch ?? "detached"}`;
}

export { plainWorkstreamId } from "../workstream.ts";
