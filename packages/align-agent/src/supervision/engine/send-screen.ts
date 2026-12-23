// What the approval screen shows of a held send: one line per part, every value in quotes with the characters a reader
// cannot see written out, and how much of a long value is left out.
import { maskUser, redactSecrets } from "./text-checks.ts";

/** The most of one value the screen shows. */
const VALUE_MAX = 500;
/** The most the whole screen holds; a send that needs more is refused. */
export const SCREEN_MAX = 6_000;
/** Control, format, direction, private and unassigned characters, blank letters, and every space but the plain one. */
const UNSEEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Co}\p{Cs}\p{Cn}\u034f\u115f\u1160\u17b4\u17b5\u180b-\u180f\u2800\u3164\ufe00-\ufe0f\uffa0\u{e0100}-\u{e01ef}]|(?! )\p{Zs}/gu;
const SHORT: Readonly<Record<string, string>> = { "\n": "\\n", "\r": "\\r", "\t": "\\t" };

/** Text in quotes: `"` and `\` written as in JSON, and each unseen character by its number. */
export function quoted(text: string): string {
  return `"${text.replace(/[\\"]/g, "\\$&").replace(UNSEEN, (c) => SHORT[c] ?? `\\u{${(c.codePointAt(0) as number).toString(16)}}`)}"`;
}

/** The first characters of a value, and how many the screen leaves out. */
export function valueShown(text: string, max = VALUE_MAX): string {
  const safe = redactSecrets(text.slice(0, max * 8));
  if (text.length <= max && safe.length <= max) return quoted(safe);
  let end = max;
  if (/[\ud800-\udbff]/.test(safe[end - 1] ?? "")) end--;
  const left = Math.max(text.length, safe.length) - end;
  return `${quoted(safe.slice(0, end))} (${text.length.toLocaleString("en-US")} characters, ${left.toLocaleString("en-US")} not shown)`;
}

export const pathShown = (p: string): string => quoted(maskUser(redactSecrets(p)));
export const bytesShown = (n: number): string => `${n.toLocaleString("en-US")} ${n === 1 ? "byte" : "bytes"}`;
