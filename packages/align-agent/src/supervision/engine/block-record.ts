// Keeps the record that hooks read when the service gives no answer (../block-rules.ts) in step with the rules in the
// ledger. The service writes it on start and on every sweep; the commands that add or remove a rule refresh it at once.
import fs from "node:fs";
import { writeJsonAtomic } from "../../shared/fsx.ts";
import { blockRecordFile, gitPlace, ruledRepo, ruledRepoCovers, type BlockRecord } from "../block-rules.ts";
import { tx, type Db } from "../db/open.ts";
import { plainWorkstreamId } from "./workstream-name.ts";

/** A session quiet for longer than this is matched by its folder alone. */
const RECENT_MS = 7 * 86_400_000;
const BLOCKING = "g.active = 1 AND g.enforcement = 'block' AND g.rule_type <> 'intent_note'";

/** Write the record. Guardrails are on in this home from here on, also while the service is stopped. */
export function writeBlockRecord(db: Db, home: string, now = Date.now()): void {
  // Read and written under the ledger's write lock, so a rule another process is adding is never missed by a later write.
  tx(db, () => {
    const targets = db.prepare(`SELECT DISTINCT g.scope, g.target_id FROM guardrails g WHERE ${BLOCKING}`).all() as { scope: string; target_id: string }[];
    const of = (scope: string) => targets.filter((t) => t.scope === scope).map((t) => t.target_id).sort();
    const recent = (db.prepare(
      `SELECT DISTINCT s.session_id FROM sessions s JOIN guardrails g
         ON (g.scope = 'workstream' AND g.target_id = s.workstream_id) OR (g.scope = 'repo' AND g.target_id = s.repo_root)
       WHERE ${BLOCKING} AND s.last_active_at > ?`,
    ).all(now - RECENT_MS) as { session_id: string }[]).map((s) => s.session_id);
    recent.push(...inWorktrees(db, of("repo"), now - RECENT_MS));
    // A hook has no ledger, so it knows a repository only by its plain name: list that too, and it asks the service.
    const workstreams = [...new Set(of("workstream").flatMap((id) => [id, plainWorkstreamId(id)]))].sort();
    const record: BlockRecord = { schema: 1, sessions: [...new Set([...of("session"), ...recent])].sort(), workstreams, repos: of("repo") };
    if (!same(home, record)) writeJsonAtomic(blockRecordFile(home), record);
  });
}

/** Recent sessions in a linked worktree of a repository a rule names. The ledger keeps them under the worktree's folder. */
function inWorktrees(db: Db, repos: string[], since: number): string[] {
  if (!repos.length) return [];
  const rules = repos.map(ruledRepo);
  const roots = db.prepare("SELECT DISTINCT repo_root FROM sessions WHERE repo_root IS NOT NULL AND last_active_at > ?").all(since) as { repo_root: string }[];
  const sessions = db.prepare("SELECT session_id FROM sessions WHERE repo_root = ? AND last_active_at > ?");
  return roots.filter(({ repo_root }) => {
    try {
      const place = gitPlace(repo_root);
      return rules.some((rule) => ruledRepoCovers(rule, place));
    } catch {
      return true; // a .git file that cannot be read
    }
  }).flatMap(({ repo_root }) => (sessions.all(repo_root, since) as { session_id: string }[]).map((s) => s.session_id));
}

function same(home: string, record: BlockRecord): boolean {
  try {
    return JSON.stringify(JSON.parse(fs.readFileSync(blockRecordFile(home), "utf8"))) === JSON.stringify(record);
  } catch {
    return false;
  }
}

/** What to tell someone who sets a rule where nothing acts on it. */
export const GUARDRAILS_OFF =
  "Nothing enforces this now: guardrails are off on this computer. A blocked action still runs, and agents are not shown intent notes. The rule is saved. " +
  "To turn guardrails on, stop Align with `align supervise stop` if it is running, then run `align supervise up --guardrails`. For the background service, run " +
  "`align supervise uninstall` (it keeps your rules and history), then `align supervise install --guardrails --start`.";

/**
 * Whether this home has guardrails off. The service keeps the record while they are on, and leaves it when it stops:
 * a rule that blocks still holds then, because hooks refuse what they cannot check. Null home: not known, so false.
 */
export function guardrailsOff(home: string | null): boolean {
  return !!home && !fs.lstatSync(blockRecordFile(home), { throwIfNoEntry: false });
}

/** After a rule changed: update the record where guardrails are on. Elsewhere there is none, and none is made. */
export function refreshBlockRecord(db: Db, home: string): void {
  if (fs.lstatSync(blockRecordFile(home), { throwIfNoEntry: false })) writeBlockRecord(db, home);
}

/** Guardrails are off in this home. */
export function removeBlockRecord(home: string): void {
  fs.rmSync(blockRecordFile(home), { force: true });
}
