// What can go wrong with the ledger file itself, in words for a person: it is damaged, or it cannot be written (a full
// disk, permissions, a disk error). align-d keeps the last such failure of its ledger, so that the page, `align top`,
// the brief and doctor say that what they show is not up to date.
import type { Db } from "./open.ts";

export type LedgerFault = "damaged" | "full" | "read_only" | "io";

/** SQLite's primary result codes for a failure of the file, by number: 11 and 26, 13, 8, 10. Null for any other error. */
export function ledgerFaultOf(err: unknown): LedgerFault | null {
  const code = Number((err as { errcode?: unknown } | null)?.errcode) & 0xff;
  return code === 11 || code === 26 ? "damaged" : code === 13 ? "full" : code === 8 ? "read_only" : code === 10 ? "io" : null;
}

export function ledgerFaultText(fault: LedgerFault, file: string): string {
  if (fault === "damaged") {
    return `Align's ledger ${file} is damaged, so Align cannot read or save all of it. Your code and your coding apps' own logs are other files and are not affected. ` +
      "To start a new ledger, run `align supervise stop` if Align is running, then `align supervise replace-ledger`: it moves this file aside and deletes nothing.";
  }
  const [why, next] = fault === "full" ? ["the disk is full", "Free some disk space"]
    : fault === "read_only" ? ["Align may not write to it", "Check the permissions of the file and its folder"]
    : ["the disk reported an error", "Check the disk and its free space"];
  return `Align cannot save to its ledger ${file}: ${why}. What your agents do is not recorded until that is fixed, and what Align shows may be out of date. ${next}; Align then goes on by itself.`;
}

/** How long a failed write counts, how often a view then tries one, and when each ledger that failed last did, and was tried. */
const FAULT_MS = 60_000;
const PROBE_MS = 5_000;
const seen = new WeakMap<Db, { fault: LedgerFault; at: number; probed: number }>();

/** Remember an error of the ledger file; any other error changes nothing. A damaged file stays damaged. */
export function noteLedgerFault(db: Db, err: unknown, now: number = Date.now()): LedgerFault | null {
  const fault = ledgerFaultOf(err);
  const had = seen.get(db);
  if (fault && had?.fault !== "damaged") seen.set(db, { fault, at: now, probed: had?.probed ?? 0 });
  return fault;
}

/** Whether a read or a write of this ledger has failed because its file is damaged. */
export const metDamage = (db: Db): boolean => seen.get(db)?.fault === "damaged";

/**
 * What `read` gives, or `fallback` when it fails: a part of a view that reads a table an older ledger lacks is empty. A
 * failure of the ledger file is remembered, so that a view can say why a part of it is empty.
 */
export function tolerant<T>(db: Db | null, read: () => T, fallback: T): T {
  try {
    return read();
  } catch (err) {
    if (db) noteLedgerFault(db, err);
    return fallback;
  }
}

/**
 * What to say while the ledger is damaged or cannot be written, else null. Once a write has failed, a view that asks
 * tries a small one, to see whether it works again; a healthy ledger is not written. The last minute counts all the
 * same: a large write can fail where the small one still fits.
 */
export function ledgerTrouble(db: Db, file: string, now: number = Date.now()): string | null {
  const had = seen.get(db);
  if (had && had.fault !== "damaged" && now - had.probed >= PROBE_MS) {
    seen.set(db, { ...had, probed: now });
    try {
      db.prepare("INSERT INTO meta (key, value) VALUES ('write_check', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(String(now));
      if (now - had.at >= FAULT_MS) seen.delete(db);
    } catch (err) {
      noteLedgerFault(db, err, now);
    }
  }
  const last = seen.get(db);
  return last && (last.fault === "damaged" || now - last.at < FAULT_MS) ? ledgerFaultText(last.fault, file) : null;
}
