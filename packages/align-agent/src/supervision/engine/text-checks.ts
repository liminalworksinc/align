// Text checks for anything about to leave the machine: secrets, local home-directory paths, configured terms, and
// em dashes. Pure: no I/O, no os calls, nothing read at import. Boundaries (PR 3), notifications (PR 5) and the
// GitHub update writer (PR 6) share these so one rule set decides what is safe to send.
//
// Secrets come from the v3 egress scanners (v3/redact/scanners.ts:859), so a check here and the redaction applied on
// the v3 path agree on what a secret is. Email addresses are personal data, not credentials, so they never count as
// a secret on their own. Random-looking strings (`high_entropy`) are soft: Drive file ids and message ids trip them.
import { lookAlikeFold } from "../confusables.ts";
import { scrubPrefix } from "../scrub.ts";
import { redactForEgress, type RedactionKind } from "../v3/redact.ts";
import { scanAll } from "../v3/redact/scanners.ts";

/** Kinds that are personal data or ids rather than credentials. Never block an outbound message on these alone. */
export const NON_SECRET_KINDS: ReadonlySet<string> = new Set<string>(["email"] satisfies RedactionKind[]);
/** Reported, but blocking only when the caller's config says so (Drive ids and message ids trip it). */
export const SOFT_SECRET_KINDS: ReadonlySet<string> = new Set<string>(["high_entropy"] satisfies RedactionKind[]);
/** At most this many characters of one text are scanned. Longer text is scanned up to here and marked truncated. */
export const SCAN_MAX_CHARS = 64 * 1024;

export interface SecretScan {
  /** How many of each kind were found, emails and soft kinds included. Never the secret text. */
  readonly kinds: Readonly<Record<string, number>>;
  /** Credentials: every kind that is neither in NON_SECRET_KINDS nor in SOFT_SECRET_KINDS. */
  readonly hard: number;
  /** Soft finds that do not overlap a credential (a token's own randomness is not counted twice). */
  readonly soft: number;
  /** True when the text was longer than the scan limit and only its start was scanned. */
  readonly truncated: boolean;
}

/** Cut to at most `max` UTF-16 units without splitting a surrogate pair. */
function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  let end = Math.max(0, max);
  const code = text.charCodeAt(end - 1);
  if (end > 0 && code >= 0xd800 && code <= 0xdbff) end--;
  return text.slice(0, end);
}

/** Overlapping spans grouped; each group is one find, named by its longest member. */
function groups(spans: readonly { s: number; e: number; kind: string }[]): { s: number; e: number; kind: string }[] {
  const sorted = [...spans].sort((a, b) => a.s - b.s || b.e - b.s - (a.e - a.s));
  const out: { s: number; e: number; kind: string; len: number }[] = [];
  for (const span of sorted) {
    const last = out[out.length - 1];
    if (last && span.s < last.e) {
      if (span.e - span.s > last.len) {
        last.kind = span.kind;
        last.len = span.e - span.s;
      }
      if (span.e > last.e) last.e = span.e;
    } else out.push({ s: span.s, e: span.e, kind: span.kind, len: span.e - span.s });
  }
  return out.map(({ s, e, kind }) => ({ s, e, kind }));
}

/**
 * Count the secrets in a text without returning any of them. Scans at most `maxChars` (default SCAN_MAX_CHARS)
 * characters. Never throws: a scanner fault counts as one hard find of kind `fallback`, so a caller that blocks on
 * secrets fails closed.
 */
export function scanSecrets(text: string, opts: { maxChars?: number } = {}): SecretScan {
  const raw = typeof text === "string" ? text : String(text ?? "");
  const limit = Number.isInteger(opts.maxChars) && (opts.maxChars as number) > 0 ? (opts.maxChars as number) : SCAN_MAX_CHARS;
  const truncated = raw.length > limit;
  const first = scanOnce(cut(raw, limit), truncated);
  // A soft hyphen, a zero-width character, a tag character or a color code inside a token breaks the provider
  // patterns but not the token: the reader still sees it whole. The text with those removed is scanned too, and the
  // larger count of each kind wins.
  const plain = withoutFormat(cut(raw, limit));
  if (plain === cut(raw, limit)) return first;
  const second = scanOnce(plain, truncated);
  const kinds: Record<string, number> = { ...first.kinds };
  for (const [k, n] of Object.entries(second.kinds)) kinds[k] = Math.max(kinds[k] ?? 0, n);
  return { kinds, hard: Math.max(first.hard, second.hard), soft: Math.max(first.soft, second.soft), truncated };
}

/** Escape sequences, control characters and every format character (\p{Cf}: soft hyphens, zero-width, tags) removed. */
function withoutFormat(text: string): string {
  return text.replace(ANSI_SEQUENCE, "").replace(CONTROLS, "").replace(/\p{Cf}+/gu, "");
}

/**
 * Credentials the v3 egress scanners do not know, found here so every Mission Control check and scrub (and so the
 * ledger's stored recipients, summaries and receipts) treats them as secrets: a Discord webhook URL, whose path holds
 * the token that posts to the channel, and a Telegram bot token (`<bot id>:<secret>`, also as `bot<id>:<secret>` in an
 * api.telegram.org URL path). Each pattern starts at a literal or a digit run and has no nested quantifier.
 */
const EXTRA_SECRET_RULES: readonly { kind: string; re: RegExp }[] = [
  { kind: "discord_webhook", re: /(?:https?:\/\/)?(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/api(?:\/v\d{1,2})?\/webhooks\/\d{5,30}\/[A-Za-z0-9_-]{20,}/gi },
  { kind: "telegram_bot_token", re: /(?<![A-Za-z0-9_-])(?:bot)?\d{6,12}:[A-Za-z0-9_-]{30,}/g },
];

/** The spans of EXTRA_SECRET_RULES in a text. */
function extraSecretSpans(text: string): { s: number; e: number; kind: string }[] {
  const out: { s: number; e: number; kind: string }[] = [];
  for (const rule of EXTRA_SECRET_RULES) {
    rule.re.lastIndex = 0;
    for (let m = rule.re.exec(text); m; m = rule.re.exec(text)) {
      out.push({ s: m.index, e: m.index + m[0].length, kind: rule.kind });
      if (m[0].length === 0) rule.re.lastIndex++;
    }
  }
  return out;
}

/** Every secret span of a text: the v3 scanners' and EXTRA_SECRET_RULES'. */
function secretSpans(text: string): { s: number; e: number; kind: string }[] {
  const v3 = scanAll(text).filter((s): s is { s: number; e: number; kind: RedactionKind } => s.kind !== null && s.e > s.s);
  return [...v3, ...extraSecretSpans(text)];
}

function scanOnce(text: string, truncated: boolean): SecretScan {
  try {
    const spans = secretSpans(text);
    const hardSpans = groups(spans.filter((s) => !NON_SECRET_KINDS.has(s.kind) && !SOFT_SECRET_KINDS.has(s.kind)));
    const personal = groups(spans.filter((s) => NON_SECRET_KINDS.has(s.kind)));
    const softSpans = groups(spans.filter((s) => SOFT_SECRET_KINDS.has(s.kind))).filter(
      (soft) => !hardSpans.some((h) => soft.s < h.e && h.s < soft.e) && !personal.some((p) => soft.s >= p.s && soft.e <= p.e),
    );
    const kinds: Record<string, number> = {};
    for (const g of [...hardSpans, ...personal, ...softSpans]) kinds[g.kind] = (kinds[g.kind] ?? 0) + 1;
    return { kinds, hard: hardSpans.length, soft: softSpans.length, truncated };
  } catch {
    return { kinds: { fallback: 1 }, hard: 1, soft: 0, truncated };
  }
}

const REDACTED = "[REDACTED]";
/**
 * Kinds redactSecrets leaves to scrub.ts: the v3 `assignment` detector also fires on labels such as "secrets: pass"
 * (a check name and its result), while scrub.ts already redacts the value of a key or variable named like a secret.
 */
const KEPT_KINDS: ReadonlySet<string> = new Set<string>(["assignment"] satisfies RedactionKind[]);

/**
 * Text with every secret this module recognizes replaced by [REDACTED]: the scrub.ts patterns (keys, tokens, URL
 * passwords, `NAME=value` assignments) and then every credential kind scanSecrets counts as hard (Hugging Face and
 * SendGrid keys, Slack and Discord webhook URLs, Telegram bot tokens, ...) except KEPT_KINDS. Email addresses and random-looking strings stay, since
 * recipients and ids are made of them. At most the first SCRUB_PREFIX_CHARS (16 KB) characters are kept; callers clip far below that. Run
 * stripUnsafeText first, so a token split by an invisible character is seen whole. Never throws: when the scanner
 * fails, the whole text is replaced.
 */
export function redactSecrets(text: string): string {
  if (typeof text !== "string" || !text) return "";
  try {
    const s = scrubPrefix(text);
    const spans = secretSpans(s).filter((x) => !NON_SECRET_KINDS.has(x.kind) && !SOFT_SECRET_KINDS.has(x.kind) && !KEPT_KINDS.has(x.kind));
    if (!spans.length) return s;
    let out = "";
    let at = 0;
    for (const g of groups(spans)) {
      if (g.s < at) continue;
      // A span that ends inside an earlier marker never cuts it in half.
      out += s.slice(at, g.s) + REDACTED;
      at = g.e;
    }
    return out + s.slice(at);
  } catch {
    return REDACTED;
  }
}

// ---- Local paths ---------------------------------------------------------------------------------------------------

export interface PathContext {
  readonly platform: NodeJS.Platform;
  readonly home: string | null;
  readonly username: string | null;
}

/**
 * A home directory right under a users root: the user name, or null. The roots are `/Users` (macOS), `/home`
 * (Linux), `/mnt/<d>/Users` (WSL), `/<d>/Users` and `/cygdrive/<d>/Users` (Git Bash and Cygwin on Windows), and
 * `<D>:\Users` (Windows).
 */
function userOfHome(home: string): string | null {
  const m = /^(?:\/Users|\/home|\/mnt\/[a-zA-Z]\/Users|\/(?:cygdrive\/)?[a-zA-Z]\/Users|[A-Za-z]:[\\/]Users)[\\/]([^\\/]+)[\\/]*$/i.exec(home);
  return m ? m[1] : null;
}

/**
 * Where the current user's home is, from HOME (USERPROFILE first on Windows) and the platform. Never os.userInfo():
 * tests run with a temporary HOME, and userInfo would report the real account. The user name is known only when the
 * home sits directly under a users root (`/Users/<name>`, `/home/<name>`, `C:\Users\<name>`).
 */
export function pathContext(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): PathContext {
  const pick = (v: string | undefined) => (typeof v === "string" && v.trim() ? v.trim() : null);
  const home = platform === "win32" ? (pick(env.USERPROFILE) ?? pick(env.HOME)) : (pick(env.HOME) ?? pick(env.USERPROFILE));
  return { platform, home, username: home ? userOfHome(home) : null };
}

// A user name: letters, digits and a few joiners, so `$USER`, `<name>`, `%USERNAME%` and `{user}` never match.
const NAME = String.raw`[\p{L}\p{N}][\p{L}\p{N}._@+-]*`;
// The rest of a path: anything up to white space, a quote, or a character that ends a path in prose or markup.
const REST = String.raw`(?:(?:\\{1,2}|/)[^\s"'\x60<>|()[\]{},;]*)?`;
// Not part of a longer path or word before the root; `file://` and `file:///` prefixes are allowed.
const BEFORE = String.raw`(?:(?<=file:\/\/)|(?<![\p{L}\p{N}._~\\/-]))`;
// A Windows profile folder may hold spaces (`C:\Users\Sample User\`): words joined by single spaces count as one name
// when a path separator follows them; otherwise the name ends at the first space, as in prose.
const SPACED_NAME = String.raw`${NAME}(?: ${NAME})*(?=[\\/])|${NAME}`;
// A WSL distribution's files seen from Windows: `\\wsl.localhost\<distro>\home\` and `\\wsl$\<distro>\home\` (also
// with doubled backslashes, as in JSON, and with forward slashes).
const WSL_UNC = String.raw`(?:\\{2,4}|//)[Ww][Ss][Ll](?:\.[Ll][Oo][Cc][Aa][Ll][Hh][Oo][Ss][Tt]|\$)(?:\\{1,2}|/)[^\\/\s"'<>|]+(?:\\{1,2}|/)home(?:\\{1,2}|/)`;
// `Users` after a drive (WSL, Git Bash, Cygwin, `C:\`) is matched in any case, since Windows ignores case. The bare
// POSIX roots keep their case: `/users/me` and `/home/index` in prose are web routes far more often than folders. The
// person's own home is found in any case on macOS and Windows by findLocalPaths and maskPaths, from the context.
const USERS = "[Uu][Ss][Ee][Rr][Ss]";
// A POSIX separator as written, JSON-escaped (`\/`) or percent-encoded (`%2F`).
const SEP = String.raw`(?:/|\\/|%2[Ff])`;
const USER_ROOTS = new RegExp(
  `${BEFORE}(?:(?<unc>${WSL_UNC})|(?<wsl>/mnt/[a-zA-Z]/${USERS}/)|(?<msys>/(?:cygdrive/)?[a-zA-Z]/${USERS}/)|(?<posix>${SEP}Users${SEP}|${SEP}home${SEP})|(?<win>[A-Za-z]:(?:\\\\{1,2}|/)${USERS}(?:\\\\{1,2}|/)))(?<name>${SPACED_NAME})(?<rest>${REST})`,
  "gu",
);
/** The root a USER_ROOTS match found, as written. */
const rootOf = (g: Record<string, string | undefined>): string => g.unc ?? g.wsl ?? g.msys ?? g.posix ?? g.win ?? "";
/** Accounts that hold no one's files, and placeholders written in documentation. */
const NOT_A_USER = new Set(["shared", "public", "default", "default user", "all users", "username", "user", "yourname", "your-name", "your_name", "name"]);

function trimEnd(path: string): string {
  return path.replace(/[.:!?]+$/, "");
}

/**
 * The path (or any text) with the user name after a users root replaced by `<name>`. Paths without a users root are
 * unchanged. `keep` names more folders to leave as written (dispatch.ts keeps folders that belong to no one account,
 * such as /Users/Guest and /home/linuxbrew).
 */
export function maskUser(path: string, keep?: (name: string) => boolean): string {
  if (typeof path !== "string") return "";
  return path.replace(USER_ROOTS, (whole, ...args: unknown[]) => {
    const g = args[args.length - 1] as Record<string, string | undefined>;
    if (NOT_A_USER.has((g.name ?? "").toLowerCase())) return whole;
    if (keep && keep(g.name ?? "")) return whole;
    return `${rootOf(g)}<name>${g.rest ?? ""}`;
  });
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** The home directory as a pattern, when it is not under a users root (those are found by USER_ROOTS already). */
function homePattern(ctx: PathContext): RegExp | null {
  const home = ctx.home?.replace(/[\\/]+$/, "");
  if (!home || home.length < 2 || userOfHome(home) !== null) return null;
  const parts = home.split(/[\\/]+/).map(escapeRe).join(String.raw`(?:\\{1,2}|/)`);
  const flags = ctx.platform === "win32" || ctx.platform === "darwin" ? "giu" : "gu";
  return new RegExp(`${BEFORE}${parts}(?![\\p{L}\\p{N}._@+-])(?<rest>${REST})`, flags);
}

/**
 * Absolute paths inside a user's home directory, as written in the text, with the user name masked:
 * `/Users/<name>/...` (macOS), `/home/<name>/...` (Linux), `/mnt/c/Users/<name>/...` (WSL), `C:\Users\<name>\...`
 * and `C:/Users/<name>/...` (Windows). Every form is found on every platform, since text moves between machines. A
 * home outside those roots (ctx.home) is found too and comes back as `~/...`. Unique, in order of appearance.
 */
export function findLocalPaths(text: string, ctx: PathContext): string[] {
  if (typeof text !== "string" || !text) return [];
  const found: string[] = [];
  const seen = new Set<string>();
  const add = (p: string) => {
    if (!seen.has(p)) {
      seen.add(p);
      found.push(p);
    }
  };
  // A placeholder name (`/home/user/...` in a README) is skipped, unless it is the person's own account name: a Linux
  // dev container or VM often runs as `user`, and then that path is their own home.
  const own = ctx?.home ? userOfHome(ctx.home) : null;
  const caseFolds = ctx?.platform === "darwin" || ctx?.platform === "win32";
  const isOwn = (name: string) => own !== null && (caseFolds ? own.toLowerCase() === name.toLowerCase() : own === name);
  const home = homePattern(ctx);
  const ownHome = caseFolds ? ownHomePattern(ctx) : null;
  // A zero-width character or a soft hyphen inside a path hides it from the patterns but not from the reader: the
  // text is read with those removed.
  for (const t of [withoutFormat(text)]) {
    const spans: [number, number][] = [];
    for (const m of t.matchAll(USER_ROOTS)) {
      spans.push([m.index ?? 0, (m.index ?? 0) + m[0].length]);
      const g = m.groups ?? {};
      const name = g.name ?? "";
      if (NOT_A_USER.has(name.toLowerCase()) && !isOwn(name)) continue;
      add(trimEnd(`${rootOf(g)}<name>${g.rest ?? ""}`));
    }
    // The person's own home in another case (`/users/<name>` on macOS): the same folder there.
    if (ownHome) {
      for (const m of t.matchAll(ownHome)) {
        // Already found as part of a path with a users root (`C:/Users/<name>` holds `/Users/<name>`).
        const i = m.index ?? 0;
        if (spans.some(([a, b]) => i >= a && i < b)) continue;
        add(trimEnd(`${m.groups?.root ?? ""}<name>${m.groups?.rest ?? ""}`));
      }
    }
    if (home) for (const m of t.matchAll(home)) add(trimEnd(`~${(m.groups?.rest ?? "").replace(/\\{1,2}/g, "/")}`));
  }
  return found;
}

/** The context's home when it sits under a users root, in any case, as root, name and rest (macOS and Windows). */
function ownHomePattern(ctx: PathContext): RegExp | null {
  const home = ctx.home?.replace(/[\\/]+$/, "");
  if (!home || userOfHome(home) === null) return null;
  const parts = home.split(/[\\/]+/);
  const name = parts.pop() ?? "";
  if (!name) return null;
  const sep = String.raw`(?:\\{1,2}|/)`;
  const root = parts.map(escapeRe).join(sep);
  return new RegExp(`${BEFORE}(?<root>${root}${sep})${escapeRe(name)}(?![\\p{L}\\p{N}._@+-])(?<rest>${REST})`, "giu");
}

/** Text with home paths masked: the context's home becomes `~`, other users' names become `<name>`. */
function maskPaths(text: string, ctx: PathContext): string {
  const home = homePattern(ctx);
  let s = home ? text.replace(home, (_m, ...args: unknown[]) => `~${(args[args.length - 1] as { rest?: string }).rest ?? ""}`) : text;
  const own = ctx.home?.replace(/[\\/]+$/, "");
  if (own && userOfHome(own) !== null) {
    const parts = own.split(/[\\/]+/).map(escapeRe).join(String.raw`(?:\\{1,2}|/)`);
    const flags = ctx.platform === "win32" || ctx.platform === "darwin" ? "giu" : "gu";
    s = s.replace(new RegExp(`${BEFORE}${parts}(?![\\p{L}\\p{N}._@+-])`, flags), "~");
  }
  return maskUser(s);
}

// ---- Dashes --------------------------------------------------------------------------------------------------------

/**
 * Dashes that read as an em dash: U+2014 and its lookalikes (horizontal bar U+2015, two- and three-em dashes U+2E3A
 * and U+2E3B, small em dash U+FE58), and the encoded forms a receiving service turns into one: HTML entities
 * (`&mdash;`, `&#8212;`, `&#x2014;`) and JSON escapes (`\u2014`).
 */
const EM_DASH_FORMS = /[\u2014\u2015\u2e3a\u2e3b\ufe58]|&mdash;|&#0*8212;|&#[xX]0*2014;|\\u2014/gi;
/** The same for en dashes (U+2013, `&ndash;`, `&#8211;`, `&#x2013;`, `\u2013`). */
const EN_DASH_FORMS = /\u2013|&ndash;|&#0*8211;|&#[xX]0*2013;|\\u2013/gi;

/** Em dashes in the text (EM_DASH_FORMS: lookalikes and encoded forms included); en dashes too when asked. */
export function countEmDashes(text: string, opts: { enDash?: boolean } = {}): number {
  if (typeof text !== "string") return 0;
  const em = text.match(EM_DASH_FORMS)?.length ?? 0;
  return em + (opts.enDash === true ? (text.match(EN_DASH_FORMS)?.length ?? 0) : 0);
}

/**
 * Em and en dashes replaced by plain punctuation: a dash between words or with spaces around it becomes ", ", an en
 * dash between digits (a range) becomes "-", a dash that starts a line becomes "- ", and one that ends a line is
 * dropped. The result holds no U+2014 or U+2013.
 */
export function replaceEmDashes(text: string): string {
  if (typeof text !== "string") return "";
  return text
    .replace(EM_DASH_FORMS, "\u2014")
    .replace(EN_DASH_FORMS, "\u2013")
    .replace(/(\d)[ \t]*\u2013+[ \t]*(?=\d)/g, "$1-")
    .replace(/^([ \t]*)[\u2014\u2013]+[ \t]*/gm, "$1- ")
    .replace(/[ \t]*[\u2014\u2013]+[ \t]*$/gm, "")
    .replace(/([^\s\u2014\u2013])[ \t]*[\u2014\u2013]+[ \t]*(?=\S)/g, (_m, before: string) => (/[,;:]/.test(before) ? `${before} ` : `${before}, `))
    .replace(/[\u2014\u2013]/g, "-");
}

// ---- Terms ---------------------------------------------------------------------------------------------------------

export interface TermMatcher {
  readonly terms: readonly string[];
  /** The configured terms found in the text, as configured, each once, in configuration order. */
  match(text: string): string[];
}

/**
 * Case, accents, width, invisible format characters (zero-width spaces and joiners, soft hyphens, bidi marks),
 * look-alike letters and spacing folded away: "Ｓynthétic   Corp", "Syn\u00adthetic Corp" and "\u0405ynthetic Corp"
 * all read as "synthetic corp". The letters come from the one look-alike table, src/supervision/confusables.ts
 * (lookAlikeFold: NFKD, marks dropped, Cyrillic, Greek, Armenian and other look-alikes mapped before lower-casing),
 * which the handoff and untrusted-text checks use too.
 */
function fold(s: string): string {
  return lookAlikeFold(s.replace(/\p{Cf}+/gu, ""))
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * A matcher for configured terms (an employer's name, a client's name). Matching ignores case, accents, invisible
 * format characters and lookalike letters (fold), and needs whole words. The words of a term may be separated by any
 * run of characters that are not letters or digits: "Synthetic Corp" matches "at synthetic  corp today",
 * "Synthetic-Corp" and "synthetic_corp", but not "syntheticcorp" or "syntheticcorporation". Patterns are compiled
 * once, here.
 */
export function termMatcher(terms: readonly string[]): TermMatcher {
  const list: string[] = [];
  const compiled: { term: string; re: RegExp }[] = [];
  const seen = new Set<string>();
  for (const term of Array.isArray(terms) ? terms : []) {
    if (typeof term !== "string") continue;
    const folded = fold(term);
    const words = folded.split(/[\s_.\u2010-\u2015-]+/u).filter(Boolean);
    if (!words.length || seen.has(folded)) continue;
    seen.add(folded);
    list.push(term);
    const body = words.map(escapeRe).join(String.raw`[^\p{L}\p{N}]+`);
    compiled.push({ term, re: new RegExp(`(?<![\\p{L}\\p{N}])${body}(?![\\p{L}\\p{N}])`, "u") });
  }
  const frozen = Object.freeze([...list]);
  return {
    terms: frozen,
    match(text: string): string[] {
      if (typeof text !== "string" || !text || !compiled.length) return [];
      const folded = fold(text);
      return compiled.filter((c) => c.re.test(folded)).map((c) => c.term);
    },
  };
}

// ---- Text for remote surfaces --------------------------------------------------------------------------------------

// Terminal escape sequences, C0 and C1 controls other than tab and newline, and bidi or zero-width characters that
// could reorder or hide text on a phone or in Slack.
const ANSI_SEQUENCE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b[@-Z\\-_]/g;
const CONTROLS = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g;
const INVISIBLE = /[\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff\u{e0000}-\u{e007f}]/gu;

/**
 * Terminal escape sequences, bidi and zero-width characters and control characters removed, CR LF folded to LF. With
 * `lines`, tabs and newlines stay; without, each tab, newline, vertical tab or form feed becomes a space. Run this
 * BEFORE scrubbing for secrets: a token split by a color code or a NUL is then seen whole and redacted, instead of
 * being rejoined after the scrub. Never throws; anything that is not a string becomes "".
 */
export function stripUnsafeText(text: unknown, lines: boolean): string {
  if (typeof text !== "string") return "";
  const s = text.replace(ANSI_SEQUENCE, "").replace(/\r\n?|[\u2028\u2029]/g, "\n").replace(INVISIBLE, "");
  return lines ? s.replace(CONTROLS, "") : s.replace(/[\t\n\v\f]/g, " ").replace(CONTROLS, "");
}

/**
 * Text that is safe to show off this machine (a remote approval card, a Slack alert, a PR update): control, escape
 * and bidi characters removed, home paths masked, secrets redacted, dashes replaced, and clipped to `max` characters
 * with "..." when cut. Never throws.
 */
export function scrubForRemote(text: string, max: number, ctx?: PathContext): string {
  const limit = max >= 0 ? Math.floor(max) : 0;
  try {
    let s = typeof text === "string" ? text : String(text ?? "");
    // Long input is bounded before scanning, with room for a secret that starts before the cut to be seen whole.
    s = cut(s, Math.max(SCAN_MAX_CHARS, Number.isFinite(limit) ? limit * 4 : SCAN_MAX_CHARS));
    s = s.replace(ANSI_SEQUENCE, "").replace(/\r\n?|[\u2028\u2029]/g, "\n").replace(CONTROLS, "").replace(INVISIBLE, "");
    s = maskPaths(s, ctx ?? pathContext());
    s = redactForEgress(s).text;
    s = replaceEmDashes(s);
    if (s.length <= limit) return s;
    return limit > 3 ? `${cut(s, limit - 3)}...` : cut(s, limit);
  } catch {
    return cut("[REDACTED]", limit);
  }
}
