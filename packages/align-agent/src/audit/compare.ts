// `align audit --since <date>`: did the person repeat an instruction less after they changed something? Two periods of
// equal length, one ending the day before the change and one starting the day after it, read from the same logs with the
// same counter. Pure over sessions from read.ts. It describes what the person said, and never says what caused it.

import { MIN_SESSIONS, directives } from "./discover.ts";
import { corrections } from "./measures.ts";
import type { Session } from "./read.ts";
import { RULE_LABELS, detectRules } from "./rules.ts";
import { STANDING_LABELS } from "./target.ts";

/** Fewer sessions than this in either period and no result is given, whatever the counts. */
export const MIN_PERIOD_SESSIONS = 5;
/** The chance of a gap this large with no real difference must be under this before "less" or "more" is said. */
export const CHANCE = 0.05;
const DAY = 86_400_000;

/** Start of a local calendar day, `offset` days away. Built from calendar parts, so a clock change cannot shift it. */
const dayStart = (d: Date, offset = 0) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + offset).getTime();

/** A real calendar date written YYYY-MM-DD, as local midnight; null for anything else (2026-02-30 included). */
export function parseDay(value: string): Date | null {
  const m = /^(\d{4})-(\d\d)-(\d\d)$/.exec(value);
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return d.getFullYear() === Number(m[1]) && d.getMonth() === Number(m[2]) - 1 && d.getDate() === Number(m[3]) ? d : null;
}

export interface Period { from: number; to: number }
export interface Periods { days: number; before: Period; after: Period }

/** Whole days that have finished since the day of the change. The day itself holds turns from both sides of the change,
 *  and today is not over, so neither is counted. */
export function fullDaysSince(change: Date, now: number): number {
  return Math.round((dayStart(new Date(now)) - dayStart(change, 1)) / DAY);
}

export function periodsAround(change: Date, days: number): Periods {
  return {
    days,
    before: { from: dayStart(change, -days), to: dayStart(change) },
    after: { from: dayStart(change, 1), to: dayStart(change, 1 + days) },
  };
}

/** The sessions with a turn of the person's in the period, cut to those turns. A session that ran across the change is
 *  in both periods, each with its own turns. `first` and `afterAgent` were worked out on the whole log and are kept. */
export function inPeriod(sessions: Session[], p: Period): Session[] {
  return sessions.flatMap((s) => {
    const turns = s.turns.filter((t) => t.at >= p.from && t.at < p.to);
    return turns.length ? [{ ...s, turns, activity: s.activity.filter((t) => t >= p.from && t < p.to) }] : [];
  });
}

export interface RuleCount { statements: number; sessions: number }

/** How often each labelled instruction is stated, sentence by sentence. The audit's own list drops an instruction seen
 *  in fewer than three sessions, which would turn "twice" into "never" in the later period, so this has no minimum. */
export function countRules(sessions: Session[]): Map<string, RuleCount> {
  const counts = new Map<string, RuleCount>(STANDING_LABELS.map((l) => [l, { statements: 0, sessions: 0 }]));
  for (const s of sessions) {
    const here = new Set<string>();
    for (const t of s.turns) for (const d of directives(t.detectText)) {
      for (const label of d.family ? [d.family] : detectRules(d.sentence).map((r) => RULE_LABELS[r])) {
        counts.get(label)!.statements++;
        here.add(label);
      }
    }
    for (const label of here) counts.get(label)!.sessions++;
  }
  return counts;
}

/** Two-sided Fisher exact test: the chance of a split at least this uneven between a of n and b of m when there is no
 *  real difference. Exact for small counts, which is what one person's logs hold. */
export function chanceOfGap(a: number, n: number, b: number, m: number): number {
  const lf = [0];
  for (let i = 1; i <= n + m; i++) lf.push(lf[i - 1] + Math.log(i));
  const choose = (x: number, y: number) => lf[x] - lf[y] - lf[x - y];
  const hits = a + b;
  const p = (x: number) => Math.exp(choose(n, x) + choose(m, hits - x) - choose(n + m, hits));
  const seen = p(a);
  let sum = 0;
  for (let x = Math.max(0, hits - m); x <= Math.min(n, hits); x++) if (p(x) <= seen * (1 + 1e-9)) sum += p(x);
  return Math.min(1, sum);
}

export type Result = "less" | "more" | "too_close_to_call" | "too_few_sessions" | "logs_start_too_late" | "nothing_to_compare";

export interface PeriodCount { sessions: number; sessionsStating: number; statements: number; correctionsPerSession: number | null }
export interface Comparison {
  rule: string | null;
  /** Whether the person named the instruction, or it was picked as the one repeated most in the earlier period. */
  chosenBy: "you" | "most_repeated_before" | null;
  before: PeriodCount;
  after: PeriodCount;
  result: Result;
}

export function compare(sessions: Session[], periods: Periods, named: string | null): Comparison {
  const earliest = sessions.reduce((m, s) => s.turns.reduce((x, t) => Math.min(x, t.at), m), Infinity);
  const [b, a] = [inPeriod(sessions, periods.before), inPeriod(sessions, periods.after)];
  const [bc, ac] = [countRules(b), countRules(a)];
  // Picked from the earlier period only: looking at the later one to choose would choose the answer too.
  const top = [...bc].filter(([, c]) => c.sessions >= MIN_SESSIONS).sort((x, y) => y[1].statements - x[1].statements || y[1].sessions - x[1].sessions)[0]?.[0] ?? null;
  const rule = named ?? top;
  const side = (ss: Session[], c: Map<string, RuleCount>): PeriodCount => ({
    sessions: ss.length,
    sessionsStating: rule ? c.get(rule)!.sessions : 0,
    statements: rule ? c.get(rule)!.statements : 0,
    correctionsPerSession: ss.length ? Math.round((ss.reduce((n, s) => n + corrections(s).length, 0) / ss.length) * 10) / 10 : null,
  });
  const [before, after] = [side(b, bc), side(a, ac)];
  const result = ((): Result => {
    // Coding tools delete old logs. A missing earlier period is missing evidence, not a low count.
    if (earliest >= periods.before.from + DAY) return "logs_start_too_late";
    if (before.sessions < MIN_PERIOD_SESSIONS || after.sessions < MIN_PERIOD_SESSIONS) return "too_few_sessions";
    if (!rule) return "nothing_to_compare";
    if (chanceOfGap(before.sessionsStating, before.sessions, after.sessionsStating, after.sessions) >= CHANCE) return "too_close_to_call";
    return after.sessionsStating / after.sessions < before.sessionsStating / before.sessions ? "less" : "more";
  })();
  return { rule, chosenBy: rule ? (named ? "you" : "most_repeated_before") : null, before, after, result };
}

/** What each result is in words. Fixed sentences: none can carry the person's text. */
export const RESULT_SENTENCES: Readonly<Record<Result, string>> = {
  less: "You repeated it in a smaller share of sessions after the change. The gap is bigger than chance usually produces.",
  more: "You repeated it in a larger share of sessions after the change. The gap is bigger than chance usually produces.",
  too_close_to_call: "Too close to call. A gap this size is common by chance, so this does not show a difference. More sessions may settle it.",
  too_few_sessions: `Not enough sessions yet. Each period needs at least ${MIN_PERIOD_SESSIONS}.`,
  logs_start_too_late: "Cannot tell. Your logs do not go back far enough to cover the earlier period. Coding tools can delete old logs.",
  nothing_to_compare: `Nothing to compare. No instruction on the list was repeated in ${MIN_SESSIONS} or more sessions in the earlier period.`,
};
export const BY_SESSION = "The result compares the share of sessions, not the totals, because a few long sessions can make up most of a total.";
export const NOT_A_CAUSE = "This compares what you said in two periods. It does not show that your change caused a difference: the work, the agent or the model may have changed too.";
export const PICKED_HIGH = "It was picked because it was your most repeated instruction in the earlier period, so some drop is expected even if nothing changed. Name the instruction you acted on with --rule for a fairer check.";
