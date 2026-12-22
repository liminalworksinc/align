// Secrets that no name and no prefix marks where they stand: the password in a command's arguments, a line of a
// PostgreSQL password file, and a key written as several string literals side by side. Every scan is linear.
import { isPercentBase64Sep, keptValue, randomPart } from "./normalize.ts";
import {
  ALNUM, FILE_SUFFIXES, LOWER_HEX_ONLY, RUN_CHARS, TOKEN_RULES, classifyKey, inTable, isBlank, isPlaceholder, isQuote, isReference,
  type KeyInfo, type RedactionKind, type Span,
} from "./patterns.ts";

/** The rules for a value whose key is named `password`: references, placeholders and paths are kept. */
const PASSWORD: KeyInfo = classifyKey("password")!;

// ---- Command arguments -----------------------------------------------------------------------------------------

/** How a program takes a password: `user:password` after an option, the option's next word, or glued to the option. */
interface CommandForm { readonly pair?: RegExp; readonly next?: RegExp; readonly glued?: RegExp }
const MYSQL: CommandForm = { glued: /^-p(?=.)/ };
const COMMANDS: Readonly<Record<string, CommandForm>> = {
  curl: { pair: /^(?:-[A-Za-z]*[uU]|--user|--proxy-user)(?:$|=)/ },
  mysql: MYSQL, mysqldump: MYSQL, mysqladmin: MYSQL, mysqlimport: MYSQL, mariadb: MYSQL, "mariadb-dump": MYSQL, "mariadb-admin": MYSQL,
  sshpass: { next: /^-p$/, glued: /^-p(?=.)/ },
  "redis-cli": { next: /^-a$/ },
};
/** `docker login`, `podman login` and `helm registry login`: `-p` means something else in their other commands. */
const LOGIN: CommandForm = { next: /^-p$/, glued: /^-p(?=.)/ };
const COMMAND = /(?<![A-Za-z0-9_.-])(?:curl|mysql(?:dump|admin|import)?|mariadb(?:-dump|-admin)?|sshpass|redis-cli|(?:docker|podman|helm[ \t]{1,8}registry)[ \t]{1,8}login)(?=[ \t])/g;
const COMMAND_HINTS = ["curl", "mysql", "mariadb", "sshpass", "redis-cli", "docker", "podman", "helm"];
/** How far one command is read. A command longer than this is read on from there as if it began again. */
const COMMAND_MAX = 4096;
/** `-p3306:3306` publishes a port when `mysql` is the name of a container. */
const PORTS = /^[\d.]+(?::\d+){1,2}(?:\/(?:tcp|udp))?$/;

/** The end of the word at `at`. A quote groups what is inside it; `stop` ends every word. */
function wordEnd(text: string, at: number, stop: number): number {
  let i = at;
  while (i < stop) {
    const c = text.charCodeAt(i);
    if (c <= 32 || c === 59 || c === 124 || c === 38 || c === 60 || c === 62 || c === 41 || c === 96) break;
    if (c === 92) {
      const next = text.charCodeAt(i + 1);
      if (next === 110 || next === 114 || next === 10 || next === 13) break;
      i += 2;
      continue;
    }
    if (c === 34 || c === 39) {
      let close = i + 1;
      while (close < stop && text.charCodeAt(close) !== c && text.charCodeAt(close) !== 10) close++;
      // A quote with no partner on the line closes the string the whole command sits in.
      if (close >= stop || text.charCodeAt(close) !== c) break;
      i = close + 1;
      continue;
    }
    i++;
  }
  return Math.min(i, stop);
}

function pushValue(text: string, from: number, to: number, out: Span[]): void {
  let s = from;
  let e = to;
  if (e - s >= 2 && isQuote(text.charCodeAt(s)) && text.charCodeAt(e - 1) === text.charCodeAt(s)) { s++; e--; }
  const value = text.slice(s, e);
  if (keptValue(value, PASSWORD) || PORTS.test(value)) return;
  out.push({ s, e, kind: "assignment" });
}

/** `curl -u name:password`, `mysql -ppassword`, `sshpass -p password`, `redis-cli -a password` and `docker login -p password`. */
export function detectCommandPasswords(text: string, out: Span[]): void {
  if (!COMMAND_HINTS.some((hint) => text.includes(hint))) return;
  COMMAND.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = COMMAND.exec(text)) !== null) {
    const form = COMMANDS[m[0]] ?? LOGIN;
    const stop = Math.min(text.length, m.index + m[0].length + COMMAND_MAX);
    let i = m.index + m[0].length;
    let wanted: "pair" | "next" | null = null;
    while (i < stop) {
      const c = text.charCodeAt(i);
      if (isBlank(c)) { i++; continue; }
      // A backslash at the end of a line carries the command on to the next one.
      if (c === 92 && (text.charCodeAt(i + 1) === 10 || (text.charCodeAt(i + 1) === 13 && text.charCodeAt(i + 2) === 10))) {
        i += text.charCodeAt(i + 1) === 10 ? 2 : 3;
        // The mark of a diff at the start of that line is not a word of the command.
        if ((text.charCodeAt(i) === 43 || text.charCodeAt(i) === 45) && isBlank(text.charCodeAt(i + 1))) i++;
        continue;
      }
      const end = wordEnd(text, i, stop);
      if (end === i) break;
      const word = text.slice(i, end);
      if (wanted === "next") { pushValue(text, i, end, out); wanted = null; }
      else {
        let from = i;
        let option: RegExpExecArray | null = null;
        if (wanted === null && form.pair && (option = form.pair.exec(word)) !== null) {
          if (option[0].endsWith("=")) { from = i + option[0].length; wanted = "pair"; }
          else { wanted = "pair"; i = end; continue; }
        }
        if (wanted === "pair") {
          wanted = null;
          const colon = text.indexOf(":", from);
          if (colon !== -1 && colon < end) {
            // `-u "name:password"`: the quotes hold both.
            const quoted = isQuote(text.charCodeAt(from)) && text.charCodeAt(end - 1) === text.charCodeAt(from) && end - from > 2;
            pushValue(text, colon + 1, quoted ? end - 1 : end, out);
          }
        } else if (form.next?.test(word)) wanted = "next";
        else if (form.glued && (option = form.glued.exec(word)) !== null) pushValue(text, i + option[0].length, end, out);
      }
      i = end;
    }
    COMMAND.lastIndex = Math.max(COMMAND.lastIndex, i);
  }
}

// ---- PostgreSQL password file ----------------------------------------------------------------------------------

const PGPASS = /:(\d{3,5}|\*):([^:\s"'`\\]{1,64}):([^:\s"'`\\]{1,64}):([^\s"'`]{3,256})(?=$|[\s"'`])/g;
const HOST = /^(?:\*|localhost|[A-Za-z0-9][A-Za-z0-9-]*(?:\.[A-Za-z0-9-]+)+|[A-Za-z][A-Za-z0-9-]{0,62})$/;

/** `host:port:database:user:password`, one word that stands alone. */
export function detectPgpass(text: string, out: Span[]): void {
  PGPASS.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = PGPASS.exec(text)) !== null) {
    let s = m.index;
    const floor = Math.max(0, s - 254);
    while (s > floor && (inTable(ALNUM, text.charCodeAt(s - 1)) || text.charCodeAt(s - 1) === 46 || text.charCodeAt(s - 1) === 45 ||
      text.charCodeAt(s - 1) === 42)) s--;
    const before = s === 0 ? 10 : text.charCodeAt(s - 1);
    if (before > 32 && before !== 43 && !isQuote(before)) continue;
    // A removed line of a diff starts with `-`, which is no part of a host.
    const host = text.slice(s, m.index).replace(/^-/, "");
    if (!HOST.test(host)) continue;
    const dotted = host.includes(".");
    // `cli.ts:120:...` is a place in a file, and `arn:*:...` is a pattern of names.
    if (dotted && FILE_SUFFIXES.has(host.slice(host.lastIndexOf(".") + 1).toLowerCase())) continue;
    if (m[1] === "*" && !dotted && host !== "*" && host !== "localhost") continue;
    if (/^[0-9a-f]{1,4}$/i.test(host) && /^[0-9a-f:]+$/i.test(m[0])) continue; // An IPv6 address.
    const value = m[4];
    if (value === "*" || value.includes("::") || keptValue(value, PASSWORD)) continue;
    const e = m.index + m[0].length;
    out.push({ s: e - value.length, e, kind: "assignment" });
    PGPASS.lastIndex = e;
  }
}

// ---- Adjacent string literals ----------------------------------------------------------------------------------

/** What joins two literals: `+`, `.`, `..`, `&`, a line continuation or only blanks, with diff marks at line starts. */
const JOIN = /^[ \t]*(?:\+|\.\.?|&|\\)?(?:[ \t]|\\?\r?\n(?:[+-](?![+-]))?)*(?:\+|\.\.?|&)?[ \t]*$/;
const JOIN_MAX = 160;
const FRAGMENTS_MAX = 64;

interface Piece { readonly s: number; readonly e: number }

/**
 * The literal that follows the one whose closing quote is at `quoteAt`, when nothing but a join sits between them:
 * where its text starts and where its closing quote is. Null when there is none.
 */
export function nextLiteral(text: string, quoteAt: number): Piece | null {
  if (!isQuote(text.charCodeAt(quoteAt))) return null;
  const cap = Math.min(text.length, quoteAt + 1 + JOIN_MAX);
  let open = quoteAt + 1;
  while (open < cap && !isQuote(text.charCodeAt(open))) {
    const c = text.charCodeAt(open);
    if (c > 32 && c !== 43 && c !== 45 && c !== 46 && c !== 38 && c !== 92) return null;
    open++;
  }
  if (open >= cap || open === quoteAt + 1) return null;
  const escaped = text.charCodeAt(open - 1) === 92 && text.charCodeAt(quoteAt - 1) === 92;
  const gap = text.slice(quoteAt + 1, escaped ? open - 1 : open);
  if (!JOIN.test(gap)) return null;
  const quote = text.charCodeAt(open);
  // Two backtick strings with only blanks between them are inline code in Markdown, not one literal.
  if (quote === 96 && !/[+.&]/.test(gap)) return null;
  const end = Math.min(text.length, open + 1 + COMMAND_MAX);
  for (let i = open + 1; i < end; i++) {
    const c = text.charCodeAt(i);
    if (c === 10) return null;
    if (c === quote) return { s: open + 1, e: escaped && text.charCodeAt(i - 1) === 92 ? i - 1 : i };
    if (c === 92 && !(escaped && text.charCodeAt(i + 1) === quote)) i++;
  }
  return null;
}

const isRun = (text: string, i: number): boolean => inTable(RUN_CHARS, text.charCodeAt(i)) || text.charCodeAt(i) === 46;
/** A whole commit id or SHA-256 digest is a value of its own, whatever stands beside it. */
const isDigest = (piece: string): boolean => (piece.length === 40 || piece.length === 64) && LOWER_HEX_ONLY.test(piece);

/**
 * `"sk_live_ab" + "cdef"`: neither literal shows the key, and the two together are one. Literals side by side are read
 * as one text, and what a provider pattern or the random test takes across a seam is taken from each of them.
 */
export function detectSplitLiterals(text: string, out: Span[]): void {
  const n = text.length;
  for (let i = 1; i < n; i++) {
    if (!isQuote(text.charCodeAt(i))) continue;
    const firstEnd = text.charCodeAt(i - 1) === 92 ? i - 1 : i;
    if (firstEnd === 0 || !isRun(text, firstEnd - 1)) continue;
    let next = nextLiteral(text, i);
    if (next === null) continue;
    let s = firstEnd;
    const floor = Math.max(0, firstEnd - 1024);
    while (s > floor && isRun(text, s - 1)) s--;
    const pieces: Piece[] = [{ s, e: firstEnd }];
    let quoteAt = i;
    while (next !== null && pieces.length < FRAGMENTS_MAX) {
      let e = next.s;
      while (e < next.e && isRun(text, e)) e++;
      if (e > next.s) pieces.push({ s: next.s, e });
      quoteAt = text.charCodeAt(next.e) === 92 ? next.e + 1 : next.e;
      // Only a literal that is one run to its end goes on into the one after it.
      if (e < next.e || next.e === next.s) break;
      next = nextLiteral(text, quoteAt);
    }
    if (pieces.length > 1) joined(text, pieces, out);
    // The last literal read may itself be joined to the ones after it. It is read again only when the chain ended early.
    i = Math.max(i, pieces.length >= FRAGMENTS_MAX ? quoteAt - 1 : quoteAt);
  }
}

function joined(text: string, pieces: readonly Piece[], out: Span[]): void {
  const parts = pieces.map((p) => text.slice(p.s, p.e));
  if (parts.some(isDigest)) return;
  const whole = parts.join("");
  if (whole.length < 16) return;
  const seams: number[] = [];
  let at = 0;
  for (const part of parts) { seams.push(at); at += part.length; }
  const take = (from: number, to: number, kind: RedactionKind): void => {
    if (!seams.some((seam) => seam > from && seam < to)) return;
    for (let k = 0; k < pieces.length; k++) {
      const s = Math.max(from, seams[k]);
      const e = Math.min(to, seams[k] + parts[k].length);
      if (e > s) out.push({ s: pieces[k].s + s - seams[k], e: pieces[k].s + e - seams[k], kind });
    }
  };
  for (const rule of TOKEN_RULES) {
    if (rule.tail || !rule.hints.some((hint) => whole.includes(hint))) continue;
    rule.re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = rule.re.exec(whole)) !== null) {
      if (rule.accept && !rule.accept(m[0])) continue;
      take(m.index, m.index + m[0].length, rule.kind);
    }
  }
  // A piece that is random by itself is taken by the scan of the plain text. A word beside it is not part of it.
  if (parts.some((part) => randomPart(part) !== null)) return;
  // The random test reads runs without dots, as the scan of the plain text does.
  for (let from = 0; from < whole.length;) {
    let to = from;
    while (to < whole.length && (inTable(RUN_CHARS, whole.charCodeAt(to)) || isPercentBase64Sep(whole, to))) to++;
    if (to > from) for (const [a, b] of randomPart(whole.slice(from, to)) ?? []) take(from + a, from + b, "high_entropy");
    from = to + 1;
  }
}

/** The literals after a redacted one that continue its value: `password = "abc" + "def"`. */
export function continuedValue(text: string, quoteAt: number, kind: RedactionKind, out: Span[]): number {
  let end = quoteAt;
  for (let k = 0; k < FRAGMENTS_MAX; k++) {
    const next = nextLiteral(text, end);
    if (next === null) break;
    const value = text.slice(next.s, next.e);
    if (value.trim().length > 0 && !isReference(value) && !isPlaceholder(value)) out.push({ s: next.s, e: next.e, kind });
    end = text.charCodeAt(next.e) === 92 ? next.e + 1 : next.e;
  }
  return end;
}
