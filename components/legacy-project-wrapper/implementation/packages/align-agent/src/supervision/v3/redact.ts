// Secrets are removed on this machine before anything on the live v3 path is hashed or sent. This builds on
// src/redact.ts: same marker, same kind names where they overlap, more detectors, and a per-detector count.
//
// Every scan is linear in the input length. Regular expressions start at a literal and carry no nested quantifier.
// The contextual detectors (assignments, URLs, emails, random-looking strings) are hand scans with bounded look
// around each anchor. src/redact.ts is not called from here because three of its patterns can backtrack
// quadratically on long runs of identifier characters.
import { REDACTED } from "../../redact.ts";
import type { RedactionReport } from "./types.ts";

export { REDACTED };

export type RedactionKind =
  | "private_key" | "anthropic_key" | "openai_key" | "github_token" | "gitlab_token" | "aws_access_key"
  | "aws_secret_key" | "google_api_key" | "gcp_service_account_key" | "azure_key" | "slack_token" | "slack_webhook"
  | "stripe_key" | "npm_token" | "pypi_token" | "huggingface_token" | "twilio_key" | "twilio_auth_token"
  | "sendgrid_key" | "jwt" | "connection_string" | "url_credentials" | "bearer_token" | "basic_auth"
  | "assignment" | "email" | "high_entropy" | "fallback";

/** Tie break for equal-length overlapping matches: the more specific detector names the redaction. */
const RANK: Readonly<Record<RedactionKind, number>> = Object.freeze({
  private_key: 0, anthropic_key: 1, openai_key: 2, github_token: 3, gitlab_token: 4, aws_access_key: 5,
  aws_secret_key: 6, google_api_key: 7, gcp_service_account_key: 8, azure_key: 9, slack_token: 10, slack_webhook: 11,
  stripe_key: 12, npm_token: 13, pypi_token: 14, huggingface_token: 15, twilio_key: 16, twilio_auth_token: 17,
  sendgrid_key: 18, jwt: 19, connection_string: 20, url_credentials: 21, bearer_token: 22, basic_auth: 23,
  assignment: 24, email: 25, high_entropy: 26, fallback: 27,
});

interface Span { s: number; e: number; kind: RedactionKind | null }

// ---- Limits ----------------------------------------------------------------------------------------------------

/** A second pass can only find something next to a marker the first pass wrote. Past this many, fail closed. */
const MAX_PASSES = 6;
const PEM_MAX = 64 * 1024;
const KEY_MAX = 64;
const QUOTED_MAX = 8 * 1024;
const BARE_MAX = 1024;
const AUTHORITY_MAX = 1024;
/** Shortest value an assignment detector redacts. Two characters are not a secret worth a marker. */
const MIN_VALUE = 3;
const ENTROPY_MIN_LENGTH = 24;
/**
 * Bits per character. Identifiers in this codebase reach 4.4 and random 24-character tokens start near 3.3 (hex), so
 * entropy alone cannot separate them. It only screens out repetitive filler such as "aaaa..." or "x1x1x1x1"; the
 * letter-pair test below does the separating. Random 24-character strings fall under 3.0 less than 0.5% of the time.
 */
const ENTROPY_MIN = 3.0;
/** A string reads as words when at least this share of its adjacent character pairs are common letter pairs. */
const WORD_PAIR_SHARE = 0.4;

// ---- Character classes -----------------------------------------------------------------------------------------

function table(chars: string): Uint8Array {
  const t = new Uint8Array(128);
  for (let i = 0; i < chars.length; i++) t[chars.charCodeAt(i)] = 1;
  return t;
}
const UPPER = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const LOWER = "abcdefghijklmnopqrstuvwxyz";
const DIGITS = "0123456789";
const ALNUM = table(UPPER + LOWER + DIGITS);
const KEY_CHARS = table(UPPER + LOWER + DIGITS + "_-.");
const RUN_CHARS = table(UPPER + LOWER + DIGITS + "+/_-");
const SCHEME_CHARS = table(UPPER + LOWER + DIGITS + "+.-");
const EMAIL_LOCAL = table(UPPER + LOWER + DIGITS + "._%+-");
const EMAIL_DOMAIN = table(UPPER + LOWER + DIGITS + ".-");
const PEM_BODY = table(UPPER + LOWER + DIGITS + "+/=\\:,- \t\r\n");
const BARE_STOP = table(" \t\r\n\"'`&<>,;");
const AUTHORITY_STOP = table(" \t\r\n\"'`");

const inTable = (t: Uint8Array, c: number): boolean => c < 128 && t[c] === 1;
const isQuote = (c: number): boolean => c === 34 || c === 39 || c === 96;
const isDigit = (c: number): boolean => c >= 48 && c <= 57;
const isBlank = (c: number): boolean => c === 32 || c === 9;

function skipBlanks(text: string, from: number, max: number): number {
  let i = from;
  const end = Math.min(text.length, from + max);
  while (i < end && isBlank(text.charCodeAt(i))) i++;
  return i;
}

// ---- Provider tokens -------------------------------------------------------------------------------------------

interface TokenRule {
  readonly kind: RedactionKind;
  readonly re: RegExp;
  /** The rule runs only when one of these literals is present. */
  readonly hints: readonly string[];
  /** True when the secret is the last capture group rather than the whole match. */
  readonly tail?: boolean;
  readonly accept?: (secret: string) => boolean;
}

const WORDS_ONLY = /^[a-z]+(?:[-_][a-z]+)*$/;
const notWords = (secret: string): boolean => !WORDS_ONLY.test(secret.replace(/^[a-z]+-/, ""));
const PLAIN_WORD = /^(?:[a-z]+|[A-Z][a-z]+|[A-Z]+)$/;

function basicCredential(secret: string): boolean {
  if (PLAIN_WORD.test(secret)) return false;
  if (secret.length % 4 === 0 && Buffer.from(secret, "base64").toString("latin1").includes(":")) return true;
  return secret.length >= 20 && /[0-9]/.test(secret);
}

// Each pattern starts at a literal behind a one-character lookbehind, then one greedy class run. None can backtrack
// more than the length of the run it just consumed.
const TOKEN_RULES: readonly TokenRule[] = [
  { kind: "anthropic_key", hints: ["sk-ant-"], re: /(?<![A-Za-z0-9])sk-ant-[A-Za-z0-9_-]{20,}/g },
  { kind: "openai_key", hints: ["sk-"], re: /(?<![A-Za-z0-9])sk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}/g, accept: notWords },
  {
    kind: "github_token", hints: ["ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_"],
    re: /(?<![A-Za-z0-9])(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{22,})/g,
  },
  {
    kind: "gitlab_token", hints: ["glpat-", "gldt-", "glrt-", "glptt-", "glcbt-"],
    re: /(?<![A-Za-z0-9])gl(?:pat|dt|rt|ptt|cbt)-[A-Za-z0-9_-]{20,}(?:\.[A-Za-z0-9_-]{2,}){0,3}/g,
  },
  {
    kind: "aws_access_key", hints: ["AKIA", "ASIA", "ABIA", "ACCA"],
    re: /(?<![A-Za-z0-9])(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}(?![A-Za-z0-9])/g,
  },
  { kind: "google_api_key", hints: ["AIza"], re: /(?<![A-Za-z0-9])AIza[0-9A-Za-z_-]{35}(?![A-Za-z0-9_-])/g },
  {
    kind: "azure_key", hints: ["ccountKey=", "ccesskey=", "ccessKey=", "ccountkey=", "ccessSignature=", "ACCOUNTKEY=", "ACCESSKEY="],
    re: /(?<![A-Za-z0-9])(?:AccountKey|SharedAccessKey|SharedAccessSignature)=([^;\s"'`<>]{8,})/gi, tail: true,
    accept: (secret) => !secret.includes(REDACTED) && !isPlaceholder(secret) && !isReference(secret),
  },
  { kind: "slack_token", hints: ["xox", "xapp-"], re: /(?<![A-Za-z0-9])(?:xox[abposr]-|xapp-)[A-Za-z0-9-]{10,}/g },
  {
    kind: "slack_webhook", hints: ["hooks.slack.com/"],
    re: /(?:https?:\/\/)?hooks\.slack\.com\/(?:services|workflows|triggers)\/[A-Za-z0-9_\/-]{16,}/g,
  },
  {
    kind: "stripe_key", hints: ["_live_", "_test_", "whsec_"],
    re: /(?<![A-Za-z0-9])(?:(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}|whsec_[A-Za-z0-9+\/=]{16,})/g,
  },
  { kind: "npm_token", hints: ["npm_"], re: /(?<![A-Za-z0-9])npm_[A-Za-z0-9]{30,}/g },
  { kind: "pypi_token", hints: ["pypi-"], re: /(?<![A-Za-z0-9])pypi-[A-Za-z0-9_-]{32,}/g, accept: notWords },
  { kind: "huggingface_token", hints: ["hf_"], re: /(?<![A-Za-z0-9])hf_[A-Za-z0-9]{30,}/g },
  {
    kind: "twilio_key", hints: ["SK", "AC"],
    re: /(?<![A-Za-z0-9])(?:SK|AC)[0-9a-fA-F]{32}(?::[0-9a-fA-F]{32})?(?![A-Za-z0-9])/g,
  },
  { kind: "sendgrid_key", hints: ["SG."], re: /(?<![A-Za-z0-9])SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/g },
  { kind: "jwt", hints: ["eyJ"], re: /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{6,}\.eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]*/g },
  {
    kind: "bearer_token", hints: ["earer", "EARER"],
    re: /(?<![A-Za-z0-9])bearer[ \t]+([A-Za-z0-9._~+\/-]{8,}={0,2})/gi, tail: true,
    accept: (secret) => !PLAIN_WORD.test(secret) && !isPlaceholder(secret),
  },
  {
    kind: "basic_auth", hints: ["asic", "ASIC"],
    re: /(?<![A-Za-z0-9])basic[ \t]+([A-Za-z0-9+\/]{8,}={0,2})/gi, tail: true, accept: basicCredential,
  },
];

function detectTokens(text: string, out: Span[]): void {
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

const PEM_BEGIN = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----/g;
const PEM_END = /-----END [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----/g;

function detectPrivateKeys(text: string, out: Span[]): void {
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

// ---- Value classification shared by assignments and URLs -------------------------------------------------------

/** Values that say "nothing here" or name a mode, a type or a status rather than hold a secret. */
const KEEP_WORDS = new Set([
  "null", "none", "nil", "undefined", "true", "false", "yes", "no", "on", "off", "nan", "empty", "unset", "default",
  "disabled", "enabled", "required", "optional", "basic", "bearer", "digest", "oauth", "oauth2", "ntlm", "negotiate",
  "string", "str", "number", "boolean", "bool", "int", "integer", "float", "bytes", "buffer", "object", "any",
  "unknown", "never", "void", "self", "this", "await", "new", "typeof", "keyof", "readonly", "function", "async",
  "lambda", "not", "yield", "return", "redacted", "omitted", "hidden", "masked", "removed", "expired", "invalid",
  "failed", "failure", "rejected", "denied", "missing", "incorrect", "wrong", "valid", "success", "accepted", "revoked",
  "unauthorized", "forbidden", "error", "mismatch", "timeout", "refused", "present", "absent", "changed", "updated",
  "created", "deleted", "rotated", "generated", "found", "ok",
  // Values of the fetch `credentials` option, and the usual stand-in words of documentation.
  "same-origin", "include", "omit", "value", "foo", "bar", "baz", "foobar",
]);

const TYPE_NAMES = new Set([
  "string", "number", "boolean", "bigint", "symbol", "any", "unknown", "never", "void", "object", "null", "undefined",
  "str", "int", "float", "bool", "bytes", "bytearray", "dict", "list", "tuple", "set", "char", "byte", "long", "double",
  "uint", "i32", "i64", "u8", "u32", "u64", "usize", "Buffer", "Uint8Array", "ArrayBuffer", "String", "Number",
  "Boolean", "Object", "Array", "Record", "Map", "Set", "Promise", "Optional", "Union", "List", "Dict", "Any", "Date",
  "Function", "readonly", "typeof", "keyof",
]);

const PLACEHOLDER_SHAPE = /^(?:<[^<>\n]{0,80}>|\[[^[\]\n]{0,40}\]|\{[^{}\n]{0,80}\}|\{\{[^\n]{0,80}\}\})$/;
const PLACEHOLDER_MASK = /^(?:[xX]{3,}|[*•#]{3,}[A-Za-z0-9]{0,4}|[A-Za-z0-9_-]{0,12}(?:\.{3,}|…+)|-{3,}|_{3,})$/;
const PLACEHOLDER_WORDS = new RegExp(
  "^(?:your|insert|enter|put|replace|add|change|changeme|replaceme|placeholder|redacted|example|sample|dummy|todo|tbd)" +
  "(?:[-_. ]?(?:your|my|own|api|access|auth|secret|private|client|app|key|token|password|passwd|pass|pwd|credential" +
  "|credentials|value|here|me|this|it|id|name|string|goes|with|real|actual|example|sample|placeholder|dummy|xxx))*$", "i");

function isPlaceholder(value: string): boolean {
  return value.length <= 96 && (PLACEHOLDER_SHAPE.test(value) || PLACEHOLDER_MASK.test(value) || PLACEHOLDER_WORDS.test(value));
}

/** Shell, template and format references: the value names where the secret lives instead of holding it. */
const REFERENCE = /^\$[A-Za-z_({0-9]|^%[A-Za-z_][A-Za-z0-9_]*%$|\$\{|#\{|\{\{|<%|%\(|\$\(|%[sdvq](?![A-Za-z0-9])|\{[A-Za-z_][A-Za-z0-9_.]*\}|\{\d*\}/;
function isReference(value: string): boolean { return REFERENCE.test(value.length > 512 ? value.slice(0, 512) : value); }

/** A lookup in the process environment or a secret store, written as code. */
const ENV_LOOKUP = /^(?:await\s+)?(?:[A-Za-z_$][A-Za-z0-9_$]*\s?(?:\.|::)\s?){0,4}(?:env|environ|getenv|ENV|Env|secrets|vars)(?![A-Za-z0-9_])/;
const CALL_OR_INDEX =
  /^(?:(?:await|new|typeof|not|yield)\s+|[!~*&]){0,3}[A-Za-z_$@][A-Za-z0-9_$]*(?:(?:\?\.|\.|::|->)[A-Za-z_$#][A-Za-z0-9_$]*){0,8}[([]/;
const MEMBER_CHAIN = /^[!~*&]{0,2}([A-Za-z_$@][A-Za-z0-9_$]*)(?:(?:\?\.|\.|::|->)[A-Za-z_$#][A-Za-z0-9_$]*){1,8}[,;)\]}]*$/;
/** A bare name right before a closing brace is a variable in an object literal. */
const CLOSES_OBJECT = /^\s{0,2}\}/;
/** After a bare name, an operator says the name is a variable in an expression. Words are left out: prose has them. */
const LETTERS_ONLY = /^[A-Za-z]+$/;
const HYPHEN_WORD = /^[A-Za-z][a-z]*(?:-[a-z]+){1,3}$/;
const NEGATION = /^!{1,2}[A-Za-z_$(]/;
const NEXT_WORD = /^[ \t]+[A-Za-z]/;
/** `;Password=...;Encrypt=true`: the semicolon separates fields of a connection string. */
const NEXT_PAIR = /^;\s{0,2}[A-Za-z][A-Za-z0-9 _.-]{0,40}=/;
const OPERATOR_AFTER = /^\s{0,4}(?:\+|\|\||&&|\?\?|\?\s|===?|!==?|<=|>=)/;
const KNOWN_ROOTS = new Set([
  "this", "self", "cls", "super", "process", "os", "env", "config", "cfg", "conf", "settings", "opts", "options", "args",
  "argv", "params", "props", "req", "request", "ctx", "context", "secrets", "vars", "input", "data", "state", "body",
]);
const REGEX_LITERAL = /^\/[\^([\\]/;
/** `/session_token=./` and `token=\S+`: the key sits inside a pattern, and what follows is pattern syntax. */
const REGEX_BODY = /^(?:\.[*+?{/)]|\\[wWsSdDbB])/;
const URL_VALUE = /^[A-Za-z][A-Za-z0-9+.-]{1,20}:\/\//;
const PATH_VALUE = /^(?:(?:~|\.{1,2})?\/[A-Za-z0-9._@~\/-]*|[A-Za-z]:[\\/][^\s]*|[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+\.[A-Za-z0-9]{1,5})$/;
const NUMERIC = /^[+-]?(?:0[xX][0-9a-fA-F_]+|\d[\d_]*(?:\.\d+)?(?:[eE][+-]?\d+)?)[A-Za-z%+]{0,3}$/;
const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const MULTI_WORD = /^(?:[a-z]+(?:[A-Z][a-z]+)+|[A-Za-z]+(?:_[A-Za-z]+)+|(?:[A-Z][a-z]+){2,})$/;
const PASCAL = /^[A-Z][A-Za-z]*[a-z][A-Za-z]*$/;
const AUTH_SCHEME = /^(Bearer|Basic|Token|Digest|Negotiate|NTLM|ApiKey|AWS4-HMAC-SHA256)[ \t]+/i;
const STOP_WORDS = new Set([
  "the", "a", "an", "is", "are", "was", "were", "be", "been", "being", "to", "of", "for", "and", "or", "with", "this",
  "that", "these", "those", "there", "must", "should", "will", "would", "could", "shall", "might", "can", "may", "when",
  "if", "in", "on", "at", "by", "from", "into", "about", "between", "without", "within", "under", "over", "it", "its",
  "not", "no", "never", "always", "only", "also", "just", "used", "use", "see", "note", "we", "you", "your", "our", "they",
  "their", "has", "have", "had", "does", "do", "did", "as", "then", "than", "which", "here", "what", "where", "how", "why",
  "who", "so", "but", "because", "while", "after", "before", "each", "every", "all", "any", "some", "per", "via",
  "please", "make", "set", "get", "let", "check", "ensure",
]);
/** Words that follow `--password` or `--token` when a sentence talks about the flag instead of using it. */
const FLAG_NOUNS = new Set(["flag", "flags", "option", "options", "argument", "arguments", "arg", "args", "parameter", "param", "switch", "value"]);

/** Three or more words with a function word among them: documentation after the key, not a value. */
function isProse(rest: string): boolean {
  const words = rest.match(/[A-Za-z']+/g);
  if (words === null || words.length < 3) return false;
  for (const word of words) if (STOP_WORDS.has(word.toLowerCase())) return true;
  return false;
}

/** A sentence, not a value: it opens with a function word and at least two more words follow. */
function startsSentence(token: string, rest: string): boolean {
  if (!STOP_WORDS.has(token.toLowerCase())) return false;
  const words = rest.match(/[A-Za-z']+/g);
  return words !== null && words.length >= 3;
}

// ---- Assignments -----------------------------------------------------------------------------------------------

interface KeyInfo {
  /** Last dotted component, lower-cased with separators removed. */
  readonly flat: string;
  readonly upper: boolean;
  /** The secret word is the last word of the name, as in DB_PASSWORD but not PASSWORD_MIN_LENGTH. */
  readonly keywordLast: boolean;
  /** Numeric values are still secrets for these: passwords, passphrases and shared secrets. */
  readonly passwordish: boolean;
  readonly authorization: boolean;
  readonly aws: boolean;
  readonly twilio: boolean;
  readonly privateKey: boolean;
  readonly workingDirectory: boolean;
  readonly codeRoot: boolean;
}

const KEY_HINT = /secret|token|pass|pwd|key|auth|cred|dsn|sig/gi;
const SUFFIX_WORDS = [
  "secret", "secrets", "token", "tokens", "password", "passwords", "passwd", "passphrase", "credential", "credentials",
  "creds", "apikey", "apikeys", "accesskey", "privatekey", "secretkey", "authkey", "pwd", "dsn",
];
const EXACT_WORDS = new Set(["auth", "authorization", "oauth", "cred", "sig", "signature"]);
const KEY_QUALIFIERS = new Set([
  "api", "access", "private", "secret", "signing", "encryption", "encrypt", "master", "shared", "account", "auth", "ssh",
  "deploy", "app", "service", "role", "session", "jwt", "hmac", "cookie", "webhook", "client", "admin", "license", "openai", "stripe",
]);
const TOKEN_QUALIFIERS = new Set([
  "api", "access", "auth", "refresh", "bearer", "secret", "session", "personal", "deploy", "bot", "app", "oauth", "csrf",
  "xsrf", "jwt", "id",
]);
const PASSWORDISH = new Set(["password", "passwords", "passwd", "pwd", "pass", "passphrase", "secret", "secrets"]);
/** A name ending in one of these describes the secret (its type, size, location, lifetime) and does not hold it. */
const DESCRIPTORS = new Set([
  "type", "types", "kind", "count", "counts", "len", "length", "size", "bytes", "ttl", "expiry", "expires", "expiration",
  "expire", "expired", "lifetime", "age", "timeout", "url", "uri", "endpoint", "path", "file", "filename", "dir", "name",
  "names", "header", "headers", "field", "fields", "param", "params", "mode", "method", "scheme", "provider", "enabled",
  "disabled", "required", "optional", "limit", "limits", "max", "min", "budget", "usage", "cost", "price", "format",
  "regex", "pattern", "prefix", "suffix", "label", "placeholder", "hint", "error", "errors", "message", "status", "state",
  "version", "algorithm", "alg", "policy", "source", "location", "env", "var", "ref", "bucket", "table", "column", "index",
  "valid", "invalid", "missing", "present", "exists", "changed", "updated", "created", "at", "time", "date", "rotation",
  "strength", "rules", "used", "in", "out", "total", "remaining", "left", "per", "estimate", "estimated", "rate", "window",
  "removed", "redacted", "found", "seen", "scanned", "detected", "checked", "rotated", "leaked",
]);
const CAMEL_SPLIT = /(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/;
const CODE_ROOT = /^(?:this|self|cls|module|exports|window|globalThis)\./;

const keyCache = new Map<string, KeyInfo | null>();

function classifyKey(name: string): KeyInfo | null {
  const cached = keyCache.get(name);
  if (cached !== undefined) return cached;
  const info = classifyKeyUncached(name);
  if (keyCache.size >= 4096) keyCache.clear();
  keyCache.set(name, info);
  return info;
}

function classifyKeyUncached(name: string): KeyInfo | null {
  const component = name.slice(name.lastIndexOf(".") + 1);
  if (!component) return null;
  const words: string[] = [];
  for (const piece of component.split(/[_-]+/)) {
    for (const hump of piece.split(CAMEL_SPLIT)) {
      const word = hump.toLowerCase().replace(/\d+$/, "");
      if (word) words.push(word);
    }
  }
  let at = -1;
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    if (EXACT_WORDS.has(word)) { if (i === words.length - 1) at = i; }
    else if (word === "pass") { if (words.length > 1 && i === words.length - 1) at = i; }
    else if ((word === "key" || word === "keys") && i > 0 && KEY_QUALIFIERS.has(words[i - 1])) at = i;
    // Plural "tokens" is nearly always a count (input_tokens, max_tokens) unless a qualifier says otherwise.
    else if (word === "tokens") { if (i > 0 && TOKEN_QUALIFIERS.has(words[i - 1])) at = i; }
    else if (SUFFIX_WORDS.some((suffix) => word.endsWith(suffix))) at = i;
  }
  if (at === -1) return null;
  const last = words[words.length - 1];
  if (at < words.length - 1 && DESCRIPTORS.has(last)) return null;
  // token_id and key_id are identifiers. secret_id is the exception: some vaults issue one as the credential.
  if (at < words.length - 1 && (last === "id" || last === "ids") && words[at] !== "secret") return null;
  const flat = words.join("");
  const lowerName = name.toLowerCase();
  return {
    flat,
    upper: /^[A-Z0-9_]+$/.test(component) && /[A-Z]/.test(component),
    keywordLast: at === words.length - 1,
    passwordish: at === words.length - 1 && PASSWORDISH.has(SUFFIX_WORDS.find((suffix) => last.endsWith(suffix)) ?? last),
    authorization: last === "authorization",
    aws: lowerName.includes("aws") || flat.includes("secretaccesskey"),
    twilio: lowerName.includes("twilio"),
    privateKey: flat === "privatekey",
    workingDirectory: flat === "pwd" || flat === "oldpwd",
    codeRoot: CODE_ROOT.test(name),
  };
}

const LINE_LEADING = /^[+-]?\s*(?:(?:export|set|setenv|declare(?:\s+-[A-Za-z]+)?|local|readonly|env)\s+|-\s+)?\\?["'`]?$/;
const DECLARED = /(?:^|[\s(;{])(?:const|let|var|val|final|static|readonly|public|private|protected|auto)\s[^=:]*$/;
const TERNARY = /\?\s{0,4}\\?["'`]?$/;
const MORE_PAIRS = /^[ \t]+[A-Za-z_][A-Za-z0-9_.-]{0,64}=/;
const TRAILING_COMMENT = /^[ \t]+(?:#|\/\/)/;
const STRING_PREFIX = /^[rRbBuUfF@$]{1,2}(?=["'])/;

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

function valueKind(info: KeyInfo, value: string): RedactionKind {
  if (info.privateKey && value.includes("-----BEGIN")) return "gcp_service_account_key";
  if (info.aws && /^[A-Za-z0-9\/+=]{40}$/.test(value)) return "aws_secret_key";
  if (info.twilio) return "twilio_auth_token";
  return "assignment";
}

function sameAsKey(value: string, info: KeyInfo): boolean {
  return value.toLowerCase().replace(/[_\-$]/g, "") === info.flat;
}

function numericKept(value: string, info: KeyInfo): boolean {
  if (!NUMERIC.test(value)) return false;
  return !(info.passwordish && value.replace(/[^0-9]/g, "").length >= 4);
}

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

/** Checks shared by quoted and bare values. True means the value is a reference, a placeholder or a non-secret. */
function keptValue(value: string, info: KeyInfo): boolean {
  if (value.length < MIN_VALUE) return true;
  if (value.includes(REDACTED) && value.replaceAll(REDACTED, "").trim().length < MIN_VALUE) return true;
  if (KEEP_WORDS.has(value.toLowerCase())) return true;
  if (isPlaceholder(value) || isReference(value)) return true;
  if (URL_VALUE.test(value)) return true; // The URL detector decides about the credentials inside.
  if (isPathValue(value)) return true;
  if (numericKept(value, info)) return true;
  if (sameAsKey(value, info)) return true;
  return false;
}

const SENTENCE_START = /^[A-Z][a-z]/;
const SENTENCE_END = /[.!?:]$/;

/**
 * `TOKEN_REFUSED = "The access token is invalid. Connect the app again."` is a message. A quoted value counts as a
 * sentence when it has function words and reads like one: capitalised or closed by punctuation. A name whose secret
 * word is not last (`TOKEN_REFUSED`, `passwordHint`) needs less evidence.
 */
function quotedSentence(value: string, info: KeyInfo): boolean {
  if (value.length > 400 || value.indexOf(" ") === -1) return false;
  const words = value.match(/[A-Za-z']+/g);
  if (words === null || words.length < 3) return false;
  let stops = 0;
  for (const word of words) if (STOP_WORDS.has(word.toLowerCase())) stops++;
  if (stops === 0) return false;
  if (!info.keywordLast) return true;
  return words.length >= 4 && (SENTENCE_START.test(value) || SENTENCE_END.test(value));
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

function isType(token: string, tail: string, ctx: AssignContext): boolean {
  const base = /^[A-Za-z_$][A-Za-z0-9_$]*/.exec(token);
  if (!base) return false;
  if (TYPE_NAMES.has(base[0])) return true;
  if (!PASCAL.test(base[0])) return false;
  const signal = ctx.optional || ctx.declared || token.length > base[0].length || /^\s{0,2}[;,)|[<>={&?]/.test(tail);
  return signal;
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

const CODE_AFTER_QUOTE = /^[ \t]{0,2}(?:[,;)\]}+.]|\r?\n|$)/;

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

const YAML_BLOCK_HEADER = /^[|>](?:[+-]?\d?|\d[+-]?)(?:[ \t]+#.*)?[ \t]*$/;
const YAML_NESTED_KEY = /^[A-Za-z0-9_.-]+(?:["']?):(?:\s|$)/;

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

function detectAssignments(text: string, out: Span[]): void {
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

const CONNECTION_SCHEMES = new Set([
  "postgres", "postgresql", "pg", "mysql", "mysql2", "mariadb", "mongodb", "mongodb+srv", "redis", "rediss", "amqp",
  "amqps", "mssql", "sqlserver", "oracle", "clickhouse", "cockroachdb", "cassandra", "kafka", "nats", "memcached",
  "couchbase", "neo4j", "bolt", "mqtt", "mqtts", "jdbc",
]);

function detectUrlCredentials(text: string, out: Span[], userinfoAts: Set<number>): void {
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

/** `logo@2x.png` and friends are file names. */
const FILE_SUFFIXES = new Set([
  "png", "jpg", "jpeg", "gif", "svg", "webp", "ico", "js", "ts", "tsx", "jsx", "css", "scss", "json", "md", "html", "py",
  "rb", "go", "rs", "yml", "yaml", "toml", "lock", "txt", "map",
]);
const DOMAIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,62})(?:\.[A-Za-z0-9][A-Za-z0-9-]{0,62})*\.([A-Za-z]{2,24})$/;

function detectEmails(text: string, out: Span[], userinfoAts: ReadonlySet<number>): void {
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

// The 128 most frequent letter pairs in words of English prose and code identifiers, measured over this repository.
const COMMON_PAIRS = (() => {
  const pairs = "re on st er in th te es se en co ed he al de or at it an nd nt le ti ro io li ng ns ce ar ne ve me ec ri " +
    "ac ta ea si et as ch ss ge ct pa pe un ou ha tr ex ut ai ur is pr nc ts ow no om fi ev rt ho ca us la po ll ot el to " +
    "il ic ad di vi ra ma ap lo na tu am ep rs qu ig ue ke eq so sh ol wa ir oa id od cl em fo ag go sp mp op ie hi ul gn " +
    "pp pt im xt wo oc au ck oo be rn pl ru";
  const t = new Uint8Array(26 * 26);
  for (const pair of pairs.split(" ")) t[(pair.charCodeAt(0) - 97) * 26 + (pair.charCodeAt(1) - 97)] = 1;
  return t;
})();

const HEX_ONLY = /^[0-9a-fA-F]+$/;
const LOWER_HEX_ONLY = /^[0-9a-f]+$/;
const INTEGRITY = /^sha(?:1|256|384|512)-[A-Za-z0-9+\/]+$/;
const UUID_INSIDE = /[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/g;

const letterIndex = (c: number): number => (c >= 97 && c <= 122 ? c - 97 : c >= 65 && c <= 90 ? c - 65 : -1);

function shannon(s: string): number {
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

/** Pairs of adjacent characters in [from, to) and how many of them are common letter pairs. */
function pairStats(s: string, from: number, to: number): { pairs: number; hits: number; scored: number } {
  let pairs = 0;
  let hits = 0;
  let scored = 0;
  let i = from;
  while (i < to) {
    while (i < to && !inTable(ALNUM, s.charCodeAt(i))) i++;
    let a = i;
    while (i < to && inTable(ALNUM, s.charCodeAt(i))) i++;
    let b = i;
    const length = b - a;
    if (length < 2) continue;
    // Digits at either end of a part are structure (arm64, sha256, v2), and so is a whole digest between separators.
    if ((length === 40 || length === 64) && LOWER_HEX_ONLY.test(s.slice(a, b))) continue;
    while (a < b && isDigit(s.charCodeAt(a))) a++;
    while (b > a && isDigit(s.charCodeAt(b - 1))) b--;
    if (b - a < 2) continue;
    scored += b - a;
    let previous = letterIndex(s.charCodeAt(a));
    for (let k = a + 1; k < b; k++) {
      const current = letterIndex(s.charCodeAt(k));
      pairs++;
      if (previous >= 0 && current >= 0 && COMMON_PAIRS[previous * 26 + current] === 1) hits++;
      previous = current;
    }
  }
  return { pairs, hits, scored };
}

function readsAsWords(token: string): boolean {
  const { pairs, hits } = pairStats(token, 0, token.length);
  return pairs > 0 && hits >= WORD_PAIR_SHARE * pairs;
}

/** Alphabets and counting runs such as "ABCDEF..." or "0123456789abcdef": half or more of the steps are +1. */
function isSequence(token: string): boolean {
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

/** A path segment that is plainly a name or a number: `lib`, `node_modules`, `arm64`, `2024`. */
const PATH_WORD = /^(?:[a-z]+(?:[_-][a-z]+)*\d{0,3}|\d+)$/;

/**
 * Where the random part of a run sits, as offsets into the run, or null when nothing in it looks random. A slash is
 * a base64 character and also a path separator, so a run with slashes is read both ways: a segment that is random
 * on its own is taken with every neighbour that is not plainly a path word, and a run with no such segment is
 * judged whole.
 */
function isPercentBase64Sep(text: string, i: number): boolean {
  if (text.charCodeAt(i) !== 37 || i + 2 >= text.length) return false;
  const a = text.charCodeAt(i + 1);
  const b = text.charCodeAt(i + 2);
  // %2F/%2f ('/') or %2B/%2b ('+')
  return a === 50 && (b === 70 || b === 102 || b === 66 || b === 98);
}

function isPercentPad(text: string, i: number): boolean {
  if (text.charCodeAt(i) !== 37 || i + 2 >= text.length) return false;
  const a = text.charCodeAt(i + 1);
  const b = text.charCodeAt(i + 2);
  // %3D/%3d ('=')
  return a === 51 && (b === 68 || b === 100);
}

function decodeBase64Percent(s: string): string {
  return s.indexOf("%") === -1 ? s : s.replace(/%2[fFbB]/g, "+");
}

function randomPart(run: string): [number, number][] | null {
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

function detectHighEntropy(text: string, out: Span[]): void {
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

// ---- One pass --------------------------------------------------------------------------------------------------

/** A marker this call put into the text: where it sits now and which detector it stands for. */
interface Placed { readonly at: number; readonly kind: RedactionKind }
interface Pass { readonly text: string; readonly changed: boolean; readonly chars: number; readonly placed: readonly Placed[] }

function redactOnce(text: string, placed: readonly Placed[]): Pass {
  const spans: Span[] = [];
  const userinfoAts = new Set<number>();
  detectPrivateKeys(text, spans);
  detectTokens(text, spans);
  detectUrlCredentials(text, spans, userinfoAts);
  detectAssignments(text, spans);
  detectEmails(text, spans, userinfoAts);
  detectHighEntropy(text, spans);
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

function report(text: string, count: number, redactedChars: number, totalChars: number, kinds: Record<string, number>): RedactionReport {
  return Object.freeze({ text, count, redactedChars, totalChars, kinds: Object.freeze(kinds) });
}

/** Fail closed: nothing of the input survives. Used when the scan cannot settle or hits an internal error. */
function everything(original: string): RedactionReport {
  if (original.length === 0 || original === REDACTED) return report(original, 0, 0, original.length, {});
  return report(REDACTED, 1, original.length, original.length, { fallback: 1 });
}

/**
 * Remove secrets from text before it is hashed or sent. Pure, never throws, and idempotent: the result contains
 * nothing this function would redact, so a second call reports zero redactions.
 */
export function redactForEgress(input: string): RedactionReport {
  const original = typeof input === "string" ? input : String(input ?? "");
  try {
    let text = original;
    let redactedChars = 0;
    let placed: readonly Placed[] = [];
    for (let pass = 0; pass < MAX_PASSES; pass++) {
      const step = redactOnce(text, placed);
      if (!step.changed) {
        const kinds: Record<string, number> = {};
        for (const marker of placed) kinds[marker.kind] = (kinds[marker.kind] ?? 0) + 1;
        return report(text, placed.length, redactedChars, original.length, kinds);
      }
      text = step.text;
      placed = step.placed;
      redactedChars += step.chars;
    }
    return everything(original);
  } catch {
    return everything(original);
  }
}

/** True when more than half of the original characters were redacted. */
export function mostlyRedacted(report: RedactionReport): boolean {
  return report.totalChars > 0 && report.redactedChars * 2 > report.totalChars;
}
