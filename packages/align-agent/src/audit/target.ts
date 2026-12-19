// Which rule `align audit` points at, what the instruction-file check found for it, the one change to try, and the
// check that keeps the person's own words out of the JSON output. No network, no model: types and string work only.

import type { DiscoveredRule } from "./discover.ts";

export interface Target {
  /** Always a label the code wrote (a habit family or the fixed rule list), never the person's sentence. */
  label: string;
  sessions: number;
  statements: number;
  /** Possible corrections touching the rule after its first statement: the person's reactions, not proven breaks. */
  laterCorrections: number;
  /** The sessions the rule was stated in. */
  sessionIds: string[];
}

/** The rule the person restates most, from the ones with a code-written label. Null when nothing stands out. */
export function pickTarget(discovered: DiscoveredRule[]): Target | null {
  const r = discovered.filter((d) => d.known).sort((a, b) => b.statements - a.statements || b.sessions - a.sessions)[0];
  return r ? { label: r.label, sessions: r.sessions, statements: r.statements, laterCorrections: r.laterCorrections, sessionIds: r.sessionIds } : null;
}

/** What the instruction-file check found: how many files were read, how many of them have a line matching the target
 *  rule's keywords, how many such lines, how many files exist but could not be read, how many were left unread on
 *  purpose (a link that leads outside the folder it was found in, not a regular file, or over the size limit), and
 *  how many session folders were not looked in at all (on a mounted volume, or beyond the limit). */
export interface Standing { files: number; mentions: number; checked: number; unreadable: number; notRead: number; foldersSkipped: number }

/** Keywords for each label the code can pick as a target. One pattern per label, matched line by line against
 *  instruction-file text. A keyword match, not proof the file states the rule the same way. */
const STANDING_PATTERNS: Readonly<Record<string, RegExp>> = {
  "verify before relying on it": /\b(?:verif(?:y|ied|ication)|check before|at (?:the|its) (?:source|issuer)|before (?:asserting|claiming))\b/i,
  "ask before acting": /\b(?:ask (?:me )?(?:first|before)|check with me|wait for (?:my|a|an) (?:go|ok|okay|approval|word)|without (?:asking|approval|permission))\b/i,
  "keep AI attribution out of commits and PRs": /\b(?:co-authored-by|AI attribution|attribution (?:footer|line|trailer)|generated with)\b/i,
  "don't send, post or push without a go": /\b(?:(?:don['’]?t|do not|never)\s+(?:send|post|push|publish|merge|deploy)\b|without (?:a |an |my |explicit )?(?:go|approval|permission)\b|only (?:on|with|after) (?:my|an?|explicit) (?:explicit )?(?:go|approval))/i,
  "no em dashes or AI-sounding writing": /\bem[- ]?dash(?:es)?\b|\bAI[- ]sounding\b/i,
  "work from the sources I gave you": /\b(?:sources? (?:I|we) (?:gave|provided|supplied|shared)|supplied sources?|(?:don['’]?t|do not|never) (?:invent|make up|fabricate)|only (?:use|cite) (?:the )?(?:sources|material|documents) (?:provided|given|supplied))\b/i,
  "a plan means a plan, not an implementation": /\bplan (?:mode|only|first)\b|\bplan means\b|\b(?:don['’]?t|do not) (?:implement|write code|build|start coding) (?:yet|until|before)\b/i,
};

/** Lines in instruction-file text that match the target rule's keywords. A label with no pattern matches nothing. */
export function standingMentions(target: Target, text: string): number {
  const re = STANDING_PATTERNS[target.label];
  return re ? text.split("\n").filter((l) => re.test(l)).length : 0;
}

/** Every label that can become a target has a pattern; checked by a test so a new label cannot be added without one. */
export const STANDING_LABELS: readonly string[] = Object.keys(STANDING_PATTERNS);

/** Rule discovery was tuned on very few people's logs: said plainly wherever results are shown. */
export const DISCOVERY_CAVEAT = "Rule discovery was tuned on very few people's logs and may miss rules you state in your own way.";

const times = (n: number) => `${n} ${n === 1 ? "time" : "times"}`;

/** The one change to try, from this fixed table. Written in code; no model is asked. The only variable text is a
 *  label from STANDING_LABELS and numbers: a label from anywhere else is replaced with a generic phrase, so the
 *  sentence can never carry the person's words. It is a hypothesis to test, worded as one: a keyword match in an
 *  instruction file does not show that the file applied to those sessions or that the agent loaded it. */
const NOTHING_STANDS_OUT = ["No rule stands out in these sessions, so there is nothing to change yet.", "Run it again over a longer window with --days 30."];
const CHECK_AND_ENFORCE = ["Check whether those files apply to the agents doing this work.", "If they do, try enforcing it at the point of action: a hook that checks it before the agent stops, or a guardrail (see `align supervise --help`)."];
const RUN_AGAIN = "After ten new sessions, run `align audit --since` with the date of your change to see whether you repeat it less.";
const NOT_READ = "Some instruction files were not read, so look there first.";
const WRITE_ONCE = "If it is not written down anywhere, try writing it once in CLAUDE.md or AGENTS.md.";
/** The fixed sentences of the change to try. The JSON check sets these aside with the labels, so a person who pasted
 *  this audit's own advice into a session is not mistaken for a leak. */
export const CHANGE_SENTENCES: readonly string[] = [...NOTHING_STANDS_OUT, ...CHECK_AND_ENFORCE, RUN_AGAIN, NOT_READ, WRITE_ONCE];

export function changeToTry(target: Target | null, standing: Standing): string {
  if (!target) return NOTHING_STANDS_OUT.join(" ");
  const q = STANDING_LABELS.includes(target.label) ? `"${target.label}"` : "one instruction";
  const said = `You repeated ${q} ${times(target.statements)} across ${target.sessions} ${target.sessions === 1 ? "session" : "sessions"}`;
  if (standing.mentions > 0) {
    return `${said}, and similar wording is on ${standing.mentions} ${standing.mentions === 1 ? "line" : "lines"} in ${standing.files} of your instruction files. ${CHECK_AND_ENFORCE.join(" ")} ${RUN_AGAIN}`;
  }
  const gaps = standing.unreadable || standing.notRead || standing.foldersSkipped ? ` ${NOT_READ}` : "";
  return `${said}, and it was not found in the ${standing.checked} instruction ${standing.checked === 1 ? "file" : "files"} checked.${gaps} ${WRITE_ONCE} ${RUN_AGAIN}`;
}

/** Where the person's own text appears in a result that is about to be printed as JSON; empty means nowhere.
 *  Findings name the place and the kind, never the text. Three independent checks:
 *  1. every key is one the schema lists, so the person's text cannot arrive as a key;
 *  2. every string value is allowed vocabulary;
 *  3. in the string values only (keys are fixed by check 1, so a person who typed a key's name is not a false alarm),
 *     with the code's fixed labels and fixed sentences removed first, no rule in their own words and no 20+ character
 *     sentence of any of their turns appears. Only the fixed parts of the change to try are removed: whatever else it
 *     holds is scanned like any other value. */
export function freeTextFindings(result: unknown, schema: { keys: ReadonlySet<string>; allowed: (s: string) => boolean; fixedLabels: readonly string[] }, theirWords: { discoveredLabels: string[]; turnTexts: string[] }): string[] {
  const f: string[] = [];
  const values: string[] = [];
  const walk = (v: unknown, path: string) => {
    if (typeof v === "string") { values.push(v); if (!schema.allowed(v)) f.push(`${path} holds text that is not a code label`); }
    else if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${path}[${i}]`));
    else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) {
      const at = path ? `${path}.${k}` : k;
      if (!schema.keys.has(k)) f.push(`a key under ${path || "the top level"} is not in the schema`);
      else walk(x, at);
    }
  };
  walk(result, "");
  let lower = values.join("\n").toLowerCase();
  for (const s of [...schema.fixedLabels].sort((a, b) => b.length - a.length)) lower = lower.split(s.toLowerCase()).join(" ");
  if (theirWords.discoveredLabels.some((l) => { const core = l.replace(/\.\.\.$/, "").trim().toLowerCase(); return core.length >= 6 && lower.includes(core); })) {
    f.push("a rule in the person's own words is present");
  }
  const leaked = theirWords.turnTexts.some((t) => t.split(/(?<=[.!?])\s+|\n+/).some((sent) => {
    // Trailing punctuation dropped, so text copied without its full stop is still caught.
    const s = sent.trim().toLowerCase().replace(/[\s.!?,;:]+$/, "");
    return s.length >= 20 && lower.includes(s);
  }));
  if (leaked) f.push("text from the person's prompts is present");
  return f;
}
