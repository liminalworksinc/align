// The audit's measures: corrections, the active time after them, rules that did not stick, and where the rework
// lives. Pure over sessions from read.ts. Every number is an estimate and carries the count it rests on.
// Used only by `align audit`.

import type { Session } from "./read.ts";
import { DIRECTIVE, RULE_LABELS, detectRules, stripPasteBlocks, type CorrectionTheme } from "./rules.ts";

/** A correction opens by rejecting or redirecting what the agent just did. The wider DIRECTIVE gate in rules.ts also
 *  matches new requests ("I need", "use the"), which are not corrections, so it is not used on its own here. */
const REJECTS = /^(?:no\b|nope\b|wait\b|don'?t\b|dont\b|do not\b|stop\b|actually\b|instead\b|not (?:that|what|the|like|yet)\b|that'?s not\b|thats not\b|that doesn'?t\b|why (?:are|did|is|would|didn'?t)\b|you (?:missed|forgot|ignored|skipped|didn'?t)\b|wrong\b|fix\b|redo\b|again\b|undo\b|revert\b|did (?:u|you)\b)/i;

export type CorrectionCategory = "style" | "facts" | "redo" | "scope" | "other";
const CATEGORY: [CorrectionCategory, RegExp][] = [
  ["style", /\b(tone|wording|shorter|longer|plainer|simpler|junior|stiff|wordy|em ?dash|format|style|voice|sounds?)\b/i],
  ["facts", /\b(wrong|incorrect|not true|false|stale|missed|forgot|verify|check|inaccurate|source)\b/i],
  ["redo", /\b(fix|again|redo|retry|rewrite|re-?do|start over|revert|undo)\b/i],
  ["scope", /\b(only|just|scope|too much|instead|not what|don'?t|dont|stop|skip|yet|wait)\b/i],
];

const firstSentence = (t: string) => (t.split(/(?<=[.!?])\s+|\n+/)[0] ?? "").trim();

export interface Correction { session: string; at: number; category: CorrectionCategory; rules: CorrectionTheme[] }

/** Corrections in a session: a short typed turn, not the first, that opens by rejecting or redirecting, or that
 *  enforces a known rule under the DIRECTIVE gate. */
export function corrections(s: Session): (Correction & { index: number })[] {
  const out: (Correction & { index: number })[] = [];
  s.turns.forEach((t, i) => {
    const text = stripPasteBlocks(t.detectText);
    if (i === 0 || t.long || !text) return;
    const rules = detectRules(text);
    const opens = REJECTS.test(firstSentence(text));
    if (!opens && !(rules.length && DIRECTIVE.test(firstSentence(text)))) return;
    const category = CATEGORY.find(([, re]) => re.test(text))?.[0] ?? "other";
    out.push({ session: s.id, at: t.at, category, rules, index: i });
  });
  return out;
}

const IDLE_CAP_MS = 5 * 60_000;

/** Active minutes in [from, to): gaps between consecutive activity timestamps, gaps over five minutes dropped. */
export function activeMinutes(activity: number[], from: number, to: number): number {
  let ms = 0;
  let prev = from;
  for (const t of activity) {
    if (t <= from) continue;
    if (t >= to) break;
    const gap = t - prev;
    if (gap <= IDLE_CAP_MS) ms += gap;
    prev = t;
  }
  const tail = to - prev;
  if (Number.isFinite(tail) && tail > 0 && tail <= IDLE_CAP_MS) ms += tail;
  return ms / 60_000;
}

export interface Measures {
  sessions: number;
  corrections: number;
  byCategory: Record<CorrectionCategory, number>;
  /** Active minutes after corrections, with the count of corrections it rests on. */
  cost: { minutes: number; correctionsCounted: number };
  /** Rules from the fixed list stated in 3 or more sessions, with corrections on the same rule after its first statement. */
  rules: { rule: CorrectionTheme; label: string; sessions: number; laterBreaks: number; breakSessions: string[] }[];
  byProject: { project: string; sessions: number; corrections: number; perSession: number }[];
}

const zero = (): Record<CorrectionCategory, number> => ({ style: 0, facts: 0, redo: 0, scope: 0, other: 0 });
const r1 = (x: number) => Math.round(x * 10) / 10;

export function measure(sessions: Session[]): Measures {
  const byCategory = zero();
  let total = 0, minutes = 0;
  const ruleSessions = new Map<CorrectionTheme, Map<string, number>>(); // rule -> session -> first time stated there
  const ruleCorrections: { rule: CorrectionTheme; session: string; at: number }[] = [];
  const proj = new Map<string, { sessions: number; corrections: number }>();

  for (const s of sessions) {
    const p = proj.get(s.project) ?? { sessions: 0, corrections: 0 };
    p.sessions++;
    proj.set(s.project, p);

    // Every statement of a known rule, in any human turn (long dispatched prompts included).
    for (const t of s.turns) for (const theme of detectRules(t.detectText)) {
      const m = ruleSessions.get(theme) ?? new Map();
      if (!m.has(s.id) || m.get(s.id)! > t.at) m.set(s.id, t.at);
      ruleSessions.set(theme, m);
    }

    const cs = corrections(s);
    const isCorr = new Set(cs.map((c) => c.index));
    for (const c of cs) {
      total++; byCategory[c.category]++; p.corrections++;
      let j = c.index + 1;
      while (j < s.turns.length && isCorr.has(j)) j++;
      const end = j < s.turns.length ? s.turns[j].at : (s.activity.at(-1) ?? c.at);
      // Consecutive corrections share one window: count it once, at the first of them.
      if (!isCorr.has(c.index - 1)) minutes += activeMinutes(s.activity, c.at, end);
      for (const rule of c.rules) ruleCorrections.push({ rule, session: s.id, at: c.at });
    }
  }

  const rules: Measures["rules"] = [];
  for (const [rule, m] of ruleSessions) {
    if (m.size < 3) continue;
    const first = Math.min(...m.values());
    const breaks = ruleCorrections.filter((c) => c.rule === rule && c.at > first && !(m.get(c.session) === c.at && c.at === first));
    rules.push({ rule, label: RULE_LABELS[rule], sessions: m.size, laterBreaks: breaks.length, breakSessions: [...new Set(breaks.map((b) => b.session))] });
  }
  rules.sort((a, b) => b.laterBreaks - a.laterBreaks || b.sessions - a.sessions);

  return {
    sessions: sessions.length,
    corrections: total,
    byCategory,
    cost: { minutes: Math.round(minutes), correctionsCounted: total },
    rules,
    byProject: [...proj].map(([project, v]) => ({ project, ...v, perSession: r1(v.corrections / v.sessions) })).sort((a, b) => b.corrections - a.corrections),
  };
}
