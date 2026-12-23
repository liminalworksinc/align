// Discovering the instructions a person keeps restating, from their own words. Each turn is read clause by clause
// (statements.ts); statements that say the same about the same thing are one instruction, and one stated in three or more
// sessions is repeated. Used only by `align audit`.

import type { Session } from "./read.ts";
import { THING_LABELS, statements, type Says, type Statement } from "./statements.ts";

const STOP = new Set(["the", "a", "an", "to", "of", "and", "or", "in", "on", "for", "it", "this", "that", "is", "are", "be", "me", "my", "i", "you", "u", "your", "we", "with", "at", "as", "so", "if", "then", "just", "please", "pls", "plz", "n", "all", "any", "from", "by", "into", "about", "what", "when", "before", "after", "up", "out", "its", "has", "have", "do", "will", "can", "should", "would", "also", "too", "very", "really", "here", "there", "them", "they", "he", "she", "him", "her", "our", "us", "dont", "not", "never", "no", "stop", "avoid", "without"]);
// Crude but consistent: "quote", "quoted", "quotes" and "quoting" all reduce to "quot".
const stem = (w: string) => (w.length > 4 ? w.replace(/(?:ing|ed|es|s)$/, "").replace(/e$/, "") : w) || w;
const contentWords = (sentence: string): Set<string> =>
  new Set(sentence.toLowerCase().replace(/['’]/g, "").replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter((w) => w.length > 2 && !STOP.has(w)).map(stem));

/** How much of an instruction's own words a later correction holds ("nope, you quoted a refund amount again"). */
const touches = (rule: Set<string>, correction: Set<string>) => {
  let inter = 0;
  for (const x of rule) if (correction.has(x)) inter++;
  return inter / Math.max(1, Math.min(rule.size, correction.size)) >= 0.6;
};

export const MIN_SESSIONS = 3;

const within = (a: string[], b: string[]) => a.length > 0 && a.every((x) => b.includes(x));
const sameSet = (a: string[], b: string[]) => a.length === b.length && within(a, b);
const sameAct = (a: string, b: string) => a === b || a === "*" || b === "*";

/** Whether two statements say the same about the same thing. A prohibition must name the same thing, not only share a
 *  verb: "don't change the header" and "don't change the colours" are two instructions. */
export function agree(a: Says, b: Says): boolean {
  if (a.not !== b.not) { const [no, use] = a.not ? [a, b] : [b, a]; return sameAct(no.act, "use") && sameSet(no.thing, use.instead); }
  if (!sameAct(a.act, b.act)) return false;
  if (!a.thing.length || !b.thing.length) return !a.thing.length && !b.thing.length && a.act === b.act;
  if (!a.not) return within(a.thing, b.thing) || within(b.thing, a.thing);
  const shared = a.thing.filter((x) => b.thing.includes(x)).length;
  return a.thing.at(-1) === b.thing.at(-1) && shared / new Set([...a.thing, ...b.thing]).size >= 0.5;
}

export interface DiscoveredRule {
  /** The code-written label when there is one, else the shortest clause that states it, clipped (the person's own
   *  words). */
  label: string;
  known: boolean;
  /** Up to three of the sentences that state it, newest first: the person's own words, for --show-text only. */
  examples: string[];
  sessions: number;
  statements: number;
  /** Possible corrections (see corrections() in measures.ts) that touch the rule after its first statement. A
   *  possible correction is the person's reaction, not proof the agent broke the rule. */
  laterCorrections: number;
  /** Ids of the sessions the rule was stated in, so the instruction-file check can keep to those sessions' folders. */
  sessionIds: string[];
}

interface Said extends Statement { session: string; at: number }

/** The instructions stated in three or more sessions. `isCorrection(sessionId, turnIndex)` marks the turns that are
 *  possible corrections (from measures.ts), so they are counted separately from the rule's statements. */
export function discoverRules(sessions: Session[], isCorrection: (sessionId: string, index: number) => boolean): DiscoveredRule[] {
  const said: Said[] = sessions.flatMap((s) => s.turns.flatMap((t) => statements(t.detectText).map((d) => ({ ...d, session: s.id, at: t.at }))));
  const count = (of: Said[]) => new Set(of.map((x) => x.session)).size;
  const groups: { label: string | null; of: Said[] }[] = [];

  const labelled = new Map<string, Said[]>();
  const open: Said[] = [];
  for (const x of said) if (x.label) labelled.set(x.label, [...(labelled.get(x.label) ?? []), x]); else if (x.says) open.push(x);
  // The rest by what they say. Each instruction is gathered around one clear statement of it, the one most others agree
  // with, so a chain of near matches cannot join two different ones.
  const byWord = new Map<string, Said[]>();
  const key = (s: Says) => (s.thing.length ? s.thing : [`(${s.act})`]);
  for (const x of open) for (const w of new Set([...key(x.says!), ...x.says!.instead])) byWord.set(w, [...(byWord.get(w) ?? []), x]);
  // A plain request joins a labelled thing: "install it with pnpm" next to "use pnpm, not npm".
  const taken = new Set<Said>();
  for (const [label, of] of labelled) {
    const named = THING_LABELS.includes(label) ? of[0].says! : null;
    const more = named ? (byWord.get(named.thing[0]) ?? []).filter((x) => sameSet(x.says!.thing, named.thing) && agree(x.says!, named)) : [];
    for (const x of more) taken.add(x);
    groups.push({ label, of: [...of, ...more] });
  }
  for (;;) {
    let best: Said[] = [];
    const tried = new Set<string>();
    for (const seed of open) {
      if (!seed.strong || taken.has(seed)) continue;
      const id = JSON.stringify(seed.says);
      if (tried.has(id)) continue;
      tried.add(id);
      const near = [...new Set(key(seed.says!).concat(seed.says!.instead).flatMap((w) => byWord.get(w) ?? []))].filter((x) => !taken.has(x) && agree(seed.says!, x.says!));
      // Around "leave the config alone", one kind of action only: "don't log it" and "don't commit it" are not one rule.
      const acts = seed.says!.act === "*" ? [...new Set(near.map((x) => x.says!.act))] : [seed.says!.act];
      for (const act of acts) {
        const of = near.filter((x) => sameAct(x.says!.act, act));
        if (count(of) > count(best) || (count(of) === count(best) && of.length > best.length)) best = of;
      }
    }
    if (count(best) < MIN_SESSIONS) break;
    for (const x of best) taken.add(x);
    // "Use X" and "use X for the tests" share a word. That is one instruction only when X alone is what several of them
    // name, or when three of them name more than X.
    const alone = best.filter((x) => x.says!.thing.length <= 1);
    if (best[0].says!.not || alone.length >= 2 || count(best.filter((x) => !alone.includes(x))) >= MIN_SESSIONS) groups.push({ label: null, of: best });
  }

  const wrong = sessions.flatMap((s) => s.turns.flatMap((t, i) => (isCorrection(s.id, i) ? [{ at: t.at, text: t.detectText }] : [])));
  const out: DiscoveredRule[] = [];
  for (const { label, of } of groups) {
    // At least two of them clear and, in the person's own words, about the same place: "don't use the logo with the
    // shadow" and "don't use a logo in the email" are two requests.
    const strong = of.filter((x) => x.strong);
    const places = label === null ? [...new Set(strong.map((x) => x.place))].map((at) => strong.filter((x) => x.place === at)) : [strong];
    if (count(of) < MIN_SESSIONS || Math.max(...places.map(count)) < 2) continue;
    const first = Math.min(...of.map((x) => x.at));
    const shortest = strong.map((x) => x.clause).sort((a, b) => a.length - b.length)[0];
    const words = [...new Set(label === null ? [shortest] : of.map((x) => x.clause))].map(contentWords);
    const about = (text: string) => text.split(/(?<=[.!?])\s+|\n+/).some((x) => { const w = contentWords(x); return words.some((rule) => touches(rule, w)); });
    out.push({
      label: label ?? (shortest.length > 70 ? `${shortest.slice(0, 67)}...` : shortest),
      known: label !== null,
      examples: [...new Set([...of].sort((a, b) => b.at - a.at).map((x) => (x.sentence.length > 160 ? x.clause : x.sentence)))].slice(0, 3),
      sessions: count(of),
      statements: of.length,
      laterCorrections: wrong.filter((c) => c.at > first && about(c.text)).length,
      sessionIds: [...new Set(of.map((x) => x.session))],
    });
  }
  return out.sort((a, b) => b.statements - a.statements || b.sessions - a.sessions);
}
