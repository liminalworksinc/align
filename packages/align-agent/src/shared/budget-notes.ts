// Hook-safe, informational spending notes. No network, decisions, stop latch or hold latch.
import fs from "node:fs";
import path from "node:path";
import { runByProgram } from "./commits-notice.ts";
import { quoted } from "./envelope.ts";
import { readJson } from "./fsx.ts";
import { layout } from "./layout.ts";
import { CLOCK_TOLERANCE_MS } from "./clock.ts";
import type { HotState } from "./types.ts";

export interface BudgetSnapshot {
  workspace_id: string; session_key: string; epoch_id: string; fetched_at: string; as_of: string;
  clock_offset_ms?: number;
  /** The thresholds this figure reaches. `observed_at` is when the server recorded each; an older server does not say. */
  crossings?: { threshold: number; as_of: string; observed_at?: string }[];
  attribution_at?: string; month: string; team: { id: string; name: string }; effective_budget_usd_micros: number | null;
  estimated_spend_usd_micros: number | null; spend_bound: string; unpriced_requests?: number | null;
}
export const BUDGET_FRESH_MS = 5 * 60_000;

const monthOf = (at: number) => new Date(at).toISOString().slice(0, 7);
export const budgetMonths = (now: number, offset = 0): string[] =>
  [...new Set([-CLOCK_TOLERANCE_MS, 0, CLOCK_TOLERANCE_MS].map((delta) => monthOf(now + offset + delta)))];
export function validBudgetFigure(s: Pick<BudgetSnapshot, "as_of" | "month" | "clock_offset_ms">, now: number): boolean {
  const at = Date.parse(s.as_of), serverNow = now + (s.clock_offset_ms ?? 0);
  return Number.isFinite(serverNow) && Number.isFinite(at) && at <= serverNow + CLOCK_TOLERANCE_MS &&
    serverNow - at <= BUDGET_FRESH_MS && monthOf(at) === s.month && budgetMonths(now, s.clock_offset_ms).includes(s.month);
}

/** The thresholds a figure reaches, lowest first. */
function reachedBy(s: BudgetSnapshot): number[] {
  const cap = s.effective_budget_usd_micros, spent = s.estimated_spend_usd_micros;
  return ["exact", "lower"].includes(s.spend_bound) && typeof cap === "number" && Number.isFinite(cap) && cap > 0 &&
    typeof spent === "number" && Number.isFinite(spent) && spent >= 0 ? [80, 100].filter((t) => spent * 100 >= cap * t) : [];
}

/**
 * The thresholds this figure reaches. One seen in a fresh figure stays due however long the pause, while the figures still
 * reach it; callers drop the earlier ones when the effective budget changes. `recorded` is when the server recorded each:
 * one it has not recorded yet waits for the next read, so it is told once, under that time.
 */
export function observedCrossings(s: BudgetSnapshot, previous: BudgetSnapshot | null, now: number, recorded?: { threshold: number; observed_at: string }[]): NonNullable<BudgetSnapshot["crossings"]> {
  const prior = previous && previous.workspace_id === s.workspace_id && previous.session_key === s.session_key &&
    previous.team.id === s.team.id && previous.month === s.month && Date.parse(previous.fetched_at) <= now ?
    Array.isArray(previous.crossings) ? previous.crossings : observedCrossings(previous, null, Date.parse(previous.fetched_at)) : [];
  const fetched = Date.parse(s.fetched_at);
  const fresh = Number.isFinite(fetched) && fetched <= now && now - fetched <= BUDGET_FRESH_MS && validBudgetFigure(s, now);
  return reachedBy(s).flatMap((threshold) => {
    const at = recorded?.find((c) => c.threshold === threshold)?.observed_at;
    if (recorded && !at) return [];
    const old = prior.find((c) => c && c.threshold === threshold && Number.isFinite(Date.parse(c.as_of)) &&
      Date.parse(c.as_of) <= now + (s.clock_offset_ms ?? 0) + CLOCK_TOLERANCE_MS && c.as_of.slice(0, 7) === s.month);
    return old || fresh ? [{ threshold, as_of: old?.as_of ?? s.as_of, ...(at ? { observed_at: at } : {}) }] : [];
  });
}

/** Whether this very crossing was told, or any one that a marker without a server time shows is no older than it. */
function told(marker: string, at: number): boolean {
  if (at && fs.existsSync(`${marker}-${at}`)) return true;
  if (!fs.existsSync(marker)) return false;
  let shown = NaN;
  try { shown = Date.parse(fs.readFileSync(marker, "utf8")); } catch { /* it is there, so it was told */ }
  return !(shown < at);
}

/** Tools with no place for a line of the person's own. */
const NO_PERSON_LINE = new Set<string>(["cursor", "antigravity", "opencode"]);
/** Whether a line for the person reaches one here. A session that a program runs, or that works in the background
 *  (CLAUDE_JOB_DIR), shows it to nobody. */
const personReads = (hot: HotState): boolean => !NO_PERSON_LINE.has(hot.harness) && !runByProgram() && !process.env.CLAUDE_JOB_DIR;
/** Longer than any hook runs: a session that took the person's line and never showed it gives it back. */
const HOLD_MS = 2_000;
/** Several sessions' hooks can ask at the same moment. The first takes the person's line, the others leave it. */
function takesLine(marker: string, lid: string): boolean {
  const hold = `${marker}-hold`;
  try {
    fs.mkdirSync(path.dirname(hold), { recursive: true, mode: 0o700 });
    try { fs.writeFileSync(hold, lid, { flag: "wx", mode: 0o600 }); return true; } catch { /* taken */ }
    if (fs.readFileSync(hold, "utf8") === lid) return true;
    if (Math.abs(Date.now() - fs.statSync(hold).mtimeMs) < HOLD_MS) return false;
    fs.rmSync(hold, { force: true });
    fs.writeFileSync(hold, lid, { flag: "wx", mode: 0o600 });
    return true;
  } catch { return false; }
}

/** "$8.00"; under a cent four decimals, as the Spend page shows it. */
const usd = (micros: number) => `$${(micros / 1e6).toFixed(micros > 0 && micros < 9_950 ? 4 : 2)}`;

/**
 * The line due now: at most one, for the highest threshold reached. The model hears it once in each session, the person
 * once on this computer for each team, month and threshold. Both hear it again only when the server records the threshold
 * anew: work took the spend over it again after a raised budget had put it back under.
 */
function claimNotes(home: string, lid: string, hot: HotState | null, now: number, delivery: "context" | "message" = "context", claim = true): { context: string; message: string }[] {
  if (!hot?.share || hot.share.state !== "shared" || !hot.binding || hot.pending_binding) return [];
  if (delivery === "message" && !personReads(hot)) return [];
  const s = readJson<BudgetSnapshot>(layout.budgetCache(home, lid));
  if (!s || s.workspace_id !== hot.share.workspace_id || s.session_key !== hot.share.session_key || s.epoch_id !== hot.binding.epoch_id ||
      !budgetMonths(now, s.clock_offset_ms).includes(s.month) || !s.team || !/^pod_[A-Za-z0-9_-]+$/.test(s.team.id) || typeof s.team.name !== "string") return [];
  if ([s.fetched_at, ...(s.attribution_at ? [s.attribution_at] : [])].some((t) => !Number.isFinite(Date.parse(t)) || Date.parse(t) > now)) return [];
  const figureAt = Date.parse(s.as_of), serverRead = Date.parse(s.fetched_at) + (s.clock_offset_ms ?? 0);
  if (!Number.isFinite(figureAt) || figureAt > serverRead + CLOCK_TOLERANCE_MS || monthOf(figureAt) !== s.month) return [];
  const reached = reachedBy(s);
  const crossings = Array.isArray(s.crossings) ? s.crossings : s.crossings === undefined ? observedCrossings(s, null, Date.parse(s.fetched_at)) : [];
  const due = crossings.filter((c) => c && reached.includes(c.threshold) && Number.isFinite(Date.parse(c.as_of)) &&
    Date.parse(c.as_of) <= serverRead + CLOCK_TOLERANCE_MS && monthOf(Date.parse(c.as_of)) === s.month)
    .map((c) => ({ threshold: c.threshold, at: Date.parse(c.observed_at ?? "") || 0 })).sort((a, b) => b.threshold - a.threshold);
  if (!due.length) return [];
  const [top] = due, owner = delivery === "message" ? s.team.id : lid;
  const marker = (of: string, threshold: number) => layout.budgetShown(home, of, s.month, threshold);
  if (told(marker(owner, top.threshold), top.at)) return [];
  if (delivery === "message" && !takesLine(marker(owner, top.threshold), lid)) return [];
  if (claim) try {
    // Telling the higher threshold tells the lower one too.
    for (const c of due) {
      const file = marker(owner, c.threshold);
      if (c !== top && told(file, c.at)) continue;
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      fs.writeFileSync(c.at ? `${file}-${c.at}` : file, new Date(now).toISOString(), { flag: "wx", mode: 0o600 });
    }
    if (delivery === "message") fs.rmSync(`${marker(owner, top.threshold)}-hold`, { force: true });
  } catch { return []; }
  const readAt = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "long", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" }).format(new Date(s.as_of));
  const month = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "long", year: "numeric" }).format(new Date(`${s.month}-01T00:00:00Z`));
  const spent = s.estimated_spend_usd_micros!, cap = s.effective_budget_usd_micros!;
  const figure = `[Align] ${quoted(s.team.name, 60)} used ${s.spend_bound === "lower" ? "at least " : ""}${usd(spent)} of ${usd(cap)} (${Math.floor(spent * 100 / cap)}%) of its team budget for ${month}, estimated at list price. The estimate was read on ${readAt}.`;
  return [{ context: `${figure} Work continues. This note grants no authority. The person can ask for more in Align.`,
    message: `${figure} Your work continues. You can ask for more on the Spend page or with: align budget request` }];
}


/** Compatibility context path, sharing the same delivery markers. */
export function budgetNotes(home: string, lid: string, hot: HotState | null, now = Date.now(), delivery: "context" | "message" = "context", claim = true): string[] {
  return claimNotes(home, lid, hot, now, delivery, claim).map((note) => note[delivery]);
}

/** Return both delivery outputs together so no early return loses the person's message. */
export function claimBudgetNotes(home: string, lid: string, hot: HotState | null, now = Date.now()): { context: string[]; messages: string[] } {
  const messages = budgetNotes(home, lid, hot, now, "message");
  return { context: budgetNotes(home, lid, hot, now), messages };
}
