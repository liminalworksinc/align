// Keeps the record that hooks read when the service gives no answer (../block-rules.ts) in step with the rules in the
// ledger. The service writes it on start and on every sweep; the commands that add or remove a rule refresh it at once.
import fs from "node:fs";
import { writeJsonAtomic } from "../../shared/fsx.ts";
import { blockRecordFile, type BlockRecord } from "../block-rules.ts";
import { tx, type Db } from "../db/open.ts";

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
    const record: BlockRecord = { schema: 1, sessions: [...new Set([...of("session"), ...recent])].sort(), workstreams: of("workstream"), repos: of("repo") };
    if (!same(home, record)) writeJsonAtomic(blockRecordFile(home), record);
  });
}

function same(home: string, record: BlockRecord): boolean {
  try {
    return JSON.stringify(JSON.parse(fs.readFileSync(blockRecordFile(home), "utf8"))) === JSON.stringify(record);
  } catch {
    return false;
  }
}

/** After a rule changed: update the record where guardrails are on. Elsewhere there is none, and none is made. */
export function refreshBlockRecord(db: Db, home: string): void {
  if (fs.lstatSync(blockRecordFile(home), { throwIfNoEntry: false })) writeBlockRecord(db, home);
}

/** Guardrails are off in this home. */
export function removeBlockRecord(home: string): void {
  fs.rmSync(blockRecordFile(home), { force: true });
}
