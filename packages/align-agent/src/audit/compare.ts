// `align audit --since <date>`: did the person repeat an instruction less after they changed something? Two periods of
// equal length, one ending the day before the change and one starting the day after it, read from the same logs with the
// same counter. Pure over sessions from read.ts. It describes what the person said, and never says what caused it.

import { MIN_SESSIONS } from "./discover.ts";
import { corrections } from "./measures.ts";
import type { Session } from "./read.ts";
import { LABELS, statements } from "./statements.ts";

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
  const counts = new Map<string, RuleCount>(LABELS.map((l) => [l, { statements: 0, sessions: 0 }]));
  for (const s of sessions) {
    const here = new Set<string>();
    for (const t of s.turns) for (const { label } of statements(t.detectText)) {
      if (!label) continue;
      counts.get(label)!.statements++;
      here.add(label);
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

/** How long to wait before a comparison could show that an instruction is no longer said: one week or two, going by the
 *  sessions that said it in the last `days` days. Null when it was said too seldom for either, or when the logs do not go
 *  back far enough. Three weeks on each side would not fit in the 30 days that Claude Code keeps its logs. */
export function daysToTell(stating: number, sessions: number, days: number, logDays: number): number | null {
  const enough = (d: number) => {
    const [k, n] = [stating, sessions].map((x) => Math.floor((x * d) / days));
    return logDays > d && n >= MIN_PERIOD_SESSIONS && chanceOfGap(k, n, 0, n) < CHANCE;
  };
  return [7, 14].find(enough) ?? null;
}

/** How different two sets of sessions are in what `key` names: 0 is the same mix, 1 shares nothing. */
function mixGap(b: Session[], a: Session[], key: (s: Session) => string): number {
  const share = (ss: Session[], k: string) => ss.filter((s) => key(s) === k).length / ss.length;
  return [...new Set([...b, ...a].map(key))].reduce((sum, k) => sum + Math.abs(share(b, k) - share(a, k)), 0) / 2;
}
/** A quarter of the sessions being elsewhere, or sessions twice as long, can move a share of sessions by itself. */
const MIX_GAP = 0.25;
const LENGTH_RATIO = 2;

const lastUsed = (s: Session) => s.turns.reduce((m, t) => Math.max(m, t.at), s.activity.at(-1) ?? -Infinity);

/** The coding tools whose logs of the earlier period are still whole. A log last used before the period began is
 *  still here, so a tool that deletes its older logs, whether it goes by when a log started or was last used, has
 *  deleted nothing since. An old turn is not enough: a session resumed later can keep its old turns while the sessions
 *  around them are gone. */
function wholeTools(sessions: Session[], from: number): Set<Session["tool"]> {
  return new Set(sessions.filter((s) => lastUsed(s) < from).map((s) => s.tool));
}

/** How many days to give each period, at most `days`. A period longer than a tool's logs go back leaves that tool out,
 *  and Claude Code keeps 30 days, so `days` is weighed against the most days that each tool's logs cover: the one with
 *  the most sessions in its smaller period is taken. That goes by how many sessions there are, never by what was said
 *  in them, so it cannot choose the answer. */
export function daysCovered(sessions: Session[], change: Date, days: number): number {
  const oldest = new Map<Session["tool"], number>();
  for (const s of sessions) oldest.set(s.tool, Math.min(oldest.get(s.tool) ?? Infinity, lastUsed(s)));
  const reach = [...oldest.values()].map((t) => fullDaysSince(new Date(t), change.getTime())).filter((d) => d >= 1 && d < days);
  const smaller = (d: number) => {
    const p = periodsAround(change, d), whole = wholeTools(sessions, p.before.from);
    return Math.min(...[p.before, p.after].map((x) => inPeriod(sessions, x).filter((s) => whole.has(s.tool)).length));
  };
  return [days, ...reach].map((d) => ({ d, n: smaller(d) })).sort((a, b) => b.n - a.n || b.d - a.d)[0].d;
}

export type Result = "less" | "more" | "too_close_to_call" | "no_logs" | "too_few_sessions" | "logs_start_too_late" | "nothing_to_compare";

/** Why a result that was given may mislead. */
export type Caution = "picked_when_high" | "different_projects" | "different_tools" | "different_length" | "counted_twice" | "uneven_weeks" | "unreadable_logs";

export interface PeriodCount { sessions: number; turns: number; sessionsStating: number; statements: number; correctionsPerSession: number | null }
export interface Comparison {
  rule: string | null;
  /** Whether the person named the instruction, or it was picked as the one repeated most in the earlier period. */
  chosenBy: "you" | "most_repeated_before" | null;
  before: PeriodCount;
  after: PeriodCount;
  result: Result;
  /** Tools whose older logs may be gone, with how many of their sessions each period would have held. */
  leftOut: { tool: Session["tool"]; before: number; after: number }[];
  cautions: Caution[];
}

export function compare(sessions: Session[], periods: Periods, named: string | null, unreadable = false): Comparison {
  const used = [inPeriod(sessions, periods.before), inPeriod(sessions, periods.after)];
  // Coding tools delete old logs. A missing earlier period is missing evidence, not a low count, so a tool whose older
  // logs may be gone is left out of both periods, and with no other tool there is nothing to say.
  const whole = wholeTools(sessions, periods.before.from);
  const kept = used.map((ss) => ss.filter((s) => whole.has(s.tool)));
  const covered = kept.some((ss) => ss.length);
  const [b, a] = covered ? kept : used;
  const of = (ss: Session[], tool: Session["tool"]) => ss.filter((s) => s.tool === tool).length;
  const leftOut = covered ? [...new Set(used.flat().map((s) => s.tool))].filter((tool) => !whole.has(tool)).sort().map((tool) => ({ tool, before: of(used[0], tool), after: of(used[1], tool) })) : [];
  const [bc, ac] = [countRules(b), countRules(a)];
  // Picked from the earlier period only: looking at the later one to choose would choose the answer too.
  const top = [...bc].filter(([, c]) => c.sessions >= MIN_SESSIONS).sort((x, y) => y[1].statements - x[1].statements || y[1].sessions - x[1].sessions)[0]?.[0] ?? null;
  const rule = named ?? top;
  const side = (ss: Session[], c: Map<string, RuleCount>): PeriodCount => ({
    sessions: ss.length,
    turns: ss.reduce((n, s) => n + s.turns.length, 0),
    sessionsStating: rule ? c.get(rule)!.sessions : 0,
    statements: rule ? c.get(rule)!.statements : 0,
    correctionsPerSession: ss.length ? Math.round((ss.reduce((n, s) => n + corrections(s).length, 0) / ss.length) * 10) / 10 : null,
  });
  const [before, after] = [side(b, bc), side(a, ac)];
  const result = ((): Result => {
    if (!b.length && !a.length) return "no_logs";
    if (!covered) return "logs_start_too_late";
    if (before.sessions < MIN_PERIOD_SESSIONS || after.sessions < MIN_PERIOD_SESSIONS) return "too_few_sessions";
    if (!rule) return "nothing_to_compare";
    if (chanceOfGap(before.sessionsStating, before.sessions, after.sessionsStating, after.sessions) >= CHANCE) return "too_close_to_call";
    return after.sessionsStating / after.sessions < before.sessionsStating / before.sessions ? "less" : "more";
  })();
  const cautions: Caution[] = [];
  if (GIVEN.has(result)) {
    const length = before.turns / before.sessions / (after.turns / after.sessions);
    // However it was chosen: people name an instruction, and make a change, when it has been coming up a lot.
    if (result === "less") cautions.push("picked_when_high");
    if (mixGap(b, a, (s) => s.cwd ?? s.project) >= MIX_GAP) cautions.push("different_projects");
    if (mixGap(b, a, (s) => s.tool) >= MIX_GAP) cautions.push("different_tools");
    if (length >= LENGTH_RATIO || length <= 1 / LENGTH_RATIO) cautions.push("different_length");
    const later = new Set(a.map((s) => s.id));
    if (b.some((s) => later.has(s.id))) cautions.push("counted_twice");
    if (periods.days % 7) cautions.push("uneven_weeks");
  }
  if (unreadable) cautions.push("unreadable_logs");
  return { rule, chosenBy: rule ? (named ? "you" : "most_repeated_before") : null, before, after, result, leftOut, cautions };
}

/** The results that say something about the two periods. The rest say why there is nothing to say. */
export const GIVEN: ReadonlySet<Result> = new Set(["less", "more", "too_close_to_call"]);

/** What each result is in words. "Less" makes no plain claim about chance: the test assumes an instruction chosen before
 *  looking, and one picked because it was high drops more often than that with no real change. Fixed sentences: none can carry the person's text. */
export const RESULT_SENTENCES: Readonly<Record<Result, string>> = {
  less: "You repeated it in a smaller share of sessions after the change. A gap this size would be unusual for an instruction chosen in advance. It is less unusual for one picked because it was coming up a lot.",
  more: "You repeated it in a larger share of sessions after the change. The gap is bigger than chance usually produces.",
  too_close_to_call: "Too close to call. A gap this size is common by chance, so this does not show a difference. More sessions may settle it.",
  no_logs: "Nothing to compare. No sessions of yours were found in either period.",
  too_few_sessions: `Not enough sessions for a result. Each period needs at least ${MIN_PERIOD_SESSIONS}.`,
  logs_start_too_late: "Cannot tell. No coding tool you used in these periods has a log last used before the earlier period began, so older sessions may have been deleted.",
  nothing_to_compare: `Nothing to compare. No instruction on the list was repeated in ${MIN_SESSIONS} or more sessions in the earlier period.`,
};
export const BY_SESSION = "The result compares the share of sessions, not the totals, because a few long sessions can make up most of a total.";
export const ONE_LOOK = "Each extra date, instruction or number of days you try is another chance for a gap to come up by luck. Choose them before you look.";
export const NOT_A_CAUSE = "This compares what you said in two periods. It does not show that your change caused a difference: the work, the agent or the model may have changed too.";
export const CORRECTIONS_UNTESTED = "Possible corrections are a rough count and were not tested for chance.";
export const CAUTION_SENTENCES: Readonly<Record<Caution, string>> = {
  picked_when_high: "Some drop is expected even if nothing changed. People usually check an instruction, or change something, when it has been coming up a lot, and a bad stretch tends to ease by itself.",
  different_projects: "At least a quarter of your sessions were in different projects in the two periods, which can move the share by itself.",
  different_tools: "At least a quarter of your sessions used a different coding tool in the two periods, which can move the share by itself.",
  different_length: "Your sessions were at least twice as long in one period as in the other. A longer session has more chances to repeat an instruction, so this can move the share by itself.",
  counted_twice: "At least one session ran across the change and counts in both periods, so the two are not fully separate.",
  uneven_weeks: "The two periods can hold different numbers of weekend days. A --days value that is a multiple of 7 avoids that.",
  unreadable_logs: "Some logs or lines could not be read, so either period may be missing sessions. Run `align audit` for the counts.",
};
