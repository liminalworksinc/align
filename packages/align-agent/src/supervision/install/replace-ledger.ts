// `align supervise replace-ledger`: a way on when the ledger file is damaged. The file and its two companions are renamed
// in place, a new ledger is made, and nothing is deleted. Only for a damaged file, and only for a person: a new ledger
// holds no locks.
import fs from "node:fs";
import path from "node:path";
import { openDb, openDbReadOnly } from "../db/open.ts";
import { ledgerFaultOf, ledgerFaultText } from "../db/ledger-fault.ts";
import { McStop, requirePersonFor } from "../mc-person.ts";
import { readMissionMode } from "../mission-mode.ts";
import { layout } from "../paths.ts";
import { isListening } from "../socket.ts";

/** Whether SQLite finds the file damaged. It reads all of it. Throws any other error, such as one of access. */
export function ledgerDamaged(file: string): boolean {
  let db: ReturnType<typeof openDbReadOnly> = null;
  try {
    db = openDbReadOnly(file);
    const found = db?.prepare("PRAGMA quick_check(1)").get() as { quick_check?: unknown } | undefined;
    return !!db && found?.quick_check !== "ok";
  } catch (err) {
    if (ledgerFaultOf(err) === "damaged") return true;
    throw err;
  } finally {
    db?.close();
  }
}

/**
 * An error for a person: where the ledger file failed, SQLite's few words become Align's, which name the file and the way
 * on. SQLite does not say which file was damaged, so the ledger is read first. Any other error comes back as it is.
 */
export function ledgerErrorText(err: unknown, file: string): unknown {
  const fault = ledgerFaultOf(err);
  if ((fault !== "damaged" && fault !== "full") || (err as Error).cause) return err;
  try {
    return fault === "full" || ledgerDamaged(file) ? new Error(ledgerFaultText(fault, file), { cause: err }) : err;
  } catch {
    return err;
  }
}

export async function replaceLedger(home: string, env: NodeJS.ProcessEnv, o: { now?: Date; personPresent?: boolean } = {}): Promise<string[]> {
  requirePersonFor("align supervise replace-ledger", env, o.personPresent);
  const lay = layout(home);
  if (await isListening(lay.socket)) throw new McStop("Align's background service is running and uses the ledger.", 1, "Stop it with `align supervise stop`, then run this again.");
  if (!fs.existsSync(lay.db)) throw new McStop(`There is no ledger at ${lay.db}.`, 1, "`align open` starts Align and makes one.");
  if (!ledgerDamaged(lay.db)) return [`The ledger ${lay.db} is not damaged, so nothing was changed.`];
  const d = o.now ?? new Date();
  const two = (n: number) => String(n).padStart(2, "0");
  const stamp = `${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}-${two(d.getHours())}${two(d.getMinutes())}${two(d.getSeconds())}`;
  const aside = path.join(home, `align.damaged-${stamp}.db`);
  if (fs.existsSync(aside)) throw new McStop(`${aside} already exists.`, 1, "Run this again in a moment.");
  // The companions first: a ledger without them still opens, while a new one beside an old write-ahead log would not.
  for (const suffix of ["-shm", "-wal", ""]) if (fs.existsSync(lay.db + suffix)) fs.renameSync(lay.db + suffix, aside + suffix);
  openDb(lay.db).close();
  return [
    `Moved the damaged ledger to ${aside} and started a new one. Nothing was deleted.`,
    "The new ledger has no locks, boundaries, guardrail rules, watches or history. Align reads recent sessions into it again from your coding apps' logs; set the rest again.",
    ...(readMissionMode(home)?.enabled ? ["Mission Control stays off until you run `align mission enable` again: its approval is in the old ledger."] : []),
    "Start Align with `align open`.",
  ];
}
