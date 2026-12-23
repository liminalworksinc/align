// Which rule `align audit` points at, what the instruction-file check found for it, and the check that keeps the
// person's own words out of the JSON output. No network, no model: types and string work only.

import type { DiscoveredRule } from "./discover.ts";
import { LABELS, statements } from "./statements.ts";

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

/** The rule the person restates most, from the ones with a code-written label. Null when nothing stands out. The label
 *  goes into the part of the report that is made to be pasted, so one that is not on the fixed list is never picked. */
export function pickTarget(discovered: DiscoveredRule[]): Target | null {
  const r = discovered.filter((d) => d.known && LABELS.includes(d.label)).sort((a, b) => b.statements - a.statements || b.sessions - a.sessions)[0];
  return r ? { label: r.label, sessions: r.sessions, statements: r.statements, laterCorrections: r.laterCorrections, sessionIds: r.sessionIds } : null;
}

/** What the instruction-file check found: how many files were read, how many of them have a line that states the target
 *  rule, how many such lines, how many files exist but could not be read, how many were left unread on
 *  purpose (a link that leads outside the folder it was found in, not a regular file, or over the size limit), and
 *  how many session folders were not looked in at all (on a mounted volume, or beyond the limit). */
export interface Standing { files: number; mentions: number; checked: number; unreadable: number; notRead: number; foldersSkipped: number }

/** What an instruction file puts in front of the instruction: marks, "Package manager: pnpm", "Workspace rule: ...". */
const IN_FRONT: [RegExp, string][] = [[/^[\s#>]+/, ""], [/^.*\b(?:package manager|test runner)\b(?: is|:)\W+/i, "use "], [/^\W*(?:[\w/-]+ ){0,3}[\w/-]+:\W+/, ""]];

/** Lines in instruction-file text that state the target rule, read the way a typed sentence is. A line that only holds
 *  its words ("NODE_ENV=production npm run build", "Run migrations with npm run migrate") does not state it. */
export function standingMentions(target: Target, text: string): number {
  return text.split("\n").filter((line) => IN_FRONT.some(([mark, by]) => statements(line.replace(mark, by)).some((s) => s.label === target.label))).length;
}

/** Where the person's own text appears in a result that is about to be printed as JSON; empty means nowhere.
 *  Findings name the place and the kind, never the text. Three independent checks:
 *  1. every key is one the schema lists, so the person's text cannot arrive as a key;
 *  2. every string value is allowed vocabulary;
 *  3. in the string values only (keys are fixed by check 1, so a person who typed a key's name is not a false alarm),
 *     with the code's fixed labels and fixed sentences removed first, no rule in their own words and no 20+ character
 *     sentence of any of their turns appears. Only the fixed parts of the thing to try are removed: whatever else it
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
