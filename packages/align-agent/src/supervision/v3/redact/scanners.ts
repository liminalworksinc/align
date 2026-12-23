// Linear-time secret scanners: provider tokens, PEM keys, assignments, URL credentials, emails, high-entropy runs.
import { besideName, detectBeside } from "./beside.ts";
import {
  isPercentBase64Sep, isPercentPad, isProse, isSequence, keptValue, quotedValue, randomPart, readsAsWords,
  shannon, startsSentence,
} from "./normalize.ts";
import {
  ALGORITHM_LITERAL, ALNUM, AUTH_SCHEME, AUTHORITY_MAX, AUTHORITY_STOP, BARE_MAX, BARE_STOP, CALL_OR_INDEX, CHOSEN,
  CLOSES_OBJECT, CODE_AFTER_QUOTE, CONNECTION_SCHEMES, DECLARED, DIGEST_WORDS, DOMAIN, EMAIL_DOMAIN, EMAIL_LOCAL,
  ENTROPY_MIN, ENTROPY_MIN_LENGTH, ENV_LOOKUP, FIELD_LIST_END, FIELD_NAME_CODE, FILE_SUFFIXES, FLAG_NOUNS,
  HEX_DECODER, HEX_ENCODING_NEXT, HEX_LIST_GAP, HEX_NAME_REACH, HTML_TAGS, HYPHEN_WORD, IDENTIFIER, KEY_BACK_MAX, KEY_CHARS, KEY_HINT, KEY_MAX,
  KEY_WORDS, KNOWN_ROOTS, LETTERS_ONLY, LINE_LEADING, LITERAL_OPEN, LOWER_HEX_ONLY, MEMBER_CHAIN, MEMBER_READ,
  MIN_VALUE, MORE_PAIRS, MULTI_WORD, NEGATION, NEXT_PAIR, NEXT_WORD, OPERATOR_AFTER, PASCAL, PATH_WORDS, PEM_BEGIN,
  PEM_BODY, PEM_END, PEM_MAX, PLAIN_WORD, QUOTED_MAX, REDACTED, REFERENCE_GROUP_AT_START, REGEX_BODY, REGEX_LITERAL, RUN_CHARS,
  SCHEME_CHARS, STOP_WORDS, STRING_PREFIX, TERNARY, TOKEN_RULES, TRAILING_COMMENT, TYPE_NAMES, TYPE_SUFFIX, WORD_SPLIT,
  XML_KEY_ATTR, XML_NAME_ATTR, XML_SCAN, XML_VALUE_ATTR, XML_VALUE_ELEMENT, YAML_BLOCK_HEADER, YAML_NESTED_KEY,
  classifyKey, inTable, isBlank, isOption, isPlaceholder, isQuote, isReference, passIsPassword, skipBlanks, valueKind,
  type KeyInfo, type RedactionKind, type Span,
} from "./patterns.ts";
import { detectRows } from "./rows.ts";
import { continuedValue, detectCallArguments, detectCommandPasswords, detectPgpass, detectSettingLines, detectSplitLiterals } from "./shapes.ts";

// ---- Provider tokens -------------------------------------------------------------------------------------------

export function detectTokens(text: string, out: Span[]): void {
  for (const rule of TOKEN_RULES) {
    if (!rule.hints.some((hint) => text.includes(hint))) continue;
    const re = rule.re;
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      const whole = m[0];
      const secret = rule.tail ? m[1] : whole;
      if (rule.accept && !rule.accept(secret)) continue;
      const end = m.index + whole.length;
      out.push({ s: end - secret.length, e: end, kind: rule.kind });
    }
  }
}

// ---- PEM private key blocks ------------------------------------------------------------------------------------

export function detectPrivateKeys(text: string, out: Span[]): void {
  if (!text.includes("PRIVATE KEY-----") && !text.includes("PRIVATE KEY BLOCK-----")) return;
  const ends: number[] = [];
  PEM_END.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = PEM_END.exec(text)) !== null) ends.push(m.index + m[0].length);
  let next = 0;
  let covered = 0;
  PEM_BEGIN.lastIndex = 0;
  while ((m = PEM_BEGIN.exec(text)) !== null) {
    const begin = m.index;
    if (begin < covered) continue;
    const bodyStart = begin + m[0].length;
    while (next < ends.length && ends[next] <= bodyStart) next++;
    let end: number;
    if (next < ends.length && ends[next] - begin <= PEM_MAX) {
      end = ends[next];
    } else {
      // No END marker in reach. Take the key material that follows: base64, header fields, escapes, diff markers.
      const cap = Math.min(text.length, bodyStart + PEM_MAX);
      end = bodyStart;
      while (end < cap && inTable(PEM_BODY, text.charCodeAt(end))) end++;
      while (end > bodyStart && text.charCodeAt(end - 1) <= 32) end--;
    }
    out.push({ s: begin, e: end, kind: "private_key" });
    covered = end;
    PEM_BEGIN.lastIndex = Math.max(PEM_BEGIN.lastIndex, end);
  }
}

// ---- Assignments -----------------------------------------------------------------------------------------------

interface AssignContext {
  readonly info: KeyInfo;
  readonly sep: ":" | "=" | " ";
  /** Blanks on both sides of "=", the usual shape of code rather than of an env file. */
  readonly spaced: boolean;
  readonly leading: boolean;
  readonly declared: boolean;
  readonly optional: boolean;
  /** The key follows `Name=value;` on its line: one field of a connection string such as `Server=db;Password=...;`. */
  readonly field: boolean;
  readonly lineEnd: number;
}

/** True when the text before a key ends with a `Name=value;` field, as in `Server=db;User Id=sa;`. */
function afterField(head: string): boolean {
  let i = head.length;
  while (i > 0 && isBlank(head.charCodeAt(i - 1))) i--;
  if (i === 0 || head.charCodeAt(i - 1) !== 59) return false;
  // The field before that `;` runs back to the one before it, a quote or the start of the line.
  // Code such as `x = 1;` or `a == b;` has blanks or a second `=` around it; a field has `Name=value`.
  let pair = false;
  let eq = -1;
  let k = i - 2;
  for (; k > 0; k--) {
    const c = head.charCodeAt(k);
    if (c === 59 || isQuote(c)) break;
    if (c === 61) {
      const before = head.charCodeAt(k - 1);
      const after = head.charCodeAt(k + 1);
      pair = inTable(ALNUM, before) && after !== 61 && !isBlank(after);
      if (!pair) return false;
      eq = k;
    }
  }
  if (!pair) return false;
  // Minified code chains statements the same way: `this.events=new n;` or `let i=0;`. A field name such as `User Id`
  // or `Data Source` never holds member access, brackets or `$`, and never opens with a declaration.
  const name = head.slice(k <= 0 ? 0 : k + 1, eq).trim();
  return !FIELD_NAME_CODE.test(name);
}

/**
 * `{prod:"x",dev:"y"}` or `[alpha, beta]`: the bracket at `at` opens with a name or a string and a `:` or `,`, and
 * closes later on the line, so it holds a list or an object rather than starting a password.
 */
function closedLiteral(text: string, at: number, lineEnd: number): boolean {
  if (!LITERAL_OPEN.test(text.slice(at, Math.min(lineEnd, at + 96)))) return false;
  const open = text.charCodeAt(at);
  const close = open === 123 ? 125 : open === 91 ? 93 : 41;
  const stop = Math.min(lineEnd, at + BARE_MAX);
  let depth = 0;
  for (let i = at; i < stop; i++) {
    const c = text.charCodeAt(i);
    if (c === open) depth++;
    else if (c === close && --depth === 0) return true;
  }
  return false;
}

function isType(token: string, tail: string, ctx: AssignContext): boolean {
  const base = /^[A-Za-z_$][A-Za-z0-9_$]*/.exec(token);
  if (!base) return false;
  if (TYPE_NAMES.has(base[0])) return true;
  if (!PASCAL.test(base[0])) return false;
  // Only type syntax counts after the name: `Foo[]`, `Foo|None`, `Foo?`, `Foo.Bar`, `Foo<T>`, `Foo & Bar`. A symbol
  // such as `@`, `!`, `#`, `-` or `&` right after a capitalised word is how people write passwords: `Welcome@123`.
  // One `!` after a name of letters only is GraphQL's non-null mark, as in `authToken: AuthToken!`.
  const suffix = token.slice(base[0].length);
  const nonNull = suffix === "!" && LETTERS_ONLY.test(base[0]);
  return ctx.optional || ctx.declared || nonNull || TYPE_SUFFIX.test(suffix) ||
    (suffix === "" && /^(?:\s{0,2}[;,)|[<>={?]|\s{1,2}&)/.test(tail));
}

/** `password: str = "..."` and `const token: string = "..."`: the value sits after the annotation. */
function defaultAfterType(text: string, from: number, ctx: AssignContext, token: string): Span | null {
  if (ctx.sep !== ":" || !/^[A-Za-z_$]/.test(token)) return null;
  const limit = Math.min(ctx.lineEnd, from + 80);
  for (let i = from; i < limit; i++) {
    const c = text.charCodeAt(i);
    if (c === 61) {
      const n = text.charCodeAt(i + 1);
      if (n === 61 || n === 62) return null;
      const vs = skipBlanks(text, i + 1, 12);
      return parseValue(text, vs, { ...ctx, sep: "=", spaced: true, leading: false, declared: true });
    }
    if (c === 34 || c === 39 || c === 96 || c === 40 || c === 123) return null;
  }
  return null;
}

function bareValue(text: string, vs: number, ctx: AssignContext): Span | null {
  const first = text.charCodeAt(vs);
  const info = ctx.info;
  const lineEnd = ctx.lineEnd;
  const envStyle = ctx.leading && ctx.sep === "=" && !ctx.spaced && info.upper;
  let scanFrom = vs;
  if (first === 123 || first === 91 || first === 40 || first === 124 || first === 62 || first === 60 || first === 38 || first === 42) {
    // Objects, arrays, block scalars, heredocs and YAML anchors are structure, not a scalar on this line. Right after
    // an env-style `UPPER_NAME=` none of them can be (a .env line, `docker run -e`, a log line), so there the value
    // is taken as written, unless it is a heredoc or a template such as `{{ .Values.password }}`.
    // A declared constant (`var API_KEYS={...}`) and a bracket that closes over `:` or `,` are code literals.
    const envPair = ctx.sep === "=" && !ctx.spaced && info.upper && !info.dotted && !ctx.declared;
    if (!envPair || (first === 60 && text.charCodeAt(vs + 1) === 60)) return null;
    if (REFERENCE_GROUP_AT_START.test(text.slice(vs, Math.min(lineEnd, vs + 256)))) return null;
    if ((first === 123 || first === 91 || first === 40) && closedLiteral(text, vs, lineEnd)) return null;
    scanFrom = vs + 1;
  }
  const cap = Math.min(lineEnd, vs + BARE_MAX);
  let te = scanFrom;
  for (; te < cap; te++) {
    const c = text.charCodeAt(te);
    if (inTable(BARE_STOP, c)) break;
    // An escaped line break in a string literal ends the value as a real one does.
    if (c === 92 && (text.charCodeAt(te + 1) === 110 || text.charCodeAt(te + 1) === 114)) break;
  }
  // `API_KEY=<your-key>` and `TOKEN=<random hex>` are one placeholder, blanks included.
  if (first === 60 && scanFrom > vs) {
    const stop = Math.min(cap, vs + 82);
    let close = vs + 1;
    while (close < stop && text.charCodeAt(close) !== 62 && text.charCodeAt(close) !== 60) close++;
    if (close < stop && text.charCodeAt(close) === 62) te = close + 1;
  }
  let token = text.slice(vs, te);
  // `#{ENV['X']}` and `{{ .Values.x }}`: the token stops at a quote or a blank inside a complete reference.
  if (scanFrom === vs && /^(?:#\{|\{\{|<%|%\()/.test(token) && REFERENCE_GROUP_AT_START.test(text.slice(vs, Math.min(lineEnd, vs + 256)))) {
    return null;
  }
  // Closing brackets with no opener belong to the surrounding syntax.
  while (token.length > 0 && /[)\]}]$/.test(token) && !/[([{]/.test(token)) { token = token.slice(0, -1); te--; }
  if (token.length === 0) return null;
  const rest = text.slice(vs, Math.min(lineEnd, vs + 256));
  const tail = text.slice(te, Math.min(lineEnd, te + 80));
  const follow = te < lineEnd ? text.charCodeAt(te) : 10;
  const punctuated = follow === 44 || follow === 59;

  if (info.authorization || ctx.sep === ":") {
    const scheme = AUTH_SCHEME.exec(rest);
    if (scheme) {
      const cs = vs + scheme[0].length;
      let ce = cs;
      const stop = Math.min(lineEnd, cs + BARE_MAX);
      while (ce < stop && !inTable(BARE_STOP, text.charCodeAt(ce))) ce++;
      const credential = text.slice(cs, ce);
      if (credential.length < MIN_VALUE || keptValue(credential, info) || PLAIN_WORD.test(credential)) return null;
      return { s: cs, e: ce, kind: scheme[1].toLowerCase() === "basic" ? "basic_auth" : "bearer_token" };
    }
  }
  if (keptValue(token, info)) return defaultAfterType(text, te, ctx, token);
  if (ENV_LOOKUP.test(rest)) return null;
  if ((first === 47 && REGEX_LITERAL.test(rest)) || REGEX_BODY.test(rest)) return null;
  // `Server=db;Uid=app;Pwd=...;`: the `;` ends a field of a connection string, not a statement, when another field
  // comes before or after it, or when the string closes right after it. There `Pwd` is a password.
  // A key on `this.` or `module.`, or a member read after a field that only comes before the key, is code.
  const pairAfter = follow === 59 && NEXT_PAIR.test(tail);
  const closesList = follow === 59 && FIELD_LIST_END.test(tail);
  const field = ctx.sep === "=" && !ctx.spaced && !info.codeRoot &&
    (pairAfter || closesList || (ctx.field && !MEMBER_READ.test(token)));
  if (info.workingDirectory && !field && !CHOSEN.test(token)) return null;

  const literal = envStyle || field || (ctx.leading && !punctuated && (ctx.sep === ":" || (ctx.sep === "=" && !ctx.spaced)));
  if (!envStyle) {
    if (ctx.sep === ":" && isType(token, tail, ctx)) return defaultAfterType(text, te, ctx, token);
    if (CALL_OR_INDEX.test(rest)) return null;
    const chain = MEMBER_CHAIN.exec(token);
    if (chain && (!literal || KNOWN_ROOTS.has(chain[1]))) return null;
    if (!literal && NEGATION.test(token)) return null;
    // `{user: app, password: q7Zr2mXv...}`: a variable is made of words.
    const random = token.length >= 12 && CHOSEN.test(token) && /\d\D+\d/.test(token) && !readsAsWords(token);
    if (!random && IDENTIFIER.test(token)) {
      if (ctx.declared || info.codeRoot || CLOSES_OBJECT.test(tail) || OPERATOR_AFTER.test(tail)) return null;
      // "one token: drop the quotes" in a sentence. A plain word with more words after it is not a value.
      if (ctx.sep === ":" && !ctx.leading && PLAIN_WORD.test(token) && NEXT_WORD.test(tail)) return null;
    }
    // "auth: sign-in from a foreign origin" in a test name or a comment.
    if (ctx.sep === ":" && !ctx.leading && HYPHEN_WORD.test(token) && NEXT_WORD.test(tail) && isProse(rest)) return null;
    if (!random && IDENTIFIER.test(token)) {
      if (follow === 59 && !field && !pairAfter) return null; // A statement ends here.
      if (!literal && MULTI_WORD.test(token) && readsAsWords(token)) return null;
      // `{ access_token: access, ... }`: one plain word after a colon, outside a config line, is a variable.
      if (!literal && ctx.sep === ":" && LETTERS_ONLY.test(token) && (token.length <= 12 || readsAsWords(token))) return null;
      if (ctx.sep === ":" && startsSentence(token, rest)) return null;
    }
    // "the --password option." in a sentence.
    const plain = ctx.sep === " " ? token.toLowerCase().replace(/[.,;:]$/, "") : "";
    if (STOP_WORDS.has(plain) || FLAG_NOUNS.has(plain)) return null;
  }
  let end = te;
  // A field value ends at its `;` or quote; only a whole-line value runs on to the end of the line.
  if (literal && !field && !punctuated && tail.trim().length > 0 && !MORE_PAIRS.test(tail) && !TRAILING_COMMENT.test(tail)) {
    if (!envStyle && isProse(rest)) {
      // A sentence follows the key. Only a first word that is not a plain word can be a value.
      if (PLAIN_WORD.test(token) || HYPHEN_WORD.test(token)) return null;
    } else {
      end = lineEnd;
      while (end > te && text.charCodeAt(end - 1) <= 32) end--;
    }
  }
  return { s: vs, e: end, kind: valueKind(info, token) };
}

/** Past the backslashes at `at`: one before a quote in a string, three when that string is in another one. */
function pastEscapes(text: string, at: number): number {
  let i = at;
  while (i < at + 3 && text.charCodeAt(i) === 92) i++;
  return i;
}

function parseValue(text: string, vs: number, ctx: AssignContext): Span | null {
  if (vs >= ctx.lineEnd) return null;
  let at = vs;
  const prefix = STRING_PREFIX.exec(text.slice(vs, vs + 3));
  if (prefix) at += prefix[0].length;
  let c = text.charCodeAt(at);
  let escaped = false;
  if (c === 92 && isQuote(text.charCodeAt(pastEscapes(text, at)))) { escaped = true; at = pastEscapes(text, at); c = text.charCodeAt(at); }
  if (isQuote(c)) return quotedValue(text, at, escaped, ctx.info);
  return bareValue(text, vs, ctx);
}

/**
 * `"password: " + value` and `log("token=", t)`: the quote at `at` ends a string that began earlier on the line, so
 * what follows it is code. Both signs are needed: an odd number of that quote before it, and code right after it.
 */
function closesString(text: string, lineStart: number, at: number): boolean {
  const quote = text.charCodeAt(at);
  if (!isQuote(quote) || !CODE_AFTER_QUOTE.test(text.slice(at + 1, at + 5))) return false;
  let odd = false;
  for (let i = lineStart; i < at; i++) {
    const c = text.charCodeAt(i);
    if (c === 92) i++;
    else if (c === quote) odd = !odd;
  }
  return odd;
}

const YAML_ANCHOR = /^&[\w-]{1,64}[ \t]{1,4}(?=\S)/;
const EQUALS_FIRST = /^=(?=[^\s"'`$]*\d)[^\s"'`$]{7}/;

/** `--password -R7x...`: the word after a flag starts with `-` and is still its value, because it reads as no option. */
function dashFirst(text: string, at: number): boolean {
  const word = /^--?[^\s"'`-][^\s"'`]{6,79}/.exec(text.slice(at, at + 82))?.[0];
  return word !== undefined && !isOption(word);
}

/** Whether only an indent, `export` or the mark of a diff stands before `at` on its line. */
function opensLine(text: string, at: number): boolean {
  const head = text.slice(Math.max(0, at - 40), at);
  return LINE_LEADING.test(head.slice(head.lastIndexOf("\n") + 1));
}

function lineIndent(text: string, lineStart: number, lineEnd: number): { diff: number; indent: number } {
  let i = lineStart;
  let diff = 0;
  if (i < lineEnd) {
    const c = text.charCodeAt(i);
    if ((c === 43 || c === 45) && !(c === 45 && i + 1 < lineEnd && isBlank(text.charCodeAt(i + 1)))) {
      diff = c;
      i++;
    }
  }
  const indentStart = i;
  while (i < lineEnd && isBlank(text.charCodeAt(i))) i++;
  return { diff, indent: i - indentStart };
}

function yamlBlockScalar(text: string, lineStart: number, lineEnd: number, ctx: AssignContext): Span | null {
  const n = text.length;
  const keyMeta = lineIndent(text, lineStart, lineEnd);
  let pos = lineEnd;
  if (pos < n && text.charCodeAt(pos) === 13) pos++;
  if (pos < n && text.charCodeAt(pos) === 10) pos++;
  else return null;
  const cap = Math.min(n, pos + QUOTED_MAX);
  let bodyStart = -1;
  let bodyEnd = -1;
  while (pos < cap) {
    let nextNl = text.indexOf("\n", pos);
    if (nextNl === -1 || nextNl > cap) nextNl = cap;
    let curEnd = nextNl;
    if (curEnd > pos && text.charCodeAt(curEnd - 1) === 13) curEnd--;
    let scan = pos;
    if (keyMeta.diff !== 0) {
      if (scan < curEnd && text.charCodeAt(scan) === keyMeta.diff) scan++;
      else break;
    }
    const indentStart = scan;
    while (scan < curEnd && isBlank(text.charCodeAt(scan))) scan++;
    if (scan === curEnd) {
      pos = nextNl < n ? nextNl + 1 : n;
      continue;
    }
    if (scan - indentStart <= keyMeta.indent) break;
    if (bodyStart === -1) bodyStart = scan;
    let trimmed = curEnd;
    while (trimmed > scan && text.charCodeAt(trimmed - 1) <= 32) trimmed--;
    bodyEnd = trimmed;
    pos = nextNl < n ? nextNl + 1 : n;
  }
  if (bodyStart === -1 || bodyEnd <= bodyStart) return null;
  const value = text.slice(bodyStart, bodyEnd);
  if (keptValue(value, ctx.info)) return null;
  return { s: bodyStart, e: bodyEnd, kind: valueKind(ctx.info, value) };
}

function yamlNextLineScalar(text: string, lineStart: number, lineEnd: number, ctx: AssignContext): Span | null {
  const n = text.length;
  const keyMeta = lineIndent(text, lineStart, lineEnd);
  let pos = lineEnd;
  if (pos < n && text.charCodeAt(pos) === 13) pos++;
  if (pos < n && text.charCodeAt(pos) === 10) pos++;
  else return null;
  let nextNl = text.indexOf("\n", pos);
  if (nextNl === -1) nextNl = n;
  let curEnd = nextNl;
  if (curEnd > pos && text.charCodeAt(curEnd - 1) === 13) curEnd--;
  let scan = pos;
  if (keyMeta.diff !== 0) {
    if (scan < curEnd && text.charCodeAt(scan) === keyMeta.diff) scan++;
    else return null;
  }
  const indentStart = scan;
  while (scan < curEnd && isBlank(text.charCodeAt(scan))) scan++;
  if (scan >= curEnd) return null;
  const indent = scan - indentStart;
  if (indent <= keyMeta.indent) return null;
  const ch = text.charCodeAt(scan);
  if (ch === 35 || (ch === 45 && (scan + 1 === curEnd || isBlank(text.charCodeAt(scan + 1))))) return null;
  if (YAML_NESTED_KEY.test(text.slice(scan, Math.min(curEnd, scan + 128)))) return null;
  const firstSpan = parseValue(text, scan, { ...ctx, lineEnd: curEnd, leading: true });
  if (!firstSpan) return null;
  if (!isQuote(ch)) {
    const cap = Math.min(n, scan + QUOTED_MAX);
    let end = firstSpan.e;
    let p = nextNl < n ? nextNl + 1 : n;
    while (p < cap) {
      let nl = text.indexOf("\n", p);
      if (nl === -1 || nl > cap) nl = cap;
      let ce = nl;
      if (ce > p && text.charCodeAt(ce - 1) === 13) ce--;
      let sc = p;
      if (keyMeta.diff !== 0) {
        if (sc < ce && text.charCodeAt(sc) === keyMeta.diff) sc++;
        else break;
      }
      const is = sc;
      while (sc < ce && isBlank(text.charCodeAt(sc))) sc++;
      if (sc >= ce || sc - is < indent) break;
      const c2 = text.charCodeAt(sc);
      if (c2 === 35 || (c2 === 45 && (sc + 1 === ce || isBlank(text.charCodeAt(sc + 1))))) break;
      if (YAML_NESTED_KEY.test(text.slice(sc, Math.min(ce, sc + 128)))) break;
      let tr = ce;
      while (tr > sc && text.charCodeAt(tr - 1) <= 32) tr--;
      end = tr;
      p = nl < n ? nl + 1 : n;
    }
    if (end > firstSpan.e) return { s: firstSpan.s, e: end, kind: firstSpan.kind };
  }
  return firstSpan;
}

/** The letter after a backslash in an escaped line break or tab, as a log line writes one: n, r or t. */
const isEscapeLetter = (c: number): boolean => c === 110 || c === 114 || c === 116;

/**
 * Past what sits between two elements: blanks, line breaks, line breaks a log line escaped, and the `+` or `-` that
 * opens a line of a diff.
 */
function gapEnd(text: string, from: number, stop: number): number {
  let p = from;
  while (p < stop) {
    const c = text.charCodeAt(p);
    if (c <= 32) p++;
    else if (c === 92 && isEscapeLetter(text.charCodeAt(p + 1))) p += 2;
    else if ((c === 43 || c === 45) && p > 0 && text.charCodeAt(p - 1) === 10) p++;
    else break;
  }
  return p;
}

/** The same gap read backwards from `to`, no further back than `floor`. */
function gapStart(text: string, to: number, floor: number): number {
  let e = to;
  while (e > floor) {
    const c = text.charCodeAt(e - 1);
    if (c <= 32) e--;
    else if (isEscapeLetter(c) && e - 2 >= floor && text.charCodeAt(e - 2) === 92) e -= 2;
    else if ((c === 43 || c === 45) && e - 2 >= floor && text.charCodeAt(e - 2) === 10) e--;
    else break;
  }
  return e;
}

/**
 * The text of the element whose opening tag ends at `gt`, up to `</tag>`: one value, maybe on its own line between
 * the tags, maybe inside CDATA. Null when the element holds other elements or several lines of text, or does not close.
 */
function elementText(text: string, gt: number, tag: string): { s: number; e: number } | null {
  const stop = Math.min(text.length, gt + 1 + BARE_MAX);
  let s = gapEnd(text, gt + 1, stop);
  let e: number;
  let close: number;
  if (text.startsWith("<![CDATA[", s)) {
    s += 9;
    e = text.indexOf("]]>", s);
    if (e === -1 || e >= stop) return null;
    close = gapEnd(text, e + 3, stop);
  } else {
    close = s;
    while (close < stop && text.charCodeAt(close) !== 60) close++;
    if (close >= stop) return null;
    e = gapStart(text, close, s);
    for (let k = s; k < e; k++) {
      const c = text.charCodeAt(k);
      if (c === 10 || (c === 92 && text.charCodeAt(k + 1) === 110)) return null;
    }
  }
  if (!text.startsWith(`</${tag}`, close)) return null;
  const after = text.charCodeAt(close + 2 + tag.length);
  if (after !== 62 && !isBlank(after)) return null;
  return { s, e };
}

/** `<value>`, `<string>` or `<data>` right after `at`, blanks and line breaks between: the text of that element. */
function nextValueElement(text: string, at: number): { s: number; e: number } | null {
  const p = gapEnd(text, at, Math.min(text.length, at + XML_SCAN));
  const m = XML_VALUE_ELEMENT.exec(text.slice(p, p + 8));
  return m ? elementText(text, p + m[0].length - 1, m[1]) : null;
}

/**
 * Element text that names no secret: a reference, a placeholder, a sentence, or in a PascalCase element (JSX, as in
 * `<ApiKey>Copied</ApiKey>`) one plain word.
 */
function xmlTextSpan(text: string, range: { s: number; e: number } | null, info: KeyInfo, words: boolean): Span | null {
  if (range === null) return null;
  const value = text.slice(range.s, range.e);
  if (keptValue(value, info) || isProse(value)) return null;
  if (words && LETTERS_ONLY.test(value) && readsAsWords(value)) return null;
  return { s: range.s, e: range.e, kind: valueKind(info, value) };
}

/**
 * XML config holds a secret in the text of an element named for it (`<password>...</password>`), or beside a key or
 * name attribute that names it: in the value attribute of the same tag (`<add key="DbPassword" value="..."/>`), in
 * the element text (`<entry key="api.secret">...</entry>`) or in a `<value>` child. Java properties XML and plists
 * name it in a `<key>` element and hold it in the next one. Element text counts only when the same element closes
 * right after it, so a type argument such as `Array<Token>` is never read as a tag.
 */
function xmlValue(text: string, ks: number, ke: number, info: KeyInfo): Span | null {
  if (text.charCodeAt(ks - 1) === 62) {
    // `<key>api.secret</key><value>...</value>` and `<key>ApiToken</key>\n<string>...</string>`.
    if (!info.keywordLast || ks < 5 || !text.startsWith("<key>", ks - 5) || !text.startsWith("</key>", ke)) return null;
    return xmlTextSpan(text, nextValueElement(text, ke + 6), info, false);
  }
  const floor = Math.max(0, ks - XML_SCAN);
  let lt = ks - 1;
  for (; lt >= floor; lt--) {
    const c = text.charCodeAt(lt);
    if (c === 60) break;
    if (c === 62 || c === 10) return null;
  }
  if (lt < floor) return null;
  let tagEnd = lt + 1;
  while (tagEnd < ke && (inTable(KEY_CHARS, text.charCodeAt(tagEnd)) || text.charCodeAt(tagEnd) === 58)) tagEnd++;
  const tag = text.slice(lt + 1, tagEnd);
  if (tag.length === 0) return null;
  const element = tagEnd === ke;
  const attrHead = text.slice(Math.max(lt, ks - 24), ks);
  if (element ? !info.keywordLast : !(isQuote(text.charCodeAt(ks - 1)) && text.charCodeAt(ke) === text.charCodeAt(ks - 1) &&
    XML_NAME_ATTR.test(attrHead))) return null;
  // A capitalised tag is a JSX component (or a PascalCase config element); a lower-case HTML tag may be JSX too.
  const pascal = tag.charCodeAt(0) >= 65 && tag.charCodeAt(0) <= 90;
  if (!element && (pascal || HTML_TAGS.has(tag.toLowerCase())) && XML_KEY_ATTR.test(attrHead)) return null;
  // The end of the tag.
  let gt = ke;
  const cap = Math.min(text.length, ke + XML_SCAN);
  for (; gt < cap; gt++) {
    const c = text.charCodeAt(gt);
    if (c === 62) break;
    if (c === 60 || c === 10) return null;
  }
  if (gt >= cap) return null;
  if (!element) {
    const attr = XML_VALUE_ATTR.exec(text.slice(lt, gt));
    if (attr) return quotedValue(text, lt + attr.index + attr[0].length, false, info);
  }
  if (text.charCodeAt(gt - 1) === 47) return null; // `<add ... />` has no text.
  const own = elementText(text, gt, tag);
  if (own !== null) return xmlTextSpan(text, own, info, pascal);
  // `<setting name="password"><value>...</value></setting>` and `<AdministratorPassword><Value>...</Value>`.
  return xmlTextSpan(text, nextValueElement(text, gt + 1), info, pascal);
}

export function detectAssignments(text: string, out: Span[]): void {
  const n = text.length;
  let covered = 0;
  let lineStart = 0;
  let lineEnd = -1;
  KEY_HINT.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = KEY_HINT.exec(text)) !== null) {
    const hit = m.index;
    if (hit < covered) { KEY_HINT.lastIndex = covered; continue; }
    // The whole key name around the hit, bounded on both sides. The secret word sits near the end of a name, so the
    // short side is checked first, and the long side reaches far enough for flattened property and env names.
    let ke = hit + m[0].length;
    const ceiling = Math.min(n, ke + KEY_MAX);
    while (ke < ceiling && inTable(KEY_CHARS, text.charCodeAt(ke))) ke++;
    if (ke === ceiling && ke < n && inTable(KEY_CHARS, text.charCodeAt(ke))) continue;
    let ks = hit;
    const floor = Math.max(0, hit - KEY_BACK_MAX);
    while (ks > floor && inTable(KEY_CHARS, text.charCodeAt(ks - 1))) ks--;
    if (ks === floor && ks > 0 && inTable(KEY_CHARS, text.charCodeAt(ks - 1))) continue;
    covered = ke;
    KEY_HINT.lastIndex = ke;
    let nameStart = ks;
    while (nameStart < ke && (text.charCodeAt(nameStart) === 45 || text.charCodeAt(nameStart) === 46)) nameStart++;
    let nameEnd = ke;
    while (nameEnd > nameStart && (text.charCodeAt(nameEnd - 1) === 45 || text.charCodeAt(nameEnd - 1) === 46)) nameEnd--;
    if (nameEnd !== ke || nameEnd - nameStart < 2) continue;
    const info = classifyKey(text.slice(nameStart, nameEnd));
    if (!info) continue;
    const beside = besideName(text, ks, ke, info, out);
    if (beside > 0) {
      covered = Math.max(covered, beside);
      continue;
    }

    // Closing quote of a quoted key, a subscript bracket, TypeScript's optional mark, then the separator.
    let i = ke;
    let c = text.charCodeAt(i);
    let quotedKey = false;
    if (c === 92 && isQuote(text.charCodeAt(pastEscapes(text, i)))) { quotedKey = true; i = pastEscapes(text, i) + 1; }
    else if (isQuote(c)) { quotedKey = true; i++; }
    if (text.charCodeAt(i) === 93) i++;
    let optional = false;
    if (text.charCodeAt(i) === 63) { optional = true; i++; }
    const beforeSep = i;
    i = skipBlanks(text, i, 12);
    c = text.charCodeAt(i);
    let sep: ":" | "=" | " ";
    if (c === 58) {
      const next = text.charCodeAt(i + 1);
      if (next === 58) continue;
      if (next === 61) { sep = "="; i += 2; } else { sep = ":"; i++; }
      // `a:b` with no blank and no quote is a URN, a time or a scheme far more often than a key and its value.
      if (sep === ":" && !quotedKey && !isBlank(next) && !isQuote(next) && next !== 10 && next !== 13) continue;
    } else if (c === 61 || (c === 63 && info.upper && text.charCodeAt(i + 1) === 61)) {
      if (c === 63) i++; // `DB_PASSWORD ?= ...` in a Makefile.
      const next = text.charCodeAt(i + 1);
      // `DB_PASSWORD==x9...` in an env file: the value starts with `=`. Elsewhere `==` compares.
      if (next === 126 || (next === 61 && !(info.upper && i === ke && opensLine(text, ks) && EQUALS_FIRST.test(text.slice(i + 1, i + 80))))) continue;
      sep = "=";
      i += next === 62 ? 2 : 1;
    } else if (text.charCodeAt(ks) === 45 && i > beforeSep && info.keywordLast &&
      (c !== 45 || dashFirst(text, i)) &&
      (nameStart - ks >= 2 || (info.passwordish && ks > 0 && isBlank(text.charCodeAt(ks - 1))))) {
      sep = " "; // `--password value` on a command line, and `-storepass value`. A single dash that opens a line is the mark of a diff.
    } else {
      const span = xmlValue(text, ks, ke, info);
      if (span && span.e > span.s) {
        out.push(span);
        covered = Math.max(covered, span.e);
      }
      continue;
    }
    const afterSep = i;
    let vs = sep === " " ? i : skipBlanks(text, i, 12);
    // `password: &db_password ...`: a name for the value, and then the value.
    if (sep === ":" && text.charCodeAt(vs) === 38) vs += YAML_ANCHOR.exec(text.slice(vs, vs + 72))?.[0].length ?? 0;
    if (vs >= n) continue;
    if (hit > lineEnd || vs > lineEnd) {
      lineStart = text.lastIndexOf("\n", hit - 1) + 1;
      const newline = text.indexOf("\n", vs);
      lineEnd = newline === -1 ? n : newline;
      if (lineEnd > 0 && text.charCodeAt(lineEnd - 1) === 13) lineEnd--;
    }
    // The text before the key on its line, or the last 120 characters of it on a long line.
    const whole = ks - lineStart <= 120;
    const head = whole ? text.slice(lineStart, ks) : text.slice(ks - 120, ks);
    if (sep === ":" && TERNARY.test(head)) continue; // `cond ? "a_token" : "b"` is not a key and a value.
    const leading = whole && LINE_LEADING.test(head);
    const assignCtx: AssignContext = {
      info, sep, optional, lineEnd,
      spaced: sep === "=" && i - 1 > beforeSep && vs > afterSep,
      leading,
      declared: DECLARED.test(head),
      field: sep === "=" && afterField(head),
    };
    let span: Span | null = null;
    if (vs >= lineEnd) {
      if (sep === ":" && leading) span = yamlNextLineScalar(text, lineStart, lineEnd, assignCtx);
    } else if (sep === ":" && leading && text.charCodeAt(vs) === 35) {
      span = yamlNextLineScalar(text, lineStart, lineEnd, assignCtx);
    } else if (sep === ":" && leading && (text.charCodeAt(vs) === 124 || text.charCodeAt(vs) === 62) &&
        YAML_BLOCK_HEADER.test(text.slice(vs, lineEnd))) {
      span = yamlBlockScalar(text, lineStart, lineEnd, assignCtx);
    } else {
      if (!quotedKey && vs - lineStart <= 512 && closesString(text, lineStart, vs)) continue;
      span = parseValue(text, vs, assignCtx);
    }
    if (span && info.bare && !passIsPassword(text.slice(Math.max(0, ks - 160), ks), text.slice(span.s, span.e),
      info.flat === "pw" || (info.upper && leading && sep === "=" && !assignCtx.spaced))) span = null;
    if (span && span.e > span.s) {
      out.push(span);
      covered = Math.max(covered, span.e);
      // `password = "abc" + "def"`: the rest of the value is in the literals after it.
      const close = text.charCodeAt(span.e) === 92 ? span.e + 1 : span.e;
      if (isQuote(text.charCodeAt(close))) covered = Math.max(covered, continuedValue(text, close, span.kind!, out));
    }
  }
}

// ---- URLs with credentials and connection strings --------------------------------------------------------------

export function detectUrlCredentials(text: string, out: Span[], userinfoAts: Set<number>): void {
  const n = text.length;
  let from = 0;
  for (;;) {
    const sep = text.indexOf("://", from);
    if (sep === -1) return;
    from = sep + 3;
    let schemeStart = sep;
    const floor = Math.max(0, sep - 24);
    while (schemeStart > floor && inTable(SCHEME_CHARS, text.charCodeAt(schemeStart - 1))) schemeStart--;
    const scheme = text.slice(schemeStart, sep).toLowerCase().replace(/^[^a-z]+/, "");
    if (!scheme) continue;
    const authority = sep + 3;
    const cap = Math.min(n, authority + AUTHORITY_MAX);
    let segEnd = authority;
    while (segEnd < cap && !inTable(AUTHORITY_STOP, text.charCodeAt(segEnd))) segEnd++;
    const seg = text.slice(authority, segEnd);
    let hostEnd = seg.length;
    for (let i = 0; i < seg.length; i++) {
      const c = seg.charCodeAt(i);
      if (c === 47 || c === 63 || c === 35) { hostEnd = i; break; }
    }
    let at = hostEnd > 0 ? seg.lastIndexOf("@", hostEnd - 1) : -1;
    if (at === -1) {
      // A password may hold "/", "?" or "#" unescaped. A colon followed by anything but a port number says so.
      const colon = seg.indexOf(":");
      if (colon === -1 || colon >= hostEnd || seg.charCodeAt(0) === 91 || /^\d*$/.test(seg.slice(colon + 1, hostEnd))) continue;
      at = seg.lastIndexOf("@");
    }
    if (at <= 0) continue;
    userinfoAts.add(authority + at);
    const colon = seg.indexOf(":");
    const kind: RedactionKind = CONNECTION_SCHEMES.has(scheme) || CONNECTION_SCHEMES.has(scheme.split(/[+:]/)[0])
      ? "connection_string" : "url_credentials";
    if (colon === -1 || colon > at) {
      // A token in the user position, as in https://<token>@host.
      const user = seg.slice(0, at);
      if (user.length >= 20 && /[0-9]/.test(user) && !isPlaceholder(user) && !isReference(user)) {
        out.push({ s: authority, e: authority + at, kind });
      }
      continue;
    }
    const password = seg.slice(colon + 1, at);
    if (password.length === 0 || password === REDACTED || isPlaceholder(password) || isReference(password)) continue;
    out.push({ s: authority + colon + 1, e: authority + at, kind });
  }
}

// ---- Email addresses -------------------------------------------------------------------------------------------

export function detectEmails(text: string, out: Span[], userinfoAts: ReadonlySet<number>): void {
  const n = text.length;
  let from = 0;
  for (;;) {
    const at = text.indexOf("@", from);
    if (at === -1) return;
    from = at + 1;
    if (userinfoAts.has(at)) continue;
    let s = at;
    const floor = Math.max(0, at - 64);
    while (s > floor && inTable(EMAIL_LOCAL, text.charCodeAt(s - 1))) s--;
    while (s < at && text.charCodeAt(s) === 46) s++;
    if (s === at) continue;
    let e = at + 1;
    const cap = Math.min(n, at + 1 + 253);
    while (e < cap && inTable(EMAIL_DOMAIN, text.charCodeAt(e))) e++;
    while (e > at + 1 && (text.charCodeAt(e - 1) === 46 || text.charCodeAt(e - 1) === 45)) e--;
    const domain = DOMAIN.exec(text.slice(at + 1, e));
    if (!domain || FILE_SUFFIXES.has(domain[1].toLowerCase())) continue;
    // scp-style remotes such as git@host:org/repo are addresses of a host, not of a person.
    if (text.charCodeAt(e) === 58 && text.slice(s, at) === "git") continue;
    out.push({ s, e, kind: "email" });
    from = e;
  }
}

// ---- Random-looking strings ------------------------------------------------------------------------------------

const blankOut = (m: string): string => " ".repeat(m.length);

/**
 * A 40 or 64 character lower-case hex string is a commit id or a SHA-256 digest almost everywhere, so the random
 * test passes over it. It is also what `openssl rand -hex 32` makes. As a whole string literal, with a word before it
 * on its line or the line above that speaks of a key and none that speaks of a hash, it is taken as a key:
 * `hmac.new(b"...")`, `const key = "..."`. So is one that a call decodes into bytes.
 */
function hexKeyLiteral(text: string, s: number, e: number): boolean {
  // Double or single quotes only: a backtick around a hash is inline code in Markdown.
  const quote = text.charCodeAt(s - 1);
  if ((quote !== 34 && quote !== 39) || text.charCodeAt(e) !== quote) return false;
  const token = text.slice(s, e);
  if (isSequence(token) || shannon(token) < ENTROPY_MIN) return false;
  // This line and the one before it, as in `"name": "artifact-digest",` above `"value": "..."`.
  let ls = s - 1;
  const floor = Math.max(0, ls - 160);
  let breaks = 0;
  let lineStart = floor;
  while (ls > floor) {
    if (text.charCodeAt(ls - 1) === 10) {
      if (++breaks === 1) lineStart = ls;
      else break;
    }
    ls--;
  }
  if (breaks === 0) lineStart = ls;
  const clean = (from: number, to: number): string =>
    text.slice(from, to).replace(ALGORITHM_LITERAL, blankOut).replace(PATH_WORDS, blankOut);
  const line = clean(lineStart, s - 1);
  for (const word of line.split(WORD_SPLIT)) if (DIGEST_WORDS.has(word.toLowerCase())) return false;
  // On its own line, the key is named close to the literal: `const key = "..."`, `jwt.encode(payload, "...")`. On a
  // long line of JSON, a word further back belongs to another field.
  const named = line.slice(Math.max(0, line.length - HEX_NAME_REACH)).split(WORD_SPLIT);
  if (line.length > HEX_NAME_REACH) named.shift();
  // The line above names a key only for a literal that opens its own line, as an element of a list under it does.
  const opens = line.trim().length === 0;
  const above = lineStart > ls ? clean(ls, lineStart).split(WORD_SPLIT) : [];
  const decoder = HEX_DECODER.exec(text.slice(Math.max(0, s - 40), s));
  let key = decoder !== null && (decoder[1] === undefined || HEX_ENCODING_NEXT.test(text.slice(e, e + 16)));
  for (const word of named) if (KEY_WORDS.has(word.toLowerCase())) key = true;
  for (const word of above) {
    const lower = word.toLowerCase();
    if (DIGEST_WORDS.has(lower)) return false;
    if (opens && KEY_WORDS.has(lower)) key = true;
  }
  return key;
}

export function detectHighEntropy(text: string, out: Span[]): void {
  const n = text.length;
  // The last quoted hex literal: where its closing quote ends, its length, and whether it was taken as a key.
  let hexEnd = -1;
  let hexLength = 0;
  let hexKey = false;
  let i = 0;
  while (i < n) {
    if (!inTable(RUN_CHARS, text.charCodeAt(i)) && !isPercentBase64Sep(text, i)) { i++; continue; }
    let j = i;
    let decodedLen = 0;
    while (j < n) {
      if (inTable(RUN_CHARS, text.charCodeAt(j))) { j++; decodedLen++; }
      else if (isPercentBase64Sep(text, j)) { j += 3; decodedLen++; }
      else break;
    }
    if ((j - i === 40 || j - i === 64) && decodedLen === j - i && LOWER_HEX_ONLY.test(text.slice(i, j))) {
      // The next element of a list of hex literals is what the first one was: under `"commits": [` the word that
      // names the list is lines away from the later elements.
      const sibling = hexLength === j - i && i - 1 - hexEnd <= 64 && HEX_LIST_GAP.test(text.slice(hexEnd, i - 1)) &&
        isQuote(text.charCodeAt(i - 1)) && text.charCodeAt(j) === text.charCodeAt(i - 1);
      const key: boolean = sibling ? hexKey : hexKeyLiteral(text, i, j);
      if (key) out.push({ s: i, e: j, kind: "high_entropy" });
      if (isQuote(text.charCodeAt(j))) { hexEnd = j + 1; hexLength = j - i; hexKey = key; }
    } else if (decodedLen >= ENTROPY_MIN_LENGTH) {
      const found = randomPart(text.slice(i, j));
      if (found) {
        for (const [from, to] of found) {
          let e = i + to;
          // Base64 padding ('=' or URL-encoded '%3D') belongs to the value.
          if (e === j) {
            let pads = 0;
            while (e < n && pads < 2) {
              if (text.charCodeAt(e) === 61) { e++; pads++; }
              else if (isPercentPad(text, e)) { e += 3; pads++; }
              else break;
            }
          }
          out.push({ s: i + from, e, kind: "high_entropy" });
        }
      }
    }
    i = j;
  }
}

/** Run every redaction scanner once and return all detected spans. */
export function scanAll(text: string): Span[] {
  const spans: Span[] = [];
  const userinfoAts = new Set<number>();
  detectPrivateKeys(text, spans);
  detectTokens(text, spans);
  detectUrlCredentials(text, spans, userinfoAts);
  detectAssignments(text, spans);
  detectBeside(text, spans);
  detectRows(text, spans);
  detectCommandPasswords(text, spans);
  detectCallArguments(text, spans);
  detectSettingLines(text, spans);
  detectPgpass(text, spans);
  detectEmails(text, spans, userinfoAts);
  detectHighEntropy(text, spans);
  detectSplitLiterals(text, spans);
  return spans;
}
