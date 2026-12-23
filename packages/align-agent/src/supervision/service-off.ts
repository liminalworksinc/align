// For commands that print the record themselves, or decide by it: whether align-d is off, and since when, so that what it
// knew then is never read as how things stand now.
import fs from "node:fs";
import { openDbReadOnly } from "./db/open.ts";
import { serviceSeenAt, serviceUnreadSince } from "./engine/missed.ts";
import { layout } from "./paths.ts";
import { probeIpc } from "./platform/ipc.ts";
import { DAY, HOUR, MIN } from "./time.ts";

export interface ServiceOff {
  /** When align-d was last at work, or null for an empty record. */
  since: number | null;
  /** It runs again and still reads what the coding apps logged meanwhile. */
  reading?: true;
}

/** Null while align-d is at work (or there and slow), and for a home with no record: its commands say that themselves. */
export async function serviceOff(home: string, platform: NodeJS.Platform = process.platform): Promise<ServiceOff | null> {
  const lay = layout(home, platform);
  if (!fs.existsSync(lay.db)) return null;
  const answer = await probeIpc(lay.socket);
  const off = answer === "absent" || answer === "stale";
  let db: ReturnType<typeof openDbReadOnly> = null;
  try {
    db = openDbReadOnly(lay.db);
    if (off) return { since: db ? serviceSeenAt(db) : null };
    const since = db && serviceUnreadSince(db);
    return since ? { since, reading: true } : null;
  } catch {
    return off ? { since: null } : null;
  } finally {
    db?.close();
  }
}

const utc = (ms: number): string => `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
const state = (off: ServiceOff): string =>
  `Align's background service ${off.reading ? "was" : "is"} off${off.since === null ? "" : ` since ${utc(off.since)}`}${off.reading ? " and still reads what happened meanwhile" : ""}`;

/** The same inside a text that is read somewhere else: a handoff, an update, a receipt. */
export const serviceOffNote = (off: ServiceOff, where = "record"): string =>
  `${state(off)}, so ${off.since === null ? "newer work" : "work after that"} ${off.reading ? "may be missing from" : "is not in"} this ${where}`;

/** Why nothing is decided or sent on the record now, and what to do first. */
export const serviceOffRefusal = (off: ServiceOff, undone: string): { message: string; hint: string } => ({
  message: `${state(off)}, so a failed check or an edit ${off.since === null ? "since then" : "after that"} may not be on record, and ${undone}.`,
  hint: off.reading ? "Try again in a few seconds." : "Start it with align supervise up, give it a few seconds to read what happened meanwhile, then run this again.",
});

const KNEW = "What follows is what it knew by then; newer work is missing.";
/** For align audit, which reads newer spend from the logs itself. */
export const KNEW_AUDIT = "Edits, test runs and commits after that are missing below. Spend is read from the coding apps' own logs too.";

export function serviceOffText(off: ServiceOff, now: number, knew = KNEW): string {
  const ms = off.since === null ? 0 : Math.max(0, now - off.since);
  const [n, word] = ms < HOUR ? [Math.max(1, Math.round(ms / MIN)), "minute"] : ms < 2 * DAY ? [Math.round(ms / HOUR), "hour"] : [Math.round(ms / DAY), "day"];
  if (off.reading) return `${state(off)}. Newer work may be missing below; run this again in a few seconds.`;
  const since = off.since === null ? "" : `, ${n} ${word}${n === 1 ? "" : "s"} ago`;
  return `${state(off)}${since}. ${knew} Start it with align open (in the background) or align supervise up (in this terminal).`;
}
