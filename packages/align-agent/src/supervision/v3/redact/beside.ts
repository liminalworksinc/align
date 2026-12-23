// Secrets whose name stands beside them and not before a `:` or `=`: the argument after the name, what a variable falls
// back to, the `value` under a `name`, a call named for the secret, the word after PASSWORD in SQL. scanners.ts asks
// besideName about every name it finds; detectBeside reads the shapes that no name marks.
//
// Every look around a name is bounded, and every pattern starts at a literal, so the scan stays linear.
import { isProse, isSequence, keptValue, quotedValue, readsAsWords } from "./normalize.ts";
import {
  BARE_MAX, BARE_STOP, CALL_OR_INDEX, CHOSEN, DOMAIN, HEX_ONLY, MEMBER_CHAIN, STOP_WORDS, STRING_PREFIX, UUID, classifyKey, inTable, isBlank,
  isDigit, isOption, isPlaceholder, isQuote, isReference, valueKind, type KeyInfo, type Span,
} from "./patterns.ts";

/** The rules for a value whose key is named `password`. */
export const PASSWORD: KeyInfo = classifyKey("password")!;

/** Words with one separator between them: how a field, a kind or a label is written. */
const WORDS = /^[A-Za-z]+(?:[._-][A-Za-z]+)*$/;
/** A pass phrase of plain words: `correct horse battery staple`. */
const PHRASE = /^[a-z]{2,}(?: [a-z]{2,}){3,}$/;

/** `writePass`, `renderPass`: the word counts steps and tickets as often as it names a password, except after these. */
const STEP = /(?<!db|user|admin|root|require|smtp|mail|sql|pg|redis|ftp|ssh|proxy|become|sudo|auth|login|account|client|server|master|default|key|store|basic)pass$/;
/** An id: a short prefix and hex. */
const ID = /^[a-z]{1,8}[_-][0-9a-f]{8,}$/;

/**
 * Whether the value beside a name is the secret it names. `sure`: the form holds a value and never another name, as in
 * `define("DB_PASSWORD", "...")`, so a weak password counts. Elsewhere, as in a list of field names, only a value that
 * nobody would use as a name does.
 */
function isSecret(value: string, info: KeyInfo, sure: boolean): boolean {
  // An ARN and an object id such as `1.3.6.1.4.1` name things.
  if (!/[A-Za-z0-9]/.test(value) || value.startsWith("arn:") || /^\d+(?:\.\d+)+$/.test(value)) return false;
  if (/\s/.test(value)) return sure && info.passwordish && PHRASE.test(value) && !isProse(value);
  // `soft_secrets ?? "observe"`: one word is a password only under a name for a password, or in place of a variable.
  if (WORDS.test(value) && (classifyKey(value) !== null || (!(info.passwordish && (info.upper || !/secrets?$/.test(info.flat))) && readsAsWords(value)))) return false;
  const step = !info.upper && STEP.test(info.flat);
  if (sure && !info.bare && !step) return true;
  if (!CHOSEN.test(value) || UUID.test(value) || ID.test(value) || HEX_ONLY.test(value) || DOMAIN.test(value) || isSequence(value)) return false;
  if (/[^A-Za-z0-9._\/-]/.test(value)) return true;
  return value.length >= 12 && !readsAsWords(value) && (!step || (/[a-z]/.test(value) && /[A-Z]/.test(value)));
}

/** The string literal at `at`, `b"..."` and `\"...\"` included, when it is the secret. */
export function literal(text: string, at: number, info: KeyInfo, sure: boolean): Span | null {
  let q = at + (STRING_PREFIX.exec(text.slice(at, at + 3))?.[0].length ?? 0);
  const escaped = text.charCodeAt(q) === 92;
  if (escaped) q++;
  if (!isQuote(text.charCodeAt(q))) return null;
  const span = quotedValue(text, q, escaped, info);
  return span !== null && isSecret(text.slice(span.s, span.e), info, sure) ? span : null;
}

/** The unquoted word at `at`: a string in YAML and in a command, and in code a name unless it could not be one.
 *  `field`: it follows `value:`, where no option can stand. */
function word(text: string, at: number, info: KeyInfo, plain: boolean, field = false): Span | null {
  const cap = Math.min(text.length, at + BARE_MAX);
  let e = at;
  while (e < cap && !inTable(BARE_STOP, text.charCodeAt(e))) e++;
  if (!/[([{]/.test(text.slice(at, e))) while (e > at && /[)\]}]/.test(text[e - 1])) e--;
  const value = text.slice(at, e);
  // `!Ref DbPassword` and `*db_password` name the value in YAML, and `-x` is the next option of a command.
  if (/^[*&]\w+$/.test(value) || (!field && isOption(value)) || (/^![A-Za-z]+$/.test(value) && isBlank(text.charCodeAt(e)))) return null;
  if (keptValue(value, info) || !isSecret(value, info, plain)) return null;
  if (!plain && (CALL_OR_INDEX.test(value) || MEMBER_CHAIN.test(value))) return null;
  return { s: at, e, kind: valueKind(info, value) };
}

/** Past the closing quote of the literal at `at`, or -1 when there is none on the line. */
export function pastLiteral(text: string, at: number): number {
  let q = at + (STRING_PREFIX.exec(text.slice(at, at + 3))?.[0].length ?? 0);
  const escaped = text.charCodeAt(q) === 92;
  if (escaped) q++;
  const quote = text.charCodeAt(q);
  if (!isQuote(quote)) return -1;
  const cap = Math.min(text.length, q + 1 + BARE_MAX);
  for (let i = q + 1; i < cap; i++) {
    const c = text.charCodeAt(i);
    if (c === 10) return -1;
    if (c === quote) return i + 1;
    if (c === 92 && !(escaped && text.charCodeAt(i + 1) === quote)) i++;
  }
  return -1;
}

const match = (re: RegExp, text: string, at: number): RegExpExecArray | null => {
  re.lastIndex = at;
  return re.exec(text);
};
/** The text right before `at`, for a pattern that ends there. */
const before = (text: string, at: number, reach: number): string => text.slice(Math.max(0, at - reach), at);

// ---- A label or a cell, and the word it is about ---------------------------------------------------------------

/** What describes a password and is none: `varchar(60)`, `char[32]`, `DB_PASSWORD`, `30d`, `min:12`, `1.4.0`, `vault:db/app`. */
const DESCRIBES = /^(?:[A-Za-z][\w.<>]{0,40}(?:\(\d[\d,]{0,12}\)|\[\d{0,6}\]!?)|[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+|\d+[a-z]{1,8}|[a-z]{1,12}[:=<>]{1,3}\d{1,5}|v?\d+(?:\.\w+)+|&#?\w{1,10}|(?:vault|op|aws|gcp|azure|ssm|env|file|ref|arn):.*)$/;
/** `argon2id`, `SHA-256`, `aes-256-cbc`, `HS256`, `utf8mb4`: how it is stored. */
const ALGORITHM = /^(?:argon2(?:id?|d)?|pbkdf2|sha-?\d{1,3}(?:sum)?|md5(?:sum|crypt)?|b?crypt|scrypt|(?:aes|rsa|hmac|ecdsa|[hrep]s)[-_]?(?:sha)?[-_]?\d{3,4}|base\d{2}|utf-?\d{1,2}(?:mb\d)?|x509|oauth2?|ed25519|p-\d{3})(?![A-Za-z0-9])/i;

/** Whether a word that stands alone where a password belongs is one: it has a digit or a sign, and is no type, size or name. */
export function chosenWord(value: string, info: KeyInfo): boolean {
  if (value.length < 6 || value.length > 256 || !/[A-Za-z]/.test(value) || DESCRIBES.test(value) || ALGORITHM.test(value)) return false;
  if (!info.passwordish || /secrets?$/.test(info.flat)) return isSecret(value, info, false);
  return /\d/.test(value) || /[!@#$%^&*?+=~]/.test(value.slice(0, -1));
}

/** The secret in a cell, or after a label. With more words beside it, only one that no sentence would hold counts. */
export function labelled(text: string, from: number, to: number, info: KeyInfo): Span | null {
  let s = from;
  let e = Math.min(to, from + BARE_MAX);
  while (s < e && /[\s*"'`]/.test(text[s])) s++;
  while (e > s && /[\s*"'`]/.test(text[e - 1])) e--;
  const more = text.slice(s, e).search(/[\s"'`]/);
  const alone = more === -1;
  if (!alone) for (e = s + more; e > s && /[.,;:)\]]/.test(text[e - 1]);) e--;
  const value = text.slice(s, e);
  if (keptValue(value, info) || !(alone ? chosenWord(value, info) : info.passwordish && said(value))) return null;
  return { s, e, kind: valueKind(info, value) };
}

/** `**Password:** ...`, `**Password**: ...`, `Password: **...**`, `<b>Password:</b> ...` and `<td>Password</td><td>...`: past the end of the label. */
const LABEL_ENDS = new RegExp([
  "[\"'`]?\\*{1,3}[ \\t]{0,2}:",
  "[\"'`]?[ \\t]?:(?:[ \\t]?\\*{1,3}(?=[ \\t])|[ \\t]{1,4}\\*{2,3}(?=[^\\s*]))",
  "(?::[ \\t]?</(?:b|strong|em|code|span)>|</(?:b|strong|em|code|span)>[ \\t]{0,2}:)[ \\t]{0,4}(?:<(?:b|strong|code|span)(?:[ \\t][^<>\\n]{0,80})?>)?",
  ":?(?:</(?:b|strong|code|span)>)?:?</(?:th|td|dt)>\\s{0,24}<(?:td|dd)(?:[ \\t][^<>\\n]{0,80})?>\\s{0,24}(?:<(?:b|strong|code|span)(?:[ \\t][^<>\\n]{0,80})?>)?",
].join("|"), "y");

function afterLabel(text: string, ke: number, info: KeyInfo): Span | null {
  if (!info.keywordLast || match(LABEL_ENDS, text, ke) === null) return null;
  const from = LABEL_ENDS.lastIndex;
  let to = from;
  while (to < text.length && to < from + BARE_MAX && text.charCodeAt(to) !== 10 && text.charCodeAt(to) !== 60) to++;
  return labelled(text, from, to, info);
}

// ---- `name: DB_PASSWORD` and `value: ...` ----------------------------------------------------------------------

const NAME_FIELD = /(?<![A-Za-z0-9_.-])\\?["']?(?:name|key|parameterkey|variable)\\?["']?[ \t]{0,24}[:=][ \t]{0,24}\\?["']?$/i;
const FIELD = /([ \t]{0,8}[,;]?[ \t]{0,8}(?:\r?\n[+ -]?[ \t]{0,64}){0,2})(\\?["']?)([A-Za-z_]{1,24})\2[ \t]{0,24}[:=](?![:=])[ \t]{0,24}/y;
const VALUE_FIELD = /^(?:(?:default|initial|parameter)?_?value|default|val|example)$/i;
const FIELDS_MAX = 6;

/** How far into its line `at` is, or -1 when the line starts further back than a field would. */
function column(text: string, at: number): number {
  const line = before(text, at, 200);
  const newline = line.lastIndexOf("\n");
  return newline === -1 && line.length === 200 ? -1 : line.length - newline - 1;
}

/** Past a plain or quoted value, or -1 when it is a block, a list or empty. */
function pastScalar(text: string, at: number): number {
  const c = text.charCodeAt(at);
  if (Number.isNaN(c) || c === 10 || c === 13 || c === 123 || c === 91 || c === 124 || c === 62) return -1;
  if (isQuote(c) || c === 92) return pastLiteral(text, at);
  const cap = Math.min(text.length, at + 256);
  let i = at;
  while (i < cap && !/[\r\n,;}]/.test(text[i])) i++;
  return i;
}

/**
 * The value among the fields after `from`, other plain fields between them: `"name": "DB_PASSWORD", "slot": false,
 * "value": "..."`. Fields on lines of their own belong together when they start in one column. `col` -1: the column of
 * the first one, which is deeper than `outer`.
 */
function fieldValue(text: string, from: number, col: number, outer: number, info: KeyInfo, plain: boolean): Span | null {
  let at = from;
  for (let k = 0; k < FIELDS_MAX; k++) {
    const m = match(FIELD, text, at);
    if (m === null) return null;
    const vs = FIELD.lastIndex;
    if (m[1].includes("\n")) {
      const here = column(text, m.index + m[1].length);
      if (col === -1 && here > outer) col = here;
      if (here !== col) return null;
    } else if (col === -1) return null;
    if (VALUE_FIELD.test(m[3])) return literal(text, vs, info, true) ?? word(text, vs, info, plain, true);
    at = pastScalar(text, vs);
    if (at === -1) return null;
  }
  return null;
}

const FIELD_BEFORE = /(?<![A-Za-z0-9_.$-])(\\?["']?)([A-Za-z_]{1,24})\1[ \t]{0,8}[:=][ \t]{0,8}$/;

/** The field that ends before `to`: where its name and its value start. */
function fieldBefore(text: string, to: number): { s: number; name: string; vs: number } | null {
  const floor = Math.max(0, to - 400);
  let e = to;
  for (let breaks = 0; e > floor; e--) {
    const c = text.charCodeAt(e - 1);
    if (c === 10 && ++breaks > 2) return null;
    // The mark of a diff opens its line, and two blanks tell a `-` from the one of a list.
    const mark = (c === 43 || (c === 45 && isBlank(text.charCodeAt(e + 1)))) && (e < 2 || text.charCodeAt(e - 2) === 10);
    if (c > 32 && c !== 44 && !mark) break;
  }
  const quote = text.charCodeAt(e - 1);
  let vs = e;
  if (isQuote(quote)) {
    const escaped = text.charCodeAt(e - 2) === 92;
    vs = e - (escaped ? 3 : 2);
    while (vs > floor && (text.charCodeAt(vs) !== quote || (text.charCodeAt(vs - 1) === 92) !== escaped)) if (text.charCodeAt(vs--) === 10) return null;
    if (escaped) vs--;
  } else while (vs > floor && !/[\s"'`,{}[\]]/.test(text[vs - 1])) vs--;
  const m = FIELD_BEFORE.exec(before(text, vs, 64));
  return m === null ? null : { s: vs - m[0].length, name: m[2], vs };
}

/** `"value": "...", "name": "DB_PASSWORD"`: the value in one of the three fields before the name, which starts at `to`. */
function valueBefore(text: string, to: number, info: KeyInfo, plain: boolean): Span | null {
  const col = column(text, to);
  let at = to;
  for (let k = 0; k < 3; k++) {
    const field = fieldBefore(text, at);
    if (field === null || (text.slice(field.s, to).includes("\n") && column(text, field.s) !== col)) return null;
    if (VALUE_FIELD.test(field.name)) {
      const span = literal(text, field.vs, info, true) ?? word(text, field.vs, info, plain, true);
      return span !== null && chosenWord(text.slice(span.s, span.e), info) ? span : null;
    }
    at = field.s;
  }
  return null;
}

/** How far a block is read for its default, and how deep its nested blocks may be. */
const BLOCK_MAX = 1024;
const BLOCK_DEPTH = 5;
/** The mark of a diff may stand before the field. */
const BLOCK_FIELD = /[+-]?[ \t]{0,64}["']?(?:(?:default|initial)?_?value|default|example)["']?[ \t]{0,24}[:=](?![:=])[ \t]{0,24}/iy;

/** `variable "db_password" { default = "..." }`: the default among the fields of the block that opens at `open`. */
function blockDefault(text: string, open: number, info: KeyInfo): Span | null {
  const cap = Math.min(text.length, open + BLOCK_MAX);
  let depth = 0;
  let fresh = false;
  for (let i = open; i < cap; i++) {
    const c = text.charCodeAt(i);
    if (fresh && depth === 1 && c > 32) {
      if (match(BLOCK_FIELD, text, i) !== null) return literal(text, BLOCK_FIELD.lastIndex, info, true);
      fresh = false;
    }
    if (isQuote(c)) {
      const end = pastLiteral(text, i);
      if (end !== -1) i = end - 1;
    } else if (c === 123 || c === 91 || c === 40) {
      if (++depth > BLOCK_DEPTH) return null;
      fresh = depth === 1;
    } else if (c === 125 || c === 93 || c === 41) {
      if (--depth <= 0) return null;
    } else if (c === 10 || c === 44 || c === 59) fresh = true;
  }
  return null;
}

// ---- A name and the argument after it --------------------------------------------------------------------------

const NEXT_ARGUMENT = /[ \t]{0,4},(?:[ \t]|\r?\n[+ -]?){0,48}(?:[a-z_]{1,16}=[^,"'()\n]{1,24},[ \t]{0,4}){0,4}(?:(?:default|default_value|value|fallback)[ \t]?=[ \t]?)?/y;
const CALLEE = /([A-Za-z_$][A-Za-z0-9_$]*)!?[ \t]?\((?:[ \t]|\r?\n[+ -]?){0,48}[rRbBuU@]?\\?["'`:]$/;
/** Calls that take a name and then its value: `define`, `getenv`, `config.get`, `headers.set`, `props.put`. */
const TAKES_VALUE = /^(?:define|env|getenv|putenv|setenv|set|get|put|add|append|update|fetch|config|with|header|param|property|option|setdefault|environ|entry|of|var|string|str)(?=$|[A-Z_])/i;
/** The same verbs in front of a text about the field: `setError("password", "Too-short")`. */
const TAKES_TEXT = /error|message|label|title|text|hint|placeholder|attribute|type|class|style|rule|column|alias|mock|spy|translation/i;

/** The value a list or a call holds after a quoted name: `define('DB_PASSWORD', '...')`, `["--password", "..."]`. */
function argumentValue(text: string, ks: number, after: number, info: KeyInfo): Span | null {
  if (match(NEXT_ARGUMENT, text, after) === null) return null;
  const vs = NEXT_ARGUMENT.lastIndex;
  const flag = text.charCodeAt(ks) === 45 && text.charCodeAt(ks + 1) === 45;
  const callee = CALLEE.exec(before(text, ks, 96))?.[1] ?? "";
  // `{password, "..."}` is a pair of Erlang.
  const takes = (TAKES_VALUE.test(callee) && !TAKES_TEXT.test(callee)) || (after === ks + info.flat.length && text.charCodeAt(ks - 1) === 123);
  const span = literal(text, vs, info, flag || takes);
  // Another option is no value, and a literal before a colon is the next name of a map.
  if (span === null || ((flag || !takes) && isOption(text.slice(span.s, span.e)))) return null;
  return /^\\?["'`][ \t]{0,2}:/.test(text.slice(span.e, span.e + 5)) ? null : span;
}

// ---- What a name falls back to ---------------------------------------------------------------------------------

/** `X ?? "..."`, `X || "..."`, `getenv("X") ?: "..."`, `os.environ["X"] or "..."`, `{{ x | default "..." }}`, `X == "..."`. */
const FALLBACK = /\\?["'`]?[ \t]{0,2}[\])]{0,2}!?(?:\s{0,2}\n)?[ \t]{0,64}(?:(?:\?\?|\|\|)=?|(?<=[\s\])])\?:|(?<=["'][\])]{1,2}\s{1,4})or(?=\s)|\|[ \t]{0,2}default(?=[ \t(])\(?|([!=]==?))\s{0,64}/y;
const FALLBACK_CALL = /\\?["'`]?[ \t]{0,2}[\])]{0,2}(?:\s{0,64}\.(?:unwrap_or|unwrap_or_else|or_else|orElse|orElseGet|getOrElse|ifEmpty|withDefault|default|equals)\((?:[ \t]{0,2}\|[^|\n]{0,12}\|)?|\)[ \t]{0,2}\{)[ \t]{0,4}/y;
/** Helm writes the default first: `default "..." .Values.password`. */
const DEFAULT_FIRST = /\bdefault[ \t]{1,4}\\?"([^"\\\n]{3,128})\\?"[ \t]{1,4}$/;

function fallbackValue(text: string, ks: number, ke: number, info: KeyInfo): Span | null {
  const m = match(FALLBACK, text, ke);
  // `token === "utf8"` is code that reads tokens. Only a password is compared with one.
  if (m !== null) return m[1] === undefined || info.passwordish ? literal(text, FALLBACK.lastIndex, info, true) : null;
  if (match(FALLBACK_CALL, text, ke) !== null) return literal(text, FALLBACK_CALL.lastIndex, info, true);
  if (text.charCodeAt(ks) !== 46) return null;
  const first = DEFAULT_FIRST.exec(before(text, ks, 160));
  if (first === null || keptValue(first[1], info) || !isSecret(first[1], info, true)) return null;
  const s = ks - first[0].length + first[0].indexOf('"') + 1;
  return { s, e: s + first[1].length, kind: valueKind(info, first[1]) };
}

// ---- A call named for the secret -------------------------------------------------------------------------------

/** Verbs whose argument says which secret, or is a text about it: `getPassword("db")`, `promptPassword("Again")`. */
const READS = /^(?:get|read|find|fetch|load|lookup|resolve|is|has|exists|delete|remove|revoke|rotate|create|generate|make|list|describe|use|request|ask|prompt|forgot|import|export|from|by|open|enter|label|select|require|expect|assert|missing|invalid|show|hide|render|define|access|ref)$/;
const WRITES = /^(?:set|with|using|add|update|put)$/;
/** Tests of a password rule are full of passwords that are none. */
const CHECKS = /^(?:validate|verify|check|test|score|match|matches|parse)$/;
/** A call named for a list walks it: `passwords("reset")`. */
const MANY = /(?:words|secrets|tokens|keys)$/;
/** Names that say which kind of thing they hold and not whose: `secret("db")`, `lexer.token("ident2")`. */
const PLAIN_NOUN = /^(?:secrets?|tokens?|auth|cred|creds|credentials?|sig|signature|authorization|dsn)$/;

/** `ds.setPassword("...")`, `.password("...")`, `.apiKey("...")`. */
function callValue(text: string, ks: number, ke: number, info: KeyInfo, out: Span[]): number {
  let at = ke + 1;
  while (at < ke + 5 && isBlank(text.charCodeAt(at))) at++;
  const name = text.slice(ks, ke);
  const verb = /^[A-Z]?[a-z]*/.exec(name.slice(name.lastIndexOf(".") + 1))![0].toLowerCase();
  if (READS.test(verb) || MANY.test(info.flat)) return 0;
  const writes = WRITES.test(verb);
  const noun = info.flat.slice(writes ? verb.length : 0);
  const sure = !CHECKS.test(verb) && ((info.passwordish && !/secrets?$/.test(noun)) || (writes && !/^secrets?$/.test(noun)) ||
    (name.includes(".") && !PLAIN_NOUN.test(noun)));
  const end = pastLiteral(text, at);
  if (end === -1) return 0;
  const first = literal(text, at, info, sure);
  // `setPassword("admin", "...")`: the password is the second, and one word before it is the user.
  const next = match(NEXT_ARGUMENT, text, end) === null ? -1 : NEXT_ARGUMENT.lastIndex;
  const second = next === -1 ? null : literal(text, next, info, sure);
  if (second !== null) out.push(second);
  if (first !== null && (next === -1 || pastLiteral(text, next) === -1 || !WORDS.test(text.slice(first.s, first.e)))) out.push(first);
  else if (second === null) return 0;
  return second?.e ?? end;
}

// ---- A name and the word after it ------------------------------------------------------------------------------

/** `ENV DB_PASSWORD value` and `SetEnv DB_PASSWORD value`: the value is the rest of the line. */
const SETS_REST = /(?:^|\n)[+-]?[ \t]{0,16}(?:ENV|env|SetEnv|setenv|fastcgi_param|uwsgi_param)[ \t]{1,8}$/;
/** `aws configure set aws_secret_access_key value`, `CONFIG SET requirepass value`, `requirepass value`. */
const SETS_NEXT = /\b(?:configure set|config set|CONFIG SET|config --(?:global|local|add))[ \t]{1,8}$/;
const REDIS = /^(?:requirepass|masterauth)$/;
/** A name of a settings file and no word of a sentence: `rootpw`, `binddn_passwd`, `auth_pass`. */
const DIRECTIVE = /^(?:[a-z][a-z0-9]*(?:[_-][a-z0-9]+)+|(?:root|bind|db|user|admin)(?:pw|passwd|password))[ \t]/;
/** `#define DB_PASSWORD "..."` and `(setq password "...")`. */
const DEFINES = /(?:#[ \t]{0,4}define|\((?:setq|setf|def|defvar|defconst|defparameter|define))[ \t]{1,8}$/;
const LINE_OPENS = /(?:^|\n)[+-]?[ \t]{0,40}$/;
const SQL_BEFORE = /\b(?:create|alter|user|role|login|identified|encrypted|with|set)\b/i;
const SQL_USER = /\b(?:create|alter|grant)\b[^;]{0,120}$/i;

/** Past blanks, line breaks and the mark of a diff, read backwards from `to`: where the word before them ends. */
function wordBefore(text: string, to: number): { s: number; e: number } {
  let e = to;
  const floor = Math.max(0, to - 96);
  while (e > floor && (text.charCodeAt(e - 1) <= 32 || ((text[e - 1] === "+" || text[e - 1] === "-") && (e < 2 || text[e - 2] === "\n")))) e--;
  let s = e;
  const start = Math.max(0, e - 200);
  while (s > start && text.charCodeAt(s - 1) > 32) s--;
  return { s, e };
}

/** `machine host login user password value`, on one line or several: whether this `password` is the field of a netrc entry. */
function inNetrc(text: string, at: number): boolean {
  let to = at;
  for (let k = 0; k < 3; k++) {
    const value = wordBefore(text, to);
    const field = wordBefore(text, value.s);
    const name = text.slice(field.s, field.e).replace(/^[+"'`-]+/, "");
    if (name === "machine") return value.e > value.s;
    if (name !== "login" && name !== "account") return k > 0 && /^[+"'`-]?default$/.test(text.slice(value.s, value.e));
    to = field.s;
  }
  return false;
}

function nextWord(text: string, ks: number, at: number, info: KeyInfo): Span | null {
  // Backticks after a word are inline code in Markdown: "pass `--timeout`".
  const quote = /^\\?["']/.test(text.slice(at, at + 2));
  const near = before(text, ks, 64);
  if (SETS_REST.test(near) && !quote) {
    let e = at;
    const cap = Math.min(text.length, at + BARE_MAX);
    while (e < cap && text.charCodeAt(e) !== 10 && text.charCodeAt(e) !== 13) e++;
    while (e > at && text.charCodeAt(e - 1) <= 32) e--;
    const value = text.slice(at, e);
    return keptValue(value, info) || isProse(value) ? null : { s: at, e, kind: valueKind(info, value) };
  }
  if (SETS_REST.test(near) || SETS_NEXT.test(near) || (REDIS.test(info.flat) && LINE_OPENS.test(near))) {
    return quote ? literal(text, at, info, true) : word(text, at, info, true);
  }
  if (/^passw(?:or)?d$/.test(info.flat) && !quote) return inNetrc(text, ks) ? word(text, at, info, true) : null;
  if (!quote) return DIRECTIVE.test(text.slice(ks, at)) && LINE_OPENS.test(near) ? directive(text, at, info) : null;
  // `secret "db" {` labels a block.
  const end = pastLiteral(text, at);
  if (end === -1 || /^[ \t]{0,4}\{/.test(text.slice(end, end + 6))) return null;
  const head = before(text, ks, 160);
  const symbol = text.charCodeAt(ks - 1) === 58;
  return literal(text, at, info, symbol || LINE_OPENS.test(head) || (info.upper && text[at] === "'") || SQL_BEFORE.test(head) || (info.passwordish && DEFINES.test(head)));
}

/** The rest of a line of settings when it is one word: `bindpw ...`. */
function directive(text: string, at: number, info: KeyInfo): Span | null {
  const value = /^([^\s"'`;]{3,256})[ \t]{0,8}(?:;[ \t]{0,8})?(?:\r?\n|$)/.exec(text.slice(at, at + 280))?.[1];
  if (value === undefined || keptValue(value, info) || !chosenWord(value, info)) return null;
  return { s: at, e: at + value.length, kind: valueKind(info, value) };
}

// ---- Fields a script fills in ----------------------------------------------------------------------------------

const FILL = "(?:fill|type|typeText|sendKeys|send_keys|setValue|set_value|pressSequentially)";
/** `fill("#password", "...")`, `get("#password").type("...")`, `type(getByLabelText(/password/i), "...")`, `fill_in "Password", with: "..."`. */
const FILLED = new RegExp("(?:\\\\?[\"']?\\]?\\\\?[\"'`]|/[a-z]{0,2}(?=\\)))?[ \\t]{0,2}(?:[)\\]]{0,2},[ \\t]{0,2}" +
  "(?:with:[ \\t]{0,2}|\\{\\s{0,8}target:\\s{0,8}\\{\\s{0,8}value:[ \\t]{0,2})?|[)\\]]{1,2}\\s{0,24}\\." + FILL + "\\([ \\t]{0,2})(?=[\"'`])", "y");
const FILLS = /\b(?:fill|type|typeText|fillIn|fill_in|setValue|input_text|fireEvent\.change)[( ][^;\n]{0,48}$/;

function filledValue(text: string, ks: number, ke: number, info: KeyInfo): Span | null {
  const m = match(FILLED, text, ke);
  if (m === null || (m[0].includes(",") && !FILLS.test(before(text, ks, 72)))) return null;
  return literal(text, FILLED.lastIndex, /^pass|^pwd/.test(info.flat) ? PASSWORD : info, /pass|pwd/.test(info.flat));
}

// ---- All of them -----------------------------------------------------------------------------------------------

/** `var password string = "..."`, `const PASSWORD: &str = "..."`, `char password[] = "..."`, `Password { get; set; } = "..."`, R's `password <- "..."`, and `password { "..." }` in a factory. */
const TYPED = /(?:[ \t]{1,2}\{[ \t]{0,2}(?=["'][^"'\n]{3,128}["'][ \t]{0,2}\})|(?:\[\\?["']?[^\]\n"']{0,40}\\?["']?\]|[ \t]{1,4}(?:string|\[\]byte)|[ \t]{0,2}:[ \t]{0,2}&(?:'[a-z_]{1,12}[ \t])?(?:str|CStr|\[u8[^\]\n]{0,8}\])|[ \t]{0,4}\{[ \t]{0,2}get;[^{}\n]{0,48}\}|[ \t]{1,4}[Aa]s[ \t]{1,4}(?:New[ \t])?[\w.]{1,24})[ \t]{0,8}=(?!=)|[ \t]{0,8}<<?-)[ \t]{0,8}(?=[A-Za-z@$]{0,2}["'])/y;
const ASSIGNS = /\\?["'`]?\]?[ \t]{0,8}(?:=>?|:)[ \t]{0,8}(?:await[ \t])?(?=[A-Za-z_$][\w$.:>-]{0,120}\()/y;
/** `MD5('...')`, `bcrypt.hashSync("...", 10)`, `crypt('...', gen_salt('bf'))`: the password that is hashed there. */
const HASH_CALL = /(?:[A-Za-z_$][\w$]{0,32}(?:\.|::|->)){0,3}(?:md5|sha\d|b?crypt|encrypt|hash|password)\w{0,8}\([ \t]{0,4}(?=[A-Za-z@$]{0,2}["'])/iy;

/** The literal in the call at `at` that makes a hash of it. `encrypt("aes-128-cbc", ...)` names its algorithm first. */
function hashedLiteral(text: string, at: number, info: KeyInfo): Span | null {
  const span = match(HASH_CALL, text, at) === null ? null : literal(text, HASH_CALL.lastIndex, info, info.passwordish);
  return span !== null && !ALGORITHM.test(text.slice(span.s, span.e)) ? span : null;
}

/** The value at `at` in a column: a string literal, or the one that is hashed there. */
export function rowValue(text: string, at: number, info: KeyInfo): Span | null {
  return literal(text, at, info, info.passwordish) ?? hashedLiteral(text, at, info);
}

const YAML_LINE_END = /[ \t]{0,8}(?:#[^\n]{0,120})?\r?(?=\n)/y;
const BLOCK_OPENS = /\\?["']?[ \t]{0,8}[:=]?[ \t]{0,8}(?=\{)/y;
const MAPPING_OPENS = /["']?:[ \t]{0,8}(?=\r?\n)/y;
/** The next item of a YAML list, as the argument after `- --password` is. */
const NEXT_ITEM = /["']?[ \t]{0,8}\r?\n[+ -]?[ \t]{0,64}-[ \t]{1,4}/y;

/** Adds the secret beside the name at [ks, ke) to `out`. Returns where it ends, or 0 when none of these forms holds one. */
export function besideName(text: string, ks: number, ke: number, info: KeyInfo, out: Span[]): number {
  let after = ke;
  if (text.charCodeAt(ke) === 92 && isQuote(text.charCodeAt(ke + 1))) after += 2;
  else if (isQuote(text.charCodeAt(ke))) after++;
  let at = after;
  while (at < after + 5 && isBlank(text.charCodeAt(at))) at++;
  if (text.charCodeAt(ke) === 40) return callValue(text, ks, ke, info, out);
  const span = besideSpan(text, ks, ke, after, at, info);
  if (span === null) return 0;
  out.push(span);
  return span.e;
}

function besideSpan(text: string, ks: number, ke: number, after: number, at: number, info: KeyInfo): Span | null {
  const field = NAME_FIELD.exec(before(text, ks, 64));
  if (field !== null) {
    const plain = after === ke && match(YAML_LINE_END, text, ke) !== null;
    const span = fieldValue(text, plain ? YAML_LINE_END.lastIndex : after, column(text, ks - field[0].length), -1, info, plain) ??
      valueBefore(text, ks - field[0].length, info, plain);
    if (span !== null) return span;
  }
  const typed = match(TYPED, text, ke);
  // The index in `token_data["grant_type"] = "..."` says what the value is.
  if (typed !== null) return literal(text, TYPED.lastIndex, info, info.keywordLast || (info.passwordish && !/^\[[^\]]/.test(typed[0])));
  if (info.passwordish && match(ASSIGNS, text, ke) !== null) {
    const span = hashedLiteral(text, ASSIGNS.lastIndex, info);
    if (span !== null) return span;
  }
  const label = afterLabel(text, ke, info);
  if (label !== null) return label;
  const filled = filledValue(text, ks, ke, info);
  if (filled !== null) return filled;
  if (text.charCodeAt(at) === 44) {
    // A quoted name, or a symbol of Ruby and Clojure.
    const open = text.charCodeAt(ks - 1);
    return (after > ke ? isQuote(open) : open === 58 || open === 123) ? argumentValue(text, ks, after, info) : null;
  }
  const fallback = fallbackValue(text, ks, ke, info);
  if (fallback !== null) return fallback;
  if (match(BLOCK_OPENS, text, ke) !== null) return blockDefault(text, BLOCK_OPENS.lastIndex, info);
  if (match(MAPPING_OPENS, text, ke) !== null) {
    const outer = column(text, after > ke ? ks - 1 : ks);
    return outer === -1 ? null : fieldValue(text, MAPPING_OPENS.lastIndex, -1, outer, info, true);
  }
  if (text.charCodeAt(ks) === 45 && text.charCodeAt(ks + 1) === 45 && match(NEXT_ITEM, text, ke) !== null) {
    return literal(text, NEXT_ITEM.lastIndex, info, true) ?? word(text, NEXT_ITEM.lastIndex, info, true);
  }
  return at > after && after === ke ? nextWord(text, ks, at, info) : null;
}

// ---- Shapes no name marks --------------------------------------------------------------------------------------

const push = (out: Span[], s: number, e: number): void => { out.push({ s, e, kind: "assignment" }); };

/** The literal or the word at `at` as a password. */
function pushPassword(text: string, at: number, out: Span[], sure = true): void {
  const span = literal(text, at, PASSWORD, sure) ?? word(text, at, PASSWORD, sure);
  if (span !== null) out.push(span);
}

/** `${DB_PASSWORD:-...}`, `${db.password:...}`, `${oc.env:DB_PASSWORD,...}`: the default of a named variable. */
const DEFAULTED = /\$\{(?:(?:oc\.)?env:|sys:)?(?:([A-Za-z_][A-Za-z0-9_.-]{2,127})(?::[-=]?|,[ \t]?)|([A-Za-z_][A-Za-z0-9_]{2,127})[-=])(?![?+])["']?([^{}"'\n]{3,256})["']?\}/g;
/** `${token:0:8}` cuts a piece out of a variable. */
const SUBSTRING = /^-?\d{1,4}(?::-?\d{1,4})?$/;

function detectDefaults(text: string, out: Span[]): void {
  if (!text.includes("${")) return;
  let m: RegExpExecArray | null;
  DEFAULTED.lastIndex = 0;
  while ((m = DEFAULTED.exec(text)) !== null) {
    const value = m[3];
    const info = classifyKey(m[1] ?? m[2]);
    if (info === null || (SUBSTRING.test(value) && m[0].includes(`${m[1]}:${value}`)) || keptValue(value, info) || !isSecret(value, info, true)) continue;
    const s = m.index + m[0].lastIndexOf(value);
    out.push({ s, e: s + value.length, kind: valueKind(info, value) });
  }
}

const IDENTIFIED = /\bIDENTIFIED\s{1,8}(?:WITH\s{1,8}["'`]?\w{1,64}["'`]?\s{1,8})?(?:BY|AS)\s{1,8}(?!(?:RANDOM\s{1,8})?PASSWORD\s{1,8}\w)(?:(?:PASSWORD|VALUES)\s{1,8})?/gi;
/** `SET PASSWORD FOR 'app'@'%' = '...'`, `crypt('...', gen_salt('bf'))`. */
const SQL_PASSWORD = /\bSET[ \t]{1,4}PASSWORD(?:[ \t]{1,4}FOR[ \t]{1,4}[^=;\n]{1,160})?[ \t]{0,4}=[ \t]{0,4}(?=["'])|\bcrypt\([ \t]{0,2}(?='[^'\n]{3,128}'[ \t]{0,2}(?:::text[ \t]{0,2})?,[ \t]{0,2}(?:\w{1,32}\.)?gen_salt\()/gi;
/** `passwordInput.sendKeys("...")`: the field is a variable. */
const FIELD_CALL = new RegExp(`(?:password|passwd|passphrase|pwd)\\w{0,24}(?:\\(\\))?\\.${FILL}\\(\\s{0,8}(?=["'\`])`, "gi");
/** `auth=("admin", "...")`, `HTTPBasicAuth(user, "...")`, `login("admin", "...")`, `sp_addlogin 'app', '...'`: a user name, then a password. */
const PAIRED = /(?<![A-Za-z0-9_])(?:(?:basic_|http_)?auth["']?[ \t]{0,3}=>?[ \t]{0,3}[(\[]|(?:HTTP(?:Basic|Digest|Proxy)Auth|basicAuth|BasicAuth|basic_auth|[sS]etBasicAuth|set_basic_auth|withBasicAuth|NetworkCredential|PSCredential|UsernamePasswordCredentials|(login|log_in|logIn|sign_in|signIn|signin|authenticate))\(|sp_addlogin[ \t])\s{0,24}/g;
const FIRST_OF_PAIR = /(?:["'][^"'\n]{1,120}["']|[A-Za-z_$][\w$.]{0,80})[ \t]{0,2},\s{0,24}/y;
const SECURE_STRING = /ConvertTo-SecureString\s{1,4}(?:-String\s{1,4})?(?=["'])/gi;
/** `"..." | ConvertTo-SecureString`, Ansible's `'...' | password_hash('sha512')`, and Java's `"...".toCharArray()`. */
const SECURE_PIPE = /(["'])([^"'\n]{3,128})\1(?:[ \t]{0,2}\|[ \t]{0,2}(?:ConvertTo-SecureString|password_hash)\b|\.toCharArray\(\))/gi;
/** `echo "..." | docker login --password-stdin`, `echo "..." | sudo -S`, `echo "..." | gh secret set X`, and `echo "root:..." | chpasswd`. */
const PIPED = /\becho[ \t]{1,4}(?:-n[ \t]{1,4})?(["']?)([^\s"'|]{3,256})\1[ \t]{0,3}\|[ \t]{0,3}(?:sudo[ \t]{1,3}-S\b|(?:sudo[ \t]{1,3})?passwd[ \t][^|\n]{0,60}--stdin\b|[a-z][^|\n]{0,120}(?:--password-stdin|--with-token)\b|(?:gh|wrangler|docker|podman)[ \t]{1,3}secret[ \t]{1,3}(?:set|put|create)\b)/g;
const CHPASSWD = /\becho[ \t]{1,4}(?:-n[ \t]{1,4})?["']?[^\s"'|:]{1,64}:([^\s"'|]{3,128})["']?[ \t]{0,3}\|[ \t]{0,3}(?:sudo[ \t]{1,3})?chpasswd\b/g;
/** `jdbc:oracle:thin:scott/...@host`, `sqlplus scott/...@db`. */
const ORACLE = /(?:\bjdbc:oracle:[a-z0-9]{2,8}:|\b(?:sqlplus|sqlldr|expdp|impdp)[ \t]{1,4}(?:-\w{1,8}[ \t]{1,4}){0,3}["']?)[^\/\s"'`@]{1,64}\/([^\/\s"'`@]{3,128})(?=@|[\s"']|$)/g;
/** A wallet's words: 12 to 24 of them after the name of such a list. */
const MNEMONIC = /(?:mnemonic|(?:seed|recovery|secret|backup)[ _-]?(?:phrase|words))["'\]]{0,2}[ \t]{0,4}(?:[:=]|:=|=>|is)[ \t]{0,4}["'`]?([a-z]{3,8}(?:[ \t][a-z]{3,8}){11,23})(?![a-z])/gi;
/** `The staging password is ...`, `sign in with password ...`, `I set the password to ...`. */
const SAID = /\b(?:(?:password|passwd|passphrase|pwd|pw|pass)["'`]?[ \t]{1,3}(?:is|was|will be|->|=>|\u2192)|(?:with|using|and)[ \t](?:the[ \t])?pass(?:word|phrase)|(?:set|reset|changed?|updated?|rotated?)[ \t](?:[\w-]{1,16}[ \t]){0,3}pass(?:word|phrase|wd)?[ \t]to)[ \t]{1,3}(?:now[ \t]|still[ \t]|set to[ \t])?["'`]?([^\s"'`]{8,64})/gi;
/** `# staging login: admin / ...`, `# test account: admin:...`, `The credentials are admin:...`, `Sign in to staging (admin / ...)`. */
const LOGIN_PAIR = /\b(?:log[ -]?in|sign[ -]?in|credentials|creds|account|user(?:name)?)\b(?!-)[^\n:=(]{0,24}(?:[:=(]|(?<=[ \t](?:are|is|as|with|use)))[ \t]{0,3}["'`]?(?:[^\s\/:"'`]{1,64}["'`]?[ \t]{1,2}\/[ \t]{1,2}["'`]?|[\w.@+-]{1,64}:(?=[^\s:\/()]{8,64}(?:[\s"'`]|$)))([^\s"'`]{8,64})/gi;
/** ``Use `admin` / `...` to sign in``: two pieces of inline code on a line about a sign-in. */
const CODE_PAIR = /`[\w.@+-]{1,64}`[ \t]{0,2}(?:\/|:|and|with)[ \t]{0,2}`([^\s`]{8,64})(?=`)/g;
const SIGN_IN_LINE = /\b(?:log|sign)(?:ged)?[ -]?in\b|\b(?:credentials?|creds|passwords?|account)\b/i;
/**
 * The word for a password in the languages of the README and their neighbours, before a `:` or a `=`. The names above
 * are English, and KEY_CHARS holds no accent.
 */
const TRANSLATED = /(?:passwort|kennwort|contrase(?:ñ|n)a|mot[ _-]de[ _-]passe|senha|has[lł]o|heslo|lozinka|wachtwoord|пароль|密[码碼]|パスワード|비밀번호|mật khẩu|[şs]ifre|parola|kata sandi|पासवर्ड)["'`*]{0,3}[ \t]{0,3}(?::[ \t*]{1,4}|[=\uff1a][ \t*]{0,4})(?:(["'`])([^"'`\n]{3,128})\1|([^\s"'`<>\uff0c\u3002]{6,128}))/gi;
/** `SHA-256-hashed`, `base64`: how a password is stored and not what it is. */
const STORED_AS = /^(?:argon2|pbkdf2|sha|md5|b?crypt|scrypt|aes|rsa|hmac|base\d|utf|[hre]s\d{3})|-[a-z]/i;

/** A password in a sentence: with letters, digits and either a sign or both cases. */
function said(value: string): boolean {
  return CHOSEN.test(value) && !STORED_AS.test(value) && (/[!@#$%^&*?+=~]/.test(value) || (/[A-Z]/.test(value) && /[a-z]/.test(value)));
}

function detectSaid(text: string, out: Span[]): void {
  for (const re of [SAID, LOGIN_PAIR, CODE_PAIR]) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      const value = m[1].replace(/[.,;:)\]]+$/, "");
      const s = m.index + m[0].length - m[1].length;
      if (!said(value) || keptValue(value, PASSWORD)) continue;
      if (re === CODE_PAIR && !SIGN_IN_LINE.test(`${/[^\n]*$/.exec(before(text, m.index, 160))![0]} ${/^[^\n]*/.exec(text.slice(s, s + 200))![0]}`)) continue;
      push(out, s, s + value.length);
    }
  }
  for (const m of text.matchAll(TRANSLATED)) {
    const value = m[2] ?? m[3].replace(/[.,;)\]}]+$/, "");
    const s = m.index + m[0].length - (m[2] ?? m[3]).length - (m[2] === undefined ? 0 : 1);
    if (!keptValue(value, PASSWORD) && !WORDS.test(value) && chosenWord(value, PASSWORD)) push(out, s, s + value.length);
  }
}

/** The 64 bytes of a wallet's key pair as a list of numbers: a line of its own, or beside a word for a key. */
function detectKeyBytes(text: string, out: Span[]): void {
  for (let at = text.indexOf("["); at !== -1; at = text.indexOf("[", at + 1)) {
    if (!isDigit(text.charCodeAt(at + 1))) continue;
    const m = /^\[(?:\d{1,3}[ \t]?,[ \t]?){63}\d{1,3}\]/.exec(text.slice(at, at + 400));
    if (m === null) continue;
    const bytes = m[0].slice(1, -1).split(",").map(Number);
    const alone = LINE_OPENS.test(before(text, at, 48)) && /^[ \t]*(?:\r?\n|$)/.test(text.slice(at + m[0].length, at + m[0].length + 8));
    if (bytes.some((n) => n > 255) || new Set(bytes).size < 32) continue;
    if (alone || /(?:secret|private|key|wallet|payer)[^\n]*$/i.test(before(text, at, 64))) push(out, at + 1, at + m[0].length - 1);
  }
}

/** Every plain value in the `data` and `stringData` of a Kubernetes Secret, whatever its key is called. */
function detectSecretManifests(text: string, out: Span[]): void {
  if (!/\bkind["']?[ \t]{0,4}:[ \t]{0,4}["']?Secret\b/.test(text)) return;
  let found: Span[] = [];
  let secret = false;
  let block = -1;
  for (let ls = 0; ls <= text.length;) {
    let le = text.indexOf("\n", ls);
    if (le === -1) le = text.length;
    const line = text.slice(ls, Math.min(le, ls + BARE_MAX));
    if (/^[+ -]?---/.test(line) || /^(?:diff --git|@@) /.test(line)) {
      if (secret) out.push(...found);
      found = []; secret = false; block = -1;
    } else {
      const colon = line.indexOf(":");
      const key = colon === -1 ? null : /^([+ -]?[ \t]*)["']?([A-Za-z0-9_.-]{1,128})["']?[ \t]{0,4}$/.exec(line.slice(0, colon));
      if (key !== null) {
        const value = line.slice(colon + 1).trim().replace(/,$/, "");
        if (key[2] === "kind" && /^["']?Secret["']?$/.test(value)) secret = true;
        if (key[1].length <= block) block = -1;
        if (block !== -1) manifestValue(value, key[2], ls + line.indexOf(value, colon + 1), found);
        else if (/^(?:data|stringData)$/.test(key[2]) && /^\{?$/.test(value)) block = key[1].length;
      }
    }
    ls = le + 1;
  }
  if (secret) out.push(...found);
}

/** `kubectl create secret generic db --from-literal=key=...`. */
const FROM_LITERAL = /--from-literal[= ]["']?([A-Za-z0-9_.-]{1,128})=([^\s"'`]{3,1024})/g;

function detectSecretLiterals(text: string, out: Span[]): void {
  for (const m of text.matchAll(FROM_LITERAL)) {
    if (/\bcreate[ \t]{1,4}secret\b/.test(before(text, m.index, 1024))) manifestValue(m[2], m[1], m.index + m[0].length - m[2].length, out);
  }
}

function manifestValue(raw: string, key: string, at: number, out: Span[]): void {
  const quoted = /^(["']).*\1$/.test(raw) && raw.length > 1;
  const value = quoted ? raw.slice(1, -1) : raw;
  if ((!quoted && /^[|>&*{[]/.test(value)) || isPlaceholder(value) || isReference(value) || keptValue(value, PASSWORD)) return;
  // One word under a key that names no secret is a setting: `username: admin`.
  if (WORDS.test(value) && classifyKey(key) === null) return;
  push(out, at + (quoted ? 1 : 0), at + (quoted ? 1 : 0) + value.length);
}

/** `CREATE USER app IDENTIFIED BY '...'`, a user name and a password side by side, a wallet's words, and the like. */
export function detectBeside(text: string, out: Span[]): void {
  detectDefaults(text, out);
  let m: RegExpExecArray | null;
  IDENTIFIED.lastIndex = 0;
  while ((m = IDENTIFIED.exec(text)) !== null) {
    // In a sentence `identified by` is followed by a word or a name in backticks, and in ASN.1 by a type.
    const statement = SQL_USER.test(before(text, m.index, 160));
    const quoted = /^["']/.test(text.slice(IDENTIFIED.lastIndex, IDENTIFIED.lastIndex + 1));
    if (m[0].startsWith("IDENTIFIED") ? statement || quoted : statement && quoted) pushPassword(text, IDENTIFIED.lastIndex, out);
  }
  PAIRED.lastIndex = 0;
  while ((m = PAIRED.exec(text)) !== null) {
    if (match(FIRST_OF_PAIR, text, PAIRED.lastIndex) === null) continue;
    const span = literal(text, FIRST_OF_PAIR.lastIndex, PASSWORD, true);
    // `login("github", "popup")`: a sign-in call takes other words too.
    if (span !== null && (m[1] === undefined || CHOSEN.test(text.slice(span.s, span.e)))) out.push(span);
  }
  for (const re of [SECURE_STRING, SQL_PASSWORD, FIELD_CALL]) {
    re.lastIndex = 0;
    while (re.exec(text) !== null) pushPassword(text, re.lastIndex, out);
  }
  for (const re of [SECURE_PIPE, PIPED, CHPASSWD, ORACLE]) {
    re.lastIndex = 0;
    while ((m = re.exec(text)) !== null) {
      const value = m[m.length - 1];
      if (keptValue(value, PASSWORD)) continue;
      const s = m.index + m[0].indexOf(value, re === CHPASSWD ? m[0].indexOf(":") : re === ORACLE ? m[0].indexOf("/") : 0);
      push(out, s, s + value.length);
    }
  }
  MNEMONIC.lastIndex = 0;
  while ((m = MNEMONIC.exec(text)) !== null) {
    // A sentence about a mnemonic has more small words than a list of random ones.
    if (m[1].split(/\s/).filter((w) => STOP_WORDS.has(w.toLowerCase())).length > 2) continue;
    push(out, m.index + m[0].length - m[1].length, m.index + m[0].length);
  }
  detectSaid(text, out);
  detectKeyBytes(text, out);
  detectSecretManifests(text, out);
  detectSecretLiterals(text, out);
}
