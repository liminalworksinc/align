// What a reader of costs must know about log reading: whether it stopped, is stuck, or is still loading history.
// Every place that shows spend (health, doctor, the brief, the MCP tools) uses these words, so a missing cost is never
// shown as $0 without saying so.
import { MIN } from "../time.ts";

export interface TailerStats {
  files: number;
  lines: number;
  requests: number;
  exec: number;
  gaps: number;
  passes: number;
  /** Every known file has been read to its end at least once, with no folder or file left out. */
  caught_up: boolean;
  /** Logs changed at or after this time (epoch ms) have been read. */
  complete_since: number | null;
  /** When the reader last finished a step (epoch ms). It works every few seconds, so an old time means it stopped. */
  last_poll_at: number | null;
  /** Log folders whose listing has not been answered, with when that began. New logs there are not seen meanwhile. */
  stuck: { path: string; since: number }[];
  /** Files the last full cycle could not read or store, and the latest reason. */
  failed_files: number;
  last_error: string | null;
}

/** The reader takes a step every few seconds; this long without one means it stopped. */
export const READER_SILENT_MS = 5 * MIN;

const when = (t: number) => new Date(t).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });

/** Log reading has a fault that will not clear by waiting for a catch-up. null when it is working. */
export function readerFault(t: Partial<TailerStats> | null | undefined, now = Date.now()): string | null {
  if (!t) return "Log reading is off, so costs and activity from logs are missing.";
  if (typeof t.last_poll_at === "number" && now - t.last_poll_at > READER_SILENT_MS) {
    return `Log reading stopped ${when(t.last_poll_at)}. Costs and activity after that are missing. Restart the Align service.`;
  }
  if (t.stuck?.length) {
    const first = t.stuck.reduce((a, b) => (b.since < a.since ? b : a));
    return `Align cannot list ${t.stuck.map((s) => s.path).join(", ")} (no answer since ${when(first.since)}), so costs from new sessions there are missing. Align keeps trying; if this stays, check that the folder opens, then restart the Align service.`;
  }
  if (t.failed_files) return `${t.failed_files} log ${t.failed_files === 1 ? "file" : "files"} could not be read (${t.last_error ?? "unknown error"}), so their costs are missing.`;
  return null;
}

/** What a cost figure starting at `fromMs` is missing, or null when log reading covers it. */
export function ingestNote(t: Partial<TailerStats> | null | undefined, fromMs: number, now = Date.now()): string | null {
  const fault = readerFault(t, now);
  if (fault || !t) return fault;
  if (t.caught_up || (t.complete_since != null && t.complete_since <= fromMs)) return null;
  const since = t.complete_since == null ? "nothing yet" : `${when(t.complete_since)} (${Math.round((now - t.complete_since) / 3_600_000)}h ago)`;
  return `Note: transcript history is still loading (complete back to ${since}); counts before that are partial. Hook-captured activity is complete.`;
}
