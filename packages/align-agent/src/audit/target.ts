// Which rule `align audit` points at, whether it is already written in the person's instruction files, and the check
// that keeps their own words out of the JSON output. No network, no model: types and string work only.

import type { DiscoveredRule } from "./discover.ts";
import type { Measures } from "./measures.ts";

const EXTERNAL = /\b(?:send|post|push|publish|deploy|delete|pay|merge|email|submit)\b/i;

export interface Target {
  /** Always a label the code wrote (a habit family or the fixed rule list), never the person's sentence. */
  label: string;
  why: "restated" | "broken_external" | "broken";
  sessions: number;
  statements: number | null;
  laterBreaks: number;
}

/** A rule the person keeps restating ranks first, by how often they state it (the restating is the cost); with none,
 *  a known rule that was broken after it was stated, actions that leave the machine first. Null when nothing stands out. */
export function pickTarget(discovered: DiscoveredRule[], known: Measures["rules"]): Target | null {
  const restated = discovered.filter((r) => r.known).sort((a, b) => b.statements - a.statements || b.sessions - a.sessions)[0];
  if (restated) return { label: restated.label, why: "restated", sessions: restated.sessions, statements: restated.statements, laterBreaks: restated.laterBreaks };
  const broken = known.filter((r) => r.laterBreaks > 0).sort((a, b) => Number(EXTERNAL.test(b.label)) - Number(EXTERNAL.test(a.label)) || b.laterBreaks - a.laterBreaks)[0];
  if (broken) return { label: broken.label, why: EXTERNAL.test(broken.label) ? "broken_external" : "broken", sessions: broken.sessions, statements: null, laterBreaks: broken.laterBreaks };
  return null;
}

/** What the instruction-file check found: how many files were read, how many of them have a line matching the target
 *  rule's keywords, how many such lines, how many files exist but could not be read, and how many session folders
 *  were not looked in at all (on a mounted volume, or beyond the limit). */
export interface Standing { files: number; mentions: number; checked: number; unreadable: number; foldersSkipped: number }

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

/** The one change to try, from this fixed table. Written in code; no model is asked. */
export function changeToTry(target: Target | null, standing: Standing): string {
  if (!target) return "No rule stands out in these sessions, so there is nothing to change yet. Run it again over a longer window with --days 30.";
  const q = `"${target.label}"`;
  if (target.why === "restated" && standing.mentions > 0) {
    return `${q} already matches ${standing.mentions} ${standing.mentions === 1 ? "line" : "lines"} in ${standing.files} of your instruction files, and you still restated it ${times(target.statements ?? 0)}. Another line will not hold. Make it a mechanism: a hook that checks it before the agent stops, or a guardrail (see \`align supervise --help\`).`;
  }
  if (target.why === "restated") {
    const gaps = standing.unreadable || standing.foldersSkipped ? " Some instruction files could not be checked, so look there first." : "";
    return `You restated ${q} ${times(target.statements ?? 0)} and it was not found in the ${standing.checked} instruction ${standing.checked === 1 ? "file" : "files"} checked.${gaps} If it is not written down anywhere, write it once in CLAUDE.md or AGENTS.md, then run this audit again in two weeks. If you are still restating it, make it a hook.`;
  }
  if (target.why === "broken_external") {
    return `${q} was broken at least ${times(target.laterBreaks)} after you stated it, and it covers actions that leave your machine. Put a block on it: a guardrail can refuse the tool call (see \`align supervise --help\`).`;
  }
  return `${q} was broken at least ${times(target.laterBreaks)} after you stated it. Make it a check the agent has to pass, not a sentence it can skip.`;
}

/** Where the person's own text appears in a serialized result; empty means nowhere. Findings name the place and the
 *  kind, never the text. Two independent checks:
 *  1. every string value is allowed vocabulary;
 *  2. with the code's own strings removed first (so a person who typed a sentence equal to a code label is not a
 *     false alarm), no rule in their own words and no 20+ character sentence of any of their turns appears. */
export function freeTextFindings(serialized: string, allowed: (s: string) => boolean, theirWords: { discoveredLabels: string[]; turnTexts: string[] }, codeStrings: string[] = []): string[] {
  const f: string[] = [];
  const walk = (v: unknown, path: string) => {
    if (typeof v === "string") { if (!allowed(v)) f.push(`${path} holds text that is not a code label`); }
    else if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${path}[${i}]`));
    else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) walk(x, path ? `${path}.${k}` : k);
  };
  walk(JSON.parse(serialized), "");
  let lower = serialized.toLowerCase();
  // JSON-escape each code string the way it appears in the serialized text, longest first.
  for (const s of [...codeStrings].sort((a, b) => b.length - a.length)) lower = lower.split(JSON.stringify(s).slice(1, -1).toLowerCase()).join(" ");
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
