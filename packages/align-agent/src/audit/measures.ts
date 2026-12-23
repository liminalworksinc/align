// The audit's measures: possible corrections, the session activity after them, and where they cluster. Pure over
// sessions from read.ts. Every number is an estimate from the person's own turns: nothing here establishes that the
// agent broke a rule. Used only by `align audit`.

import type { Session } from "./read.ts";
import { stripPasteBlocks } from "./rules.ts";

/** Words before the point: "Hmm. No, that's wrong." opens with "No", "ok but you skipped a step" with "you". */
const LEAD_IN = /^(?:(?:hm+|um+|uh+|oh|ugh+|argh+|hey|ok|okay|well|so|but|and|please|sorry|thanks)\b[\s,.!]*)+/i;
/** A refusal. After a question of the agent's it is the answer to it. */
const REFUSES = /^(?:no\b|nope\b|nah\b|wait\b|don't\b|dont\b|do not\b|stop\b|never\b|not (?:yet|now)\b)/i;
/** Openers that look like a refusal and are not one: thanks, reassurance and "I don't know". */
const ACKNOWLEDGES = /^(?:(?:no|nope|nah)[,.!]?\s+(?:no\s+)?(?:problem|problems|worries|worry|rush|need|thanks|thank you|biggie|big deal|issue|issues|stress|pressure|sweat|idea|clue|preference|opinion|not (?:needed|necessary|yet|now)|(?:i'm|i am|we're|we are) (?:good|fine|ok|okay)|all set|that's (?:fine|ok|okay|good|great|perfect)|all good|it's (?:fine|ok|okay|good))|never ?mind)\b/i;
/** A negative instruction ("do not push without approval") is a correction only when it points back at something the
 *  agent did ("don't do that", "never do it again"); on its own it is an instruction for the future. "wait for ..." and
 *  "wait until ..." are instructions too. */
const NEGATIVE_INSTRUCTION = /^(?:don't|dont|do not|stop|never)\b/i;
const POINTS_BACK = /\bthat(?=$|[.,!]| again| any ?more| please)|\b(?:again|any ?more|still|already|keep|kept|just did)\b/i;
const WAIT_FOR = /^wait[,]?\s+(?:for|until|till|on)\b/i;
/** "fix", "redo" and "again" open a new request as often as a correction ("fix the typo in the README"), so they
 *  count only when the sentence says the work is being repeated. */
const REPEAT_REQUEST = /^(?:fix|redo|again)\b/i;
const REPEATED = /\b(?:again|still|redo|re-?do|properly|this time)\b/i;

const FAULT = String.raw`(?:error|problem|issue|bug|failure|message|result)`;
const WORKS = String.raw`(?:work|help|fix|compile|build|load|show|open|run|start|\w+ anything)`;
const FAILS = String.raw`(?:fails|failed|failing|breaks|broke|crash(?:es|ed|ing)|(?:don't|doesn't|didn't|do not|does not|did not) ${WORKS}|(?:not|isn't|aren't) working)`;
/** The same after "still" and "now", where the subject can be plural. */
const FAIL = String.raw`(?:${FAILS}|fail|break|crash|broken)`;
const BAD = String.raw`(?:wrong|incorrect|gone|missing|empty|red|worse|mis\w+)`;
/** What a person says about work that came back wrong. Each is read in the first sentences of a turn, wherever it stands. */
const COMPLAINS: readonly RegExp[] = [
  // the work: "the test still fails", "it's still broken", "same error", "it doesn't work", "that broke the build", "now the tests fail"
  new RegExp(String.raw`(?<!\bi )\bstill (?:${FAIL}|${BAD}|off|too|there|the same|get(?:ting)?|show(?:s|ing)?|isn't|not)\b`, "i"),
  new RegExp(String.raw`^(?:(?:still|again|i get|getting) )?(?:the |exactly the )?same ${FAULT}\b(?!(?: \w+)? (?:for|as|in (?:both|all))\b)|\b${FAULT} (?:is|are) (?:still )?the same\b`, "i"),
  new RegExp(String.raw`^(?:it|this|that|your (?:fix|change))(?:'s| is| has)? (?:just |now |even )?(?:${FAILS}|broken)\b(?! (?:\w+ )?down\b)|^(?:(?:doesn't|didn't|does not|did not) ${WORKS}|not working)\b`, "i"),
  /^(?!.*\bthat (?:do|does)(?:n't| not)\b)(?:the|these|those|your|they)\b[^.,;]*\b(?:don't|doesn't|do not|does not) (?:match|add up|\w+ anything)\b/i,
  new RegExp(String.raw`^now (?:the|my|our|all|it|nothing|everything)\b[^.,;]*\b(?:${FAIL}|(?:is|are|it's) (?:even )?${BAD})\b|^(?!.*\b${FAULT}s? (?:is|are) gone\b).*\b(?:is|are) (?:broken|${BAD}) now\b`, "i"),
  /^(?:the )?(?:tests?|build|ci|lint) (?:is|are) (?:red|failing|broken)\b/i,
  /\b(?:made|makes|is|it's|looks) (?:it |this |that |things )?(?:even |much |way )?worse\b|\b(?:slower|worse|harder|longer|bigger) than (?:before|it was)\b/i,
  /^(?!.*\b(?:what|what's|if|whether|anything|something|nothing|there's|there is|where|says?|said|told|reports?)\b.*\bwrong\b).*\b(?:is|are|was|were|looks?|it's|that's|you're)\b[^.,;]*\b(?:wrong|incorrect)\b|^(?:the )?wrong\b(?!.*\bshould\b)|\b(?:goes|leads?|points?|links?|went|opens?|took|picked|used|changed) (?:to )?the wrong\b/i,
  // the person: "that's not what I had in mind", "these are horrible", "it makes no sense", "I don't like it"
  /^(?:this|that|these|those)(?:'?s| is| are| was| were)?(?: not|n't) (?!(?:needed|necessary|required|important|urgent|possible|clear|bad|yet|a problem|a big deal|an issue)\b)|\b(?:is|it's)(?: not|n't) (?:right|correct|what i)\b/i,
  /^(?:this|that|these|those|it)(?:'s| is| are| looks?) (?:really |so |just |all )?(?:horrible|terrible|awful|useless|ugly)\b|^(?:this|that|it) (?:makes no sense|doesn't make (?:any )?sense)(?! to\b)|\bi (?:(?:really |just )?(?:don't|do not) (?:really )?like|hate) (?:it(?! when)|this|these|that|those)\b/i,
  // what was asked: "I asked for a refactor only", "I said staging, not production", "the opposite of what I said"
  /\bi (?:asked (?:you|for)|told you|meant(?! to\b)|(?:just|only) (?:asked|wanted|said)|(?:didn't|did not|never) (?:ask|say|said|want|mean)(?:ed)?)\b|\bi said (?:the|only|no|not|don't|to)\b|\bi (?:said|wanted) [^.;]*,? not /i,
  /\b(?:not|opposite of|more than|less than) (?:what )?i (?:asked|meant|wanted|said)\b|^(?:the )?other way a?round\b/i,
  // the agent: "you missed a case", "you removed the wrong function", "why did you rename it"
  /^(?:i think )?you(?:'ve| have| just|'re| are)? (?:missed(?! nothing)|forgot|forgotten|ignored|skipped|lost|broke|overwrote|mis(?:read|understood)|over\w+ing|keep \w+ing|(?:did|do|doing) (?:it|that|this) again|(?:removed|deleted|dropped|changed|renamed|moved) (?:my|the (?:wrong|\w+ i)|too much)|didn't)\b/i,
  /^why (?:did|do|have|are) you (?:just |even )?(?:keep|delet|remov|chang|renam|revert|touch|skip|ignor|push|merg|send|sent|commit|overwr|break|broke|mov|rewr|drop|replac|add|not)\w*|^why (?:is|are|does|do)\b.*\b(?:still|now)\b/i,
  // the way back: "put it back", "go back to the previous version", "undo that"
  /\b(?:put|bring|change|switch|roll|turn) (?:it|that|this|them|those|(?:the|my) (?:[\w./'-]+ ){0,3}[\w./'-]+) back\b(?!-| (?:up|end|office|in|into|on|to the)\b)/i,
  /\bgo back to (?:how\b|(?:the|my|your) (?:old|previous|original|earlier|last|first) (?:version|one|way|design|layout|look|text|code|approach)\b)/i,
  /^(?:undo|revert)(?:$|[.,!]|\s+(?:it|that|this|the|my|your|those|these|them|all|everything|what|to)\b)|,\s*(?:undo|revert)(?: (?:it|that|this|them|those|these))?[.!]*$/i,
  // the size and the shape: "too long", "way too complicated", "close, but"
  /^(?:(?:this|that|it)(?:'s| is| looks| feels)? )?(?:(?:way|much|far|a bit|a little) )*too (?!(?:late|early|soon|bad|tired|busy)\b)\w+|^(?:close|almost|nearly|better|not bad)\b,? but\b|^that(?:'s| is) (?:a|the|another) (?:different|other|old)\b/i,
  // a better way: "we already have a helper for this, use it", "actually use Postgres, not SQLite"
  /\balready (?:have|has|exists?|a|an)\b.*\buse (?:it|that|this|those|them)\b|^actually,? (?:use|make|do|put|keep|go with|write|call|run)\b.*\b(?:not|instead)\b/i,
];
/** "If it fails again, call the second endpoint" says what the code should do. */
const CONDITION = /^(?:if|when|whenever|once|in case)\b/i;
/** "Could you put the old text back?" is a request that ends in a question mark. */
const ASKED_NICELY = /^(?:can|could|would|will) you (?:please |just )?/i;

export type CorrectionCategory = "style" | "facts" | "redo" | "scope" | "other";
const CATEGORY: [CorrectionCategory, RegExp][] = [
  ["style", /\b(tone|wording|shorter|longer|plainer|simpler|junior|stiff|wordy|too (?:long|short|complicated)|em ?dash|format|style|voice|sounds?)\b/i],
  ["facts", /\b(wrong|incorrect|not true|false|stale|missed|forgot|verify|check|inaccurate|source)\b/i],
  ["redo", /\b(fix|again|redo|retry|rewrite|re-?do|start over|revert|undo|back|still|broke)\b/i],
  ["scope", /\b(only|just|scope|too much|instead|not what|don't|dont|stop|skip|yet|wait|asked)\b/i],
];

const SENTENCES_READ = 3;

/** Whether a turn reads as rejecting or redirecting the work before it: it opens with a refusal, or one of its first
 *  sentences says the work came back wrong. `answering` says the agent's last message ended in a question: then a
 *  refusal is the answer to it, and only a complaint counts. */
export function readsAsCorrection(text: string, answering = false): boolean {
  const parts = stripPasteBlocks(text).split(/(?<=[.!?])\s+|\n+/).map((x) => x.trim().replace(LEAD_IN, "")).filter(Boolean);
  const complains = (s: string) => {
    const nicely = ASKED_NICELY.test(s);
    if (CONDITION.test(s) || (s.endsWith("?") && !nicely && !/^why\b/i.test(s))) return false;
    const said = s.replace(ASKED_NICELY, "");
    return COMPLAINS.some((re) => re.test(said));
  };
  const first = parts[0] ?? "";
  // The words after a "no," are read on their own as well: "no, you removed the wrong route".
  if (parts.slice(0, SENTENCES_READ).some((s) => !ACKNOWLEDGES.test(s) && (complains(s) || complains(s.replace(/^(?:no|nope|stop|wait)\b[\s,.!]*/i, ""))))) return true;
  // A question is not counted ("wait, what does this do?"), unless it opens with a plain no ("no, did you check that?").
  if (answering || (first.endsWith("?") && !/^(?:no|nope)\b/i.test(first))) return false;
  if (REPEAT_REQUEST.test(first)) return /^(?:redo|again)[.!]*$/i.test(first) || REPEATED.test(first.replace(REPEAT_REQUEST, ""));
  if (/^instead\b/i.test(first)) return !/\bshould\b/i.test(first);
  if (/^not (?:that(?! it\b)|what|the|like|quite)\b|^that doesn't\b(?! (?:matter|mean|bother|need))|^stop \w+ing\b/i.test(first)) return true;
  if (!REFUSES.test(first) || ACKNOWLEDGES.test(first) || WAIT_FOR.test(first)) return false;
  return !NEGATIVE_INSTRUCTION.test(first) || /^(?:stop|don't|dont)[.!]*$/i.test(first) || POINTS_BACK.test(first);
}

export interface Correction { session: string; at: number; category: CorrectionCategory }

/** Possible corrections in a session: a short typed turn that is not the log's first, comes after the agent produced
 *  something, and rejects or redirects it. A repeated instruction, a question, an acknowledgement such as "no problem,
 *  thanks" and a plain "no" to the agent's own question are not counted. These are word patterns: some are ordinary
 *  replies, and a correction phrased another way is missed. `index` is into `s.turns`. */
export function corrections(s: Session): (Correction & { index: number })[] {
  const out: (Correction & { index: number })[] = [];
  s.turns.forEach((t, i) => {
    if (t.first || !t.afterAgent || t.long || !t.detectText || !readsAsCorrection(t.detectText, t.agentAsked)) return;
    const category = CATEGORY.find(([, re]) => re.test(t.detectText))?.[0] ?? "other";
    out.push({ session: s.id, at: t.at, category, index: i });
  });
  return out;
}

/** How the pattern did when the turns it counted in one person's logs were read by hand, and 150 of the turns it had not
 *  counted, before it was tuned on them. This package's README says how that was done and what a later reading found. */
export const CHECKED_BY_HAND = { read: 18, corrections: 13, others_read: 150, missed: 7 } as const;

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
