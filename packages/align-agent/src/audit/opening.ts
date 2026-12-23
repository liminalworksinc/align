// The block that opens `align audit`: what the person's agents used and what the person kept telling them, over the same
// days, then one thing to try first and the command that checks it. It is made to be pasted to a colleague, so it holds
// numbers, dates, tool names and words written here: no folder, no person, nothing the person typed. The only words in
// it that change are the label of a Target, which is always one of LABELS. No network, no model: string work only.

import { BLOAT_TOKENS } from "../supervision/engine/mc-thresholds.ts";
import { CHECKED_BY_HAND } from "./measures.ts";
import type { Standing, Target } from "./target.ts";
import type { Spend } from "./usage.ts";

/** What a report covers: a number of days up to now, or the sessions the person spoke in most recently. */
export type Window = { days: number } | { last: number };
export const DEFAULT_DAYS = 30;

export interface Facts {
  window: Window;
  /** The day of the run, YYYY-MM-DD. */
  today: string;
  /** Sessions the person typed in, their turns there, and how many of those may be corrections. */
  sessions: number;
  turns: number;
  corrections: number;
  /** The labelled instruction repeated most, what the instruction files say of it, and how many more came back in the
   *  person's own words. */
  target: Target | null;
  standing: Standing;
  /** The day from which a comparison with today could show that the person says it less ("Jan 6"). Null when they said it
   *  too seldom for that. */
  checkOn: string | null;
  ownWords: number;
  /** Null when the logs hold no token counts. */
  spend: Spend | null;
}

export const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
const usd = (n: number) => (n < 0.005 ? "less than $0.01" : n.toLocaleString("en-US", { style: "currency", currency: "USD" }));
const share = (part: number, whole: number) => {
  const p = (100 * part) / whole;
  return p < 1 ? "less than 1%" : p > 99 && p < 100 ? "over 99%" : `${Math.round(p)}%`;
};
const CONTEXT = BLOAT_TOKENS.toLocaleString("en-US");
const TOOLS = { claude: "Claude Code", codex: "Codex" } as const;

/** What the agents used. Nothing at all when the logs do not say: a missing count is not zero. */
function used({ spend: s, window }: Facts): string[] {
  if (!s) return [];
  const where = plural(s.sessions, "session");
  if (s.unpriced.requests === s.requests) return [`Your agents made ${plural(s.requests, "request")} in ${where}. None of them has a list price, so there is no total.`];
  const tools = (["claude", "codex"] as const).filter((t) => s.byTool[t].requests);
  const paid = tools.filter((t) => s.byTool[t].usd).map((t) => `${TOOLS[t]} ${usd(s.byTool[t].usd)}`).join(", ");
  const split = tools.length === 1 ? `, all in ${TOOLS[tools[0]]}` : paid && `: ${paid}`;
  const out = [`Your agents used ${usd(s.usd)} at list price in ${where}${split}.`];
  if ("days" in window && !s.typedSessions) out.push("  You typed in none of them.");
  else if (s.typedSessions < s.sessions) out.push(`  You typed in ${s.typedSessions.toLocaleString("en-US")} of those sessions.${s.usd ? ` ${s.typedSessions === 1 ? "It holds" : "They hold"} ${share(s.typedUsd, s.usd)} of the spend.` : ""}`);
  if (s.large.usd) out.push(`  ${usd(s.large.usd)} (${share(s.large.usd, s.usd)}) went to ${plural(s.large.requests, "request")} that ${s.large.requests === 1 ? "" : "each "}sent more than ${CONTEXT} tokens of context.`);
  const n = s.unpriced.requests;
  if (n) out.push(`  ${plural(n, "request")}${s.unpriced.autoReview ? " (codex-auto-review)" : ""} ${n === 1 ? "has no list price and is" : "have no list price and are"} not in the total.`);
  return out;
}

/** What the person kept telling their agents. */
function said({ sessions, turns, corrections, target, standing, ownWords }: Facts): string[] {
  if (!sessions) return [];
  const yours = `your ${plural(turns, "turn")} in ${plural(sessions, "session")}`;
  if (!target && !ownWords && !corrections) return [`${sessions < 3 ? "No correction" : "No repeated instruction and no correction"} was found in ${yours}. The audit looks for patterns and can miss some.`];
  const out: string[] = [];
  if (target) {
    out.push(`You gave one instruction ${plural(target.statements, "time")}, in ${plural(target.sessions, "session")}: ${target.label}.`);
    const checked = `  ${plural(standing.checked, "instruction file was", "instruction files were")} checked`;
    out.push(standing.mentions ? `${checked}: ${plural(standing.mentions, "line")}${standing.checked === 1 ? "" : ` in ${standing.files} of them`} already ${standing.mentions === 1 ? "says" : "say"} it.`
      : standing.checked ? `${checked}, and no line in ${standing.checked === 1 ? "it" : "them"} says so.`
      : "  No instruction file was found to check.");
  } else out.push(ownWords ? `${plural(ownWords, "instruction")} in your own words came back in 3 or more sessions.` : "No instruction was found in 3 or more sessions.");
  if (corrections) {
    const every = Math.round(sessions / corrections), per = corrections / sessions;
    const rate = every > 1 ? `one in every ${every} sessions` : `${per < 1.5 ? "one" : Math.round(per)} in every session`;
    out.push(`${corrections.toLocaleString("en-US")} of your turns may be ${corrections === 1 ? "a correction" : "corrections"}${corrections < 3 ? "" : `, about ${rate} you typed in`}.`);
    out.push(`  Checked by hand in one person's logs, about ${Math.round((10 * CHECKED_BY_HAND.corrections) / CHECKED_BY_HAND.read)} in 10 of these were corrections, and at least as many others were missed.`);
  } else out.push(`No correction was found in ${yours}.`);
  return out;
}

export interface Advice { change: string; check: string }

/** The flag that makes another run cover what this one does. */
export const sameWindow = (w: Window) => ("last" in w ? ` --last ${w.last}` : w.days === DEFAULT_DAYS ? "" : ` --days ${w.days}`);
/** The report by folder and model has no --last. */
export const byFolder = (w: Window) => `align audit --spend --window ${"days" in w ? w.days : DEFAULT_DAYS}d`;
const RULE_FILES = "in CLAUDE.md or AGENTS.md";
const NOT_READ = "Some instruction files were not read, so look there first.";
const IF_LOADED = "If they do, try a hook or a guardrail that checks it: align supervise --help";
const NOTICE = "notice whether you still have to say it. You said it in too few sessions for a before and after comparison to show a drop.";
/** The label is the code's reading of what the person typed, so they read their own sentences before it becomes a rule. */
const readFirst = (w: Window) => `read what you said with align audit${sameWindow(w)} --show-text`;
/** "Ask before acting" written down as it stands asks for a question before everything. */
const whatToAsk = (w: Window) => `${readFirst(w)}, then write down ${RULE_FILES} what to ask you about.`;

/** The advice that names no instruction, for a report over `w`. */
const plain = (w: Window) => ({
  context: {
    change: `start a new session, or compact, before the context passes ${CONTEXT} tokens.`,
    check: "a week from now, run align audit --days 7 and compare that share.",
  },
  ownWords: {
    change: `read what you keep repeating with align audit${sameWindow(w)} --show-text, and write it once ${RULE_FILES}.`,
    check: "a week from now, run align audit --days 7 --show-text and see whether it is still there.",
  },
  corrections: {
    change: `read those turns with align audit${sameWindow(w)} --show-text, and write down ${RULE_FILES} what you correct more than once.`,
    check: "a week from now, run align audit --days 7 and compare how often it happens.",
  },
  spend: {
    change: `see which folders and models it went to with ${byFolder(w)}`,
    check: "a week from now, run align audit --spend --window 7d and compare the same lines.",
  },
}) satisfies Record<string, Advice>;

/** Everything the advice can say that names no instruction. The JSON check sets these aside with the labels, so a person
 *  who pasted this report into a session is not mistaken for a leak. */
export const adviceSentences = (w: Window): string[] => [NOT_READ, IF_LOADED, NOTICE, whatToAsk(w), readFirst(w), ...Object.values(plain(w)).flatMap((a) => [a.change, a.check])];

/** One thing to try, chosen from the person's own numbers, and the command that checks it later. Null when
 *  nothing in them points anywhere. It is worded as something to try: the counts do not show that it will help. */
export function tryFirst(f: Facts): Advice | null {
  const { spend: s, target, standing, corrections, sessions } = f;
  const advice = plain(f.window);
  if (s && s.large.usd >= 1 && s.large.usd >= 0.05 * s.usd) return advice.context;
  if (target) return {
    change: standing.mentions
      ? `check that your agents load the file that says "${target.label}". ${IF_LOADED}`
      : `${target.label === "ask before acting" ? whatToAsk(f.window) : `${readFirst(f.window)}, then write "${target.label}" once ${RULE_FILES}.`}${standing.unreadable || standing.notRead || standing.foldersSkipped ? ` ${NOT_READ}` : ""}`,
    check: f.checkOn ? `on ${f.checkOn}, run align audit --since ${f.today} --rule "${target.label}"` : NOTICE,
  };
  if (f.ownWords) return advice.ownWords;
  if (corrections >= 3 && corrections >= sessions / 5) return advice.corrections;
  return s && s.usd >= 1 ? advice.spend : null;
}

/** The block after its heading, blank lines included. */
export function openingLines(f: Facts): string[] {
  const advice = tryFirst(f);
  return [
    ...used(f), ...said(f), "",
    ...(advice ? [`Try first: ${advice.change}`, `Check it: ${advice.check}`, ""] : []),
    "The lines above name no folder and no person and quote nothing you wrote, so you can paste them.",
  ];
}
