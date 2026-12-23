// What a hook could not hand to the background service (off, not started yet, or no answer in time): one line each in
// <supervision home>/missed-calls.jsonl. The service reads the file later (engine/missed.ts), leaves out what it has
// by then, from the coding app's own log or a late answer, and counts the rest, so the record can say what it lacks.
//
// A line holds the time, the coding app, the session, the call id and the folder; never what a call did. Hook clients
// load this, so it imports only Node built-ins, and nothing here can fail a hook.
import fs from "node:fs";
import path from "node:path";

export const MISSED_FILE = "missed-calls.jsonl";
/** A file this large takes no more lines: a service that never runs again costs the disk no more than this. */
export const MISSED_MAX_BYTES = 1024 * 1024;

export interface MissedLine {
  /** Epoch milliseconds. */
  t: number;
  /** The coding app as the record names it: claude-code, cursor, an adapter's id. */
  app: string;
  session: string;
  /** A tool call that ended, one that began (an app whose hooks report no ends), or the end of a turn. */
  what: "call" | "start" | "stop";
  call: string | null;
  cwd: string | null;
  /** It never reached the service, so nothing on record is this call. Without it the service may have recorded the call late. */
  unsent?: true;
}

/** The longest names a line holds. The service takes no line with a longer one. */
export const MISSED_ID_MAX = 200;
export const MISSED_CWD_MAX = 1000;

/** What an event of this kind is noted as, or null for one the record does not miss (a prompt, a start whose end follows). */
export function missedWhat(kind: string | null | undefined, reportsEnds: boolean, subagent = false): MissedLine["what"] | null {
  if (kind === "post_tool" || kind === "post_tool_failure") return "call";
  if (kind === "pre_tool") return reportsEnds ? null : "start";
  return (kind === "stop" || kind === "stop_failure" || kind === "idle") && !subagent ? "stop" : null;
}

const text = (v: unknown, max: number): string | null => (typeof v === "string" && v ? v.slice(0, max) : null);

/** Note an event the service did not take. Only where a record exists: a home without one has nothing to fall short. */
export function noteMissed(home: string, m: { app: string; what: MissedLine["what"] | null; session: unknown; call?: unknown; cwd?: unknown; unsent?: boolean }, now = Date.now()): void {
  try {
    const session = text(m.session, MISSED_ID_MAX);
    if (!m.what || !session || !fs.existsSync(path.join(home, "align.db"))) return;
    const file = path.join(home, MISSED_FILE);
    if ((fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0) >= MISSED_MAX_BYTES) return;
    const line: MissedLine = { t: now, app: m.app, session, what: m.what, call: text(m.call, MISSED_ID_MAX), cwd: text(m.cwd, MISSED_CWD_MAX), ...(m.unsent ? { unsent: true } : {}) };
    fs.appendFileSync(file, `${JSON.stringify(line)}\n`, { mode: 0o600 });
  } catch {
    /* the coding app goes on */
  }
}
