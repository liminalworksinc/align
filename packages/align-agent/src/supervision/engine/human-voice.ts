// Human-voice text for updates that leave the machine (spec 5.5, PLAN PR 6 task 1): a status paragraph for a cofounder
// or a team, the sticky PR receipt, a Jira review. Pure: no I/O, no os calls, nothing read at import. The supervision
// home, the platform, the operator's strip terms (`<home>/updates.json`) and the blocked-term matcher
// (deny_outbound_terms boundaries) are passed in by the caller, so the same text gives the same answer everywhere.
//
// humanVoice runs one fixed order, with no model call:
//   1. controls        stripControls: terminal escape sequences, C0 and C1 controls, U+2028/2029, bidi and zero-width
//                      characters (engine/text-checks.ts stripUnsafeText with lines kept)
//   2. internal terms  INTERNAL_TERMS (Align's own identifiers only, D7), then the operator's strip terms, matched as
//                      whole words with case, accents and look-alike letters folded (the termMatcher rules)
//   3. dashes          replaceEmDashes (engine/text-checks.ts)
//   4. paths           the configured home becomes `~`; any other person's home path becomes `<local path>`
//   5. secrets         email addresses masked (maskRecipient), then redactForEgress (v3/redact.ts)
//   6. blocked terms   the deny_outbound_terms matcher: matches are reported, or replaced by `[removed]` when asked
// finalCheck reads the finished text again and names what is still wrong, never the text itself.
//
// Text-checks exposes no positions for the paths it finds (findLocalPaths returns masked copies), so step 4 locates
// other people's home paths through maskUser's `<name>` marker; finalCheck then asks findLocalPaths itself, so a path
// step 4 missed is still caught before anything is printed or posted.
import path from "node:path";
import { foldLookAlikes, lookAlikeFold } from "../confusables.ts";
import { scrubText } from "../scrub.ts";
import { redactForEgress } from "../v3/redact.ts";
import { harnessLabel as mailboxHarnessLabel } from "./mailbox.ts";
import {
  countEmDashes, findLocalPaths, maskUser, pathContext, replaceEmDashes, scanSecrets, stripUnsafeText, type TermMatcher,
} from "./text-checks.ts";

export type UpdateAudience = "cofounder" | "team" | "pr" | "jira";

export interface HygieneOptions {
  readonly audience: UpdateAudience;
  /** The person's home folder, injected (never os.userInfo(): tests run with a temporary HOME). */
  readonly home: string | null;
  readonly platform: NodeJS.Platform;
  /** Operator jargon from `<home>/updates.json` `strip_terms` (never in code, D7). */
  readonly stripTerms: readonly string[];
  /** From deny_outbound_terms boundaries; null when there are none. */
  readonly blocked: TermMatcher | null;
  /** `--redact-blocked`: replace blocked terms by `[removed]` instead of refusing. */
  readonly redactBlocked: boolean;
}

export interface HygieneResult {
  readonly text: string;
  /** The configured blocked terms found, as configured, each once. Never the rest of the configured list. */
  readonly blocked: readonly string[];
  readonly counts: { readonly internal: number; readonly dashes: number; readonly paths: number; readonly secrets: number; readonly controls: number };
}

export interface InternalTerm {
  readonly match: RegExp;
  readonly replace: string;
  /** Audiences that keep the text as written (spec 5.5: raw hashes and ids stay for `--for pr|jira`). */
  readonly keepFor?: readonly UpdateAudience[];
}

const KEEP_IDS: readonly UpdateAudience[] = Object.freeze(["pr", "jira"] as UpdateAudience[]);

/**
 * Align's own identifiers only (D7: no operator or real-world names in code; those come from strip_terms and
 * boundaries). Each match is global; `\b` treats `_` as a word character, so `workstream` never matches inside
 * `workstream_id`. Hashes and Align ids are dropped for cofounder and team text and kept for pr and jira.
 */
export const INTERNAL_TERMS: readonly InternalTerm[] = Object.freeze([
  { match: /\bworkstream_ids?\b/gi, replace: "folder and branch" },
  { match: /\bworkstreams\b/gi, replace: "folders" },
  { match: /\bworkstream\b/gi, replace: "folder" },
  { match: /\bexec_spans\b/gi, replace: "work records" },
  { match: /\bexec_events\b/gi, replace: "tool records" },
  { match: /\bspan_ids?\b/gi, replace: "work record" },
  { match: /\bsession_ids?\b/gi, replace: "session" },
  { match: /\bmission_ids?\b/gi, replace: "mission" },
  { match: /\bschema_version\b/gi, replace: "version" },
  { match: /\bcapture_tier\b/gi, replace: "capture level" },
  { match: /\bstopContinue\b/gi, replace: "stop reminder" },
  { match: /\bpre_tool\b/gi, replace: "before a tool call" },
  { match: /\bpost_tool\b/gi, replace: "after a tool call" },
  // "the align-d service" and "align-d daemon" read as one phrase, not "the Align's background service service".
  { match: /\b(?:the\s+)?align-d(?:\s+(?:service|daemon))?\b/gi, replace: "Align's background service" },
  { match: /\bHandoffPacketV1\b/gi, replace: "handoff note" },
  { match: /\bsource_verified\b/gi, replace: "checked by Align" },
  { match: /\bagent_reported\b/gi, replace: "reported by the agent" },
  { match: /\bMCP(?:[ -]servers?)?\b/g, replace: "tool server" },
  // UUIDs are session ids of some harnesses: no reader can use one, whatever the audience.
  { match: /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, replace: "" },
  { match: /\b(?:[0-9a-f]{64}|[0-9a-f]{40})\b/gi, replace: "", keepFor: KEEP_IDS },
  // Align row ids: missions, external actions, human confirmations, and the other ids a person may see in a notice.
  { match: /\b(?:ms|ea|hc|pb|wt|fo|dp)_[0-9a-f]{12,16}\b/g, replace: "", keepFor: KEEP_IDS },
  // A short commit id: 7 to 12 lower-case hex characters holding both a letter and a digit.
  { match: /\b(?=[0-9a-f]{7,12}\b)(?=[0-9a-f]*[a-f])(?=[0-9a-f]*[0-9])[0-9a-f]{7,12}\b/g, replace: "", keepFor: KEEP_IDS },
].map((t) => Object.freeze(t)));

/** A harness id as people say it ("claude-code" is "Claude Code"): the one label table, engine/mailbox.ts. */
export function harnessLabel(id: string): string {
  return mailboxHarnessLabel(id);
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Not part of a longer path or word before the root; `file://` and `file:///` prefixes are allowed (text-checks BEFORE).
const BEFORE = String.raw`(?:(?<=file:\/\/)|(?<![\p{L}\p{N}._~\\/-]))`;
const SEP = String.raw`(?:\\{1,2}|/)`;

function homePattern(home: string | null, platform: NodeJS.Platform): RegExp | null {
  const h = typeof home === "string" ? home.trim().replace(/[\\/]+$/, "") : "";
  // "", "/" and a bare drive ("C:") are never a home worth replacing.
  if (h.length < 3) return null;
  const body = h.split(/[\\/]+/).map(escapeRe).join(SEP);
  // macOS and Windows file systems ignore case by default; Linux does not.
  const flags = platform === "win32" || platform === "darwin" ? "giu" : "gu";
  return new RegExp(`${BEFORE}${body}(?![\\p{L}\\p{N}._@+-])`, flags);
}

/**
 * The person's home written as `~`, keeping the separators after it: "/Users/x/a" is "~/a", "C:\Users\x\a" is "~\a".
 * Forward and back slashes (one or two, as in JSON) both match; case is ignored on darwin and win32. Text without the
 * home, or a null home, comes back unchanged.
 */
export function homeRelative(text: string, home: string | null, platform: NodeJS.Platform): string {
  if (typeof text !== "string") return "";
  const re = homePattern(home, platform);
  return re && text ? text.replace(re, "~") : text;
}

/**
 * A file path relative to the repository root, with the platform's separators ("src/a.ts", or "src\a.ts" on win32), or
 * null when the file is outside the repository, is the root itself, or there is no root. A relative path that does
 * not climb out with ".." is taken as relative to the root already.
 */
export function repoRelative(file: string, repoRoot: string | null, platform: NodeJS.Platform): string | null {
  if (typeof file !== "string" || !file.trim()) return null;
  const p = platform === "win32" ? path.win32 : path.posix;
  const f = platform === "win32" ? file : file.replace(/\\/g, "/");
  if (!p.isAbsolute(f)) {
    const n = p.normalize(f);
    return n === "." || n === ".." || n.startsWith(`..${p.sep}`) || p.isAbsolute(n) ? null : n;
  }
  if (typeof repoRoot !== "string" || !repoRoot.trim()) return null;
  const root = platform === "win32" ? repoRoot : repoRoot.replace(/\\/g, "/");
  if (!p.isAbsolute(root)) return null;
  // path.win32.relative compares case-insensitively, and returns the absolute target for another drive.
  const rel = p.relative(root, f);
  if (!rel || rel === ".." || rel.startsWith(`..${p.sep}`) || p.isAbsolute(rel)) return null;
  return rel;
}

// An email address. The local part is kept to its first character; scp-style remotes (git@host:org/repo) are hosts.
const EMAIL = /(?<![A-Za-z0-9._%+-])([A-Za-z0-9._%+-])[A-Za-z0-9._%+-]*@([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*\.[A-Za-z]{2,})(?![A-Za-z0-9-])/g;

/** Every email address with its local part cut to one letter: "person@example.test" is "p***@example.test". */
export function maskRecipient(s: string): string {
  if (typeof s !== "string") return "";
  return s.replace(EMAIL, (whole: string, first: string, domain: string, offset: number, all: string) => {
    if (whole.startsWith("git@") && all.charAt(offset + whole.length) === ":") return whole;
    return `${first}***@${domain}`;
  });
}

/**
 * Terminal escape sequences (OSC 52 clipboard writes included), C0 and C1 controls other than tab and newline, bidi
 * and zero-width characters removed; CR LF, CR, U+2028 and U+2029 become a newline.
 */
export function stripControls(s: string): string {
  return stripUnsafeText(s, true);
}

const EMOJI = /\p{Extended_Pictographic}\uFE0F?|[\u{1F1E6}-\u{1F1FF}]|\u20E3/gu;

let graphemes: Intl.Segmenter | undefined;

/**
 * s cut to at most `max` code points, ending in "..." when cut. The cut falls between grapheme clusters, so a flag,
 * a skin-tone emoji or a letter with combining marks is kept whole or dropped whole, never split.
 */
function clipText(s: string, max: number): string {
  if (Array.from(s).length <= max) return s;
  graphemes ??= new Intl.Segmenter(undefined, { granularity: "grapheme" });
  let out = "";
  let n = 0;
  for (const { segment } of graphemes.segment(s)) {
    const k = Array.from(segment).length;
    if (n + k > max - 3) break;
    out += segment;
    n += k;
  }
  return out.trimEnd() + "...";
}

/**
 * An agent's words made inert for a status update: controls stripped, secrets scrubbed (scrub.ts), Markdown images
 * and links reduced to their text, HTML tags removed, any leftover link opener broken, emoji dropped, white space
 * folded to single spaces, and clipped to `max` characters ("..." when cut).
 */
export function plainAgentText(s: string, max: number): string {
  let t = stripControls(typeof s === "string" ? s : "");
  t = t
    .replace(/!\[([^\]\n]*)\]\([^)\n]*\)/g, "$1")
    .replace(/\[([^\]\n]*)\]\([^)\n]*\)/g, "$1")
    .replace(/\[([^\]\n]*)\]\[[^\]\n]*\]/g, "$1")
    .replace(/<\/?[A-Za-z][^>\n]*>/g, " ")
    .replace(/\]\s*\(/g, "] (");
  t = scrubText(t).replace(EMOJI, "").replace(/\s+/g, " ").trim();
  const limit = Number.isFinite(max) && max > 0 ? Math.floor(max) : 0;
  return clipText(t, limit);
}

// ---- Term removal ----------------------------------------------------------------------------------------------------

/** termMatcher's folding (text-checks.ts fold) with an index map back to `text`; format characters are dropped. */
function foldWithMap(text: string): { folded: string; at: number[] } {
  const f = foldLookAlikes(text);
  let folded = "";
  const at: number[] = [];
  for (let j = 0; j < f.folded.length;) {
    const ch = String.fromCodePoint(f.folded.codePointAt(j)!);
    if (!/\p{Cf}/u.test(ch)) {
      folded += ch;
      for (let k = 0; k < ch.length; k++) at.push(f.at[j + k]);
    }
    j += ch.length;
  }
  return { folded, at };
}

/** One pattern per term, built the way termMatcher builds it (whole words, any non-letter run between words). */
function termPatterns(terms: readonly string[]): RegExp[] {
  const out: RegExp[] = [];
  const seen = new Set<string>();
  for (const term of Array.isArray(terms) ? terms : []) {
    if (typeof term !== "string") continue;
    const folded = lookAlikeFold(term.replace(/\p{Cf}+/gu, "")).replace(/\s+/g, " ").trim();
    const words = folded.split(/[\s_.\u2010-\u2015-]+/u).filter(Boolean);
    if (!words.length || seen.has(folded)) continue;
    seen.add(folded);
    out.push(new RegExp(`(?<![\\p{L}\\p{N}])${words.map(escapeRe).join(String.raw`[^\p{L}\p{N}]+`)}(?![\\p{L}\\p{N}])`, "gu"));
  }
  return out;
}

/** Every place a term appears in `text`, as [start, end) in `text`, merged and in order. */
function termSpans(text: string, terms: readonly string[]): [number, number][] {
  const patterns = termPatterns(terms);
  if (!patterns.length || !text) return [];
  const { folded, at } = foldWithMap(text);
  const spans: [number, number][] = [];
  for (const re of patterns) {
    for (const m of folded.matchAll(re)) {
      if (!m[0].length) continue;
      const first = m.index ?? 0;
      const last = first + m[0].length - 1;
      const start = at[first];
      let end = at[last] + (text.codePointAt(at[last])! > 0xffff ? 2 : 1);
      // Marks and format characters folded away after the last letter belong to it.
      while (end < text.length && /[\p{M}\p{Cf}]/u.test(String.fromCodePoint(text.codePointAt(end)!))) end += text.codePointAt(end)! > 0xffff ? 2 : 1;
      spans.push([start, end]);
    }
  }
  spans.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const merged: [number, number][] = [];
  for (const s of spans) {
    const prev = merged[merged.length - 1];
    if (prev && s[0] < prev[1]) prev[1] = Math.max(prev[1], s[1]);
    else merged.push([s[0], s[1]]);
  }
  return merged;
}

function replaceSpans(text: string, spans: readonly [number, number][], by: string): string {
  let out = text;
  for (let i = spans.length - 1; i >= 0; i--) out = out.slice(0, spans[i][0]) + by + out.slice(spans[i][1]);
  return out;
}

/**
 * Where a removed id or strip term was, while step 2 runs: a NUL, which step 1 already removed from the input, so only
 * a removal puts one there. tidy takes every mark out.
 */
const REMOVED_MARK = "\u0000";

/**
 * Spacing left behind by removed words: a preposition left with nothing after it before the end of a sentence ("at
 * abc1234." is "."), doubled spaces inside a line, a space before punctuation, empty brackets.
 */
function tidy(s: string): string {
  return s
    .replace(/(?<![\p{L}\p{N}_-])(?:at|in|on|of|for|from|to|by|with|as)[ \t]+(?:\u0000[ \t]*)+(?=[,.;:!?)\]]|$)/gimu, "")
    .replace(/\u0000/g, "")
    .replace(/\(\s*\)|\[\s*\]/g, "")
    .replace(/(\S)[ \t]{2,}/g, "$1 ")
    .replace(/[ \t]+([,.;:!?)\]])/g, "$1")
    .replace(/[ \t]+$/gm, "");
}

// ---- Paths -----------------------------------------------------------------------------------------------------------

// A home path after maskUser: the root as written (POSIX, JSON-escaped, percent-encoded, WSL, Git Bash, Cygwin, a
// drive, a WSL share seen from Windows), the `<name>` marker, and the rest of the path.
const OTHER_HOME = new RegExp(
  String.raw`(?:file:\/\/\/?)?(?:(?:\\{2,4}|\/\/)[Ww][Ss][Ll](?:\.[Ll][Oo][Cc][Aa][Ll][Hh][Oo][Ss][Tt]|\$)(?:\\{1,2}|\/)[^\\/\s"'<>|]+(?:\\{1,2}|\/)home(?:\\{1,2}|\/)` +
    String.raw`|\/mnt\/[a-zA-Z]\/[Uu][Ss][Ee][Rr][Ss]\/|\/(?:cygdrive\/)?[a-zA-Z]\/[Uu][Ss][Ee][Rr][Ss]\/|(?:\/|\\\/|%2[Ff])(?:Users|home)(?:\/|\\\/|%2[Ff])` +
    String.raw`|[A-Za-z]:(?:\\{1,2}|\/)[Uu][Ss][Ee][Rr][Ss](?:\\{1,2}|\/))<name>(?:(?:\\{1,2}|\/)[^\s"'\x60<>|()[\]{},;]*)?`,
  "g",
);

function pathsStep(s: string, home: string | null, platform: NodeJS.Platform): { text: string; n: number } {
  let n = 0;
  const re = homePattern(home, platform);
  let text = re ? s.replace(re, () => (n++, "~")) : s;
  const masked = maskUser(text);
  // Sentence punctuation after a path ends the sentence, not the path (text-checks trimEnd), so it stays.
  if (masked !== text) text = masked.replace(OTHER_HOME, (m: string) => (n++, `<local path>${/[.:!?]+$/.exec(m)?.[0] ?? ""}`));
  return { text, n };
}

// ---- The pipeline ----------------------------------------------------------------------------------------------------

const kept = (t: InternalTerm, audience: UpdateAudience): boolean => !!t.keepFor && t.keepFor.includes(audience);

/** The six steps in the file header, in that order. Never throws for a string; anything else is read as "". */
export function humanVoice(text: string, o: HygieneOptions): HygieneResult {
  const input = typeof text === "string" ? text : "";
  // 1. Controls.
  let s = stripControls(input);
  const controls = Math.max(0, input.length - s.length);
  // 2. Internal terms, then the operator's strip terms.
  let internal = 0;
  let removed = false;
  for (const t of INTERNAL_TERMS) {
    if (kept(t, o.audience)) continue;
    s = s.replace(t.match, () => {
      internal++;
      if (t.replace) return t.replace;
      removed = true;
      return REMOVED_MARK;
    });
  }
  const strip = termSpans(s, o.stripTerms ?? []);
  if (strip.length) {
    s = replaceSpans(s, strip, REMOVED_MARK);
    internal += strip.length;
    removed = true;
  }
  if (removed) s = tidy(s);
  // 3. Dashes.
  const dashBefore = countEmDashes(s, { enDash: true });
  s = replaceEmDashes(s);
  const dashes = Math.max(0, dashBefore - countEmDashes(s, { enDash: true }));
  // 4. Paths.
  const p = pathsStep(s, o.home, o.platform);
  s = p.text;
  // 5. Secrets, after email addresses are masked (every address is a redaction finding, and a masked one is not).
  const r = redactForEgress(maskRecipient(s));
  s = r.text;
  // 6. Blocked terms.
  const blocked = o.blocked ? o.blocked.match(s) : [];
  if (blocked.length && o.redactBlocked) s = replaceSpans(s, termSpans(s, blocked), "[removed]");
  return { text: s, blocked: Object.freeze([...blocked]), counts: { internal, dashes, paths: p.n, secrets: r.count, controls } };
}

// C0 and C1 controls other than tab, LF and CR, escape, line and paragraph separators, bidi controls.
const CONTROL_LEFT = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;

/**
 * Defense in depth after rendering: the names of what is still wrong ("em dash", "en dash", "internal term",
 * "blocked term", "absolute home path", "secret", "control character"), each once, in that order. Never any of the
 * text. An empty array means the text may be printed or posted.
 */
export function finalCheck(text: string, o: HygieneOptions): string[] {
  const t = typeof text === "string" ? text : "";
  const out: string[] = [];
  const em = countEmDashes(t);
  if (em > 0) out.push("em dash");
  if (countEmDashes(t, { enDash: true }) > em) out.push("en dash");
  if (INTERNAL_TERMS.some((e) => !kept(e, o.audience) && t.search(e.match) !== -1) || termSpans(t, o.stripTerms ?? []).length) out.push("internal term");
  if (o.blocked && o.blocked.match(t).length) out.push("blocked term");
  const home = typeof o.home === "string" ? o.home : "";
  if (findLocalPaths(t, pathContext({ HOME: home, USERPROFILE: home }, o.platform)).length) out.push("absolute home path");
  if (scanSecrets(t).hard > 0) out.push("secret");
  if (CONTROL_LEFT.test(t) || t.includes("\x1b")) out.push("control character");
  return out;
}
