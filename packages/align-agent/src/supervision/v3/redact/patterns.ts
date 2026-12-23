// Pattern tables, character classes, key classification, and limits for v3 egress redaction.
// Every pattern starts at a literal and carries no nested quantifier so scanning stays linear.

export const REDACTED = "[redacted]";

export type RedactionKind =
  | "private_key" | "anthropic_key" | "openai_key" | "github_token" | "gitlab_token" | "aws_access_key"
  | "aws_secret_key" | "google_api_key" | "gcp_service_account_key" | "azure_key" | "slack_token" | "slack_webhook"
  | "stripe_key" | "npm_token" | "pypi_token" | "huggingface_token" | "twilio_key" | "twilio_auth_token"
  | "sendgrid_key" | "vendor_token" | "password_hash" | "jwt" | "connection_string" | "url_credentials" | "bearer_token" | "basic_auth"
  | "assignment" | "email" | "high_entropy" | "fallback";

/** Tie break for equal-length overlapping matches: the more specific detector names the redaction. */
export const RANK: Readonly<Record<RedactionKind, number>> = Object.freeze({
  private_key: 0, anthropic_key: 1, openai_key: 2, github_token: 3, gitlab_token: 4, aws_access_key: 5,
  aws_secret_key: 6, google_api_key: 7, gcp_service_account_key: 8, azure_key: 9, slack_token: 10, slack_webhook: 11,
  stripe_key: 12, npm_token: 13, pypi_token: 14, huggingface_token: 15, twilio_key: 16, twilio_auth_token: 17,
  sendgrid_key: 18, vendor_token: 19, password_hash: 20, jwt: 21, connection_string: 22, url_credentials: 23,
  bearer_token: 24, basic_auth: 25, assignment: 26, email: 27, high_entropy: 28, fallback: 29,
});

export interface Span { s: number; e: number; kind: RedactionKind | null }

// ---- Limits ----------------------------------------------------------------------------------------------------

/** A second pass can only find something next to a marker the first pass wrote. Past this many, fail closed. */
export const MAX_PASSES = 6;
export const PEM_MAX = 64 * 1024;
export const KEY_MAX = 64;
/** Long env and dotted property names run further back from the secret word than KEY_MAX. */
export const KEY_BACK_MAX = 512;
/** How far an XML tag or its element text is followed from a secret-named key. */
export const XML_SCAN = 256;
export const QUOTED_MAX = 8 * 1024;
export const BARE_MAX = 1024;
export const AUTHORITY_MAX = 1024;
/** Shortest value an assignment detector redacts. Two characters are not a secret worth a marker. */
export const MIN_VALUE = 3;
export const ENTROPY_MIN_LENGTH = 24;
/**
 * Bits per character. Identifiers in this codebase reach 4.4 and random 24-character tokens start near 3.3 (hex), so
 * entropy alone cannot separate them. It only screens out repetitive filler such as "aaaa..." or "x1x1x1x1"; the
 * letter-pair test below does the separating. Random 24-character strings fall under 3.0 less than 0.5% of the time.
 */
export const ENTROPY_MIN = 3.0;
/** A string reads as words when at least this share of its adjacent character pairs are common letter pairs. */
export const WORD_PAIR_SHARE = 0.4;

// ---- Character classes -----------------------------------------------------------------------------------------

function table(chars: string): Uint8Array {
  const t = new Uint8Array(128);
  for (let i = 0; i < chars.length; i++) t[chars.charCodeAt(i)] = 1;
  return t;
}
const UPPER = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const LOWER = "abcdefghijklmnopqrstuvwxyz";
const DIGITS = "0123456789";
export const ALNUM = table(UPPER + LOWER + DIGITS);
export const KEY_CHARS = table(UPPER + LOWER + DIGITS + "_-.");
export const RUN_CHARS = table(UPPER + LOWER + DIGITS + "+/_-");
export const SCHEME_CHARS = table(UPPER + LOWER + DIGITS + "+.-");
export const EMAIL_LOCAL = table(UPPER + LOWER + DIGITS + "._%+-");
export const EMAIL_DOMAIN = table(UPPER + LOWER + DIGITS + ".-");
export const PEM_BODY = table(UPPER + LOWER + DIGITS + "+/=\\:,- \t\r\n");
export const BARE_STOP = table(" \t\r\n\"'`&<>,;");
export const AUTHORITY_STOP = table(" \t\r\n\"'`");

export const inTable = (t: Uint8Array, c: number): boolean => c < 128 && t[c] === 1;
export const isQuote = (c: number): boolean => c === 34 || c === 39 || c === 96;
export const isDigit = (c: number): boolean => c >= 48 && c <= 57;
export const isBlank = (c: number): boolean => c === 32 || c === 9;

export function skipBlanks(text: string, from: number, max: number): number {
  let i = from;
  const end = Math.min(text.length, from + max);
  while (i < end && isBlank(text.charCodeAt(i))) i++;
  return i;
}

// ---- Placeholder and reference classifiers ---------------------------------------------------------------------

const PLACEHOLDER_SHAPE = /^(?:<[^<>\n]{0,80}>|\[[^[\]\n]{0,40}\]|\{[^{}\n]{0,80}\}|\{\{[^\n]{0,80}\}\})$/;
const PLACEHOLDER_MASK = /^(?:[xX]{3,}|[*•#]{3,}[A-Za-z0-9]{0,4}|[A-Za-z0-9_-]{0,12}(?:\.{3,}|…+)|-{3,}|_{3,})$/;
const PLACEHOLDER_WORDS = new RegExp(
  "^(?:your|insert|enter|put|replace|add|change|changeme|replaceme|placeholder|redacted|example|sample|dummy|todo|tbd)" +
  "(?:[-_. ]?(?:your|my|own|api|access|auth|secret|private|client|app|key|token|password|passwd|pass|pwd|credential" +
  "|credentials|value|here|me|this|it|id|name|string|goes|with|real|actual|example|sample|placeholder|dummy|xxx))*$", "i");

export function isPlaceholder(value: string): boolean {
  return value.length <= 96 && (PLACEHOLDER_SHAPE.test(value) || PLACEHOLDER_MASK.test(value) || PLACEHOLDER_WORDS.test(value));
}

/** Shell, template and format references: the value names where the secret lives instead of holding it. */
const REFERENCE = /^\$[A-Za-z_({0-9]|^%[A-Za-z_][A-Za-z0-9_]*%$|\$\{|#\{|\{\{|<%|%\(|\$\(|%[sdvq](?![A-Za-z0-9])|\{[A-Za-z_][A-Za-z0-9_.]*\}|\{\d*\}/;
/** A value that starts with a variable or an expansion, or is one `%NAME%`. */
const REFERENCE_START = /^\$[A-Za-z_({0-9]|^%[A-Za-z_][A-Za-z0-9_]*%$/;
/** One complete reference: `${X}`, `#{X}`, `{{ x }}`, `<%= x %>`, `%(x)s`, `$(cmd)`, `{name}`, `{0}`, `%s`. */
const REFERENCE_GROUP_SOURCE = "\\$\\{[^{}\\n]{0,200}\\}|#\\{[^{}\\n]{0,200}\\}|\\{\\{[^\\n]{0,200}?\\}\\}|<%[^\\n]{0,200}?%>" +
  "|%\\([A-Za-z_][A-Za-z0-9_.-]{0,80}\\)[A-Za-z]?|\\$\\([^()\\n]{0,200}\\)|\\{[A-Za-z_][A-Za-z0-9_.]{0,80}\\}|\\{\\d{0,3}\\}" +
  "|%[sdvq](?![A-Za-z0-9])";
const REFERENCE_GROUP = new RegExp(REFERENCE_GROUP_SOURCE, "g");
export const REFERENCE_GROUP_AT_START = new RegExp(`^(?:${REFERENCE_GROUP_SOURCE})`);
/** Letters and digits a value may keep beside its references, as in `Bearer ${TOKEN}` or `sk_live_{key}`. */
const REFERENCE_LITERAL_MAX = 8;
/** Longest unbroken run of letters and digits a template may keep between its expansions, as in `pw-${name}-fixture`. */
const TEMPLATE_RUN_MAX = 11;

const letterIndex = (c: number): number => (c >= 97 && c <= 122 ? c - 97 : c >= 65 && c <= 90 ? c - 65 : -1);

/** Pairs of adjacent characters in [from, to) and how many of them are common letter pairs. */
export function pairStats(s: string, from: number, to: number): { pairs: number; hits: number; scored: number } {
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

export function readsAsWords(token: string): boolean {
  const { pairs, hits } = pairStats(token, 0, token.length);
  return pairs > 0 && hits >= WORD_PAIR_SHARE * pairs;
}

const OPTION = /^--?([A-Za-z][\w.:-]*)(?:=|$)/;

/** `-v`, `--level=2`, `-Dapp.mode=dev`: the next option of a command. A random string that starts with `-` is none. */
export function isOption(token: string): boolean {
  const name = OPTION.exec(token)?.[1];
  return name !== undefined && (name.length < 8 || readsAsWords(name));
}

/**
 * A template whose expansions break its literal text into short pieces or plain words, such as a name, a label or a
 * path (`${base}/authentication/tokens`), rather than one long literal that hides a secret.
 */
export function computedTemplate(value: string): boolean {
  const v = value.length > 512 ? value.slice(0, 512) : value;
  const rest = v.replace(REFERENCE_GROUP, " ");
  if (rest === v) return false;
  for (const run of rest.split(/[^A-Za-z0-9]+/)) if (run.length > TEMPLATE_RUN_MAX && !readsAsWords(run)) return false;
  return true;
}

/**
 * A reference holds no secret only when it is the whole value, or when little but references is left. A random
 * password can hold `#{`, `$(` or `{}` by chance, so an opener alone, or a group beside a long literal, keeps nothing.
 */
export function isReference(value: string): boolean {
  const v = value.length > 512 ? value.slice(0, 512) : value;
  if (!REFERENCE.test(v)) return false;
  // `${n}Sup3rS3cretP4ssw0rd`: a complete expansion at the start does not hide the long literal after it. An expansion
  // cut off by a blank, as `$(cat /run/secrets/db)` is in a bare value, stays a reference.
  if (REFERENCE_START.test(v)) return !(/^\$[({]/.test(v) && REFERENCE_GROUP_AT_START.test(v)) || computedTemplate(v);
  let rest = v;
  for (let k = 0; k < 3; k++) {
    const next = rest.replace(REFERENCE_GROUP, " ");
    if (next === rest) break;
    rest = next;
  }
  if (rest === v) return false;
  let literal = 0;
  for (let i = 0; i < rest.length; i++) if (inTable(ALNUM, rest.charCodeAt(i))) literal++;
  return literal <= REFERENCE_LITERAL_MAX;
}

// ---- Provider tokens -------------------------------------------------------------------------------------------

export interface TokenRule {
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
export const PLAIN_WORD = /^(?:[a-z]+|[A-Z][a-z]+|[A-Z]+)$/;

function basicCredential(secret: string): boolean {
  if (PLAIN_WORD.test(secret)) return false;
  if (secret.length % 4 === 0 && Buffer.from(secret, "base64").toString("latin1").includes(":")) return true;
  return secret.length >= 20 && /[0-9]/.test(secret);
}

// Each pattern starts at a literal behind a one-character lookbehind, then one greedy class run. None can backtrack
// more than the length of the run it just consumed.
export const TOKEN_RULES: readonly TokenRule[] = [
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
  {
    // Tokens that are a prefix and then hex. The random test leaves 40 and 64 hex characters alone as digests, so
    // only the prefix says what these are: DigitalOcean, Supabase, Pulumi, SonarQube, Shippo, Sentry and Buildkite.
    kind: "vendor_token", hints: ["_v1_", "sbp_", "pul-", "sqp_", "squ_", "sqa_", "shippo_", "sntryu_", "bkua_"],
    re: /(?<![A-Za-z0-9])(?:do[opr]_v1_[0-9a-f]{64}|sbp_(?:oauth_|v0_)?[0-9a-f]{40}|pul-[0-9a-f]{40}|sq[pua]_[0-9a-f]{40}|shippo_(?:live|test)_[0-9a-f]{40}|sntryu_[0-9a-f]{64}|bkua_[0-9a-f]{40})(?![A-Za-z0-9])/g,
  },
  {
    // Airtable: an id of 14 characters, a dot and 64 hex characters.
    kind: "vendor_token", hints: ["pat"], re: /(?<![A-Za-z0-9])pat[A-Za-z0-9]{14}\.[0-9a-f]{64}(?![A-Za-z0-9])/g,
  },
  { kind: "vendor_token", hints: ["GOCSPX-"], re: /(?<![A-Za-z0-9])GOCSPX-[A-Za-z0-9_-]{24,}/g },
  {
    // Password files: `$apr1$` and `$1$` (MD5), `$5$` and `$6$` (SHA-2 crypt), and `{SHA}`.
    kind: "password_hash", hints: ["$apr1$", "$1$", "$5$", "$6$", "{SHA}"],
    re: /(?<![A-Za-z0-9])(?:\$(?:apr1|[156])\$(?:rounds=\d{1,9}\$)?[.\/A-Za-z0-9]{1,16}\$[.\/A-Za-z0-9]{22,86}|\{SHA\}[A-Za-z0-9+\/]{27}=)/g,
  },
  { kind: "jwt", hints: ["eyJ"], re: /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{6,}\.eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]*/g },
  // An encrypted one has five parts, and the second is empty when the key is agreed on beforehand.
  { kind: "jwt", hints: ["eyJ"], re: /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]{8,}){3}/g },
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

export const PEM_BEGIN = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----/g;
export const PEM_END = /-----END [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----/g;

// ---- Value classification constants ----------------------------------------------------------------------------

/** Values that say "nothing here" or name a mode, a type or a status rather than hold a secret. */
export const KEEP_WORDS = new Set([
  "null", "none", "nil", "undefined", "true", "false", "yes", "no", "on", "off", "nan", "empty", "unset", "default",
  "disabled", "enabled", "required", "optional", "basic", "bearer", "digest", "oauth", "oauth2", "ntlm", "negotiate",
  "string", "str", "number", "boolean", "bool", "int", "integer", "float", "bytes", "buffer", "object", "any",
  "unknown", "never", "void", "self", "this", "await", "new", "typeof", "keyof", "readonly", "function", "async", "range",
  "lambda", "not", "yield", "return", "redacted", "omitted", "hidden", "masked", "removed", "expired", "invalid",
  "failed", "failure", "rejected", "denied", "missing", "incorrect", "wrong", "valid", "success", "accepted", "revoked",
  "unauthorized", "forbidden", "error", "mismatch", "timeout", "refused", "present", "absent", "changed", "updated",
  "created", "deleted", "rotated", "generated", "found", "ok",
  // Values of the fetch `credentials` option, and the usual stand-in words of documentation.
  "same-origin", "include", "omit", "value", "foo", "bar", "baz", "foobar",
]);

export const TYPE_NAMES = new Set([
  "string", "number", "boolean", "bigint", "symbol", "any", "unknown", "never", "void", "object", "null", "undefined",
  "str", "int", "float", "bool", "bytes", "bytearray", "dict", "list", "tuple", "set", "char", "byte", "long", "double",
  "uint", "i32", "i64", "u8", "u32", "u64", "usize", "Buffer", "Uint8Array", "ArrayBuffer", "String", "Number",
  "Boolean", "Object", "Array", "Record", "Map", "Set", "Promise", "Optional", "Union", "List", "Dict", "Any", "Date",
  "Function", "readonly", "typeof", "keyof",
]);

/** A lookup in the process environment or a secret store, written as code. */
export const ENV_LOOKUP = /^(?:await\s+)?(?:[A-Za-z_$][A-Za-z0-9_$]*\s?(?:\.|::)\s?){0,4}(?:env|environ|getenv|ENV|Env|secrets|vars)(?![A-Za-z0-9_])/;
export const CALL_OR_INDEX =
  /^(?:(?:await|new|typeof|not|yield)\s+|[!~*&]){0,3}[A-Za-z_$@][A-Za-z0-9_$]*(?:(?:\?\.|\.|::|->)[A-Za-z_$#][A-Za-z0-9_$]*){0,8}[([]/;
export const MEMBER_CHAIN = /^[!~*&]{0,2}([A-Za-z_$@][A-Za-z0-9_$]*)(?:(?:\?\.|\.|::|->)[A-Za-z_$#][A-Za-z0-9_$]*){1,8}[,;)\]}]*$/;
/** A bare name right before a closing brace is a variable in an object literal. */
export const CLOSES_OBJECT = /^\s{0,2}\}/;
/** After a bare name, an operator says the name is a variable in an expression. Words are left out: prose has them. */
export const LETTERS_ONLY = /^[A-Za-z]+$/;
export const HYPHEN_WORD = /^[A-Za-z][a-z]*(?:-[a-z]+){1,3}$/;
export const NEGATION = /^!{1,2}[A-Za-z_$(]/;
export const NEXT_WORD = /^[ \t]+[A-Za-z]/;
/** `;Password=...;Encrypt=true`: the semicolon separates fields of a connection string. */
export const NEXT_PAIR = /^;\s{0,2}[A-Za-z][A-Za-z0-9 _.-]{0,40}=/;
/** `"...;Password=...;"`: a `;` right before the closing quote ends the last field of a connection string. */
export const FIELD_LIST_END = /^;\s{0,2}["'`]/;
export const FIELD_NAME_CODE = /[.()[\]{}$]|^(?:var|let|const|new)\s/;
/** `e.encryptionKey`: a member read, which a connection-string field before the key does not make a literal. */
export const MEMBER_READ = /^[A-Za-z_$][A-Za-z0-9_$]*\.[A-Za-z_$][A-Za-z0-9_$]*$/;
/** The first item of an object or a list: a name, a quoted string or a number, then `:` or `,`. */
export const LITERAL_OPEN = /^[{[(][ \t]*(?:(?:\.\.\.)?[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*){0,4}|"[^"\n]{0,80}"|'[^'\n]{0,80}'|-?\d+(?:\.\d+)?)[ \t]*[:,]/;
export const TYPE_SUFFIX = /^(?:[[\]|?(){}<>,;=]|\.[A-Za-z_$])/;
export const XML_NAME_ATTR = /(?:^|\s)(?:key|name)[ \t]{0,2}=[ \t]{0,2}["']$/i;
export const XML_KEY_ATTR = /\skey[ \t]{0,2}=[ \t]{0,2}["']$/i;
export const XML_VALUE_ATTR = /\svalue[ \t]{0,2}=[ \t]{0,2}(?=["'])/i;
/** The child or the next element that holds the value in `<setting><value>`, Java properties XML and plists. */
export const XML_VALUE_ELEMENT = /^<(value|string|data)>/i;
/** HTML elements that React gives a `key`. In JSX, `key` names the list item and `value` is a form value. */
export const HTML_TAGS = new Set([
  "option", "optgroup", "input", "select", "button", "textarea", "label", "li", "ul", "ol", "a", "div", "span", "p",
  "tr", "td", "th", "img", "form", "section", "article", "nav", "menuitem", "datalist",
]);
export const OPERATOR_AFTER = /^\s{0,4}(?:\+|\|\||&&|\?\?|\?\s|===?|!==?|<=|>=)/;
export const KNOWN_ROOTS = new Set([
  "this", "self", "cls", "super", "process", "os", "env", "config", "cfg", "conf", "settings", "opts", "options", "args",
  "argv", "params", "props", "req", "request", "ctx", "context", "secrets", "vars", "input", "data", "state", "body",
]);
export const REGEX_LITERAL = /^\/[\^([\\]/;
/** `/session_token=./` and `token=\S+`: the key sits inside a pattern, and what follows is pattern syntax. */
export const REGEX_BODY = /^(?:\.[*+?{/)]|\\[wWsSdDbB])/;
export const URL_VALUE = /^[A-Za-z][A-Za-z0-9+.-]{1,20}:\/\//;
export const PATH_VALUE = /^(?:(?:~|\.{1,2})?\/[A-Za-z0-9._@~\/-]*|[A-Za-z]:[\\/][^\s]*|[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+\.[A-Za-z0-9]{1,5})$/;
export const NUMERIC = /^[+-]?(?:0[xX][0-9a-fA-F_]+|\d[\d_]*(?:\.\d+)?(?:[eE][+-]?\d+)?)[A-Za-z%+]{0,3}$/;
export const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
export const MULTI_WORD = /^(?:[a-z]+(?:[A-Z][a-z]+)+|[A-Za-z]+(?:_[A-Za-z]+)+|(?:[A-Z][a-z]+){2,})$/;
export const PASCAL = /^[A-Z][A-Za-z]*[a-z][A-Za-z]*$/;
export const AUTH_SCHEME = /^(Bearer|Basic|Token|Digest|Negotiate|NTLM|ApiKey|AWS4-HMAC-SHA256)[ \t]+/i;
export const STOP_WORDS = new Set([
  "the", "a", "an", "is", "are", "was", "were", "be", "been", "being", "to", "of", "for", "and", "or", "with", "this",
  "that", "these", "those", "there", "must", "should", "will", "would", "could", "shall", "might", "can", "may", "when",
  "if", "in", "on", "at", "by", "from", "into", "about", "between", "without", "within", "under", "over", "it", "its",
  "not", "no", "never", "always", "only", "also", "just", "used", "use", "see", "note", "we", "you", "your", "our", "they",
  "their", "has", "have", "had", "does", "do", "did", "as", "then", "than", "which", "here", "what", "where", "how", "why",
  "who", "so", "but", "because", "while", "after", "before", "each", "every", "all", "any", "some", "per", "via",
  "please", "make", "set", "get", "let", "check", "ensure",
]);
/** Words that follow `--password` or `--token` when a sentence talks about the flag instead of using it. */
export const FLAG_NOUNS = new Set(["flag", "flags", "option", "options", "argument", "arguments", "arg", "args", "parameter", "param", "switch", "value"]);

export const SENTENCE_START = /^[A-Z][a-z]/;
export const SENTENCE_END = /[.!?:]$/;

export const LINE_LEADING = /^[+-]?\s*(?:(?:export|set|setenv|declare(?:\s+-[A-Za-z]+)?|local|readonly|env)\s+|-\s+)?\\?["'`]?$/;
export const DECLARED = /(?:^|[\s(;{])(?:const|let|var|val|final|static|readonly|public|private|protected|auto)\s[^=:]*$/;
export const TERNARY = /\?\s{0,4}\\?["'`]?$/;
export const MORE_PAIRS = /^[ \t]+[A-Za-z_][A-Za-z0-9_.-]{0,64}=/;
export const TRAILING_COMMENT = /^[ \t]+(?:#|\/\/)/;
/** `b"..."`, `f"..."`, C#'s `@"..."`, C's `L"..."`, and SQL's `N'...'` and `E'...'`. */
export const STRING_PREFIX = /^[rRbBuUfFLNE@$]{1,2}(?=["'])/;
export const CODE_AFTER_QUOTE = /^[ \t]{0,2}(?:[,;)\]}+.]|\r?\n|$)/;
export const YAML_BLOCK_HEADER = /^[|>](?:[+-]?\d?|\d[+-]?)(?:[ \t]+#.*)?[ \t]*$/;
export const YAML_NESTED_KEY = /^[A-Za-z0-9_.-]+(?:["']?):(?:\s|$)/;

export const CONNECTION_SCHEMES = new Set([
  "postgres", "postgresql", "pg", "mysql", "mysql2", "mariadb", "mongodb", "mongodb+srv", "redis", "rediss", "amqp",
  "amqps", "mssql", "sqlserver", "oracle", "clickhouse", "cockroachdb", "cassandra", "kafka", "nats", "memcached",
  "couchbase", "neo4j", "bolt", "mqtt", "mqtts", "jdbc",
]);

/** `logo@2x.png` and friends are file names. */
export const FILE_SUFFIXES = new Set([
  "png", "jpg", "jpeg", "gif", "svg", "webp", "ico", "js", "ts", "tsx", "jsx", "css", "scss", "json", "md", "html", "py",
  "rb", "go", "rs", "yml", "yaml", "toml", "lock", "txt", "map",
]);
export const DOMAIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,62})(?:\.[A-Za-z0-9][A-Za-z0-9-]{0,62})*\.([A-Za-z]{2,24})$/;

/** A path segment that is plainly a name or a number: `lib`, `node_modules`, `arm64`, `2024`. */
export const PATH_WORD = /^(?:[a-z]+(?:[_-][a-z]+)*\d{0,3}|\d+)$/;

// The 128 most frequent letter pairs in words of English prose and code identifiers, measured over this repository.
export const COMMON_PAIRS = (() => {
  const pairs = "re on st er in th te es se en co ed he al de or at it an nd nt le ti ro io li ng ns ce ar ne ve me ec ri " +
    "ac ta ea si et as ch ss ge ct pa pe un ou ha tr ex ut ai ur is pr nc ts ow no om fi ev rt ho ca us la po ll ot el to " +
    "il ic ad di vi ra ma ap lo na tu am ep rs qu ig ue ke eq so sh ol wa ir oa id od cl em fo ag go sp mp op ie hi ul gn " +
    "pp pt im xt wo oc au ck oo be rn pl ru";
  const t = new Uint8Array(26 * 26);
  for (const pair of pairs.split(" ")) t[(pair.charCodeAt(0) - 97) * 26 + (pair.charCodeAt(1) - 97)] = 1;
  return t;
})();

export const HEX_ONLY = /^[0-9a-fA-F]+$/;
export const LOWER_HEX_ONLY = /^[0-9a-f]+$/;
export const INTEGRITY = /^sha(?:1|256|384|512)-[A-Za-z0-9+\/]+$/;
export const UUID_INSIDE = /[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/g;
export const UUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/** Words before a hex string that say it is a content hash: commit ids, digests, lockfile checksums, refs. */
export const DIGEST_WORDS = new Set([
  "sha", "shas", "md", "hash", "hashes", "digest", "digests", "checksum", "checksums", "sum", "sums", "commit", "commits",
  "integrity", "oid", "oids", "rev", "revs", "revision", "etag", "head", "heads", "parent", "parents", "tree", "trees",
  "ref", "refs", "blob", "blobs", "tag", "tags", "fingerprint", "version", "before", "after", "merge", "base", "cache",
  "id", "ids", "git", "checkout", "resolved", "lock", "object", "pick", "fixup", "squash", "revert", "cherry",
]);
/**
 * Words before a hex string that say it is key material: the name it is given (`key`, `secret`, `salt`) or the call
 * that takes it (`jwt.encode`, `hmac.new`, `createHmac`). Content hashes are far more common, in file-hash maps, run
 * receipts and fixtures, so a hex literal with neither kind of word nearby stays.
 */
export const KEY_WORDS = new Set([
  "key", "keys", "secret", "secrets", "hmac", "jwt", "jws", "jwe", "signing", "sign", "cipher", "encrypt", "encryption",
  "decrypt", "decryption", "aes", "salt", "seed", "nonce", "iv", "private", "priv", "passphrase", "password", "token",
  "mac", "hkdf", "kdf", "pepper", "otp", "totp", "credential", "credentials", "cred", "creds", "auth", "authenticate",
  "authorize", "login", "bearer", "signer", "wallet", "mnemonic", "client", "apikey",
]);
/**
 * A literal decoded into bytes on the spot: `Buffer.from("...", "hex")`, `bytes.fromhex("...")`. A digest is compared
 * as text; 20 or 32 bytes written out to be decoded are key material, unless a word for a hash stands beside them.
 */
export const HEX_DECODER = /(?:\b(?:fromhex|unhexlify|a2b_hex|hexToBytes|hex2bin|hexdec|DecodeString)|(\bBuffer\.from))\(\s{0,4}[bBuU]?["']$/;
export const HEX_ENCODING_NEXT = /^["']\s{0,2},\s{0,4}["']hex["']/;
export const WORD_SPLIT = /[^A-Za-z]+|(?<=[a-z])(?=[A-Z])/;
/**
 * A quoted hash algorithm name such as `"sha256"` in `createHmac("sha256", key)` names the algorithm, not what the next
 * argument is. Followed by a colon it is a label, as in `"sha256": "..."`, and it stays.
 */
export const ALGORITHM_LITERAL = /(["'`])(?:sha-?\d{1,3}|md5|blake2[bs]?)\1(?!\s{0,2}:)/gi;
/** How far back on its line a word may name a hex literal as a key. */
export const HEX_NAME_REACH = 64;
/** A path or a file name, as in `"lib/secret.ts": "..."`: a map of file hashes, whatever words the path holds. */
export const PATH_WORDS = /[^\s"'`,:;=()[\]{}]*\/[^\s"'`,:;=()[\]{}]*|(["'])[^"'\s]{1,200}\.[A-Za-z0-9]{1,5}\1/g;
/** What sits between two elements of a list, nested lists included: commas, brackets, blanks and line breaks. */
export const HEX_LIST_GAP = /^[\s,[\]]*$/;

// ---- Key classification ----------------------------------------------------------------------------------------

export interface KeyInfo {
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
  /** The name has a dot: a property or a member such as `e.CONNECTION_TOKEN_CHARS`, never an env variable. */
  readonly dotted: boolean;
  /** The whole name is `pass` or `pw`, which count tests and widths as often as they hold a password. The value or its neighbours decide. */
  readonly bare: boolean;
}

/** Letters and digits, long enough to have been chosen as a password. */
export const CHOSEN = /^(?=[^A-Za-z]*[A-Za-z])(?=\D*\d)[\x21-\x7e]{8,}$/;

export const KEY_HINT = /secret|token|pass|pwd|pw(?![a-z])|psk|key|auth|cred|dsn|sig/gi;
const SUFFIX_WORDS = [
  "secret", "secrets", "token", "tokens", "password", "passwords", "passwd", "passphrase", "credential", "credentials",
  "creds", "apikey", "apikeys", "accesskey", "privatekey", "secretkey", "authkey", "pwd", "dsn",
  // Written as one word. `pass` alone as a suffix would take `bypass` and `compass` too.
  "dbpass", "userpass", "rootpass", "adminpass", "storepass", "keypass", "smtppass", "mailpass", "requirepass", "masterauth",
  "rootpw", "bindpw", "dbpw", "userpw", "adminpw",
];
const EXACT_WORDS = new Set(["auth", "authorization", "oauth", "cred", "sig", "signature", "pass", "pw", "psk"]);
const KEY_QUALIFIERS = new Set([
  "api", "access", "private", "secret", "signing", "encryption", "encrypt", "master", "shared", "account", "auth", "ssh",
  "deploy", "app", "service", "role", "session", "jwt", "hmac", "aes", "cipher", "cookie", "webhook", "client", "admin",
  "license", "openai", "stripe",
]);
const TOKEN_QUALIFIERS = new Set([
  "api", "access", "auth", "refresh", "bearer", "secret", "session", "personal", "deploy", "bot", "app", "oauth", "csrf",
  "xsrf", "jwt", "id",
]);
const PASSWORDISH = new Set([
  "password", "passwords", "passwd", "pwd", "pass", "pw", "psk", "passphrase", "secret", "secrets", "dbpass", "userpass", "rootpass",
  "adminpass", "storepass", "keypass", "smtppass", "mailpass", "requirepass", "masterauth", "rootpw", "bindpw", "dbpw", "userpw", "adminpw",
]);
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

export function classifyKey(name: string): KeyInfo | null {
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
    else if ((word === "key" || word === "keys") && i > 0 && KEY_QUALIFIERS.has(words[i - 1])) at = i;
    // Yarn's `npmAuthIdent` is `name:password`.
    else if (word === "ident" && i > 0 && words[i - 1] === "auth") at = i;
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
    dotted: name.includes("."),
    bare: words.length === 1 && (last === "pass" || last === "pw"),
  };
}

/** A user name, a mail host or a login beside `pass`, on its line or the few lines before it. */
const LOGIN_FIELD = /(?:^|[^A-Za-z])(?:user|users|username|user_name|userName|login|email|smtp|imap|auth|credentials|ssid)["']?\s{0,4}[:=]/i;

/**
 * Whether `pass` names a password here: a login field stands near it, or the value looks chosen as one. `sure`: the
 * name is not one that counts things (`pw`, or `PASS=` in an env file), so a word and a number are enough.
 */
export function passIsPassword(before: string, value: string, sure = false): boolean {
  if (/^\d+$/.test(value) || /\s/.test(value)) return false;
  if (LOGIN_FIELD.test(before)) return true;
  if (!CHOSEN.test(value)) return false;
  return /[^A-Za-z0-9._\/-]/.test(value) || !readsAsWords(value) || (sure && /^[A-Za-z0-9]+$/.test(value));
}

export function valueKind(info: KeyInfo, value: string): RedactionKind {
  if (info.privateKey && value.includes("-----BEGIN")) return "gcp_service_account_key";
  if (info.aws && /^[A-Za-z0-9\/+=]{40}$/.test(value)) return "aws_secret_key";
  if (info.twilio) return "twilio_auth_token";
  return "assignment";
}

export function sameAsKey(value: string, info: KeyInfo): boolean {
  return value.toLowerCase().replace(/[_\-$]/g, "") === info.flat;
}

export function numericKept(value: string, info: KeyInfo): boolean {
  if (!NUMERIC.test(value)) return false;
  return !(info.passwordish && value.replace(/[^0-9]/g, "").length >= 4);
}
