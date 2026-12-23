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
  return `<untrusted-text source="${src}">${neutralizeEnvelopeTags(String(text))}</untrusted-text>`;
}

const ENVELOPE = /^<untrusted-text source="[^"<>&\r\n]*">([\s\S]*)<\/untrusted-text>$/;

/** The text inside one whole envelope, or null. Text that only starts and ends like one is not an envelope. */
export function openEnvelope(text: string): string | null {
  const body = ENVELOPE.exec(text)?.[1];
  if (body === undefined || neutralizeEnvelopeTags(body) !== body) return null;
  return body.replace(/&lt;/g, (m: string, offset: number, all: string) => (TAG_REST.test(foldedAhead(all, offset + m.length)) ? "<" : m));
}

/** Fields whose text Align writes itself. */
const OURS = new Set(["note", "hint", "waste_note", "ingest_note", "enforcement_note", "delivery_note", "trimmed_to_fit", "stat", "unpriced_reasons", "price_note", "removed"]);
/** Fields that are never passed back as an argument, so even a single word goes in an envelope. */
const FREE_TEXT = new Set(["path", "label", "description", "options", "narrative", "projection"]);
/**
 * An id or name a caller passes back to another tool: letters, digits and path punctuation, no spaces. Such a value
 * stays as it is. An id with anything else in it goes in an envelope, and the tools accept it back that way.
 */
const IDENTIFIER = /^[\p{L}\p{N}_.@\/+~:#=,%-]{0,200}$/u;

/**
 * A tool result with every string an agent could have written in an envelope. It names what is safe, not what is
 * unsafe, so a field added later is enveloped until someone decides otherwise. Applying it twice changes nothing.
 */
export function envelopeResult<T>(value: T, key = "text", parent = ""): T {
  if (typeof value === "string") {
    if ((OURS.has(key) && parent !== "rule_spec") || openEnvelope(value) !== null) return value;
    if (IDENTIFIER.test(value) && (!FREE_TEXT.has(key) || parent === "window")) return value;
    return untrusted(key, value) as T;
  }
  if (Array.isArray(value)) return value.map((v) => envelopeResult(v, key, parent)) as T;
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [IDENTIFIER.test(k) ? k : k.slice(0, 200).replace(/[^\p{L}\p{N}_.@\/+~:#=,%-]/gu, "_"), envelopeResult(v, k, key)])) as T;
}

/** Arguments that name something a result returned: an id copied with its envelope works like the bare id. */
const ID_ARGUMENT = /(?:^|_)(?:id|ids|target|repo|repo_root|cwd|file_path|path_prefix|path_prefixes)$/;

export function openIdArguments(value: unknown, key = ""): unknown {
  if (typeof value === "string") return ID_ARGUMENT.test(key) ? (openEnvelope(value) ?? value) : value;
  if (Array.isArray(value)) return value.map((v) => openIdArguments(v, key));
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, openIdArguments(v, k)]));
}
