// Which rule `align audit` points at, whether it is already written in the person's instruction files, and the check
// that keeps their own words out of anything machine-readable. No network, no model: types and string work only.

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

/** How often the target rule already appears in the instruction files the agents load. A rule that is already written
 *  down and still restated needs a mechanism, not more text. */
export interface Standing { files: number; mentions: number }

/** Lines in instruction-file text that state the target rule. Family rules use the family's own words. */
export function standingMentions(target: Target, text: string): number {
  const re = target.label === "verify before relying on it"
    ? /\b(?:verif(?:y|ied|ication)|check before|at (?:the|its) (?:source|issuer)|before (?:asserting|claiming))\b/i
    : new RegExp(target.label.split(/\s+/).map((w) => w.replace(/[^a-z0-9]/gi, "")).filter((w) => w.length > 3).slice(0, 3).join(".*") || "$^", "i");
  return text.split("\n").filter((l) => re.test(l)).length;
}

/** Rule discovery was tuned on very few people's logs: said plainly wherever results are shown. */
export const DISCOVERY_CAVEAT = "Rule discovery was tuned on very few people's logs and may miss rules you state in your own way.";

/** The one change to try, from this fixed table. Written in code; no model is asked. */
export function changeToTry(target: Target | null, standing: Standing): string {
  if (!target) return "No rule stands out in these sessions, so there is nothing to change yet. Run it again over a longer window with --days 30.";
  const q = `"${target.label}"`;
  if (target.why === "restated" && standing.mentions > 0) {
    return `${q} is already written on ${standing.mentions} ${standing.mentions === 1 ? "line" : "lines"} in ${standing.files} of your instruction ${standing.files === 1 ? "file" : "files"}, and you still restated it ${target.statements} times. Another line will not hold. Make it a mechanism: a hook that checks it before the agent stops, or a guardrail (see \`align supervise --help\`).`;
  }
  if (target.why === "restated") {
    return `You restated ${q} ${target.statements} times and it is not in your instruction files. Write it once in CLAUDE.md or AGENTS.md, then run this audit again in two weeks. If you are still restating it, make it a hook.`;
  }
  if (target.why === "broken_external") {
    return `${q} was broken at least ${target.laterBreaks} ${target.laterBreaks === 1 ? "time" : "times"} after you stated it, and it covers actions that leave your machine. Put a block on it: a guardrail can refuse the tool call (see \`align supervise --help\`).`;
  }
  return `${q} was broken at least ${target.laterBreaks} ${target.laterBreaks === 1 ? "time" : "times"} after you stated it. Make it a check the agent has to pass, not a sentence it can skip.`;
}

/** Text from the person found in a serialized result; empty means none. Two independent checks: every string value is
 *  allowed vocabulary, and no rule in their own words and no 20+ character sentence of any of their turns appears. */
export function freeTextFindings(serialized: string, allowed: (s: string) => boolean, theirWords: { discoveredLabels: string[]; turnTexts: string[] }): string[] {
  const f: string[] = [];
  const walk = (v: unknown, path: string) => {
    if (typeof v === "string") { if (!allowed(v)) f.push(`${path} holds text that is not a code label: ${JSON.stringify(v.slice(0, 40))}`); }
    else if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${path}[${i}]`));
    else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) walk(x, path ? `${path}.${k}` : k);
  };
  walk(JSON.parse(serialized), "");
  const lower = serialized.toLowerCase();
  for (const l of theirWords.discoveredLabels) {
    const core = l.replace(/\.\.\.$/, "").trim().toLowerCase();
    if (core.length >= 6 && lower.includes(core)) f.push(`a rule in the person's own words is present: ${JSON.stringify(l.slice(0, 40))}`);
  }
  for (const t of theirWords.turnTexts) {
    for (const sent of t.split(/(?<=[.!?])\s+|\n+/)) {
      // Trailing punctuation dropped, so text copied without its full stop is still caught.
      const s = sent.trim().toLowerCase().replace(/[\s.!?,;:]+$/, "");
      if (s.length >= 20 && lower.includes(s)) { f.push(`text from the person's prompts is present: ${JSON.stringify(s.slice(0, 40))}`); break; }
    }
  }
  return f;
}
