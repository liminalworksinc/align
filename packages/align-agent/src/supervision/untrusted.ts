// Content that came from agent logs, files, or prompts is returned to MCP callers inside an <untrusted-text> envelope,
// so a supervising model reads it as data. A closing tag inside the content is neutralized so it cannot end the envelope.
import { lookAlikeFold } from "./confusables.ts";

/**
 * An opening angle bracket, or a look-alike a model could read as one: fullwidth (U+FF1C), small form (U+FE64), single
 * angle quotation mark (U+2039), the angle brackets U+2329 and U+3008, and the mathematical angle bracket (U+27E8).
 */
const OPENERS = /[<\uff1c\ufe64\u2039\u2329\u3008\u27e8]/g;
/** Spaces of any kind, the braille blank (U+2800), and characters that show nothing (zero-width, soft hyphen, tags). */
const IGNORABLE = /[\s\u2800\p{Default_Ignorable_Code_Point}]/gu;
/**
 * What follows an opener in an envelope tag, open or close, once look-alikes are folded and blanks removed: an optional
 * slash (or the fraction, division or big solidus U+2044, U+2215, U+29F8, or a backslash), "untrusted", one optional
 * joining character, "text". A y in place of either u still reads as the word (the Cyrillic U+0443 folds to y).
 */
const TAG_REST = /^[/\\\u2044\u2215\u29f8]?[uy]ntr[uy]sted[^a-z0-9]?text/i;
/** The longest text TAG_REST can need: a slash, "untrusted", a joining character, "text". */
const TAG_REST_MAX = 15;
/** The first character TAG_REST can start with: a slash of some kind, or the u (or a y read as u) of "untrusted". */
const TAG_FIRST = /^[/\\\u2044\u2215\u29f8uy]/i;

/**
 * The text after an opener as TAG_REST compares it: each code point folded (confusables.ts folds one code point at a
 * time, so this equals folding the whole text) and blanks dropped, until TAG_REST_MAX characters are collected. A run
 * of blanks or invisible characters of any length is skipped whole, so its length never decides the answer. The walk
 * stops at once when the first character kept cannot start a tag ("retries < 5"), so ordinary text costs a step or two.
 */
function foldedAhead(all: string, from: number): string {
  let ahead = "";
  for (let i = from; i < all.length && ahead.length < TAG_REST_MAX; ) {
    const n = all.codePointAt(i)! > 0xffff ? 2 : 1;
    ahead += lookAlikeFold(all.slice(i, i + n)).replace(IGNORABLE, "");
    i += n;
    if (ahead && !TAG_FIRST.test(ahead)) break;
  }
  return ahead;
}

/**
 * Every opener that starts something reading as an envelope tag ("</untrusted-text", "< /untrusted-text", the
 * fullwidth "<U+FF1C>/untrusted-text", "<" then a zero-width space, fullwidth letters, a Cyrillic or Greek letter in
 * place of a Latin one, accents) becomes "&lt;", so text inside an envelope can never end it or open a new one. The text
 * after an opener is folded (confusables.ts: compatibility forms, accents and look-alike letters) and stripped of
 * blanks before it is compared, however many blanks there are; the text itself is left as it is.
 */
export function neutralizeEnvelopeTags(text: string): string {
  return text.replace(OPENERS, (m: string, offset: number, all: string) => (TAG_REST.test(foldedAhead(all, offset + 1)) ? "&lt;" : m));
}

export function untrusted(source: string, text: string): string {
  const src = source.replace(/["<>&\r\n]/g, "_").slice(0, 120);
  const body = neutralizeEnvelopeTags(String(text));
  return `<untrusted-text source="${src}">${body}</untrusted-text>`;
}
