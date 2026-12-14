// The audit's measures: possible corrections, the session activity after them, and where they cluster. Pure over
// sessions from read.ts. Every number is an estimate from the person's own turns: nothing here establishes that the
// agent broke a rule. Used only by `align audit`.

import type { Session } from "./read.ts";
import { detectRules, stripPasteBlocks, type CorrectionTheme } from "./rules.ts";

/** A possible correction opens by rejecting or redirecting what the agent just did. */
const REJECTS = /^(?:no\b|nope\b|wait\b|don'?t\b|dont\b|do not\b|stop\b|never\b|instead\b|not (?:that|what|the|like|yet|quite)\b|that'?s (?:not|wrong)\b|thats (?:not|wrong)\b|(?:that|this) is (?:not|wrong)\b|that doesn'?t\b|you (?:missed|forgot|ignored|skipped|didn'?t|broke)\b|i told you\b|it'?s still\b|still (?:failing|broken|wrong)\b|wrong\b|fix\b|redo\b|again\b|undo\b|revert\b)/i;
/** A filler word or a "please" before the point: "Hmm. No, that's wrong." opens with "No". */
const LEAD_IN = /^(?:(?:hmm+|um+|uh+|oh|ok|okay|well|so|please|sorry)\b[\s,.!]*)+/i;
/** Openers that look like a rejection and are not one: thanks and reassurance. */
const ACKNOWLEDGES = /^(?:(?:no|nope)[,.!]?\s+(?:problem|problems|worries|worry|rush|need|thanks|thank you|biggie|big deal|issue|issues|stress|pressure|sweat|that'?s (?:fine|ok|okay|good|great|perfect)|all good|it'?s (?:fine|ok|okay|good))|never ?mind)\b/i;
/** A negative instruction ("do not push without approval") is a correction only when it points back at something the
 *  agent did; on its own it is an instruction for the future. "wait for ..." and "wait until ..." are instructions too. */
const NEGATIVE_INSTRUCTION = /^(?:don'?t|dont|do not|stop|never)\b/i;
const POINTS_BACK = /\b(?:that|again|anymore|any more|still|already|keep|kept|just did|you did|you were|you are|you're)\b/i;
/** "fix", "redo" and "again" open a new request as often as a correction ("fix the typo in the README"), so they
 *  count only when the sentence says the work is being repeated. */
const REPEAT_REQUEST = /^(?:fix|redo|again)\b/i;
const REPEATED = /\b(?:again|still|redo|re-?do|properly|this time)\b/i;
const WAIT_FOR = /^wait[,]?\s+(?:for|until|till|on)\b/i;

export type CorrectionCategory = "style" | "facts" | "redo" | "scope" | "other";
const CATEGORY: [CorrectionCategory, RegExp][] = [
  ["style", /\b(tone|wording|shorter|longer|plainer|simpler|junior|stiff|wordy|em ?dash|format|style|voice|sounds?)\b/i],
  ["facts", /\b(wrong|incorrect|not true|false|stale|missed|forgot|verify|check|inaccurate|source)\b/i],
  ["redo", /\b(fix|again|redo|retry|rewrite|re-?do|start over|revert|undo)\b/i],
  ["scope", /\b(only|just|scope|too much|instead|not what|don'?t|dont|stop|skip|yet|wait)\b/i],
];

const firstSentence = (t: string) => (t.split(/(?<=[.!?])\s+|\n+/)[0] ?? "").trim();

/** Whether a turn's opening reads as rejecting or redirecting earlier work. Exported for the tests. */
export function opensAsCorrection(text: string): boolean {
  const stripped = stripPasteBlocks(text).trim().replace(LEAD_IN, "");
  const first = firstSentence(stripped);
  // A question is not counted ("wait, what does this do?"), unless it opens with a plain no ("no, did you check that?").
  if (first.endsWith("?") && !/^(?:no|nope)\b/i.test(first)) return false;
  if (!REJECTS.test(first) || ACKNOWLEDGES.test(first) || WAIT_FOR.test(first)) return false;
  if (NEGATIVE_INSTRUCTION.test(first)) return /^(?:stop|don'?t|dont)[.!]*$/i.test(first) || POINTS_BACK.test(first);
  if (REPEAT_REQUEST.test(first)) return /^(?:redo|again)[.!]*$/i.test(first) || REPEATED.test(first.replace(REPEAT_REQUEST, ""));
  return true;
}

export interface Correction { session: string; at: number; category: CorrectionCategory; rules: CorrectionTheme[] }

/** Possible corrections in a session: a short typed turn that is not the log's first, comes after the agent produced
 *  something, and opens by rejecting or redirecting. A repeated instruction, a question and an acknowledgement such
 *  as "no problem, thanks" are not counted. These are patterns over the opening words: a "no" that answers the
 *  agent's own question still counts, and a correction phrased another way is missed. `index` is into `s.turns`. */
export function corrections(s: Session): (Correction & { index: number })[] {
  const out: (Correction & { index: number })[] = [];
  s.turns.forEach((t, i) => {
    const text = stripPasteBlocks(t.detectText);
    if (t.first || !t.afterAgent || t.long || !text || !opensAsCorrection(text)) return;
    const category = CATEGORY.find(([, re]) => re.test(text))?.[0] ?? "other";
    out.push({ session: s.id, at: t.at, category, rules: detectRules(text), index: i });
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
  /** Possible corrections: see corrections(). */
  corrections: number;
  byCategory: Record<CorrectionCategory, number>;
  /** Session activity after possible corrections, in minutes, summed per session. It includes time the agent spent
   *  working on its own, and sessions that ran at the same time are each counted, so it is not a person's time. */
  cost: { minutes: number; correctionsCounted: number };
  /** One entry per working folder: two folders with the same name stay separate. */
  byProject: { project: string; sessions: number; corrections: number; perSession: number }[];
}

const zero = (): Record<CorrectionCategory, number> => ({ style: 0, facts: 0, redo: 0, scope: 0, other: 0 });
const r1 = (x: number) => Math.round(x * 10) / 10;

export function measure(sessions: Session[]): Measures {
  const byCategory = zero();
  let total = 0, minutes = 0;
  const proj = new Map<string, { project: string; sessions: number; corrections: number }>();

  for (const s of sessions) {
    const key = s.cwd ?? `name:${s.project}`;
    const p = proj.get(key) ?? { project: s.project, sessions: 0, corrections: 0 };
    p.sessions++;
    proj.set(key, p);

    const cs = corrections(s);
    const isCorr = new Set(cs.map((c) => c.index));
    for (const c of cs) {
      total++; byCategory[c.category]++; p.corrections++;
      let j = c.index + 1;
      while (j < s.turns.length && isCorr.has(j)) j++;
      const end = j < s.turns.length ? s.turns[j].at : (s.activity.at(-1) ?? c.at);
      // Consecutive corrections share one window: count it once, at the first of them.
      if (!isCorr.has(c.index - 1)) minutes += activeMinutes(s.activity, c.at, end);
    }
  }

  return {
    sessions: sessions.length,
    corrections: total,
    byCategory,
    cost: { minutes: Math.round(minutes), correctionsCounted: total },
    byProject: [...proj.values()].map((v) => ({ ...v, perSession: r1(v.corrections / v.sessions) })).sort((a, b) => b.corrections - a.corrections),
  };
}
