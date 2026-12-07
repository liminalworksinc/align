// Linear-time secret scanners: provider tokens, PEM keys, assignments, URL credentials, emails, high-entropy runs.
import { REDACTED } from "../../../redact.ts";
import {
  isPercentBase64Sep, isPercentPad, isProse, keptValue, quotedSentence, randomPart, readsAsWords, startsSentence,
} from "./normalize.ts";
import {
  AUTH_SCHEME, AUTHORITY_MAX, AUTHORITY_STOP, BARE_MAX, BARE_STOP, CALL_OR_INDEX, CLOSES_OBJECT, CODE_AFTER_QUOTE,
  CONNECTION_SCHEMES, DECLARED, DOMAIN, EMAIL_DOMAIN, EMAIL_LOCAL, ENTROPY_MIN_LENGTH, ENV_LOOKUP, FILE_SUFFIXES,
  FLAG_NOUNS, HYPHEN_WORD, IDENTIFIER, KEY_CHARS, KEY_HINT, KEY_MAX, KNOWN_ROOTS, LETTERS_ONLY, LINE_LEADING,
  MEMBER_CHAIN, MIN_VALUE, MORE_PAIRS, MULTI_WORD, NEGATION, NEXT_PAIR, NEXT_WORD, OPERATOR_AFTER, PASCAL, PEM_BEGIN,
  PEM_BODY, PEM_END, PEM_MAX, PLAIN_WORD, QUOTED_MAX, REGEX_BODY, REGEX_LITERAL, RUN_CHARS, SCHEME_CHARS, STOP_WORDS,
  STRING_PREFIX, TERNARY, TOKEN_RULES, TRAILING_COMMENT, TYPE_NAMES, YAML_BLOCK_HEADER, YAML_NESTED_KEY, classifyKey,
  inTable, isBlank, isPlaceholder, isQuote, isReference, skipBlanks, valueKind,
  type KeyInfo, type RedactionKind, type Span,
} from "./patterns.ts";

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
  readonly lineEnd: number;
}

function quotedValue(text: string, quoteAt: number, escaped: boolean, ctx: AssignContext): Span | null {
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
  if (keptValue(value, ctx.info)) return null;
  if (quotedSentence(value, ctx.info)) return null;
  const scheme = AUTH_SCHEME.exec(value);
  if (scheme) {
    const credential = value.slice(scheme[0].length);
    if (keptValue(credential, ctx.info) || PLAIN_WORD.test(credential)) return null;
    return { s: s + scheme[0].length, e, kind: scheme[1].toLowerCase() === "basic" ? "basic_auth" : "bearer_token" };
  }
  return { s, e, kind: valueKind(ctx.info, value) };
}

function isType(token: string, tail: string, ctx: AssignContext): boolean {
  const base = /^[A-Za-z_$][A-Za-z0-9_$]*/.exec(token);
  if (!base) return false;
  if (TYPE_NAMES.has(base[0])) return true;
  if (!PASCAL.test(base[0])) return false;
  return ctx.optional || ctx.declared || token.length > base[0].length || /^\s{0,2}[;,)|[<>={&?]/.test(tail);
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
  // Objects, arrays, block scalars, heredocs and YAML anchors are structure, not a scalar on this line.
  if (first === 123 || first === 91 || first === 40 || first === 124 || first === 62 || first === 60 || first === 38 || first === 42) {
    return null;
  }
  const info = ctx.info;
  const lineEnd = ctx.lineEnd;
  const cap = Math.min(lineEnd, vs + BARE_MAX);
  let te = vs;
  for (; te < cap; te++) {
    const c = text.charCodeAt(te);
    if (inTable(BARE_STOP, c)) break;
    // An escaped line break in a string literal ends the value as a real one does.
    if (c === 92 && (text.charCodeAt(te + 1) === 110 || text.charCodeAt(te + 1) === 114)) break;
  }
  let token = text.slice(vs, te);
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
  if (info.workingDirectory) return null;

  const envStyle = ctx.leading && ctx.sep === "=" && !ctx.spaced && info.upper;
  const literal = envStyle || (ctx.leading && !punctuated && (ctx.sep === ":" || (ctx.sep === "=" && !ctx.spaced)));
  if (!envStyle) {
    if (ctx.sep === ":" && isType(token, tail, ctx)) return defaultAfterType(text, te, ctx, token);
    if (CALL_OR_INDEX.test(rest)) return null;
    const chain = MEMBER_CHAIN.exec(token);
    if (chain && (!literal || KNOWN_ROOTS.has(chain[1]))) return null;
    if (!literal && NEGATION.test(token)) return null;
    if (IDENTIFIER.test(token)) {
      if (ctx.declared || info.codeRoot || CLOSES_OBJECT.test(tail) || OPERATOR_AFTER.test(tail)) return null;
      // "one token: drop the quotes" in a sentence. A plain word with more words after it is not a value.
      if (ctx.sep === ":" && !ctx.leading && PLAIN_WORD.test(token) && NEXT_WORD.test(tail)) return null;
    }
    // "auth: sign-in from a foreign origin" in a test name or a comment.
    if (ctx.sep === ":" && !ctx.leading && HYPHEN_WORD.test(token) && NEXT_WORD.test(tail) && isProse(rest)) return null;
    if (IDENTIFIER.test(token)) {
      if (follow === 59 && !NEXT_PAIR.test(tail)) return null; // A statement ends here.
      if (!literal && MULTI_WORD.test(token) && readsAsWords(token)) return null;
      // `{ access_token: access, ... }`: one plain word after a colon, outside a config line, is a variable.
      if (!literal && ctx.sep === ":" && LETTERS_ONLY.test(token) && (token.length <= 12 || readsAsWords(token))) return null;
      if (ctx.sep === ":" && startsSentence(token, rest)) return null;
      if (ctx.sep === " " && (STOP_WORDS.has(token.toLowerCase()) || FLAG_NOUNS.has(token.toLowerCase()))) return null;
    }
  }
  let end = te;
  if (literal && !punctuated && tail.trim().length > 0 && !MORE_PAIRS.test(tail) && !TRAILING_COMMENT.test(tail)) {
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

function parseValue(text: string, vs: number, ctx: AssignContext): Span | null {
  if (vs >= ctx.lineEnd) return null;
  let at = vs;
  const prefix = STRING_PREFIX.exec(text.slice(vs, vs + 3));
  if (prefix) at += prefix[0].length;
  let c = text.charCodeAt(at);
  let escaped = false;
  if (c === 92 && isQuote(text.charCodeAt(at + 1))) { escaped = true; at++; c = text.charCodeAt(at); }
  if (isQuote(c)) return quotedValue(text, at, escaped, ctx);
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
    // The whole key name around the hit, bounded on both sides.
    let ks = hit;
    const floor = Math.max(0, hit - KEY_MAX);
    while (ks > floor && inTable(KEY_CHARS, text.charCodeAt(ks - 1))) ks--;
    if (ks === floor && ks > 0 && inTable(KEY_CHARS, text.charCodeAt(ks - 1))) continue;
    let ke = hit + m[0].length;
    const ceiling = Math.min(n, ke + KEY_MAX);
    while (ke < ceiling && inTable(KEY_CHARS, text.charCodeAt(ke))) ke++;
    if (ke === ceiling && ke < n && inTable(KEY_CHARS, text.charCodeAt(ke))) continue;
    covered = ke;
    KEY_HINT.lastIndex = ke;
    let nameStart = ks;
    while (nameStart < ke && (text.charCodeAt(nameStart) === 45 || text.charCodeAt(nameStart) === 46)) nameStart++;
    let nameEnd = ke;
    while (nameEnd > nameStart && (text.charCodeAt(nameEnd - 1) === 45 || text.charCodeAt(nameEnd - 1) === 46)) nameEnd--;
    if (nameEnd !== ke || nameEnd - nameStart < 3) continue;
    const info = classifyKey(text.slice(nameStart, nameEnd));
    if (!info) continue;

    // Closing quote of a quoted key, a subscript bracket, TypeScript's optional mark, then the separator.
    let i = ke;
    let c = text.charCodeAt(i);
    let quotedKey = false;
    if (c === 92 && isQuote(text.charCodeAt(i + 1))) { quotedKey = true; i += 2; }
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
    } else if (c === 61) {
      const next = text.charCodeAt(i + 1);
      if (next === 61 || next === 126) continue;
      sep = "=";
      i += next === 62 ? 2 : 1;
    } else if (nameStart - ks >= 2 && text.charCodeAt(ks) === 45 && i > beforeSep && info.keywordLast && c !== 45) {
      sep = " "; // `--password value` on a command line.
    } else {
      continue;
    }
    const afterSep = i;
    const vs = sep === " " ? i : skipBlanks(text, i, 12);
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
    if (span && span.e > span.s) {
      out.push(span);
      covered = Math.max(covered, span.e);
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

export function detectHighEntropy(text: string, out: Span[]): void {
  const n = text.length;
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
    if (decodedLen >= ENTROPY_MIN_LENGTH) {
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
  detectEmails(text, spans, userinfoAts);
  detectHighEntropy(text, spans);
  return spans;
}
