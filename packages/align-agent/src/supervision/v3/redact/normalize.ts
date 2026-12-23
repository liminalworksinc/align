// Entropy scoring, prose/path/placeholder normalization, and idempotent span merging for v3 redaction.
import type { RedactionReport } from "../types.ts";
import {
  AUTH_SCHEME, ENTROPY_MIN, ENTROPY_MIN_LENGTH, HEX_ONLY, INTEGRITY, KEEP_WORDS, LOWER_HEX_ONLY,
  MIN_VALUE, PATH_VALUE, PATH_WORD, PLAIN_WORD, QUOTED_MAX, RANK, REDACTED, SENTENCE_END, SENTENCE_START, STOP_WORDS, URL_VALUE, UUID_INSIDE,
  WORD_PAIR_SHARE, computedTemplate, isPlaceholder, isReference, numericKept, pairStats, readsAsWords, sameAsKey, valueKind,
  type KeyInfo, type RedactionKind, type Span,
} from "./patterns.ts";

export { readsAsWords };

// ---- Prose helpers ---------------------------------------------------------------------------------------------

/** Three or more words with a function word among them: documentation after the key, not a value. */
export function isProse(rest: string): boolean {
  const words = rest.match(/[A-Za-z']+/g);
  if (words === null || words.length < 3) return false;
  for (const word of words) if (STOP_WORDS.has(word.toLowerCase())) return true;
  return false;
}

/** A sentence, not a value: it opens with a function word and at least two more words follow. */
export function startsSentence(token: string, rest: string): boolean {
  if (!STOP_WORDS.has(token.toLowerCase())) return false;
  const words = rest.match(/[A-Za-z']+/g);
  return words !== null && words.length >= 3;
}

// ---- Entropy and letter-pair scoring ---------------------------------------------------------------------------

export function shannon(s: string): number {
  const counts = new Uint32Array(128);
  const n = s.length;
  for (let i = 0; i < n; i++) counts[s.charCodeAt(i) & 127]++;
  let h = 0;
  for (let i = 0; i < 128; i++) {
    if (counts[i] === 0) continue;
    const p = counts[i] / n;
    h -= p * Math.log2(p);
  }
  return h;
}

/** Alphabets and counting runs such as "ABCDEF..." or "0123456789abcdef": half or more of the steps are +1. */
export function isSequence(token: string): boolean {
  let steps = 0;
  for (let i = 1; i < token.length; i++) if (token.charCodeAt(i) - token.charCodeAt(i - 1) === 1) steps++;
  return steps * 2 >= token.length - 1;
}

function looksRandom(token: string): boolean {
  const n = token.length;
  if (isSequence(token)) return false;
  if (HEX_ONLY.test(token)) {
    // Content hashes: 40 and 64 lowercase hex characters are commit ids and SHA-256 digests in almost all code.
    if ((n === 40 || n === 64) && LOWER_HEX_ONLY.test(token)) return false;
    return shannon(token) >= ENTROPY_MIN;
  }
  if (INTEGRITY.test(token)) return false;
  const rest = token.indexOf("-") === -1 ? token : token.replace(UUID_INSIDE, "-");
  const { pairs, hits, scored } = pairStats(rest, 0, rest.length);
  if (scored < 16) return false;
  if (hits >= WORD_PAIR_SHARE * pairs) return false;
  return shannon(token) >= ENTROPY_MIN;
}

// ---- Percent-encoded base64 helpers ----------------------------------------------------------------------------

export function isPercentBase64Sep(text: string, i: number): boolean {
  if (text.charCodeAt(i) !== 37 || i + 2 >= text.length) return false;
  const a = text.charCodeAt(i + 1);
  const b = text.charCodeAt(i + 2);
  // %2F/%2f ('/') or %2B/%2b ('+')
  return a === 50 && (b === 70 || b === 102 || b === 66 || b === 98);
}

export function isPercentPad(text: string, i: number): boolean {
  if (text.charCodeAt(i) !== 37 || i + 2 >= text.length) return false;
  const a = text.charCodeAt(i + 1);
  const b = text.charCodeAt(i + 2);
  // %3D/%3d ('=')
  return a === 51 && (b === 68 || b === 100);
}

function decodeBase64Percent(s: string): string {
  return s.indexOf("%") === -1 ? s : s.replace(/%2[fFbB]/g, "+");
}

/**
 * Where the random part of a run sits, as offsets into the run, or null when nothing in it looks random. A slash is
 * a base64 character and also a path separator, so a run with slashes is read both ways: a segment that is random
 * on its own is taken with every neighbour that is not plainly a path word, and a run with no such segment is
 * judged whole.
 */
export function randomPart(run: string): [number, number][] | null {
  if (run.indexOf("/") === -1) {
    const decoded = decodeBase64Percent(run);
    return decoded.length >= ENTROPY_MIN_LENGTH && looksRandom(decoded) ? [[0, run.length]] : null;
  }
  if (INTEGRITY.test(run)) return null;
  const parts: { s: number; e: number; random: boolean; word: boolean }[] = [];
  let anyRandom = false;
  let allWords = true;
  for (let s = 0; s <= run.length;) {
    let e = run.indexOf("/", s);
    if (e === -1) e = run.length;
    if (e > s) {
      const part = run.slice(s, e);
      const decoded = decodeBase64Percent(part);
      const random = decoded.length >= ENTROPY_MIN_LENGTH && looksRandom(decoded);
      const word = !random && PATH_WORD.test(part);
      if (random) anyRandom = true; else if (!word) allWords = false;
      parts.push({ s, e, random, word });
    }
    s = e + 1;
  }
  if (parts.length === 0) return null;
  if (anyRandom && allWords) {
    // Each random segment goes on its own. Neighbours with only a slash between them are one base64 value.
    const found: [number, number][] = [];
    for (let i = 0; i < parts.length; i++) {
      if (!parts[i].random) continue;
      const previous = found[found.length - 1];
      if (i > 0 && parts[i - 1].random && previous) previous[1] = parts[i].e;
      else found.push([parts[i].s, parts[i].e]);
    }
    return found;
  }
  const decodedRun = decodeBase64Percent(run);
  if (!anyRandom && (decodedRun.length < ENTROPY_MIN_LENGTH || !looksRandom(decodedRun))) return null;
  // Path words at either end stay. Everything between the first and the last other segment goes as one piece.
  let first = 0;
  let last = parts.length - 1;
  while (first < last && parts[first].word) first++;
  while (last > first && parts[last].word) last--;
  if (parts[first].word) return null;
  return [[parts[first].s, parts[last].e]];
}

// ---- Value filters ---------------------------------------------------------------------------------------------

function isPathValue(value: string): boolean {
  if (value.length > 512 || !PATH_VALUE.test(value) || !/[A-Za-z]/.test(value)) return false;
  if (value.length >= ENTROPY_MIN_LENGTH && randomPart(value) !== null) return false;
  if (/^[A-Za-z]:[\\/]/.test(value)) return true;
  const stripped = value.replace(/^(?:~|\.{1,2})?\//, "");
  if (!stripped) return false;
  const segments = stripped.split("/").filter(Boolean);
  if (segments.length === 0) return false;
  let wordLike = 0;
  for (const seg of segments) {
    const base = seg.replace(/^\.+/, "").replace(/\.[A-Za-z0-9]{1,8}$/, "");
    if (!base || PATH_WORD.test(base) || /^[A-Z][a-z]+(?:[-_][A-Za-z][a-z]+)*$/.test(base) ||
        /^[A-Z]+(?:[-_][A-Z]+)*$/.test(base) || (base.length >= 4 && readsAsWords(base))) {
      wordLike++;
    } else if (base.length >= 8 && /[A-Z]/.test(base) && /[a-z]/.test(base) && /\d/.test(base) && !readsAsWords(base)) {
      return false;
    }
  }
  if (segments.length === 1 && wordLike === 0) return false;
  return wordLike > 0;
}

/** `b"\x00" * 32`: filler for a key that is set elsewhere. */
const ONE_BYTE = /^(\\(?:x[0-9A-Fa-f]{2}|0{1,3}))\1*$/;

/** Checks shared by quoted and bare values. True means the value is a reference, a placeholder or a non-secret. */
export function keptValue(value: string, info: KeyInfo): boolean {
  if (value.length < MIN_VALUE) return true;
  if (value.includes(REDACTED) && value.replaceAll(REDACTED, "").trim().length < MIN_VALUE) return true;
  if (KEEP_WORDS.has(value.toLowerCase())) return true;
  if (isPlaceholder(value) || isReference(value)) return true;
  if (URL_VALUE.test(value)) return true; // The URL detector decides about the credentials inside.
  if (isPathValue(value)) return true;
  if (numericKept(value, info)) return true;
  if (sameAsKey(value, info)) return true;
  if (ONE_BYTE.test(value)) return true;
  return false;
}

/**
 * `TOKEN_REFUSED = "The access token is invalid. Connect the app again."` is a message. A quoted value counts as a
 * sentence when it has function words and reads like one: capitalised or closed by punctuation. A name whose secret
 * word is not last (`TOKEN_REFUSED`, `passwordHint`) needs less evidence.
 */
export function quotedSentence(value: string, info: KeyInfo): boolean {
  if (value.length > 400 || value.indexOf(" ") === -1) return false;
  const words = value.match(/[A-Za-z']+/g);
  if (words === null || words.length < 3) return false;
  let stops = 0;
  for (const word of words) if (STOP_WORDS.has(word.toLowerCase())) stops++;
  if (stops === 0) return false;
  if (!info.keywordLast) return true;
  return words.length >= 4 && (SENTENCE_START.test(value) || SENTENCE_END.test(value));
}

/** The literal whose opening quote is at `quoteAt`, when it holds a secret: the part of it that is one. */
export function quotedValue(text: string, quoteAt: number, escaped: boolean, info: KeyInfo): Span | null {
  const quote = text.charCodeAt(quoteAt);
  const triple = !escaped && text.charCodeAt(quoteAt + 1) === quote && text.charCodeAt(quoteAt + 2) === quote &&
    text.charCodeAt(quoteAt + 3) !== quote;
  const start = quoteAt + (triple ? 3 : 1);
  const cap = Math.min(text.length, start + QUOTED_MAX);
  let end = start;
  for (; end < cap; end++) {
    const c = text.charCodeAt(end);
    if (c === 92) {
      if (escaped && text.charCodeAt(end + 1) === quote) break;
      end++;
      continue;
    }
    if (c === quote && (!triple || (text.charCodeAt(end + 1) === quote && text.charCodeAt(end + 2) === quote))) break;
    if (c === 10 && !triple) break;
  }
  if (end > cap) end = cap;
  let s = start;
  let e = end;
  while (s < e && text.charCodeAt(s) <= 32) s++;
  while (e > s && text.charCodeAt(e - 1) <= 32) e--;
  const value = text.slice(s, e);
  if (keptValue(value, info)) return null;
  // A backtick string with `${` is a JavaScript template or a shell substitution: the value is computed, unless a
  // long literal sits beside the expansions, as in `Sup3rS3cretP4ssw0rd${n}`.
  if (quote === 96 && value.includes("${") && computedTemplate(value)) return null;
  if (quotedSentence(value, info)) return null;
  const scheme = AUTH_SCHEME.exec(value);
  if (scheme) {
    const credential = value.slice(scheme[0].length);
    if (keptValue(credential, info) || PLAIN_WORD.test(credential)) return null;
    return { s: s + scheme[0].length, e, kind: scheme[1].toLowerCase() === "basic" ? "basic_auth" : "bearer_token" };
  }
  return { s, e, kind: valueKind(info, value) };
}

// ---- Span merge and report building ----------------------------------------------------------------------------

/** A marker this call put into the text: where it sits now and which detector it stands for. */
export interface Placed { readonly at: number; readonly kind: RedactionKind }
export interface Pass { readonly text: string; readonly changed: boolean; readonly chars: number; readonly placed: readonly Placed[] }

export function applySpans(text: string, spans: Span[], placed: readonly Placed[]): Pass {
  const unchanged: Pass = { text, changed: false, chars: 0, placed };
  if (spans.length === 0) return unchanged;

  // Markers already in the text join the merge as spans with no detector. A match that overlaps one grows to cover
  // it whole, and a group that adds nothing outside its markers is left alone. That makes a second call a no-op.
  const detected = spans.length;
  for (let at = text.indexOf(REDACTED); at !== -1; at = text.indexOf(REDACTED, at + REDACTED.length)) {
    spans.push({ s: at, e: at + REDACTED.length, kind: null });
  }
  if (spans.length > detected || detected > 1) spans.sort((a, b) => a.s - b.s || (b.e - b.s) - (a.e - a.s));
  const own = new Set<number>();
  for (const marker of placed) own.add(marker.at);

  const pieces: string[] = [];
  const next: Placed[] = [];
  let cursor = 0;
  let chars = 0;
  let shift = 0;
  let carried = 0;
  let i = 0;
  while (i < spans.length) {
    const s = spans[i].s;
    let e = spans[i].e;
    let best: Span | null = null;
    let markers = 0;
    let ours = 0;
    for (; i < spans.length && spans[i].s < e; i++) {
      const span = spans[i];
      if (span.e > e) e = span.e;
      if (span.kind === null) {
        markers++;
        if (own.has(span.s)) ours++;
        continue;
      }
      // Longest match names the redaction. On a tie the more specific detector does.
      if (best === null || span.e - span.s > best.e - best.s ||
        (span.e - span.s === best.e - best.s && RANK[span.kind] < RANK[best.kind as RedactionKind])) best = span;
    }
    if (best === null || e - s - markers * REDACTED.length <= 0) continue;
    // Earlier markers of this call keep their place, shifted. The ones inside this group are replaced by it, so a
    // secret found in two passes is still one redaction, and their characters are not counted twice.
    for (; carried < placed.length && placed[carried].at < s; carried++) {
      next.push({ at: placed[carried].at + shift, kind: placed[carried].kind });
    }
    while (carried < placed.length && placed[carried].at < e) carried++;
    pieces.push(text.slice(cursor, s), REDACTED);
    next.push({ at: s + shift, kind: best.kind as RedactionKind });
    shift += REDACTED.length - (e - s);
    cursor = e;
    chars += e - s - ours * REDACTED.length;
  }
  if (pieces.length === 0) return unchanged;
  for (; carried < placed.length; carried++) next.push({ at: placed[carried].at + shift, kind: placed[carried].kind });
  pieces.push(text.slice(cursor));
  return { text: pieces.join(""), changed: true, chars, placed: next };
}

export function buildReport(text: string, count: number, redactedChars: number, totalChars: number, kinds: Record<string, number>): RedactionReport {
  return Object.freeze({ text, count, redactedChars, totalChars, kinds: Object.freeze(kinds) });
}

/** Fail closed: nothing of the input survives. Used when the scan cannot settle or hits an internal error. */
export function redactEverything(original: string): RedactionReport {
  if (original.length === 0 || original === REDACTED) return buildReport(original, 0, 0, original.length, {});
  return buildReport(REDACTED, 1, original.length, original.length, { fallback: 1 });
}
